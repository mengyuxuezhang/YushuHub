import { randomUUID } from 'node:crypto'
import { BufferSource, Input, MP3 } from 'mediabunny'
import { billableSpeechCharacters } from './media-billing.mjs'
import { validSpeechBoundaries } from './minimax-speech-timing.mjs'
import { DOUBAO_ENDPOINT, DOUBAO_MODEL, DOUBAO_ORIGIN } from './doubao-models.mjs'

// Selected public 3.0 presets. The older ListSpeakers API does not list 3.0 voices.
const presets = [
  ['multi_male_sunwukong_v3_uranus_bigtts', '猴哥 3.0', '孙悟空，角色配音，抖音同款'],
  ['multi_female_tuanzi_v3_uranus_bigtts', '团子 3.0', '通用女声'],
  ['multi_male_taocheng_v3_uranus_bigtts', '小天 3.0', '通用男声'],
  ['multi_male_m191_v3_uranus_bigtts', '云舟 3.0', '通用男声'],
  ['multi_male_yizhipiannan_v3_uranus_bigtts', '译制片男 3.0', '译制片男声，视频配音，剪映同款'],
  ['multi_female_tvbnv_v3_uranus_bigtts', 'TVB女声 3.0', '影视配音，剪映同款'],
  ['multi_female_peiqi_v3_uranus_bigtts', '佩奇猪 3.0', '角色配音，剪映同款'],
  ['multi_female_mizai_v3_uranus_bigtts', '黑猫侦探社咪仔 3.0', '角色配音，剪映同款'],
].map(([voiceId, name, description]) => ({ voiceId, name, description }))

const streamError = () => Object.assign(new Error('豆包语音合成结果未确认'), { code: 'VOICE_SYNTHESIS_OUTCOME_UNKNOWN', outcomeUnknown: true })
const maxStreamBytes = 32 * 1024 * 1024

async function readSpeech(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const chunks = []
  const alignments = []
  let pending = '', wireBytes = 0, audioBytes = 0, closed = false, badTiming = false, words = 0
  function consume(line) {
    if (!line.trim()) return
    const event = JSON.parse(line)
    if (event.event === 'error') throw streamError()
    if (event.event === 'audio') {
      if (typeof event.audio !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.audio) || event.audio.length % 4) throw streamError()
      const chunk = Buffer.from(event.audio, 'base64')
      audioBytes += chunk.length
      if (audioBytes > 20 * 1024 * 1024) throw streamError()
      chunks.push(chunk)
    } else if (event.event === 'alignment' && !badTiming) {
      if (!Array.isArray(event.words) || !event.words.length || (words += event.words.length) > 2400) {
        badTiming = true
      } else {
        const boundaries = event.words.map(item => ({ kind: 'word', text: item?.word, startSec: item?.startTime, endSec: item?.endTime }))
        alignments.push({ text: event.text, boundaries })
      }
    } else if (event.event === 'final') {
      closed = event.is_final === true && event.reason === 'TTS_STREAM_FINAL_REASON_CLOSED'
    }
  }
  try {
    while (!closed) {
      const { done, value } = await reader.read()
      if (done) {
        consume(pending + decoder.decode())
        break
      }
      wireBytes += value.byteLength
      if (wireBytes > maxStreamBytes) throw streamError()
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n')
      pending = lines.pop()
      for (const line of lines) {
        consume(line)
        if (closed) break
      }
    }
    if (!closed || !audioBytes) throw streamError()
    return { bytes: Buffer.concat(chunks), alignments, badTiming }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function measureMp3(bytes) {
  const input = new Input({ source: new BufferSource(bytes), formats: [MP3] })
  try { return await input.computeDuration() }
  finally { input.dispose() }
}

export class DoubaoTts3Adapter {
  constructor({ fetchImpl = fetch, measureDuration = measureMp3 } = {}) {
    this.fetchImpl = fetchImpl
    this.measureDuration = measureDuration
  }

  async systemVoices() { return presets.map(voice => ({ ...voice })) }

  async invoke(connection, { model, voiceId, text, speed = 1, includeTimings }) {
    if (model !== DOUBAO_MODEL || !presets.some(voice => voice.voiceId === voiceId)) {
      throw Object.assign(new Error('请选择豆包 3.0 预置音色'), { code: 'VOICE_INPUT_INVALID' })
    }
    const hasHan = /\p{Script=Han}/u.test(text) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
    const languageCode = hasHan ? 'zh' : /^[\x00-\x7f]+$/.test(text) ? 'en' : 'auto'
    const enabledTimings = includeTimings === true && languageCode !== 'auto'
    const url = new URL(DOUBAO_ENDPOINT.replace('{voice_id}', encodeURIComponent(voiceId)), DOUBAO_ORIGIN)
    let response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Number(connection.timeoutMs) || 120000),
        headers: { 'X-Api-Key': connection.apiKey, 'X-Request-Id': randomUUID(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, model_id: DOUBAO_MODEL, language_code: languageCode, output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
          voice_settings: { speed }, enable_subtitle: enabledTimings }),
      })
    } catch { throw streamError() }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      const code = [401, 403].includes(response.status) ? 'VOICE_DOUBAO_AUTH_FAILED' : response.status === 429 ? 'VOICE_DOUBAO_RATE_LIMIT' : 'VOICE_DOUBAO_REJECTED'
      if (response.status >= 400 && response.status < 500 && ![408, 499].includes(response.status)) throw Object.assign(new Error('豆包语音拒绝了请求'), { code })
      throw streamError()
    }

    try {
      const { bytes, alignments, badTiming } = await readSpeech(response.body)
      const durationSec = await this.measureDuration(bytes)
      if (!Number.isFinite(durationSec) || durationSec <= 0) throw streamError()
      const words = alignments.flatMap(item => item.boundaries)
      const sentences = alignments.map(({ text, boundaries }) => ({
        kind: 'sentence', text, startSec: boundaries[0].startSec, endSec: boundaries.at(-1).endSec,
      }))
      const combined = [...sentences, ...words].sort((a, b) => a.startSec - b.startSec)
      const valid = enabledTimings && !badTiming && validSpeechBoundaries(words, durationSec)
      // One audio snapshot can expose both levels. Keep valid word times if the combined output would exceed limits.
      const boundaries = valid && validSpeechBoundaries(combined, durationSec) ? combined : words
      return { bytes, durationSec, characters: billableSpeechCharacters(text),
        timingStatus: valid ? 'provider' : 'unavailable', boundaries: valid ? boundaries : [],
        ...(valid ? {} : { timingUnavailableReason: badTiming || alignments.length ? 'invalid' : 'missing' }) }
    } catch { throw streamError() }
  }
}
