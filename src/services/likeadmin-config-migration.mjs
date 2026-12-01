import { randomUUID } from 'node:crypto'
import { legacyLikeAdminKeyScope, LIKEADMIN_MODELS, likeAdminAccountId, likeAdminProviderId, maskLikeAdminKey } from './likeadmin-models.mjs'

export async function migrateLikeAdminConfiguration(pool, vault) {
  const [[table]] = await pool.query(`SELECT TABLE_NAME FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ai_likeadmin_settings'`)
  if (!table) return
  const [organizations] = await pool.query("SELECT organization_id FROM ai_likeadmin_settings WHERE secret_ciphertext<>''")
  for (const { organization_id: organizationId } of organizations) {
    const [[org]] = await pool.query(`SELECT COALESCE(NULLIF(o.legacy_owner_user_id,''), (
      SELECT m.user_id FROM ai_organization_members m WHERE m.organization_id=o.id AND m.is_owner=1
        AND m.status='enabled' ORDER BY m.created_at LIMIT 1)) AS owner_id FROM ai_organizations o WHERE o.id=?`, [organizationId])
    const ownerId = org?.owner_id
    if (!ownerId) continue
    const providerId = likeAdminProviderId(organizationId)
    const accountId = likeAdminAccountId(providerId)
    const db = await pool.getConnection()
    try {
      await db.beginTransaction()
      const [[provider]] = await db.query('SELECT id FROM ai_model_providers WHERE id=? FOR UPDATE', [providerId])
      const [[settings]] = await db.query('SELECT * FROM ai_likeadmin_settings WHERE organization_id=? FOR UPDATE', [organizationId])
      if (!provider || !settings?.secret_ciphertext) {
        await db.commit()
        continue
      }
      const [[existing]] = await db.query('SELECT id FROM ai_model_provider_keys WHERE organization_id=? AND provider_id=? LIMIT 1', [organizationId, providerId])
      if (!existing) {
        const key = await vault.unseal(settings.secret_ciphertext, legacyLikeAdminKeyScope(organizationId))
        const ciphertext = await vault.seal(key, accountId)
        await db.query(`INSERT INTO ai_model_provider_keys
          (id,organization_id,owner_user_id,provider_id,upstream_account_id,api_key,secret_ciphertext,key_preview,status)
          VALUES (?,?,?,?,?,'',?,?,?)`,
        [randomUUID(), organizationId, ownerId, providerId, accountId, ciphertext, maskLikeAdminKey(key), settings.enabled ? 'enabled' : 'disabled'])
        for (const model of LIKEADMIN_MODELS) {
          const modelId = `${providerId}-${model.kind}`
          const planId = randomUUID()
          const [plan] = await db.query(`INSERT IGNORE INTO ai_model_pricing_plans
            (id,organization_id,provider_model_id,capability_id,task_type,status) VALUES (?,?,?,?,?,?)`,
          [planId, organizationId, modelId, `${modelId}-cap`, model.task, settings.enabled ? 'enabled' : 'draft'])
          if (plan.affectedRows) await db.query(`INSERT INTO ai_model_pricing_components
            (id,plan_id,meter_code,charge_phase,unit_size,sale_points) VALUES (?,?,'request','request',1,?)`,
          [randomUUID(), planId, settings[model.kind + '_points']])
        }
      }
      await db.query("UPDATE ai_likeadmin_settings SET secret_ciphertext='' WHERE organization_id=?", [organizationId])
      await db.commit()
    } catch (error) {
      await db.rollback()
      throw error
    } finally { db.release() }
  }
}
