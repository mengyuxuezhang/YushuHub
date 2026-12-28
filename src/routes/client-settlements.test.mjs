import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { readSettlements } from '../repositories/client-settlements.mjs'
import test from 'node:test'
import { setPool } from '../db/pool.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { registerClientApiRoutes } from './client-api.mjs'

test('登录用户按原编号查账，限制批量与租户，只投影消费、语音和用量', async t => {
  const id = randomUUID(), transactionId = randomUUID()
  let taskStatus = 'running', rows = []
  const user = { id: 'member', organizationId: 'tenant', status: 'enabled' }
  setAuthDependencies({ getEndUserByToken: async () => user })
  setPool({ query: async (sql, params) => {
    assert.match(sql, /user_id=\? AND organization_id=\?/)
    assert.deepEqual(params.slice(0, 2), ['member', 'tenant'])
    if (sql.includes('ai_voice_operations')) {
      assert.match(sql, /operation_type='synthesize' AND idempotency_key=\?/)
      assert.equal(params[2], id)
      return [[{ id: transactionId, status: taskStatus, points_settled: taskStatus === 'succeeded' ? '0.010002' : '0' }]]
    }
    assert.match(sql, /client_request_id IN \(\?\)/)
    assert.deepEqual(params[2], [id])
    return [rows]
  } })
  const app = express()
  app.use(express.json())
  registerClientApiRoutes(app, {})
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.close(); setPool(null) })
  await once(server, 'listening')
  const call = (kind, requestIds, auth = true) => fetch('http://127.0.0.1:' + server.address().port + '/api/client/credits/settlements',
    { method: 'POST', headers: { 'content-type': 'application/json', ...(auth && { authorization: 'Bearer fixture' }) },
      body: JSON.stringify({ kind, requestIds }) })
  const items = async (kind = 'model') => (await (await call(kind, kind === 'model' ? [id, id] : [id])).json()).data.items
  assert.equal((await call('model', [id], false)).status, 401)
  for (const ids of [[], ['bad'], Array(129).fill(id)]) assert.equal((await call('model', ids)).status, 400)
  assert.deepEqual(await items(), [])
  rows = [{ client_request_id: id, id: transactionId, points_delta: '-0.000001', deduct_status: 'succeeded',
    prompt_tokens: 2, completion_tokens: 5, total_tokens: 7, note: 'private', raw_usage_json: 'private' }]
  assert.deepEqual(await items(), [{ requestId: id, transactionId, status: 'settled', chargedPoints: 0.000001,
    inputTokens: 2, outputTokens: 5, totalTokens: 7 }])
  rows[0].points_delta = 0
  assert.equal((await items())[0].status, 'free')
  rows[0].deduct_status = 'missing_usage'
  assert.equal((await items())[0].status, 'not_charged')
  assert.deepEqual(await items('voice'), [])
  taskStatus = 'succeeded'
  assert.deepEqual(await items('voice'), [{ requestId: id, transactionId, chargedPoints: 0.010002, status: 'settled' }])
  taskStatus = 'failed'
  assert.equal((await items('voice'))[0].status, 'refunded')
})

const databaseUrl = process.env.TEST_SETTLEMENT_MYSQL_URL
test('旧账本升级保留上游编号，按用户和组织隔离相同的客户端编号', { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl)
  const admin = await mysql.createConnection(url.href)
  const name = 'test_settlement_' + randomUUID().replaceAll('-', '')
  let pool
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name])
    const options = {
      dbName: name, dbHost: url.hostname, dbPort: Number(url.port), dbUser: url.username, dbPassword: url.password,
      adminUser: 'fixture', adminPassword: 'fixture', safeUsername: value => value, hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://example.invalid',
      defaultPlatformSettings: { systemName: 'test', systemSubtitle: 'test', loginTitle: 'test', loginSubtitle: 'test', primaryColor: '#123456', logoText: 'test' },
      seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
      setPool: p => { pool = p },
    }
    await initDatabase(options)
    const [[org]] = await pool.query('SELECT id FROM ai_organizations LIMIT 1')
    await pool.query(`INSERT INTO ai_end_users (id,organization_id,username,display_name,password_hash)
      VALUES ('alice',?,'alice','甲','x'),('bob',?,'bob','乙','x')`, [org.id, org.id])
    await pool.query('ALTER TABLE ai_credit_ledger DROP INDEX idx_ledger_client_request, DROP COLUMN client_request_id')
    await pool.query(`INSERT INTO ai_credit_ledger (id,user_id,organization_id,change_type,points_delta,balance_after,request_id)
      VALUES ('legacy','alice',?,'consume',-1,10,'provider')`, [org.id])
    await pool.end()
    pool = null
    await initDatabase(options)
    const [[old]] = await pool.query("SELECT request_id,client_request_id FROM ai_credit_ledger WHERE id='legacy'")
    assert.equal(old.request_id, 'provider')
    assert.equal(old.client_request_id, null)
    const requestId = randomUUID()
    const user = { id: 'alice', organizationId: org.id }
    for (const [member, organization, points] of [['bob', org.id, -8], ['alice', 'foreign', -5], ['alice', org.id, -0.025601]]) {
      await pool.query(`INSERT INTO ai_credit_ledger
        (id,user_id,organization_id,change_type,points_delta,balance_after,request_id,client_request_id,deduct_status)
        VALUES (?,?,?,'consume',?,10,'provider',?,'succeeded')`, [randomUUID(), member, organization, points, requestId])
    }
    const lookup = kind => readSettlements(pool, user, { kind, requestIds: [requestId, randomUUID()] })
    const { items } = await lookup('model')
    assert.equal(items.length, 1)
    assert.equal(items[0].chargedPoints, 0.025601)
    const taskId = randomUUID()
    await pool.query(`INSERT INTO ai_voice_operations
      (id,organization_id,user_id,operation_type,idempotency_key,input_fingerprint,status,points_settled)
      VALUES (?,?,'alice','synthesize',?,?,'succeeded',0.001234)`, [taskId, org.id, requestId, 'x'.repeat(64)])
    assert.deepEqual((await lookup('voice')).items, [{ requestId, transactionId: taskId, chargedPoints: 0.001234, status: 'settled' }])
  } finally {
    if (pool) await pool.end()
    await admin.query('DROP DATABASE IF EXISTS ??', [name])
    await admin.end()
  }
})
