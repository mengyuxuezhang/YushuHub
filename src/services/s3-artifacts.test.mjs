import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { ModelCredentialVault } from './model-credentials.mjs'
import { makeS3Grant, normalizeS3, s3Profiles, s3Task, validateS3Grant, registerS3Routes } from './s3-artifacts.mjs'
import * as tools from './direct-build-artifacts.mjs'
import express from 'express'

const adminBaseUrl = 'https://admin.example.test'
const endpoint = 'https://objects.example.test:9443'
const config = {
  endpoint,
  region: 'garage',
  bucket: 'test-packages',
  prefix: 'app',
  accessKeyId: 'TESTKEY',
  secretAccessKey: 'fixture-only',
}
const job = { projectId: 'demo', id: 'test-1', target: 'desktop' }
const files = ['demo.exe', 'demo.exe.blockmap', 'latest.json', 'latest.yml'].map((name) => ({
  name,
  size: 5,
  sha256: '1'.repeat(64),
  md5: 'A'.repeat(22) + '==',
}))

async function fixture(t, backupR2 = false) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'storage-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const vault = new ModelCredentialVault(path.join(directory, 'storage.key'))
  const profiles = s3Profiles({ directory, vault, adminBaseUrl })
  await assert.rejects(profiles.save(config), /受信/)
  await writeFile(
    path.join(directory, 'artifact-s3-origins.json'),
    JSON.stringify({ storage: [endpoint], issuers: [adminBaseUrl] }),
  )
  const r2 = {
    endpoint: 'https://' + '1'.repeat(32) + '.r2.cloudflarestorage.com',
    bucket: 'backup-test',
    accessKeyId: 'BACKUP',
    encryptedSecret: await vault.seal('fake-backup', 'r2:platform'),
  }
  const record = await profiles.save({ ...config, backupR2 }, null, r2)
  assert.ok(!JSON.stringify(record).includes(config.secretAccessKey))
  const cfg = await profiles.load(record.profile)
  assert.equal(cfg.secretAccessKey, config.secretAccessKey)
  return { profiles, cfg, record, directory }
}

test('S3 delegates only a scoped capability and generates one PUT per file per copy', async (t) => {
  const { profiles, cfg, directory } = await fixture(t, true)
  const grant = makeS3Grant(cfg, job)
  assert.deepEqual(tools.validateUploadGrant(grant, 'demo', 'test-1'), grant)
  assert.equal(validateS3Grant(grant, 'other', 'test-1'), null)
  assert.equal(validateS3Grant({ ...grant, prefix: '../x' }, 'demo', 'test-1'), null)
  assert.ok(!JSON.stringify(grant).includes('TESTKEY'))
  const mock = async (url, req) => {
    assert.equal(url, adminBaseUrl + '/api/build-upload/s3')
    const payload = JSON.parse(req.body)
    return Response.json(
      await s3Task(payload, profiles, {
        ...tools,
        verifyDirectArtifact: async (url) => {
          assert.ok(new URL(url).searchParams.has('X-Amz-Signature'))
        },
      }),
    )
  }
  const uploader = tools.makeDirectUploadService({ readGrant: () => grant, s3Directory: directory, fetchImpl: mock })
  assert.equal(await uploader.plan(job, files, false), null)
  const plan = await uploader.plan(job, files, true)
  assert.equal(plan.uploads.length, 8)
  const u = new URL(plan.uploads[0].url)
  assert.equal(u.origin, endpoint)
  assert.ok(u.pathname.endsWith(grant.prefix + '/demo.exe'))
  assert.ok(u.searchParams.get('X-Amz-SignedHeaders').includes('content-md5'))
  const receipt = await uploader.accept(
    job,
    { provider: 's3', files },
    files.map((f) => f.name),
  )
  assert.equal(tools.sameBucketBuildPrefix(cfg, { ...job, ...receipt }), grant.prefix)
  await assert.rejects(
    s3Task({ grant: { ...grant, expires: grant.expires + 1 }, op: 'plan', target: 'desktop', files }, profiles, tools),
  )
  await assert.rejects(uploader.plan(job, files.slice(1), true))
})

test('S3 rejects unsafe URLs and paths and refuses to reuse secrets for another bucket', async (t) => {
  const { profiles, record } = await fixture(t)
  for (const value of [
    'http://example.com',
    'https://a:b@example.com',
    'https://example.com/wrong',
    'https://example.com?key=a',
  ]) {
    assert.throws(() => normalizeS3({ ...config, endpoint: value }))
  }
  assert.throws(() => normalizeS3({ ...config, prefix: 'app/../other' }))
  await assert.rejects(profiles.save({ ...config, bucket: 'elsewhere', secretAccessKey: '' }, record))
  assert.equal((await profiles.save({ ...config, secretAccessKey: '' }, record)).profile, record.profile)
})

test('S3 returns live metadata and redirects large files to verified backup on primary outage', async (t) => {
  const { profiles, cfg } = await fixture(t, true)
  const app = express()
  registerS3Routes(app, profiles, tools)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((ok) => server.once('listening', ok))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port + new URL(cfg.publicBaseUrl).pathname + '/app/ai/demo/'
  const original = global.fetch
  let failed = true
  t.mock.method(global, 'fetch', async (url, opts) => {
    if (new URL(url).origin === endpoint && failed) return new Response(null, { status: 503 })
    return new Response(opts.method === 'GET' ? '{}' : null, { status: 200, headers: { 'content-length': '2' } })
  })
  const get = (file, method = 'GET') => original(base + file, { redirect: 'manual', method })
  const backup = await get('package.exe')
  assert.equal(backup.status, 302)
  assert.equal(new URL(backup.headers.get('location')).origin, cfg.backup.endpoint)
  assert.deepEqual(await (await get('latest.json')).json(), {})
  assert.equal((await get('package.exe', 'HEAD')).status, 200)
  assert.equal((await get('private.key')).status, 404)
  failed = false
  assert.equal(new URL((await get('package.exe')).headers.get('location')).origin, endpoint)
  const partial = await original(base + 'package.exe', { redirect: 'manual', headers: { range: 'bytes=42-99' } })
  assert.equal(new URL(partial.headers.get('location')).searchParams.get('byteslice'), '42-99')
})

test('S3 plans bounded multipart requests with per-object abort and completion URLs', async (t) => {
  const { cfg } = await fixture(t)
  const { multipartPlan, partBytes } = await import('./s3-artifacts.mjs')
  const plan = await multipartPlan(
    cfg,
    'app/ai-staging/demo/demo.exe',
    partBytes + 45,
    tools.r2UploadHeaders(files[0]),
    async (url, options) => {
      assert.ok(new URL(url).searchParams.has('uploads'))
      assert.equal(options.method, 'POST')
      assert.equal(options.redirect, 'error')
      return new Response('<UploadId>test-id</UploadId>')
    },
  )
  assert.equal(plan.parts.length, 2)
  assert.notEqual(plan.abort, plan.url)
  for (const [i, url] of plan.parts.entries()) {
    const args = new URL(url).searchParams
    assert.equal(args.get('partNumber'), String(i + 1))
    assert.equal(args.get('uploadId'), 'test-id')
    assert.ok(args.get('X-Amz-SignedHeaders').includes('content-length'))
  }
})
