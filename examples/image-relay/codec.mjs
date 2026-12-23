import { createHash, createHmac, timingSafeEqual, randomBytes } from 'node:crypto'
export const hash = (data) => createHash('sha256').update(data).digest('hex')
export const mac = (key, s) => createHmac('sha256', key).update(s).digest('hex')
export const equal = (a, b) =>
  typeof a === 'string' &&
  a.length === b.length &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b))
export const nonce = () => randomBytes(16).toString('hex')
export const MAX = 20 * 1024 * 1024,
  WIRE = 24 * 1024 * 1024
export const check = (ok, status = 400) => {
  if (!ok) throw Object.assign(new Error('Rejected'), { status })
}
export const validId = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
export function split(buf, model) {
  check(buf.length <= MAX, 413)
  const raw = buf.toString('utf8')
  check(Buffer.from(raw).equals(buf))
  const body = JSON.parse(raw)
  check(body?.model === model && Array.isArray(body.messages))
  const eligible = new Set()
  for (const msg of body.messages) {
    if (!Array.isArray(msg?.content)) continue
    for (const part of msg.content) {
      if (part?.type !== 'image_url') continue
      const val = part.image_url?.url ?? part.image_url
      if (
        typeof val === 'string' &&
        val.length > 512 &&
        /^data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}$/.test(val)
      )
        eligible.add(val)
    }
  }
  const imgs = new Map(),
    ids = [],
    parts = []
  let start = 0
  // Slice the original UTF-8 JSON. Unrecognized or escaped URLs pass through unchanged.
  for (const m of raw.matchAll(/"data:image\/(?:png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+={0,2}"/g)) {
    const value = m[0].slice(1, -1)
    if (!eligible.has(value) || ids.length >= 128) continue
    parts.push(raw.slice(start, m.index + 1))
    start = m.index + m[0].length - 1
    const id = hash(value)
    imgs.set(id, value)
    ids.push(id)
  }
  parts.push(raw.slice(start))
  return { parts, ids, imgs, sha: hash(buf) }
}
export const IMAGE_TTL_MS = 6 * 60 * 60 * 1000
export class ImageStore {
  constructor(limit = 64 * 1024 * 1024, ttl = IMAGE_TTL_MS, entries = 2048) {
    check(Number.isSafeInteger(ttl) && ttl > 0)
    check(Number.isSafeInteger(entries) && entries > 0)
    this.entries = entries
    this.limit = limit
    this.ttl = ttl
    this.map = new Map()
    this.bytes = 0
  }
  remove(k) {
    const it = this.map.get(k)
    if (it) {
      this.bytes -= it.size
      this.map.delete(k)
    }
  }
  expire() {
    const now = Date.now()
    for (const [k, v] of this.map) if (v.until <= now) this.remove(k)
  }
  get(scope, id) {
    const k = scope + ':' + id,
      v = this.map.get(k)
    if (!v) return
    const now = Date.now()
    if (v.until <= now) {
      this.remove(k)
      return
    }
    v.until = now + this.ttl
    this.map.delete(k)
    this.map.set(k, v)
    return v.data
  }
  put(scope, id, data) {
    const size = Buffer.byteLength(data)
    if (size > this.limit) return
    const k = scope + ':' + id
    this.remove(k)
    while (this.map.size >= this.entries || this.bytes + size > this.limit)
      this.remove(this.map.keys().next().value)
    this.map.set(k, { size, data, until: Date.now() + this.ttl })
    this.bytes += size
  }
}
// Boundaries follow the content, so an edit near the beginning does not invalidate every later block.
// The rolling value chooses offsets only. SHA-256 identifies payloads and checks the final byte sequence.
const gear = Uint32Array.from({ length: 256 }, (_, i) => parseInt(hash('boundary:' + i).slice(0, 8), 16))
const MIN_BLOCK = 8192,
  MAX_BLOCK = 65536,
  MAX_REFS = 1024
