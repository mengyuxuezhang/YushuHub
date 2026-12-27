import { buildStatusColumns } from '../services/build-status-view.mjs'
import { liveTransferColumn } from './build-transfer-progress.mjs'
import { buildListSearch } from '../services/list-search.mjs'
import { isPaginationRequested, pageResult, parsePagination } from '../utils/pagination.mjs'

const buildTable = 'FROM ai_builds b'
const relatedTables = `
  LEFT JOIN ai_projects p ON p.id = b.project_id
  LEFT JOIN ai_users u ON u.id = b.owner_user_id`

export async function readBuildList(database, user, options) {
  const ownerUserId = user.organizationContext?.legacyOwnerUserId || user.id
  const platform = user.organizationContext?.dataScope === 'platform'
  const columns = options.view === 'list' || options.view === 'summary'
    ? buildStatusColumns('b.', { includeLog: options.view === 'list' })
    : `b.*, ${liveTransferColumn('b.')}`
  const canOperate = platform
    ? "CASE WHEN b.owner_user_id = ? AND (b.center_supplier_id IS NULL OR b.center_supplier_id = '') THEN 1 ELSE 0 END"
    : '1'
  const details = `SELECT ${columns},
    p.app_name AS project_name, p.client_mode AS project_client_mode,
    u.username AS owner_username, u.display_name AS owner_display_name, u.role AS owner_role,
    ${canOperate} AS can_operate
    ${buildTable}${relatedTables}`
  const status = String(options.status || '').trim()
  const search = buildListSearch(options, {
    buildId: ['b.id'],
    project: ['b.project_id', 'p.app_name'],
    version: ['b.version'],
    owner: ['u.username', 'u.display_name'],
  })
  const filters = []
  const params = []
  if (!platform) {
    filters.push('b.owner_user_id = ?')
    params.push(ownerUserId)
  }
  if (search.clause) {
    filters.push(search.clause)
    params.push(...search.params)
  }
  if (status && status !== 'all') {
    filters.push('b.status = ?')
    params.push(status)
  }
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : ''
  const detailParams = platform ? [ownerUserId, ...params] : params

  if (!isPaginationRequested(options)) {
    const [rows] = await database.query(`${details}${where} ORDER BY b.created_at DESC`, detailParams)
    return rows
  }

  const pagination = parsePagination(options)
  const searchTables = search.clause ? buildTable + relatedTables : buildTable
  const [[count]] = await database.query(`SELECT COUNT(*) AS total ${searchTables}${where}`, params)
  const total = Number(count.total)
  if (pagination.offset >= total) return pageResult([], total, pagination)

  // Select the page with a narrow sort, then read its JSON and text fields by primary key.
  const [page] = await database.query(`SELECT b.id ${searchTables}${where}
    ORDER BY b.created_at DESC, b.id DESC LIMIT ? OFFSET ?`, [...params, pagination.pageSize, pagination.offset])
  const ids = page.map(row => row.id)
  if (!ids.length) return pageResult([], total, pagination)

  const [rows] = await database.query(
    `${details}${where ? where + ' AND' : ' WHERE'} b.id IN (?)`, [...detailParams, ids],
  )
  const rowsById = new Map(rows.map(row => [row.id, row]))
  return pageResult(ids.map(id => rowsById.get(id)).filter(Boolean), total, pagination)
}
