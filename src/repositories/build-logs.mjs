export async function readBuildLog(database, user, buildId) {
  const platform = user.organizationContext?.dataScope === 'platform'
  const owner = user.organizationContext?.legacyOwnerUserId || user.id
  const [rows] = await database.query(
    `SELECT log, started_at FROM ai_builds WHERE id = ?${platform ? '' : ' AND owner_user_id = ?'} LIMIT 1`,
    platform ? [buildId] : [buildId, owner],
  )
  return rows[0] ?? null
}
