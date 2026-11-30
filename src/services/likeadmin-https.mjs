import { lookup } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP } from 'node:net'

const unsafe = () => Object.assign(new Error('LikeAdmin requires a public HTTPS hostname'), { code: 'LIKEADMIN_URL_UNSAFE' })
const reserved = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(network, bits)
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(network, bits, 'ipv6')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

export function likeAdminHttpsUrl(input) {
  let url
  try { url = new URL(input) } catch { throw unsafe() }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname.includes('.') ||
      isIP(url.hostname) || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/i.test(url.hostname)) throw unsafe()
  return url
}

export function publicLikeAdminLookup(resolve = lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { family: options.family, all: true }, (error, records) => {
      if (error) return callback(error)
      const allowed = records.filter(({address, family}) => family === 4
        ? !reserved.check(address) : family === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6'))
      if (!allowed.length) return callback(unsafe())
      if (options.all) return callback(null, allowed)
      callback(null, allowed[0].address, allowed[0].family)
    })
  }
}

// Reuse Request's multipart serialization and let TLS validate the original
// hostname. The socket connects only to addresses approved by its own lookup.
export async function fetchLikeAdminHttps(input, init) {
  const request = new Request(likeAdminHttpsUrl(input), init)
  const headers = Object.fromEntries(request.headers)
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined
  if (body) headers['content-length'] = String(body.length)
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(request.url, {
      method: request.method, headers, signal: request.signal, lookup: publicLikeAdminLookup(), agent: false,
    }, incoming => {
      const status = incoming.statusCode
      if (status >= 300 && status < 400) {
        incoming.destroy()
        reject(new Error('LikeAdmin redirect refused'))
        return
      }
      resolve({ status, ok: status >= 200 && status < 300, body: incoming })
    })
    outgoing.once('error', reject)
    outgoing.end(body)
  })
}
