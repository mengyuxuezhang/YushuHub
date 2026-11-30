import { normalizeLedgerSource } from '../services/credit-ledger-source.mjs'
import { randomUUID } from 'node:crypto'

export const mediaFailure = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode })

export async function initLikeAdminMediaSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_likeadmin_settings (
    organization_id VARCHAR(64) PRIMARY KEY, enabled BOOLEAN NOT NULL, secret_ciphertext TEXT NOT NULL,
    clone_points DECIMAL(20,6) NOT NULL, speech_points DECIMAL(20,6) NOT NULL, avatar_points DECIMAL(20,6) NOT NULL
  ) ENGINE=InnoDB`)
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_likeadmin_voices (
    id CHAR(36) NOT NULL, organization_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
    name VARCHAR(80) NOT NULL, upstream_id VARCHAR(160) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (organization_id,user_id,id), INDEX user_voices (organization_id,user_id,created_at)
  ) ENGINE=InnoDB`)
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_likeadmin_tasks (
    id CHAR(36) NOT NULL, organization_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
    project_id CHAR(36) NOT NULL DEFAULT '', kind VARCHAR(16) NOT NULL, state VARCHAR(24) NOT NULL,
    fingerprint CHAR(64) NOT NULL, provider_id VARCHAR(160) NOT NULL DEFAULT '', secret_ciphertext TEXT,
    points DECIMAL(20,6) NOT NULL, client_source VARCHAR(16) NOT NULL, cost_department_id VARCHAR(64),
    voice_name VARCHAR(80) NOT NULL DEFAULT '', audio_asset_id CHAR(64) NOT NULL DEFAULT '', error_code VARCHAR(80) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    next_poll_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (organization_id,user_id,id), INDEX project_tasks (organization_id,user_id,project_id,created_at),
    INDEX pending_tasks (state,next_poll_at)
  ) ENGINE=InnoDB`)
}

export class LikeAdminMediaRepository {
  constructor(pool) { this.pool = pool }

  async transaction(work) {
    const db = await this.pool.getConnection()
    try {
      await db.beginTransaction()
      const result = await work(db)
      await db.commit()
      return result
    } catch (error) { await db.rollback(); throw error }
    finally { db.release() }
  }

  async settings(organizationId) {
    const [[row]] = await this.pool.query('SELECT * FROM ai_likeadmin_settings WHERE organization_id=?', [organizationId])
    return row
  }

  async saveSettings(organizationId, { enabled, ciphertext, clone, speech, avatar }) {
    await this.pool.query(`INSERT INTO ai_likeadmin_settings VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE enabled=?,secret_ciphertext=COALESCE(NULLIF(?,''),secret_ciphertext),
      clone_points=?,speech_points=?,avatar_points=?`,
    [organizationId, enabled, ciphertext, clone, speech, avatar, enabled, ciphertext, clone, speech, avatar])
    return this.settings(organizationId)
  }

  async voices(user) {
    const [rows] = await this.pool.query('SELECT id,name FROM ai_likeadmin_voices WHERE organization_id=? AND user_id=? ORDER BY created_at DESC LIMIT 100', [user.organizationId, user.id])
    return rows
  }

  async voice(user, id) {
    const [[row]] = await this.pool.query('SELECT * FROM ai_likeadmin_voices WHERE organization_id=? AND user_id=? AND id=?', [user.organizationId, user.id, id])
    return row
  }

  async task(user, id, db = this.pool, lock = false) {
    const [[row]] = await db.query(`SELECT * FROM ai_likeadmin_tasks WHERE organization_id=? AND user_id=? AND id=?${lock ? ' FOR UPDATE' : ''}`, [user.organizationId, user.id, id])
    if (!row) throw mediaFailure('LIKEADMIN_TASK_NOT_FOUND', 404)
    return row
  }

  async history(user, projectId) {
    const [rows] = await this.pool.query("SELECT * FROM ai_likeadmin_tasks WHERE organization_id=? AND user_id=? AND project_id=? AND kind='avatar' ORDER BY created_at DESC LIMIT 20", [user.organizationId,user.id,projectId])
    return rows
  }

  async reserve(user, { id, kind, projectId = '', fingerprint, confirmedPoints, voiceName = '', audioAssetId = '' }) {
    return this.transaction(async db => {
      const [[account]] = await db.query("SELECT credit_balance,cost_department_id FROM ai_end_users WHERE organization_id=? AND id=? AND status='enabled' FOR UPDATE", [user.organizationId,user.id])
      if (!account) throw mediaFailure('LIKEADMIN_FORBIDDEN', 403)
      const [[previous]] = await db.query('SELECT * FROM ai_likeadmin_tasks WHERE organization_id=? AND user_id=? AND id=? FOR UPDATE', [user.organizationId,user.id,id])
      if (previous) {
        if (previous.kind !== kind || previous.fingerprint !== fingerprint) throw mediaFailure('LIKEADMIN_IDEMPOTENCY_CONFLICT')
        return { task: previous, created: false }
      }
      const [[settings]] = await db.query('SELECT * FROM ai_likeadmin_settings WHERE organization_id=? FOR UPDATE', [user.organizationId])
      if (!settings?.enabled || !settings.secret_ciphertext) throw mediaFailure('LIKEADMIN_DISABLED')
      const points = Number(settings[kind + '_points'])
      if (confirmedPoints !== undefined && points !== confirmedPoints) throw mediaFailure('LIKEADMIN_PRICE_CHANGED')
      if (Number(account.credit_balance) < points) throw mediaFailure('ADMIN_CREDITS_EXHAUSTED',402)
      await db.query('UPDATE ai_end_users SET credit_balance=credit_balance-? WHERE organization_id=? AND id=?', [points,user.organizationId,user.id])
      await db.query(`INSERT INTO ai_likeadmin_tasks
        (id,organization_id,user_id,project_id,kind,state,fingerprint,secret_ciphertext,points,client_source,cost_department_id,voice_name,audio_asset_id)
        VALUES (?,?,?,?,?,'submitting',?,?,?,?,?,?,?)`,
      [id,user.organizationId,user.id,projectId,kind,fingerprint,settings.secret_ciphertext,points,normalizeLedgerSource(user.ledgerClientSource),account.cost_department_id || 'default',voiceName,audioAssetId])
      return { task: await this.task(user,id,db), created: true }
    })
  }

  async submitted(user,id,providerId) {
    await this.pool.query("UPDATE ai_likeadmin_tasks SET provider_id=?,state='running' WHERE organization_id=? AND user_id=? AND id=? AND state IN ('submitting','outcome_unknown')", [providerId,user.organizationId,user.id,id])
    return this.task(user,id)
  }

  async finish(user,id,state,{ upstreamVoiceId, errorCode = '' } = {}) {
    return this.transaction(async db => {
      await db.query('SELECT id FROM ai_end_users WHERE organization_id=? AND id=? FOR UPDATE',[user.organizationId,user.id])
      const row = await this.task(user,id,db,true)
      if (['completed','failed'].includes(row.state)) return row
      if (state === 'outcome_unknown') {
        await db.query("UPDATE ai_likeadmin_tasks SET state=?,error_code=? WHERE organization_id=? AND user_id=? AND id=?", [state,errorCode,user.organizationId,user.id,id])
      } else {
        if (state === 'failed') await db.query('UPDATE ai_end_users SET credit_balance=credit_balance+? WHERE organization_id=? AND id=?', [row.points,user.organizationId,user.id])
        if (state === 'completed') {
          if (row.kind === 'clone') {
            await db.query('INSERT INTO ai_likeadmin_voices (id,organization_id,user_id,name,upstream_id) VALUES (?,?,?,?,?)', [id,user.organizationId,user.id,row.voice_name,upstreamVoiceId])
          }
          const [[account]] = await db.query('SELECT credit_balance FROM ai_end_users WHERE organization_id=? AND id=?', [user.organizationId,user.id])
          await db.query(`INSERT INTO ai_credit_ledger
            (id,user_id,organization_id,change_type,points_delta,balance_after,request_id,billing_type,deduct_status,note,client_source,cost_department_id)
            VALUES (?,?,?,'consume',?,?,?,'likeadmin_media','succeeded',?,?,?)`,
          [randomUUID(),user.id,user.organizationId,-Number(row.points),account.credit_balance,id,({clone:'LikeAdmin 音色克隆',speech:'LikeAdmin 配音',avatar:'LikeAdmin 数字人'})[row.kind],row.client_source,row.cost_department_id])
        }
        await db.query('UPDATE ai_likeadmin_tasks SET state=?,error_code=?,secret_ciphertext=NULL WHERE organization_id=? AND user_id=? AND id=?', [state,errorCode,user.organizationId,user.id,id])
      }
      return this.task(user,id,db)
    })
  }

  async due() {
    // Interrupted submissions have an ambiguous upstream outcome and cannot be replayed.
    await this.pool.query("UPDATE ai_likeadmin_tasks SET state='outcome_unknown',error_code='LIKEADMIN_INTERRUPTED' WHERE state='submitting' AND created_at < CURRENT_TIMESTAMP(3) - INTERVAL 5 MINUTE")
    const [rows] = await this.pool.query("SELECT * FROM ai_likeadmin_tasks WHERE state='running' AND next_poll_at<=CURRENT_TIMESTAMP(3) ORDER BY next_poll_at LIMIT 10")
    return rows
  }

  async claim(row) {
    const [result] = await this.pool.query("UPDATE ai_likeadmin_tasks SET next_poll_at=CURRENT_TIMESTAMP(3)+INTERVAL 90 SECOND WHERE organization_id=? AND user_id=? AND id=? AND state='running' AND next_poll_at<=CURRENT_TIMESTAMP(3)",[row.organization_id,row.user_id,row.id])
    return result.affectedRows === 1
  }

  async reschedule(row) {
    await this.pool.query("UPDATE ai_likeadmin_tasks SET next_poll_at=CURRENT_TIMESTAMP(3)+INTERVAL 10 SECOND WHERE organization_id=? AND user_id=? AND id=? AND state='running'",[row.organization_id,row.user_id,row.id])
  }
}
