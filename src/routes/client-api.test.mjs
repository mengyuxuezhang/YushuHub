import { requestLedgerSource } from '../services/credit-ledger-source.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

import { clientScopedCreditLedgerPage, dedupeClientModelCatalog, registerClientApiRoutes } from './client-api.mjs'
import { createModelProxyContextResolver } from '../services/model-proxy-context.mjs'
import { MembershipCardRepository } from '../repositories/membership-cards.mjs'
import { buildClientModelCatalog, readClientModelAccess, resolveClientChatModels } from '../services/client-model-catalog.mjs'

test('client catalog sends a single accessible default without moving it ahead of ordered models', () => {
  const models = [
    { id: 'first', modelType: 'text', configured: true, isDefault: true },
    { id: 'search', modelType: 'search', configured: true, isDefault: true },
    { id: 'chosen', modelType: 'text', configured: true, isClientDefault: true },
  ]
  const assertDefault = (items, expected) => {
    const catalog = resolveClientChatModels(items)
    assert.equal(catalog.defaultModelId, expected)
    assert.deepEqual(catalog.models.map(model => model.id), items.map(model => model.id))
    assert.deepEqual(catalog.models.filter(model => model.isDefault).map(model => model.id), [expected])
    assert.ok(catalog.models.every(model => !Object.hasOwn(model, 'isClientDefault')))
  }
  assertDefault(models, 'chosen')
  assertDefault(models.map(model => model.id === 'chosen' ? { ...model, configured: false } : model), 'first')
  assertDefault(models.filter(model => model.id !== 'chosen'), 'first')
})

function modelRow(id, modelId = id, extra = {}) {
  return { id, model_id: modelId, organization_id: 'org', model_type: 'text', configured: true, ...extra }
}

function projectModel(row) {
  return {
    id: row.model_id, name: row.model_id, modelType: row.model_type, configured: row.configured,
    isClientDefault: Boolean(row.preferred), isDefault: true, capabilities: ['vision'],
    pricing: { consumptionMultiplier: 0.8 },
  }
}

test('client catalog previews only configured upgradeable chat models, without granting access or changing defaults', async () => {
  const rows = [
    modelRow('broken', 'offline', { configured: false }),
    modelRow('other', 'private', { organization_id: 'other' }),
    modelRow('blocked', 'unlisted'),
    modelRow('first', 'premium', { preferred: true, secret: 'internal' }),
    modelRow('search', 'search', { model_type: 'search' }),
    modelRow('hidden-image', 'image', { model_type: 'image' }),
    modelRow('shadow', 'basic'),
    modelRow('basic-1', 'basic'),
    modelRow('basic-2', 'basic'),
    modelRow('hidden-broken', 'broken', { configured: false }),
    modelRow('last', 'advanced'),
    modelRow('duplicate', 'premium'),
  ]
  const access = { source: 'membership', allowedModelIds: new Set(['broken', 'search', 'basic-1', 'basic-2']) }
  const options = { organizationId: 'org', access, toClientModel: projectModel }
  const legacy = await buildClientModelCatalog(rows, options)
  const { modelCatalogHandler } = createRouteHarness({
    listClientModelCatalog: async (id, { includeMembershipLocked }) => {
      assert.equal(id, 'user-1')
      assert.equal(includeMembershipLocked, true)
      return buildClientModelCatalog(rows, {
        ...options,
        listUpgrades: async () => [
          { name: 'Plus', modelIds: new Set(['last', 'duplicate', 'hidden-image']) },
          { name: 'Pro', modelIds: new Set(['first', 'other', 'shadow', 'hidden-broken']) },
          { name: 'Pro', modelIds: new Set(['first']) },
        ],
      })
    },
  })
  const res = createResponse()
  await modelCatalogHandler({ clientUser: { id: 'user-1' } }, res)
  assert.equal(res.statusCode, 200)
  const { membershipLockedModels, ...data } = res.payload.data
  assert.deepEqual(data, dedupeClientModelCatalog(legacy))
  assert.equal(data.defaultModelId, 'basic')
  assert.deepEqual(data.models.map(model => model.id), ['offline', 'search', 'basic'])
  assert.deepEqual(data.searchModels.map(model => model.id), ['search'])
  assert.deepEqual(membershipLockedModels.map(({ id, position, membershipNames }) => [id, position, membershipNames]), [
    ['premium', 0, ['Plus', 'Pro']], ['advanced', 2, ['Plus']],
  ])
  for (const entry of membershipLockedModels) {
    assert.equal(entry.configured, false)
    assert.equal(entry.isDefault, false)
    assert.equal(entry.supportsVision, true)
    assert.equal(entry.pricing.consumptionMultiplier, 0.8)
    for (const field of ['isClientDefault', 'organization_id', 'secret', 'provider_model_id']) assert.ok(!(field in entry))
  }
})

