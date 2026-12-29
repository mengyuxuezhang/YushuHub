import assert from 'node:assert/strict'
import test from 'node:test'

import { isCenterDelegatedBuild, registerBuildRoutes } from './builds.mjs'
import { normalizeAndroidSourceVersion } from '../services/build-target.mjs'
import { setPool } from '../db/pool.mjs'
import { waitForDatabase } from '../db/readiness.mjs'

function publishHandler(deps) {
  const routes = new Map()
  const app = {
    get() {},
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)) },
    put() {},
    patch() {},
    delete() {},
    use() {},
  }
  registerBuildRoutes(app, new Proxy(deps, { get: (target, key) => target[key] || (() => {}) }))
  return routes.get('POST /api/builds/:id/publish')
}

function postHandler(path, deps) {
  const routes = new Map()
  const app = {
    get() {},
    post(routePath, ...handlers) { routes.set(`POST ${routePath}`, handlers.at(-1)) },
    put() {},
    patch() {},
    delete() {},
    use() {},
  }
  registerBuildRoutes(app, new Proxy(deps, { get: (target, key) => target[key] || (() => {}) }))
  return routes.get(`POST ${path}`)
}

function responseRecorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
}

test('database startup waits for a delayed MySQL listener but fails on bad credentials', async () => {
  const delays = []
  let count = 0
  await waitForDatabase({ query: async sql => {
    assert.equal(sql, 'SELECT 1')
    if (++count <= 6) throw Object.assign(new Error(), { code: 'ECONNREFUSED' })
  } }, async ms => delays.push(ms))
  assert.deepEqual(delays, [1000, 2000, 3000, 4000, 5000, 5000])
  await assert.rejects(waitForDatabase({ query: async () => {
    throw Object.assign(new Error(), { code: 'ER_ACCESS_DENIED_ERROR' })
  } }), { code: 'ER_ACCESS_DENIED_ERROR' })
})

test('worker log rejects unknown, reassigned and finished jobs without touching the worker', async t => {
  t.after(() => setPool(null))
  let row
  setPool({ query: async sql => sql.startsWith('UPDATE') ? [{ affectedRows: 0 }] : [row ? [row] : []] })
  const handler = postHandler('/api/worker/builds/:id/log', { touchWorker: assert.fail })
  for (const [owner, status, expected] of [[null, null, 404], ['other', 'running', 403], ['self', 'failed', 409]]) {
    row = owner ? { claimed_by: owner, status } : null
    const res = responseRecorder()
    await handler({ params: { id: 'test' }, headers: {}, body: { workerId: 'self', chunk: 'x' } }, res)
    assert.equal(res.statusCode, expected)
  }
})

