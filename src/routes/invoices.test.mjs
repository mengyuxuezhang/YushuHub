import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

const databaseUrl = process.env.TEST_INVOICE_MYSQL_URL

test('invoice flow enforces permissions, tenant isolation, atomic batches, reapplication and finality', { skip: !databaseUrl }, async () => {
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
    const deps = { keyOwnerUserIdForEndUser: async () => 'shop' }
    registerInvoiceRoutes(app, deps)
    registerPaymentRoutes(app, deps)
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
    async function call(path, actor, body) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', ...(actor ? path.startsWith('client/') ? { authorization: 'Bearer ' + actor } : { 'x-admin': actor } : {}) },
        body: body && JSON.stringify(body),
      })
      return { status: res.status, ...await res.json() }
    }
    const orders = async () => (await call('client/payment-orders', 'alice')).data
    const request = (orderIds, fields = personal) => call('client/invoices', 'alice', { ...fields, orderIds, amountFen: 77777, userId: 'bob' })
    const toggle = enabled => call('invoices/settings', 'finance', { enabled, ownerUserId: 'other' })
    const admin = (query = '') => call('invoices' + query, 'finance')
    const issue = (id, invoiceNo) => call('invoices/' + id + '/issue', 'finance', { invoiceNo })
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
    assert.equal((await call('invoices/' + id + '/issue', 'other', { invoiceNo: 'wrong' })).status, 404)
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
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await database.query('DROP DATABASE IF EXISTS ??', [name])
    await database.end()
  }
})