test('only membership restrictions can advertise upgrades, including an all-locked catalog', async () => {
  const rows = [modelRow('basic'), modelRow('premium')]
  const options = { organizationId: 'org', toClientModel: projectModel, listUpgrades: () => assert.fail('unexpected storefront read') }
  const pool = {
    query: async (sql, params) => {
      assert.deepEqual(params, ['user'])
      assert.match(sql, /ai_end_user_model_access/)
      return [[{ provider_model_id: 'basic' }]]
    },
  }
  const explicit = await readClientModelAccess(pool, 'user')
  assert.deepEqual((await buildClientModelCatalog(rows, { ...options, access: explicit })).models.map(m => m.id), ['basic'])
  const unrestricted = await readClientModelAccess({ query: async () => [[]] }, 'user')
  assert.equal(unrestricted.allowedModelIds, null)
  assert.equal((await buildClientModelCatalog(rows, { ...options, access: unrestricted })).models.length, 2)
  const membership = await readClientModelAccess({
    query: async sql => sql.includes('ai_end_user_memberships') ? [[{ provider_model_id: 'image' }]] : [[]],
  }, 'user')
  assert.deepEqual(membership.allowedModelIds, new Set(['image']))
  const missingOrg = await buildClientModelCatalog(rows, { ...options, access: membership, organizationId: '' })
  assert.ok(!('membershipLockedModels' in missingOrg))
  const none = await buildClientModelCatalog(rows, { ...options, access: membership, listUpgrades: async () => [] })
  assert.ok(!('membershipLockedModels' in none))
  const all = await buildClientModelCatalog(rows, {
    ...options, access: membership, listUpgrades: async () => [{ name: 'All', modelIds: new Set() }],
  })
  assert.deepEqual(all.models, [])
  assert.equal(all.defaultModelId, '')
  assert.equal(all.configured, false)
  assert.deepEqual(all.membershipLockedModels.map(entry => entry.position), [0, 1])
})

test('an upgrade preview does not authorize a direct chat request or select a provider key', async () => {
  const user = { id: 'user', organizationId: 'org' }
  const pool = {
    query: async (sql) => {
      if (sql.includes('FROM ai_end_user_model_access')) return [[]]
      if (sql.includes('FROM ai_end_user_memberships')) return [[{ provider_model_id: 'basic' }]]
      if (sql.includes('FROM ai_provider_models')) return [[modelRow('locked', 'premium')]]
      assert.fail('A restricted model must be rejected before provider lookup')
    },
  }
  const access = await readClientModelAccess(pool, user.id)
  const catalog = await buildClientModelCatalog([modelRow('locked', 'premium')], {
    access, organizationId: 'org', toClientModel: projectModel,
    listUpgrades: async () => [{ name: 'Plus', modelIds: new Set(['locked']) }],
  })
  const resolve = createModelProxyContextResolver({
    db: () => pool, keyOwnerUserIdForEndUser: async () => 'owner', normalizeProviderModelType: value => value,
    allowedProviderModelIdSetForUser: async id => (await readClientModelAccess(pool, id)).allowedModelIds,
  })
  await assert.rejects(resolve(catalog.membershipLockedModels[0].id, user.id, 'text', { endUser: user }), /premium/)
})