test('worker logs and completion acknowledge status without returning the full build', async t => {
  let build = { id: 'build-1', claimedBy: 'worker-1', status: 'running', target: 'android',
    brand: { logoUrl: 'data:image/png;base64,' + 'a'.repeat(2_000_000) } }
  let updates = 0
  const deps = {
    findBuildById: async () => build,
    appendBuildLog: async (_id, chunk) => (build = { ...build, log: chunk }),
    updateBuild: async (_id, patch) => { updates++; return (build = { ...build, ...patch }) },
    touchWorker: async () => {},
  }
  const log = postHandler('/api/worker/builds/:id/log', deps)
  const complete = postHandler('/api/worker/builds/:id/complete', deps)
  const request = { params: { id: build.id }, headers: {}, body: { workerId: build.claimedBy, chunk: 'build log' } }
  const res = responseRecorder()
  t.after(() => setPool(null))
  setPool({ query: async (sql, params) => {
    assert.match(sql, /UPDATE ai_builds SET log = RIGHT\(CONCAT/)
    assert.match(sql, /BINARY claimed_by = BINARY \? AND status = 'running'/)
    assert.doesNotMatch(sql, /SELECT|brand_json/i)
    assert.deepEqual(params, ['build log', build.id, build.claimedBy])
    build.log = params[0]
    return [{ affectedRows: 1 }]
  } })
  await log(request, res)
  assert.deepEqual(res.body, { success: true, data: { id: build.id, status: 'running' } })
  assert.equal(build.log, 'build log')

  const files = ['android-build-1-arm64.apk', 'android-build-1-brand.zip', 'android-build-1-update.json']
  await complete({ ...request, body: { workerId: build.claimedBy, status: 'succeeded', files } }, res)
  assert.deepEqual(res.body, { success: true, data: { id: build.id, status: 'succeeded' } })
  assert.deepEqual(build.files, files)
  await complete({ ...request, body: { workerId: build.claimedBy, status: 'failed', error: 'response timeout' } }, res)
  assert.deepEqual(res.body, { success: true, data: { id: build.id, status: 'succeeded' } })
  assert.equal(updates, 1)
})

test('desktop and Android push use separate release actions; old desktop callers remain compatible', async () => {
  const calls = []
  const handler = publishHandler({
    findBuildById: async id => ({ id }),
    startReleaseBuild: async build => { calls.push('desktop'); return build },
    startAndroidReleaseBuild: async build => { calls.push('android'); return build },
  })
  for (const body of [undefined, { platform: 'android' }, { platform: 'desktop' }]) {
    const res = responseRecorder()
    await handler({ body, params: { id: 'demo' }, user: { id: 'operator' } }, res)
    assert.equal(res.body.success, true)
  }
  const res = responseRecorder()
  await handler({ body: { platform: 'invalid' }, params: { id: 'demo' } }, res)
  assert.equal(res.statusCode, 400)
  assert.deepEqual(calls, ['desktop', 'android', 'desktop'])
})

test('status lookup accepts bounded local IDs and scopes both ID forms to the authenticated supplier', async () => {
  const handler = postHandler('/api/center/builds/status', { normalizeBuild: row => row })
  const queries = []
  setPool({ query: async (sql, params) => { queries.push({ sql, params }); return [[{ id: 'existing' }]] } })
  try {
    const res = responseRecorder()
    await handler({ centerSupplier: { id: 'trusted-supplier' }, body: { supplierId: 'forged', buildIds: ['remote'], localBuildIds: ['local'] } }, res)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(queries[0].params, ['trusted-supplier', 'remote', 'local'])
    assert(queries[0].sql.includes('center_supplier_id = ? AND (id IN (?) OR center_local_build_id IN (?))'))
    const many = Array.from({ length: 150 }, (_, i) => `local-${i}`)
    await handler({ centerSupplier: { id: 'trusted-supplier' }, body: { localBuildIds: many } }, responseRecorder())
    assert.equal(queries[1].params.length, 101)
    const empty = responseRecorder()
    await handler({ centerSupplier: { id: 'trusted-supplier' }, body: {} }, empty)
    assert.deepEqual(empty.body.data, [])
    assert.equal(queries.length, 2)
  } finally { setPool(null) }
})

test('isCenterDelegatedBuild only marks official-center mirror records', () => {
  assert.equal(isCenterDelegatedBuild({ centerSupplierId: 'supplier-demo' }), true)
  assert.equal(isCenterDelegatedBuild({ centerSupplierId: '  ' }), false)
  assert.equal(isCenterDelegatedBuild({ remoteBuildId: 'remote-build' }), false)
})

test('only the Worker holding the running build can request a direct upload plan', async () => {
  const build = { id: 'build-1', claimedBy: 'worker-owner', status: 'running', target: 'desktop' }
  const calls = []
  const handler = postHandler('/api/worker/builds/:id/artifact-upload', {
    findBuildById: async () => build,
    directBuildUploads: { plan: async (record, files) => { calls.push([record, files]); return { provider: 'r2' } } },
  })
  const request = { params: { id: build.id }, headers: {}, body: { workerId: 'worker-other', files: ['manifest'] } }
  const denied = responseRecorder()
  await handler(request, denied)
  assert.equal(denied.statusCode, 403)
  assert.deepEqual(calls, [])
  const accepted = responseRecorder()
  await handler({ ...request, body: { ...request.body, workerId: 'worker-owner' } }, accepted)
  assert.deepEqual(accepted.body.data, { provider: 'r2' })
  assert.deepEqual(calls, [[build, ['manifest']]])
})

test('lightweight status and acknowledgement omit images, while legacy responses keep the full brand', async () => {
  const record = { id: 'remote', status: 'succeeded', files: [{ sha256: 'digest' }], brand: { clientMode: 'personal', sourceProjectId: 'project', sourceBuildId: 'local', logoUrl: 'data:image/png;base64,' + 'x'.repeat(6_000_000) } }
  const status = postHandler('/api/center/builds/status', { normalizeBuild: row => row })
  let sql
  setPool({ query: async query => { sql = query; return [[record]] } })
  try {
    for (const view of ['status', undefined]) {
      const res = responseRecorder()
      await status({ centerSupplier: { id: 'supplier' }, body: { buildIds: ['remote'], view } }, res)
      assert.equal(res.body.data[0].brand.logoUrl !== undefined, view !== 'status')
      assert.equal(sql.startsWith('SELECT *'), view !== 'status')
      const submit = postHandler('/api/center/builds', { createCenterBuild: async () => record })
      const ack = responseRecorder()
      await submit({ centerSupplier: { id: 'supplier' }, body: { view, localBuildId: 'local' } }, ack)
      assert.equal(ack.body.data.brand.logoUrl !== undefined, view !== 'status')
      assert.deepEqual(ack.body.data.files, record.files)
    }
    assert(record.brand.logoUrl.length > 6_000_000)
  } finally { setPool(null) }
})

test('license metadata exposes expiry to old and new downstream clients without changing configured status', async () => {
  const handler = postHandler('/api/center/license', {
    supplierLicensePayload: async () => ({ id: 'supplier-a', status: 'enabled', expiresAt: '2020-01-01T00:00:00Z', authorizationVersion: 2 }),
  })
  const res = responseRecorder()
  await handler({ body: {}, centerSupplier: { id: 'supplier-a' } }, res)
  assert.equal(res.body.data.status, 'disabled')
  assert.equal(res.body.data.authorizationStatus, 'expired')
  assert.equal(res.body.data.configuredStatus, 'enabled')
  assert.equal(res.body.data.expiresAt, '2020-01-01T00:00:00.000Z')
})

test('build center worker response carries the authoritative source match for downstream admins', async () => {
  const handler = postHandler('/api/center/workers', {
    listWorkers: async () => [{ id: 'worker-1', metadata: { packageVersion: '3.0.0-beta.77' } }],
    getSourceVersionInfo: async () => ({ version: '3.0.0-beta.77' }),
  })
  const res = responseRecorder()

  await handler({}, res, (error) => { throw error })

  assert.equal(res.body.data[0].expectedPackageVersion, '3.0.0-beta.77')
  assert.equal(res.body.data[0].versionMatchesSource, true)
})

test('build center exposes the authoritative Desktop source version and bounded history', async () => {
  const sourceInfo = {
    version: '3.0.0-beta.78',
    commit: '75c1c12630c3def0443a4793390b90394692323c',
    sourceOnly: true,
    history: [
      { version: '3.0.0-beta.78', releaseNotes: 'current' },
      { version: '3.0.0-beta.77', releaseNotes: 'previous' },
    ],
  }
  const handler = postHandler('/api/center/source-version', {
    getSourceVersionInfo: async () => sourceInfo,
  })
  const res = responseRecorder()

  await handler({}, res, (error) => { throw error })

  assert.deepEqual(res.body, { success: true, data: sourceInfo })
})

test('downstream timeline can explicitly request the complete build-center archive', async () => {
  const sourceInfo = { version: '3.0.73', history: [{ version: '3.0.73', releaseNotes: 'Canonical current notes' }] }
  const handler = postHandler('/api/center/source-version', { getSourceVersionInfo: async () => sourceInfo })
  const res = responseRecorder()
  await handler({ body: { history: 'all' } }, res, error => { throw error })
  assert.ok(res.body.data.history.length > 50)
  assert.equal(res.body.data.history[0].releaseNotes, 'Canonical current notes')
  assert.ok(res.body.data.history.some(item => item.version === '1.0.1'))
  assert.equal(sourceInfo.history.length, 1)
})

test('worker heartbeat ignores builders outside the retained allowlist', async () => {
  let touched = false
  let queried = false
  const handler = postHandler('/api/worker/heartbeat', {
    touchWorker: async () => { touched = true },
    db: () => ({ query: async () => { queried = true; return [[]] } }),
  })
  const res = responseRecorder()

  await handler({ body: { workerId: 'retired-worker' } }, res)

  assert.deepEqual(res.body, {
    success: true,
    data: { ignored: true, workerId: 'retired-worker' },
  })
  assert.equal(touched, false)
  assert.equal(queried, false)
})

test('worker heartbeat releases old interrupted claims only when the worker explicitly reports idle', async () => {
  const writes = []
  setPool({
    query: async (sql, params) => {
      if (sql.startsWith('UPDATE')) {
        writes.push({ sql, params })
        return [{ affectedRows: 1 }]
      }
      return [[]]
    },
  })
  try {
    const workerId = 'local-windows-v3'
    const handler = postHandler('/api/worker/heartbeat', { touchWorker: async (_id, patch) => patch })
    for (const currentBuildId of ['running-build', undefined, '']) {
      const res = responseRecorder()
      await handler({ body: { workerId, currentBuildId } }, res)
      assert.equal(res.body.success, true)
      assert.equal(res.body.data.currentBuildId, currentBuildId || '')
      assert.equal(writes.length, currentBuildId === '' ? 1 : 0)
    }
    assert.match(writes[0].sql, /claimed_by = \? AND status = 'running' AND remote_build_id IS NULL/)
    assert.match(writes[0].sql, /GREATEST\(started_at, updated_at\).* > 120/)
    assert.equal(writes[0].params.at(-1), workerId)
  } finally {
    setPool(null)
  }
})

test('platform publish route rejects a supplier delegated build', async () => {
  let started = false
  const handler = publishHandler({
    findBuildById: async () => ({ id: 'center-build', centerSupplierId: 'supplier-demo', status: 'succeeded' }),
    startReleaseBuild: async () => { started = true },
  })
  const res = responseRecorder()

  await handler({ params: { id: 'center-build' }, user: { id: 'admin' } }, res)

  assert.equal(res.statusCode, 403)
  assert.match(res.body.error, /供应商代构建任务/)
  assert.equal(started, false)
})

test('platform publish route still accepts a direct platform build', async () => {
  const directBuild = { id: 'direct-build', centerSupplierId: '', status: 'succeeded' }
  const handler = publishHandler({
    findBuildById: async () => directBuild,
    startReleaseBuild: async (build) => ({ ...build, releaseStatus: 'publishing' }),
  })
  const res = responseRecorder()

  await handler({ params: { id: 'direct-build' }, user: { id: 'admin' } }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.body.success, true)
  assert.equal(res.body.data.releaseStatus, 'publishing')
})

test('supplier project reservation route forwards the authenticated supplier and complete project list', async () => {
  let received = null
  const handler = postHandler('/api/center/projects/reserve', {
    reserveCenterSupplierProject: async (...args) => {
      received = args
      return { usedProjects: 4, maxProjects: 5 }
    },
  })
  const supplier = { id: 'supplier-demo' }
  const projectIds = ['project-a', 'project-b', 'project-c']
  const res = responseRecorder()

  await handler({ centerSupplier: supplier, body: { projectId: 'project-d', projectIds } }, res)

  assert.deepEqual(received, [supplier, 'project-d', projectIds])
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.data.usedProjects, 4)
})

