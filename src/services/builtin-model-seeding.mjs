import { SYSTEM_AUDIO_PROVIDER_ID, SYSTEM_AUDIO_MODEL_ID, SYSTEM_AUDIO_ACCOUNT_ID, SYSTEM_AUDIO_PRICING_ID } from './image-generation.mjs'
import { LIKEADMIN_DEFAULT_UNIT_PRICE_CNY, LIKEADMIN_MODELS, LIKEADMIN_ORIGIN, LIKEADMIN_PRICING_DEFAULTS, likeAdminAccountId, likeAdminProviderId } from './likeadmin-models.mjs'
import { MembershipCardRepository } from '../repositories/membership-cards.mjs'
import { membershipPricingMetadata, salePointsFromCny } from './membership-packages.mjs'

// Only audio remains platform-managed. Image models are explicitly configured
// by administrators; startup must neither create nor restore their records.
export async function seedBuiltinAudioModels(database) {
  await database.query(`INSERT INTO ai_model_providers
    (id,name,protocol,base_url,status,is_default,timeout_ms,sort_order,notes)
    VALUES (?,?, 'openai-compatible','https://api.minimax.chat','enabled',0,120000,110,?)
    ON DUPLICATE KEY UPDATE name=VALUES(name),protocol=VALUES(protocol),base_url=VALUES(base_url),timeout_ms=VALUES(timeout_ms),notes=VALUES(notes)`,
  [SYSTEM_AUDIO_PROVIDER_ID, 'MiniMax（语音与音色）', '系统内置语音服务；仅需配置唯一 Key，其余参数可编辑但不可删除'])
  await database.query(`INSERT INTO ai_provider_models
    (id,provider_id,model_id,display_name,description,model_type,endpoint_path,status,is_default,capabilities,context_window,sort_order)
    VALUES (?,?,?,'MiniMax Speech 2.8 Turbo','系统内置语音合成与私有音色模型','audio','/v1/t2a_v2','enabled',1,?,0,110)
    ON DUPLICATE KEY UPDATE model_id=VALUES(model_id),display_name=VALUES(display_name),description=VALUES(description),model_type=VALUES(model_type),endpoint_path=VALUES(endpoint_path),capabilities=VALUES(capabilities)`,
  [SYSTEM_AUDIO_MODEL_ID, SYSTEM_AUDIO_PROVIDER_ID, 'speech-2.8-turbo', JSON.stringify(['speech_synthesis','voice_cloning'])])
  await database.query(`INSERT INTO ai_model_upstream_accounts
    (id,organization_id,owner_user_id,provider_id,name,region,status,notes)
    VALUES (?,'','admin',?,'MiniMax 固定语音账号','','enabled','系统内置资源边界，仅需配置唯一 Key，不允许删除')
    ON DUPLICATE KEY UPDATE name=VALUES(name),notes=VALUES(notes)`, [SYSTEM_AUDIO_ACCOUNT_ID, SYSTEM_AUDIO_PROVIDER_ID])
  await database.query(`INSERT INTO ai_model_pricing_rules
    (id,provider_id,provider_model_id,billing_type,points_per_request,voice_preview_points,voice_activation_points,voice_points_per_1k_chars,consumption_multiplier,status)
    VALUES (?,?,?,'per_request',0,3,20,3,1,'enabled')
    ON DUPLICATE KEY UPDATE billing_type=VALUES(billing_type)`, [SYSTEM_AUDIO_PRICING_ID, SYSTEM_AUDIO_PROVIDER_ID, SYSTEM_AUDIO_MODEL_ID])
  const preferredAudioCapabilityId = 'system-capability-minimax-speech'
  await database.query(`INSERT INTO ai_model_task_capabilities
    (id,organization_id,provider_model_id,task_type,protocol_adapter,upstream_account_id,connection_role,endpoint_path,config_json,status)
    VALUES (?,'',?,'speech_synthesis','minimax.t2a',?,'voice','/v1/t2a_v2',JSON_OBJECT(),'enabled')
    ON DUPLICATE KEY UPDATE protocol_adapter=VALUES(protocol_adapter),upstream_account_id=VALUES(upstream_account_id),endpoint_path=VALUES(endpoint_path)`,
  [preferredAudioCapabilityId, SYSTEM_AUDIO_MODEL_ID, SYSTEM_AUDIO_ACCOUNT_ID])
  const [[audioCapability]] = await database.query("SELECT id FROM ai_model_task_capabilities WHERE provider_model_id=? AND task_type='speech_synthesis'", [SYSTEM_AUDIO_MODEL_ID])
  const audioCapabilityId = audioCapability.id
  const preferredAudioPlanId = 'system-plan-minimax-speech'
  await database.query(`INSERT IGNORE INTO ai_model_pricing_plans
    (id,organization_id,provider_model_id,capability_id,task_type,version,status,consumption_multiplier)
    VALUES (?,'',?,?,'speech_synthesis',1,'enabled',1)`, [preferredAudioPlanId, SYSTEM_AUDIO_MODEL_ID, audioCapabilityId])
  const [[audioPlan]] = await database.query('SELECT id FROM ai_model_pricing_plans WHERE capability_id=?', [audioCapabilityId])
  const audioPlanId = audioPlan.id
  for (const item of [
    ['preview','billable_characters','preview',1000,3,10],
    ['activation','resource_activation','activation',1,20,20],
    ['usage','billable_characters','usage',1000,3,30],
  ]) {
    const componentId = `system-pc-minimax-${item[0]}`
    await database.query(`DELETE own FROM ai_model_pricing_components own
      JOIN ai_model_pricing_components existing ON existing.plan_id=own.plan_id AND existing.id<>own.id
        AND existing.meter_code=? AND existing.charge_phase=?
        AND JSON_LENGTH(COALESCE(existing.dimensions_json,JSON_OBJECT()))=0
      WHERE own.id=? AND own.plan_id=?`, [item[1], item[2], componentId, audioPlanId])
    const [[existing]] = await database.query(`SELECT id FROM ai_model_pricing_components
      WHERE plan_id=? AND meter_code=? AND charge_phase=? AND JSON_LENGTH(COALESCE(dimensions_json,JSON_OBJECT()))=0 LIMIT 1`, [audioPlanId, item[1], item[2]])
    if (!existing) await database.query(`INSERT INTO ai_model_pricing_components
      (id,plan_id,meter_code,charge_phase,unit_size,cost_amount,cost_currency,sale_points,status,sort_order)
      VALUES (?,?,?,?,?,0,'CNY',?,'enabled',?)`, [componentId, audioPlanId, item[1], item[2], item[3], item[4], item[5]])
  }
}

