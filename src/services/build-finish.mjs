import { findSubmittedCenterBuild, hasCenterSubmissionIntent } from './build-submission-recovery.mjs'
import { redactPublicBuildLog } from '../utils/build-log-redaction.mjs'
import { nowIso } from '../utils/time.mjs'

const active = ['queued', 'running']

export function finishReason(value) {
  return redactPublicBuildLog(String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500)) || '管理员手动结束构建任务'
}

// Use the same conditional transition on both sides. A concurrent completion wins
// if it commits first. Keep worker output appended after the original read.
export async function finishActiveBuild(build, reason, { updateBuild, findBuildById }, remoteBuildId) {
  if (!active.includes(build.status)) return build
  const finishedAt = nowIso()
  const result = await updateBuild(build.id, {
    status: 'failed',
    error: reason,
    appendLog: `\n[admin] ${reason}\n`,
    transferProgress: build.transferProgress ? { ...build.transferProgress, status: 'cancelled', updatedAt: finishedAt } : null,
    finishedAt,
    ...(remoteBuildId && !build.remoteBuildId ? { remoteBuildId } : {}),
  }, { expectedStatus: active })
  return result ?? await findBuildById(build.id)
}

export async function finishOriginBuild(build, reason, deps) {
  if (!build.remoteBuildId && !hasCenterSubmissionIntent(build)) return finishActiveBuild(build, reason, deps)

  const config = await deps.getBuildCenterConfig()
  if (!config.enabled) throw Object.assign(new Error('请先恢复官方构建中心连接，再结束此任务'), { statusCode: 409 })
  const request = (path, body) => deps.buildCenterApi(path, body, config)
  const pending = () => Object.assign(new Error('未能确认官方构建任务已结束，请刷新后重试。若持续失败，请检查构建中心版本和连接'), { statusCode: 502 })
  let remoteId = build.remoteBuildId
  if (!remoteId) {
    // The submission may have reached the center before its response arrived.
    const linked = await findSubmittedCenterBuild(build, request).catch(() => null)
    if (!linked?.id) throw pending()
    remoteId = linked.id
  }
  const matches = item => item?.id === remoteId && item.centerLocalBuildId === build.id
  let remote
  try {
    remote = await request(`/api/center/builds/${encodeURIComponent(remoteId)}/finish`, { localBuildId: build.id, reason })
  } catch {
    // The center may have committed the change even if the response was lost.
    const rows = await request('/api/center/builds/status', { buildIds: [remoteId], view: 'status' }).catch(() => null)
    remote = Array.isArray(rows) && rows.find(matches)
  }
  if (!matches(remote) || !['failed', 'succeeded'].includes(remote.status)) throw pending()
  if (remote.status === 'succeeded' && build.transferProgress?.phase !== 'staging') {
    throw Object.assign(new Error('官方构建已成功，请刷新任务同步构建结果'), { statusCode: 409 })
  }
  return finishActiveBuild(build, reason, deps, remoteId)
}
