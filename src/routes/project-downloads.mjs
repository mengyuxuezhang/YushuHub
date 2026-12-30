import { setNoStoreHeaders } from '../middleware/cache-control.mjs'
import { DESKTOP_UPDATE_PATH, isDesktopUpdateFileName, isLatestDownloadFileName } from '../services/project-downloads.mjs'
import { readDesktopUpdateManifest } from '../services/desktop-update-manifest.mjs'
import { androidDownloadPage, androidSourcePage } from '../views/android-download.mjs'

export function desktopUpdatePaths(legacyPath) {
  const paths = [DESKTOP_UPDATE_PATH, '/agent/ai']
  if (typeof legacyPath === 'string' && /^\/[-\w]+(?:\/[-\w]+)*\/?$/.test(legacyPath)) {
    paths.push(legacyPath.replace(/\/$/, ''))
  }
  return [...new Set(paths)]
}

export function registerProjectDownloadRoutes(app, {
  downloads, desktopPaths = desktopUpdatePaths(), adminBaseUrl, loadDesktopManifest = readDesktopUpdateManifest,
}) {
  const adminHost = adminBaseUrl ? new URL(adminBaseUrl).host : ''
  app.get('/api/client/android-download/:projectId', async (req, res, next) => {
    setNoStoreHeaders(res)
    try {
      return res.json({ available: Boolean(await downloads.resolveAndroid(req.params.projectId)) })
    } catch (error) { next(error) }
  })
  app.get('/api/client/android-download/:projectId/file', async (req, res, next) => {
    setNoStoreHeaders(res)
    try {
      const target = await downloads.resolveAndroid(req.params.projectId)
      if (!target) return res.status(404).type('text/plain').send('暂无可下载的 Android 版本')
      if (target.signedRelease) {
        const base = `/api/client/android-download/${encodeURIComponent(req.params.projectId)}`
        return res.type('html').send(androidDownloadPage(target, base, adminBaseUrl))
      }
      return res.redirect(302, target)
    } catch (error) { next(error) }
  })
  app.get('/api/client/android-download/:projectId/update.json', async (req, res, next) => {
    setNoStoreHeaders(res)
    try {
      const manifest = await downloads.resolveAndroid(req.params.projectId, 'update')
      return manifest ? res.json(manifest) : res.status(404).json({ error: '暂无可更新的 Android 版本' })
    } catch (error) { next(error) }
  })
  for (const kind of ['apk', 'source']) {
    const route = `/api/client/android-download/:projectId/${kind}`
    app.get([route, `${route}/:buildId`], async (req, res, next) => {
      setNoStoreHeaders(res)
      try {
        const url = await downloads.resolveAndroid(req.params.projectId, kind, req.params.buildId)
        if (!url) return res.status(404).type('text/plain').send('暂无可下载的 Android 版本')
        return typeof url === 'string' ? res.redirect(302, url) : res.type('html').send(androidSourcePage(url))
      } catch (error) { next(error) }
    })
  }
  app.get(desktopPaths.map(path => `${path}/:projectId/:fileName`), async (req, res, next) => {
    const { projectId, fileName } = req.params
    const alias = isLatestDownloadFileName(fileName)
    if (!alias && !isDesktopUpdateFileName(fileName)) return next()
    setNoStoreHeaders(res)
    try {
      const target = alias
        ? await downloads.resolve(projectId, fileName)
        : await downloads.resolveDesktopUpdate(projectId, fileName)
      if (!target) return alias ? res.status(404).type('text/plain').send('暂无可下载的正式版本') : next()
      const url = new URL(target)
      const requestHost = req.get('host')?.toLowerCase()
      if (fileName === 'latest.json') {
        const localPath = desktopPaths.some(prefix => decodeURIComponent(url.pathname) === `${prefix}/${projectId}/latest.json`)
        if (localPath && (url.host === requestHost || url.host === adminHost)) return next()
        try {
          return res.json(await loadDesktopManifest(url))
        } catch {
          return res.status(502).json({ error: '暂时无法读取桌面更新说明' })
        }
      }
      // Local releases can already be served by the static route below.
      if (url.host === requestHost && decodeURIComponent(url.pathname) === decodeURIComponent(req.path)) {
        return next()
      }
      return res.redirect(302, target)
    } catch (error) { next(error) }
  })
}