test('membership model offers use the owner storefront and the first purchasable package', async () => {
  const repository = new MembershipCardRepository({
    query: async (sql, params) => {
      assert.deepEqual(params, ['owner', 'org', 'org'])
      assert.match(sql, /c.created_by = \? AND c.status = 'enabled' AND c.redeem_only = 0 AND c.system_builtin = 0/)
      assert.match(sql, /c.organization_id = \?/)
      assert.match(sql, /o.legacy_owner_user_id = c.created_by/)
      const card = (id, model, price) => ({ id, name: id, provider_model_id: model, packages_json: JSON.stringify([{ price }, { price: 1 }]) })
      return [[card('trial', null, 0), card('tiny', null, 0.001), card('plus', 'a', 1), card('plus', 'b', 1), card('all', null, 5)]]
    },
  })
  assert.deepEqual(await repository.listModelUpgrades('', 'org'), [])
  assert.deepEqual(await repository.listModelUpgrades('owner', ''), [])
  assert.deepEqual(await repository.listModelUpgrades('owner', 'org'), [
    { name: 'plus', modelIds: new Set(['a', 'b']) }, { name: 'all', modelIds: new Set() },
  ])
})

test('client ledger aggregate never exposes another account consumption total', () => {
  assert.deepEqual(clientScopedCreditLedgerPage({
    items: [{ id: 'registration-credit', changeType: 'recharge', pointsDelta: 50 }],
    total: 1,
    filteredConsumed: 0,
    totalConsumed: 282.229701,
  }), {
    items: [{ id: 'registration-credit', changeType: 'recharge', pointsDelta: 50 }],
    total: 1,
    filteredConsumed: 0,
    totalConsumed: 0,
  })
})

function createRouteHarness(overrides = {}) {
  const routes = new Map()
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)) },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)) },
  }
  const calls = { success: 0, failure: 0, deduct: 0, usageFailure: [] }
  const context = {
    provider: { id: 'provider-1', name: 'Provider', baseUrl: 'https://provider.example', timeoutMs: 30000 },
    model: { id: 'model-1', modelId: 'search-1', modelType: 'search' },
    key: { id: 'key-1', apiKey: 'secret' },
    pricingRule: { billingType: 'per_request' },
    endpointPath: '/search',
  }
  registerClientApiRoutes(app, {
    findEndUserById: async () => ({ id: 'user-1', creditBalance: 10 }),
    listClientModelCatalog: async () => ({ models: [], searchModels: [] }),
    resolveModelProxyContext: async () => context,
    deductCreditsForLocalUsage: async () => { calls.deduct += 1 },
    recordModelKeySuccess: async () => { calls.success += 1 },
    recordModelKeyFailure: async () => { calls.failure += 1 },
    recordModelKeyUsageFailure: async (...args) => { calls.usageFailure.push(args) },
    assertClientModelRequestAllowed: async (user) => {
      if (Number(user?.creditBalance || 0) <= 0) throw Object.assign(new Error('积分余额不足，请充值后重试'), { statusCode: 402, code: 'ADMIN_CREDITS_EXHAUSTED' })
    },
    ...overrides,
  })
  return {
    captchaHandler: routes.get('GET /api/client/auth/login-captcha'),
    loginHandler: routes.get('POST /api/client/auth/login'),
    handler: routes.get('POST /api/client/model/search'),
    chatHandler: routes.get('POST /api/client/model/v1/chat/completions'),
    imageHandler: routes.get('POST /api/client/images/generate'),
    modelCatalogHandler: routes.get('GET /api/client/model/models'),
    calls,
  }
}

test('client login cannot reach password verification without a valid captcha', async () => {
  const calls = []
  const { loginHandler } = createRouteHarness({
    loginProtection: {
      assertLoginAllowed: () => calls.push('allowed'),
      verifyCaptcha: () => { throw Object.assign(new Error('验证码无效'), { name: 'LoginProtectionError' }) },
      recordFailure: () => { calls.push('failure'); return 0 },
    },
    loginEndUser: async () => { calls.push('password'); return {} },
  })
  const res = createResponse()
  await loginHandler({ body: { username: 'target', password: 'guess' }, headers: {}, socket: {} }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(calls.includes('password'), false)
})

function createResponse() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    headersSent: false,
    destroyed: false,
    writable: true,
    writableEnded: false,
    once() {},
    removeListener() {},
    status(code) { this.statusCode = code; return this },
    setHeader(name, value) { this.headers[name] = value },
    json(payload) { this.payload = payload; this.headersSent = true; return this },
    send(payload) { this.payload = payload; this.headersSent = true; return this },
    write(payload) { this.payload = `${this.payload || ''}${String(payload)}`; this.headersSent = true; return true },
    end() { this.headersSent = true; this.writable = false; this.writableEnded = true },
  }
}

