import assert from 'node:assert/strict'
import test from 'node:test'
import { BUILTIN_PROTOCOLS, ProtocolManifestRegistry } from './model-invoke/protocol-manifest.mjs'
import { normalizePricingPlan, tokenUsageEvents, quotePricing, usageEvent } from './compound-pricing.mjs'
import { imageTokenEvents } from './image-task-billing.mjs'
import { billableSpeechCharacters, imageUsageEvents, voicePreviewReservation } from './media-billing.mjs'

// Fixed examples for consumers that use only the service modules. No server, credentials or network.
test('协议登记对外提供一致的任务、执行器及相对路径', () => {
  const registry = new ProtocolManifestRegistry(BUILTIN_PROTOCOLS)
  for (const [id, task, executor, submit] of [
    ['openai.chat_text', 'chat', 'stream', '/chat/completions'],
    ['openai.images', 'image_generation', 'sync', '/images/generations'],
    ['openai.images', 'image_edit', 'sync', '/images/edits'],
    ['doubao.tts3', 'speech_synthesis', 'stream', '/api/v3/text-to-speech/{voice_id}/streaming'],
    ['minimax.t2a', 'speech_synthesis', 'sync', '/v1/t2a_v2'],
    ['likeadmin.tts', 'speech_synthesis', 'sync', '/api/v1/apps/voice_tts/tts'],
    ['likeadmin.image_human', 'video_generation', 'async_job', '/api/v1/apps/image_human/submit'],
  ]) {
    const descriptor = registry.resolve(id, task)
    assert.equal(descriptor.executor, executor)
    const endpoint = descriptor.endpoints.find(row => row.taskType === task && row.field === 'submit')
    assert.deepEqual(endpoint, { taskType: task, field: 'submit', method: 'POST', template: submit })
  }
  const video = registry.resolve('likeadmin.image_human', 'video_generation')
  assert.equal(video.endpoints.find(row => row.field === 'poll')?.template, '/api/v1/apps/image_human/query')
  assert.throws(() => registry.resolve('likeadmin.tts', 'chat'), /不支持任务/)
})

const prices = [
  { meter: 'input_tokens', unitSize: 1_000_000, salePoints: 10, costAmount: 2 },
  { meter: 'output_tokens', unitSize: 1_000_000, salePoints: 50, costAmount: 9 },
  { meter: 'cached_tokens', unitSize: 1_000_000, salePoints: 3, costAmount: 1 },
]

test('同一份输入、输出及缓存明细在文本和图像任务上得到相同报价', () => {
  const text = normalizePricingPlan({ taskType: 'chat', components: prices })
  const image = normalizePricingPlan({ taskType: 'image_generation', components: prices })
  const usage = { input_tokens: 1000, output_tokens: 200, input_tokens_details: { cached_tokens: 250 } }
  const events = [
    tokenUsageEvents(text, usage).events,
    imageTokenEvents(image, usage),
  ]
  for (const [index, plan] of [text, image].entries()) {
    const quote = quotePricing(plan, events[index])
    assert.equal(quote.points, 0.01825)
    assert.equal(quote.costCny, 0.00355)
    assert.deepEqual(Object.fromEntries(quote.lines.map(row => [row.meter, row.quantity])),
      { input_tokens: 750, output_tokens: 200, cached_tokens: 250 })
  }
  assert.throws(() => imageTokenEvents(image, { ...usage, total_tokens: 1201 }), { code: 'IMAGE_TASK_PRICING_REQUIRED' })
})

test('无独立缓存价时输入只计一次，停用方案不可报价', () => {
  const plan = { taskType: 'chat', components: prices.slice(0, 2) }
  const { events } = tokenUsageEvents(plan, { prompt_tokens: 125, prompt_cache_hit_tokens: 80, completion_tokens: 1 })
  const quote = quotePricing(plan, events)
  assert.equal(quote.points, 0.0013)
  assert.equal(quote.costCny, 0.000259)
  assert.throws(() => quotePricing({ ...plan, status: 'disabled' }, events), /未启用/)
})

test('图片按实际输出档位计费，参考图片不计入输出张数', () => {
  const plan = { taskType: 'image_generation', components: [
    { meter: 'image', dimensions: { resolution: '1K' }, salePoints: 4, costAmount: 0.1 },
    { meter: 'image', dimensions: { resolution: '2K' }, salePoints: 8, costAmount: 0.3 },
  ] }
  const quote = quotePricing(plan, imageUsageEvents({ image_sizes: ['1024x1024', '2K'], input_images: 3 }))
  assert.equal(quote.points, 12)
  assert.equal(quote.costCny, 0.4)
  assert.equal(quote.lines.length, 2)
})

test('语音字符按实际量结算，预留上限不替代结算用量', () => {
  const sample = '示例A🎧'
  const quantity = billableSpeechCharacters(sample)
  assert.equal(quantity, 6)
  const plan = { taskType: 'speech_synthesis', components: [
    { meter: 'billable_characters', unitSize: 1000, salePoints: 3, costAmount: 0.5 },
  ] }
  const quote = quotePricing(plan, [usageEvent('billable_characters', quantity)])
  assert.equal(voicePreviewReservation(sample, 3), 0.024)
  assert.equal(quote.points, 0.018)
  assert.equal(quote.costCny, 0.003)
})
