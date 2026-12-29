import { androidBuildArtifacts, isAndroidBuildArtifact } from '../services/android-build-artifacts.mjs'
import { parseBuildTarget, pinnedBuildIsObsolete } from '../services/build-target.mjs'
import { finishActiveBuild, finishOriginBuild, finishReason } from '../services/build-finish.mjs'
import {
  requireAuth,
  requirePermission,
  requireCenterAuth,
  requireWorkerAuth,
  canAccessProject,
  canOperateProject,
  readWorkerId,
} from '../middleware/auth.mjs'
import { db } from '../db/pool.mjs'
import { preserveSubmittedLoginBrandFields } from '../services/login-brand.mjs'
import { centerSupplierLicenseResponse } from '../services/supplier-license-contract.mjs'
import { nowIso } from '../utils/time.mjs'
import { safeProjectId, safeCenterId } from '../utils/slug.mjs'
import { PUBLIC_UPDATE_ROOT, PUBLIC_PREVIEW_ROOT, repoRoot } from '../config/paths.mjs'
import { readAgentReleaseHistory } from '../services/release-history.mjs'
import { PUBLIC_ADMIN_BASE_URL, PUBLIC_UPDATE_BASE_URL, PUBLIC_PREVIEW_BASE_URL } from '../config/env.mjs'
import { resolvePublicUrlsForRequest } from '../utils/public-url.mjs'
import { annotateWorkerSourceStatus, isManagedWorkerId, resolveWorkerHeartbeatBuildId } from '../services/worker-scheduling.mjs'
import { buildStatusColumns, compactBuildStatus } from '../services/build-status-view.mjs'
import { liveTransferColumn } from '../repositories/build-transfer-progress.mjs'
import { privateUploadField, validateUploadGrant } from '../services/direct-build-artifacts.mjs'
import { appendWorkerLog, failUnacknowledgedWorkerBuild } from '../repositories/worker-build-queue.mjs'

export function isCenterDelegatedBuild(build) {
  return Boolean(String(build?.centerSupplierId || '').trim())
}

