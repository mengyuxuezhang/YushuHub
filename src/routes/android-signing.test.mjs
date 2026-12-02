import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import express from 'express'

process.env.AI_WORKER_IDENTITIES_FILE = ''
process.env.AI_WORKER_TOKEN = 'synthetic-test-worker-token'
process.env.AI_WORKER_LEGACY_IDS = 'test-worker'
const { registerAndroidSigningRoutes } = await import('./android-signing.mjs')

test('only assigned Android workers can initialize and sign, with safe onboarding and published-version checks', async t => {
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\android-signing-' + randomUUID()
    : path.join(os.tmpdir(), 'android-signing-' + randomUUID() + '.sock')
  const signerCalls = []
  const applicationId = 'cn.mengyunet.agent.mobile.managed.p_' + 'a'.repeat(64)
  const certificateSha256 = 'b'.repeat(64)
  const registered = new Set(['supplier-test-managed'])
  const signer = createServer(async (req, res) => {
    const { headers } = req
    signerCalls.push({ url: req.url, headers })
    if (req.url === '/identity') {
      const projectId = headers['x-android-project-id']
      if (headers['x-android-allow-create'] === '1') registered.add(projectId)
      const identity = registered.has(projectId)
        ? { projectId, supplierId: headers['x-android-supplier-id'], applicationId, certificateSha256 }
        : null
      res.end(JSON.stringify(identity))
    } else {
      const input = []
      for await (const chunk of req) input.push(chunk)
      assert.equal(Buffer.concat(input).toString(), 'unsigned')
      res.setHeader('x-android-certificate', certificateSha256)
      res.end('signed')
    }
  })
  signer.listen(endpoint)
  await once(signer, 'listening')
  t.after(() => new Promise(resolve => signer.close(resolve)))
  const app = express()
  app.use(express.json())
  const builds = new Map([
    ['fresh', { projectId: 'supplier-test-brand_new', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2027-01-01' } }],
    ['old', { projectId: 'supplier-test-old', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2020-01-01' } }],
    ['direct-old', { projectId: 'direct-old', claimedBy: 'test-worker', centerSupplierId: '' }],
    ['unknown', { projectId: 'supplier-test-unknown', claimedBy: 'test-worker' }],
    ['legacy', { projectId: 'supplier-test-legacy', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2020-01-01' } }],
    ['central-published', { projectId: 'supplier-test-central-published', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2020-01-01' } }],
    ['managed', { projectId: 'supplier-test-managed', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2020-01-01' } }],
    ['other-worker', { projectId: 'supplier-test-denied', claimedBy: 'other-worker' }],
    ['desktop', { projectId: 'supplier-test-denied', claimedBy: 'test-worker', target: 'desktop' }],
    ['published', { projectId: 'supplier-test-published', claimedBy: 'test-worker', brand: { androidProjectCreatedAt: '2020-01-01', androidPublishedVersionCode: 234 } }],
  ])
  registerAndroidSigningRoutes(app, {
    env: { AI_ANDROID_SIGNER_SOCKET: endpoint, AI_ANDROID_MANAGED_LEGACY_PROJECTS: 'supplier-test-legacy' },
    findBuildById: async id => builds.has(id) && { id, target: 'android', status: 'running', version: '0.1.10',
      centerSupplierId: 'supplier-test', ...builds.get(id) },
    findProjectById: async id => ({ id, status: 'enabled', createdAt: '2020-01-01' }),
    findLatestAndroidRelease: async id => ['supplier-test-central-published', 'supplier-test-managed'].includes(id)
      ? { versionCode: 123 } : null,
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + '/api/worker/builds/'
  const headers = { authorization: 'Bearer synthetic-test-worker-token', 'x-worker-id': 'test-worker' }
  const identity = id => fetch(base + id + '/android-signing', { method: 'POST', headers })
  for (const id of ['other-worker', 'desktop']) assert.equal((await identity(id)).status, 403)
  assert.equal((await fetch(base + 'fresh/android-signing', { method: 'POST' })).status, 401)
  assert.equal(signerCalls.length, 0)
  for (const id of ['unknown', 'legacy', 'published', 'central-published']) {
    assert.equal((await (await identity(id)).json()).data, null, id)
    assert.equal(signerCalls.at(-1).headers['x-android-allow-create'], '0', id)
  }
  for (const id of ['fresh', 'old', 'direct-old']) {
    assert.equal((await (await identity(id)).json()).data.applicationId, applicationId, id)
    assert.equal(signerCalls.at(-1).headers['x-android-allow-create'], '1', id)
  }
  assert.equal((await (await identity('managed')).json()).data.certificateSha256, certificateSha256)
  assert.equal(signerCalls.at(-1).headers['x-android-allow-create'], '0')
  const response = await fetch(base + 'published/android-sign', { method: 'POST',
    headers: { ...headers, 'content-type': 'application/octet-stream', 'x-android-project-id': 'ignored-client-value' }, body: 'unsigned' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-android-certificate'), certificateSha256)
  assert.equal(await response.text(), 'signed')
  assert.equal(signerCalls.at(-1).headers['x-android-project-id'], 'supplier-test-published')
  assert.equal(signerCalls.at(-1).headers['x-android-min-version-code'], '234')
})
