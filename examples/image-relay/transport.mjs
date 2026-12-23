import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { check, signHeaders, verifyHeaders, hash, mac, WIRE } from './codec.mjs'
import { post, read, target } from './http.mjs'

// TLS protects the transport. Also seal request bodies before the shared TLS frontend.
export function frame(cfg, path, scope, packet) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(cfg.payloadKey, 'hex'), iv)
  cipher.setAAD(Buffer.from(path + ' ' + scope))
  const data = cipher.update(JSON.stringify(packet), 'utf8')
  const tail = cipher.final()
  const body = Buffer.concat([iv, cipher.getAuthTag(), data, tail])
  check(body.length <= WIRE, 413)
  return { body, headers: signHeaders(cfg.secret, path, scope, body) }
}
export async function unpack(cfg, req, seen) {
  const h = req.headers,
    scope = verifyHeaders(cfg.secret, cfg.path, h, seen)
  const bytes = await read(req)
  check(bytes.length >= 28 && hash(bytes) === h['x-relay-digest'], 403)
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(cfg.payloadKey, 'hex'), bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  decipher.setAAD(Buffer.from(cfg.path + ' ' + scope))
  const clear = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
  return { scope, nonce: h['x-relay-nonce'], pack: JSON.parse(clear.toString()) }
}
export function channel(cfg) {
  const endpoint = target(cfg.edge, cfg.localTest)
  return async (scope, pack, signal, options = {}) => {
    const { body, headers } = frame(cfg, endpoint.pathname, scope, pack)
    const res = await post(
      endpoint,
      body,
      { 'content-type': 'application/octet-stream', ...headers },
      signal,
      options,
    )
    return { res, nonce: headers['x-relay-nonce'], wire: body.length }
  }
}
export async function health(cfg, signal) {
  const { res, nonce } = await channel(cfg)(mac(cfg.secret, 'health'), { op: 'health' }, signal)
  const bytes = await read(res, 4096)
  check(res.statusCode === 200, 503)
  const data = JSON.parse(bytes.toString())
  check(data.ready === true && data.proof === mac(cfg.secret, 'ready:' + nonce + ':' + cfg.routeId), 503)
  return true
}
