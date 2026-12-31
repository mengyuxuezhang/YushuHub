import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { PDFDocument } from 'pdf-lib'
import { validInvoicePdf } from '../services/invoice-pdf.mjs'
import { sendInvoiceMail } from '../services/invoice-mail.mjs'
import express from 'express'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { ensureInvoiceSchema } from '../db/invoice-schema.mjs'
import { setPool } from '../db/pool.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { invoiceAmount, invoiceInput, saveInvoiceSettings } from '../services/invoices.mjs'
import { registerInvoiceRoutes } from './invoices.mjs'
import { registerPaymentRoutes } from './payments.mjs'

const personal = { titleType: 'personal', title: '测试个人', taxId: '', email: 'buyer@example.invalid' }
const company = { ...personal, titleType: 'company', title: '测试单位', taxId: '111222333444555abc' }

test('invoice fields are validated and amounts are never read from client input', () => {
  const id = randomUUID()
  const input = { ...company, orderIds: [id], title: ' 测试单位 ', amountFen: 99, ownerUserId: 'other' }
  assert.deepEqual(invoiceInput(input), { ...company, taxId: company.taxId.toUpperCase(), orderIds: [id] })
  assert.throws(() => saveInvoiceSettings('org', 'admin', 'false'), { status: 400 })
  for (const invalid of [
    { title: '   ' }, { title: '抬头\n换行' }, { title: '字'.repeat(121) }, { titleType: 'wrong' },
    { taxId: '' }, { taxId: '1'.repeat(21) }, { titleType: 'personal' }, { email: 'wrong' },
    { email: 'a,b@example.invalid' }, { email: 'a@ex..ample.invalid' }, { email: 'a\nb@example.invalid' },
    { orderIds: [] }, { orderIds: [id, id.toUpperCase()] }, { orderIds: ['bad'] },
    { orderIds: Array.from({ length: 51 }, () => randomUUID()) },
  ]) assert.throws(() => invoiceInput({ ...input, ...invalid }), { status: 400 })
})

test('all orders must be paid, in CNY, uniquely matched and safely summable in fen', () => {
  const valid = { status: 'paid', amount_fen: '108', currency: 'CNY' }
  assert.equal(invoiceAmount([valid, { ...valid, status: 'fulfilled', amount_fen: 99 }], 2), 207)
  for (const invalid of [
    { status: 'refunded' }, { status: 'pending' }, { status: 'closed' }, { status: 'failed' },
    { amount_fen: 0 }, { amount_fen: -5 }, { amount_fen: 0.1 }, { amount_fen: Number.MAX_SAFE_INTEGER }, { currency: 'USD' },
  ]) assert.throws(() => invoiceAmount([valid, { ...valid, ...invalid }], 2), { status: 409 })
  assert.throws(() => invoiceAmount([valid], 2), { status: 409 })
})

async function sampleDocument(text = 'Sample') {
  const doc = await PDFDocument.create()
  doc.addPage().drawText(text)
  return Buffer.from(await doc.save())
}

test('requires a readable PDF, not just its extension or signature', async () => {
  const file = { originalname: 'invoice.PDF', mimetype: 'application/pdf', buffer: await sampleDocument() }
  assert.equal(await validInvoicePdf(file), true)
  const active = await PDFDocument.load(file.buffer)
  active.addJavaScript('test', 'void 0')
  assert.equal(await validInvoicePdf({ ...file, buffer: Buffer.from(await active.save()) }), false)
  for (const invalid of [undefined, { ...file, originalname: 'a.png' }, { ...file, mimetype: 'image/png' },
    { ...file, buffer: Buffer.alloc(5 * 1024 * 1024 + 1) }, { ...file, buffer: Buffer.from('%PDF-1.7\ninvalid\n%%EOF') },
  ]) assert.equal(await validInvoicePdf(invalid), false)
})