function finishFixture({ status = 'queued', linked = true, remoteStatus = status } = {}) {
  const events = []
  let local = { id: 'local-job', projectId: 'brand_01', status, remoteBuildId: linked ? 'remote-job' : '',
    brand: { sourceProjectId: 'brand_01', sourceBuildId: 'local-job' } }
  let remote = { id: 'remote-job', centerLocalBuildId: local.id, centerSupplierId: 'site-a',
    status: remoteStatus, brand: local.brand, log: 'worker output', transferProgress: { status: 'uploading' } }
  const center = postHandler('/api/center/builds/:id/finish', {
    findBuildById: async id => id === remote.id ? remote : null,
    updateBuild: async (id, patch, guard) => {
      assert.equal(id, remote.id)
      assert.deepEqual(guard.expectedStatus, ['queued', 'running'])
      assert.match(patch.appendLog, /停止测试/)
      assert.equal(patch.transferProgress.status, 'cancelled')
      assert.ok(patch.finishedAt)
      events.push('remote')
      return remote = { ...remote, ...patch }
    },
  })
  const send = async (supplier = 'site-a', body = { localBuildId: local.id, reason: '停止测试' }) => {
    const response = responseRecorder()
    await center({ params: { id: remote.id }, centerSupplier: { id: supplier }, body }, response, err => { throw err })
    return response
  }
  const request = async (route, body) => {
    if (route.endsWith('/status')) return [remote]
    assert.equal(route, '/api/center/builds/remote-job/finish')
    const res = await send('site-a', body)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(Object.keys(res.body.data).sort(), ['centerLocalBuildId', 'id', 'status'])
    return res.body.data
  }
  const finish = async (api = request, user = 'owner') => {
    const handler = postHandler('/api/builds/:id/finish', {
      findBuildById: async () => local,
      findProjectById: async () => ({ id: local.projectId, ownerUserId: 'owner' }),
      getBuildCenterConfig: async () => ({ enabled: true }),
      buildCenterApi: api,
      updateBuild: async (id, patch, guard) => {
        assert.equal(id, local.id)
        assert.deepEqual(guard.expectedStatus, ['queued', 'running'])
        events.push('local')
        return local = { ...local, ...patch }
      },
    })
    const res = responseRecorder()
    await handler({ params: { id: local.id }, body: { reason: '停止测试', remoteBuildId: 'forged' },
      user: { id: user, role: 'admin' } }, res, err => { throw err })
    return res
  }
  return { send, finish, request, events, local }
}

