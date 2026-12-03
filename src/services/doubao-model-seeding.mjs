import { DOUBAO_ENDPOINT, DOUBAO_MODEL, DOUBAO_ORIGIN, DOUBAO_PRICE, DOUBAO_PROTOCOL, doubaoAccountId, doubaoProviderId } from './doubao-models.mjs'
import { LIKEADMIN_DEFAULT_UNIT_PRICE_CNY as DEFAULT_POINTS_UNIT_CNY } from './likeadmin-models.mjs'
import { MembershipCardRepository } from '../repositories/membership-cards.mjs'
import { membershipPricingMetadata, salePointsFromCny } from './membership-packages.mjs'

export async function seedBuiltinDoubao(database, organizationId) {
  if (!organizationId) return
  const providerId = doubaoProviderId(organizationId)
  const modelId = providerId + '-speech'
  const capId = modelId + '-cap'
  const accountId = doubaoAccountId(providerId)
  const planId = modelId + '-plan'
  const db = await database.getConnection()
  try {
    await db.beginTransaction()
    await db.query(`INSERT IGNORE INTO ai_model_providers
      (id,organization_id,name,protocol,base_url,status,timeout_ms,sort_order,notes)
      VALUES (?,?,'豆包语音 3.0','openai-compatible',?,'enabled',120000,130,?)`,
    [providerId, organizationId, DOUBAO_ORIGIN, '系统内置火山引擎语音。请在 Key 池添加一把豆包语音 API Key，成本和售价在统一计费中心调整。'])
    await db.query(`INSERT IGNORE INTO ai_model_upstream_accounts
      (id,organization_id,provider_id,name,status) VALUES (?,?,?,'豆包语音 3.0 固定账号','enabled')`,
    [accountId, organizationId, providerId])
    await db.query(`INSERT IGNORE INTO ai_provider_models
      (id,organization_id,provider_id,model_id,display_name,model_type,endpoint_path,status,capabilities,sort_order)
      VALUES (?,?,?,?,'豆包 Seed TTS 3.0','audio',?,'enabled',?,130)`,
    [modelId, organizationId, providerId, DOUBAO_MODEL, DOUBAO_ENDPOINT, JSON.stringify(['speech_synthesis'])])
    await db.query(`INSERT IGNORE INTO ai_model_task_capabilities
      (id,organization_id,provider_model_id,task_type,protocol_adapter,upstream_account_id,connection_role,endpoint_path,config_json,status)
      VALUES (?,?,?,'speech_synthesis',?,?,'voice',?,?,'enabled')`,
    [capId, organizationId, modelId, DOUBAO_PROTOCOL, accountId, DOUBAO_ENDPOINT, JSON.stringify({ endpoints: { submit: DOUBAO_ENDPOINT } })])
    await db.query('SELECT id FROM ai_model_task_capabilities WHERE id=? FOR UPDATE', [capId])
    const [[plan]] = await db.query('SELECT id FROM ai_model_pricing_plans WHERE capability_id=? AND organization_id=? FOR UPDATE', [capId, organizationId])
    if (!plan) {
      const [[org]] = await db.query(`SELECT COALESCE(NULLIF(o.legacy_owner_user_id,''), (
        SELECT m.user_id FROM ai_organization_members m WHERE m.organization_id=o.id AND m.is_owner=1
          AND m.status='enabled' ORDER BY m.created_at LIMIT 1)) AS owner_id FROM ai_organizations o WHERE o.id=?`, [organizationId])
      const cards = org?.owner_id ? await new MembershipCardRepository(db).listByOwner(org.owner_id) : []
      const usable = cards.filter(card => card.status === 'enabled' && card.unitPriceCny > 0)
      const card = new Set(usable.map(item => item.unitPriceCny)).size === 1 ? usable[0] : null
      const { costCny, saleCny, unitSize } = DOUBAO_PRICE
      const salePoints = card ? salePointsFromCny(saleCny, card.package) : Number((saleCny / DEFAULT_POINTS_UNIT_CNY).toFixed(6))
      const metadata = card ? membershipPricingMetadata(card, saleCny) : { builtinUnitPriceCny: DEFAULT_POINTS_UNIT_CNY, salePriceCny: saleCny }
      await db.query(`INSERT INTO ai_model_pricing_plans
        (id,organization_id,provider_model_id,capability_id,task_type,status) VALUES (?,?,?,?,'speech_synthesis','enabled')`,
      [planId, organizationId, modelId, capId])
      await db.query(`INSERT INTO ai_model_pricing_components
        (id,plan_id,meter_code,charge_phase,unit_size,cost_amount,cost_currency,sale_points,metadata_json)
        VALUES (?,?,'billable_characters','usage',?,?,'CNY',?,?)`,
      [planId + '-price', planId, unitSize, costCny, salePoints, JSON.stringify(metadata)])
    }
    await db.commit()
  } catch (error) {
    await db.rollback()
    throw error
  } finally { db.release() }
}
