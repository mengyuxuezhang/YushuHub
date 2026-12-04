import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { buildStatusColumns } from '../services/build-status-view.mjs'
import { readProjectBuildSummaries } from './project-build-summaries.mjs'

const mysqlUrl = process.env.PROJECT_BUILD_SUMMARY_MYSQL_URL

test('reads only the newest visible project builds with a large build history', { skip: !mysqlUrl }, async t => {
  const url = new URL(mysqlUrl)
  const name = 'test_project_summaries_' + randomUUID().replaceAll('-', '')
  const connectionOptions = {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  }
  const admin = await mysql.createConnection(connectionOptions)
  let pool
  let database
  try {
    await admin.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name])
    const options = {
      dbHost: connectionOptions.host, dbPort: connectionOptions.port, dbUser: connectionOptions.user,
      dbPassword: connectionOptions.password, dbName: name, adminUser: 'fixture',
      adminPassword: 'fixture', safeUsername: value => value, hashPassword: () => 'fixture',
      publicUpdateBaseUrl: 'https://example.invalid',
      defaultPlatformSettings: {
        systemName: 'test', systemSubtitle: 'test', loginTitle: 'test',
        loginSubtitle: 'test', primaryColor: '#123456', logoText: 'test',
      },
      seedDefaultRoleTemplates: async () => {}, seedDefaultModelProviderData: async () => {},
      setPool: result => { pool = result },
    }
    await initDatabase(options)
    database = await pool.getConnection()
    const [[engine]] = await database.query('SELECT VERSION() AS version')
    // Seed the history before installing the new column and indexes.
    await database.query(`ALTER TABLE ai_builds
      DROP INDEX idx_ai_builds_project_summary,
      DROP INDEX idx_ai_builds_owner_project_summary,
      DROP COLUMN project_summary_kind`)
    await database.query("INSERT INTO ai_users (id, username, display_name, password_hash) VALUES ('owner','owner','Owner','fixture'), ('foreign','foreign','Foreign','fixture')")
    const projects = [['main', 'owner', 'org'], ['legacy', 'owner', ''], ['other', 'foreign', 'other-org'], ['empty', 'owner', 'org']]
    await database.query(`
      INSERT INTO ai_projects (id, owner_user_id, organization_id, app_name, brand_name, short_name, app_id, config_dir_name)
      VALUES ?`, [projects.map(([id, owner, org]) => [id, owner, org, id, id, id, id, '.' + id])])
    const count = 24000
    for (let offset = 0; offset < count; offset += 1000) {
      const history = Array.from({ length: 1000 }, (_, index) => {
        const number = offset + index
        return [
          'history-' + number, number % 2 ? 'main' : 'legacy', 'owner',
          number % 3 === 0 ? 'desktop' : 'combined', '1.0.0', 'succeeded',
          JSON.stringify(['desktop.exe']), '2026-01-01 00:00:00.000',
        ]
      })
      await database.query('INSERT INTO ai_builds (id, project_id, owner_user_id, build_target, version, status, files, created_at) VALUES ?', [history])
    }
    const apk = 'android-brand-arm64.apk'
    const artifactFiles = [apk, 'android-brand-update.json', 'android-brand-brand.zip']
    const recent = [
      ['main-android', 'main', 'owner', 'android', '2.0.0', 'running', [], 3],
      ['main-desktop-a', 'main', 'owner', 'desktop', '2.0.0', 'succeeded', ['desktop.exe'], 4],
      ['main-desktop-b', 'main', 'owner', 'desktop', '2.1.0', 'failed', [], 4],
      ['legacy-valid', 'legacy', 'owner', '', '2.0.0', 'succeeded', artifactFiles, 2],
      ['legacy-incomplete', 'legacy', 'owner', 'combined', '2.1.0', 'failed', [apk], 4],
      ['legacy-mismatch', 'legacy', 'owner', 'combined', '2.2.0', 'succeeded',
        [apk, 'android-other-update.json', 'android-other-source.zip'], 5],
      ['other-android', 'other', 'foreign', 'android', '3.0.0', 'queued', [], 6],
      ['foreign-build', 'main', 'foreign', 'desktop', '3.0.0', 'queued', [], 6],
    ].map(([id, project, owner, target, version, status, files, second]) => [
      id, project, owner, target, version, status, JSON.stringify(files), `2026-02-01 00:00:0${second}.000`,
    ])
    await database.query('INSERT INTO ai_builds (id, project_id, owner_user_id, build_target, version, status, files, created_at) VALUES ?', [recent])
    await database.query("UPDATE ai_builds SET files = JSON_ARRAY('desktop.exe', REPEAT('x', 300000)) WHERE id = 'history-0'")
    database.release()
    database = null
    await pool.end()
    pool = null
    await initDatabase(options)
    database = await pool.getConnection()
    await database.query("UPDATE ai_projects SET organization_id = '' WHERE id = 'legacy'")
    await database.query('SET SESSION sort_buffer_size = 262144')
    const oldSql = `SELECT ${buildStatusColumns('b.', { includeLog: false })},
      p.app_name AS project_name, p.client_mode AS project_client_mode, u.username AS owner_username,
      u.display_name AS owner_display_name, u.role AS owner_role,
      CASE WHEN b.owner_user_id = ? AND (b.center_supplier_id IS NULL OR b.center_supplier_id = '') THEN 1 ELSE 0 END AS can_operate
      FROM ai_builds b LEFT JOIN ai_projects p ON p.id = b.project_id LEFT JOIN ai_users u ON u.id = b.owner_user_id
      ORDER BY b.created_at DESC`
    try {
      const [historical] = await database.query(oldSql, ['owner'])
      assert.equal(historical.length, count + recent.length)
      t.diagnostic(`MySQL ${engine.version}: old summary returned ${historical.length} rows`)
    } catch (error) {
      assert.equal(error.code, 'ER_OUT_OF_SORTMEMORY', error.message)
      t.diagnostic(`MySQL ${engine.version}: old summary reproduced ${error.code}`)
    }

    const scoped = { id: 'staff', organizationContext: { organizationId: 'org', legacyOwnerUserId: 'owner' } }
    const platform = { id: 'owner', organizationContext: { dataScope: 'platform' } }
    const before = await indexReads(database)
    const statements = []
    const rows = await readProjectBuildSummaries({
      query(sql, params) { statements.push([sql, params]); return database.query(sql, params) },
    }, scoped)
    const reads = (await indexReads(database)) - before
    if (reads >= 100) {
      for (const [sql, params] of statements) {
        const [plan] = await database.query('EXPLAIN ' + sql, params)
        t.diagnostic(JSON.stringify(plan))
      }
    }
    assert.ok(reads < 100, `project summary read ${reads} rows through indexes`)
    assert.deepEqual(rows.map(row => row.id).sort(), ['legacy-mismatch', 'legacy-valid', 'main-android', 'main-desktop-b'])
    assert.equal(rows.find(row => row.id === 'main-android').status, 'running')
    assert.deepEqual(rows.find(row => row.id === 'legacy-valid').files, artifactFiles)
    assert.ok(rows.every(row => !Object.hasOwn(row, 'log') && row.can_operate === 1))
    const platformRows = await readProjectBuildSummaries(database, platform)
    assert.deepEqual(platformRows.map(row => row.id).sort(), ['foreign-build', 'legacy-mismatch', 'legacy-valid', 'main-android', 'other-android'])
    assert.equal(platformRows.find(row => row.id === 'foreign-build').can_operate, 0)
    t.diagnostic(`MySQL ${engine.version}: new summary returned ${rows.length} scoped builds with ${reads} index row reads`)

    // Changing an artifact list must update the indexed group without a separate backfill.
    await database.query('UPDATE ai_builds SET files = ? WHERE id = ?', [JSON.stringify(artifactFiles), 'legacy-mismatch'])
    assert.deepEqual((await readProjectBuildSummaries(database, scoped)).map(row => row.id).sort(), ['legacy-mismatch', 'main-android', 'main-desktop-b'])
  } finally {
    database?.release()
    await pool?.end()
    await admin.query('DROP DATABASE IF EXISTS ??', [name])
    await admin.end()
  }
})

async function indexReads(database) {
  const [counters] = await database.query("SHOW SESSION STATUS WHERE Variable_name IN ('Handler_read_key','Handler_read_next','Handler_read_prev','Handler_read_rnd_next')")
  return counters.reduce((total, counter) => total + Number(counter.Value), 0)
}