test('supplier finish confirms the exact remote job before ending the local row, including a lost submission response', async () => {
  for (const status of ['queued', 'running']) for (const linked of [true, false]) {
    const fixture = finishFixture({ status, linked })
    const res = await fixture.finish()
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.data.remoteBuildId, 'remote-job')
    assert.equal(res.body.data.status, 'failed')
    assert.equal((await fixture.send()).body.data.status, 'failed')
    assert.deepEqual(fixture.events, ['remote', 'local'])
  }
})

test('finish cannot cross supplier, local task or project-owner boundaries', async () => {
  const fixture = finishFixture()
  assert.equal((await fixture.send('site-b', { supplierId: 'site-a', localBuildId: 'local-job' })).statusCode, 404)
  assert.equal((await fixture.send('site-a', { localBuildId: 'another' })).statusCode, 404)
  assert.equal((await fixture.send('site-a', {})).statusCode, 404)
  assert.equal((await fixture.finish(undefined, 'other')).statusCode, 404)
  assert.deepEqual(fixture.events, [])
})

test('lost finish response is recoverable, but an offline or mismatched center cannot yield false local success', async () => {
  const fixture = finishFixture()
  const res = await fixture.finish(async (path, body) => {
    const reply = await fixture.request(path, body)
    if (path.endsWith('/finish')) throw new Error('timeout')
    return reply
  })
  assert.equal(res.body.data.status, 'failed')
  assert.deepEqual(fixture.events, ['remote', 'local'])
  for (const api of [
    async () => { throw new Error('offline') },
    async () => ({ id: 'remote-job', centerLocalBuildId: 'other', status: 'failed' }),
    async () => ({ id: 'remote-job', centerLocalBuildId: 'local-job', status: 'running' }),
  ]) {
    const blocked = finishFixture()
    await assert.rejects(blocked.finish(api), { statusCode: 502 })
    assert.deepEqual(blocked.events, [])
  }
})

