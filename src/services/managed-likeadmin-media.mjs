import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createLikeAdminMediaProvider, readLikeAdminMediaConfig } from './likeadmin-media.mjs'
import { BufferSource, Input, MP3, WAVE } from 'mediabunny'
import { mediaFailure } from '../repositories/likeadmin-media.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const outputHost = 'oss.gpu.likeadmin.cn'
const maxSpeech = 20 * 1024 * 1024
const maxAvatar = 40 * 1024 * 1024
const hash = x => createHash('sha256').update(x).digest('hex')
const scope = organizationId => `likeadmin-media:${organizationId}`
const status = row => ({ id: row.id, state: row.state, points: Number(row.points), errorCode: row.error_code || '', audioAssetId: row.audio_asset_id })
const userOf = row => ({ id: row.user_id, organizationId: row.organization_id })
const quote = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1_000_000 && Number(value.toFixed(6)) === value
const requireId = id => { if (typeof id !== 'string' || !uuid.test(id)) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400); return id }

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

async function usableDrivingAudio(bytes, mimeType) {
  const input = new Input({ source:new BufferSource(bytes), formats:[mimeType === 'audio/wav' ? WAVE : MP3] })
  try {
    const tracks = await input.getTracks()
    const duration = await input.computeDuration()
    if (tracks.length !== 1 || tracks[0].type !== 'audio' || !Number.isFinite(duration) || duration < 0.5 || duration > 30) throw new Error()
  } catch { throw mediaFailure('LIKEADMIN_AUDIO_INVALID',400) }
  finally { input.dispose() }
}

async function fetchMedia(urlString, limit) {
  const url = new URL(urlString)
  if (url.protocol !== 'https:' || url.hostname !== outputHost || url.port || url.username || url.password) throw mediaFailure('LIKEADMIN_MEDIA_URL_INVALID')
  const result = await fetch(url,{ redirect:'error', signal:AbortSignal.timeout(45_000) })
  if (!result.ok || !result.body) throw mediaFailure('LIKEADMIN_RESULT_UNAVAILABLE')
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

  settingsView(row) {
    return { enabled: Boolean(row?.enabled), configured: Boolean(row?.secret_ciphertext),
      clone: Number(row?.clone_points ?? 0), speech: Number(row?.speech_points ?? 0), avatar: Number(row?.avatar_points ?? 0) }
  }

  async settings(user) {
    return this.settingsView(await this.repository.settings(user.organizationId))
  }

  async configure(user, input) {
    if (typeof input?.enabled !== 'boolean' || ![input.clone,input.speech,input.avatar].every(quote) ||
      (input.key !== undefined && (typeof input.key !== 'string' || (input.key && !/^sk-[A-Za-z0-9_-]{8,250}$/.test(input.key))))) throw mediaFailure('LIKEADMIN_CONFIG_INVALID',400)
    const current = await this.repository.settings(user.organizationId)
    if (input.enabled && !input.key && !current?.secret_ciphertext) throw mediaFailure('LIKEADMIN_KEY_REQUIRED',400)
    const ciphertext = input.key ? await this.vault.seal(input.key,scope(user.organizationId)) : ''
    return this.settingsView(await this.repository.saveSettings(user.organizationId,{...input,ciphertext}))
  }

  async clientStatus(user) {
    const { enabled, configured, ...prices } = await this.settings(user)
    if (!enabled || !configured) return { mode:'disabled',voices:[] }
    return { mode:'live', voices:await this.repository.voices(user), prices }
  }

  async provider(row) {
    const apiKey = await this.vault.unseal(row.secret_ciphertext,scope(row.organization_id))
    return this.providerFactory(readLikeAdminMediaConfig({ LIKEADMIN_MEDIA_API_KEY:apiKey }))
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

  async speech(user,{ id, voiceId, text, speed }) {
    requireId(id)
    if (typeof text !== 'string' || !text.trim() || [...text].length > 500 || !Number.isFinite(speed) || speed < 0.5 || speed > 2) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400)
    const voice = voiceId === 'likeadmin-default' ? null : await this.repository.voice(user,requireId(voiceId))
    if (!voice && voiceId !== 'likeadmin-default') throw mediaFailure('LIKEADMIN_VOICE_NOT_FOUND',404)
    const input = { id, kind:'speech',fingerprint:hash(JSON.stringify([voiceId,text,speed])) }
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

  async avatar(user,{ id, projectId, confirmedPoints, image, audio }) {
    requireId(id); requireId(projectId)
    if (!quote(confirmedPoints)) throw mediaFailure('LIKEADMIN_INPUT_INVALID',400)
    const picture = imageType(image)
    const speech = audioType(audio)
    await usableDrivingAudio(audio, speech.mimeType)
    const input = {id,kind:'avatar',projectId,confirmedPoints,audioAssetId:hash(audio),fingerprint:hash(JSON.stringify([projectId,hash(image),hash(audio)]))}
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