export async function seedBuiltinLikeAdmin(database, organizationId) {
  if (!organizationId) return
  const providerId = likeAdminProviderId(organizationId)
  const accountId = likeAdminAccountId(providerId)
  const db = await database.getConnection()
  try {
    await db.beginTransaction()
    await db.query(`INSERT IGNORE INTO ai_model_providers
      (id,organization_id,name,protocol,base_url,status,sort_order,notes)
      VALUES (?,?,'LikeAdmin','openai-compatible',?,'enabled',120,?)`,
    [providerId, organizationId, LIKEADMIN_ORIGIN, '系统内置数字人与音色服务。在 Key 池添加一把通用 Key，在统一计费中心管理三项计费方案。'])
    await db.query(`INSERT IGNORE INTO ai_model_upstream_accounts
      (id,organization_id,provider_id,name,status,notes) VALUES (?,?,?,'LikeAdmin 固定资源账号','enabled',?)`,
    [accountId, organizationId, providerId, '共用账号。更换 Key 时请使用同一个 LikeAdmin 账户。'])
    for (const [index, model] of LIKEADMIN_MODELS.entries()) {
      const modelId = `${providerId}-${model.kind}`
      await db.query(`INSERT IGNORE INTO ai_provider_models
        (id,organization_id,provider_id,model_id,display_name,model_type,endpoint_path,status,capabilities,sort_order)
        VALUES (?,?,?,?,?,?,?,'enabled',?,?)`, [
        modelId, organizationId, providerId, model.adapter, model.name, model.type, model.endpoint,
        JSON.stringify([model.kind === 'clone' ? 'voice_cloning' : model.task]), 120 + index,
      ])
      await db.query(`INSERT IGNORE INTO ai_model_task_capabilities
        (id,organization_id,provider_model_id,task_type,protocol_adapter,upstream_account_id,endpoint_path,config_json,status)
        VALUES (?,?,?,?,?,?,?,?,'enabled')`, [
        `${modelId}-cap`, organizationId, modelId, model.task, model.adapter, accountId, model.endpoint,
        JSON.stringify({ endpoints: { submit: model.endpoint, ...(model.poll ? { poll: model.poll } : {}) } }),
      ])
    }
    await db.commit()
  } catch (error) {
    await db.rollback()
    throw error
  } finally { db.release() }
}

