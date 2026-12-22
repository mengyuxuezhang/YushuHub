import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { createClientRemoteRelay } from '../services/client-remote-relay.mjs'
import { registerClientRemoteRelayRoutes } from './client-remote-relay.mjs'
import { registerSystemRoutes } from './platform-settings.mjs'
import { createRemoteRelaySettings } from '../services/remote-relay-settings.mjs'

test('relay starts enabled, respects explicit legacy settings and persists only successful changes', async () => {
  let stored = null
  let failed = false
  const database = () => ({ query: async (sql, params) => {
    if (sql.startsWith('SELECT')) return [[{ client_remote_relay_enabled: stored }]]
    assert.match(sql, /INSERT INTO ai_platform_settings/)
    if (failed) throw new Error('offline')
    stored = params[0]
  } })
  async function start(initial) {
    const settings = createRemoteRelaySettings({ database, initial, relay: createClientRemoteRelay() })
    await settings.load()
    return settings
  }
  assert.equal((await start('')).enabled, true)
  const setting = await start('0')
  assert.equal(setting.enabled, false)
  await setting.save(true)
  assert.equal((await start('0')).enabled, true)
  await assert.rejects(setting.save('false'))
  failed = true
  await assert.rejects(setting.save(false))
  assert.equal(setting.enabled, true)
  failed = false
  await setting.save(false)
  assert.equal((await start('1')).enabled, false)
})

