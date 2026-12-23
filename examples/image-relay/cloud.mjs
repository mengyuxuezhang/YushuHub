import { eligible } from './destination.mjs'
import { Readable } from 'node:stream'
import { existsSync } from 'node:fs'
import { channel, health, encodeContent } from './transport.mjs'
import { MAX, check, split, hash, mac, nonce, validId, textPlan, deltaFor } from './codec.mjs'
import { now, elapsed, read, errorCode } from './http.mjs'
import { setTimeout as delay } from 'node:timers/promises'

const transient = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'TIMEOUT',
])
// Each attempt signs a new, read-only inventory query. Never retry a model call.
async function probeCache({ send, scope, common, imgs, signal, log, secret, textIds }) {
  const start = now(),
    ids = [...imgs.keys()]
  let wire = 0
  for (let i = 0; i < 2; i++) {
    signal.throwIfAborted()
    const budget = i === 0 ? 4500 : 1800
    const timer = AbortSignal.timeout(budget)
    const trace = { stage: 'send' }
    const at = now()
    let reason = '',
      routeRejected = false
    try {
      const p = await send(
        scope,
        { op: 'probe', ids, textIds, ...common },
        AbortSignal.any([signal, timer]),
        { trace, fresh: i === 1 },
      )
      wire += p.wire
      const data = await read(p.res, 32768)
      trace.stage = 'validate'
      if (p.res.statusCode === 503 && p.res.headers['x-relay-unsent'] === mac(secret, 'route:' + p.nonce)) {
        routeRejected = true
        const info = JSON.parse(data.toString())
        if (['provider_dns', 'provider_tls', 'provider_address', 'route'].includes(info.stage))
          trace.stage = info.stage
        reason = errorCode({ code: info.code })
        throw Error('route')
      }
      if (p.res.statusCode !== 200) {
        reason = 'HTTP_' + p.res.statusCode
        throw Error('probe')
      }
      const ack = JSON.parse(data.toString())
      if (ack.proof !== mac(secret, 'probe:' + p.nonce)) {
        reason = 'PROOF'
        throw Error('proof')
      }
      check(
        Array.isArray(ack.missing) &&
          ack.missing.length <= ids.length &&
          ack.missing.every((k) => imgs.has(k)),
      )
      if (ack.renewed !== undefined) check(ack.renewed === ids.length - ack.missing.length)
      return {
        missing: ack.missing,
        wire,
        textMissing: ack.textMissing,
        gzip: ack.encoding === 'gzip1',
        stats: {
          probeAttempts: i + 1,
          probeMs: elapsed(start),
          renewed: ack.renewed,
          ttlMs: Number.isSafeInteger(ack.ttlMs) ? ack.ttlMs : undefined,
        },
      }
    } catch (e) {
      if (signal.aborted) throw e
      const code = timer.aborted ? 'TIMEOUT' : reason || errorCode(e)
      const retry =
        i === 0 && (transient.has(code) || ['HTTP_408', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(code))
      log({
        event: 'probe_failed',
        at: Date.now(),
        id: common.trace,
        attempt: i + 1,
        code,
        retry,
        budgetMs: budget,
        elapsedMs: elapsed(at),
        ...trace,
      })
      if (!retry) {
        if (routeRejected) return null
        throw e
      }
      await delay(100, undefined, { signal })
    }
  }
}

export function relayClient(cfg, log = (event) => console.log('RELAY ' + JSON.stringify(event))) {
  if (!cfg.localTest) {
    check(
      validId(cfg.secret) && validId(cfg.payloadKey) && validId(cfg.routeId) && cfg.secret !== cfg.payloadKey,
    )
    check(
      Array.isArray(cfg.allowedEndpoints) &&
        cfg.allowedEndpoints.length > 0 &&
        cfg.allowedEndpoints.every((u) => eligible(u)),
    )
    check(Number.isSafeInteger(cfg.maxWorkingBytes) && cfg.maxWorkingBytes > 0 && cfg.gate && cfg.pause)
  }
  const send = channel(cfg)
  let until = 0,
    reason = '',
    activeBytes = 0
  function fault(code) {
    if (Date.now() >= until || reason !== code) log({ fault: code, at: Date.now() })
    until = Date.now() + 30000
    reason = code
  }
  async function ready() {
    if (Date.now() < until) return reason
    try {
      await health(cfg, AbortSignal.timeout(6200))
      return 'ok'
    } catch {
      return 'edge_unavailable'
    }
  }
  async function request(req, ctx, url, init) {
    const session = req.headers['x-agent-session-id'],
      user = req.clientUser?.id,
      model = ctx.model?.modelId
    const direct = () => fetch(url, init)
    if (
      !cfg.localTest &&
      (!cfg.allowedEndpoints.includes(url) ||
        !ctx.provider?.id ||
        init.method !== 'POST' ||
        init.redirect !== 'error' ||
        typeof init.body !== 'string' ||
        !init.signal ||
        !init.headers ||
        Object.getPrototypeOf(init.headers) !== Object.prototype ||
        Object.keys(init.headers).some(
          (k) =>
            ![
              'authorization',
              'accept',
              'content-type',
              'x-okpa-proof-nonce',
              'x-okpa-request-hash',
            ].includes(k),
        ) ||
        init.headers['content-type'] !== 'application/json')
    )
      return direct()
    if (
      !user ||
      typeof session !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(session) ||
      req.headers['x-agent-client-platform'] !== 'desktop' ||
      typeof model !== 'string' ||
      model.length > 256 ||
      !eligible(url, cfg.localTest) ||
      ctx.model.modelType !== 'text' ||
      Date.now() < until ||
      typeof init.body !== 'string' ||
      (!cfg.localTest && (!existsSync(cfg.gate) || existsSync(cfg.pause)))
    )
      return direct()
    const userScope = mac(cfg.secret, 'account:' + user)
    if (cfg.account && cfg.account !== userScope) return direct()
    const size = Buffer.byteLength(init.body)
    const hasImages = init.body.includes('data:image/') && init.body.includes('image_url')
    const longText = size >= (cfg.textMinBytes ?? 32768) && (cfg.localTest || cfg.textEnabled === true)
    if (!hasImages && !longText) return direct()
    if (size > MAX || size + activeBytes > cfg.maxWorkingBytes) return direct()
    const scope = mac(
      cfg.secret,
      JSON.stringify([
        cfg.routeId,
        ctx.organizationId || '',
        ctx.provider.id,
        hash(url),
        userScope,
        session,
        model,
      ]),
    )
    const signal = init.signal
    let sent = false,
      phase = 'parse',
      wire = 0
    const id = nonce().slice(0, 16)
    const t = now()
    activeBytes += size
    try {
      const { parts, ids, imgs, sha } = split(Buffer.from(init.body), model)
      if (!imgs.size && !longText) return direct()
      const common = { model, endpoint: url, routeId: cfg.routeId, trace: id }
      phase = 'probe'
      const plan = longText && cfg.textCache !== false ? textPlan(parts, cfg.textMinBytes) : undefined
      const textIds = plan ? [...plan.blocks.keys()] : undefined
      const ack = await probeCache({ send, scope, common, imgs, signal, log, secret: cfg.secret, textIds })
      if (!ack) {
        log({ id, at: Date.now(), fallback: 'provider_route' })
        return direct()
      }
      wire += ack.wire
      if (!imgs.size && !ack.gzip) return direct()
      let missing = ack.missing
      const n = init.headers['x-okpa-proof-nonce'],
        digest = init.headers['x-okpa-request-hash']
      const challenge = n ? { n, digest } : undefined
      const authorization = init.headers.authorization
      if (typeof authorization !== 'string' || !/^Bearer [\x21-\x7e]{4,4096}$/.test(authorization))
        return direct()
      for (let k = 0; k < 2; k++) {
        signal.throwIfAborted()
        const images = Object.fromEntries(missing.map((id) => [id, imgs.get(id)]))
        const missingBlocks = k && ack.textMissing ? textIds?.map((_, i) => i) : ack.textMissing
        const delta = deltaFor(plan, missingBlocks)
        const blocks = delta ? textIds.length : 0,
          blockHits = delta ? blocks - missingBlocks.length : 0
        const pack = {
          op: 'call',
          accept: init.headers.accept,
          parts,
          ids,
          images,
          sha,
          challenge,
          authorization,
          ...common,
          ...delta,
        }
        phase = 'encode'
        const startEncode = now()
        const encoded = await encodeContent(pack, ack.gzip && cfg.compress !== false)
        const encodeMs = elapsed(startEncode)
        signal.throwIfAborted()
        if (!cfg.localTest && (!existsSync(cfg.gate) || existsSync(cfg.pause))) return direct()
        phase = 'dispatch'
        sent = true
        const { res, nonce, wire: count } = await send(scope, pack, signal, { encoded })
        wire += count
        if (res.statusCode === 503 && res.headers['x-relay-unsent'] === mac(cfg.secret, 'route:' + nonce)) {
          sent = false
          await read(res, 32768)
          fault('route_unavailable')
          return direct()
        }
        if (res.statusCode === 409 && res.headers['x-relay-unsent'] === mac(cfg.secret, 'miss:' + nonce)) {
          sent = false
          await read(res, 32768)
          missing = [...imgs.keys()]
          continue
        }
        const h = res.headers
        if (h['x-relay-proof'] !== mac(cfg.secret, ['sent', nonce, sha, res.statusCode].join(':'))) {
          res.destroy()
          throw Error('unconfirmed')
        }
        if ([401, 403, 502, 503, 504].includes(res.statusCode)) fault('provider_' + res.statusCode)
        const event = {
          at: Date.now(),
          id,
          ...ack.stats,
          bytes: size,
          encoding: encoded ? 'gzip1' : 'json',
          encodeMs,
          blocks,
          blockHits,
          images: imgs.size,
          hits: imgs.size - missing.length,
          wire,
          headersMs: elapsed(t),
          edgeReceiveMs: Number(h['x-relay-receive']),
          restoreMs: Number(h['x-relay-restore']),
          providerMs: Number(h['x-relay-upstream']),
          status: res.statusCode,
          verified: true,
          recoveries: k,
        }
        log(event)
        const headers = new Headers()
        for (const key of ['content-type', 'cache-control', 'x-request-id', 'retry-after']) {
          if (h[key]) headers.set(key, h[key])
        }

        if ([204, 205, 304].includes(res.statusCode)) {
          res.resume()
          return new Response(null, { status: res.statusCode, headers })
        }
        // The site deliberately cancels the read after a complete SSE end event.
        // Only a failed upstream read with a live downstream is a transport fault.
        const reader = Readable.toWeb(res).getReader()
        let cancelled = false
        const body = new ReadableStream(
          {
            async pull(controller) {
              try {
                const { done, value } = await reader.read()
                if (cancelled) return
                if (done) controller.close()
                else controller.enqueue(value)
              } catch (err) {
                if (cancelled) return
                if (!signal.aborted) fault('edge_stream')
                controller.error(err)
              }
            },
            cancel(reason) {
              cancelled = true
              return reader.cancel(reason)
            },
          },
          { highWaterMark: 0 },
        )
        return new Response(body, { status: res.statusCode, headers })
      }
      return direct()
    } catch (e) {
      if (signal.aborted) throw e
      log({
        event: 'request_failed',
        id,
        at: Date.now(),
        phase,
        elapsedMs: elapsed(t),
        code: errorCode(e),
        fallback: !sent,
      })
      fault('relay_' + phase)
      // Only a request that has not been dispatched may take the original route.
      if (!sent) return direct()
      throw Object.assign(new Error('Relay dispatch result unknown'), { code: 'RELAY_RESULT_UNKNOWN' })
    } finally {
      activeBytes -= size
    }
  }
  return { request, ready }
}
