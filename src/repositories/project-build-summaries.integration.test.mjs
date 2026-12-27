import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { initDatabase } from '../db/schema.mjs'
import { buildLogUpdate } from '../services/build-log-cursor.mjs'
import { buildStatusColumns } from '../services/build-status-view.mjs'
import { readBuildList } from './build-list.mjs'
import { createBuildTransfer, liveTransferColumn, persistTransferTransition } from './build-transfer-progress.mjs'
import { readBuildLog } from './build-logs.mjs'
import { readProjectBuildSummaries } from './project-build-summaries.mjs'

const mysqlUrl = process.env.PROJECT_BUILD_SUMMARY_MYSQL_URL

test('paginates a large build history and reads current project summaries with a small sort buffer', { skip: !mysqlUrl }, async t => {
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
      DROP INDEX idx_ai_builds_created,
      DROP INDEX idx_ai_builds_owner_created,
      DROP COLUMN project_summary_kind`)
    await database.query("INSERT INTO ai_users (id, username, display_name, password_hash) VALUES ('owner','owner','Owner','fixture'), ('foreign','foreign','Foreign','fixture')")
    const projects = [['main', 'owner', 'org'], ['legacy', 'owner', ''], ['other', 'foreign', 'other-org'], ['empty', 'owner', 'org']]
    await database.query(`
      INSERT INTO ai_projects (id, owner_user_id, organization_id, app_name, brand_name, short_name, app_id, config_dir_name)
      VALUES ?`, [projects.map(([id, owner, org]) => [id, owner, org, id, id, id, id, '.' + id])])
    await database.query("UPDATE ai_projects SET app_name = 'Fixture display name' WHERE id = 'main'")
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
    await database.query("UPDATE ai_builds SET files = JSON_ARRAY('desktop.exe', REPEAT('x', 300000)) WHERE id IN ('history-0', 'main-desktop-b')")
    await database.query("UPDATE ai_builds SET log = 'Fixture build log' WHERE id = 'main-desktop-b'")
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
    try {
      const [oldPage] = await database.query(oldSql + ' LIMIT ? OFFSET ?', ['owner', 20, 0])
      assert.equal(oldPage.length, 20)
      t.diagnostic(`MySQL ${engine.version}: old paged query returned 20 rows`)
    } catch (error) {
      assert.equal(error.code, 'ER_OUT_OF_SORTMEMORY', error.message)
      t.diagnostic(`MySQL ${engine.version}: old paged query reproduced ${error.code}`)
    }

    database.release()
    database = null
    await pool.end()
    pool = null
    await initDatabase(options)
    database = await pool.getConnection()
    await database.query("UPDATE ai_projects SET organization_id = '' WHERE id = 'legacy'")
    await database.query('SET SESSION sort_buffer_size = 262144')
    const scoped = { id: 'staff', organizationContext: { organizationId: 'org', legacyOwnerUserId: 'owner' } }
    const platform = { id: 'owner', organizationContext: { dataScope: 'platform' } }

    await t.test('paged builds keep their order, search, filter and log semantics', async () => {
      const query = { page: 1, pageSize: 20, view: 'summary' }
      const page = await readBuildList(database, platform, query)
      const next = await readBuildList(database, platform, { ...query, page: 2 })
      const ids = page.items.map(build => build.id)
      assert.equal(page.total, count + recent.length)
      assert.equal(page.items.length, 20)
      assert.equal(next.items.length, 20)
      assert.equal(next.total, page.total)
      assert.ok(next.items.every(build => !ids.includes(build.id)), 'consecutive pages must not overlap')
      assert.deepEqual(ids.slice(0, 8), [
        'other-android', 'foreign-build', 'legacy-mismatch', 'main-desktop-b',
        'main-desktop-a', 'legacy-incomplete', 'main-android', 'legacy-valid',
      ])
      const wide = page.items.find(build => build.id === 'main-desktop-b')
      assert.equal(wide.files[1].length, 300000)
      assert.ok(!Object.hasOwn(wide, 'log'))
      assert.equal(page.items.find(build => build.id === 'foreign-build').can_operate, 0)
      const scopedPage = await readBuildList(database, scoped, query)
      assert.equal(scopedPage.total, page.total - 2)
      assert.ok(scopedPage.items.every(build => build.owner_user_id === 'owner' && build.can_operate === 1))

      for (const [searchField, search, status, expected] of [
        ['buildId', 'legacy-mismatch', 'all', ['legacy-mismatch']],
        ['project', 'Fixture display name', 'failed', ['main-desktop-b']],
        ['owner', 'Foreign', 'queued', ['other-android', 'foreign-build']],
        ['version', '2.0.0', 'succeeded', ['main-desktop-a', 'legacy-valid']],
        ['all', 'Fixture display name', 'running', ['main-android']],
        ['all', 'missing-task', 'all', []],
      ]) {
        const found = await readBuildList(database, platform, { ...query, searchField, search, status })
        assert.equal(found.total, expected.length, searchField)
        assert.deepEqual(found.items.map(build => build.id), expected, searchField)
      }
      assert.deepEqual((await readBuildList(database, platform, { ...query, page: page.totalPages + 1 })).items, [])

      const log = await readBuildLog(database, scoped, wide.id)
      const first = buildLogUpdate(log, wide.id)
      assert.equal(first.text, 'Fixture build log')
      assert.equal(buildLogUpdate(log, wide.id, first.cursor).text, '')
      assert.equal(await readBuildLog(database, scoped, 'foreign-build'), null)
      t.diagnostic(`MySQL ${engine.version}: fetched two ordered pages of 20 from ${page.total} builds`)
    })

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

    await t.test('large brand stays off the progress write path across cancellation, retries and release', async () => {
      const id = 'main-android'
      const read = async () => {
        const [[row]] = await database.query(
          `SELECT *, ${liveTransferColumn()} FROM ai_builds WHERE id = ?`, [id])
        return row
      }
      const change = (status, progress, options = {}) => persistTransferTransition(pool, id,
        'UPDATE ai_builds SET status = ?, transfer_progress = ? WHERE id = ?',
        [status, JSON.stringify(progress), id], options)
      await database.query("UPDATE ai_builds SET brand_json = JSON_OBJECT('logo', REPEAT('x', 3000000)) WHERE id = ?", [id])
      const first = createBuildTransfer(pool, id)
      const starting = { phase: 'staging', status: 'starting' }
      await change('running', starting, { startAttempt: first.attemptId })
      const before = await read()
      const live = { phase: 'staging', status: 'transferring', currentFile: 'file.apk', currentFilePercent: 42 }
      await first.report(live)
      const after = await read()
      assert.deepEqual(after.updated_at, before.updated_at)
      assert.deepEqual(after.transfer_progress, starting)
      assert.deepEqual(after.live_transfer_progress, live)
      assert.equal(after.brand_json.logo.length, 3000000)
      const summaries = await readProjectBuildSummaries(database, scoped)
      assert.deepEqual(summaries.find(row => row.id === id).live_transfer_progress, live)
      const page = await readBuildList(database, scoped, { page: 1, view: 'summary' })
      assert.deepEqual(page.items.find(row => row.id === id).live_transfer_progress, live)

      await change('failed', { status: 'cancelled' })
      await first.report({ status: 'file-complete' })
      assert.equal((await read()).live_transfer_progress, null)
      const retry = createBuildTransfer(pool, id)
      await change('running', starting, { startAttempt: retry.attemptId })
      await retry.report(live)
      await first.report({ status: 'uploading' })
      assert.equal(await change('failed', { status: 'failed' }, { finishAttempt: first.attemptId }), false)
      assert.deepEqual((await read()).live_transfer_progress, live)
      assert.equal(await change('succeeded', { status: 'completed' }, { finishAttempt: retry.attemptId }), true)
      await retry.report({ status: 'verifying' })
      const done = await read()
      assert.equal(done.live_transfer_progress, null)
      assert.deepEqual(done.transfer_progress, { status: 'completed' })

      const release = createBuildTransfer(pool, id)
      await persistTransferTransition(pool, id, "UPDATE ai_builds SET release_status = 'publishing' WHERE id = ?",
        [id], { startAttempt: release.attemptId })
      const uploading = { phase: 'release', status: 'uploading' }
      await release.report(uploading)
      assert.deepEqual((await read()).live_transfer_progress, uploading)
      await database.query('DELETE FROM ai_builds WHERE id = ?', [id])
      const [remaining] = await database.query('SELECT build_id FROM ai_build_transfer_progress WHERE build_id = ?', [id])
      assert.deepEqual(remaining, [])
    })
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
