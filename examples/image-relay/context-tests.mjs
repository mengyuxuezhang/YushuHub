import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hash, split, restore, ImageStore, WIRE, textPlan, probeText, deltaFor } from './codec.mjs'
import { encodeContent, decodeContent } from './transport.mjs'
import { gunzipSync } from 'node:zlib'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mac, nonce } from './codec.mjs'
import { unpack } from './transport.mjs'
import { relayClient } from './cloud.mjs'
import { json } from './http.mjs'
test('gzip roundtrip for noncanonical UTF8, mixed data and old JSON peers', async () => {
  for (const pics of [false, true]) {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'a1b2'.repeat(4096) } }
    const raw = Buffer.from(
      '  ' +
        JSON.stringify(
          {
            model: 'test',
            stream: true,
            messages: [
              {
                role: 'user',
                content: [{ text: '工具调用\t日志🔍\n\\\\"'.repeat(4096) }, ...(pics ? [image, image] : [])],
              },
            ],
          },
          null,
          1,
        ) +
        '\r\n',
    )
    const { ids, parts, imgs, sha } = split(raw, 'test')
    const pack = {
      op: 'call',
      ids,
      parts,
      sha,
      images: Object.fromEntries(imgs),
      authorization: 'Bearer only-in-metadata',
    }
    assert.equal(await encodeContent(pack, false), undefined)
    assert.deepEqual(await decodeContent(Buffer.from(JSON.stringify(pack))), pack)
    const encoded = await encodeContent(pack, true)
    assert(encoded.length < raw.length / 4)
    assert(!gunzipSync(encoded.subarray(12 + encoded.readUInt32BE(4))).includes('only-in-metadata'))
    const back = await decodeContent(encoded)
    assert.deepEqual(back, pack)
    assert(restore(back, new ImageStore(), 'test', 'test').buf.equals(raw))
    assert.throws(() => restore({ ...back, sha: hash('other') }, new ImageStore(), 'test', 'test'))
    for (const size of [2048, WIRE + 1]) {
      const wrong = Buffer.from(encoded)
      wrong.writeUInt32BE(size, 8)
      await assert.rejects(decodeContent(wrong))
    }
    await assert.rejects(decodeContent(encoded.subarray(0, -4)))
  }
})
test('skip tiny messages, probes and unknown operations', async () => {
  assert.equal(await encodeContent({ op: 'call', parts: ['hi'], images: {} }, true), undefined)
  assert.equal(await encodeContent({ op: 'probe', parts: ['x'.repeat(4096)] }, true), undefined)
})
const data = Array.from({ length: 10500 }, (_, i) => '第' + i + '段 \n🔍 ' + hash(String(i))).join(' ')
function planRequest(s, cache, scope = 'a') {
  const raw = Buffer.from(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: s }] }))
  const { ids, parts, imgs, sha } = split(raw, 'm')
  const plan = textPlan(parts),
    keys = [...plan.blocks.keys()]
  const missing = probeText(cache, scope, keys)
  const pack = { op: 'call', ids, sha, images: Object.fromEntries(imgs), ...deltaFor(plan, missing) }
  return { pack, raw, plan, keys, hits: keys.length - missing.length }
}
test('byte-identical mixed UTF-8, edits, boundaries, user isolation and expired cache', async () => {
  const storage = new ImageStore(),
    images = new ImageStore()
  const cold = planRequest(data, storage)
  assert(cold.keys.length > 10)
  assert.equal(cold.hits, 0)
  const buf = await encodeContent(cold.pack, true)
  assert(restore(await decodeContent(buf), images, 'a', 'm', storage).buf.equals(cold.raw))
  const hot = planRequest(data, storage)
  assert.equal(hot.hits, cold.keys.length)
  assert.equal(Object.keys(hot.pack.blocks).length, 0)
  assert.equal(planRequest(data, storage, 'b').hits, 0)
  assert(restore(hot.pack, images, 'a', 'm', new ImageStore()).textMiss)
  for (const edited of [data + ' 结束', '开始 ' + data, data.slice(0, 17223) + '中间' + data.slice(17223)]) {
    const req = planRequest(edited, storage)
    assert(req.hits >= cold.keys.length - 3)
    assert(restore(req.pack, images, 'a', 'm', storage).buf.equals(req.raw))
  }
  const mixed = planRequest(
    [
      { type: 'text', text: data },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'ab12'.repeat(3000) } },
      { type: 'text', text: data },
    ],
    storage,
  )
  assert(restore(mixed.pack, images, 'a', 'm', storage).buf.equals(mixed.raw))
  const ttlStore = new ImageStore(2 ** 24, 15)
  restore(cold.pack, images, 'a', 'm', ttlStore)
  await new Promise((resolve) => setTimeout(resolve, 35))
  assert.equal(planRequest(data, ttlStore).hits, 0)
})
test('rejected data cannot populate cache, bounded manifest, compatible downgrade', () => {
  const a = new ImageStore(),
    b = new ImageStore(),
    c = planRequest(data, a)
  assert.throws(() => restore({ ...c.pack, sha: hash('bad') }, a, 'a', 'm', b))
  assert.equal(b.bytes, 0)
  assert.throws(() => restore({ ...c.pack, parts: [Array(1025).fill(c.keys[0])] }, a, 'a', 'm', b))
  assert.throws(() =>
    restore({ ...c.pack, blocks: { ...c.pack.blocks, [c.keys[0]]: 'changed' } }, a, 'a', 'm', b),
  )
  assert.throws(() => deltaFor(c.plan, [1, 1]))
  assert.equal(b.bytes, 0)
  assert.equal(deltaFor(c.plan, undefined), undefined)
  assert.equal(probeText(undefined, 'a', c.keys), undefined)
  assert.equal(textPlan(['short']), undefined)
})

