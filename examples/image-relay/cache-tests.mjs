import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { nonce, hash, mac, IMAGE_TTL_MS, ImageStore } from './codec.mjs'
import { unpack } from './transport.mjs'
import { relayClient } from './cloud.mjs'
import { json, read } from './http.mjs'

test('6h idle expiration, renewed per hit, no stale revival, per-scope LRU', () => {
  const real = Date.now
  let time = real()
  Date.now = () => time
  try {
    const h = 3600000,
      c = new ImageStore(10)
    assert.equal(IMAGE_TTL_MS, 6 * h)
    c.put('x', 'A', 'one')
    c.put('y', 'A', 'two')
    time += 5 * h
    assert.equal(c.get('x', 'A'), 'one')
    time += h
    c.expire()
    assert.equal(c.get('y', 'A'), undefined)
    assert.equal(c.bytes, 3)
    assert.equal(c.get('x', 'A'), 'one')
    time += 6 * h - 1
    assert.equal(c.get('x', 'A'), 'one')
    time += 6 * h
    assert.equal(c.get('x', 'A'), undefined)
    assert.equal(c.bytes, 0)
    c.put('x', 'A', 'one')
    c.put('x', 'B', 'two')
    c.get('x', 'A')
    c.put('x', 'C', 'three')
    assert.equal(c.bytes, 8)
    assert(!c.get('x', 'B'))
    assert.equal(c.get('x', 'A'), 'one')
  } finally {
    Date.now = real
  }
})
const listen = async (t, s) => {
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  t.after(() => {
    s.closeAllConnections()
    s.close()
  })
  return 'http://127.0.0.1:' + s.address().port
}
async function scenario(t, steps, opts = {}) {
  let probes = 0,
    delivered = 0,
    direct = 0
  const seen = new Map(),
    events = [],
    marks = []
  const cfg = {
    localTest: true,
    path: '/call',
    secret: nonce() + nonce(),
    payloadKey: nonce() + nonce(),
    routeId: hash('test'),
    maxWorkingBytes: 40000000,
  }
  const sensitive = 'Bearer ' + nonce()
  const img = 'data:image/png;base64,' + 'ABcd'.repeat(2048)
  const body = JSON.stringify({
    model: 'private-name',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: img } }] }],
  })
  const endpoint =
    (await listen(
      t,
      http.createServer(async (req, res) => {
        direct++
        assert.equal((await read(req)).toString(), body)
        json(res, { ok: true })
      }),
    )) + '/v1/chat/completions'
  const controller = new AbortController()
  cfg.edge =
    (await listen(
      t,
      http.createServer(async (req, res) => {
        const { pack, nonce: n } = await unpack(cfg, req, seen)
        if (pack.op === 'probe') {
          marks.push(n)
          const step = steps[probes++]
          assert(step, 'extra probe')
          if (step === 'timeout') return
          if (step === 'reset') {
            req.socket.destroy()
            return
          }
          if (step === 'cancel') {
            controller.abort()
            return
          }
          if (step === 'route') {
            res.setHeader('x-relay-unsent', mac(cfg.secret, 'route:' + n))
            return json(res, { code: 'EAI_AGAIN', stage: 'provider_dns' }, 503)
          }
          if (typeof step === 'number') return json(res, { error: 'private-' + sensitive }, step)
          return json(res, {
            proof: step === 'invalid' ? 'bad' : mac(cfg.secret, 'probe:' + n),
            missing: [],
            renewed: 1,
            ttlMs: IMAGE_TTL_MS,
          })
        }
        assert.equal(pack.op, 'call')
        delivered++
        assert.equal(pack.authorization, sensitive)
        if (opts.ambiguous) {
          req.socket.destroy()
          return
        }
        res.setHeader('x-relay-proof', mac(cfg.secret, ['sent', n, pack.sha, 200].join(':')))
        json(res, { ok: true })
      }),
    )) + cfg.path
  const relay = relayClient(cfg, (e) => events.push(e))
  const result = relay.request(
    {
      headers: { 'x-agent-session-id': 'session', 'x-agent-client-platform': 'desktop' },
      clientUser: { id: 'private-user' },
    },
    {
      key: { id: 'key' },
      provider: { id: 'private-provider' },
      model: { modelType: 'text', modelId: 'private-name' },
    },
    endpoint,
    { method: 'POST', body, signal: controller.signal, headers: { authorization: sensitive } },
  )
  if (opts.ambiguous) await assert.rejects(result, /unknown/)
  else if (opts.cancel) await assert.rejects(result)
  else assert.deepEqual(await (await result).json(), { ok: true })
  await delay(5)
  assert.deepEqual(
    [probes, delivered, direct],
    [steps.length, opts.cancel || opts.fallback ? 0 : 1, opts.fallback ? 1 : 0],
  )
  assert.equal(new Set(marks).size, marks.length)
  const logs = JSON.stringify(events)
  for (const secret of [
    cfg.secret,
    sensitive,
    img,
    endpoint,
    hash(img),
    'private-name',
    'private-provider',
    'private-user',
  ])
    assert(!logs.includes(secret))
  if (steps.length === 2) assert.equal(events[0].retry, true)
  if (!opts.cancel && !opts.fallback && !opts.ambiguous) {
    assert.equal(events.at(-1).probeAttempts, steps.length)
    assert.equal(events.at(-1).renewed, 1)
    assert(!events.some((e) => e.fault))
  }
  return events
}
test('isolated query errors, retry once, fresh signatures, no duplicate billing or log secrets', async (t) => {
  for (const s of ['reset', 'route', 502, 503, 504]) await scenario(t, [s, 'ok'])
  for (const s of ['invalid', 400, 401, 403, 429]) await scenario(t, [s], { fallback: true })
  await scenario(t, ['reset', 'reset'], { fallback: true })
  await scenario(t, ['cancel'], { cancel: true })
  await scenario(t, ['reset', 'ok'], { ambiguous: true })
})
test('first query stalls, retry succeeds', async (t) => {
  const events = await scenario(t, ['timeout', 'ok'])
  assert.equal(events[0].code, 'TIMEOUT')
  assert.equal(events[0].budgetMs, 4500)
  assert(events[0].elapsedMs >= 4400)
})
test('both deadlines expire, exactly one direct fallback', async (t) => {
  const events = await scenario(t, ['timeout', 'timeout'], { fallback: true })
  assert.deepEqual(
    events.slice(0, 2).map((e) => [e.code, e.budgetMs, e.retry]),
    [
      ['TIMEOUT', 4500, true],
      ['TIMEOUT', 1800, false],
    ],
  )
  assert.equal(events.at(-1).fault, 'relay_probe')
})
