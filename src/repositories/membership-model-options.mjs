import { resolveTextConnection } from '../services/authorization/fixed-provider.mjs'
import { CLIENT_MODEL_KEY_SQL, CLIENT_MODEL_TASK_SQL } from '../services/client-model-catalog.mjs'
import { normalizeImageEndpoint } from '../services/image-endpoint.mjs'
import { SYSTEM_MANAGED_MODEL_IDS } from '../services/image-generation.mjs'
import { modelServiceScopeWhere } from '../services/model-service-scope.mjs'

function hasConnection(row, license) {
  const endpoint = row.endpoint_path?.trim()
  if (endpoint && !endpoint.startsWith('/')) return false
  try {
    if (row.model_type === 'image') normalizeImageEndpoint(endpoint)
    const provider = resolveTextConnection(license, { id: row.provider_id, baseUrl: row.base_url },
      { modelType: row.model_type }, endpoint || '/chat/completions')
    return ['https:', 'http:'].includes(new URL(provider.baseUrl).protocol)
  } catch {
    // An invalid endpoint or a connection excluded by fixed mode cannot be granted.
    return false
  }
}

// Both the picker and the save transaction use provider-model record IDs. Never
// resolve a live proxy context here: doing so would decrypt and rotate a Key.
export async function listMembershipModelOptions(pool, { ownerUserId, scope, license }, selectedIds = null) {
  const org = modelServiceScopeWhere(scope, 'm')
  const params = [...org.params]
  if (selectedIds) params.push(selectedIds)
  params.push(ownerUserId, SYSTEM_MANAGED_MODEL_IDS)
  const [rows] = await pool.query(
    `SELECT m.id, m.model_id, m.display_name, m.model_type, m.status, m.endpoint_path,
       p.id AS provider_id, p.name AS provider_name, p.status AS provider_status, p.base_url
     FROM ai_provider_models m
     JOIN ai_model_providers p ON p.id=m.provider_id AND p.organization_id=m.organization_id
     LEFT JOIN ai_model_task_capabilities c ON c.provider_model_id=m.id AND c.organization_id=m.organization_id
       AND c.status='enabled' AND c.task_type=(${CLIENT_MODEL_TASK_SQL})
     LEFT JOIN ai_model_pricing_rules r ON r.provider_model_id=m.id AND r.provider_id=p.id
       AND r.organization_id=m.organization_id AND r.status='enabled'
     WHERE m.archived_at IS NULL AND m.status='enabled' AND p.status='enabled' AND TRIM(m.model_id)<>''
       ${org.clause ? `AND ${org.clause}` : ''}
       ${selectedIds ? 'AND m.id IN (?)' : ''}
       AND EXISTS (
         SELECT 1 FROM ai_model_provider_keys k
         LEFT JOIN ai_model_upstream_accounts a ON a.id=k.upstream_account_id
           AND a.organization_id=k.organization_id AND a.provider_id=k.provider_id AND a.status='enabled'
         WHERE ${CLIENT_MODEL_KEY_SQL} AND k.organization_id=m.organization_id
           AND (k.upstream_account_id='' OR a.id IS NOT NULL)
           AND (TRIM(k.api_key)<>'' OR TRIM(k.secret_ciphertext)<>'')
           AND (m.model_type NOT IN ('audio','video') OR
             (a.id=c.upstream_account_id AND TRIM(k.secret_ciphertext)<>'')))
       AND ((r.id IS NOT NULL AND (m.model_type IN ('text','search','image') OR c.protocol_adapter='minimax.t2a'))
         OR EXISTS (
           SELECT 1 FROM ai_model_pricing_plans pl
           JOIN ai_model_pricing_components pc ON pc.plan_id=pl.id AND pc.status='enabled'
           WHERE pl.capability_id=c.id AND pl.task_type=c.task_type AND pl.provider_model_id=m.id
             AND (pl.organization_id=m.organization_id OR (pl.organization_id='' AND m.id IN (?)))
             AND pl.status='enabled' AND (pl.effective_at IS NULL OR pl.effective_at<=CURRENT_TIMESTAMP(3))))
     ORDER BY p.sort_order, m.sort_order, m.created_at, m.id
     ${selectedIds ? 'LOCK IN SHARE MODE' : ''}`,
    params,
  )
  return rows.filter(row => hasConnection(row, license)).map(row => ({
    id: row.id,
    modelId: row.model_id,
    displayName: row.display_name || row.model_id,
    modelType: row.model_type,
    status: row.status,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerStatus: row.provider_status,
  }))
}