test('finish preserves completed center results and only stops an ongoing local transfer', async () => {
  const fixture = finishFixture({ remoteStatus: 'succeeded', status: 'running' })
  await assert.rejects(fixture.finish(), { statusCode: 409 })
  assert.deepEqual(fixture.events, [])
  fixture.local.transferProgress = { phase: 'staging', status: 'downloading' }
  const res = await fixture.finish()
  assert.equal(res.body.data.transferProgress.status, 'cancelled')
  assert.deepEqual(fixture.events, ['local'])
})

test('a non-delegated build ends locally and late or concurrent worker results cannot overwrite cancellation', async () => {
  const fixture = finishFixture({ linked: false })
  delete fixture.local.brand
  assert.equal((await fixture.finish()).body.data.status, 'failed')
  assert.deepEqual(fixture.events, ['local'])
  for (const status of ['failed', 'running']) {
    const handler = postHandler('/api/worker/builds/:id/complete', {
      findBuildById: async () => ({ id: 'job', claimedBy: 'worker-1', status }),
      updateBuild: async (_id, _patch, guard) => {
        assert.equal(status, 'running')
        assert.deepEqual(guard, { expectedStatus: 'running', expectedClaimedBy: 'worker-1' })
        return null
      },
      touchWorker: () => assert.fail('must not clear a newer assignment'),
    })
    const res = responseRecorder()
    await handler({ params: { id: 'job' }, body: { workerId: 'worker-1', status: 'succeeded' } }, res)
    if (status === 'failed') assert.equal(res.body.data.status, 'failed')
    else assert.equal(res.statusCode, 409)
  }
})

