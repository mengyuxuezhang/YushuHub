import { setTimeout as sleep } from 'node:timers/promises'

const transient = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'EAI_AGAIN'])

// Only retry the probe. Never replay migrations or writes after a connection loss.
export async function waitForDatabase(pool, delay = sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query('SELECT 1')
      return
    } catch (error) {
      if (!transient.has(error.code)) throw error
      if (attempt === 1 || attempt % 12 === 0) {
        console.warn('[ai-admin] waiting for MySQL', error.code, attempt)
      }
      await delay(Math.min(5000, attempt * 1000))
    }
  }
}