export function textPlan(parts, threshold = 32768) {
  if (parts.reduce((n, s) => n + Buffer.byteLength(s), 0) < threshold) return
  const blocks = new Map()
  let count = 0
  const layout = parts.map((str) => {
    if (Buffer.byteLength(str) < MIN_BLOCK) return str
    const bytes = Buffer.from(str),
      refs = []
    let start = 0,
      rolling = 0
    for (let i = 0; i < bytes.length; i++) {
      rolling = ((rolling << 1) + gear[bytes[i]]) >>> 0
      const width = i + 1 - start
      if (width < MIN_BLOCK || ((rolling & 16383) !== 0 && width < MAX_BLOCK - 3)) continue
      if ((bytes[i + 1] & 192) === 128) continue
      const chunk = bytes.subarray(start, i + 1),
        id = hash(chunk)
      blocks.set(id, chunk.toString())
      refs.push(id)
      count++
      start = i + 1
      rolling = 0
    }
    if (start < bytes.length) {
      const chunk = bytes.subarray(start),
        id = hash(chunk)
      blocks.set(id, chunk.toString())
      refs.push(id)
      count++
    }
    return refs
  })
  return blocks.size && count <= MAX_REFS ? { layout, blocks } : undefined
}
export function probeText(store, scope, ids) {
  if (!ids || !store) return
  check(Array.isArray(ids) && ids.length <= MAX_REFS && ids.every(validId))
  const missing = []
  for (let i = 0; i < ids.length; i++) if (store.get(scope, ids[i]) === undefined) missing.push(i)
  return missing
}
export function deltaFor(plan, missing) {
  if (!plan || !missing) return
  const ids = [...plan.blocks.keys()]
  check(Array.isArray(missing) && missing.length <= ids.length && new Set(missing).size === missing.length)
  check(missing.every((i) => Number.isInteger(i) && i >= 0 && i < ids.length))
  const blocks = Object.fromEntries(missing.map((i) => [ids[i], plan.blocks.get(ids[i])]))
  return { parts: plan.layout, blocks }
}
export function restore(pack, cache, scope, model, textCache) {
  if (pack.blocks === undefined) return restoreImages(pack, cache, scope, model)
  check(textCache && pack.blocks && typeof pack.blocks === 'object' && !Array.isArray(pack.blocks))
  check(Array.isArray(pack.parts) && pack.parts.length <= 129)
  const offered = Object.keys(pack.blocks)
  check(offered.length <= MAX_REFS && offered.every(validId))
  let total = 0,
    refs = 0
  const used = new Set(),
    parts = []
  for (const part of pack.parts) {
    if (typeof part === 'string') {
      total += Buffer.byteLength(part)
      check(total <= MAX, 413)
      parts.push(part)
      continue
    }
    check(Array.isArray(part) && part.length > 0 && (refs += part.length) <= MAX_REFS)
    const values = []
    for (const id of part) {
      check(validId(id))
      let value
      if (Object.hasOwn(pack.blocks, id)) {
        value = pack.blocks[id]
        check(
          typeof value === 'string' &&
            value.length > 0 &&
            Buffer.byteLength(value) <= MAX_BLOCK &&
            hash(value) === id,
          422,
        )
        used.add(id)
      } else value = textCache.get(scope, id)
      if (value === undefined) return { missing: [], textMiss: true }
      total += Buffer.byteLength(value)
      check(total <= MAX, 413)
      values.push(value)
    }
    parts.push(values.join(''))
  }
  check(used.size === offered.length)
  const result = restoreImages({ ...pack, parts }, cache, scope, model)
  if (result.buf) for (const id of used) textCache.put(scope, id, pack.blocks[id])
  return result
}
function restoreImages(pack, cache, scope, model) {
  const { ids, parts, images, sha } = pack
  check(Array.isArray(ids) && ids.length <= 128 && ids.every(validId) && validId(sha))
  check(Array.isArray(parts) && parts.length === ids.length + 1 && parts.every((p) => typeof p === 'string'))
  check(images && typeof images === 'object' && !Array.isArray(images))
  const values = new Map(),
    missing = []
  for (const [id, s] of Object.entries(images)) {
    check(ids.includes(id) && typeof s === 'string' && s.startsWith('data:image/') && hash(s) === id)
    values.set(id, s)
  }
  for (const id of new Set(ids)) {
    if (values.has(id)) continue
    const v = cache.get(scope, id)
    if (v === undefined) missing.push(id)
    else values.set(id, v)
  }
  if (missing.length) return { missing }
  const chunks = [parts[0]]
  let size = Buffer.byteLength(parts[0])
  for (let i = 0; i < ids.length; i++) {
    const s = values.get(ids[i])
    size += Buffer.byteLength(s) + Buffer.byteLength(parts[i + 1])
    check(size <= MAX, 413)
    chunks.push(s, parts[i + 1])
  }
  check(size <= MAX, 413)
  const buf = Buffer.from(chunks.join(''))
  check(hash(buf) === sha, 422)
  const body = JSON.parse(buf.toString())
  check(body?.model === model && Array.isArray(body.messages))
  for (const [id, data] of Object.entries(images)) cache.put(scope, id, data)
  return { buf }
}
export function signHeaders(secret, path, scope, buf, now = Date.now(), n = nonce()) {
  const d = hash(buf),
    sig = mac(secret, ['v1', path, scope, now, n, d].join('\n'))
  return {
    'x-relay-scope': scope,
    'x-relay-ts': String(now),
    'x-relay-nonce': n,
    'x-relay-digest': d,
    'x-relay-mac': sig,
  }
}
export function verifyHeaders(secret, path, h, seen) {
  const scope = h['x-relay-scope'],
    ts = h['x-relay-ts'],
    n = h['x-relay-nonce'],
    d = h['x-relay-digest']
  check(
    validId(scope) &&
      validId(d) &&
      /^\d{13}$/.test(ts) &&
      Math.abs(Date.now() - Number(ts)) < 60000 &&
      /^[0-9a-f]{32}$/.test(n),
    403,
  )
  const expected = mac(secret, ['v1', path, scope, ts, n, d].join('\n'))
  check(equal(h['x-relay-mac'], expected), 403)
  const now = Date.now()
  for (const [key, until] of seen) if (until < now) seen.delete(key)
  check(!seen.has(n) && seen.size < 10000, 403)
  seen.set(n, now + 125000)
  return scope
}
