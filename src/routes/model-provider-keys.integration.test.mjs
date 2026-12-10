import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { OKPA_TEXT_PROVIDER_ID } from '../services/authorization/fixed-provider.mjs'
import { ModelCredentialVault } from '../services/model-credentials.mjs'
import { saveModelProviderKey } from '../services/model-provider-keys.mjs'
import { assertModelServiceRecordInScope } from '../services/model-service-scope.mjs'
import { registerModelServiceRoutes } from './model-service.mjs'

const databaseUrl = process.env.TEST_MODEL_KEYS_MYSQL_URL

test('the Key pool ignores a capability still bound to the previous provider', { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl)
  assert.equal(url.hostname, '127.0.0.1')
  const admin = await mysql.createConnection(url.href)
  const database = 'test_model_keys_' + randomUUID().replaceAll('-', '')
  const temp = await mkdtemp(path.join(tmpdir(), 'model-keys-'))
  let pool, server
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [database])
    pool = await initDatabase({
      dbHost: url.hostname, dbPort: Number(url.port), dbUser: url.username, dbPassword: url.password, dbName: database,
      adminUser: 'fixture', adminPassword: 'fixture', safeUsername: value => value, hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://updates.example.test',
      defaultPlatformSettings: { systemName: 'Fixture', systemSubtitle: 'Fixture', loginTitle: 'Fixture', loginSubtitle: 'Fixture', primaryColor: '#123456', logoText: 'Fixture' },
      seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
    })
    const [[org]] = await pool.query('SELECT id, legacy_owner_user_id FROM ai_organizations LIMIT 1')
    const provider = { id: OKPA_TEXT_PROVIDER_ID, organizationId: org.id }
    const actor = { id: org.legacy_owner_user_id, role: 'admin', organizationContext: { organizationId: org.id } }
    await pool.query(`INSERT INTO ai_model_providers (id, name, protocol, base_url, organization_id) VALUES
      (?, 'OKPA API', 'openai-compatible', 'https://okpa.example.test', ?),
      ('old-provider', 'Old provider', 'openai-compatible', 'https://old.example.test', ?)`, [provider.id, org.id, org.id])
    await pool.query(`INSERT INTO ai_model_upstream_accounts (id, organization_id, owner_user_id, provider_id, name) VALUES
      ('old-account', ?, ?, 'old-provider', 'Old account'),
      ('okpa-account', ?, ?, ?, 'OKPA account')`, [org.id, actor.id, org.id, actor.id, provider.id])
    await pool.query(`INSERT INTO ai_provider_models (id, provider_id, model_id, display_name, organization_id)
      VALUES ('chat-model', ?, 'chat-model', 'Chat Model', ?)`, [provider.id, org.id])
    await pool.query(`INSERT INTO ai_model_task_capabilities (id, organization_id, provider_model_id, task_type, protocol_adapter, upstream_account_id)
      VALUES ('chat-capability', ?, 'chat-model', 'chat', 'openai.chat_text', 'old-account')`, [org.id])
    await pool.query(`INSERT INTO ai_model_provider_keys (id, owner_user_id, organization_id, provider_id, upstream_account_id, api_key) VALUES
      ('stale-key', ?, ?, ?, 'old-account', ''),
      ('existing-key', ?, ?, ?, 'okpa-account', '')`, [actor.id, org.id, provider.id, actor.id, org.id, provider.id])

    const vault = new ModelCredentialVault(path.join(temp, 'vault.key'))
    const deps = { db: () => pool, findModelProviderById: async () => provider, assertModelServiceRecordInScope,
      voiceCredentialVault: vault, normalizeRecordStatus: () => 'enabled', normalizePositiveInt: () => 1, previewSecret: () => 'sk-…' }
    setAuthDependencies({ getUserBySession: async () => actor, getEffectivePermissionKeys: async () => ['model_keys.manage'] })
    const app = express()
    app.use(express.json())
    registerModelServiceRoutes(app, { saveModelProviderKey: (...args) => saveModelProviderKey(deps, ...args) })
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const endpoint = `http://127.0.0.1:${server.address().port}/api/model-providers/${provider.id}/keys`
    const apiKey = 'sk-fictional-key-for-local-regression'
    const save = () => fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey }) })
    const response = await save()
    const payload = await response.json()
    assert.equal(response.status, 200, payload.error)
    assert.equal(payload.data.upstreamAccountId, 'okpa-account')
    const [[saved]] = await pool.query('SELECT upstream_account_id, api_key, secret_ciphertext FROM ai_model_provider_keys WHERE id=?', [payload.data.id])
    assert.equal(saved.api_key, '')
    assert.equal(await vault.unseal(saved.secret_ciphertext, saved.upstream_account_id), apiKey)

    await pool.query("UPDATE ai_model_upstream_accounts SET status='disabled' WHERE id='okpa-account'")
    assert.equal((await save()).status, 400)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??', [database])
    await admin.end()
    await rm(temp, { recursive: true, force: true })
  }
})
