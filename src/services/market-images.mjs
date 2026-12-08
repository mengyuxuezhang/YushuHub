import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { canonicalizePublicUploadUrl, resolvePublicUrlsForRequest } from '../utils/public-url.mjs'
import { fetchLikeAdminHttps as fetchPublicHttps } from './likeadmin-https.mjs'

const uploadPrefix = '/uploads/market-assets/'
const filenamePattern = /^[a-f0-9]{64}\.(?:png|jpg|webp|gif|ico)$/
const uploadPattern = /^\/uploads\/([a-z0-9_-]+)\/([a-z0-9._-]+\.(?:png|jpe?g|webp|gif|ico))$/i
const maxBytes = 3 * 1024 * 1024
const imageHeaders = [
  ['png', '89504e470d0a1a0a'],
  ['jpg', 'ffd8ff'],
  ['gif', '474946383761'],
  ['gif', '474946383961'],
  ['ico', '00000100'],
].map(([ext, hex]) => [ext, Buffer.from(hex, 'hex')])

function imageFilename(bytes) {
  const ext = imageHeaders.find(([, signature]) => bytes.subarray(0, signature.length).equals(signature))?.[0]
    || (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : '')
  if (!ext) throw new Error('市场图标格式无效')
  return `${createHash('sha256').update(bytes).digest('hex')}.${ext}`
}

async function readImage(stream) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > maxBytes) throw new Error('市场图标不能超过 3MB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export async function readMarketImageResponse(response) {
  if (!response.ok || !response.body) {
    if (response.body?.cancel) await response.body.cancel()
    else response.body?.destroy()
    throw new Error('市场图标下载失败')
  }
  return readImage(response.body)
}

export function createMarketImageStorage({ uploadDir, publicBaseUrl, fetchCenterImage, fetchExternal = fetchPublicHttps }) {
  const directory = path.join(uploadDir, 'market-assets')
  const base = new URL(publicBaseUrl)
  const basePath = base.pathname.replace(/\/$/, '')
  const external = new Map()
  const externalQueue = []
  let activeExternal = 0

  async function hasFile(filename) {
    const entry = await stat(path.join(directory, filename)).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    return entry?.isFile() && entry.size > 0 && entry.size <= maxBytes
  }

  async function store(filename, bytes) {
    await mkdir(directory, { recursive: true })
    const temporary = path.join(directory, `.${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, bytes, { flag: 'wx' })
      await rename(temporary, path.join(directory, filename))
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function refreshRemote(url, entry) {
    if (activeExternal >= 8) await new Promise(resolve => externalQueue.push(resolve))
    else activeExternal += 1
    try {
      const bytes = await readMarketImageResponse(await fetchExternal(url, { signal: AbortSignal.timeout(4000) }))
      const filename = imageFilename(bytes)
      if (!await hasFile(filename)) await store(filename, bytes)
      entry.filename = filename
      return filename
    } catch {
      return entry.filename ?? null
    } finally {
      entry.pending = null
      entry.expiresAt = Date.now() + 60_000
      const next = externalQueue.shift()
      if (next) next()
      else activeExternal -= 1
    }
  }

  function describeRemote(url, deadline) {
    let entry = external.get(url.href)
    if (!entry) {
      if (externalQueue.length >= 256) return null
      if (external.size >= 1000) external.delete(external.keys().next().value)
      entry = { filename: null, pending: null, expiresAt: 0 }
      external.set(url.href, entry)
    }
    if (!entry.pending && entry.expiresAt <= Date.now() && externalQueue.length < 256) {
      entry.pending = refreshRemote(url, entry)
    }
    return entry.filename ?? (entry.pending ? Promise.race([entry.pending, deadline]) : null)
  }

  async function describe(source, deadline) {
    if (!source) return ''
    const url = new URL(source)
    if (url.hostname !== base.hostname) return describeRemote(url, deadline)
    const pathname = basePath && url.pathname.startsWith(`${basePath}/uploads/`) ? url.pathname.slice(basePath.length) : url.pathname
    const upload = uploadPattern.exec(pathname)
    if (!upload) throw new Error('市场图标上传路径无效')
    const bytes = await readImage(createReadStream(path.join(uploadDir, upload[1], upload[2])))
    const filename = imageFilename(bytes)
    if (!await hasFile(filename)) await store(filename, bytes)
    return filename
  }

  function target(item, field) {
    if (!Object.hasOwn(item, 'marketImage')) return String(item[field] || '')
    if (item.marketImage === '') return ''
    if (typeof item.marketImage !== 'string' || !filenamePattern.test(item.marketImage)) return null
    return canonicalizePublicUploadUrl(uploadPrefix + item.marketImage, publicBaseUrl)
  }

  return {
    async catalog(items, field, req) {
      if (req.body?.marketImages !== true) return items
      let timer
      const deadline = new Promise(resolve => { timer = setTimeout(resolve, 4500, null) })
      try {
        const catalog = []
        for (let offset = 0; offset < items.length; offset += 16) {
          const batch = await Promise.all(items.slice(offset, offset + 16).map(async item => ({
            ...item,
            marketImage: await describe(item[field], deadline).catch(() => null),
          })))
          catalog.push(...batch)
        }
        return catalog
      } finally {
        clearTimeout(timer)
      }
    },
    target,
    async sync(item, field) {
      const url = target(item, field)
      if (url === null) throw new Error('总后台图标暂不可用')
      const filename = item.marketImage
      if (filename && !await hasFile(filename)) {
        const bytes = await fetchCenterImage(uploadPrefix + filename)
        if (bytes.length > maxBytes || imageFilename(bytes) !== filename) throw new Error('总后台图标摘要不匹配')
        await store(filename, bytes)
      }
      return url
    },
  }
}
