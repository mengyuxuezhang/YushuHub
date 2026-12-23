import { destination, eligible } from './destination.mjs'
import { ImageStore, restore, validId, check, mac, hash, probeText } from './codec.mjs'
import { config, serve, post, forward, json, now, elapsed, errorCode } from './http.mjs'
import { unpack } from './transport.mjs'
const cfg = await config(process.argv[2])

check(
  cfg.secret?.length === 64 &&
    validId(cfg.payloadKey) &&
    cfg.mode === 'per-request' &&
    /^\/[-a-z0-9/]+$/.test(cfg.path),
)
check(validId(cfg.routeId))
check(cfg.host === '127.0.0.1')
if (!cfg.localTest) {
  check(validId(cfg.secret) && cfg.secret !== cfg.payloadKey)
  check(
    Array.isArray(cfg.allowedEndpoints) &&
      cfg.allowedEndpoints.length > 0 &&
      cfg.allowedEndpoints.every((u) => eligible(u)),
  )
  check(Number.isSafeInteger(cfg.cacheBytes) && cfg.cacheBytes > 0)
}
const cache = new ImageStore(cfg.cacheBytes, cfg.ttl)
const textCache =
  cfg.textCache === false
    ? null
    : new ImageStore(cfg.textCacheBytes ?? 128 * 1024 * 1024, cfg.textTtl ?? cfg.ttl, 8192)
const seen = new Map()
setInterval(() => {
  cache.expire()
  textCache?.expire()
}, 15000).unref()
const server = serve(
  cfg.host,
  cfg.port,
  cfg.path,
  async (req, res, signal, touch) => {
    const t = now(),
      { scope, nonce, pack } = await unpack(cfg, req, seen)
    if (pack.op === 'health') {
      return json(res, { ready: true, proof: mac(cfg.secret, 'ready:' + nonce + ':' + cfg.routeId) })
    }
    check(typeof pack.model === 'string' && pack.model.length <= 256 && pack.routeId === cfg.routeId, 403)
    check(cfg.localTest || cfg.allowedEndpoints.includes(pack.endpoint), 403)
    let dest
    const trace = { stage: 'route' },
      id = /^[a-f0-9]{16}$/.test(pack.trace) ? pack.trace : 'none'
    const report = (event, details = {}) =>
      console.log(
        'EDGE ' + JSON.stringify({ event, id, at: Date.now(), elapsedMs: elapsed(t), ...trace, ...details }),
      )
    const slow = setTimeout(() => report('slow_route'), 1500)
    try {
      dest = await destination(pack.endpoint, cfg, true, trace)
    } catch (err) {
      const code = errorCode(err)
      report('route_failed', { code })
      res.setHeader('x-relay-unsent', mac(cfg.secret, 'route:' + nonce))
      return json(res, { error: 'upstream_unavailable', code, stage: trace.stage }, 503)
    } finally {
      clearTimeout(slow)
    }
    if (pack.op === 'probe') {
      check(Array.isArray(pack.ids) && pack.ids.length <= 128 && pack.ids.every(validId))
      const missing = pack.ids.filter((id) => !cache.get(scope, id))
      const renewed = pack.ids.length - missing.length
      const textMissing = probeText(textCache, scope, pack.textIds)
      report('probe', {
        images: pack.ids.length,
        renewed,
        ttlMs: cache.ttl,
        blocks: pack.textIds?.length || 0,
        blockHits: textMissing ? pack.textIds.length - textMissing.length : 0,
      })
      return json(res, {
        missing,
        renewed,
        ttlMs: cache.ttl,
        textMissing,
        encoding: 'gzip1',
        proof: mac(cfg.secret, 'probe:' + nonce),
      })
    }
    check(pack.op === 'call')
    const receive = elapsed(t),
      r = now(),
      { buf, missing } = restore(pack, cache, scope, pack.model, textCache)
    if (missing) {
      res.setHeader('x-relay-unsent', mac(cfg.secret, 'miss:' + nonce))
      return json(res, { missing }, 409)
    }
    const restored = elapsed(r)
    const authorization = pack.authorization
    check(typeof authorization === 'string' && /^Bearer [\x21-\x7e]{4,4096}$/.test(authorization), 403)
    const headers = { authorization, accept: pack.accept || 'text/event-stream, application/json' }
    if (pack.challenge) {
      const { n, digest } = pack.challenge
      check(/^[A-Za-z0-9_-]{43}$/.test(n) && /^[0-9a-f]{64}$/.test(digest))
      headers['x-okpa-proof-nonce'] = n
      headers['x-okpa-request-hash'] = digest
    }
    const start = now()
    let result
    try {
      result = await post(dest.u, buf, headers, signal, { ...dest.options, trace })
    } catch (e) {
      report('upstream_error', { code: errorCode(e), cancelled: signal.aborted })
      throw e
    }

    await forward(result, res, signal, {
      'x-relay-proof': mac(cfg.secret, ['sent', nonce, pack.sha, result.statusCode].join(':')),
      'x-relay-restore': restored,
      'x-relay-receive': receive,
      'x-relay-upstream': elapsed(start),
    }, touch)
  },
  cfg.concurrency,
)
function quit() {
  server.close(() => process.exit(0))
}
process.once('SIGTERM', quit)
process.once('SIGINT', quit)
