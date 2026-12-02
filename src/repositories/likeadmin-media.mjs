import { normalizeLedgerSource } from '../services/credit-ledger-source.mjs'
import { randomUUID } from 'node:crypto'
import { selectEligibleModelKeys } from '../services/model-key-scope.mjs'
import { LIKEADMIN_MODELS, LIKEADMIN_ORIGIN, LIKEADMIN_SPEECH_MAX_CHARACTERS, likeAdminAccountId, likeAdminProviderId } from '../services/likeadmin-models.mjs'
import { quotePricing, usageEvent } from '../services/compound-pricing.mjs'
import { PricingPlanRepository } from './pricing-plans.mjs'
import { settledCost, settledSale } from '../services/vendor-cost.mjs'

export const mediaFailure = (code, statusCode = 409) => Object.assign(new Error(code), { code, statusCode })

export async function initLikeAdminMediaSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_likeadmin_voices (
    id CHAR(36) NOT NULL, organization_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
    name VARCHAR(80) NOT NULL, upstream_id VARCHAR(160) NOT NULL,
    upstream_origin VARCHAR(512) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (organization_id,user_id,id), INDEX user_voices (organization_id,user_id,created_at)
  ) ENGINE=InnoDB`)
  await pool.query(`CREATE TABLE IF NOT EXISTS ai_likeadmin_tasks (
    id CHAR(36) NOT NULL, organization_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL,
    project_id CHAR(36) NOT NULL DEFAULT '', kind VARCHAR(16) NOT NULL, state VARCHAR(24) NOT NULL,
    fingerprint CHAR(64) NOT NULL, provider_id VARCHAR(160) NOT NULL DEFAULT '', secret_ciphertext TEXT,
    credential_account_id VARCHAR(64) NOT NULL DEFAULT '', model_key_id VARCHAR(64) NOT NULL DEFAULT '',
    upstream_origin VARCHAR(512) NOT NULL DEFAULT '', upstream_timeout_ms INT,
    model_key_preview VARCHAR(32) NOT NULL DEFAULT '', pricing_snapshot JSON,
    points DECIMAL(20,6) NOT NULL, client_source VARCHAR(16) NOT NULL, cost_department_id VARCHAR(64),
    voice_name VARCHAR(80) NOT NULL DEFAULT '', audio_asset_id CHAR(64) NOT NULL DEFAULT '', error_code VARCHAR(80) NOT NULL DEFAULT '',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    next_poll_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (organization_id,user_id,id), INDEX project_tasks (organization_id,user_id,project_id,created_at),
    INDEX pending_tasks (state,next_poll_at)
  ) ENGINE=InnoDB`)
  const originColumn = "VARCHAR(512) NOT NULL DEFAULT ''"
  await ensureMediaColumns(pool, 'ai_likeadmin_voices', { upstream_origin: originColumn })
  await ensureMediaColumns(pool, 'ai_likeadmin_tasks', {
    credential_account_id: "VARCHAR(64) NOT NULL DEFAULT ''",
    model_key_id: "VARCHAR(64) NOT NULL DEFAULT ''",
    model_key_preview: "VARCHAR(32) NOT NULL DEFAULT ''",
    pricing_snapshot: 'JSON',
    upstream_origin: originColumn,
    upstream_timeout_ms: 'INT',
  })
}

async function ensureMediaColumns(pool, table, definitions) {
  const [columns] = await pool.query('SHOW COLUMNS FROM ??', [table])
  for (const [name, definition] of Object.entries(definitions)) {
    if (columns.some(column => column.Field === name)) continue
    await pool.query(`ALTER TABLE ?? ADD COLUMN ?? ${definition}`, [table, name]).catch(error => {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error
    })
  }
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

  async configuration(organizationId, {
    db = this.pool, kinds = LIKEADMIN_MODELS, lock = false, avatarDurationSec = 1,
    speechCharacters = LIKEADMIN_SPEECH_MAX_CHARACTERS,
  } = {}) {
    if (!organizationId) return null
    const providerId = likeAdminProviderId(organizationId)
    const [[provider]] = await db.query(`SELECT base_url,timeout_ms FROM ai_model_providers
      WHERE id=? AND organization_id=? AND status='enabled'${lock ? ' FOR UPDATE' : ''}`, [providerId, organizationId])
    if (!provider) return null
    const [key] = await selectEligibleModelKeys(db, { providerId, organizationId, upstreamAccountId: likeAdminAccountId(providerId), encryptedOnly: true })
    if (!key?.secret_ciphertext) return null
    const pricing = new PricingPlanRepository(db)
    const quotes = {}
    for (const model of kinds) {
      const capabilityId = `${providerId}-${model.kind}-cap`
      const [[capability]] = await db.query(`SELECT c.id FROM ai_model_task_capabilities c
        JOIN ai_provider_models m ON m.id=c.provider_model_id
        WHERE c.id=? AND c.organization_id=? AND c.protocol_adapter=? AND c.upstream_account_id=?
          AND c.status='enabled' AND m.status='enabled' AND m.archived_at IS NULL`,
      [capabilityId, organizationId, model.adapter, key.upstream_account_id])
      if (!capability) continue
      const plan = await pricing.findActiveByCapability(capabilityId, organizationId)
      if (!plan) continue
      const meter = plan.components[0]?.meter
      const quantity = { request: 1, audio_seconds: avatarDurationSec, billable_characters: speechCharacters }[meter]
      if (quantity === undefined) continue
      const quoteUsage = amount => quotePricing(plan, [usageEvent(meter, amount, { phase: 'request' })])
      const quote = quoteUsage(quantity)
      const points = quote.points
      if (!quote.lines.length || points > 1_000_000) continue
      const hasCnyPrice = plan.components[0].metadata.salePriceCny != null
      quotes[model.kind] = { planId: plan.id, planVersion: plan.version, points, meter,
        ...(meter === 'audio_seconds' ? { durationSec: quote.lines[0].quantity } : {}),
        ...(meter === 'billable_characters' ? {
          characters: quantity,
          // Existing clients authorize the published 500-character ceiling before Agent writes the text.
          maxPoints: quantity === LIKEADMIN_SPEECH_MAX_CHARACTERS ? points : quoteUsage(LIKEADMIN_SPEECH_MAX_CHARACTERS).points,
        } : {}),
        vendorCost: hasCnyPrice ? settledCost(quote) : null,
        saleCny: hasCnyPrice ? settledSale(quote) : null }
    }
    return Object.keys(quotes).length ? { key, quotes, origin: provider.base_url, timeoutMs: Number(provider.timeout_ms) } : null
  }

  async voices(user, origin = LIKEADMIN_ORIGIN) {
    const [rows] = await this.pool.query(`SELECT id,name FROM ai_likeadmin_voices
      WHERE organization_id=? AND user_id=? AND upstream_origin IN (?,?) ORDER BY created_at DESC LIMIT 100`,
    [user.organizationId, user.id, origin, origin === LIKEADMIN_ORIGIN ? '' : origin])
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

  async reserve(user, { id, kind, projectId = '', fingerprint, confirmedPoints, voiceName = '', voiceOrigin, audioAssetId = '', avatarDurationSec, confirmedMeter, speechCharacters }) {
    return this.transaction(async db => {
      const [[account]] = await db.query("SELECT credit_balance,cost_department_id FROM ai_end_users WHERE organization_id=? AND id=? AND status='enabled' FOR UPDATE", [user.organizationId,user.id])
      if (!account) throw mediaFailure('LIKEADMIN_FORBIDDEN', 403)
      const [[previous]] = await db.query('SELECT * FROM ai_likeadmin_tasks WHERE organization_id=? AND user_id=? AND id=? FOR UPDATE', [user.organizationId,user.id,id])
      if (previous) {
        if (previous.kind !== kind || previous.fingerprint !== fingerprint) throw mediaFailure('LIKEADMIN_IDEMPOTENCY_CONFLICT')
        return { task: previous, created: false }
      }
      const configuration = await this.configuration(user.organizationId, {
        db, kinds: LIKEADMIN_MODELS.filter(model => model.kind === kind), lock: true, avatarDurationSec, speechCharacters,
      })
      if (!configuration) throw mediaFailure('LIKEADMIN_DISABLED')
      const { quotes, origin, timeoutMs } = configuration
      if (voiceOrigin && voiceOrigin !== origin) throw mediaFailure('LIKEADMIN_VOICE_NOT_FOUND',404)
      const [[key]] = await db.query("SELECT * FROM ai_model_provider_keys WHERE id=? AND status='enabled' FOR UPDATE", [configuration.key.id])
      if (!key?.secret_ciphertext) throw mediaFailure('LIKEADMIN_DISABLED')
      const price = quotes[kind]
      const { points } = price
      if (kind === 'avatar' && price.meter !== (confirmedMeter ?? 'request')) throw mediaFailure('LIKEADMIN_PRICE_CHANGED')
      if (confirmedPoints !== undefined && (price.maxPoints ?? points) !== confirmedPoints) throw mediaFailure('LIKEADMIN_PRICE_CHANGED')
      if (Number(account.credit_balance) < points) throw mediaFailure('ADMIN_CREDITS_EXHAUSTED',402)
      await db.query('UPDATE ai_end_users SET credit_balance=credit_balance-? WHERE organization_id=? AND id=?', [points,user.organizationId,user.id])
      await db.query(`INSERT INTO ai_likeadmin_tasks
        (id,organization_id,user_id,project_id,kind,state,fingerprint,secret_ciphertext,credential_account_id,
          model_key_id,model_key_preview,pricing_snapshot,points,client_source,cost_department_id,voice_name,audio_asset_id,
          upstream_origin,upstream_timeout_ms)
        VALUES (?,?,?,?,?,'submitting',?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id,user.organizationId,user.id,projectId,kind,fingerprint,key.secret_ciphertext,key.upstream_account_id,key.id,key.key_preview,
        JSON.stringify(price),points,normalizeLedgerSource(user.ledgerClientSource),account.cost_department_id || 'default',voiceName,audioAssetId,origin,timeoutMs])
      await db.query('UPDATE ai_model_provider_keys SET last_used_at=CURRENT_TIMESTAMP(3) WHERE id=?', [key.id])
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
        if (row.model_key_id) await db.query(`UPDATE ai_model_provider_keys SET success_count=success_count+?,
          failure_count=failure_count+?,last_error=? WHERE id=?`,
        [Number(state === 'completed'), Number(state === 'failed'), errorCode, row.model_key_id])
        if (state === 'completed') {
          if (row.kind === 'clone') {
            await db.query('INSERT INTO ai_likeadmin_voices (id,organization_id,user_id,name,upstream_id,upstream_origin) VALUES (?,?,?,?,?,?)',
              [id,user.organizationId,user.id,row.voice_name,upstreamVoiceId,row.upstream_origin])
          }
          const [[account]] = await db.query('SELECT credit_balance FROM ai_end_users WHERE organization_id=? AND id=?', [user.organizationId,user.id])
          const model = LIKEADMIN_MODELS.find(model => model.kind === row.kind)
          const price = typeof row.pricing_snapshot === 'string' ? JSON.parse(row.pricing_snapshot) : row.pricing_snapshot
          await db.query(`INSERT INTO ai_credit_ledger
            (id,user_id,organization_id,change_type,points_delta,balance_after,request_id,billing_type,deduct_status,note,client_source,
              cost_department_id,model_name,provider_name,provider_id,provider_key_id,provider_key_preview,pricing_rule_id,sale_cny,vendor_cost,cost_used_at)
            VALUES (?,?,?,'consume',?,?,?,'likeadmin_media','succeeded',?,?,?,?,?,?,?,?,?,?,?,?)`,
          [randomUUID(),user.id,user.organizationId,-Number(row.points),account.credit_balance,id,model.name,row.client_source,
            row.cost_department_id,model.name,'LikeAdmin',likeAdminProviderId(user.organizationId),row.model_key_id,
            row.model_key_preview,price?.planId || '',price?.saleCny ?? null,
            price?.vendorCost ? JSON.stringify(price.vendorCost) : null, row.created_at])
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
