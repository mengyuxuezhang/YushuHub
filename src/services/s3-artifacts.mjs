import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AwsClient } from 'aws4fetch'

const part = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,239}$/
const id = /^[A-Za-z0-9_-]{1,120}$/
const profilePattern = /^[a-f0-9]{32}$/
const randomId = () => randomBytes(16).toString('hex')
const hex = (value) => createHash('sha256').update(value).digest('hex')
const basePath = '/api/client/artifact-s3'
const grantPath = '/api/build-upload/s3'
const fail = (message) => {
  throw new Error(message)
}
const clean = (value) => (typeof value === 'string' ? value.trim() : '')

function origin(value) {
  try {
    const u = new URL(value)
    if (u.protocol === 'https:' && !u.username && !u.password && !u.hash && !u.search && u.pathname === '/') return u.origin
  } catch {}
  return ''
}

export async function allowedS3Origin(value, directory, kind) {
  const key = origin(value)
  if (!key) return false
  try {
    const allowed = JSON.parse(await readFile(path.join(directory, 'artifact-s3-origins.json'), 'utf8'))
    return Array.isArray(allowed[kind]) && allowed[kind].includes(key)
  } catch {
    return false
  }
}

export function normalizeS3(input) {
  const endpoint = origin(input?.endpoint)
  const bucket = clean(input?.bucket)
  const region = clean(input?.region) || 'us-east-1'
  const prefix = clean(input?.prefix).replace(/^\/+|\/+$/g, '')
  const accessKeyId = clean(input?.accessKeyId)
  if (
    !endpoint ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(region) ||
    !/^[a-zA-Z0-9_-]{1,160}$/.test(accessKeyId) ||
    prefix.length > 100 ||
    (prefix && !prefix.split('/').every((x) => part.test(x)))
  )
    fail('S3 地址、桶名、区域、访问 ID 或前缀无效')
  return { endpoint, bucket, region, prefix, accessKeyId, backupR2: input.backupR2 === true }
}

export function signS3(config, key, method, headers = {}, seconds = 900, range = '', params = {}) {
  if (!key.split('/').every((x) => part.test(x))) fail('S3 对象路径无效')
  const client = new AwsClient({
    service: 's3',
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  })
  const u = new URL('/' + config.bucket + '/' + key, config.endpoint)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  u.searchParams.set('X-Amz-Expires', String(seconds))
  // Some caching gateways suppress Range upstream. Bind the requested slice to this URL.
  if (config.provider === 's3' && method === 'GET' && /^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) {
    u.searchParams.set('byteslice', range.slice(6))
  }
  return client.sign(u.href, { method, headers, aws: { signQuery: true, allHeaders: true } }).then((req) => req.url)
}

const scope = (grant) =>
  JSON.stringify([grant.provider, grant.issuer, grant.profile, grant.project, grant.build, grant.prefix, grant.expires])
const proof = (cfg, grant) =>
  createHmac('sha256', cfg.secretAccessKey)
    .update('build-upload-v1:' + scope(grant))
    .digest('hex')
export function makeS3Grant(cfg, build) {
  if (!id.test(build.projectId) || !id.test(build.id)) fail('无效的构建标识')
  const prefix = [cfg.prefix, 'ai-staging', '_platform-builds', build.projectId, build.id, randomId()].filter(Boolean).join('/')
  const grant = {
    provider: 's3',
    issuer: new URL(cfg.publicBaseUrl).origin,
    profile: cfg.profile,
    project: build.projectId,
    build: build.id,
    prefix,
    expires: Date.now() + 12 * 3600000,
  }
  return { ...grant, proof: proof(cfg, grant) }
}

