import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createLikeAdminMediaProvider } from './likeadmin-media.mjs'
import { fetchLikeAdminHttps } from './likeadmin-https.mjs'
import { BufferSource, Input, MP3, WAVE } from 'mediabunny'
import { mediaFailure } from '../repositories/likeadmin-media.mjs'
import { legacyLikeAdminKeyScope, LIKEADMIN_AVATAR_AUDIO_SECONDS, LIKEADMIN_MODELS, LIKEADMIN_ORIGIN, LIKEADMIN_SPEECH_MAX_CHARACTERS } from './likeadmin-models.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxSpeech = 20 * 1024 * 1024
const maxAvatar = 40 * 1024 * 1024
const hash = x => createHash('sha256').update(x).digest('hex')
const status = row => ({ id: row.id, state: row.state, points: Number(row.points), errorCode: row.error_code || '', audioAssetId: row.audio_asset_id })
const userOf = row => ({ id: row.user_id, organizationId: row.organization_id })
const quote = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000 && Number(value.toFixed(6)) === value
const requireId = id => { if (typeof id !== 'string' || !uuid.test(id)) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400); return id }
const avatarModels = LIKEADMIN_MODELS.filter(model => model.kind === 'avatar')

function imageType(bytes) {
  if (bytes?.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return { name: 'portrait.png', mimeType: 'image/png' }
  if (bytes?.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))) return { name: 'portrait.jpg', mimeType: 'image/jpeg' }
  throw mediaFailure('LIKEADMIN_PORTRAIT_INVALID',400)
}

function audioType(bytes) {
  if (bytes?.subarray(0,4).toString() === 'RIFF' && bytes.subarray(8,12).toString() === 'WAVE') return { name:'speech.wav', mimeType:'audio/wav' }
  if (bytes?.subarray(0,3).toString() === 'ID3' || (bytes?.[0] === 255 && (bytes[1] & 224) === 224)) return { name:'speech.mp3', mimeType:'audio/mpeg' }
  throw mediaFailure('LIKEADMIN_AUDIO_INVALID',400)
}

async function drivingAudioDuration(bytes, mimeType) {
  const input = new Input({ source:new BufferSource(bytes), formats:[mimeType === 'audio/wav' ? WAVE : MP3] })
  try {
    const tracks = await input.getTracks()
    const duration = await input.computeDuration()
    if (tracks.length !== 1 || tracks[0].type !== 'audio' || !Number.isFinite(duration) ||
      duration < LIKEADMIN_AVATAR_AUDIO_SECONDS.min || duration > LIKEADMIN_AVATAR_AUDIO_SECONDS.max) throw new Error()
    return duration
  } catch { throw mediaFailure('LIKEADMIN_AUDIO_INVALID',400) }
  finally { input.dispose() }
}

async function fetchMedia(urlString, limit) {
  const result = await fetchLikeAdminHttps(urlString,{ redirect:'error', signal:AbortSignal.timeout(45_000) })
  if (!result.ok) {
    result.body.destroy()
    throw mediaFailure('LIKEADMIN_RESULT_UNAVAILABLE')
  }
  const chunks = []
  let size = 0
  for await (const chunk of result.body) {
    size += chunk.length
    if (size > limit) throw mediaFailure('LIKEADMIN_RESULT_TOO_LARGE')
    chunks.push(chunk)
  }
  if (!size) throw mediaFailure('LIKEADMIN_RESULT_UNAVAILABLE')
  return Buffer.concat(chunks)
}

export class ManagedLikeAdminMedia {
  constructor({ repository, vault, artifactRoot, providerFactory = createLikeAdminMediaProvider, download = fetchMedia }) {
    this.repository = repository
    this.vault = vault
    this.root = artifactRoot
    this.providerFactory = providerFactory
    this.download = download
  }

