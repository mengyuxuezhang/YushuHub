import { createHash } from 'node:crypto'
import { likeAdminHttpsUrl } from './likeadmin-https.mjs'

export const LIKEADMIN_ORIGIN = 'https://api.likeadmin.cn'
export const LIKEADMIN_TIMEOUT_MS = 30_000
export const LIKEADMIN_AVATAR_AUDIO_SECONDS = Object.freeze({ min: 0.5, max: 30 })
export const LIKEADMIN_SPEECH_MAX_CHARACTERS = 500
export const LIKEADMIN_DEFAULT_UNIT_PRICE_CNY = 0.01

export function normalizeLikeAdminOrigin(value) {
  try {
    const url = likeAdminHttpsUrl(value)
    if (!['', '/api/v1'].includes(url.pathname.replace(/\/+$/, '')) || url.search || url.hash) throw new Error()
    return url.origin
  } catch {
    throw new Error('LikeAdmin API 基础地址须为公网 HTTPS 域名，可带 /api/v1')
  }
}
export const LIKEADMIN_MODELS = Object.freeze([
  { kind: 'clone', name: 'LikeAdmin 音色克隆', type: 'audio', task: 'speech_synthesis', adapter: 'likeadmin.clone_voice', endpoint: '/api/v1/apps/voice_tts/clone_voice' },
  { kind: 'speech', name: 'LikeAdmin 语音合成', type: 'audio', task: 'speech_synthesis', adapter: 'likeadmin.tts', endpoint: '/api/v1/apps/voice_tts/tts' },
  { kind: 'avatar', name: 'LikeAdmin 数字人生成', type: 'video', task: 'video_generation', adapter: 'likeadmin.image_human', endpoint: '/api/v1/apps/image_human/submit', poll: '/api/v1/apps/image_human/query' },
])

// Official synchronous API prices. The avatar adapter submits in fast mode.
export const LIKEADMIN_PRICING_DEFAULTS = Object.freeze({
  clone: { meter: 'request', unitSize: 1, costAmount: 2, salePriceCny: 2.4 },
  speech: { meter: 'billable_characters', unitSize: 1000, costAmount: 0.5, salePriceCny: 0.6 },
  avatar: { meter: 'audio_seconds', unitSize: 1, costAmount: 0.02, salePriceCny: 0.024 },
})

export const likeAdminProviderId = organizationId => 'system-likeadmin-' +
  createHash('sha256').update(organizationId).digest('hex').slice(0, 24)
export const isLikeAdminProviderId = id => /^system-likeadmin-[a-f0-9]{24}$/.test(String(id || ''))
export const isLikeAdminModelId = id => /^system-likeadmin-[a-f0-9]{24}-(clone|speech|avatar)$/.test(String(id || ''))
export const likeAdminAccountId = providerId => `${providerId}-account`
export const legacyLikeAdminKeyScope = organizationId => `likeadmin-media:${organizationId}`
export const maskLikeAdminKey = key => `••••${key.slice(-4)}`

export function assertLikeAdminPlan(plan, kind, { allowLegacyAvatar = false } = {}) {
  const [item] = plan.components
  const avatar = kind === 'avatar'
  const duration = avatar && item?.meter === 'audio_seconds' && item.unitSize === 1 &&
    item.rounding === 'none' && item.minimumUnits === 0 && item.salePoints * LIKEADMIN_AVATAR_AUDIO_SECONDS.max <= 1_000_000
  const characters = kind === 'speech' && item?.meter === 'billable_characters' && item.unitSize === 1000 &&
    item.rounding === 'none' && item.minimumUnits === 0
  const request = (!avatar || allowLegacyAvatar) && item?.meter === 'request' && item.unitSize === 1 && item.minimumUnits <= 1
  if ((duration || characters || request) && plan.components.length === 1 && item.phase === 'request' &&
      !Object.keys(item.dimensions).length && item.status === 'enabled' && item.salePoints <= 1_000_000) return
  if (avatar) throw new Error('LikeAdmin 数字人只支持一个按驱动音频秒数计费的启用项')
  if (kind === 'speech') throw new Error('LikeAdmin 语音合成支持按千字符或按次计费，须保留一个启用项')
  throw new Error('LikeAdmin 音色克隆只支持一个按次计费的启用项')
}