test('records one successful Key use after a completed provider request', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    code: 200,
    log_id: 'request-1',
    data: { webPages: { value: [{ name: 'Result', url: 'https://example.com' }] } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  const { handler, calls } = createRouteHarness()
  const res = createResponse()

  await handler({ clientUser: { id: 'user-1' }, body: { query: 'Agent' } }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.success, true)
  assert.deepEqual(calls, { success: 1, failure: 0, deduct: 1, usageFailure: [] })
})

test('records a failed Key use without incrementing success', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ message: 'rate limited' }), {
    status: 429,
    headers: { 'content-type': 'application/json' },
  }))
  const { handler, calls } = createRouteHarness()
  const res = createResponse()

  await handler({ clientUser: { id: 'user-1' }, body: { query: 'Agent' } }, res)

  assert.equal(res.statusCode, 429)
  assert.equal(res.payload.success, false)
  assert.equal(calls.success, 0)
  assert.equal(calls.failure, 1)
  assert.equal(calls.deduct, 0)
  assert.equal(calls.usageFailure.length, 1)
  assert.equal(calls.usageFailure[0][0], 'user-1')
  assert.match(calls.usageFailure[0][3], /HTTP 429.*rate limited/)
})

test('model search proceeds after the billing guard allows the request', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    code: 200,
    log_id: 'request-1',
    data: { webPages: { value: [] } },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  const { handler, calls } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 1 }),
    assertClientModelRequestAllowed: async () => ({ billingMode: 'personal', unlimited: false }),
  })
  const res = createResponse()

  await handler({ clientUser: { id: 'personal-user' }, body: { query: 'Agent' } }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.success, true)
  assert.deepEqual(calls, { success: 1, failure: 0, deduct: 1, usageFailure: [] })
})

test('personal chat starts and settles after billing approval', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    id: 'personal-chat-1',
    choices: [{ message: { role: 'assistant', content: 'ok' } }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }))
  const textContext = {
    provider: { id: 'provider-1', name: 'Provider', baseUrl: 'https://provider.example', timeoutMs: 30000 },
    model: { id: 'model-1', modelId: 'text-1', modelType: 'text' },
    key: { id: 'key-1', apiKey: 'secret' },
    pricingRule: { billingType: 'per_request' },
    endpointPath: '/chat/completions',
  }
  const { chatHandler, calls } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 1 }),
    assertClientModelRequestAllowed: async () => ({ billingMode: 'personal', unlimited: false }),
    resolveModelProxyContext: async () => textContext,
  })
  const res = createResponse()

  await chatHandler({
    clientUser: { id: 'personal-user' },
    body: { model: 'text-1', messages: [{ role: 'user', content: 'hello' }] },
    headers: {},
    once() {},
    removeListener() {},
    destroyed: false,
  }, res)

  assert.equal(res.statusCode, 200)
  assert.match(String(res.payload), /personal-chat-1/)
  assert.deepEqual(calls, { success: 1, failure: 0, deduct: 1, usageFailure: [] })
})

test('personal search still returns a stable 402 when credits are exhausted', async () => {
  const { handler, calls } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 0 }),
  })
  const res = createResponse()

  await handler({ clientUser: { id: 'personal-user' }, body: { query: 'Agent' } }, res)

  assert.equal(res.statusCode, 402)
  assert.equal(res.headers['X-Agent-Error-Code'], 'ADMIN_CREDITS_EXHAUSTED')
  assert.equal(res.payload.code, 'ADMIN_CREDITS_EXHAUSTED')
  assert.deepEqual(calls, { success: 0, failure: 0, deduct: 0, usageFailure: [] })
})

test('client model catalog returns one deterministic entry per model ID', async () => {
  const { modelCatalogHandler } = createRouteHarness({
    listClientModelCatalog: async () => ({
      models: [
        { id: 'duplicate', name: 'Incomplete', configured: true, contextWindow: 0 },
        { id: 'duplicate', name: 'Usable', configured: true, contextWindow: 100000 },
      ],
      searchModels: [
        { id: 'search-1', name: 'First', configured: false },
        { id: 'search-1', name: 'Configured', configured: true },
      ],
      defaultModelId: 'duplicate',
      configured: true,
      searchConfigured: true,
    }),
  })
  const res = createResponse()

  await modelCatalogHandler({ clientUser: { id: 'user-1' } }, res)

  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload.data.models, [
    { id: 'duplicate', name: 'Usable', configured: true, contextWindow: 100000 },
  ])
  assert.deepEqual(res.payload.data.searchModels, [
    { id: 'search-1', name: 'Configured', configured: true },
  ])
})