export function registerBuildRoutes(app, deps) {
  const {
    findProjectById,
    findActiveBuildForProject,
    assertBuildQuota,
    createBuild,
    submitBuildToCenter,
    prepareBuildCenterBrand,
    findBuildById,
    getBuildCenterConfig,
    resetBuildForRetry,
    buildCenterApi,
    updateBuild,
    startReleaseBuild,
    startAndroidReleaseBuild,
    createCenterBuild,
    normalizeBuild,
    releaseBuild,
    cleanupBuildArtifacts,
    supplierLicensePayload,
    reserveCenterSupplierProject,
    releaseCenterSupplierProject,
    exportModelServiceConfigForCenter,
    listWorkers,
    claimNextBuild,
    projectToBrand,
    getSourceVersionInfo,
    getVisibleSourceVersionInfo = getSourceVersionInfo,
    touchWorker,
    appendBuildLog,
    officialResources,
    directBuildUploads,
  } = deps

  app.post('/api/builds', requireAuth, requirePermission('builds.create', '提交测试打包'), async (req, res, next) => {
    try {
      const projectId = safeProjectId(req.body?.projectId)
      const project = await findProjectById(projectId)
      if (!project || !canAccessProject(req.user, project)) {
        res.status(404).json({ success: false, error: 'AI 项目不存在或无权构建' })
        return
      }
      if (!canOperateProject(req.user, project)) {
        res.status(403).json({ success: false, error: '只能操作自己名下的 AI 项目' })
        return
      }
      const target = parseBuildTarget(req.body?.target)
      const activeBuild = await findActiveBuildForProject(project.id, req.user, target)
      if (activeBuild) {
        if (activeBuild.status === 'queued' && await pinnedBuildIsObsolete(activeBuild, getVisibleSourceVersionInfo)) {
          return res.status(409).json({ success: false, error: '该项目仍有旧版任务排队，请先在构建发布中结束旧任务，再新建构建' })
        }
        res.json({ success: true, data: { ...activeBuild, alreadyActive: true } })
        return
      }
      await assertBuildQuota(project.ownerUserId)
      let build = await createBuild(project, req.user.id, req.body?.version || '', { target, idempotencyKey: req.headers['idempotency-key'] || req.body?.requestId })
      if (build.alreadyActive) {
        res.json({ success: true, data: build })
        return
      }
      build = await submitBuildToCenter(build, project, req.user, resolvePublicUrlsForRequest(req, {
        adminBaseUrl: PUBLIC_ADMIN_BASE_URL,
        updateBaseUrl: PUBLIC_UPDATE_BASE_URL,
      }))
      if (build.status === 'failed') {
        res.status(400).json({ success: false, error: build.error || '提交构建失败', data: build })
        return
      }
      res.json({ success: true, data: build })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/builds/:id/retry', requireAuth, requirePermission('builds.create', '提交测试打包'), async (req, res, next) => {
    try {
      const current = await findBuildById(req.params.id)
      const project = current ? await findProjectById(current.projectId) : null
      if (!current || !project || !canAccessProject(req.user, project)) {
        res.status(404).json({ success: false, error: '构建任务不存在或无权重试' })
        return
      }
      if (isCenterDelegatedBuild(current)) {
        res.status(403).json({ success: false, error: '供应商代构建任务只能由发起方后台重试' })
        return
      }
      if (!canOperateProject(req.user, project)) {
        res.status(403).json({ success: false, error: '只能重试自己名下项目的构建任务' })
        return
      }
      if (current.status !== 'failed') {
        res.status(400).json({ success: false, error: '只有失败的构建任务可以重试' })
        return
      }
      const config = await getBuildCenterConfig()
      if (config.enabled && current.remoteBuildId) {
        const readRemote = async () => {
          const remotes = await buildCenterApi('/api/center/builds/status', { buildIds: [current.remoteBuildId] }, config)
          return Array.isArray(remotes) ? remotes.find(item => item.id === current.remoteBuildId) : null
        }
        let remote = await readRemote()
        if (!remote || !['queued', 'running', 'succeeded', 'failed'].includes(remote.status)) throw new Error('无法确认原官方构建状态，请稍后重试')
        if (remote.status === 'failed') {
          const publicUrls = resolvePublicUrlsForRequest(req, {
            adminBaseUrl: PUBLIC_ADMIN_BASE_URL,
            updateBaseUrl: PUBLIC_UPDATE_BASE_URL,
          })
          const brand = await prepareBuildCenterBrand(current, project, req.user, publicUrls)
          // Do not let active polling see the old failure while the retry is being submitted.
          try {
            remote = await buildCenterApi(`/api/center/builds/${encodeURIComponent(current.remoteBuildId)}/retry`, { brand }, config)
          } catch (error) {
            remote = await readRemote().catch(() => null)
            if (!remote || !['queued', 'running', 'succeeded'].includes(remote.status)) throw error
          }
        }
        if (remote?.status === 'succeeded') {
          if (!(remote.publicUrl || remote.artifactDownloadUrls) || !Array.isArray(remote.files) || remote.files.length === 0) {
            throw new Error('原官方构建产物已不可用，请重新提交构建任务')
          }
          const build = await updateBuild(current.id, {
            status: 'running',
            error: '',
            finishedAt: null,
            transferProgress: { phase: 'staging', status: 'retrying', updatedAt: nowIso() },
            log: remote.log || '',
          }, { expectedStatus: 'failed' })
          res.json({ success: true, data: build ?? await findBuildById(current.id) })
          return
        }
        if (!remote || !['queued', 'running'].includes(remote.status)) throw new Error('官方构建中心未接受重试，请核对任务状态')
        const build = await resetBuildForRetry(current.id, {
          status: remote.status,
          remoteBuildId: remote.id || current.remoteBuildId,
          log: remote.log || '',
          claimedBy: remote.claimedBy || '',
          startedAt: remote.startedAt || null,
        }, { expectedStatus: 'failed' })
        res.json({ success: true, data: build ?? await findBuildById(current.id) })
        return
      }
      if (current.remoteBuildId) {
        return res.status(409).json({ success: false, error: '请先恢复官方构建中心连接，再重试此任务' })
      }
      if (await pinnedBuildIsObsolete(current, getVisibleSourceVersionInfo)) {
        return res.status(409).json({ success: false, error: '源码版本已变化，请新建构建任务，不要重试旧版本' })
      }
      let build = await resetBuildForRetry(req.params.id, {}, { expectedStatus: 'failed' })
      if (!build) {
        res.json({ success: true, data: await findBuildById(current.id) })
        return
      }
      if (config.enabled) {
        build = await submitBuildToCenter(build, project, req.user, resolvePublicUrlsForRequest(req, {
          adminBaseUrl: PUBLIC_ADMIN_BASE_URL,
          updateBaseUrl: PUBLIC_UPDATE_BASE_URL,
        }))
        if (build.status === 'failed') {
          res.status(400).json({ success: false, error: build.error || '提交官方构建中心失败', data: build })
          return
        }
      }
      res.json({ success: true, data: build })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/builds/:id/finish', requireAuth, requirePermission('builds.create', '提交测试打包'), async (req, res, next) => {
    try {
      const current = await findBuildById(req.params.id)
      const project = current ? await findProjectById(current.projectId) : null
      if (!current || !project || !canAccessProject(req.user, project)) {
        res.status(404).json({ success: false, error: '构建任务不存在或无权结束' })
        return
      }
      if (isCenterDelegatedBuild(current)) {
        res.status(403).json({ success: false, error: '供应商代构建任务只能由发起方后台管理' })
        return
      }
      if (!canOperateProject(req.user, project)) {
        res.status(403).json({ success: false, error: '只能结束自己名下项目的构建任务' })
        return
      }
      if (current.status !== 'queued' && current.status !== 'running') {
        res.status(400).json({ success: false, error: '只有排队中或构建中的任务可以手动结束' })
        return
      }
      const build = await finishOriginBuild(current, finishReason(req.body?.reason), deps)
      if (build?.status !== 'failed') {
        return res.status(409).json({ success: false, error: '构建任务状态已变化，请刷新后确认' })
      }
      res.json({ success: true, data: build })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/builds/:id/publish', requireAuth, requirePermission('builds.publish', '推送正式版本'), async (req, res) => {
    try {
      const current = await findBuildById(req.params.id)
      if (!current) {
        res.status(404).json({ success: false, error: '构建任务不存在' })
        return
      }
      if (isCenterDelegatedBuild(current)) {
        res.status(403).json({ success: false, error: '供应商代构建任务应由发起方后台推送给其用户' })
        return
      }
      const platform = req.body?.platform ?? 'desktop'
      if (platform !== 'desktop' && platform !== 'android') {
        res.status(400).json({ success: false, error: '不支持的发布平台' })
        return
      }
      if (current.target !== 'combined' && current.target && current.target !== platform) {
        res.status(400).json({ success: false, error: '此构建没有该平台的产物' })
        return
      }
      const build = platform === 'android'
        ? await startAndroidReleaseBuild(current, req.user)
        : await startReleaseBuild(current, req.user)
      res.json({ success: true, data: build })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/builds', requireCenterAuth, async (req, res) => {
    try {
      let reservation
      const resourceId = String(req.body?.localBuildId || '')
      if (req.centralAuthorization) {
        if (!officialResources) throw Object.assign(new Error('官方额度服务未配置'), { statusCode: 503 })
        await officialResources(req, { kind: 'projects', resourceId: safeProjectId(req.body?.brand?.aiProjectId || req.body?.brand?.id) })
        reservation = await officialResources(req, { kind: 'builds', resourceId, provisional: true })
      }
      const build = await createCenterBuild(req.body || {}, req.centerSupplier)
      // Keep a durable reservation on ambiguous failures; replay uses the same local build ID.
      if (reservation) await officialResources(req, { action: 'confirm', kind: 'builds', resourceId, reservationId: reservation.reservationId })
      res.json({ success: true, data: req.body?.view === 'status' ? compactBuildStatus(build) : build })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/builds/status', requireCenterAuth, async (req, res) => {
    try {
      const supplierId = safeCenterId(req.centerSupplier?.id || req.body?.supplierId || '', '供应商 ID')
      const ids = Array.isArray(req.body?.buildIds) ? req.body.buildIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 100) : []
      const localIds = Array.isArray(req.body?.localBuildIds) ? req.body.localBuildIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 100) : []
      const lightweight = req.body?.view === 'status'
      if (ids.length === 0 && localIds.length === 0) {
        res.json({ success: true, data: [] })
        return
      }
      const columns = lightweight ? buildStatusColumns() : `*, ${liveTransferColumn()}`
      const [rows] = await db().query(
        `SELECT ${columns} FROM ai_builds WHERE center_supplier_id = ? AND (${[
          ids.length ? `id IN (${ids.map(() => '?').join(',')})` : '',
          localIds.length ? `center_local_build_id IN (${localIds.map(() => '?').join(',')})` : '',
        ].filter(Boolean).join(' OR ')}) ORDER BY created_at DESC`,
        [supplierId, ...ids, ...localIds],
      )
      const builds = await Promise.all(rows.map(async row => {
        const build = normalizeBuild(row)
        const downloadUrls = await directBuildUploads?.downloadUrls?.(build)
        const status = lightweight ? compactBuildStatus(build) : build
        return downloadUrls ? { ...status, artifactDownloadUrls: downloadUrls } : status
      }))
      res.json({ success: true, data: builds })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/builds/:id/finish', requireCenterAuth, async (req, res, next) => {
    try {
      const current = await findBuildById(req.params.id)
      if (!current?.centerSupplierId || current.centerSupplierId !== req.centerSupplier?.id ||
          !current.centerLocalBuildId || current.centerLocalBuildId !== req.body?.localBuildId) {
        return res.status(404).json({ success: false, error: '构建任务不存在或无权结束' })
      }
      const build = await finishActiveBuild(current, finishReason(req.body?.reason), deps)
      if (!build || !['failed', 'succeeded'].includes(build.status)) {
        return res.status(409).json({ success: false, error: '构建任务状态已变化，请刷新后确认' })
      }
      res.json({ success: true, data: { id: build.id, centerLocalBuildId: build.centerLocalBuildId, status: build.status } })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/center/builds/:id/retry', requireCenterAuth, async (req, res) => {
    try {
      const supplierId = safeCenterId(req.centerSupplier?.id || req.body?.supplierId || '', '供应商 ID')
      const current = await findBuildById(req.params.id)
      if (!current || current.centerSupplierId !== supplierId) {
        res.status(404).json({ success: false, error: '构建任务不存在或无权重试' })
        return
      }
      if (current.status !== 'failed') {
        res.status(400).json({ success: false, error: '只有失败的构建任务可以重试' })
        return
      }
      if (await pinnedBuildIsObsolete(current, getSourceVersionInfo)) {
        return res.status(409).json({ success: false, error: '源码版本已变化，请新建构建任务，不要重试旧版本' })
      }
      const submittedBrand = req.body?.brand && typeof req.body.brand === 'object' ? req.body.brand : null
      const currentBrand = current.brand && typeof current.brand === 'object' ? current.brand : null
      const refreshedBrand = submittedBrand ? {
        ...(currentBrand || {}),
        ...submittedBrand,
        aiProjectId: current.projectId,
        sourceSupplierId: supplierId,
        sourceProjectId: currentBrand?.sourceProjectId || submittedBrand.sourceProjectId || submittedBrand.aiProjectId || '',
        sourceBuildId: current.centerLocalBuildId || currentBrand?.sourceBuildId || '',
        centerProjectId: currentBrand?.centerProjectId || current.projectId,
      } : null
      if (refreshedBrand) preserveSubmittedLoginBrandFields(refreshedBrand, refreshedBrand)
      if (refreshedBrand) {
        const grant = validateUploadGrant(refreshedBrand[privateUploadField], refreshedBrand.sourceProjectId, current.centerLocalBuildId)
        delete refreshedBrand[privateUploadField]
        if (grant) refreshedBrand[privateUploadField] = grant
      }
      const build = await resetBuildForRetry(current.id, {
        log: `[center] Retry requested by ${supplierId}\n`,
        ...(refreshedBrand ? { brand: refreshedBrand } : {}),
      }, { expectedStatus: 'failed' })
      res.json({ success: true, data: build ?? await findBuildById(current.id) })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/builds/:id/publish', requireCenterAuth, async (req, res) => {
    try {
      const supplierId = safeCenterId(req.centerSupplier?.id || req.body?.supplierId || '', '供应商 ID')
      const build = await findBuildById(req.params.id)
      if (!build || build.centerSupplierId !== supplierId) {
        res.status(404).json({ success: false, error: '构建任务不存在或无权发布' })
        return
      }
      if (build.target === 'android') {
        res.status(400).json({ success: false, error: 'Android 构建不能推送到桌面端通道' })
        return
      }
      const released = await releaseBuild(build, {
        id: 'official-center',
        username: `center:${supplierId}`,
        role: 'admin',
      })
      res.json({ success: true, data: released })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/builds/:id/artifacts/cleanup', requireCenterAuth, async (req, res) => {
    try {
      const supplierId = safeCenterId(req.centerSupplier?.id || req.body?.supplierId || '', '供应商 ID')
      const build = await findBuildById(req.params.id)
      if (!build || build.centerSupplierId !== supplierId) {
        res.status(404).json({ success: false, error: '构建任务不存在或无权清理' })
        return
      }
      res.json({ success: true, data: await cleanupBuildArtifacts(build) })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/license', requireCenterAuth, async (req, res) => {
    try {
      res.json({ success: true, data: centerSupplierLicenseResponse(await supplierLicensePayload(req.centerSupplier, req.body?.projectIds)) })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/projects/reserve', requireCenterAuth, async (req, res) => {
    try {
      res.json({
        success: true,
        data: req.centralAuthorization ? await officialResources(req, { kind: 'projects', resourceId: safeProjectId(req.body?.projectId) }) : await reserveCenterSupplierProject(req.centerSupplier, req.body?.projectId, req.body?.projectIds),
      })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/projects/release', requireCenterAuth, async (req, res) => {
    try {
      res.json({
        success: true,
        data: req.centralAuthorization ? await officialResources(req, { action: 'release', kind: 'projects', resourceId: safeProjectId(req.body?.projectId), reservationId: req.body?.reservationId }) : await releaseCenterSupplierProject(req.centerSupplier, req.body?.projectId, req.body?.projectIds),
      })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/model-service-config', requireCenterAuth, async (_req, res) => {
    try {
      res.json({ success: true, data: await exportModelServiceConfigForCenter() })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/center/source-version', requireCenterAuth, async (_req, res, next) => {
    try {
      const info = await getSourceVersionInfo()
      const sourceInfo = { ...info, ...(directBuildUploads?.plan ? { directArtifactUploads: true } : {}) }
      res.json({ success: true, data: _req.body?.history === 'all' ? { ...sourceInfo, history: readAgentReleaseHistory(info, repoRoot) } : sourceInfo })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/center/workers', requireCenterAuth, async (_req, res, next) => {
    try {
      const [workers, sourceInfo] = await Promise.all([listWorkers(), getSourceVersionInfo()])
      res.json({ success: true, data: annotateWorkerSourceStatus(workers, sourceInfo) })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/worker/claim', requireWorkerAuth, async (req, res, next) => {
    try {
      const workerId = readWorkerId(req)
      const claimed = await claimNextBuild(workerId)
      if (!claimed) {
        res.json({ success: true, data: null })
        return
      }

      const project = await findProjectById(claimed.projectId)
      if (!project) {
        await updateBuild(claimed.id, { status: 'failed', error: 'AI 项目不存在', finishedAt: nowIso() })
        res.json({ success: true, data: null })
        return
      }

      const brand = claimed.brand || projectToBrand(project)
      if (!brand.updateUrl) brand.updateUrl = projectToBrand(project).updateUrl
      if (!brand.releaseNotes || !Array.isArray(brand.releaseHistory)) {
        const sourceVersions = await getSourceVersionInfo()
        const sourceInfo = claimed.target === 'android' ? sourceVersions.android : sourceVersions
        brand.releaseNotes = brand.releaseNotes || sourceInfo?.releaseNotes || ''
        brand.releaseHistory = Array.isArray(brand.releaseHistory) ? brand.releaseHistory : (Array.isArray(sourceInfo?.history) ? sourceInfo.history : [])
      }
      brand.sourceBuildId = claimed.id
      brand.centerProjectId = brand.centerProjectId || project.id

      res.json({
        success: true,
        data: {
          build: claimed,
          ...(directBuildUploads?.plan ? { directArtifactUploads: true } : {}),
          project,
          brand,
          updateRoot: PUBLIC_UPDATE_ROOT,
          updateBaseUrl: PUBLIC_UPDATE_BASE_URL,
          previewRoot: PUBLIC_PREVIEW_ROOT,
          previewBaseUrl: PUBLIC_PREVIEW_BASE_URL,
        },
      })
    } catch (err) {
      next(err)
    }
  })

  app.post('/api/worker/heartbeat', requireWorkerAuth, async (req, res) => {
    try {
      const workerId = readWorkerId(req)
      if (!isManagedWorkerId(workerId)) {
        res.json({ success: true, data: { ignored: true, workerId } })
        return
      }
      const reportedBuildId = String(req.body?.currentBuildId || '').trim()
      if (req.body?.currentBuildId === '') await failUnacknowledgedWorkerBuild(db(), workerId)
      const [runningRows] = reportedBuildId ? [[]] : await db().query(
        "SELECT id FROM ai_builds WHERE claimed_by = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
        [workerId],
      )
      const worker = await touchWorker(workerId, {
        status: 'online',
        currentBuildId: resolveWorkerHeartbeatBuildId(reportedBuildId, runningRows[0]?.id),
        metadata: req.body?.metadata,
      })
      res.json({ success: true, data: worker })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/worker/builds/:id/log', requireWorkerAuth, async (req, res) => {
    try {
      const workerId = readWorkerId(req)
      const code = await appendWorkerLog(db(), req.params.id, workerId, req.body?.chunk)
      if (code !== 200) {
        const error = { 404: '构建任务不存在', 403: '该构建任务不属于当前 worker', 409: '构建任务已停止' }[code]
        res.status(code).json({ success: false, error })
        return
      }
      await touchWorker(workerId, { status: 'online', currentBuildId: req.params.id })
      res.json({ success: true, data: { id: req.params.id, status: 'running' } })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/worker/builds/:id/complete', requireWorkerAuth, async (req, res) => {
    try {
      const workerId = readWorkerId(req)
      const current = await findBuildById(req.params.id)
      if (!current) {
        res.status(404).json({ success: false, error: '构建任务不存在' })
        return
      }
      if (current.claimedBy !== workerId) {
        res.status(403).json({ success: false, error: '该构建任务不属于当前 worker' })
        return
      }
      const files = Array.isArray(req.body?.files) ? req.body.files.map(String) : []
      const invalidArtifacts = req.body?.status === 'succeeded' && (
        (current.target === 'android' && (files.length !== 3 || androidBuildArtifacts(files).length !== 3)) ||
        (current.target === 'desktop' && (!files.includes('latest.yml') || !files.some(name => name.endsWith('.exe')) || files.some(isAndroidBuildArtifact)))
      )
      const status = req.body?.status === 'succeeded' && !invalidArtifacts ? 'succeeded' : 'failed'
      // A delayed result must never resurrect a cancelled or completed task.
      if (current.status !== 'running') {
        res.json({ success: true, data: { id: current.id, status: current.status } })
        return
      }
      if (req.body?.directUpload && (status !== 'succeeded' || current.status !== 'running' || !directBuildUploads)) {
        throw new Error('构建任务当前无法接收直传产物')
      }
      const location = req.body?.directUpload
        ? await directBuildUploads.accept(current, req.body.directUpload, files)
        : { artifactDir: String(req.body?.artifactDir || ''), publicUrl: String(req.body?.publicUrl || '') }
      const build = await updateBuild(req.params.id, {
        status,
        error: invalidArtifacts ? '构建产物与请求平台不匹配或文件不完整' : status === 'failed' ? String(req.body?.error || '构建失败') : '',
        ...location,
        files,
        androidBuildError: String(req.body?.androidBuildError || '').slice(0, 1500),
        finishedAt: nowIso(),
      }, { expectedStatus: 'running', expectedClaimedBy: workerId })
      if (!build) {
        return res.status(409).json({ success: false, error: '构建已结束或已重新分配' })
      }
      if (req.body?.log) await appendBuildLog(req.params.id, String(req.body.log))
      await touchWorker(workerId, { status: 'online', currentBuildId: '', completed: true })
      res.json({ success: true, data: { id: build.id, status: build.status } })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  app.post('/api/worker/builds/:id/artifact-upload', requireWorkerAuth, async (req, res) => {
    try {
      const build = await findBuildById(req.params.id)
      if (!build || build.status !== 'running' || build.claimedBy !== readWorkerId(req)) {
        res.status(403).json({ success: false, error: '当前 Worker 无权为此任务上传产物' })
        return
      }
      const plan = build.target === 'combined' ? null : await directBuildUploads?.plan(build, req.body?.files, req.body?.s3 === true)
      res.json({ success: true, data: plan || null })
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}
