import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import mysql from 'mysql2/promise'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { registerVoiceServiceRoutes } from '../routes/voice-service.mjs'
import { initDatabase } from '../db/schema.mjs'
import { PricingPlanRepository } from '../repositories/pricing-plans.mjs'
import { VoiceOperationRepository } from '../repositories/voice-operations.mjs'
import { ModelCredentialVault } from './model-credentials.mjs'
import { PricingPlanService } from './pricing-plans.mjs'
import { PrivateVoiceService } from './private-voices.mjs'
import { VoiceArtifactStore } from './voice-artifacts.mjs'
import { VoiceModelContext } from './voice-model-context.mjs'
import { saveModelProviderKey } from './model-provider-keys.mjs'
import { seedBuiltinDoubao } from './doubao-model-seeding.mjs'
import { DOUBAO_MODEL, DOUBAO_ORIGIN, doubaoAccountId, doubaoProviderId } from './doubao-models.mjs'
import { DoubaoTts3Adapter } from './doubao-tts3.mjs'

const monkey = 'multi_male_sunwukong_v3_uranus_bigtts'
const request = { model: DOUBAO_MODEL, voiceId: monkey, text: '你好!', speed: 1.15, includeTimings: true }
const final = { event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' }
const speech = [
  { event: 'ready' },
  { event: 'audio', audio: 'SUQz' },
  { event: 'alignment', text: '你好', words: [{ word: '你好', startTime: 0.15, endTime: 0.55 }] },
  { event: 'audio', audio: 'AQID' },
  final,
]

function streamed(events) {
  const bytes = Buffer.from(events.map(event => JSON.stringify(event)).join('\n'))
  // Split across JSON records, base64 data and UTF-8 characters.
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 5) controller.enqueue(bytes.subarray(offset, offset + 5))
    controller.close()
  } }))
}

test('Doubao sends one 3.0 request and returns matching MP3 and both timestamp granularities', async () => {
  let calls = 0
  const adapter = new DoubaoTts3Adapter({
    measureDuration: async bytes => { assert.deepEqual([...bytes], [73, 68, 51, 1, 2, 3]); return 0.7 },
    fetchImpl: async (url, init) => {
      calls++
      assert.equal(url.href, DOUBAO_ORIGIN + '/api/v3/text-to-speech/' + monkey + '/streaming')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers['X-Api-Key'], 'fixture-test-key')
      assert.deepEqual(JSON.parse(init.body), {
        text: request.text, model_id: DOUBAO_MODEL, language_code: 'zh',
        voice_settings: { speed: 1.15 }, output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 }, enable_subtitle: true,
      })
      return streamed(speech)
    },
  })
  const catalog = await adapter.systemVoices()
  assert.equal(catalog.length, 69)
  assert.equal(new Set(catalog.map(item => item.voiceId)).size, 69)
  assert.equal(catalog.find(item => item.voiceId === monkey).name, '猴哥 3.0')
  assert.ok(catalog.find(item => item.name === 'Rory 3.0').voiceId.includes('motivational-coach'))
  assert.match(catalog.find(item => item.name === 'TVB女声 3.0').description, /豆包同款.*|剪映同款.*/)
  assert.match(catalog.find(item => item.name === 'Jamie 3.0').description, /通用场景.*教学场景/)
  const result = await adapter.invoke({ apiKey: 'fixture-test-key', baseUrl: 'https://example.invalid' }, request)
  assert.equal(calls, 1)
  assert.equal(result.characters, 5)
  assert.equal(result.timingStatus, 'provider')
  assert.deepEqual(result.boundaries, ['sentence', 'word'].map(kind => ({ kind, text: '你好', startSec: .15, endSec: .55 })))
})

test('Doubao selects official locale parameters for newly added dialect and English presets', async () => {
  const cases = [
    ['粤语小洁 3.0', '你好，好耐冇见。', 'yue'],
    ['长沙小湘 3.0', '这边好热闹。', 'zh-CN-x-changsha'],
    ['豫州小妮 3.0', '这可真中。', 'zh-CN-x-henan'],
    ['Tobias 3.0', 'Let’s get started.', 'en-GB'],
  ]
  const calls = []
  const adapter = new DoubaoTts3Adapter({ measureDuration: async () => .7, fetchImpl: async (url, init) => {
    calls.push([url.pathname, JSON.parse(init.body).language_code])
    return streamed(speech)
  } })
  const catalog = await adapter.systemVoices()
  for (const [name, text, locale] of cases) {
    const { voiceId } = catalog.find(voice => voice.name === name)
    await adapter.invoke({ apiKey: 'fixture' }, { ...request, voiceId, text })
    assert.deepEqual(calls.at(-1), ['/api/v3/text-to-speech/' + voiceId + '/streaming', locale])
  }
  assert.equal(calls.length, cases.length)
})

