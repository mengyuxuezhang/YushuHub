import { randomUUID } from 'node:crypto'
import { db } from '../db/pool.mjs'
import { membershipTransaction } from '../db/transaction-retry.mjs'
import {
  finishInvoice, insertInvoice, invoiceOrderIds, invoicingEnabled, lockInvoice, lockOrders, setInvoicingEnabled,
} from '../repositories/invoices.mjs'
import { claimResend, clientDocument, lockDelivery, revokeDocument, storeDocument } from '../repositories/invoice-delivery.mjs'
import { validInvoicePdf } from './invoice-pdf.mjs'
import { deliverInvoice } from './invoice-mail.mjs'

export class InvoiceError extends Error {
  constructor(message, status = 400, code = 'INVALID_INVOICE_INPUT') {
    super(message)
    this.status = status
    this.code = code
  }
}

function textField(value, max, message) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max || /[\u0000-\u001f\u007f\u2028\u2029]/.test(text)) throw new InvoiceError(message)
  return text
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const recipient = /^(?!\.)(?!.*\.\.)[a-z0-9_'+.-]*[a-z0-9_+-]@(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/i

export function invoiceInput(input = {}) {
  if (!Array.isArray(input.orderIds) || !input.orderIds.length || input.orderIds.length > 50) {
    throw new InvoiceError('每次请选择 1 至 50 笔订单')
  }
  const orderIds = input.orderIds.map(id => {
    if (typeof id !== 'string' || !uuid.test(id)) throw new InvoiceError('订单编号格式有误')
    return id.toLowerCase()
  })
  if (new Set(orderIds).size !== orderIds.length) throw new InvoiceError('请勿重复选择订单')

  const title = textField(input.title, 120, '请填写有效的发票抬头，最多 120 个字符')
  const titleType = input.titleType
  if (!['personal', 'company'].includes(titleType)) throw new InvoiceError('请选择个人或企业抬头')
  const taxId = typeof input.taxId === 'string' ? input.taxId.trim().toUpperCase() : ''
  if (titleType === 'company' && !/^[A-Z0-9]{15,20}$/.test(taxId)) {
    throw new InvoiceError('请填写 15 至 20 位字母或数字组成的企业税号')
  }
  if (titleType === 'personal' && taxId) throw new InvoiceError('个人抬头无需填写税号')
  const email = textField(input.email, 254, '请填写有效的收票邮箱')
  if (!recipient.test(email)) throw new InvoiceError('请填写有效的收票邮箱')
  return { orderIds, titleType, title, taxId, email }
}

function orderConflict() {
  return new InvoiceError('所选订单中有订单无法开票或已申请，请刷新后重试', 409, 'INVOICE_ORDER_CONFLICT')
}

export function invoiceAmount(rows, expectedCount) {
  if (!expectedCount || rows.length !== expectedCount) throw orderConflict()
  let total = 0
  for (const row of rows) {
    const amount = Number(row.amount_fen)
    if (!['paid', 'fulfilled'].includes(row.status) || row.currency !== 'CNY' ||
        !Number.isSafeInteger(amount) || amount <= 0) throw orderConflict()
    total += amount
  }
  if (!Number.isSafeInteger(total)) throw orderConflict()
  return total
}

export function saveInvoiceSettings(ownerId, actorId, enabled) {
  if (typeof enabled !== 'boolean') throw new InvoiceError('请明确选择是否开启开票')
  return setInvoicingEnabled(ownerId, actorId, enabled)
}

export async function requestInvoice(ownerId, userId, input) {
  const fields = invoiceInput(input)
  return membershipTransaction(db(), async conn => {
    // Keep the setting stable until commit. Concurrent applications may share this read lock.
    if (!await invoicingEnabled(ownerId, conn)) {
      throw new InvoiceError('暂时不支持开票，请稍后再试。', 403, 'INVOICING_DISABLED')
    }
    const orders = await lockOrders(conn, ownerId, userId, fields.orderIds)
    const amountFen = invoiceAmount(orders, fields.orderIds.length)
    const id = randomUUID()
    try {
      await insertInvoice(conn, ownerId, userId, id, amountFen, fields)
    } catch (error) {
      // A single occupied order rolls back both the request and every new link.
      if (error.code === 'ER_DUP_ENTRY') throw orderConflict()
      throw error
    }
    return { id, status: 'pending' }
  })
}

export async function processInvoice(ownerId, actorId, id, status, input, file, getPlatformSettings) {
  if (!uuid.test(id) || !['issued', 'rejected'].includes(status)) throw new InvoiceError('无效的开票操作')
  const issue = status === 'issued'
  const invoiceNo = issue ? textField(input.invoiceNo, 64, '请填写发票号码，最多 64 个字符') : null
  const reason = issue ? '' : textField(
    typeof input.rejectReason === 'string' ? input.rejectReason.replace(/[\r\n]+/g, ' ') : '',
    500, '请填写驳回原因，最多 500 个字符',
  )
  if (issue && !await validInvoicePdf(file)) throw new InvoiceError('请上传有效、未加密的发票 PDF 文件，大小不超过 5 MB')
  const result = await membershipTransaction(db(), async conn => {
    const row = await lockInvoice(conn, ownerId, id)
    if (!row) throw new InvoiceError('开票申请不存在', 404, 'INVOICE_NOT_FOUND')
    if (row.status !== 'pending') throw new InvoiceError('该申请已处理，请刷新列表', 409, 'INVOICE_PROCESSED')
    if (issue) {
      const ids = await invoiceOrderIds(conn, id)
      if (!ids.length || ids.length !== row.order_count) throw orderConflict()
      const orders = await lockOrders(conn, ownerId, row.user_id, ids)
      if (invoiceAmount(orders, ids.length) !== Number(row.amount_fen)) throw orderConflict()
    }
    try {
      await finishInvoice(conn, ownerId, actorId, id, status, invoiceNo, reason)
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') throw new InvoiceError('此发票号码已登记，请核对后重试', 409, 'INVOICE_NUMBER_USED')
      throw error
    }
    if (!issue) return { id, status }
    const deliveryId = randomUUID()
    await storeDocument(conn, id, deliveryId, actorId, invoiceNo, file.buffer)
    return { id, deliveryId, attempt: 1, number: invoiceNo, email: row.email, amountFen: Number(row.amount_fen), pdf: file.buffer }
  })
  return issue ? deliverInvoice(result, getPlatformSettings) : result
}

export async function invoiceDocument(ownerId, userId, id, deliveryId) {
  const pdf = uuid.test(id) && uuid.test(deliveryId) && await clientDocument(ownerId, userId, id, deliveryId)
  if (!pdf) throw new InvoiceError('发票文件不可用，请刷新订单', 404, 'INVOICE_PDF_UNAVAILABLE')
  return pdf
}

export async function changeDelivery(ownerId, actorId, id, action, input, getPlatformSettings) {
  if (!uuid.test(id) || !['resend', 'revoke'].includes(action)) throw new InvoiceError('无效的开票操作')
  const revoke = action === 'revoke'
  const reason = revoke ? textField(
    typeof input.reason === 'string' ? input.reason.replace(/[\r\n]+/g, ' ') : '',
    500, '请填写撤销原因，最多 500 个字符',
  ) : ''
  const result = await membershipTransaction(db(), async conn => {
    const row = await lockInvoice(conn, ownerId, id)
    if (!row) throw new InvoiceError('开票申请不存在', 404, 'INVOICE_NOT_FOUND')
    const delivery = await lockDelivery(conn, id, !revoke)
    if (row.status !== 'issued' || (delivery?.id ?? null) !== input.deliveryId ||
        (delivery?.mail_attempts ?? 0) !== input.mailAttempts) {
      throw new InvoiceError('开票记录已变更，请刷新后重试', 409, 'INVOICE_PROCESSED')
    }
    if (delivery?.busy) throw new InvoiceError('邮件正在发送，请稍后刷新', 409, 'INVOICE_MAIL_BUSY')
    if (revoke) {
      await revokeDocument(conn, id, actorId, reason, delivery?.id)
      return { id, status: 'pending' }
    }
    if (!delivery?.pdf) throw new InvoiceError('该记录没有 PDF，请撤销后重新上传发票')
    await claimResend(conn, delivery.id, actorId)
    return {
      id, deliveryId: delivery.id, attempt: delivery.mail_attempts + 1, email: row.email,
      number: row.invoice_no, amountFen: Number(row.amount_fen), pdf: delivery.pdf,
    }
  })
  return revoke ? result : deliverInvoice(result, getPlatformSettings)
}
