import { BlockList, isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import tls from 'node:tls'
import { target, now, elapsed } from './http.mjs'
import { check } from './codec.mjs'
const deny = new BlockList()
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [base, bits] = cidr.split('/')
  deny.addSubnet(base, Number(bits))
}
const v6 = new BlockList(),
  deny6 = new BlockList()
v6.addSubnet('2000::', 3, 'ipv6')
for (const [addr, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
])
  deny6.addSubnet(addr, prefix, 'ipv6')
export function publicAddress(ip) {
  const f = isIP(ip)
  return f === 4 ? !deny.check(ip) : f === 6 && v6.check(ip, 'ipv6') && !deny6.check(ip, 'ipv6')
}
export function eligible(url, localTest = false) {
  try {
    const u = target(url, localTest)
    if (localTest) return u.hostname === '127.0.0.1'
    const host = u.hostname.replace(/^\[|\]$/g, '')
    return (
      u.protocol === 'https:' &&
      u.pathname.endsWith('/chat/completions') &&
      url.length <= 2048 &&
      (isIP(host)
        ? publicAddress(host)
        : host.includes('.') && !/(?:^|\.)(?:localhost|internal|local|lan|home|invalid)\.?$/i.test(host))
    )
  } catch {
    return false
  }
}
const validated = new Map()
async function verifyTls(u, addr) {
  const socket = tls.connect({
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: +u.port || 443,
    servername: isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname,
    lookup: pin(addr),
    rejectUnauthorized: true,
  })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => socket.destroy(Object.assign(new Error('link timeout'), { code: 'ETIMEDOUT' })),
      2700,
    )
    socket.once('secureConnect', () => {
      socket.destroy()
      resolve()
    })
    socket.once('error', reject)
    socket.once('close', () => clearTimeout(timer))
  })
}
function pin(addr) {
  return (name, options, done) => (options.all ? done(null, [addr]) : done(null, addr.address, addr.family))
}
export async function destination(url, cfg, probe, trace = {}) {
  check(eligible(url, cfg.localTest), 403)
  const u = target(url, cfg.localTest)
  if (cfg.localTest) return { u, options: {} }
  const old = validated.get(u.origin)
  if (old && old.expires > Date.now()) {
    trace.stage = 'cached_route'
    return { u, options: { lookup: pin(old.addr) } }
  }
  check(probe, 409)
  trace.stage = 'provider_dns'
  const start = now()
  const list = await lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true })
  trace.dnsMs = elapsed(start)
  trace.stage = 'provider_address'
  check(list.length && list.every((a) => publicAddress(a.address)), 403)
  const addr = list.find((a) => a.family === 4) || list[0]
  trace.stage = 'provider_tls'
  const tlsStart = now()
  await verifyTls(u, addr)
  trace.tlsMs = elapsed(tlsStart)
  trace.stage = 'route_ready'
  if (validated.size >= 128) validated.delete(validated.keys().next().value)
  validated.set(u.origin, { addr, expires: Date.now() + 90000 })
  return { u, options: { lookup: pin(addr) } }
}
