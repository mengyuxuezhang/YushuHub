import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import mysql from 'mysql2/promise'
import { setPool } from '../db/pool.mjs'
import { initDatabase } from '../db/schema.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { registerMembershipRoutes } from './memberships.mjs'

const databaseUrl = process.env.TEST_MEMBERSHIPS_MYSQL_URL

test('membership choices and writes require current, callable models for the card owner', { skip: !databaseUrl }, async t => {
  const url = new URL(databaseUrl)
  assert.equal(url.hostname, '127.0.0.1')
  const admin = await mysql.createConnection(url.href)
  const name = 'test_memberships_' + randomUUID().replaceAll('-', '')
  let pool, server
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??', [name])
    await admin.end()
  })
  await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name])
  pool = await initDatabase({
    dbHost: url.hostname, dbPort: Number(url.port), dbUser: url.username, dbPassword: url.password, dbName: name, setPool,
    adminUser: 'fixture', adminPassword: 'fixture', safeUsername: value => value, hashPassword: () => 'fixture',
    publicUpdateBaseUrl: 'https://example.invalid',
    defaultPlatformSettings: { systemName: 'Test', systemSubtitle: 'Test', loginTitle: 'Test', loginSubtitle: 'Test', primaryColor: '#123456', logoText: 'Test' },
    seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
  })
  const organizationContext = { organizationId: 'org', legacyOwnerUserId: 'owner' }
  setAuthDependencies({
    getUserBySession: async () => ({ id: 'employee', organizationContext }),
    getEffectivePermissionKeys: async () => ['memberships.manage'],
  })
  let license = null
  const app = express()
  app.use(express.json())
  registerMembershipRoutes(app, { getSupplierLicense: async () => license })
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const cards = `http://127.0.0.1:${server.address().port}/api/membership-cards`
  const options = async () => {
    const result = await (await fetch(cards + '/model-options')).json()
    assert.equal(result.success, true, result.error)
    for (const row of result.data) {
      assert.deepEqual(Object.keys(row).sort(), ['displayName', 'id', 'modelId', 'modelType', 'providerId', 'providerName', 'providerStatus', 'status'])
    }
    return result.data.map(row => row.id)
  }
  const save = modelIds => fetch(cards, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'vip', name: 'VIP', modelIds }) })

  await pool.query(`INSERT INTO ai_model_providers (id,name,organization_id,base_url) VALUES
    ('p','Provider','org','https://example.invalid'), ('other','Other','org2','https://example.invalid')`)
  await pool.query(`INSERT INTO ai_provider_models (id,provider_id,model_id,display_name,organization_id,sort_order) VALUES
    ('legacy','p','chat','Chat','org',1), ('plan','p','new','New','org',2),
    ('unpriced','p','free','Free','org',3), ('foreign','other','outside','Outside','org2',4)`)
  await pool.query(`INSERT INTO ai_model_pricing_rules (id,provider_id,provider_model_id,organization_id) VALUES
    ('r','p','legacy','org'), ('r2','other','foreign','org2')`)
  await pool.query(`INSERT INTO ai_model_task_capabilities (id,organization_id,provider_model_id,task_type,protocol_adapter)
    VALUES ('cap','org','plan','chat','openai.chat_text')`)
  await pool.query(`INSERT INTO ai_model_pricing_plans (id,organization_id,provider_model_id,capability_id,task_type,status)
    VALUES ('price','org','plan','cap','chat','enabled')`)
  await pool.query("INSERT INTO ai_model_pricing_components (id,plan_id,meter_code) VALUES ('component','price','request')")
  await pool.query(`INSERT INTO ai_model_provider_keys (id,owner_user_id,organization_id,provider_id,api_key,provider_model_id) VALUES
    ('wrong-owner','employee','org','p','fixture',''), ('foreign-key','owner','org2','other','fixture',''),
    ('scoped','owner','org','p','fixture','legacy'), ('blank','owner','org','p','','')`)
  assert.deepEqual(await options(), ['legacy'])
  await pool.query("INSERT INTO ai_model_upstream_accounts (id,organization_id,provider_id,name) VALUES ('account','org','p','Test')")
  await pool.query(`UPDATE ai_model_provider_keys SET provider_model_id='', api_key='',
    secret_ciphertext='fixture', upstream_account_id='account' WHERE id='scoped'`)
  assert.deepEqual(await options(), ['legacy', 'plan'])
  assert.equal((await save(['legacy', 'plan'])).status, 200)
  assert.equal((await save(['legacy'])).status, 200)
  for (const id of ['foreign', 'unpriced', 'missing']) assert.equal((await save([id])).status, 409)
  for (const [change, restore] of [
    ["UPDATE ai_model_task_capabilities SET status='disabled'", "UPDATE ai_model_task_capabilities SET status='enabled'"],
    ["UPDATE ai_model_task_capabilities SET task_type='web_search'", "UPDATE ai_model_task_capabilities SET task_type='chat'"],
    ["UPDATE ai_model_pricing_plans SET status='disabled'", "UPDATE ai_model_pricing_plans SET status='enabled'"],
    ["UPDATE ai_model_pricing_plans SET effective_at=NOW()+INTERVAL 1 DAY", 'UPDATE ai_model_pricing_plans SET effective_at=NULL'],
    ["UPDATE ai_model_pricing_components SET status='disabled'", "UPDATE ai_model_pricing_components SET status='enabled'"],
    ["UPDATE ai_provider_models SET status='disabled' WHERE id='plan'", "UPDATE ai_provider_models SET status='enabled' WHERE id='plan'"],
    ["UPDATE ai_provider_models SET archived_at=NOW() WHERE id='plan'", "UPDATE ai_provider_models SET archived_at=NULL WHERE id='plan'"],
    ["UPDATE ai_provider_models SET endpoint_path='broken' WHERE id='plan'", "UPDATE ai_provider_models SET endpoint_path='' WHERE id='plan'"],
  ]) {
    await pool.query(change)
    assert.deepEqual(await options(), ['legacy'], change)
    assert.equal((await save(['legacy', 'plan'])).status, 409, change)
    await pool.query(restore)
  }
  const result = await (await fetch(cards)).json()
  assert.deepEqual(result.data.find(card => card.id === 'vip').allowedModelIds, ['legacy'])
  license = { source: 'license-center', modelMode: 'fixed', status: 'enabled', verified: true }
  assert.deepEqual(await options(), [])
  license = null
  await pool.query("UPDATE ai_model_providers SET status='disabled' WHERE id='p'")
  assert.deepEqual(await options(), [])
  await pool.query("UPDATE ai_model_providers SET status='enabled' WHERE id='p'")
  await pool.query("UPDATE ai_model_upstream_accounts SET status='disabled' WHERE id='account'")
  assert.deepEqual(await options(), [])
  await pool.query("UPDATE ai_model_upstream_accounts SET status='enabled' WHERE id='account'")
  assert.deepEqual(await options(), ['legacy', 'plan'])
  await pool.query("UPDATE ai_model_provider_keys SET status='disabled' WHERE id='scoped'")
  assert.deepEqual(await options(), [])
  assert.equal((await save(['legacy'])).status, 409)
  assert.deepEqual((await (await save([])).json()).data.allowedModelIds, [])
})
