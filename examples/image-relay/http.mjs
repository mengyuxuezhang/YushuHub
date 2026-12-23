import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { WIRE, check } from './codec.mjs'
export const now = () => performance.now()
export const elapsed = (t) => Math.round(now() - t)
// No raw exception messages, endpoints, auth headers, image hashes or user data.
export function errorCode(e) {
  const code = e?.code
  if (
    typeof code === 'string' &&
    /^(EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ABORT_ERR)$/.test(
      code,
    )
  )
    return code
  if (e?.name === 'TimeoutError') return 'TIMEOUT'
  if (e?.name === 'SyntaxError') return 'INVALID_JSON'
  return e?.status ? 'REJECTED' : 'OTHER'
}
export function json(res, obj, status = 200) {
  const data = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  })
  res.end(data)
}
export async function read(req, limit = WIRE) {
  check(Number(req.headers['content-length'] || 0) <= limit, 413)
  let n = 0
  const chunks = []
  for await (const c of req) {
    n += c.length
    check(n <= limit, 413)
    chunks.push(c)
  }
  return Buffer.concat(chunks, n)
}
export async function config(path) {
  for (let i = 0; i < 200; i++) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      await delay(150)
    }
  }
  throw Error('Configuration unavailable')
}
export function target(raw, allowLoopback = false) {
  const u = new URL(raw)
  check(
    (u.protocol === 'https:' || (allowLoopback && u.protocol === 'http:' && u.hostname === '127.0.0.1')) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash,
  )
  return u
}
export function serve(host, port, path, handle, concurrency = 2, idleMs = 300000) {
  let active = 0
  const server = http.createServer({ requestTimeout: 180000, headersTimeout: 15000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== path) {
      res.writeHead(404)
      res.end()
      return
    }
    if (active >= concurrency) {
      res.writeHead(429, { connection: 'close' })
      res.end()
      return
    }
    active++
    const abort = new AbortController()
    // Keep active streams alive without relaxing request upload or upstream socket timeouts.
    const timeout = setTimeout(() => {
      console.warn('EDGE ' + JSON.stringify({ event: 'idle_timeout', at: Date.now(), idleMs, headersSent: res.headersSent }))
      abort.abort()
    }, idleMs)
    res.once('close', () => {
      if (!res.writableFinished) abort.abort()
    })
    try {
      await handle(req, res, abort.signal, () => {
        if (!abort.signal.aborted) timeout.refresh()
      })
    } catch (e) {
      if (res.headersSent) res.destroy()
      else {
        const status = e.status || (e instanceof SyntaxError ? 400 : 502)
        res.setHeader('connection', 'close')
        json(res, { error: 'relay_error', code: status }, status)
      }
    } finally {
      active--
      clearTimeout(timeout)
    }
  })
  server.maxConnections = 80
  server.keepAliveTimeout = 10000
  server.listen(port, host, () => console.log('ready', server.address().port))
  return server
}
export function post(url, body, headers, signal, cfg = {}) {
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const trace = cfg.trace,
      started = now()
    if (trace) trace.stage = 'socket'
    const req = client.request(
      url,
      {
        method: 'POST',
        signal,
        lookup: cfg.lookup,
        ...(cfg.fresh ? { agent: false } : {}),
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          'accept-encoding': 'identity',
          ...headers,
        },
      },
      (res) => {
        if (trace) {
          trace.stage = 'read'
          trace.firstByteMs = elapsed(started)
          trace.http = res.statusCode
        }
        resolve(res)
      },
    )
    if (trace)
      req.once('socket', (s) => {
        trace.reused = !!req.reusedSocket
        if (!s.connecting) {
          trace.stage = 'response'
          return
        }
        trace.stage = 'dns'
        let step = started
        s.once('lookup', (err) => {
          trace.dnsMs = elapsed(step)
          step = now()
          if (!err) trace.stage = 'connect'
        })
        s.once('connect', () => {
          trace.connectMs = elapsed(step)
          step = now()
          trace.stage = s.encrypted ? 'tls' : 'response'
        })
        if (s.encrypted)
          s.once('secureConnect', () => {
            trace.tlsMs = elapsed(step)
            trace.stage = 'response'
          })
      })
    req.on('error', reject)
    req.setTimeout(cfg.timeout || 150000, () => req.destroy(Error('timeout')))
    req.end(body)
  })
}
export async function forward(src, res, signal, headers = {}, touch = () => {}) {
  for (const k of ['content-type', 'content-encoding', 'retry-after', 'content-length', 'x-request-id']) {
    if (src.headers[k] !== undefined) headers[k] = src.headers[k]
  }
  res.writeHead(src.statusCode, { 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...headers })
  res.flushHeaders()
  touch()
  const activity = new Transform({
    transform(chunk, _encoding, next) {
      if (chunk.length) touch()
      next(null, chunk)
    },
  })
  await pipeline(src, activity, res, { signal })
}
