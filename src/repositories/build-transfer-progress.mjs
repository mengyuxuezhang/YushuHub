import { randomUUID } from 'node:crypto'

// The parent row can contain several MiB of embedded branding. In MySQL ROW/FULL
// even changing a single byte on that row logs the entire before and after image.
export function createBuildTransfer(database, buildId) {
  const attemptId = randomUUID()
  let sequence = 0
  let lastReport

  async function report(progress) {
    const now = Date.now()
    if (lastReport && now - lastReport.time < 1000 &&
        progress.status === lastReport.status && progress.currentFile === lastReport.file &&
        progress.currentFilePercent < 100) return
    lastReport = { time: now, status: progress.status, file: progress.currentFile }
    const next = ++sequence
    // Concurrent upload callbacks can finish out of order. Only the owner of
    // the current attempt can advance it, never recreate it after cancellation.
    await database.query(
      `UPDATE ai_build_transfer_progress SET progress_json = ?, report_seq = ?
       WHERE build_id = ? AND attempt_id = ? AND report_seq < ?`,
      [JSON.stringify(progress), next, buildId, attemptId, next],
    )
  }
  return { attemptId, report }
}

// Start/finish and retry/cancel keep a durable snapshot in the legacy column.
// Update both rows in one transaction so readers cannot observe a stale overlay.
export async function persistTransferTransition(database, buildId, sql, values, { startAttempt, finishAttempt }) {
  const connection = await database.getConnection()
  try {
    await connection.beginTransaction()
    const [result] = await connection.query(sql, values)
    if (!result.affectedRows) {
      await connection.rollback()
      return false
    }
    if (startAttempt) {
      await connection.query(
        `INSERT INTO ai_build_transfer_progress (build_id, attempt_id) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE attempt_id = ?, progress_json = NULL, report_seq = 0`,
        [buildId, startAttempt, startAttempt],
      )
    } else {
      const [removed] = await connection.query(
        'DELETE FROM ai_build_transfer_progress WHERE build_id = ?' + (finishAttempt ? ' AND attempt_id = ?' : ''),
        finishAttempt ? [buildId, finishAttempt] : [buildId],
      )
      if (finishAttempt && !removed.affectedRows) {
        await connection.rollback()
        return false
      }
    }
    await connection.commit()
    return true
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}

export function liveTransferColumn(prefix = '') {
  if (!['', 'b.'].includes(prefix)) throw new Error('Invalid build table prefix')
  const build = prefix || 'ai_builds.'
  return `CASE WHEN ${build}status = 'running' OR ${build}release_status = 'publishing'
    THEN (SELECT progress_json FROM ai_build_transfer_progress WHERE build_id = ${build}id)
    END AS live_transfer_progress`
}
