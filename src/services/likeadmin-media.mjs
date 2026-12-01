import { LIKEADMIN_ORIGIN as SERVICE_ORIGIN, LIKEADMIN_TIMEOUT_MS, normalizeLikeAdminOrigin } from './likeadmin-models.mjs'
import { fetchLikeAdminHttps, likeAdminHttpsUrl } from './likeadmin-https.mjs'

const MAX_RESPONSE_BYTES = 1024 * 1024

export class LikeAdminMediaError extends Error {
  constructor(code, { status, outcomeUnknown = false } = {}) {
    super(code)
    this.code = code
    this.status = status
    this.outcomeUnknown = outcomeUnknown
  }
}

export function readLikeAdminMediaConfig(env = process.env) {
  return { origin: SERVICE_ORIGIN, apiKey: String(env.LIKEADMIN_MEDIA_API_KEY || '').trim() }
}

async function limitedJson(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > MAX_RESPONSE_BYTES) throw new Error('RESPONSE_TOO_LARGE')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function firstString(...values) {
  return values.find(value => typeof value === 'string' && value.trim())?.trim()
}

function appResult(data) {
  return data?.result && typeof data.result === 'object' ? data.result : data
}

function httpsMediaUrl(value) {
  try { return likeAdminHttpsUrl(value).href }
  catch { throw new LikeAdminMediaError('LIKEADMIN_MEDIA_URL_INVALID') }
}

function safeCode(value) {
  const codes = {
    insufficient_points: 'LIKEADMIN_BALANCE_EXHAUSTED',
    key_quota_exceeded: 'LIKEADMIN_KEY_QUOTA_EXHAUSTED',
    permission_denied: 'LIKEADMIN_PERMISSION_DENIED',
    auth_failed: 'LIKEADMIN_AUTH_FAILED',
    invalid_request: 'LIKEADMIN_INPUT_INVALID',
    queue_limit_exceeded: 'LIKEADMIN_QUEUE_LIMIT',
  }
  return Object.hasOwn(codes, value) ? codes[value] : 'LIKEADMIN_REQUEST_FAILED'
}

export function createLikeAdminMediaProvider({ origin, apiKey, timeoutMs = LIKEADMIN_TIMEOUT_MS }, fetchImpl = fetchLikeAdminHttps) {
  if (!apiKey) return null
  let endpoint
  try { endpoint = normalizeLikeAdminOrigin(origin) }
  catch { throw new LikeAdminMediaError('LIKEADMIN_ORIGIN_INVALID') }
  async function request(path, body, { signal, effects = false } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const form = body instanceof FormData
    let response
    let payload
    try {
      response = await fetchImpl(new URL(`/api/v1/${path}`, endpoint), {
        method: 'POST',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        redirect: 'error',
        headers: { Authorization: `Bearer ${apiKey}`, ...(form ? {} : { 'Content-Type': 'application/json' }) },
        body: form ? body : JSON.stringify(body),
      })
      payload = await limitedJson(response)
    } catch (error) {
      if (error.code === 'LIKEADMIN_URL_UNSAFE') throw new LikeAdminMediaError('LIKEADMIN_ORIGIN_INVALID')
      throw new LikeAdminMediaError('LIKEADMIN_RESPONSE_UNAVAILABLE', { status: response?.status, outcomeUnknown: effects })
    }
    const businessCode = payload?.error?.code
    if (!response.ok || payload?.error || payload?.code === 0) {
      throw new LikeAdminMediaError(safeCode(businessCode), { status: response.status, outcomeUnknown: effects && response.status >= 500 })
    }
    return payload?.code === 1 ? payload.data : payload
  }

  return Object.freeze({
    async upload(bytes, { name, mimeType, signal }) {
      const form = new FormData()
      form.set('file', new Blob([bytes], { type: mimeType }), name)
      const data = await request('upload', form, { signal })
      return httpsMediaUrl(data?.url)
    },
    async cloneVoice({ name, audioUrl, signal }) {
      const data = appResult(await request('apps/voice_tts/clone_voice', {
        title: name, audio_url: httpsMediaUrl(audioUrl), visibility: 'private',
      }, { signal, effects: true }))
      const voiceId = firstString(data?.voice_id, data?.model_id, data?.reference_id, data?.id)
      if (!voiceId) throw new LikeAdminMediaError('LIKEADMIN_VOICE_RESULT_UNCONFIRMED', { outcomeUnknown: true })
      return { voiceId }
    },
    async synthesize({ text, voiceId, speed, signal }) {
      const data = appResult(await request('apps/voice_tts/tts', {
        text, ...(voiceId ? { reference_id: voiceId } : {}), format: 'mp3', prosody: { speed },
      }, { signal, effects: true }))
      const url = firstString(data?.audio_url, data?.output_url, data?.url)
      if (!url) throw new LikeAdminMediaError('LIKEADMIN_AUDIO_RESULT_UNCONFIRMED', { outcomeUnknown: true })
      return { audioUrl: httpsMediaUrl(url) }
    },
    async submitAvatar({ portraitUrl, audioUrl, mode, signal }) {
      const data = appResult(await request('apps/image_human/submit', {
        file_url: httpsMediaUrl(portraitUrl), ref_file_url: httpsMediaUrl(audioUrl), ...(mode ? { mode } : {}),
      }, { signal, effects: true }))
      const taskId = firstString(data?.task_id, data?.id)
      if (!taskId) throw new LikeAdminMediaError('LIKEADMIN_TASK_RESULT_UNCONFIRMED', { outcomeUnknown: true })
      return { taskId }
    },
    async queryAvatar(taskId, signal) {
      const data = appResult(await request('apps/image_human/query', { task_id: taskId }, { signal }))
      const status = data?.status
      if (['done', 'completed', 'succeeded'].includes(status)) {
        return { status: 'completed', videoUrl: httpsMediaUrl(firstString(data?.data?.output_url, data?.output_url)) }
      }
      if (['failed', 'cancelled', 'canceled', 'error'].includes(status)) return { status: 'failed' }
      if (['pending', 'queued', 'running', 'processing'].includes(status)) return { status: 'running' }
      throw new LikeAdminMediaError('LIKEADMIN_TASK_STATUS_UNRECOGNIZED')
    },
  })
}