test('Doubao handles rejection, incomplete streams and malformed timestamps without resubmitting', async () => {
  const connection = { apiKey: 'fixture-test-key' }
  const adapter = response => new DoubaoTts3Adapter({ measureDuration: async () => 0.7, fetchImpl: async () => response })
  await assert.rejects(adapter(new Response(null, { status: 403 })).invoke(connection, request), { code: 'VOICE_DOUBAO_AUTH_FAILED' })
  await assert.rejects(adapter(streamed(speech.slice(0, -1))).invoke(connection, request), { outcomeUnknown: true })
  const malformed = { ...speech[2], words: [{ word: '你好', startTime: 0.15, endTime: 8 }] }
  const result = await adapter(streamed([speech[0], speech[1], malformed, final])).invoke(connection, request)
  assert.equal(result.timingStatus, 'unavailable')
  assert.equal(result.timingUnavailableReason, 'invalid')
})

test('Doubao preset pricing is editable and survives startup, with one billed operation per idempotency key', {
  skip: !process.env.TEST_DOUBAO_MYSQL_URL,
}, async () => {
  const url = new URL(process.env.TEST_DOUBAO_MYSQL_URL)
  assert(['localhost', '127.0.0.1'].includes(url.hostname))
  const admin = await mysql.createConnection(url.href)
  const database = 'test_doubao_' + randomUUID().replaceAll('-', '')
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'doubao-tts-fixture-'))
  let pool, server
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [database])
    pool = await initDatabase({
      dbHost: url.hostname, dbPort: Number(url.port), dbUser: url.username, dbPassword: url.password, dbName: database,
      adminUser: 'fixture', adminPassword: 'fixture', safeUsername: x => x, hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://example.invalid', defaultPlatformSettings: { systemName: 'test', systemSubtitle: 'test', loginTitle: 'test', loginSubtitle: 'test', primaryColor: '#123456', logoText: 'test' },
      seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
    })
    const [[org]] = await pool.query('SELECT id FROM ai_organizations LIMIT 1')
    const organizationId = org.id
    const user = { id: 'fixture-user', organizationId, status: 'enabled' }
    await pool.query('INSERT INTO ai_end_users (id,organization_id,username,display_name,password_hash,credit_balance) VALUES (?,?,?,?,?,?)',
      [user.id, organizationId, 'fixture-enduser', 'Fixture', 'fixture', 100])
    await seedBuiltinDoubao(pool, organizationId)
    await seedBuiltinDoubao(pool, organizationId)
    const provider = { id: doubaoProviderId(organizationId), organizationId }
    const vault = new ModelCredentialVault(path.join(workspace, 'vault.key'))
    const pricingRepository = new PricingPlanRepository(pool)
    const pricing = new PricingPlanService(pricingRepository, { membershipCards: {} })
    const plans = await pricing.list({ group: 'audio' }, organizationId)
    assert.equal(plans.length, 1)
    const [plan] = plans
    assert.deepEqual(plan.components.map(item => [item.unitSize, item.costAmount, item.salePriceCny]), [[1000, .15, .18]])
    await assert.rejects(pricingRepository.delete(plan.id, organizationId))
    // 30 valid MPEG-1 Layer III silence frames at 48 kHz, 64 kbit/s.
    const frame = Buffer.alloc(192)
    Buffer.from([0xff, 0xfb, 0x54, 0xc4]).copy(frame)
    const mp3 = Buffer.concat(Array(30).fill(frame))
    const audio = { event: 'audio', audio: mp3.toString('base64') }
    let upstreamCalls = 0
    const contexts = new VoiceModelContext({ pool, vault, allowedModels: async () => null, pricingPlans: pricingRepository,
      doubaoAdapter: new DoubaoTts3Adapter({ fetchImpl: async () => { upstreamCalls++; return streamed([speech[0], audio, speech[2], final]) } }) })
    const artifacts = new VoiceArtifactStore(path.join(workspace, 'media'))
    const service = new PrivateVoiceService({ pool, contexts, operations: new VoiceOperationRepository(pool), artifacts })
    const app = express()
    app.use(express.json())
    setAuthDependencies({ getEndUserByToken: async token => token === 'fixture' ? user : null })
    registerVoiceServiceRoutes(app, service)
    server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    const client = (route, init = {}) => fetch('http://127.0.0.1:' + server.address().port + '/api/client/voices' + route, {
      ...init, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    })
    const data = async response => {
      const body = await response.json()
      assert.equal(response.status, 200, JSON.stringify(body))
      assert.equal(body.success, true)
      return body.data
    }
    const queryDoubao = async () => data(await client('?provider=doubao'))
    assert.deepEqual(await queryDoubao(), { provider: 'doubao', models: [], voices: [], warnings: [] })

    await saveModelProviderKey({ db: () => pool, findModelProviderById: async () => provider, assertModelServiceRecordInScope: () => {},
      voiceCredentialVault: vault, normalizeRecordStatus: value => value || 'enabled', normalizePositiveInt: value => value || 1 },
    provider.id, { apiKey: 'fixture-doubao-key' }, { id: 'admin' }, { organizationId })
    const [[stored]] = await pool.query('SELECT api_key,secret_ciphertext FROM ai_model_provider_keys WHERE provider_id=?', [provider.id])
    assert.equal(stored.api_key, '')
    assert.ok(stored.secret_ciphertext)
    await pricing.save({ sourcePlanId: plan.id, capabilityId: plan.capabilityId, status: 'enabled', taskType: 'speech_synthesis',
      components: [{ ...plan.components[0], salePriceCny: .25 }] }, organizationId, 'admin')
    await seedBuiltinDoubao(pool, organizationId)
    const [changed] = await pricing.list({ group: 'audio' }, organizationId)
    assert.equal(changed.components[0].salePriceCny, .25)
    const oldAccountId = doubaoAccountId(provider.id)
    const oldModelId = provider.id + '-speech'
    const oldVoiceId = 'sys-' + createHash('sha256').update(oldAccountId + ':' + oldModelId + ':' + monkey).digest('hex').slice(0, 40)
    await pool.query(`INSERT INTO ai_system_voices
      (id,organization_id,provider_model_id,upstream_account_id,provider_voice_id,display_name,description,status)
      VALUES (?,?,?,?,?,?,?,'enabled')`,
    [oldVoiceId, organizationId, oldModelId, oldAccountId, monkey, '猴哥 3.0', '旧目录'])
    const catalog = await queryDoubao()
    assert.deepEqual(catalog.warnings, [])
    assert.equal(catalog.voices.length, 69)
    assert.equal(catalog.voices.find(item => item.sourceVoiceId === monkey).id, oldVoiceId)
    assert.match(catalog.voices.find(item => item.name === 'Tobias 3.0').description, /英式英语/)
    assert.deepEqual(await queryDoubao(), catalog)
    assert.equal(upstreamCalls, 0)
    assert.equal(catalog.models[0].prices.per1000Characters, 25)
    assert.equal((await data(await client(''))).voices.length, 0)
    const voice = catalog.voices.find(item => item.sourceVoiceId === monkey)
    const input = { modelId: voice.modelId, voiceId: voice.id, text: request.text, includeTimings: true, idempotencyKey: randomUUID() }
    const synthesize = async () => data(await client('/synthesize', { method: 'POST', body: JSON.stringify(input) }))
    const result = await synthesize()
    const replay = await synthesize()
    assert.equal(replay.id, result.id)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.settledPoints, .125)
    assert.equal(result.speech.boundaries.length, 2)
    const response = await client('/tasks/' + result.id + '/audio')
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^audio\/mpeg/)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), mp3)
    assert.ok(Math.abs(result.speech.durationSec - .72) < .02)
    assert.equal(upstreamCalls, 1)
    const [ledger] = await pool.query('SELECT points_delta,sale_cny,vendor_cost FROM ai_credit_ledger WHERE request_id=?', [result.id])
    assert.equal(ledger.length, 1)
    assert.equal(Number(ledger[0].points_delta), -.125)
    assert.equal(Number(ledger[0].sale_cny), .00125)
    assert.equal(ledger[0].vendor_cost.cny, .00075)
    await pricing.repository.setStatus(plan.id, 'disabled', organizationId)
    await seedBuiltinDoubao(pool, organizationId)
    assert.equal((await queryDoubao()).models.length, 0)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??', [database])
    await admin.end()
    await rm(workspace, { recursive: true, force: true })
  }
})
