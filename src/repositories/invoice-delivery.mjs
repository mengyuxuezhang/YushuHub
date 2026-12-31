import { db } from '../db/pool.mjs'

export async function storeDocument(conn, id, deliveryId, actor, number, pdf) {
  await conn.execute(
    `INSERT INTO ai_invoice_deliveries
      (id, invoice_id, invoice_no, pdf, issued_by, issued_at, mail_status, mail_attempts, mail_started_at, mail_actor)
     VALUES (?, ?, ?, ?, ?, NOW(3), 'sending', 1, NOW(3), ?)`,
    [deliveryId, id, number, pdf, actor, actor],
  )
}

export async function clientDocument(ownerId, userId, id, deliveryId) {
  const [[row]] = await db().query(
    `SELECT d.pdf FROM ai_invoice_requests i JOIN ai_invoice_deliveries d ON d.invoice_id = i.id
      WHERE i.owner_user_id = ? AND i.user_id = ? AND i.id = ? AND i.status = 'issued' AND d.id = ? AND d.active = 1`,
    [ownerId, userId, id, deliveryId],
  )
  return row?.pdf
}

// All delivery changes take the application lock before the document lock.
export async function lockDelivery(conn, id, includeFile) {
  const [[row]] = await conn.query(
    `SELECT id, mail_attempts, mail_status = 'sending' AND mail_started_at >= NOW(3) - INTERVAL 5 MINUTE AS busy
            ${includeFile ? ', pdf' : ''}
       FROM ai_invoice_deliveries WHERE invoice_id = ? AND active = 1 FOR UPDATE`, [id],
  )
  return row
}

export async function claimResend(conn, deliveryId, actor) {
  await conn.query(
    `UPDATE ai_invoice_deliveries
        SET mail_status = 'sending', mail_attempts = mail_attempts + 1, mail_started_at = NOW(3), mail_actor = ?, mail_error = NULL
      WHERE id = ? AND active = 1`, [actor, deliveryId],
  )
}

export async function finishMail(deliveryId, attempt, error) {
  const [result] = await db().query(
    `UPDATE ai_invoice_deliveries SET mail_status = ?, mail_error = ?,
            last_sent_at = IF(? IS NULL, NOW(3), last_sent_at)
      WHERE id = ? AND active = 1 AND mail_status = 'sending' AND mail_attempts = ?`,
    [error ? 'failed' : 'sent', error, error, deliveryId, attempt],
  )
  return result.affectedRows === 1
}

export async function revokeDocument(conn, id, actor, reason, deliveryId) {
  if (deliveryId) {
    await conn.query(
      `UPDATE ai_invoice_deliveries SET active = NULL, pdf = NULL, revoked_at = NOW(3), revoked_by = ?, revoke_reason = ?
        WHERE id = ? AND invoice_id = ? AND active = 1`,
      [actor, reason, deliveryId, id],
    )
  } else {
    // Legacy registrations did not have an attachment or a mail record.
    await conn.query(
      `INSERT INTO ai_invoice_deliveries
        (id, invoice_id, active, invoice_no, issued_by, issued_at, revoked_at, revoked_by, revoke_reason)
       SELECT UUID(), id, NULL, invoice_no, processed_by, processed_at, NOW(3), ?, ? FROM ai_invoice_requests WHERE id = ?`,
      [actor, reason, id],
    )
  }
  await conn.query(
    `UPDATE ai_invoice_requests SET status = 'pending', invoice_no = NULL, processed_at = NULL, processed_by = NULL
      WHERE id = ? AND status = 'issued'`, [id],
  )
}
