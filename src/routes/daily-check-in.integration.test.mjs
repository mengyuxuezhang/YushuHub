import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import express from 'express'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { setPool } from '../db/pool.mjs'
import { setAuthDependencies } from '../middleware/auth.mjs'
import { registerDailyCheckInRoutes } from './daily-check-in.mjs'

const databaseUrl = process.env.TEST_DAILY_CHECK_IN_MYSQL_URL

test('daily check-in is organization-scoped and atomically grants at most once per account and Beijing day', { skip: !databaseUrl }, async () => {
  const url = new URL(databaseUrl)
  const database = await mysql.createConnection(url.href)
  const name = 'test_daily_check_in_' + randomUUID().replaceAll('-', '')
  let pool
  let server
  try {
    await database.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name])
    await initDatabase({
      dbName: name,
      dbHost: url.hostname,
      dbPort: Number(url.port),
      dbUser: url.username,
      dbPassword: url.password,
      adminUser: 'fixture',
      adminPassword: 'fixture',
      safeUsername: value => value,
      hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://example.invalid',
      defaultPlatformSettings: { systemName: 'fixture', systemSubtitle: 'fixture', loginTitle: 'fixture', loginSubtitle: 'fixture', primaryColor: '#123456', logoText: 'fixture' },
      seedDefaultRoleTemplates: async () => {},
      seedDefaultModelProviderData: async () => {},
      setPool(value) { pool = value; setPool(value) },
    })
    for (const id of ['team-a', 'team-b']) {
      await pool.query('INSERT INTO ai_organizations (id, name, root_organization_id, runtime_owner_organization_id, external_id) VALUES (?, ?, ?, ?, ?)', [id, id, id, id, id])
    }
    await pool.query(`INSERT INTO ai_end_users (id, organization_id, username, display_name, password_hash, credit_balance)
      VALUES ('alice', 'team-a', 'alice', 'Alice', 'fixture', 10.125), ('bob', 'team-b', 'bob', 'Bob', 'fixture', 20), ('carol', 'team-a', 'carol', 'Carol', 'fixture', 0)`)
    setAuthDependencies({
      getUserBySession: async req => {
        const id = req.get('x-fixture-admin')
        if (!id) return null
        return { id, organizationContext: { organizationId: id === 'admin-b' ? 'team-b' : 'team-a' } }
      },
      getEffectivePermissionKeys: async user => user.id.startsWith('admin-') ? ['credits.manage'] : [],
      getEndUserByToken: async id => {
        const [[row]] = await pool.query('SELECT id, status, organization_id AS organizationId FROM ai_end_users WHERE id = ?', [id])
        return row
      },
    })
    const app = express()
    app.use(express.json())
    registerDailyCheckInRoutes(app)
    app.use((_err, _req, res, _next) => res.sendStatus(500))
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
    const settings = '/api/daily-check-in/settings'
    const status = '/api/client/credits/daily-check-in'
    async function request(path, { admin, client, method = 'GET', body } = {}) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method,
        headers: {
          ...(admin ? { 'x-fixture-admin': admin } : {}),
          ...(client ? { authorization: `Bearer ${client}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: response.status, data: response.ok ? (await response.json()).data : undefined }
    }

    assert.equal((await request(status)).status, 401)
    assert.equal((await request(settings, { admin: 'employee' })).status, 403)
    assert.equal((await request(settings, { admin: 'admin-a', method: 'POST', body: { enabled: true, rewardPoints: 1.5 } })).status, 400)
    assert.equal((await request(status, { client: 'alice' })).data.enabled, false)
    const set = (enabled, rewardPoints) => request(settings, { admin: 'admin-a', method: 'POST', body: { enabled, rewardPoints, organizationId: 'team-b' } })
    assert.equal((await set(true, 75)).status, 200)
    assert.equal((await request(settings, { admin: 'admin-b' })).data.enabled, false)
    assert.equal((await request(status, { client: 'bob', method: 'POST' })).data.outcome, 'disabled')
    const before = (await request(status, { client: 'alice' })).data
    assert.equal(before.rewardPoints, 75)
    assert.equal(before.claimed, false)
    assert.equal(new Date(before.resetsAt).getUTCHours(), 16)

    // Force the ledger write to fail and confirm the points and claim are both rolled back.
    await pool.query("CREATE TRIGGER fixture_fail_ledger BEFORE INSERT ON ai_credit_ledger FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'")
    const claim = () => request(status, { client: 'alice', method: 'POST', body: { userId: 'bob', rewardPoints: 10000 } })
    assert.equal((await claim()).status, 500)
    assert.equal((await request(status, { client: 'alice' })).data.claimed, false)
    await pool.query('DROP TRIGGER fixture_fail_ledger')

    const [duplicates, anotherUser] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, claim)),
      request(status, { client: 'carol', method: 'POST' }),
    ])
    const results = duplicates.map(result => result.data)
    assert.equal(anotherUser.data.outcome, 'granted')
    assert.equal(anotherUser.data.balance, 75)
    assert.equal(results.filter(result => result.outcome === 'granted').length, 1)
    assert.equal(results.filter(result => result.outcome === 'already_claimed').length, 5)
    assert.ok(results.every(result => result.balance === 85.125 && result.state.claimed))
    await set(false, 80)
    assert.equal((await claim()).data.outcome, 'disabled')
    await set(true, 80)
    assert.equal((await claim()).data.outcome, 'already_claimed')
    const [[ledger]] = await pool.query("SELECT COUNT(*) AS count, SUM(points_delta) AS points FROM ai_credit_ledger WHERE user_id = 'alice' AND change_type = 'daily_check_in'")
    assert.equal(Number(ledger.count), 1)
    assert.equal(Number(ledger.points), 75)
    await pool.query("UPDATE ai_daily_check_in_claims SET claim_date = DATE_SUB(claim_date, INTERVAL 1 DAY) WHERE user_id = 'alice'")
    const next = (await claim()).data
    assert.equal(next.outcome, 'granted')
    assert.equal(next.awardedPoints, 80)
    assert.equal(next.balance, 165.125)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    await pool?.end()
    await database.query('DROP DATABASE IF EXISTS ??', [name])
    await database.end()
  }
})
