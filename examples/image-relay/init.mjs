import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eligible } from './destination.mjs'
import { IMAGE_TTL_MS } from './codec.mjs'
import { target } from './http.mjs'

const [dir, relay, ...allowedEndpoints] = process.argv.slice(2)
if (!dir || !isAbsolute(dir) || !relay || !allowedEndpoints.length)
  throw Error('Usage: node init.mjs ABSOLUTE_NEW_DIR HTTPS_RELAY_URL APPROVED_CHAT_URL [...]')
const repo = fileURLToPath(new URL('../../', import.meta.url))
const rel = relative(repo, resolve(dir))
if (!rel || (!rel.startsWith('..') && !isAbsolute(rel)))
  throw Error('Use a new directory outside this checkout')
const edge = target(relay)
if (
  !/^\/[a-z0-9/-]+$/.test(edge.pathname) ||
  !allowedEndpoints.every((url) => eligible(url) && new URL(url).href === url)
)
  throw Error('Use a lowercase relay path and exact approved HTTPS chat endpoints')
const key = () => randomBytes(32).toString('hex')
const shared = { mode: 'per-request', routeId: key(), secret: key(), payloadKey: key(), allowedEndpoints }
mkdirSync(dir, { mode: 0o700 })
function save(name, cfg) {
  writeFileSync(join(dir, name), JSON.stringify({ ...shared, ...cfg }, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  })
}
save('edge.json', {
  host: '127.0.0.1',
  port: 8120,
  path: edge.pathname,
  cacheBytes: 128 * 1024 * 1024,
  textCacheBytes: 128 * 1024 * 1024,
  textCache: true,
  textTtl: IMAGE_TTL_MS,
  ttl: IMAGE_TTL_MS,
  concurrency: 10,
})
save('manager.json', {
  edge: edge.href,
  gate: join(dir, 'active'),
  pause: join(dir, 'pause'),
  maxWorkingBytes: 96 * 1024 * 1024,
  textEnabled: false,
  textCache: true,
  textMinBytes: 32768,
  compress: true,
})
console.log('Created edge.json and manager.json. Keep both private. Routing remains disabled.')