export async function seedBuiltinLikeAdminPricing(database, organizationId) {
  if (!organizationId) return
  const providerId = likeAdminProviderId(organizationId)
  const [missing] = await database.query(`SELECT c.id,c.provider_model_id,c.task_type
    FROM ai_model_task_capabilities c JOIN ai_provider_models m ON m.id=c.provider_model_id
    WHERE c.organization_id=? AND m.provider_id=? AND c.id IN (?)
      AND NOT EXISTS (SELECT 1 FROM ai_model_pricing_plans p WHERE p.capability_id=c.id AND p.organization_id=c.organization_id)
    ORDER BY c.id`,
  [organizationId, providerId, LIKEADMIN_MODELS.map(model => `${providerId}-${model.kind}-cap`)])
  if (!missing.length) return
  const db = await database.getConnection()
  try {
    await db.beginTransaction()
    const [[org]] = await db.query(`SELECT COALESCE(NULLIF(o.legacy_owner_user_id,''), (
      SELECT m.user_id FROM ai_organization_members m WHERE m.organization_id=o.id AND m.is_owner=1
        AND m.status='enabled' ORDER BY m.created_at LIMIT 1)) AS owner_id FROM ai_organizations o WHERE o.id=?`, [organizationId])
    const cards = org?.owner_id ? await new MembershipCardRepository(db).listByOwner(org.owner_id) : []
    const usable = cards.filter(card => card.status === 'enabled' && card.unitPriceCny > 0)
    const card = new Set(usable.map(item => item.unitPriceCny)).size === 1 ? usable[0] : null
    for (const { id: capabilityId, provider_model_id: modelId, task_type: taskType } of missing) {
      const [[capability]] = await db.query('SELECT id FROM ai_model_task_capabilities WHERE id=? FOR UPDATE', [capabilityId])
      if (!capability) continue
      const [[existing]] = await db.query('SELECT id FROM ai_model_pricing_plans WHERE capability_id=? AND organization_id=? FOR UPDATE',
        [capabilityId, organizationId])
      if (existing) continue
      const { meter, unitSize, costAmount, salePriceCny } = LIKEADMIN_PRICING_DEFAULTS[modelId.split('-').at(-1)]
      const planId = `${modelId}-plan`
      await db.query(`INSERT INTO ai_model_pricing_plans
        (id,organization_id,provider_model_id,capability_id,task_type,status) VALUES (?,?,?,?,?,'enabled')`,
      [planId, organizationId, modelId, capabilityId, taskType])
      const salePoints = card
        ? salePointsFromCny(salePriceCny, card.package)
        : Number((salePriceCny / LIKEADMIN_DEFAULT_UNIT_PRICE_CNY).toFixed(6))
      const metadata = card ? membershipPricingMetadata(card, salePriceCny)
        : { builtinUnitPriceCny: LIKEADMIN_DEFAULT_UNIT_PRICE_CNY, salePriceCny }
      await db.query(`INSERT INTO ai_model_pricing_components
        (id,plan_id,meter_code,charge_phase,unit_size,cost_amount,cost_currency,sale_points,metadata_json)
        VALUES (?,?,?,'request',?,?,'CNY',?,?)`,
      [`${planId}-price`, planId, meter, unitSize, costAmount, salePoints, JSON.stringify(metadata)])
    }
    await db.commit()
  } catch (error) {
    await db.rollback()
    throw error
  } finally { db.release() }
}
