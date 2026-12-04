import { isAndroidBuildArtifact } from '../services/android-build-artifacts.mjs'
import { buildStatusColumns } from '../services/build-status-view.mjs'
import { parseJson } from '../utils/parse.mjs'

const legacyAndroid = 'combined-android'
const summaryKinds = ['desktop', 'android', 'combined', legacyAndroid]
const candidateOrder = 'candidate.created_at DESC, candidate.id DESC'
const projectsPerQuery = 32

function hasAndroidArtifacts(value) {
  const files = parseJson(value, [])
  if (!Array.isArray(files)) return false
  const apk = files.find(name => isAndroidBuildArtifact(name) && name.endsWith('-arm64.apk'))
  if (!apk) return false
  const stem = apk.slice(0, -'-arm64.apk'.length)
  return files.includes(stem + '-update.json')
    && files.includes(stem + '-source.zip') !== files.includes(stem + '-brand.zip')
}

function newer(build, previous) {
  if (!build) return false
  if (!previous) return true
  const difference = new Date(build.created_at) - new Date(previous.created_at)
  return difference > 0 || (difference === 0 && build.id > previous.id)
}

export async function readProjectBuildSummaries(database, user) {
  const ownerUserId = user.organizationContext?.legacyOwnerUserId || user.id
  const platform = user.organizationContext?.dataScope === 'platform'
  const organizationId = String(user.organizationContext?.organizationId || '').trim()
  const projectScope = platform ? '' : "WHERE p.organization_id = ? OR (p.organization_id = '' AND p.owner_user_id = ?)"
  const buildScope = platform ? '' : 'AND candidate.owner_user_id = ?'
  const index = platform ? 'idx_ai_builds_project_summary' : 'idx_ai_builds_owner_project_summary'
  const canOperate = platform
    ? "CASE WHEN b.owner_user_id = ? AND (b.center_supplier_id IS NULL OR b.center_supplier_id = '') THEN 1 ELSE 0 END"
    : '1'
  const columns = `${buildStatusColumns('b.', { includeLog: false })},
    p.app_name AS project_name, p.client_mode AS project_client_mode,
    u.username AS owner_username, u.display_name AS owner_display_name, u.role AS owner_role,
    ${canOperate} AS can_operate`
  const joins = 'JOIN ai_projects p ON p.id = b.project_id LEFT JOIN ai_users u ON u.id = b.owner_user_id'
  const [visibleProjects] = await database.query(`SELECT p.id FROM ai_projects p ${projectScope}`, platform ? [] : [organizationId, ownerUserId])
  const projects = new Map()
  for (let offset = 0; offset < visibleProjects.length; offset += projectsPerQuery) {
    const batch = visibleProjects.slice(offset, offset + projectsPerQuery)
    // Bound each probe to constant index keys. Correlating it with ai_projects can filesort the whole range on MySQL 5.7.
    const probe = `(SELECT candidate.id FROM ai_builds candidate FORCE INDEX (${index})
      WHERE candidate.project_id = ? AND candidate.project_summary_kind = ? ${buildScope}
      ORDER BY ${candidateOrder} LIMIT 1)`
    const params = batch.flatMap(({ id }) => summaryKinds.flatMap(kind => platform ? [id, kind] : [id, kind, ownerUserId]))
    const probes = batch.flatMap(() => summaryKinds.map(() => probe))
    const [candidates] = await database.query(`
      SELECT ${columns}, b.project_summary_kind
      FROM (${probes.join(' UNION ALL ')}) latest
      JOIN ai_builds b ON b.id = latest.id
      ${joins}
    `, platform ? [ownerUserId, ...params] : params)
    for (const build of candidates) {
      const project = projects.get(build.project_id) ?? new Map()
      project.set(build.project_summary_kind, build)
      projects.set(build.project_id, project)
    }
  }

  const result = []
  for (const [projectId, builds] of projects) {
    const desktop = ['desktop', 'combined', legacyAndroid].reduce((latest, kind) => {
      const build = builds.get(kind)
      return newer(build, latest) ? build : latest
    }, null)
    let android = builds.get('android')
    let candidate = builds.get(legacyAndroid)
    // The indexed marker checks file types. Legacy Android files must share the APK's name.
    while (newer(candidate, android)) {
      if (hasAndroidArtifacts(candidate.files)) {
        android = candidate
        break
      }
      const after = android ? 'AND (candidate.created_at > ? OR (candidate.created_at = ? AND candidate.id > ?))' : ''
      const [older] = await database.query(`
        SELECT ${columns}
        FROM (
          SELECT candidate.id FROM ai_builds candidate FORCE INDEX (${index})
          WHERE candidate.project_id = ? AND candidate.project_summary_kind = '${legacyAndroid}' ${buildScope}
            AND (candidate.created_at < ? OR (candidate.created_at = ? AND candidate.id < ?))
            ${after}
          ORDER BY ${candidateOrder} LIMIT 1
        ) previous
        JOIN ai_builds b ON b.id = previous.id
        ${joins}
      `, [
        ...(platform ? [ownerUserId, projectId] : [projectId, ownerUserId]),
        candidate.created_at, candidate.created_at, candidate.id,
        ...(android ? [android.created_at, android.created_at, android.id] : []),
      ])
      candidate = older[0]
    }
    if (desktop && android && desktop.id !== android.id) {
      result.push(...(newer(desktop, android) ? [desktop, android] : [android, desktop]))
    } else if (desktop || android) {
      result.push(desktop || android)
    }
  }
  return result
}
