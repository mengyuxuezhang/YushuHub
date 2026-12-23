import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { check, signHeaders, verifyHeaders, hash, mac, WIRE } from './codec.mjs'
import { post, read, target } from './http.mjs'
import { gzip, gunzip } from 'node:zlib'
import { promisify } from 'node:util'
const zip = promisify(gzip),
  unzip = promisify(gunzip)
const MAGIC = Buffer.from('RZ01')
// Compress only request data. Authorization, proof headers and other fields stay outside the dictionary.
export async function encodeContent(packet, enabled) {
  if (!enabled || packet.op !== 'call') return
  const { parts, images, blocks, ...meta } = packet
  const plain = Buffer.from(JSON.stringify({ parts, images, blocks }))
  if (plain.length < 2048 || plain.length > WIRE) return
  const compressed = await zip(plain, { level: 4 })
  if (compressed.length + 64 >= plain.length) return
  const head = Buffer.from(JSON.stringify(meta)),
    prefix = Buffer.alloc(12)
  if (head.length > 262144 || 12 + head.length + compressed.length + 28 > WIRE) return
  MAGIC.copy(prefix)
  prefix.writeUInt32BE(head.length, 4)
  prefix.writeUInt32BE(plain.length, 8)
  return Buffer.concat([prefix, head, compressed])
}
export async function decodeContent(clear) {
  if (!clear.subarray(0, 4).equals(MAGIC)) return JSON.parse(clear.toString())
  check(clear.length > 12)
  const end = 12 + clear.readUInt32BE(4),
    size = clear.readUInt32BE(8)
  check(end <= 262156 && end < clear.length && size >= 2048 && size <= WIRE, 413)
  const meta = JSON.parse(clear.toString('utf8', 12, end))
  check(
    meta.op === 'call' && meta.parts === undefined && meta.images === undefined && meta.blocks === undefined,
  )
  const bytes = await unzip(clear.subarray(end), { maxOutputLength: size })
  check(bytes.length === size)
  const { parts, images, blocks } = JSON.parse(bytes.toString())
  return blocks === undefined ? { ...meta, parts, images } : { ...meta, parts, images, blocks }
}

// TLS protects the transport. Also seal request bodies before the shared TLS frontend.
export function frame(cfg, path, scope, packet, encoded) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(cfg.payloadKey, 'hex'), iv)
  cipher.setAAD(Buffer.from(path + ' ' + scope))
  const data = encoded ? cipher.update(encoded) : cipher.update(JSON.stringify(packet), 'utf8')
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
  return { scope, nonce: h['x-relay-nonce'], pack: await decodeContent(clear) }
}
export function channel(cfg) {
  const endpoint = target(cfg.edge, cfg.localTest)
  return async (scope, pack, signal, options = {}) => {
    const { body, headers } = frame(cfg, endpoint.pathname, scope, pack, options.encoded)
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