export function validateS3Grant(g, project, build) {
  if (
    !g ||
    g.provider !== 's3' ||
    !origin(g.issuer) ||
    origin(g.issuer) !== g.issuer ||
    !id.test(project) ||
    !id.test(build) ||
    g.project !== project ||
    g.build !== build ||
    !profilePattern.test(g.profile) ||
    typeof g.proof !== 'string' ||
    !/^[a-f0-9]{64}$/.test(g.proof) ||
    !Number.isSafeInteger(g.expires) ||
    g.expires > Date.now() + 13 * 3600000 ||
    typeof g.prefix !== 'string'
  )
    return null
  const p = g.prefix.split('/')
  if (
    !p.every((x) => part.test(x)) ||
    p.slice(-5, -1).join('/') !== ['ai-staging', '_platform-builds', project, build].join('/') ||
    !profilePattern.test(p.at(-1))
  )
    return null
  const { provider, issuer, profile, prefix, expires, proof } = g
  return { provider, issuer, profile, project, build, prefix, expires, proof }
}

// The center sees a short-lived job capability only. Never forward its own authorization headers.
export async function delegateS3(grant, op, target, files, directory, send = fetch) {
  if (
    !validateS3Grant(grant, grant.project, grant.build) ||
    grant.expires <= Date.now() ||
    !(await allowedS3Origin(grant.issuer, directory, 'issuers'))
  )
    fail('S3 签发站点未经构建中心授权或任务已过期')
  const r = await send(grant.issuer + grantPath, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant, op, target, files }),
  })
  if (!r.ok) fail('S3 签发或产物验收失败，请检查站点、授权和文件摘要')
  const payload = await r.json()
  if (op === 'accept')
    return { artifactDir: '', publicUrl: grant.issuer + basePath + '/' + grant.profile + '/' + grant.prefix + '/' }
  if (payload.provider !== 's3' || !Array.isArray(payload.uploads)) fail('S3 上传授权格式错误')
  return payload
}

export function s3Profiles({ directory, vault, adminBaseUrl }) {
  const root = path.join(directory, 'artifact-s3')
  const issuer = origin(adminBaseUrl)
  const profilePath = (profile) => path.join(root, profile + '.json')
  const storageKey = (cfg) => 's3:' + JSON.stringify([cfg.endpoint, cfg.bucket, cfg.accessKeyId])
  async function save(input, previous, r2) {
    const cfg = normalizeS3(input)
    if (!issuer || new URL(issuer).port) fail('管理端须配置标准 HTTPS 公开地址')
    if (!(await allowedS3Origin(cfg.endpoint, directory, 'storage'))) fail('请先在管理端受信列表登记 S3 服务地址')
    const secret = clean(input.secretAccessKey)
    const encryptedSecret =
      secret && secret.length <= 512
        ? await vault.seal(secret, storageKey(cfg))
        : !secret && previous && storageKey(previous) === storageKey(cfg)
          ? previous.encryptedSecret
          : null
    if (!encryptedSecret) fail('请提供有效的 S3 密钥，变更服务地址、桶名或身份后需要重新填写')
    if (cfg.backupR2 && !r2?.encryptedSecret) fail('请先配置 Cloudflare R2 备用存储')
    const record = { ...cfg, encryptedSecret, r2: cfg.backupR2 ? r2 : null }
    const bytes = JSON.stringify(record)
    const profile = hex(bytes).slice(0, 32)
    await mkdir(root, { recursive: true, mode: 0o700 })
    try {
      await writeFile(profilePath(profile), bytes, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error.code !== 'EEXIST' || (await readFile(profilePath(profile), 'utf8')) !== bytes) throw error
    }
    return { ...cfg, encryptedSecret, profile }
  }
  async function load(profile) {
    if (!issuer || !profilePattern.test(profile)) fail('S3 配置不存在')
    const bytes = await readFile(profilePath(profile), 'utf8')
    if (hex(bytes).slice(0, 32) !== profile) fail('S3 配置校验失败')
    const record = JSON.parse(bytes)
    const cfg = normalizeS3(record)
    if (!(await allowedS3Origin(cfg.endpoint, directory, 'storage'))) fail('S3 地址未授权')
    const secretAccessKey = await vault.unseal(record.encryptedSecret, storageKey(cfg))
    const r2 = record.r2
    const backup = r2
      ? { ...r2, provider: 'r2', region: 'auto', secretAccessKey: await vault.unseal(r2.encryptedSecret, 'r2:platform') }
      : null
    return {
      ...cfg,
      enabled: true,
      provider: 's3',
      profile,
      secretAccessKey,
      backup,
      publicBaseUrl: issuer + basePath + '/' + profile,
    }
  }
  return { load, save }
}

