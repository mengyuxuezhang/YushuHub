import multer from 'multer'
import { fileURLToPath } from 'node:url'
import { requireAuth, requireAdmin, requirePermission, requireClientAuth, requireCenterAuth } from '../middleware/auth.mjs'
import { buildCuratedPluginPackage, readCuratedPluginZip, maxPluginArchiveBytes, pluginIdPattern, pluginVersionPattern } from '../services/curated-plugin-package.mjs'
import { pluginMarket } from '../repositories/plugin-market.mjs'
import { createPluginMarketSync } from '../services/plugin-market-sync.mjs'
import { publicMarketCatalogItems } from '../services/market-catalog-sync.mjs'
import { parsePluginPresentation } from '../services/plugin-presentation.mjs'
import { clientProjectPolicy } from '../services/client-project-policy.mjs'

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxPluginArchiveBytes, files: 1, fields: 1, fieldSize: 8192, parts: 3 } }).single('package')
const bundled = new Set(['github', 'feishu', 'wecom', 'dingtalk'])
const projectPattern = /^[a-z0-9][a-z0-9_-]{1,63}$/
const installationPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value)
const endpoint = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next)
const ok = (res, data) => res.json({ success: true, data })
const fail = (res, status, error) => res.status(status).json({ success: false, error })

export function registerPluginMarketRoutes(app, market = pluginMarket, policy = clientProjectPolicy, options = {}) {
  const { centerMode = false, fetchCatalog, fetchPackage, publicBaseUrl, marketImages } = options
  const sync = createPluginMarketSync({ market, fetchCatalog: centerMode ? null : fetchCatalog, fetchPackage, marketImages })
  const admin = '/api/plugin-market'
  const client = '/api/client/plugin-market'
  app.use([admin, client], (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
  })
  const adminGate = [requireAuth, requireAdmin, requirePermission('plugin_market.manage')]
  const clientGate = [requireClientAuth, async (req, res, next) => {
    const projectId = req.get('x-agent-project-id')
    if (!valid(projectPattern, projectId)) return fail(res, 403, '客户端项目无效')
    try {
      await policy.assertAccess(projectId, req.clientUser)
      req.pluginProjectId = projectId
      next()
    } catch {
      fail(res, 403, '该账号未获项目访问授权')
    }
  }]
  async function saveVersionDraft(req, res, loadPackage) {
    let data
    try { data = await loadPackage() }
    catch { return fail(res, 400, '插件包格式无效，请校验原生清单、市场信息及技能文件') }
    if (req.params.id && data.plugin.id !== req.params.id) return fail(res, 400, '插件包清单的 ID 与当前插件不一致')
    const releaseNotes = String(req.body?.releaseNotes || '').trim()
    if (releaseNotes.length > 2000) return fail(res, 400, '版本说明最多 2000 字')
    if (!(await market.publish({ ...data, releaseNotes }, req.user.id, 'draft'))) return fail(res, 409, '此版本已有不同的插件包，请使用新版本号')
    return ok(res, { ...data.plugin, sha256: data.sha256, size: data.bytes.length })
  }
  app.get(admin, ...adminGate, endpoint(async (_req, res) => ok(res, {
    ...await market.overview(), centerMode,
    ...(centerMode ? { official: await market.officialCatalog() } : {}),
  })))
  app.post(admin + '/sync', ...adminGate, endpoint(async (_req, res) => ok(res, await sync())))
  if (centerMode) {
    app.put(admin + '/official/:id', ...adminGate, endpoint(async (req, res) => {
      const version = req.body?.version
      if (!valid(pluginIdPattern, req.params.id) || (version !== null && !valid(pluginVersionPattern, version))) {
        return fail(res, 400, '请选择已发布的插件版本')
      }
      if (!await market.setOfficialVersion(req.params.id, version)) return fail(res, 404, '插件版本不可用')
      return ok(res, { enabled: version !== null })
    }))
    app.post('/api/center/curated-plugins/catalog', requireCenterAuth, endpoint(async (req, res) => {
      const catalog = await market.officialCatalog()
      const presentations = await publicMarketCatalogItems(catalog.map(item => item.presentation), 'iconUrl', req, publicBaseUrl, marketImages)
      const items = catalog.map((item, index) => ({ ...item, presentation: presentations[index] }))
      return ok(res, { items })
    }))
    app.post('/api/center/curated-plugins/:id/:version/package', requireCenterAuth, endpoint(async (req, res) => {
      const { id, version } = req.params
      if (!valid(pluginIdPattern, id) || !valid(pluginVersionPattern, version)) return fail(res, 404, '插件版本不可用')
      const bytes = await market.officialPackage(id, version)
      if (!bytes) return fail(res, 404, '插件版本不可用')
      return ok(res, { archive: bytes.toString('base64') })
    }))
  }
  const receivePackage = (req, res, next) => {
    upload(req, res, error => error ? fail(res, 400, '请选择有效的插件 ZIP 文件') : next())
  }
  app.post(admin + '/:id/versions', ...adminGate, receivePackage, endpoint(async (req, res) => {
    if (!valid(pluginIdPattern, req.params.id) || !await market.hasPlugin(req.params.id)) return fail(res, 404, '请先创建插件')
    return saveVersionDraft(req, res, () => readCuratedPluginZip(req.file?.buffer))
  }))
  app.post(admin + '/:id/versions/:version/publish', ...adminGate, endpoint(async (req, res) => {
    const { id, version } = req.params
    if (!valid(pluginIdPattern, id) || !valid(pluginVersionPattern, version) || !await market.publishVersion(id, version)) {
      return fail(res, 404, '插件版本不可用')
    }
    return ok(res, { status: 'published' })
  }))
  app.post(admin + '/bundled/:id', ...adminGate, endpoint((req, res) => {
    if (!bundled.has(req.params.id)) return fail(res, 404, '没有对应的内置插件包')
    return saveVersionDraft(req, res, () => buildCuratedPluginPackage(fileURLToPath(new URL('../resources/curated-plugins/' + req.params.id, import.meta.url))))
  }))
  app.put(admin + '/grants/:project/:id', ...adminGate, endpoint(async (req, res) => {
    const { project, id } = req.params
    const version = req.body?.version
    if (!valid(projectPattern, project) || !valid(pluginIdPattern, id) || !valid(pluginVersionPattern, version)) return fail(res, 400, '请选择有效的项目及插件版本')
    if (!(await market.grant(project, id, version, req.user.id))) return fail(res, 404, '项目或插件版本不可用')
    return ok(res, { enabled: true })
  }))
  app.delete(admin + '/grants/:project/:id', ...adminGate, endpoint(async (req, res) => {
    const { project, id } = req.params
    if (!valid(projectPattern, project) || !valid(pluginIdPattern, id)) return fail(res, 400, '项目或插件无效')
    await market.revoke(project, id)
    return ok(res, { enabled: false })
  }))
  const saveProfile = (create) => endpoint(async (req, res) => {
    const { id } = req.params
    if (!valid(pluginIdPattern, id)) return fail(res, 400, '插件无效')
    let profile
    try { profile = parsePluginPresentation(req.body) }
    catch (error) { return fail(res, 400, error.message) }
    if (!profile.title && create) return fail(res, 400, '请输入插件名称')
    if (create) {
      if (!await market.createProfile(id, profile, req.user.id)) return fail(res, 409, '该插件 ID 已存在')
    } else if (!await market.savePresentation(id, profile, req.user.id)) return fail(res, 404, '插件不存在')
    return ok(res, profile)
  })
  app.post(admin + '/profiles/:id', ...adminGate, saveProfile(true))
  app.put(admin + '/profiles/:id', ...adminGate, saveProfile(false))
  app.get(client, ...clientGate, endpoint(async (req, res) => ok(res, await market.catalog(req.pluginProjectId, req.query.presentation === '1'))))
  app.get(client + '/:id/:version/package', ...clientGate, endpoint(async (req, res) => {
    const { id, version } = req.params
    if (!valid(pluginIdPattern, id) || !valid(pluginVersionPattern, version)) return fail(res, 404, '插件版本不可用')
    const bytes = await market.download(req.pluginProjectId, id, version)
    if (!bytes) return fail(res, 404, '插件版本未授权或已下架')
    res.type('application/zip').send(bytes)
  }))
  app.post(client + '/:id/:version/installation', ...clientGate, endpoint(async (req, res) => {
    const { id, version } = req.params
    const { installationId, state } = req.body || {}
    if (!valid(pluginIdPattern, id) || !valid(pluginVersionPattern, version) || !valid(installationPattern, installationId)
      || !['installed', 'removed'].includes(state)) return fail(res, 400, '安装回报无效')
    if (!(await market.report(req.pluginProjectId, req.clientUser.id, installationId, id, version, state))) return fail(res, 403, '插件版本不可用')
    return ok(res, { accepted: true })
  }))
  return sync
}