test('obsolete Android versions and revisions cannot be returned as active or requeued', async () => {
  const source = { android: { version: '1.2.3', commit: 'a'.repeat(40) } }
  for (const version of ['1.2.2', '1.2.3']) {
    const current = { id: 'job', projectId: 'demo', target: 'android', version, sourceRevision: 'b'.repeat(40) }
    for (const path of ['/api/builds', '/api/builds/:id/retry', '/api/center/builds/:id/retry']) {
      const handler = postHandler(path, {
        findBuildById: async () => ({ ...current, status: 'failed', centerSupplierId: path.includes('/center/') ? 'site-a' : '' }),
        findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
        findActiveBuildForProject: async () => ({ ...current, status: 'queued' }),
        getBuildCenterConfig: async () => ({ enabled: false }),
        getSourceVersionInfo: async () => source,
        getVisibleSourceVersionInfo: async () => source,
        resetBuildForRetry: () => assert.fail('cannot retry obsolete source'),
      })
      const res = responseRecorder()
      await handler({ params: { id: 'job' }, centerSupplier: { id: 'site-a' }, user: { role: 'admin', id: 'owner' },
        body: { projectId: 'demo', target: 'android' } }, res, err => { throw err })
      assert.equal(res.statusCode, 409)
      assert.match(res.body.error, /新建/)
    }
  }
})

test('supplier retry refreshes the center brand before requeuing an existing remote build', async () => {
  let centerPayload = null
  const current = { id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build', centerSupplierId: '', error: 'old failure', log: 'old log' }
  let stored = current
  let accepted = false
  const project = { id: 'demo', ownerUserId: 'owner' }
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => current,
    findProjectById: async () => project,
    getBuildCenterConfig: async () => ({ enabled: true }),
    resetBuildForRetry: async (_id, patch, guard) => {
      assert.equal(accepted, true, 'old center failure is still visible during submission')
      assert.equal(guard.expectedStatus, 'failed')
      stored = { ...current, error: '', finishedAt: null, ...patch }
      return stored
    },
    prepareBuildCenterBrand: async () => ({ clientApiUrl: 'https://ai.example.com' }),
    buildCenterApi: async (path, payload) => {
      if (path.endsWith('/status')) return [{ id: 'remote-build', status: 'failed' }]
      centerPayload = payload
      assert.equal(stored.status, 'failed', 'active polling must skip this row while the center still reports the old attempt')
      accepted = true
      return { id: 'remote-build', status: 'queued', log: 'new retry' }
    },
  })
  const res = responseRecorder()

  await handler({
    params: { id: current.id },
    body: {},
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    user: { id: 'owner', role: 'admin' },
  }, res, (err) => { throw err })

  assert.equal(res.statusCode, 200)
  assert.equal(centerPayload.brand.clientApiUrl, 'https://ai.example.com')
  assert.equal(res.body.data.id, current.id)
  assert.equal(res.body.data.status, 'queued')
  assert.equal(res.body.data.error, '')
  assert.equal(res.body.data.log, 'new retry')
})

test('supplier retry recovers a lost response when the worker already started', async () => {
  const current = { id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build', log: 'old failure' }
  const startedAt = '2026-11-25T01:53:27.302Z'
  let submitted = false
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => current,
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    prepareBuildCenterBrand: async () => ({}),
    buildCenterApi: async route => {
      if (route.endsWith('/status')) return [submitted
        ? { id: 'remote-build', status: 'running', log: 'new compiler output', claimedBy: 'worker', startedAt }
        : { id: 'remote-build', status: 'failed' }]
      assert.equal(submitted, false)
      submitted = true
      throw new Error('response lost')
    },
    resetBuildForRetry: async (_id, patch, guard) => {
      assert.equal(guard.expectedStatus, 'failed')
      return { ...current, error: '', ...patch }
    },
  })
  const res = responseRecorder()
  await handler({ params: { id: current.id }, headers: {}, user: { id: 'owner', role: 'admin' } }, res, error => { throw error })
  assert.equal(res.body.data.id, current.id)
  assert.equal(res.body.data.status, 'running')
  assert.equal(res.body.data.claimedBy, 'worker')
  assert.equal(res.body.data.startedAt, startedAt)
  assert.equal(res.body.data.log, 'new compiler output')
})