test('image generation route returns provider data after the billing guard allows it', async () => {
  const generateCalls = []
  const { imageHandler } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 10 }),
    assertClientModelRequestAllowed: async () => ({ billingMode: 'personal', unlimited: false }),
    generateImageForClient: async (userId, input) => {
      generateCalls.push({ userId, input })
      return {
        model: 'doubao-seedream-5-0-pro-260628',
        providerId: 'provider-1',
        providerName: 'Provider',
        images: [{ index: 0, url: 'https://example.com/a.jpeg', size: '2048x2048' }],
        usage: { generated_images: 1, output_tokens: 16384, total_tokens: 16384, image_sizes: ['2048x2048'] },
        requestId: 'img-1',
        billing: { billingType: 'per_image_resolution', tierCounts: { '2K': 1 }, generatedImages: 1, points: 10 },
      }
    },
  })
  const res = createResponse()

  await imageHandler({ clientUser: { id: 'personal-user' }, body: { prompt: 'a cat', size: '2K' } }, res)

  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.success, true)
  assert.equal(res.payload.data.images[0].size, '2048x2048')
  assert.equal(res.payload.data.billing.points, 10)
  assert.deepEqual(generateCalls, [{ userId: 'personal-user', input: { prompt: 'a cat', size: '2K' } }])
})

test('image generation route surfaces a stable 402 when credits are exhausted', async () => {
  const { imageHandler, calls } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 0 }),
  })
  const res = createResponse()

  await imageHandler({ clientUser: { id: 'personal-user' }, body: { prompt: 'a cat' } }, res)

  assert.equal(res.statusCode, 402)
  assert.equal(res.headers['X-Agent-Error-Code'], 'ADMIN_CREDITS_EXHAUSTED')
  assert.equal(res.payload.code, 'ADMIN_CREDITS_EXHAUSTED')
  assert.deepEqual(calls, { success: 0, failure: 0, deduct: 0, usageFailure: [] })
})

test('image generation route maps provider failures to 502 with provider message', async () => {
  const { imageHandler } = createRouteHarness({
    findEndUserById: async () => ({ id: 'personal-user', creditBalance: 10 }),
    assertClientModelRequestAllowed: async () => ({ billingMode: 'personal', unlimited: false }),
    generateImageForClient: async () => {
      throw Object.assign(new Error('upstream exploded'), { statusCode: 502 })
    },
  })
  const res = createResponse()

  await imageHandler({ clientUser: { id: 'personal-user' }, body: { prompt: 'a cat' } }, res)

  assert.equal(res.statusCode, 502)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.error, 'upstream exploded')
})


test('desktop proof challenges pass through unchanged and malformed input never damages a provider Key', async (t) => {
 const nonce = 'a'.repeat(43), hash = 'b'.repeat(64)
 let fetched = 0, resolved = 0
 t.mock.method(globalThis, 'fetch', async (_url, options) => {
  fetched++; assert.equal(options.headers['x-okpa-proof-nonce'], nonce); assert.equal(options.headers['x-okpa-request-hash'], hash)
  return Response.json({ id: 'test', choices: [], usage: { prompt_tokens: 1 }, okpa_proof: 'signed-fixture' })
 })
 const { chatHandler, calls } = createRouteHarness({ resolveModelProxyContext: async () => { resolved++; return { provider: { id:'provider',name:'Test',baseUrl:'https://api.example/v1' }, model:{ modelType:'text',modelId:'text' }, key:{ id:'key',apiKey:'fixture-key' }, pricingRule:{} } } })
 const valid = createResponse(); await chatHandler({ headers:{'x-okpa-proof-nonce':nonce,'x-okpa-request-hash':hash},body:{model:'text'},clientUser:{id:'user-1',creditBalance:10},once(){},removeListener(){} },valid)
 assert.equal(valid.statusCode,200); assert.equal(JSON.parse(valid.payload).okpa_proof,'signed-fixture');assert.equal(calls.deduct,1)
 const invalid = createResponse();await chatHandler({headers:{'x-okpa-proof-nonce':'invalid'},body:{model:'text'},clientUser:{id:'user-1'}},invalid)
 assert.equal(invalid.statusCode,400);assert.equal(fetched,1);assert.equal(resolved,1);assert.equal(calls.failure,0)
})