export const backupKey = (cfg, key) => [cfg.backup.prefix, 'artifact-mirror', cfg.profile, key].filter(Boolean).join('/')
export function destinations(cfg, key) {
  return [[cfg, key], ...(cfg.backup ? [[cfg.backup, backupKey(cfg, key)]] : [])]
}

export const partBytes = 8 * 1024 * 1024

export async function multipartPlan(store, key, size, headers, send = fetch) {
  const metadata = { 'content-type': headers['content-type'], 'x-amz-meta-sha256': headers['x-amz-meta-sha256'] }
  const init = await signS3(store, key, 'POST', metadata, 120, '', { uploads: '' })
  const response = await send(init, {
    method: 'POST',
    headers: metadata,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    await response.body?.cancel()
    fail('S3 分片初始化失败')
  }
  const uploadId = (await response.text()).match(/<UploadId>([^<]{1,1024})<\/UploadId>/)?.[1]
  if (!uploadId) fail('S3 未返回分片标识')
  const parts = await Promise.all(
    Array.from({ length: Math.ceil(size / partBytes) }, (_, i) => {
      const bytes = Math.min(partBytes, size - i * partBytes)
      return signS3(store, key, 'PUT', { 'content-length': String(bytes) }, 3600, '', { uploadId, partNumber: i + 1 })
    }),
  )
  const url = await signS3(store, key, 'POST', { 'content-type': 'application/xml' }, 3600, '', { uploadId })
  const abort = await signS3(store, key, 'DELETE', {}, 3600, '', { uploadId })
  return { url, abort, parts, partBytes }
}

export async function multipartUpload(store, key, body, headers, onBytes) {
  const plan = await multipartPlan(store, key, body.size, headers)
  const tags = []
  try {
    for (const [i, url] of plan.parts.entries()) {
      const slice = body.slice(i * partBytes, (i + 1) * partBytes)
      const result = await fetch(url, { method: 'PUT', body: slice, redirect: 'error', signal: AbortSignal.timeout(180000) })
      const tag = result.headers.get('etag')
      await result.body?.cancel()
      if (!result.ok || !/^"[a-f0-9]{32}"$/i.test(tag)) fail('S3 分片校验失败')
      onBytes?.(slice.size)
      tags.push('<Part><PartNumber>' + (i + 1) + '</PartNumber><ETag>' + tag + '</ETag></Part>')
    }
    const end = await fetch(plan.url, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      redirect: 'error',
      body: '<CompleteMultipartUpload>' + tags.join('') + '</CompleteMultipartUpload>',
      signal: AbortSignal.timeout(120000),
    })
    if (!end.ok || !(await end.text()).includes('CompleteMultipartUploadResult')) fail('S3 分片合并失败')
  } catch {
    await fetch(plan.abort, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(7000) }).catch(() => {})
    fail('S3 分片上传失败')
  }
}