test('signed eviction between probe and dispatch refills once; old peer still accepts gzip only', async (t) => {
  const cfg = {
    localTest: true,
    mode: 'per-request',
    path: '/call',
    secret: nonce() + nonce(),
    payloadKey: nonce() + nonce(),
    routeId: hash('test'),
    maxWorkingBytes: 40000000,
  }
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: data.slice(0, 100000) }] })
  let attempts = 0,
    providers = 0,
    legacy = false
  const seen = new Map(),
    reports = []
  const server = createServer(async (req, res) => {
    const { scope, nonce: n, pack } = await unpack(cfg, req, seen)
    if (pack.op === 'probe') {
      assert(pack.textIds.length)
      return json(res, {
        proof: mac(cfg.secret, 'probe:' + n),
        encoding: 'gzip1',
        missing: [],
        textMissing: legacy ? undefined : [],
      })
    }
    attempts++
    if (legacy) assert.equal(pack.blocks, undefined)
    const result = restore(pack, new ImageStore(), scope, 'm', new ImageStore())
    if (result.textMiss) {
      res.setHeader('x-relay-unsent', mac(cfg.secret, 'miss:' + n))
      return json(res, { missing: [] }, 409)
    }
    assert.equal(result.buf.toString(), body)
    providers++
    res.setHeader('x-relay-proof', mac(cfg.secret, ['sent', n, pack.sha, 200].join(':')))
    json(res, { ok: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  cfg.edge = 'http://127.0.0.1:' + server.address().port + '/call'
  const client = relayClient(cfg, (e) => reports.push(e))
  for (legacy of [false, true]) {
    const response = await client.request(
      {
        headers: { 'x-agent-client-platform': 'desktop', 'x-agent-session-id': 'example' },
        clientUser: { id: 'u' },
      },
      { model: { modelId: 'm', modelType: 'text' }, provider: { id: 'p' } },
      'http://127.0.0.1:1/v1/chat/completions',
      {
        body,
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer synthetic' },
      },
    )
    assert((await response.json()).ok)
  }
  assert.equal(attempts, 3)
  assert.equal(providers, 2)
  assert.deepEqual(
    reports.map((r) => [r.recoveries, r.encoding]),
    [
      [1, 'gzip1'],
      [0, 'gzip1'],
    ],
  )
})
