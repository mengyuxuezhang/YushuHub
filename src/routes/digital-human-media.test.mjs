import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import express from 'express'
import { registerDigitalHumanMediaRoutes } from './digital-human-media.mjs'

test('mock media routes return fixtures and keep cloned voice IDs scoped to the caller', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'likeadmin-media-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'speech.mp3'), 'mock-speech')
  await writeFile(path.join(root, 'avatar.mp4'), 'mock-avatar')
  const app = express()
  app.use(express.json())
  registerDigitalHumanMediaRoutes(app, { mockDirectory: root, authenticate(req, res, next) {
    const id = req.get('Authorization')
    if (!id) return res.sendStatus(401)
    req.clientUser = { id }
    next()
  } })
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/client/digital-human`
  assert.equal((await fetch(`${endpoint}/sample`)).status, 401)

  const headers = { Authorization: 'test-user-a' }
  const form = new FormData()
  form.set('name', '模拟音色')
  form.set('audio', new Blob([new Uint8Array([1, 2, 3])]), 'fixture.mp3')
  assert.equal((await fetch(`${endpoint}/clone`, { method: 'POST', headers, body: form })).status, 400)
  form.set('consent', 'true')
  const clone = await fetch(`${endpoint}/clone`, { method: 'POST', headers, body: form })
  assert.equal(clone.status, 200)
  const { data: voice } = await clone.json()
  const status = await fetch(endpoint, { headers })
  assert.deepEqual((await status.json()).data, { mode: 'mock', voices: [voice] })
  const body = JSON.stringify({ voiceId: voice.id, text: '演示', speed: 1 })
  const speech = id => fetch(`${endpoint}/speech`, { method: 'POST', body, headers: { Authorization: id, 'Content-Type': 'application/json' } })
  assert.equal(await (await speech('test-user-a')).text(), 'mock-speech')
  assert.equal((await speech('test-user-b')).status, 400)
  const avatar = await fetch(`${endpoint}/sample`, { headers })
  assert.equal(avatar.headers.get('content-type'), 'video/mp4')
  assert.equal(await avatar.text(), 'mock-avatar')
})
