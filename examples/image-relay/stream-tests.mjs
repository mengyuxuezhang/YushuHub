import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { serve, forward } from './http.mjs'

async function fixture(t, idleMs) {
  const src = new PassThrough()
  src.statusCode = 200
  src.headers = { 'content-type': 'text/event-stream' }
  const server = serve('127.0.0.1', 0, '/stream', async (req, res, signal, touch) => {
    req.resume()
    await forward(src, res, signal, {}, touch)
  }, 1, idleMs)
  t.after(() => {
    src.destroy()
    server.close()
    server.closeAllConnections()
  })
  await once(server, 'listening')
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/stream', {method:'POST'})
  assert.equal(response.status, 200)
  return {src, response}
}

async function continuous(t, idleMs, spacing, count) {
  const {src, response} = await fixture(t, idleMs)
  const read = response.text()
  read.catch(() => {})
  let expected = ''
  for (let i = 0; i < count; i++) {
    await delay(spacing)
    const chunk = 'data: ' + i + '\n\n'
    expected += chunk
    assert.equal(src.destroyed, false)
    src.write(chunk)
  }
  src.end('data: [DONE]\n\n')
  assert.equal(await read, expected + 'data: [DONE]\n\n')
}

test('active response lasts several idle windows with unchanged payload', {timeout:8000}, async t => {
  await continuous(t, 450, 90, 14)
})
test('idle stream is cancelled and releases upstream', {timeout:5000}, async t => {
  const {src, response} = await fixture(t, 350)
  const closed = once(src, 'close').catch(() => {})
  src.write('data: one\n\n')
  await assert.rejects(response.text())
  await closed
  assert.ok(src.destroyed)
})
test('client cancellation closes upstream without waiting for the idle timer', {timeout:4000}, async t => {
  const {src, response} = await fixture(t)
  const closed = once(src, 'close').catch(() => {})
  await response.body.cancel()
  await closed
  assert.ok(src.destroyed)
})
if (process.env.LONG_STREAM === '1') {
  test('continuous stream crosses five real minutes using the production default', {timeout:355000}, async t => {
    await continuous(t, undefined, 5000, 62)
  })
}