  async clientStatus(user, pricingVersion) {
    const config = await this.repository.configuration(user.organizationId)
    if (!config) return { mode:'disabled',voices:[] }
    const { clone, speech, avatar } = config.quotes
    if (pricingVersion !== 'duration-v2' && (!clone || !speech || !avatar)) return { mode:'disabled',voices:[] }
    const status = { mode:'live', voices:await this.repository.voices(user, config.origin) }
    const durationPricing = avatar?.meter === 'audio_seconds'
    // Older clients expect a fixed avatar price and must stop before synthesizing narration.
    if (durationPricing && !['duration', 'duration-v2'].includes(pricingVersion)) return status
    const prices = {
      ...(clone ? { clone:clone.points } : {}),
      ...(speech ? { speech:speech.points } : {}),
      ...(avatar?.meter === 'request' ? { avatar:avatar.points } : {}),
    }
    return { ...status, prices, ...(durationPricing ? {
      avatarPricing:{ pointsPerSecond:avatar.points, minSeconds:LIKEADMIN_AVATAR_AUDIO_SECONDS.min, maxSeconds:LIKEADMIN_AVATAR_AUDIO_SECONDS.max },
    } : {}) }
  }

  async avatarQuote(user, audio) {
    const avatarDurationSec = await drivingAudioDuration(audio, audioType(audio).mimeType)
    const config = await this.repository.configuration(user.organizationId, { kinds:avatarModels, avatarDurationSec })
    if (!config) throw mediaFailure('LIKEADMIN_DISABLED')
    const { meter, points, durationSec } = config.quotes.avatar
    if (meter !== 'audio_seconds') throw mediaFailure('LIKEADMIN_PRICE_CHANGED')
    return { points, durationSec }
  }

  async provider(row) {
    const apiKey = await this.vault.unseal(row.secret_ciphertext,row.credential_account_id || legacyLikeAdminKeyScope(row.organization_id))
    return this.providerFactory({ apiKey, origin:row.upstream_origin || LIKEADMIN_ORIGIN, timeoutMs:row.upstream_timeout_ms ?? undefined })
  }

  artifact(row) {
    const file = hash(JSON.stringify([row.organization_id,row.user_id,row.id]))
    return path.join(this.root,`${file}.${row.kind === 'avatar' ? 'mp4' : 'mp3'}`)
  }

  async saveArtifact(row, bytes) {
    await mkdir(this.root,{recursive:true,mode:0o700})
    const target = this.artifact(row)
    const temp = target + '.' + randomUUID()
    try { await writeFile(temp,bytes,{flag:'wx',mode:0o600}); await rename(temp,target) }
    finally { await rm(temp,{force:true}) }
  }

  async run(user, input, work) {
    const { task, created } = await this.repository.reserve(user,input)
    if (!created) return task
    try { return await work(task,await this.provider(task)) }
    catch (error) {
      // Keep reservations when the upstream request may have succeeded.
      return this.repository.finish(user,task.id,error.outcomeUnknown ? 'outcome_unknown' : 'failed',
        { errorCode: /^[A-Z_]{3,80}$/.test(error.code || '') ? error.code : 'LIKEADMIN_OPERATION_FAILED' })
    }
  }

