import { createHash } from 'node:crypto'
import { doubaoVoiceRows } from './doubao-voices.generated.mjs'

export const DOUBAO_ORIGIN = 'https://voice.cn-beijing.volces.com'
export const DOUBAO_MODEL = 'doubao-seed-tts-3.0'
export const DOUBAO_PROTOCOL = 'doubao.tts3'
export const DOUBAO_ENDPOINT = '/api/v3/text-to-speech/{voice_id}/streaming'
export const doubaoProviderId = org => 'system-doubao-' + createHash('sha256').update(org).digest('hex').slice(0, 24)
export const doubaoAccountId = providerId => providerId + '-account'
export const isDoubaoProviderId = id => /^system-doubao-[a-f0-9]{24}$/.test(String(id || ''))
export const isDoubaoModelId = id => /^system-doubao-[a-f0-9]{24}-speech$/.test(String(id || ''))

// ListSpeakers covers earlier TTS models. Public 3.0 presets come from the official integration table.
export const DOUBAO_VOICES = Object.freeze(doubaoVoiceRows.map(([voiceId, name, language, description]) =>
  Object.freeze({ voiceId, name, language, description })))
const voicesById = new Map(DOUBAO_VOICES.map(voice => [voice.voiceId, voice]))
export const findDoubaoVoice = voiceId => voicesById.get(voiceId)

// Official postpaid cost and the default 20% markup, per thousand billable characters.
export const DOUBAO_PRICE = Object.freeze({ unitSize: 1000, costCny: 0.15, saleCny: 0.18 })

export function assertDoubaoPricingPlan(plan) {
  const [item] = plan.components
  if (plan.components.length !== 1 || item?.meter !== 'billable_characters' || item.phase !== 'usage' ||
      item.unitSize !== DOUBAO_PRICE.unitSize || item.rounding !== 'none' || item.minimumUnits !== 0 ||
      item.status !== 'enabled' || Object.keys(item.dimensions).length) {
    throw new Error('豆包语音 3.0 计费方案须保留一个按实际千字符计费的启用项')
  }
}
