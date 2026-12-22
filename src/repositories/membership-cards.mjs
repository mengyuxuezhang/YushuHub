import { membershipUnitPriceCny, normalizeMembershipPackage } from '../services/membership-packages.mjs'
import { parseJson } from '../utils/parse.mjs'

function packageOf(value) {
  const parsed = parseJson(value, [])
  const first = Array.isArray(parsed) ? parsed[0] : (parsed && typeof parsed === 'object' ? parsed : null)
  return normalizeMembershipPackage(first || { name: '会员权益', durationDays: 30 })
}

function cardRow(row) {
  const membershipPackage = packageOf(row.packages_json)
  if (Number(row.system_builtin)) membershipPackage.durationDays = 0
  return {
    id: row.id,
    name: row.name || '',
    status: row.status || 'enabled',
    systemBuiltin: Boolean(Number(row.system_builtin)),
    package: membershipPackage,
    unitPriceCny: membershipUnitPriceCny(membershipPackage),
  }
}

export class MembershipCardRepository {
  constructor(pool) { this.pool = pool }

  // Match the membership storefront. A card with no model grants unlocks all
  // enabled models, so do not filter the LEFT JOIN down to a candidate model.
  async listModelUpgrades(ownerId, organizationId) {
    if (!ownerId || !organizationId) return []
    const [rows] = await this.pool.query(
      `SELECT c.id, c.name, c.packages_json, a.provider_model_id
       FROM ai_membership_cards c
       LEFT JOIN ai_membership_card_model_access a ON a.card_id = c.id
       WHERE c.created_by = ? AND c.status = 'enabled' AND c.redeem_only = 0 AND c.system_builtin = 0
         AND (c.organization_id = ? OR (c.organization_id = '' AND EXISTS (
           SELECT 1 FROM ai_organizations o WHERE o.id = ? AND o.legacy_owner_user_id = c.created_by
         )))
       ORDER BY c.level ASC, c.created_at ASC, c.id ASC`,
      [ownerId, organizationId, organizationId],
    )
    const cards = new Map()
    for (const row of rows) {
      if (!cards.has(row.id)) {
        const name = String(row.name || '').trim()
        const price = normalizeMembershipPackage(parseJson(row.packages_json, [])?.[0] || {}).price
        cards.set(row.id, name && Number.isFinite(price) && price > 0 ? { name, modelIds: new Set() } : null)
      }
      if (row.provider_model_id != null) cards.get(row.id)?.modelIds.add(row.provider_model_id)
    }
    return [...cards.values()].filter(Boolean)
  }

  async listByOwner(ownerId) {
    const [rows] = await this.pool.query(
      'SELECT id,name,status,system_builtin,packages_json FROM ai_membership_cards WHERE created_by=? ORDER BY level ASC,created_at DESC',
      [String(ownerId || '')],
    )
    return rows.map(cardRow)
  }

  async findPackage(cardId, ownerId) {
    const [rows] = await this.pool.query(
      'SELECT id,name,status,system_builtin,packages_json FROM ai_membership_cards WHERE id=? AND created_by=? LIMIT 1',
      [String(cardId || ''), String(ownerId || '')],
    )
    return rows[0] ? cardRow(rows[0]) : null
  }
}
