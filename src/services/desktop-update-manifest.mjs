import { lookup } from 'node:dns'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BlockList, isIP } from 'node:net'

const maxManifestBytes = 512 * 1024
const nonPublicIpv4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublicIpv4.addSubnet(address, prefix)

const globalIpv6 = new BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')
const nonPublicIpv6 = new BlockList()
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  nonPublicIpv6.addSubnet(address, prefix, 'ipv6')
}

function isPublicAddress(address) {
  const family = isIP(address)
  if (family === 4) return !nonPublicIpv4.check(address, 'ipv4')
  return family === 6 && globalIpv6.check(address, 'ipv6') && !nonPublicIpv6.check(address, 'ipv6')
}

// Use only checked addresses for the actual connection, without a second DNS lookup.
function lookupPublicAddress(hostname, options, callback) {
  lookup(hostname, { family: options.family, all: true }, (error, addresses) => {
    if (error) return callback(error)
    const eligible = addresses.filter(({ address }) => isPublicAddress(address))
    if (!eligible.length) return callback(new Error('Update manifest host has no public address'))
    if (options.all) return callback(null, eligible)
    callback(null, eligible[0].address, eligible[0].family)
  })
}

function openManifestResponse(url) {
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise((resolve, reject) => {
    get(url, {
      agent: false,
      lookup: lookupPublicAddress,
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
    }, resolve).once('error', reject)
  })
}

export async function readDesktopUpdateManifest(url, openResponse = openManifestResponse) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password || url.search || url.hash
    || (isIP(hostname) && !isPublicAddress(hostname))) throw new Error('Invalid update manifest URL')

  const response = await openResponse(url)
  try {
    const encoding = response.headers['content-encoding']
    if (response.statusCode !== 200 || (encoding && encoding !== 'identity')
      || Number(response.headers['content-length']) > maxManifestBytes) throw new Error('Invalid update manifest response')

    const chunks = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > maxManifestBytes) throw new Error('Update manifest exceeds size limit')
      chunks.push(chunk)
    }
    const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof manifest?.version !== 'string' || !manifest.version.trim()) throw new Error('Invalid update manifest version')
    return manifest
  } catch (error) {
    response.destroy()
    throw error
  }
}