// A loopback-only SMTP sink. Never contact the site's configured service in tests.
async function mailbox(t) {
  const messages = []
  const server = createServer(socket => {
    socket.on('error', () => {})
    socket.write('220 localhost ready\r\n')
    let data = '', message = null, recipient
    socket.on('data', chunk => {
      data += chunk.toString()
      while (data.includes('\r\n')) {
        const line = data.slice(0, data.indexOf('\r\n'))
        data = data.slice(line.length + 2)
        if (message !== null) {
          if (line !== '.') { message.push(line); continue }
          messages.push({ recipient, data: message.join('\n') })
          message = null
        } else if (line.startsWith('EHLO')) { socket.write('250-localhost\r\n250 AUTH PLAIN\r\n'); continue }
        else if (line.startsWith('AUTH PLAIN')) { socket.write('235 OK\r\n'); continue }
        else if (line.startsWith('RCPT TO:')) recipient = line
        else if (line === 'DATA') { message = []; socket.write('354 proceed\r\n'); continue }
        else if (line === 'QUIT') { socket.end('221 bye\r\n'); return }
        socket.write('250 OK\r\n')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return {
    messages,
    settings: {
      smtpHost: '127.0.0.1', smtpPort: server.address().port, smtpSecure: false,
      smtpUser: 'fixture', smtpPass: 'fixture', smtpFromEmail: 'invoices@example.invalid',
    },
  }
}

test('platform SMTP receives exactly the original PDF as an attachment', async t => {
  const { messages, settings } = await mailbox(t)
  const pdf = await sampleDocument()
  const job = { email: personal.email, pdf, number: 'SAMPLE', amountFen: 100 }
  assert.match(await sendInvoiceMail({}, job), /SMTP/)
  assert.equal(await sendInvoiceMail(settings, job), null)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].recipient, 'RCPT TO:<' + personal.email + '>')
  assert.match(messages[0].data, /Content-Type: application\/pdf/i)
  assert.match(messages[0].data, /Content-Disposition: attachment/i)
  assert.ok(messages[0].data.replaceAll('\n', '').includes(pdf.toString('base64')))
})

const databaseUrl = process.env.TEST_INVOICE_MYSQL_URL

test('invoice flow enforces permissions, tenant isolation, atomic batches, reapplication and finality', { skip: !databaseUrl }, async t => {
  const { messages, settings } = await mailbox(t)
  let mailSettings = settings
  const document = await sampleDocument()
  const url = new URL(databaseUrl)
  const database = await mysql.createConnection(url.href)
  const name = 'test_invoices_' + randomUUID().replaceAll('-', '')
  let pool, server
  try {
    await database.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name])
    await initDatabase({
      dbName: name, dbHost: url.hostname, dbPort: Number(url.port || 3306),
      dbUser: decodeURIComponent(url.username), dbPassword: decodeURIComponent(url.password),
      adminUser: 'fixture', adminPassword: 'fixture', safeUsername: value => value, hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://example.invalid',
      defaultPlatformSettings: { systemName: 'fixture', systemSubtitle: 'fixture', loginTitle: 'fixture', loginSubtitle: 'fixture', primaryColor: '#123456', logoText: 'fixture' },
      seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
      setPool(value) { pool = value; setPool(value) },
    })
    await pool.query(`INSERT INTO ai_end_users (id, username, display_name, password_hash)
      VALUES ('alice','alice','测试顾客','fixture'), ('bob','bob','另一位顾客','fixture')`)
    async function seed(orderNo, amount, status = 'paid', user = 'alice', owner = 'shop') {
      const id = randomUUID()
      await pool.query(
        `INSERT INTO ai_payment_orders (id, order_no, user_id, owner_user_id, config_id, provider, payment_mode,
          idempotency_key, card_id, card_name, package_name, amount_fen, status, expires_at, paid_at, checkout_url)
         VALUES (?, ?, ?, ?, 'shop-config', 'alipay', 'page', ?, 'card', '测试会员', '月卡', ?, ?, NOW(), NOW(), 'hidden')`,
        [id, orderNo, user, owner, id, amount, status],
      )
      return id
    }
    const a = await seed('FIRST-A', 1001)
    const b = await seed('SECOND-B', 205)
    const c = await seed('THIRD-C', 1)
    const unpaid = await seed('UNPAID', 20, 'pending')
    const refunded = await seed('REFUND', 10, 'refunded')
    const otherUser = await seed('BOB', 50, 'paid', 'bob')
    const otherShop = await seed('OTHER', 30, 'paid', 'alice', 'other')
    for (let i = 0; i < 8; i++) await seed('CLOSED-' + i, 100, 'closed')
    await ensureInvoiceSchema(pool)
    setAuthDependencies({
      getUserBySession: async req => {
        const id = req.get('x-admin')
        return id && { id, organizationContext: { legacyOwnerUserId: id === 'finance' ? 'shop' : id } }
      },
      getEffectivePermissionKeys: async user => user.id === 'reader' ? [] : ['payments.manage'],
      getEndUserByToken: async id => ['alice', 'bob'].includes(id) ? { id, status: 'enabled' } : null,
    })
    const app = express()
    app.use(express.json())
    const deps = { keyOwnerUserIdForEndUser: async () => 'shop', getPlatformSettings: async key => {
      assert.equal(key, 'platform')
      return mailSettings
    } }
    registerInvoiceRoutes(app, deps)
    registerPaymentRoutes(app, deps)
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
    async function call(path, actor, body) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...(actor ? path.startsWith('client/') ? { authorization: 'Bearer ' + actor } : { 'x-admin': actor } : {}) },
        body: body instanceof FormData ? body : body && JSON.stringify(body),
      })
      if (res.headers.get('content-type') === 'application/pdf') {
        assert.equal(res.headers.get('cache-control'), 'no-store')
        return { status: res.status, pdf: Buffer.from(await res.arrayBuffer()) }
      }
      return { status: res.status, ...await res.json() }
    }
    const orders = async () => (await call('client/payment-orders', 'alice')).data
    const request = (orderIds, fields = personal) => call('client/invoices', 'alice', { ...fields, orderIds, amountFen: 77777, userId: 'bob' })
    const toggle = enabled => call('invoices/settings', 'finance', { enabled, ownerUserId: 'other' })
    const admin = (query = '') => call('invoices' + query, 'finance')
    const issue = (id, invoiceNo, actor = 'finance', bytes = document) => {
      const body = new FormData()
      body.append('invoiceNo', invoiceNo)
      body.append('pdf', new Blob([bytes], { type: 'application/pdf' }), 'invoice.pdf')
      return call('invoices/' + id + '/issue', actor, body)
    }
    const reject = (id, rejectReason) => call('invoices/' + id + '/reject', 'finance', { rejectReason })

    assert.equal((await call('client/payment-orders')).status, 401)
    assert.equal((await call('client/invoices', null, {})).status, 401)
    assert.equal((await call('invoices')).status, 401)
    assert.equal((await call('invoices', 'reader')).status, 403)
    assert.equal((await call('invoices/settings', 'reader', { enabled: true })).status, 403)
    assert.equal((await request([a])).code, 'INVOICING_DISABLED')
    const history = await orders()
    assert.equal(history.enabled, false)
    assert.equal(history.total, 13)
    assert.ok(history.items.every(order => ![otherUser, otherShop].includes(order.id) && !('checkoutUrl' in order) && !order.invoice))
    assert.equal((await call('client/payment-orders?page=2&pageSize=10', 'alice')).data.items.length, 3)
    assert.equal((await call('client/payment-orders/' + a + '?sync=0', 'alice')).data.id, a)
    assert.equal((await toggle(true)).data.enabled, true)
    assert.equal((await call('invoices', 'other')).data.enabled, false)
    for (const invalid of [unpaid, refunded, otherUser, otherShop, randomUUID()]) {
      assert.equal((await request([a, invalid])).status, 409)
    }
    assert.equal((await admin()).data.total, 0)
    const attempts = await Promise.all([request([a, b], company), request([b, a], company)])
    assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409])
    const id = attempts.find(r => r.success).data.id
    assert.equal((await request([c, a])).status, 409)
    const records = (await admin('?search=SECOND-B&status=pending')).data
    assert.equal(records.total, 1)
    assert.equal(records.items[0].amountFen, 1206)
    assert.equal(records.items[0].taxId, company.taxId.toUpperCase())
    assert.deepEqual(records.items[0].orders.map(order => order.id).sort(), [a, b].sort())
    assert.equal((await admin('?search=alice')).data.total, 1)
    assert.equal((await call('invoices', 'other')).data.total, 0)
    assert.equal((await issue(id, 'wrong', 'other')).status, 404)
    assert.equal((await call('invoices/' + id + '/issue', 'finance', { invoiceNo: 'missing' })).status, 400)
    assert.equal((await issue(id, 'invalid', 'finance', Buffer.from('text'))).status, 400)
    assert.equal((await issue(id, 'invalid', 'finance', Buffer.alloc(5 * 1024 * 1024 + 1))).status, 413)
    assert.equal(messages.length, 0)
    assert.equal((await call('client/payment-orders', 'bob')).data.items[0].invoice, null)
    assert.equal((await reject(id, ' ')).status, 400)
    assert.equal((await issue(id, '')).status, 400)
    await toggle(false)
    assert.equal((await request([c])).code, 'INVOICING_DISABLED')
    assert.equal((await reject(id, '请核对\n发票抬头')).status, 200)
    const rejected = (await orders()).items.filter(o => o.invoice)
    assert.equal(rejected.length, 2)
    assert.ok(rejected.every(o => o.invoice.status === 'rejected' && o.invoice.rejectReason === '请核对 发票抬头'))
    assert.equal((await issue(id, 'late')).status, 409)
    await toggle(true)
    const second = (await request([a, b])).data
    const single = (await request([c])).data
    assert.ok(single.id)
    assert.equal((await admin('?status=pending')).data.total, 2)
    assert.equal((await admin('?status=rejected')).data.items[0].orders.length, 2)
    await toggle(false)
    const issued = await Promise.all([issue(second.id, 'INV-001'), issue(second.id, 'INV-002')])
    assert.deepEqual(issued.map(r => r.status).sort(), [200, 409])
    const result = (await orders()).items.find(o => o.id === a).invoice
    assert.equal(result.status, 'issued')
    assert.equal(result.orderCount, 2)
    assert.equal(result.id, second.id)
    assert.equal((await issue(single.id, result.invoiceNo)).code, 'INVOICE_NUMBER_USED')
    assert.equal((await admin('?search=' + result.invoiceNo)).data.total, 1)
    await toggle(true)
    assert.equal((await request([a])).status, 409)
    await pool.query("UPDATE ai_payment_orders SET status = 'refunded' WHERE id = ?", [c])
    assert.equal((await issue(single.id, 'INV-003')).status, 409)
    assert.equal((await reject(single.id, '订单已退款')).status, 200)
    const [[counts]] = await pool.query("SELECT COUNT(*) AS n FROM ai_invoice_requests WHERE processed_by = 'finance'")
    assert.equal(counts.n, 3)
    assert.equal(result.mailStatus, 'sent')
    assert.equal(messages.length, 1)
    assert.equal(messages[0].recipient, 'RCPT TO:<' + personal.email + '>')
    const file = 'client/invoices/' + second.id + '/pdf/' + result.deliveryId
    assert.deepEqual((await call(file, 'alice')).pdf, document)
    assert.equal((await call(file, 'bob')).status, 404)
    assert.equal((await call(file)).status, 401)
    const change = (action, patch = {}, actor = 'finance') => call('invoices/' + second.id + '/' + action, actor, {
      deliveryId: result.deliveryId, mailAttempts: 1, reason: '测试撤销', email: 'other@example.invalid', ...patch,
    })
    assert.equal((await change('revoke', { reason: '' })).status, 400)
    assert.equal((await change('revoke', {}, 'other')).status, 404)
    assert.equal((await change('resend', {}, 'reader')).status, 403)
    assert.equal((await change('resend', { deliveryId: null })).status, 409)
    const retries = await Promise.all([change('resend'), change('resend')])
    assert.deepEqual(retries.map(r => r.status).sort(), [200, 409])
    assert.equal(messages.length, 2)
    assert.equal(messages[1].recipient, messages[0].recipient)
    assert.ok(messages[1].data.replaceAll('\n', '').includes(document.toString('base64')))
    assert.equal((await change('revoke', { mailAttempts: 2 })).data.status, 'pending')
    assert.equal((await call(file, 'alice')).status, 404)
    assert.equal((await request([b])).status, 409)
    assert.equal((await admin('?status=pending')).data.items[0].invoiceNo, '')
    mailSettings = {}
    const newPdf = await sampleDocument('Replacement')
    const reissued = (await issue(second.id, result.invoiceNo, 'finance', newPdf)).data
    assert.equal(reissued.status, 'issued')
    assert.equal(reissued.mailStatus, 'failed')
    assert.match(reissued.mailError, /SMTP/)
    const updated = (await admin('?status=issued')).data.items[0]
    assert.equal(updated.mailAttempts, 1)
    assert.equal(updated.mailStatus, 'failed')
    assert.ok(updated.revokedAt)
    assert.equal(updated.revokeReason, '测试撤销')
    assert.ok(!('revokeReason' in (await orders()).items.find(o => o.id === a).invoice))
    assert.equal((await call(file, 'alice')).status, 404)
    assert.equal((await change('revoke')).status, 409)
    assert.deepEqual((await call(file.replace(result.deliveryId, updated.deliveryId), 'alice')).pdf, newPdf)
    mailSettings = settings
    assert.equal((await change('resend', { deliveryId: updated.deliveryId })).data.mailStatus, 'sent')
    assert.equal(messages.length, 3)
    assert.ok(messages[2].data.replaceAll('\n', '').includes(newPdf.toString('base64')))
    await pool.query("UPDATE ai_invoice_deliveries SET mail_status='sending' WHERE id=?", [updated.deliveryId])
    const version = { deliveryId: updated.deliveryId, mailAttempts: 2 }
    assert.equal((await change('revoke', version)).code, 'INVOICE_MAIL_BUSY')
    assert.equal((await change('resend', version)).code, 'INVOICE_MAIL_BUSY')
    await pool.query("UPDATE ai_invoice_deliveries SET mail_started_at=NOW() - INTERVAL 6 MINUTE WHERE id=?", [updated.deliveryId])
    assert.equal((await admin('?status=issued')).data.items[0].mailStatus, 'unknown')
    assert.equal((await change('revoke', version)).status, 200)
    await pool.query("UPDATE ai_invoice_requests SET status='issued', invoice_no='LEGACY' WHERE id=?", [second.id])
    const legacy = { deliveryId: null, mailAttempts: 0 }
    assert.equal((await change('resend', legacy)).status, 400)
    assert.equal((await change('revoke', legacy)).status, 200)
    assert.equal((await orders()).items.find(o => o.id === a).invoice.status, 'pending')
    const [[audit]] = await pool.query("SELECT COUNT(*) AS n FROM ai_invoice_deliveries WHERE revoked_by='finance' AND pdf IS NULL AND active IS NULL")
    assert.equal(audit.n, 3)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await database.query('DROP DATABASE IF EXISTS ??', [name])
    await database.end()
  }
})
