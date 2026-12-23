import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { split, restore, ImageStore, hash, nonce, verifyHeaders } from './codec.mjs'
import { frame } from './transport.mjs'
import { eligible, publicAddress } from './destination.mjs'
import { relayClient } from './cloud.mjs'
import { read } from './http.mjs'
for (const ip of [
  '127.0.0.1',
  '10.1.1.1',
  '192.168.1.1',
  '169.254.169.254',
  '::ffff:127.0.0.1',
  '::1',
  'fc00::1',
])
  assert.equal(publicAddress(ip), false)
assert(publicAddress('1.1.1.1'))
for (const url of [
  'http://example.org/v1/chat/completions',
  'https://a:b@example.org/v1/chat/completions',
  'https://127.0.0.1/v1/chat/completions',
  'https://host.local/chat/completions',
  'https://example.org/admin',
])
  assert(!eligible(url))
assert(eligible('https://new.example.org/other/v1/chat/completions'))
const val = 'data:image/png;base64,' + 'abcd'.repeat(5000)
const part = { type: 'image_url', image_url: { url: val } }
const make = (name, im = true) =>
  JSON.stringify({
    model: name,
    messages: [{ role: 'user', content: [{ type: 'text', text: '测试😀' }, ...(im ? [part, part] : [])] }],
    stream: true,
  })
const raw = make('sample'),
  { ids, imgs, parts, sha } = split(Buffer.from(raw), 'sample')
const cache = new ImageStore(50000, 20)
const pack = { ids, parts, sha, images: Object.fromEntries(imgs) }
assert.equal(imgs.size, 1)
assert.equal(restore(pack, cache, 'a', 'sample').buf.toString(), raw)
assert(restore({ ...pack, images: {} }, cache, 'b', 'sample').missing)
assert.throws(() => restore({ ...pack, sha: hash('bad') }, cache, 'a', 'sample'))
await delay(25)
assert(restore({ ...pack, images: {} }, cache, 'a', 'sample').missing)
const dir = await mkdtemp(join(tmpdir(), 'image-relay-'))
const bind = async (server) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const tmp = http.createServer()
const port = await bind(tmp)
tmp.close()
const base = (p) => 'http://127.0.0.1:' + p
const cfg = {
  localTest: true,
  port,
  edge: base(port) + '/call',
  path: '/call',
  host: '127.0.0.1',
  secret: nonce() + nonce(),
  payloadKey: nonce() + nonce(),
  mode: 'per-request',
  routeId: hash('unit'),
  maxWorkingBytes: 40000000,
}
const cred = 'Bearer ' + nonce(),
  events = []
const encrypted = frame(cfg, cfg.path, sha, { authorization: cred, text: raw })
assert(!encrypted.body.includes(cred) && !encrypted.body.includes('data:image/'))
const seen = new Map()
verifyHeaders(cfg.secret, cfg.path, encrypted.headers, seen)
assert.throws(() => verifyHeaders(cfg.secret, cfg.path, encrypted.headers, seen))
let calls = 0,
  mode = 'success',
  expected = raw
function provider() {
  return http.createServer(async (req, res) => {
    calls++
    assert.equal(req.headers.authorization, cred)
    assert.equal(req.headers['x-okpa-proof-nonce'], 'k'.repeat(43))
    assert.equal((await read(req)).toString(), expected)
    if (mode === 'drop') {
      req.socket.destroy()
      return
    }
    if (mode === 'conflict') {
      res.writeHead(409)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'unit' })
    if (mode === 'early') {
      res.write('data: [DONE]\n\n')
      setTimeout(() => res.end(), 300)
      return
    }
    if (mode === 'cut') {
      res.write('data: hi\n\n')
      setTimeout(() => res.socket?.destroy(), 80)
      return
    }
    res.write('data: hi\n\n')
    setTimeout(() => res.end('data: [DONE]\n\n'), 20)
  })
}
const a = provider(),
  b = provider(),
  u1 = base(await bind(a)) + '/v1/chat/completions',
  u2 = base(await bind(b)) + '/v2/chat/completions'
const call = (relay, url, model = 'sample', session = 'one', user = 'u', im = true) => {
  expected = make(model, im)
  return relay.request(
    {
      headers: { 'x-agent-session-id': session, 'x-agent-client-platform': 'desktop' },
      clientUser: { id: user },
    },
    { model: { modelId: model, modelType: 'text' }, provider: { id: 'prov' }, key: { id: 'test' } },
    url,
    {
      method: 'POST',
      body: expected,
      signal: AbortSignal.timeout(7000),
      headers: { authorization: cred, 'x-okpa-proof-nonce': 'k'.repeat(43), 'x-okpa-request-hash': sha },
    },
  )
}
await writeFile(join(dir, 'settings'), JSON.stringify(cfg))
const proc = spawn(
  process.execPath,
  [fileURLToPath(new URL('./edge.mjs', import.meta.url)), join(dir, 'settings')],
  { stdio: ['ignore', 'pipe', 'inherit'] },
)
try {
  await once(proc.stdout, 'data', { signal: AbortSignal.timeout(5000) })
  const relay = relayClient(cfg, (x) => events.push(x))
  assert.equal(await relay.ready(), 'ok')
  assert.equal((await fetch(cfg.edge, { method: 'POST', body: '{}' })).status, 403)
  assert.equal(
    (await fetch(cfg.edge, { method: 'POST', headers: encrypted.headers, body: 'changed' })).status,
    403,
  )
  for (const args of [
    [u1],
    [u1],
    [u2, 'future-model'],
    [u1, 'sample', 'two'],
    [u1, 'sample', 'one', 'v'],
    [u2],
  ]) {
    const res = await call(relay, ...args)
    assert.equal(res.headers.get('x-request-id'), 'unit')
    assert.equal(await res.text(), 'data: hi\n\ndata: [DONE]\n\n')
  }
  assert.deepEqual(
    events.map((e) => e.hits),
    [0, 1, 0, 0, 0, 0],
  )
  const direct = await call(relay, u1, 'sample', 'one', 'u', false)
  await direct.text()
  assert.equal(events.length, 6)
  mode = 'early'
  const stream = (await call(relay, u1)).body.getReader()
  assert.equal(Buffer.from((await stream.read()).value).toString(), 'data: [DONE]\n\n')
  await stream.cancel()
  await delay(60)
  assert(!events.some((x) => x.fault))
  mode = 'cut'
  const problems = []
  const broken = await call(
    relayClient(cfg, (x) => problems.push(x)),
    u1,
  )
  await assert.rejects(broken.text())
  assert(problems.some((x) => x.fault === 'edge_stream'))
  console.log('PASS deliberate SSE cancellation versus a broken stream')
  mode = 'conflict'
  assert.equal((await call(relay, u1)).status, 409)
  mode = 'drop'
  await assert.rejects(call(relay, u1), /unknown/)
  assert.equal(calls, 11)
  proc.kill()
  await once(proc, 'exit')
  mode = 'success'
  const fallback = await call(
    relayClient(cfg, () => {}),
    u1,
  )
  assert.equal(fallback.status, 200)
  await fallback.text()
  assert.equal(calls, 12)
  console.log(
    'PASS signed envelopes, replay, unsafe destinations, byte equality, scope, TTL, two providers, new model, SSE, proofs, text, outage fallback, no retry after dispatch',
  )
} finally {
  proc.kill()
  a.close()
  b.close()
  a.closeAllConnections()
  b.closeAllConnections()
  await rm(dir, { recursive: true, force: true })
}
