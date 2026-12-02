import http from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { requireWorkerAuth, readWorkerId } from '../middleware/auth.mjs'
import { isProjectId } from '../utils/slug.mjs'

const maxApk = 512 * 1024 * 1024

export function registerAndroidSigningRoutes(app, { findBuildById, findProjectById, findLatestAndroidRelease, env = process.env }) {
  const socketPath = env.AI_ANDROID_SIGNER_SOCKET
  if (!socketPath) return
  if (!path.isAbsolute(socketPath)) throw new Error('AI_ANDROID_SIGNER_SOCKET must be absolute')
  const cutoff = Date.parse(env.AI_ANDROID_MANAGED_SIGNING_SINCE || '')
  if (!Number.isFinite(cutoff)) throw new Error('AI_ANDROID_MANAGED_SIGNING_SINCE must be a fixed deployment date')
  const ids = value => new Set(String(value || '').split(',').map(id => id.trim()).filter(Boolean))
  const bootstrap = ids(env.AI_ANDROID_MANAGED_BOOTSTRAP_PROJECTS)
  const legacy = ids(env.AI_ANDROID_MANAGED_LEGACY_PROJECTS)

  function callSigner(route, headers, upload) {
    return new Promise((resolve, reject) => {
      const request = http.request({ socketPath, method: 'POST', path: route, headers, timeout: 10 * 60_000 }, resolve)
      request.once('error', reject)
      request.once('timeout', () => request.destroy(new Error('Android signer timeout')))
      if (upload) {
        upload.once('aborted', () => request.destroy())
        upload.pipe(request)
      } else request.end()
    })
  }

  async function authorize(req) {
    const build = await findBuildById(req.params.id)
    if (!build || build.target !== 'android' || build.status !== 'running' || build.claimedBy !== readWorkerId(req)
      || !isProjectId(build.projectId) || (build.centerSupplierId && !isProjectId(build.centerSupplierId))) return null
    const project = await findProjectById(build.projectId)
    return project?.status === 'enabled' ? { build, project } : null
  }

  const headersFor = build => ({
    'x-android-project-id': build.projectId,
    'x-android-supplier-id': build.centerSupplierId || '',
  })

  app.post('/api/worker/builds/:id/android-signing', requireWorkerAuth, async (req, res) => {
    try {
      const context = await authorize(req)
      if (!context) return res.status(403).json({ success: false, error: '当前 Worker 无权初始化此项目的 Android 签名' })
      const { build, project } = context
      const published = await findLatestAndroidRelease(project.id)
      const sourceCreatedAt = build.centerSupplierId ? build.brand?.androidProjectCreatedAt : project.createdAt
      const allowCreate = !published && !build.brand?.androidPublishedVersionCode && !legacy.has(project.id)
        && (bootstrap.has(project.id) || Date.parse(sourceCreatedAt) >= cutoff)
      const reply = await callSigner('/identity', { ...headersFor(build), 'x-android-allow-create': allowCreate ? '1' : '0' })
      if (reply.statusCode !== 200) {
        reply.resume()
        throw new Error('Signer identity unavailable')
      }
      let json = ''
      for await (const chunk of reply) {
        json += chunk
        if (json.length > 2048) throw new Error('Invalid signer identity response')
      }
      const identity = JSON.parse(json)
      if (identity && (identity.projectId !== project.id || identity.supplierId !== (build.centerSupplierId || '')
        || !/^cn\.mengyunet\.agent\.mobile\.managed\.p_[a-f0-9]{64}$/.test(identity.applicationId)
        || !/^[a-f0-9]{64}$/.test(identity.certificateSha256))) throw new Error('Invalid signer identity')
      return res.json({ success: true, data: identity })
    } catch {
      return res.status(503).json({ success: false, error: '中央 Android 签名登记失败，请检查签名服务配置' })
    }
  })

  app.post('/api/worker/builds/:id/android-sign', requireWorkerAuth, async (req, res) => {
    try {
      const context = await authorize(req)
      if (!context) return res.status(403).end('当前 Worker 无权签署此 APK')
      const length = Number(req.headers['content-length'])
      if (!req.is('application/octet-stream') || !Number.isSafeInteger(length) || length < 1 || length > maxApk) {
        return res.status(400).end('无效的 APK 请求大小或类型')
      }
      const { build, project } = context
      const published = await findLatestAndroidRelease(project.id)
      const reply = await callSigner('/sign', {
        ...headersFor(build), 'content-length': length, 'x-android-build-id': build.id,
        'x-android-version': build.version,
        'x-android-min-version-code': Math.max(published?.versionCode || 0, build.brand?.androidPublishedVersionCode || 0),
      }, req)
      if (reply.statusCode !== 200) {
        reply.resume()
        const status = reply.statusCode === 422 ? 422 : 503
        return res.status(status).end(status === 422 ? 'APK 包名或版本不匹配，版本号必须大于已发布版本' : '中央 Android 签名暂不可用')
      }
      res.set('content-type', 'application/vnd.android.package-archive')
      res.set('x-android-certificate', reply.headers['x-android-certificate'] || '')
      await pipeline(reply, res)
    } catch {
      if (res.headersSent) res.destroy()
      else res.status(503).end('中央 Android 签名暂不可用')
    }
  })
}
