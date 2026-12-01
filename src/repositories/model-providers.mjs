import { modelServiceScopeWhere } from '../services/model-service-scope.mjs'
import { normalizeLikeAdminOrigin } from '../services/likeadmin-models.mjs'

export async function queryModelProviders(pool, actor = null, scope = null) {
  const orgFilter = modelServiceScopeWhere(scope, 'p')
  const filters = orgFilter.clause ? [orgFilter.clause] : []
  const params = [actor?.id || 'admin', ...orgFilter.params]
  if (scope?.organizationId) {
    filters.push("(p.id NOT LIKE 'system-likeadmin-%' OR p.organization_id=?)")
    params.push(scope.organizationId)
  }
  const [rows] = await pool.query(`SELECT p.*,
    (SELECT COUNT(*) FROM ai_model_provider_keys k WHERE k.provider_id=p.id AND k.owner_user_id=?) AS key_count,
    (SELECT COUNT(*) FROM ai_provider_models m WHERE m.provider_id=p.id AND m.archived_at IS NULL) AS model_count,
    EXISTS(SELECT 1 FROM ai_provider_models vm JOIN ai_model_task_capabilities vc ON vc.provider_model_id=vm.id
      WHERE vm.provider_id=p.id AND vm.archived_at IS NULL AND vc.protocol_adapter='minimax.t2a') AS has_managed_voice
    FROM ai_model_providers p
    ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
    ORDER BY p.sort_order ASC,p.created_at ASC`, params)
  return rows
}

export async function updateLikeAdminProvider(pool, organizationId, { id, name, baseUrl, status, timeoutMs, sortOrder, notes }) {
  const origin = normalizeLikeAdminOrigin(baseUrl)
  const db = await pool.getConnection()
  try {
    await db.beginTransaction()
    const [[provider]] = await db.query('SELECT base_url FROM ai_model_providers WHERE id=? AND organization_id=? FOR UPDATE', [id, organizationId])
    if (!provider) throw Object.assign(new Error('LikeAdmin 服务商不存在或不属于当前组织'), { statusCode: 404 })
    await db.query(`UPDATE ai_model_providers SET name=?,base_url=?,status=?,timeout_ms=?,sort_order=?,notes=?
      WHERE id=? AND organization_id=?`, [name, origin, status, timeoutMs, sortOrder, notes, id, organizationId])
    if (provider.base_url !== origin) {
      await db.query("UPDATE ai_model_provider_keys SET status='disabled' WHERE provider_id=? AND organization_id=?", [id, organizationId])
    }
    await db.commit()
  } catch (error) {
    await db.rollback()
    throw error
  } finally { db.release() }
}
