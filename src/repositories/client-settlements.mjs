// Keep upstream request_id intact. A caller-supplied correlation ID is never a debit key.
export function clientRequestId(value) {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value : null
}

export function settlementQuery(body) {
  const { kind, requestIds } = body || {}
  if (!['model', 'voice'].includes(kind) || !Array.isArray(requestIds) || !requestIds.length ||
      requestIds.length > (kind === 'voice' ? 1 : 128) || !requestIds.every(clientRequestId)) return null
  return { kind, requestIds: [...new Set(requestIds)] }
}

export async function readSettlements(pool, user, { kind, requestIds }) {
  const scope = [user.id, String(user.organizationId || '')]
  if (kind === 'voice') {
    const [[task]] = await pool.query(
      `SELECT id,status,points_settled FROM ai_voice_operations
       WHERE user_id=? AND organization_id=? AND operation_type='synthesize' AND idempotency_key=? LIMIT 1`,
      [...scope, requestIds[0]])
    if (!task || !['succeeded', 'failed'].includes(task.status)) return { items: [] }
    const points = Number(task.points_settled)
    // finish() returns the hold atomically on failure.
    return { items: [{ requestId: requestIds[0], transactionId: task.id, chargedPoints: points,
      status: task.status === 'failed' ? 'refunded' : points ? 'settled' : 'free' }] }
  }

  const [rows] = await pool.query(
    `SELECT id,client_request_id,points_delta,deduct_status,prompt_tokens,completion_tokens,total_tokens
     FROM ai_credit_ledger WHERE user_id=? AND organization_id=? AND client_request_id IN (?)
     AND change_type='consume' AND deduct_status IN ('succeeded','missing_usage','failed') LIMIT 513`,
    [...scope, requestIds])
  if (rows.length > 512) throw new Error('SETTLEMENT_LIMIT')
  return { items: rows.map(row => {
    const points = Math.max(0, -Number(row.points_delta))
    return { requestId: row.client_request_id, transactionId: row.id, chargedPoints: points,
      status: points ? 'settled' : row.deduct_status === 'succeeded' ? 'free' : 'not_charged',
      ...(row.deduct_status === 'succeeded' && Number(row.total_tokens) > 0 && {
        inputTokens: Number(row.prompt_tokens), outputTokens: Number(row.completion_tokens), totalTokens: Number(row.total_tokens),
      }) }
  }) }
}