test('supplier retry reconnects a stale failed row without starting another build', async () => {
  const current = { id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build' }
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => current,
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    prepareBuildCenterBrand: async () => assert.fail('must not submit a duplicate build'),
    buildCenterApi: async route => {
      assert.equal(route, '/api/center/builds/status')
      return [{ id: 'remote-build', status: 'running', log: 'Compiling sidecar' }]
    },
    resetBuildForRetry: async (_id, patch) => ({ ...current, ...patch }),
  })
  const res = responseRecorder()
  await handler({ params: { id: current.id }, user: { id: 'owner', role: 'admin' } }, res, error => { throw error })
  assert.equal(res.body.data.id, current.id)
  assert.equal(res.body.data.status, 'running')
  assert.equal(res.body.data.log, 'Compiling sidecar')
})

test('failed artifact transfer retries localization without requeuing a successful remote build', async () => {
  const current = { id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build', transferProgress: { phase: 'staging', status: 'failed' } }
  const requests = []
  let patch
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => current,
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    resetBuildForRetry: async () => assert.fail('must not reset or requeue an already completed build'),
    buildCenterApi: async (route, body) => { requests.push({ route, body }); return [{ id: 'remote-build', status: 'succeeded', publicUrl: 'https://build.example.test/staging/', files: ['desktop.exe', 'latest.yml'] }] },
    updateBuild: async (_id, value) => { patch = value; return { ...current, ...value } },
  })
  const res = responseRecorder()
  await handler({ params: { id: current.id }, user: { id: 'owner', role: 'admin' } }, res, error => { throw error })
  assert.equal(res.body.success, true)
  assert.equal(patch.status, 'running')
  assert.equal(patch.transferProgress.status, 'retrying')
  assert.deepEqual(requests, [{ route: '/api/center/builds/status', body: { buildIds: ['remote-build'] } }])
})

test('artifact retry preserves the failed record when the remote status cannot be established', async () => {
  let writes = 0
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => ({ id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build', transferProgress: { phase: 'staging', status: 'failed' } }),
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    buildCenterApi: async () => [],
    resetBuildForRetry: async () => { writes++ },
    updateBuild: async () => { writes++ },
  })
  let error
  await handler({ params: { id: 'local-build' }, user: { id: 'owner', role: 'admin' } }, responseRecorder(), value => { error = value })
  assert.match(error.message, /无法确认原官方构建状态/)
  assert.equal(writes, 0)
})

test('retry of a locally failed but already received build does not replace a concurrent success', async () => {
  const current = { id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build',
    transferProgress: { phase: 'staging', status: 'completed' } }
  const completed = { ...current, status: 'succeeded' }
  let reads = 0
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => reads++ === 0 ? current : completed,
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    resetBuildForRetry: async () => assert.fail('must not retry the completed remote build'),
    buildCenterApi: async route => {
      assert.equal(route, '/api/center/builds/status')
      return [{ id: 'remote-build', status: 'succeeded', publicUrl: 'https://build.example.test/staging/', files: ['android-arm64.apk'] }]
    },
    updateBuild: async (_id, patch, guard) => {
      assert.equal(patch.transferProgress.status, 'retrying')
      assert.equal(guard.expectedStatus, 'failed')
      return null
    },
  })
  const res = responseRecorder()
  await handler({ params: { id: current.id }, user: { id: 'owner', role: 'admin' } }, res, error => { throw error })
  assert.equal(res.body.data.status, 'succeeded')
})

test('artifact retry does not report success after the official artifacts were already removed', async () => {
  let writes = 0
  const handler = postHandler('/api/builds/:id/retry', {
    findBuildById: async () => ({ id: 'local-build', projectId: 'demo', status: 'failed', remoteBuildId: 'remote-build', transferProgress: { phase: 'staging', status: 'failed' } }),
    findProjectById: async () => ({ id: 'demo', ownerUserId: 'owner' }),
    getBuildCenterConfig: async () => ({ enabled: true }),
    buildCenterApi: async () => [{ id: 'remote-build', status: 'succeeded', publicUrl: '', files: ['desktop.exe'] }],
    resetBuildForRetry: async () => { writes++ },
    updateBuild: async () => { writes++ },
  })
  let error
  await handler({ params: { id: 'local-build' }, user: { id: 'owner', role: 'admin' } }, responseRecorder(), value => { error = value })
  assert.match(error.message, /构建产物已不可用/)
  assert.equal(writes, 0)
})

