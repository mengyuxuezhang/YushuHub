import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLikeAdminMediaProvider, readLikeAdminMediaConfig } from './likeadmin-media.mjs'
import { likeAdminHttpsUrl, publicLikeAdminLookup } from './likeadmin-https.mjs'
import { normalizeLikeAdminOrigin } from './likeadmin-models.mjs'

test('one backend key drives upload, voice cloning, speech, and digital-human task lookup', async () => {
  const config = readLikeAdminMediaConfig({ LIKEADMIN_MEDIA_API_KEY: 'fake-test-only' })
  const replies = [
    { code: 1, data: { url: 'https://assets.example/recording.mp3' } },
    { code: 1, data: { result: { model_id: 'test-voice' }, usage: {} } },
    { code: 1, data: { result: { format: 'mp3', audio_url: 'https://assets.example/speech.mp3' }, usage: {} } },
    { code: 1, data: { task_id: 'task_fixture' } },
    { code: 1, data: { result: { task_id: 'task_fixture', status: 'running', duration: 5.72 }, usage: {} } },
    { code: 1, data: { result: { task_id: 'task_fixture', status: 'done', data: { output_url: 'https://assets.example/avatar.mp4' } }, usage: {} } },
  ]
  const calls = []
  const provider = createLikeAdminMediaProvider(config, async (url, options) => {
    assert.equal(url.origin, 'https://api.likeadmin.cn')
    assert.equal(options.headers.Authorization, 'Bearer fake-test-only')
    assert.equal(options.redirect, 'error')
    calls.push([url.pathname, options.body instanceof FormData ? options.body : JSON.parse(options.body)])
    return Response.json(replies.shift())
  })
  const record = await provider.upload(new Uint8Array([1, 2, 3]), { name: 'record.mp3', mimeType: 'audio/mpeg' })
  const voice = await provider.cloneVoice({ name: '样本音色', audioUrl: record })
  const speech = await provider.synthesize({ text: '开始创作', voiceId: voice.voiceId, speed: 1 })
  const task = await provider.submitAvatar({ portraitUrl: 'https://assets.example/photo.png', audioUrl: speech.audioUrl })
  assert.deepEqual(await provider.queryAvatar(task.taskId), { status: 'running' })
  assert.deepEqual(await provider.queryAvatar(task.taskId), { status: 'completed', videoUrl: 'https://assets.example/avatar.mp4' })
  assert.deepEqual(calls.map(call => call[0]), [
    '/api/v1/upload', '/api/v1/apps/voice_tts/clone_voice', '/api/v1/apps/voice_tts/tts',
    '/api/v1/apps/image_human/submit', '/api/v1/apps/image_human/query', '/api/v1/apps/image_human/query',
  ])
  assert.equal(calls[0][1].get('file').name, 'record.mp3')
  assert.deepEqual(calls[1][1], { title: '样本音色', audio_url: record, visibility: 'private' })
  assert.equal(calls[2][1].reference_id, voice.voiceId)
  assert.deepEqual(calls[3][1], { file_url: 'https://assets.example/photo.png', ref_file_url: speech.audioUrl })
  assert.deepEqual(calls[4][1], { task_id: task.taskId })
})

test('missing provider stays disabled and an unknown paid submission is surfaced without retry', async () => {
  assert.equal(createLikeAdminMediaProvider(readLikeAdminMediaConfig({})), null)
  let calls = 0
  const provider = createLikeAdminMediaProvider(readLikeAdminMediaConfig({ LIKEADMIN_MEDIA_API_KEY: 'fake' }), async () => {
    calls++
    throw new Error('connection closed with sensitive upstream diagnostic')
  })
  await assert.rejects(provider.cloneVoice({ name: 'mock', audioUrl: 'https://assets.example/audio.mp3' }), error => {
    assert.equal(error.code, 'LIKEADMIN_RESPONSE_UNAVAILABLE')
    assert.equal(error.outcomeUnknown, true)
    assert.doesNotMatch(error.message, /sensitive/)
    return true
  })
  assert.equal(calls, 1)
})

test('compatible agents use their own API origin and media may be served from another public hostname', async () => {
  const origin = 'https://agent.example.com/api/v1/'
  assert.equal(normalizeLikeAdminOrigin(origin), 'https://agent.example.com')
  const provider = createLikeAdminMediaProvider({ origin, apiKey: 'fixture' }, async (url, options) => {
    assert.equal(url.href, 'https://agent.example.com/api/v1/apps/image_human/query')
    assert.equal(options.redirect, 'error')
    return Response.json({ code: 1, data: { status: 'done', output_url: 'https://cdn.example.net/video.mp4?signature=fixture' } })
  })
  assert.deepEqual(await provider.queryAvatar('fixture'), { status: 'completed', videoUrl: 'https://cdn.example.net/video.mp4?signature=fixture' })
  for (const bad of ['http://agent.example.com','https://agent.example.com/admin','https://key@agent.example.com','https://agent.example.com:8443']) {
    assert.throws(() => normalizeLikeAdminOrigin(bad), /公网 HTTPS/)
  }
  assert.throws(() => likeAdminHttpsUrl('https://localhost.local'), { code: 'LIKEADMIN_URL_UNSAFE' })
})

test('LikeAdmin socket lookup only returns public addresses', async () => {
  const resolve = records => new Promise((done, fail) => {
    const safeLookup = publicLikeAdminLookup((_domain, _options, callback) => callback(null, records))
    safeLookup('agent.example.com', { all: true }, (error, addresses) => error ? fail(error) : done(addresses))
  })
  const privateRecords = [
    { family: 4, address: '127.0.0.1' }, { family: 4, address: '169.254.169.254' },
    { family: 4, address: '10.2.4.8' }, { family: 6, address: '::ffff:127.0.0.1' },
    { family: 6, address: 'fd00::1' },
  ]
  const publicRecord = { family: 4, address: '1.1.1.1' }
  assert.deepEqual(await resolve([...privateRecords, publicRecord]), [publicRecord])
  await assert.rejects(resolve(privateRecords), { code: 'LIKEADMIN_URL_UNSAFE' })
})
