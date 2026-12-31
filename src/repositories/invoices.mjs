import { db } from '../db/pool.mjs'
import { parsePagination, pageResult } from '../utils/pagination.mjs'
import { buildListSearch } from '../services/list-search.mjs'

export async function invoicingEnabled(ownerId, connection) {
  const [[row]] = await (connection || db()).query(
    'SELECT enabled FROM ai_invoice_settings WHERE owner_user_id = ?' + (connection ? ' LOCK IN SHARE MODE' : ''),
    [ownerId],
  )
  return Boolean(row?.enabled)
}

export async function setInvoicingEnabled(ownerId, actorId, enabled) {
  await db().query(
    `INSERT INTO ai_invoice_settings (owner_user_id, enabled, updated_by) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE enabled = ?, updated_by = ?`, [ownerId, enabled, actorId, enabled, actorId],
  )
  return { enabled }
}

// Stale claims (e.g. an interrupted process) can be retried. Never infer delivery from a timeout.
const mailState = `CASE WHEN d.mail_status = 'sending' AND d.mail_started_at < NOW(3) - INTERVAL 5 MINUTE
  THEN 'unknown' ELSE d.mail_status END AS mail_state`
const deliveryJoin = "LEFT JOIN ai_invoice_deliveries d ON d.invoice_id = i.id AND d.active = 1 AND i.status = 'issued'"

function invoiceInfo(row) {
  return {
    id: row.id, status: row.status, titleType: row.title_type, title: row.title,
    taxId: row.tax_id, email: row.email, amountFen: Number(row.amount_fen), orderCount: row.order_count,
    deliveryId: row.delivery_id || null, mailStatus: row.mail_state || null,
    invoiceNo: row.invoice_no || '', rejectReason: row.reject_reason,
    createdAt: row.created_at, processedAt: row.processed_at,
  }
}

function orderInfo(row) {
  return {
    id: row.order_id, orderNo: row.order_no, cardName: row.card_name, packageName: row.package_name,
    amountFen: Number(row.order_amount_fen),
  }
}

const orderColumns = 'o.id AS order_id, o.order_no, o.card_name, o.package_name, o.amount_fen AS order_amount_fen'

export async function listClientOrders(ownerId, userId, query) {
  const pagination = parsePagination(query)
  const [[{ total }]] = await db().query(
    'SELECT COUNT(*) AS total FROM ai_payment_orders WHERE owner_user_id = ? AND user_id = ?', [ownerId, userId],
  )
  // Only expose display fields. Never return provider credentials, payment URLs or raw callbacks.
  const [rows] = await db().query(
    `SELECT ${orderColumns}, o.provider, o.currency, o.status AS order_status,
            o.created_at AS order_created_at, o.paid_at, i.*, d.id AS delivery_id, ${mailState}
       FROM ai_payment_orders o
       LEFT JOIN ai_invoice_requests i ON i.owner_user_id = o.owner_user_id AND i.user_id = o.user_id
         AND i.id = (SELECT l.invoice_id FROM ai_invoice_orders l WHERE l.order_id = o.id ORDER BY l.id DESC LIMIT 1)
       ${deliveryJoin}
      WHERE o.owner_user_id = ? AND o.user_id = ?
      ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`,
    [ownerId, userId, pagination.pageSize, pagination.offset],
  )
  const items = rows.map(row => ({
    ...orderInfo(row), provider: row.provider, currency: row.currency, status: row.order_status,
    createdAt: row.order_created_at, paidAt: row.paid_at, invoice: row.id ? invoiceInfo(row) : null,
  }))
  return { ...pageResult(items, total, pagination), enabled: await invoicingEnabled(ownerId) }
}