test('per-user overload rejects before upstream work without damaging Keys or charging', async(t)=>{
  let release
  const gate=new Promise(r=>{release=r});let upstreamCalls=0
  t.mock.method(globalThis,'fetch',async()=>{upstreamCalls++;await gate;return Response.json({usage:{total_tokens:1}})})
  const {chatHandler,calls}=createRouteHarness({resolveModelProxyContext:async()=>({provider:{id:'test-limit-p',baseUrl:'https://provider.example'},model:{modelId:'text',modelType:'text'},key:{id:'key',apiKey:'synthetic'},pricingRule:{}})})
  const request=()=>({headers:{},body:{model:'text'},clientUser:{id:'test-limit-user',creditBalance:100},once(){},removeListener(){}})
  const pending=Array.from({length:8},()=>chatHandler(request(),createResponse()))
  try {
    await new Promise(r=>setImmediate(r))
    const rejected=createResponse();await chatHandler(request(),rejected)
    assert.equal(rejected.statusCode,429);assert.equal(rejected.headers['Retry-After'],'1')
    assert.equal(upstreamCalls,8);assert.equal(calls.failure,0);assert.equal(calls.deduct,0)
  } finally { release();await Promise.all(pending) }
  assert.equal(calls.deduct,8)
})

test('client catalog maps chat capability flags and preserves explicit and legacy settings', async () => {
  const { modelCatalogHandler } = createRouteHarness({
    listClientModelCatalog: async () => ({ models: [
      { id: 'chat', modelType: 'text', capabilities: ['text', 'Image Understanding', 'tool_calls'], reasoning: { enabled: true } },
      { id: 'text', modelType: 'text', capabilities: ['text'] },
      { id: 'explicit', modelType: 'text', capabilities: ['vision'], supportsVision: false },
      { id: 'legacy', modelType: 'text', capabilities: [] },
      { id: 'image', modelType: 'image', capabilities: ['image_generation'] },
    ] }),
  })
  const res = createResponse()
  await modelCatalogHandler({ clientUser: { id: 'user-1' } }, res)
  const [chat, text, explicit, legacy, image] = res.payload.data.models
  assert.deepEqual([chat.supportsVision, chat.supportsTools, chat.supportsReasoning], [true, true, true])
  assert.deepEqual([text.supportsVision, text.supportsTools, text.supportsReasoning], [false, false, false])
  assert.equal(explicit.supportsVision, false)
  assert.equal(legacy.supportsTools, undefined)
  assert.equal(image.supportsVision, undefined)
})

test('ledger source accepts client platforms and the old desktop header without guessing mobile', () => {
  assert.equal(requestLedgerSource({'x-agent-client-platform': 'android'}), 'android')
  assert.equal(requestLedgerSource({'x-agent-client-platform': 'desktop'}), 'desktop')
  assert.equal(requestLedgerSource({'x-agent-session-id': 'legacy-desktop'}), 'desktop')
  assert.equal(requestLedgerSource({'x-agent-client-platform': 'admin', 'x-agent-session-id': 'test'}), 'unknown')
  assert.equal(requestLedgerSource({}), 'unknown')
})

test('persists request source for search success and failure independently of usage', async (t) => {
  const deducted = []
  const { handler, calls } = createRouteHarness({
    deductCreditsForLocalUsage: async (...args) => deducted.push(args.at(-1)),
  })
  const provider = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 200, data: {} }))
  const req = { clientUser: { id: 'user-1' }, body: { query: 'Agent' } }
  await handler({ ...req, headers: { 'x-agent-client-platform': 'android' } }, createResponse())
  provider.mock.mockImplementation(async () => Response.json({ message: 'unavailable' }, { status: 503 }))
  await handler({ ...req, headers: { 'x-agent-session-id': 'previous-desktop-client' } }, createResponse())
  assert.equal(deducted[0].clientSource, 'android')
  assert.equal(calls.usageFailure[0].at(-1), 'desktop')
})