  async clone(user,{ id, name, confirmedPoints, audio }) {
    requireId(id)
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || !quote(confirmedPoints)) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400)
    const audioInfo = audioType(audio)
    const input = { id, kind:'clone', confirmedPoints, voiceName:name.trim(), fingerprint:hash(JSON.stringify([name.trim(),hash(audio)])) }
    const row = await this.run(user,input,async (task,provider) => {
      const audioUrl = await provider.upload(audio,audioInfo)
      const { voiceId } = await provider.cloneVoice({ name:task.voice_name,audioUrl })
      if (typeof voiceId !== 'string' || !voiceId || voiceId.length > 160) throw Object.assign(mediaFailure('LIKEADMIN_VOICE_INVALID'),{outcomeUnknown:true})
      return this.afterEffect(() => this.repository.finish(user,id,'completed',{upstreamVoiceId:voiceId}))
    })
    if (row.state !== 'completed') throw mediaFailure(row.error_code || 'LIKEADMIN_TASK_PENDING')
    return { id:row.id,name:row.voice_name }
  }

  async afterEffect(work) {
    try { return await work() }
    catch { throw Object.assign(mediaFailure('LIKEADMIN_RESULT_UNCONFIRMED'),{outcomeUnknown:true}) }
  }

  async speech(user,{ id, voiceId, text, speed, confirmedPoints }) {
    requireId(id)
    const speechCharacters = typeof text === 'string' ? [...text].length : 0
    if (!speechCharacters || !text.trim() || speechCharacters > LIKEADMIN_SPEECH_MAX_CHARACTERS || !Number.isFinite(speed) || speed < 0.5 || speed > 2 ||
      (confirmedPoints !== undefined && !quote(confirmedPoints))) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400)
    const voice = voiceId === 'likeadmin-default' ? null : await this.repository.voice(user,requireId(voiceId))
    if (!voice && voiceId !== 'likeadmin-default') throw mediaFailure('LIKEADMIN_VOICE_NOT_FOUND',404)
    const input = { id, kind:'speech',confirmedPoints,speechCharacters,
      voiceOrigin:voice && (voice.upstream_origin || LIKEADMIN_ORIGIN),fingerprint:hash(JSON.stringify([voiceId,text,speed])) }
    const row = await this.run(user,input,async (task,provider) => {
      const { audioUrl } = await provider.synthesize({ text,voiceId:voice?.upstream_id,speed })
      return this.afterEffect(async () => {
        const bytes = await this.download(audioUrl,maxSpeech)
        if (audioType(bytes).mimeType !== 'audio/mpeg') throw mediaFailure('LIKEADMIN_AUDIO_INVALID')
        await this.saveArtifact(task,bytes)
        return this.repository.finish(user,id,'completed')
      })
    })
    if (row.state !== 'completed') throw mediaFailure(row.error_code || 'LIKEADMIN_TASK_PENDING')
    return readFile(this.artifact(row))
  }

  async avatar(user,{ id, projectId, confirmedPoints, confirmedMeter, image, audio }) {
    requireId(id); requireId(projectId)
    if (!quote(confirmedPoints) || (confirmedMeter !== undefined && confirmedMeter !== 'audio_seconds')) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400)
    const picture = imageType(image)
    const speech = audioType(audio)
    const avatarDurationSec = await drivingAudioDuration(audio, speech.mimeType)
    const input = {id,kind:'avatar',projectId,confirmedPoints,confirmedMeter,avatarDurationSec,
      audioAssetId:hash(audio),fingerprint:hash(JSON.stringify([projectId,hash(image),hash(audio)]))}
    const row = await this.run(user,input,async (task,provider) => {
      const [portraitUrl,audioUrl] = await Promise.all([provider.upload(image,picture),provider.upload(audio,speech)])
      const { taskId } = await provider.submitAvatar({ portraitUrl,audioUrl,mode:'fast' })
      return this.afterEffect(() => this.repository.submitted(user,task.id,taskId))
    })
    return status(row)
  }

  async history(user,projectId) {
    return (await this.repository.history(user,requireId(projectId))).map(status)
  }

  async avatarFile(user,id) {
    const row = await this.repository.task(user,requireId(id))
    if (row.kind !== 'avatar' || row.state !== 'completed') throw mediaFailure('LIKEADMIN_RESULT_NOT_READY')
    return readFile(this.artifact(row))
  }

  async poll() {
    const rows = await this.repository.due()
    await Promise.allSettled(rows.map(async row => {
      if (!await this.repository.claim(row)) return
      const user = userOf(row)
      try {
        const result = await (await this.provider(row)).queryAvatar(row.provider_id)
        if (result.status === 'failed') await this.repository.finish(user,row.id,'failed',{errorCode:'LIKEADMIN_AVATAR_FAILED'})
        if (result.status === 'completed') {
          const bytes = await this.download(result.videoUrl,maxAvatar)
          if (bytes.subarray(4,8).toString() !== 'ftyp') throw mediaFailure('LIKEADMIN_VIDEO_INVALID')
          await this.saveArtifact(row,bytes)
          await this.repository.finish(user,row.id,'completed')
        }
      } finally { await this.repository.reschedule(row) }
    }))
  }
}
