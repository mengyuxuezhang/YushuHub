export const CLIENT_MODEL_ORDER_SQL = 'm.client_sort_order IS NULL, m.client_sort_order ASC, p.sort_order ASC, m.sort_order ASC, m.created_at ASC, m.id ASC'
export const CLIENT_MODEL_TASK_SQL = `CASE m.model_type
  WHEN 'image' THEN 'image_generation' WHEN 'search' THEN 'web_search'
  WHEN 'audio' THEN 'speech_synthesis' WHEN 'video' THEN 'video_generation' ELSE 'chat' END`
export const CLIENT_MODEL_KEY_SQL = `k.owner_user_id = ? AND k.provider_id = p.id AND k.status = 'enabled'
  AND (COALESCE(k.provider_model_id,'')='' OR k.provider_model_id=m.id)`

export function resolveClientChatModels(models) {
  const chatModels = models.filter(model => model.modelType === 'text')
  const defaultModel = chatModels.find(model => model.configured && model.isClientDefault)
    || chatModels.find(model => model.configured && model.isDefault)
    || chatModels.find(model => model.configured)
    || chatModels.find(model => model.isDefault)
    || chatModels[0]
  return {
    models: models.map((entry) => {
      const { isClientDefault: _preferred, ...model } = entry
      return { ...model, isDefault: entry === defaultModel }
    }),
    defaultModelId: defaultModel?.id || '',
    configured: chatModels.some(model => model.configured),
  }
}

// The explicit account list always wins. Only membership-derived restrictions
// can be lifted by buying a different card.
export async function readClientModelAccess(pool, userId) {
  const [rows] = await pool.query('SELECT provider_model_id FROM ai_end_user_model_access WHERE user_id = ?', [userId])
  if (rows.length) return { source: 'user', allowedModelIds: new Set(rows.map(row => row.provider_model_id).filter(Boolean)) }
  const [membershipRows] = await pool.query(
    `SELECT a.provider_model_id
     FROM ai_end_user_memberships m
     JOIN ai_membership_cards c ON c.id = m.card_id AND c.status = 'enabled'
     JOIN ai_membership_card_model_access a ON a.card_id = c.id
     WHERE m.user_id = ?
       AND m.status = 'active'
       AND (m.expires_at IS NULL OR m.expires_at > CURRENT_TIMESTAMP(3))
     ORDER BY m.created_at DESC, a.created_at ASC`,
    [userId],
  )
  if (!membershipRows.length) return { source: 'unrestricted', allowedModelIds: null }
  return { source: 'membership', allowedModelIds: new Set(membershipRows.map(row => row.provider_model_id).filter(Boolean)) }
}

export async function buildClientModelCatalog(rows, { access, toClientModel, organizationId, listUpgrades }) {
  const allowed = row => !access.allowedModelIds || access.allowedModelIds.has(row.id)
  const models = rows.filter(allowed).map(toClientModel).filter(item => item.id)
  const searchModels = models.filter(item => item.modelType === 'search')
  const catalog = {
    ...resolveClientChatModels(models),
    searchModels: searchModels.map(({ isClientDefault: _preferred, ...model }) => model),
    searchConfigured: searchModels.some(item => item.configured),
  }
  if (access.source !== 'membership' || !organizationId || !listUpgrades) return catalog

  // Keep previews outside the executable collections. The picker counts
  // configured text models only, with one slot per public model ID.
  const publicIds = new Set(models.map(model => model.id.trim()))
  const availableIds = new Set(models.filter(model => model.modelType === 'text' && model.configured).map(model => model.id.trim()))
  const seen = new Set()
  const previews = new Map()
  let cards
  for (const row of rows) {
    const id = row.model_id?.trim()
    if (!id || row.model_type !== 'text') continue
    if (allowed(row)) {
      if (availableIds.has(id)) seen.add(id)
      continue
    }
    if (row.organization_id !== organizationId || publicIds.has(id)) continue
    cards ??= await listUpgrades()
    const grants = cards.filter(card => !card.modelIds.size || card.modelIds.has(row.id))
    if (!grants.length) continue
    const { isClientDefault: _preferred, ...model } = toClientModel(row)
    if (!model.configured) continue
    if (!previews.has(id)) {
      previews.set(id, { model, position: seen.size, grants: new Set() })
      seen.add(id)
    }
    for (const card of grants) previews.get(id).grants.add(card)
  }
  if (previews.size) {
    catalog.membershipLockedModels = [...previews.values()].map(({ model, position, grants }) => ({
      ...model, configured: false, isDefault: false, position,
      membershipNames: [...new Set(cards.filter(card => grants.has(card)).map(card => card.name))],
    }))
  }
  return catalog
}