test('center retry stores a refreshed submitted brand while preserving center identity', async () => {
  let retryPatch = null
  const current = {
    id: 'remote-build',
    projectId: 'center-project',
    status: 'failed',
    centerSupplierId: 'supplier-demo',
    centerLocalBuildId: 'local-build',
    brand: {
      aiProjectId: 'demo',
      sourceSupplierId: 'supplier-demo',
      sourceProjectId: 'demo',
      sourceBuildId: 'local-build',
      centerProjectId: 'center-project',
      clientApiUrl: 'http://ai.example.com',
    },
    log: '',
  }
  const handler = postHandler('/api/center/builds/:id/retry', {
    findBuildById: async () => current,
    resetBuildForRetry: async (_id, patch) => {
      retryPatch = patch
      return { ...current, ...patch, status: 'queued' }
    },
  })
  const res = responseRecorder()

  await handler({
    params: { id: current.id },
    centerSupplier: { id: 'supplier-demo' },
    body: { brand: { aiProjectId: 'demo', clientApiUrl: 'https://ai.example.com', sourceSupplierId: 'spoofed', loginDesign: 'editorial', loginBackgroundUrl: 'retired' } },
  }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(retryPatch.brand.clientApiUrl, 'https://ai.example.com')
  assert.equal(retryPatch.brand.sourceSupplierId, 'supplier-demo')
  assert.equal(retryPatch.brand.sourceBuildId, 'local-build')
  assert.equal(retryPatch.brand.aiProjectId, 'center-project')
  assert.equal(retryPatch.brand.loginDesign, 'editorial')
  assert.equal(retryPatch.brand.loginBackgroundUrl, undefined)
})

test('center retry rejects invalid login themes before changing a build', async () => {
  let writes = 0
  const handler = postHandler('/api/center/builds/:id/retry', {
    findBuildById: async () => ({ id: 'remote-build', centerSupplierId: 'supplier-demo', status: 'failed' }),
    resetBuildForRetry: async () => { writes++; return {} },
  })
  const res = responseRecorder()
  await handler({ params: { id: 'remote-build' }, centerSupplier: { id: 'supplier-demo' }, body: { brand: { loginDesign: 'untrusted' } } }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(writes, 0)
})

test('independent platform requests use separate active-build checks and preserve the requested target', async () => {
  const builds = new Map()
  const handler = postHandler('/api/builds', {
    safeProjectId: id => id,
    findProjectById: async id => ({ id, ownerUserId: 'user' }),
    findActiveBuildForProject: async (_project, _user, target) => builds.get(target),
    createBuild: async (_project, _user, _version, { target }) => {
      const build = { id: 'build-' + target, target, status: 'queued' }
      builds.set(target, build)
      return build
    },
    submitBuildToCenter: async build => build,
  })
  for (const target of ['desktop', 'android', 'desktop']) {
    const res = responseRecorder()
    await handler({ body: { projectId: 'demo', target }, user: { id: 'user' }, headers: {} }, res, err => { throw err })
    assert.equal(res.body.data.target, target)
    assert.equal(res.body.data.alreadyActive, builds.size === 2 && target === 'desktop' ? true : undefined)
  }
  assert.equal(builds.size, 2)
})

test('platform-specific builds cannot publish to the other platform', async () => {
  for (const [target, platform] of [['desktop', 'android'], ['android', 'desktop']]) {
    const handler = publishHandler({
      findBuildById: async id => ({ id, target }),
      startReleaseBuild: () => assert.fail('unexpected desktop release'),
      startAndroidReleaseBuild: () => assert.fail('unexpected Android release'),
    })
    const res = responseRecorder()
    await handler({ body: { platform }, params: { id: 'demo' }, user: { id: 'operator' } }, res)
    assert.equal(res.statusCode, 400)
  }
})

test('Android source history keeps Android versions and lower releases', () => {
  const commit = 'a'.repeat(40)
  const result = normalizeAndroidSourceVersion({
    version: '0.1.5', commit, sourceOnly: true, history: [
      { version: '0.1.4', releaseNotes: 'previous Android' },
      { version: '3.0.99', releaseNotes: 'desktop' },
    ],
  }, [{ version: '0.1.3' }])
  assert.deepEqual(result.history.map(item => item.version), ['0.1.5', '0.1.4', '0.1.3'])
  assert.equal(result.history[1].releaseNotes, 'previous Android')
})