export async function listInvoices(ownerId, query) {
  const pagination = parsePagination(query)
  const params = [ownerId]
  const where = ['i.owner_user_id = ?']
  if (['pending', 'issued', 'rejected'].includes(query.status)) {
    where.push('i.status = ?')
    params.push(query.status)
  }
  const search = buildListSearch({ search: query.search }, {
    invoice: ['i.id', 'i.title', 'i.email', 'i.invoice_no', 'u.username', 'u.display_name'],
  })
  if (search.clause) {
    where.push(`(${search.clause} OR EXISTS (
      SELECT 1 FROM ai_invoice_orders l JOIN ai_payment_orders o ON o.id = l.order_id
       WHERE l.invoice_id = i.id AND o.owner_user_id = i.owner_user_id AND o.user_id = i.user_id AND o.order_no LIKE ?
    ))`)
    params.push(...search.params, `%${search.search}%`)
  }
  const from = 'FROM ai_invoice_requests i LEFT JOIN ai_end_users u ON u.id = i.user_id'
  const filter = `WHERE ${where.join(' AND ')}`
  const [[{ total }]] = await db().query(`SELECT COUNT(*) AS total ${from} ${filter}`, params)
  const [rows] = await db().query(
    `SELECT i.*, u.username, u.display_name, d.id AS delivery_id, ${mailState},
            d.mail_attempts, d.mail_error, d.last_sent_at,
            revoked.revoked_at, revoked.revoke_reason
       ${from} ${deliveryJoin}
       LEFT JOIN ai_invoice_deliveries revoked ON revoked.id = (
         SELECT h.id FROM ai_invoice_deliveries h WHERE h.invoice_id = i.id AND h.active IS NULL
          ORDER BY h.revoked_at DESC, h.id DESC LIMIT 1
       ) ${filter} ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`,
    [...params, pagination.pageSize, pagination.offset],
  )
  const items = rows.map(row => ({
    ...invoiceInfo(row), mailAttempts: row.mail_attempts || 0, mailError: row.mail_error || '',
    lastSentAt: row.last_sent_at, revokedAt: row.revoked_at, revokeReason: row.revoke_reason || '',
    userId: row.user_id, username: row.username || '', displayName: row.display_name || '', orders: [],
  }))
  if (items.length) {
    const byId = new Map(items.map(item => [item.id, item]))
    const [orders] = await db().query(
      `SELECT l.invoice_id, ${orderColumns} FROM ai_invoice_orders l
         JOIN ai_invoice_requests i ON i.id = l.invoice_id
         JOIN ai_payment_orders o ON o.id = l.order_id AND o.owner_user_id = i.owner_user_id AND o.user_id = i.user_id
        WHERE i.owner_user_id = ? AND l.invoice_id IN (?) ORDER BY l.id`,
      [ownerId, [...byId.keys()]],
    )
    for (const order of orders) byId.get(order.invoice_id).orders.push(orderInfo(order))
  }
  return { ...pageResult(items, total, pagination), enabled: await invoicingEnabled(ownerId) }
}

export async function lockOrders(conn, ownerId, userId, orderIds) {
  const [rows] = await conn.query(
    `SELECT id, status, currency, amount_fen FROM ai_payment_orders
      WHERE owner_user_id = ? AND user_id = ? AND id IN (?) ORDER BY id FOR UPDATE`,
    [ownerId, userId, orderIds],
  )
  return rows
}

export async function insertInvoice(conn, ownerId, userId, id, amountFen, input) {
  const { orderIds, titleType, title, taxId, email } = input
  await conn.query(
    `INSERT INTO ai_invoice_requests (id, owner_user_id, user_id, title_type, title, tax_id, email, amount_fen, order_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ownerId, userId, titleType, title, taxId, email, amountFen, orderIds.length],
  )
  await conn.query('INSERT INTO ai_invoice_orders (invoice_id, order_id) VALUES ?', [orderIds.map(orderId => [id, orderId])])
}

export async function lockInvoice(conn, ownerId, id) {
  const [[row]] = await conn.query(
    'SELECT user_id, status, amount_fen, order_count, email, invoice_no FROM ai_invoice_requests WHERE id = ? AND owner_user_id = ? FOR UPDATE',
    [id, ownerId],
  )
  return row
}

export async function invoiceOrderIds(conn, id) {
  const [links] = await conn.query('SELECT order_id FROM ai_invoice_orders WHERE invoice_id = ? AND active = 1', [id])
  return links.map(link => link.order_id)
}

export async function finishInvoice(conn, ownerId, actorId, id, status, invoiceNo, reason) {
  await conn.query(
    `UPDATE ai_invoice_requests SET status = ?, invoice_no = ?, reject_reason = ?, processed_by = ?, processed_at = CURRENT_TIMESTAMP(3)
      WHERE id = ? AND owner_user_id = ? AND status = 'pending'`,
    [status, invoiceNo, reason, actorId, id, ownerId],
  )
  if (status === 'rejected') {
    await conn.query('UPDATE ai_invoice_orders SET active = NULL WHERE invoice_id = ?', [id])
  }
}