test('admin switch applies live across brands, keeps owners isolated and invalidates pending work', async () => {
  const relay = createClientRemoteRelay()
  const settings = createRemoteRelaySettings({ database: () => ({ query: async () => [[]] }), relay, initial: '' })
  await settings.load()
  const app = express()
  app.use(express.json())
  setAuthDependencies({
    getUserBySession: async req => ({ id: 'admin', role: req.headers.role || 'admin' }),
    getEffectivePermissionKeys: async user => user.role === 'admin' ? ['platform_settings.manage'] : [],
    getSupplierLicense: async () => ({ verified: true, allowPlatformSettings: true }),
    getEndUserByToken: async token => ({ id: token === 'another' ? 'other' : 'user', status: 'enabled', clientProjectId: token === 'b' ? 'b' : 'a' }),
  })
  registerSystemRoutes(app, { remoteRelaySettings: settings })
  registerClientRemoteRelayRoutes(app, { assertAccess: async () => {} }, relay, '', settings)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/`
  const change = (enabled, role = 'admin') => fetch(base + 'platform-settings/remote-relay', {
    method: 'POST', headers: { 'content-type': 'application/json', role }, body: JSON.stringify({ enabled }),
  })
  async function post(route, body, token = 'a', extra = {}) {
    const res = await fetch(base + 'client/remote-desktop/v1/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token,
        'x-agent-project-id': token === 'b' ? 'b' : 'a', ...extra }, body: JSON.stringify(body),
    })
    return { status: res.status, ...await res.json() }
  }
  try {
    assert.equal((await change(false, 'agent')).status, 403)
    assert.equal((await change('false')).status, 400)
    const a = { fingerprint: 'a'.repeat(64) }, b = { fingerprint: 'b'.repeat(64) }
    const offer = await post('offers', a)
    assert.equal(offer.status, 200)
    assert.equal((await post('offers', b, 'b')).status, 200)
    assert.equal((await post('claims', a, 'b')).status, 404)
    assert.equal((await post('claims', a, 'another')).status, 404)
    assert.equal((await post('claims', a)).status, 200)
    const pair = 'pairs/' + offer.data.pairId + '/'
    const take = () => post(pair + 'take', {}, 'a', { 'x-remote-host-key': offer.data.hostKey })
    assert.equal((await take()).status, 200)
    const packet = { requestId: randomUUID(), ciphertext: 'opaqueData' }
    assert.equal((await post(pair + 'requests', packet)).status, 200)
    assert.equal((await change(false)).status, 200)
    assert.equal((await post('offers', a)).code, 'REMOTE_RELAY_DISABLED')
    assert.equal((await post('claims', b, 'b')).status, 503)
    assert.equal((await take()).status, 503)
    assert.equal((await post(pair + 'requests', packet)).status, 503)
    assert.equal((await change(true)).status, 200)
    assert.equal((await post('claims', b, 'b')).status, 404)
    assert.equal((await take()).data.request, null)
    assert.equal((await change(false)).status, 200)
    assert.equal((await post(pair + 'disconnect', {})).status, 200)
  } finally { server.close() }
})

test('named pairings survive restart, recover presence and persist revocation per account', () => {
  const directory = mkdtempSync(join(tmpdir(), 'desktop-relay-test-'))
  const pairFile = join(directory, 'pairs.json')
  const actor = { userId: 'owner', projectId: 'brand-a' }
  let clock = 100_000
  const options = { pairFile, now: () => clock }
  try {
    let relay = createClientRemoteRelay(options)
    const fingerprint = 'a'.repeat(64)
    const first = relay.offer(actor, { fingerprint, deviceName: 'Office PC' })
    assert.deepEqual(relay.claim(actor, { fingerprint, persistent: true }), { pairId: first.pairId, deviceName: 'Office PC' })
    const secondHash = 'b'.repeat(64)
    const second = relay.offer(actor, { fingerprint: secondHash, deviceName: 'Home PC' })
    relay.claim(actor, { fingerprint: secondHash, persistent: true })
    assert.equal(readFileSync(pairFile, 'utf8').includes(first.hostKey), false)
    assert.equal(relay.take(actor, first.pairId, first.hostKey).persistent, true)
    assert.deepEqual(relay.status(actor, first.pairId), { online: true, deviceName: 'Office PC' })
    assert.equal(relay.status(actor, second.pairId).online, false)
    clock += 16_000
    assert.equal(relay.status(actor, first.pairId).online, false)
    clock += 9 * 60 * 60_000
    relay = createClientRemoteRelay(options)
    assert.equal(relay.status(actor, first.pairId).online, false)
    assert.throws(() => relay.status({ ...actor, userId: 'other' }, first.pairId), { code: 'DEVICE_UNAVAILABLE' })
    relay.take(actor, first.pairId, first.hostKey)
    assert.equal(relay.status(actor, first.pairId).online, true)
    relay.disconnect(actor, first.pairId)
    relay = createClientRemoteRelay(options)
    assert.throws(() => relay.status(actor, first.pairId), { code: 'DEVICE_UNAVAILABLE' })
    assert.equal(relay.status(actor, second.pairId).deviceName, 'Home PC')
  } finally {
    rmSync(directory, { recursive: true })
  }
})

test('remote relay isolates accounts, dispatches each request once and revokes queued work', async () => {
  let now = 100_000
  const users = new Map([
    ['desktop', { id: 'owner', status: 'enabled', clientProjectId: 'brand-a' }],
    ['phone', { id: 'owner', status: 'enabled', clientProjectId: 'brand-a' }],
    ['other', { id: 'other', status: 'enabled', clientProjectId: 'brand-a' }],
    ['other-brand', { id: 'owner', status: 'enabled', clientProjectId: 'brand-b' }],
  ])
  setAuthDependencies({ getEndUserByToken: async (token) => users.get(token) })
  const app = express()
  app.use(express.json())
  registerClientRemoteRelayRoutes(app, { assertAccess: async () => {} }, createClientRemoteRelay({ now: () => now }), 'brand-a')
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/client/remote-desktop/v1`
  async function request(path, token, body, { project = 'brand-a', hostKey } = {}) {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${token}`, 'x-agent-project-id': project,
        'content-type': 'application/json', ...(hostKey ? { 'x-remote-host-key': hostKey } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: response.status, ...(await response.json()) }
  }
  try {
    const fingerprint = 'a'.repeat(64)
    const offer = await request('/offers', 'desktop', { fingerprint })
    assert.equal(offer.status, 200)
    const { pairId, hostKey } = offer.data
    const pair = `/pairs/${pairId}`
    assert.equal((await request('/claims', 'bad-token', { fingerprint })).status, 401)
    assert.equal((await request('/claims', 'other-brand', { fingerprint })).status, 403)
    assert.equal((await request('/claims', 'other-brand', { fingerprint }, { project: 'brand-b' })).status, 403)
    assert.equal((await request('/claims', 'other', { fingerprint })).status, 404)
    assert.equal((await request('/claims', 'phone', { fingerprint })).data.pairId, pairId)
    assert.equal((await request('/claims', 'phone', { fingerprint })).status, 404)

    const packet = { requestId: randomUUID(), ciphertext: 'opaqueRequest' }
    assert.equal((await request(pair + '/requests', 'phone', packet)).code, 'DESKTOP_OFFLINE')
    assert.equal((await request(pair + '/take', 'desktop', {}, { hostKey: randomUUID() })).status, 404)
    assert.equal((await request(pair + '/take', 'desktop', {}, { hostKey })).data.request, null)
    assert.equal((await request(pair + '/requests', 'phone', packet)).status, 200)
    assert.equal((await request(pair + '/requests', 'phone', packet)).status, 200)
    assert.equal((await request(pair + '/requests', 'phone', { ...packet, ciphertext: 'changed' })).status, 409)
    assert.deepEqual((await request(pair + '/take', 'desktop', {}, { hostKey })).data.request, packet)
    assert.equal((await request(pair + '/take', 'desktop', {}, { hostKey })).data.request, null)
    assert.equal((await request(pair + '/complete', 'desktop', { ...packet, ciphertext: 'opaqueResult' }, { hostKey })).status, 200)
    assert.equal((await request(pair + '/requests/' + packet.requestId, 'phone')).data.ciphertext, 'opaqueResult')
    assert.equal((await request(pair + '/requests/' + packet.requestId, 'other')).status, 404)

    const stale = { ...packet, requestId: randomUUID() }
    assert.equal((await request(pair + '/requests', 'phone', stale)).status, 200)
    now += 13_000
    assert.equal((await request(pair + '/take', 'desktop', {}, { hostKey })).data.request, null)
    assert.equal((await request(pair + '/requests/' + stale.requestId, 'phone')).data.expired, true)
    now += 45_000
    assert.equal((await request(pair + '/requests', 'phone', packet)).code, 'REQUEST_CONFLICT')
    assert.equal((await request(pair + '/disconnect', 'other', {})).status, 404)
    assert.equal((await request(pair + '/disconnect', 'phone', {})).status, 200)
    assert.equal((await request(pair + '/take', 'desktop', {}, { hostKey })).status, 404)
    const expired = 'b'.repeat(64)
    assert.equal((await request('/offers', 'desktop', { fingerprint: expired })).status, 200)
    now += 5 * 60_000
    assert.equal((await request('/claims', 'phone', { fingerprint: expired })).status, 404)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})
