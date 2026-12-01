import { randomUUID } from 'node:crypto'
import { db } from '../db/pool.mjs'

const defaultConfig = { enabled: false, rewardPoints: 50 }
const dayLength = 86_400_000
const chinaOffset = 8 * 3_600_000

function dayAt(now = Date.now()) {
  const localTime = now + chinaOffset
  return {
    date: new Date(localTime).toISOString().slice(0, 10),
    resetsAt: new Date((Math.floor(localTime / dayLength) + 1) * dayLength - chinaOffset).toISOString(),
  }
}

async function readConfig(connection, organizationId, lock = false) {
  if (!organizationId) return { ...defaultConfig }
  const [[row]] = await connection.query(
    `SELECT enabled, reward_points FROM ai_daily_check_in_settings WHERE organization_id = ?${lock ? ' LOCK IN SHARE MODE' : ''}`,
    [organizationId],
  )
  return row ? { enabled: Boolean(row.enabled), rewardPoints: Number(row.reward_points) } : { ...defaultConfig }
}

export function getDailyCheckInConfig(organizationId) {
  return readConfig(db(), organizationId)
}

export async function saveDailyCheckInConfig(organizationId, { enabled, rewardPoints }) {
  await db().query(
    `INSERT INTO ai_daily_check_in_settings (organization_id, enabled, reward_points) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE enabled = ?, reward_points = ?`,
    [organizationId, enabled, rewardPoints, enabled, rewardPoints],
  )
  return { enabled, rewardPoints }
}

export async function getDailyCheckInStatus(organizationId, userId) {
  const config = await readConfig(db(), organizationId)
  const { date, resetsAt } = dayAt()
  const status = { ...config, claimed: false, resetsAt }
  if (!config.enabled) return status
  const [[receipt]] = await db().query('SELECT user_id FROM ai_daily_check_in_claims WHERE user_id = ? AND claim_date = ?', [userId, date])
  return { ...status, claimed: Boolean(receipt) }
}

export async function claimDailyCheckIn(userId) {
  const connection = await db().getConnection()
  try {
    await connection.beginTransaction()
    // Serialize claims and all balance changes for this account.
    const [[user]] = await connection.query('SELECT status, credit_balance, organization_id FROM ai_end_users WHERE id = ? FOR UPDATE', [userId])
    if (user?.status !== 'enabled') {
      throw Object.assign(new Error('未登录或账号已停用'), { statusCode: 401 })
    }
    const config = await readConfig(connection, user.organization_id, true)
    const { date, resetsAt } = dayAt()
    const state = { ...config, claimed: false, resetsAt }
    let result = { outcome: 'disabled', state }
    if (config.enabled) {
      const [[prior]] = await connection.query(
        'SELECT user_id FROM ai_daily_check_in_claims WHERE user_id = ? AND claim_date = ?', [userId, date],
      )
      state.claimed = true
      if (prior) {
        result = { outcome: 'already_claimed', state, balance: Number(user.credit_balance) }
      } else {
        const ledgerId = `ledger-${randomUUID()}`
        const reward = config.rewardPoints
        await connection.query('INSERT INTO ai_daily_check_in_claims (user_id, claim_date, reward_points) VALUES (?, ?, ?)', [userId, date, reward])
        await connection.query('UPDATE ai_end_users SET credit_balance = credit_balance + ? WHERE id = ?', [reward, userId])
        const [[updated]] = await connection.query('SELECT credit_balance FROM ai_end_users WHERE id = ?', [userId])
        await connection.query(
          `INSERT INTO ai_credit_ledger (id, user_id, change_type, points_delta, balance_after, note)
           VALUES (?, ?, 'daily_check_in', ?, ?, '每日签到奖励')`,
          [ledgerId, userId, reward, updated.credit_balance],
        )
        result = { outcome: 'granted', state, awardedPoints: reward, balance: Number(updated.credit_balance) }
      }
    }
    await connection.commit()
    return result
  } catch (error) {
    await connection.rollback()
    throw error
  } finally {
    connection.release()
  }
}