export async function s3Task(
  { grant, op, files, target },
  profiles,
  { validUploadFiles, r2UploadHeaders, verifyDirectArtifact },
) {
  if (
    !grant ||
    !validateS3Grant(grant, grant.project, grant.build) ||
    grant.expires < Date.now() ||
    !['accept', 'plan'].includes(op) ||
    !validUploadFiles(files, target)
  )
    fail('无效的上传凭证或文件清单')
  const cfg = await profiles.load(grant.profile)
  if (
    !timingSafeEqual(Buffer.from(proof(cfg, grant)), Buffer.from(grant.proof)) ||
    grant.issuer !== new URL(cfg.publicBaseUrl).origin
  )
    fail('无效的任务授权')
  const uploads = []
  const checks = []
  for (const file of files) {
    for (const [store, key] of destinations(cfg, grant.prefix + '/' + file.name)) {
      if (op === 'plan') {
        const headers = r2UploadHeaders(file)
        const plan =
          store.provider === 's3' && file.size > partBytes
            ? await multipartPlan(store, key, file.size, headers)
            : {
                url: await signS3(
                  store,
                  key,
                  'PUT',
                  headers,
                  Math.min(3600, Math.max(1, Math.floor((grant.expires - Date.now()) / 1000))),
                ),
              }
        uploads.push({ name: file.name, ...plan, headers, provider: store.provider })
      } else {
        const url = await signS3(store, key, 'HEAD', {}, 120)
        checks.push(() =>
          verifyDirectArtifact(url, file, 'r2', undefined, store.provider === 's3' ? { 'x-storage-probe': 'verify' } : {}),
        )
      }
    }
  }
  if (checks.length) await Promise.all(checks.map((check) => check()))
  return op === 'plan' ? { provider: 's3', uploads } : { verified: true }
}

function allowedKey(cfg, key) {
  const elements = key.split('/')
  if (!elements.every((x) => part.test(x)) || (cfg.prefix && !key.startsWith(cfg.prefix + '/'))) return false
  const relative = cfg.prefix ? key.slice(cfg.prefix.length + 1) : key
  return /^(?:ai|ai-staging)\/.+\/(?:latest\.json|latest\.yml|[A-Za-z0-9._-]+\.(?:json|exe|blockmap|apk|zip))$/i.test(relative)
}

export function registerS3Routes(app, profiles, tools) {
  app.post(grantPath, async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json(await s3Task(req.body, profiles, tools))
    } catch {
      res.status(400).json({ error: 'S3 授权或校验失败' })
    }
  })
  app.get(new RegExp('^' + basePath + '/([a-f0-9]{32})/(.+)$'), async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' })
    try {
      const cfg = await profiles.load(req.params[0])
      const key = req.params[1]
      if (!allowedKey(cfg, key)) return res.sendStatus(404)
      let unavailable = false
      for (const [store, object] of destinations(cfg, key)) {
        try {
          const manifest = /\/latest\.(json|yml)$/.test(key)
          const method = manifest && req.method !== 'HEAD' ? 'GET' : 'HEAD'
          const url = await signS3(store, object, method, {}, 90)
          const r = await fetch(url, {
            method,
            redirect: 'error',
            signal: AbortSignal.timeout(cfg.backup ? 3200 : 7000),
            headers: {
              'accept-encoding': 'identity',
              ...(method === 'HEAD' && store.provider === 's3' ? { 'x-storage-probe': 'metadata' } : {}),
            },
          })
          if (r.status !== 200) {
            unavailable ||= r.status !== 404
            await r.body?.cancel()
            continue
          }
          const length = Number(r.headers.get('content-length'))
          if (!Number.isSafeInteger(length) || length < 1) {
            await r.body?.cancel()
            continue
          }
          if (method === 'GET') {
            if (length > 512 * 1024) {
              await r.body.cancel()
              continue
            }
            const bytes = Buffer.from(await r.arrayBuffer())
            if (length !== bytes.length) continue
            return res.type(key.endsWith('.json') ? 'application/json' : 'text/yaml').send(bytes)
          }
          if (req.method === 'HEAD') {
            res.set('Content-Length', String(length))
            for (const h of ['content-type', 'etag', 'x-amz-meta-sha256', 'accept-ranges'])
              if (r.headers.has(h)) res.set(h, r.headers.get(h))
            return res.status(200).end()
          }
          return res.redirect(302, await signS3(store, object, 'GET', {}, 900, req.headers.range))
        } catch {
          unavailable = true
        }
      }
      if (unavailable) return res.set('Retry-After', '5').sendStatus(503)
    } catch {}
    res.sendStatus(404)
  })
}
