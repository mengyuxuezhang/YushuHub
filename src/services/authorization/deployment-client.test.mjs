import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createDeploymentClient, emptyDeploymentState } from './deployment-client.mjs'
import { signClaims } from './protocol.mjs'

function fixture(lifetime = 120_000) {
  let time = Date.now(), calls = 0, status = 0
  const pair = crypto.generateKeyPairSync('ed25519')
  const publicUrl = 'https://agent.example.test', instanceId = 'instance-test'
  const certificate = signClaims({
    aud: 'deployment', id: 'test', instanceId, domain: publicUrl, level: 1,
    hierarchy: 'single', modelMode: 'custom', version: 1, iat: time, exp: time + lifetime,
  }, { privateKey: pair.privateKey, keyId: 'test' })
  const state = { ...emptyDeploymentState(), credential: 'fixture', rootId: 'test', certificate }
  const client = createDeploymentClient({
    store: { read: async () => structuredClone(state), transaction: async fn => fn(state) },
    centerUrl: 'https://license.example.test', publicUrl, instanceId,
    publicKeys: { test: pair.publicKey.export({ type: 'spki', format: 'pem' }) },
    now: () => time,
    fetchImpl: async () => {
      calls++
      if (!status) throw new Error('offline')
      if (status !== 200) return Response.json({ success: false }, { status })
      return Response.json({ success: true, data: { grants: [{ version: 1, certificate }] } })
    },
  })
  return { client, state, calls: () => calls, advance: ms => { time += ms }, respond: code => { status = code } }
}

test('sequential permission checks share one outage timeout and resume refreshing after backoff', async () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) assert.equal((await f.client.claims()).id, 'test')
  assert.equal(f.calls(), 1)
  assert.equal(f.state.checkedAt, 0)
  f.respond(200)
  f.advance(30_000)
  await f.client.claims()
  assert.equal(f.calls(), 2)
  assert.ok(f.state.checkedAt > 0)
})

test('backoff never trusts a replaced or expired certificate', async () => {
  const f = fixture(5000)
  await f.client.claims()
  const original = f.state.certificate
  f.state.certificate = 'invalid'
  await assert.rejects(f.client.claims())
  f.state.certificate = original
  f.advance(5001)
  await assert.rejects(f.client.claims())
  assert.equal(f.calls(), 2)
})

test('forced checks still contact the center and rejection invalidates offline access', async () => {
  for (const code of [401, 403]) {
    const f = fixture()
    await f.client.claims()
    f.respond(code)
    await assert.rejects(f.client.refresh(true))
    assert.equal(f.calls(), 2)
    assert.equal(f.state.certificate, null)
    assert.equal(f.state.rejected, true)
    await assert.rejects(f.client.claims())
  }
})
