// Tests for scripts/hub-doctor.mjs: read-only snapshot checks, drift/SSOT/permission/backup cases,
// structured failures, privacy/no-path leakage, and CLI exit codes.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openStore } from '../mcp/store.mjs'
import { exitCodeForReport, runHubDoctor } from './hub-doctor.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./hub-doctor.mjs', import.meta.url))
const NOW = 1_800_000_000_000

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function makeItems(prefix, count) {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i}`)
}

function writeBackup(backupsDir, name = 'hub-20261221T000000Z-abcdef123456.sqlite', { withSha = true, stale = false } = {}) {
  fs.mkdirSync(backupsDir, { recursive: true })
  const backupPath = path.join(backupsDir, name)
  fs.writeFileSync(backupPath, 'backup-fixture-bytes', { mode: 0o600 })
  if (withSha) {
    fs.writeFileSync(`${backupPath}.sha256`, `${sha256(backupPath)}  ${name}\n`, { mode: 0o600 })
  }
  const mtime = new Date(NOW - (stale ? 8 * 24 : 1) * 60 * 60 * 1000)
  fs.utimesSync(backupPath, mtime, mtime)
  return backupPath
}

function makeFixture(t, options = {}) {
  const {
    entries = 2,
    authors = true,
    ssot = {},
    backups = true,
    mode = 0o600,
    keepOpen = false
  } = options
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-doctor-test-'))
  const dbPath = path.join(root, 'hub.sqlite')
  const backupsDir = path.join(root, 'backups', 'hub')
  const store = openStore({ dbPath })
  t.after(() => {
    try { store.close() } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < entries; i += 1) {
    store.putEntry({
      scope: 'scope-a',
      key: `entry-${String(i).padStart(2, '0')}`,
      title: `SECRET_TITLE_${i}`,
      summary: `SECRET_SUMMARY_${i}`,
      content: `SECRET_CONTENT_${i}`,
      ...(authors ? { author_bot: 'builder' } : {})
    })
  }
  for (const [scope, spec] of Object.entries(ssot)) {
    store.db.prepare(
      `INSERT INTO ssot (scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    ).run(
      scope,
      'SECRET_GOAL',
      JSON.stringify(makeItems(`SECRET_DECISION_${scope}`, spec.decisions ?? 0)),
      JSON.stringify(makeItems(`SECRET_CONSTRAINT_${scope}`, spec.constraints ?? 0)),
      JSON.stringify(makeItems(`SECRET_QUESTION_${scope}`, spec.open_questions ?? 0)),
      NOW
    )
  }
  if (!keepOpen) store.close()
  if (process.platform !== 'win32' && mode !== null) {
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(file)) fs.chmodSync(file, mode)
    }
  }
  if (backups) writeBackup(backupsDir)
  return { root, dbPath, backupsDir, store }
}

function mutate(dbPath, fn) {
  const db = new DatabaseSync(dbPath)
  try {
    fn(db)
  } finally {
    db.close()
  }
}

function findCheck(report, id) {
  return report.checks.find((item) => item.id === id)
}

test('clean fixture: all checks ok, exit 0, contract fields present and no content/path leaks', (t) => {
  const fx = makeFixture(t, { ssot: { 'clean-scope': { decisions: 3, constraints: 2, open_questions: 1 } } })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.generatedAt, new Date(NOW).toISOString())
  assert.equal(report.summary.ok, 7)
  assert.equal(report.summary.warn, 0)
  assert.equal(report.summary.fail, 0)
  assert.deepEqual(report.checks.map((c) => c.id), [
    'integrity', 'fts_drift', 'fts_smoke', 'authors', 'ssot_caps', 'storage_meta', 'backups'
  ])
  for (const check of report.checks) {
    assert.equal(check.severity, 'ok', check.id)
    assert.equal(typeof check.code, 'string')
    assert.equal(typeof check.summary, 'string')
    assert.equal(typeof check.details, 'object')
  }
  assert.equal(findCheck(report, 'fts_smoke').details.matches > 0, true)
  assert.equal(findCheck(report, 'ssot_caps').details.scopes[0].scope, 'clean-scope')
  const storageMeta = findCheck(report, 'storage_meta').details
  assert.equal(storageMeta.acl_checked, false)
  if (process.platform !== 'win32') {
    assert.equal(storageMeta.permission_check, 'posix_mode_bits')
    assert.equal(storageMeta.files.find((f) => f.name === 'hub.sqlite').mode, '600')
  } else {
    assert.equal(storageMeta.permission_check, 'skipped_windows_acl')
    assert.equal(storageMeta.permission_checked, false)
    assert.equal(storageMeta.files.find((f) => f.name === 'hub.sqlite').mode, null)
    assert.deepEqual(storageMeta.unsafe_permissions, [])
  }
  assert.equal(exitCodeForReport(report), 0)
  const json = JSON.stringify(report)
  assert.ok(!json.includes(fx.root))
  assert.ok(!json.includes('SECRET_TITLE_'))
  assert.ok(!json.includes('SECRET_SUMMARY_'))
  assert.ok(!json.includes('SECRET_CONTENT_'))
  assert.ok(!json.includes('SECRET_GOAL'))
  assert.ok(!json.includes('SECRET_DECISION_'))
})

test('fts_drift detects missing, orphan, duplicate and content mismatch rows with ctx handles', (t) => {
  const fx = makeFixture(t, { entries: 3 })
  let ids = []
  mutate(fx.dbPath, (db) => {
    ids = db.prepare('SELECT id FROM entries ORDER BY key').all().map((row) => row.id)
    db.prepare('DELETE FROM entries_fts WHERE entry_id = ?').run(ids[0])
    const dup = db.prepare('SELECT entry_id, scope, key, title, summary, content FROM entries_fts WHERE entry_id = ?').get(ids[1])
    db.prepare('INSERT INTO entries_fts (entry_id, scope, key, title, summary, content) VALUES (?, ?, ?, ?, ?, ?)')
      .run(dup.entry_id, dup.scope, dup.key, dup.title, dup.summary, dup.content)
    db.prepare("UPDATE entries_fts SET title = 'DIFFERENT' WHERE entry_id = ?").run(ids[2])
    db.prepare("INSERT INTO entries_fts (entry_id, scope, key, title, summary, content) VALUES ('orphan-id', 'ghost', 'g1', 't', 's', 'c')").run()
  })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const drift = findCheck(report, 'fts_drift')
  assert.equal(drift.severity, 'fail')
  assert.equal(drift.code, 'FTS_DRIFT_DETECTED')
  assert.equal(drift.details.missing, 1)
  assert.equal(drift.details.orphan, 1)
  assert.equal(drift.details.duplicate, 1)
  assert.equal(drift.details.content_mismatch, 1)
  assert.equal(drift.details.entries, 3)
  assert.ok(drift.details.handles.length <= 10)
  assert.ok(drift.details.handles.every((handle) => handle.startsWith('ctx://')))
  assert.ok(drift.details.handles.includes('ctx://ghost/g1'))
  assert.ok(drift.details.handles.includes('ctx://scope-a/entry-00'))
  assert.equal(exitCodeForReport(report), 2)
})

test('fts_drift caps reported handle list at 10', (t) => {
  const fx = makeFixture(t, { entries: 12 })
  mutate(fx.dbPath, (db) => { db.prepare('DELETE FROM entries_fts').run() })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const drift = findCheck(report, 'fts_drift')
  assert.equal(drift.severity, 'fail')
  assert.equal(drift.details.missing, 12)
  assert.equal(drift.details.handles.length, 10)
  assert.ok(drift.details.handles.every((handle) => handle.startsWith('ctx://')))
})

test('report-level handles: 10 drift handles plus healthy smoke stay within 10 distinct ctx:// handles', (t) => {
  const fx = makeFixture(t, { entries: 15 })
  mutate(fx.dbPath, (db) => {
    db.prepare("DELETE FROM entries_fts WHERE entry_id IN (SELECT id FROM entries WHERE key >= 'entry-05')").run()
  })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const drift = findCheck(report, 'fts_drift')
  assert.equal(drift.severity, 'fail')
  assert.equal(drift.details.missing, 10)
  assert.equal(drift.details.handles.length, 10)
  const smoke = findCheck(report, 'fts_smoke')
  assert.equal(smoke.severity, 'ok')
  assert.equal(smoke.code, 'FTS_SMOKE_OK')
  assert.ok(smoke.details.matches > 0)
  assert.equal(smoke.details.handle, null)
  assert.equal(smoke.details.handle_omitted, true)
  const distinct = [...new Set(JSON.stringify(report).match(/ctx:\/\/[^"\\\s]+/g) ?? [])]
  assert.equal(distinct.length, 10)
  assert.equal(exitCodeForReport(report), 2)
})

test('fts_smoke samples indexed healthy entries when earliest keys lack FTS rows', (t) => {
  const fx = makeFixture(t, { entries: 12 })
  mutate(fx.dbPath, (db) => {
    db.prepare("DELETE FROM entries_fts WHERE entry_id IN (SELECT id FROM entries WHERE key < 'entry-05')").run()
  })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const smoke = findCheck(report, 'fts_smoke')
  assert.equal(smoke.severity, 'ok')
  assert.equal(smoke.code, 'FTS_SMOKE_OK')
  assert.ok(smoke.details.handle && smoke.details.handle.startsWith('ctx://scope-a/entry-'))
  const sampleKey = smoke.details.handle.split('/')[3]
  assert.ok(!['entry-00', 'entry-01', 'entry-02', 'entry-03', 'entry-04'].includes(sampleKey))
  assert.equal(findCheck(report, 'fts_drift').details.missing, 5)
  assert.equal(findCheck(report, 'fts_drift').details.handles.length, 5)
  const distinct = [...new Set(JSON.stringify(report).match(/ctx:\/\/[^"\\\s]+/g) ?? [])]
  assert.equal(distinct.length, 6)
})

test('snapshot immutability: db/wal/shm sha256 and mtime unchanged even with --deep', (t) => {
  const fx = makeFixture(t, { keepOpen: true, entries: 2 })
  const files = [fx.dbPath, `${fx.dbPath}-wal`, `${fx.dbPath}-shm`]
  for (const file of files) {
    assert.ok(fs.existsSync(file), `missing before doctor: ${path.basename(file)}`)
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
  }
  const before = new Map(files.map((file) => [file, {
    sha: sha256(file),
    mtimeNs: fs.statSync(file, { bigint: true }).mtimeNs
  }]))
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW, deep: true })
  assert.equal(findCheck(report, 'fts_smoke').details.deep, true)
  assert.equal(findCheck(report, 'fts_smoke').details.fts_integrity, 'ok')
  assert.equal(exitCodeForReport(report), 0)
  for (const file of files) {
    assert.ok(fs.existsSync(file), `missing after doctor: ${path.basename(file)}`)
    assert.equal(sha256(file), before.get(file).sha, file)
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before.get(file).mtimeNs, file)
  }
})

test('SSOT boundaries: 80 decisions warn, 100 decisions fail, constraints and open_questions counted', (t) => {
  const fx = makeFixture(t, {
    entries: 1,
    ssot: { 'warn-scope': { decisions: 80, constraints: 0, open_questions: 1 } }
  })
  let report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  let caps = findCheck(report, 'ssot_caps')
  assert.equal(caps.severity, 'warn')
  assert.equal(caps.code, 'SSOT_CAP_NEAR')
  assert.equal(caps.details.scopes.find((s) => s.scope === 'warn-scope').decisions, 80)
  assert.equal(exitCodeForReport(report), 1)

  mutate(fx.dbPath, (db) => {
    db.prepare('UPDATE ssot SET constraints_json = ? WHERE scope = ?')
      .run(JSON.stringify(makeItems('SECRET_CONSTRAINT_FAIL', 100)), 'warn-scope')
    db.prepare(
      `INSERT INTO ssot (scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version)
       VALUES ('ok-scope', 'g', '[]', ?, ?, ?, 1)`
    ).run(JSON.stringify(makeItems('SECRET_CONSTRAINT_OK', 79)), JSON.stringify(makeItems('SECRET_QUESTION_OK', 5)), NOW)
  })
  report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  caps = findCheck(report, 'ssot_caps')
  assert.equal(caps.severity, 'fail')
  assert.equal(caps.code, 'SSOT_CAP_EXCEEDED')
  assert.equal(caps.details.fail_scopes, 1)
  assert.equal(caps.details.scopes.find((s) => s.scope === 'warn-scope').constraints, 100)
  assert.equal(caps.details.scopes.find((s) => s.scope === 'ok-scope').severity, 'ok')
  assert.equal(exitCodeForReport(report), 2)
  assert.ok(!JSON.stringify(report).includes('SECRET_CONSTRAINT_FAIL'))
})

test('ssot_caps warns on missing ssot table and malformed list JSON', (t) => {
  const fx = makeFixture(t, { entries: 1, ssot: { 'bad-scope': { decisions: 2 } } })
  mutate(fx.dbPath, (db) => {
    db.prepare("UPDATE ssot SET decisions_json = 'not-json', constraints_json = '{\"x\":1}' WHERE scope = 'bad-scope'").run()
  })
  let report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  let caps = findCheck(report, 'ssot_caps')
  assert.equal(caps.severity, 'warn')
  assert.equal(caps.code, 'SSOT_LIST_INVALID')
  const bad = caps.details.scopes.find((s) => s.scope === 'bad-scope')
  assert.equal(bad.severity, 'warn')
  assert.deepEqual(bad.invalid_lists, ['decisions', 'constraints'])
  assert.equal(bad.decisions, 0)
  assert.equal(bad.constraints, 0)
  assert.equal(exitCodeForReport(report), 1)

  const fx2 = makeFixture(t, { entries: 1 })
  mutate(fx2.dbPath, (db) => { db.exec('DROP TABLE ssot') })
  report = runHubDoctor({ dbPath: fx2.dbPath, backupsDir: fx2.backupsDir, now: NOW })
  caps = findCheck(report, 'ssot_caps')
  assert.equal(caps.severity, 'warn')
  assert.equal(caps.code, 'SSOT_TABLE_MISSING')
  assert.deepEqual(caps.details.scopes, [])
  assert.equal(exitCodeForReport(report), 1)
})

test('authors missing author_bot warns with counts', (t) => {
  const fx = makeFixture(t, { entries: 3, authors: false })
  const report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const authors = findCheck(report, 'authors')
  assert.equal(authors.severity, 'warn')
  assert.equal(authors.code, 'AUTHORS_MISSING')
  assert.equal(authors.details.total_entries, 3)
  assert.equal(authors.details.missing_authors, 3)
  assert.equal(exitCodeForReport(report), 1)
})

test('permissions 644 warn, missing backups warn, backup sha mismatch/stale warn', (t) => {
  const fx = makeFixture(t, { mode: 0o644, backups: false })
  let report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  const meta = findCheck(report, 'storage_meta')
  if (process.platform !== 'win32') {
    assert.equal(meta.severity, 'warn')
    assert.equal(meta.code, 'STORAGE_PERMISSIONS_WIDE')
    assert.ok(meta.details.unsafe_permissions.includes('hub.sqlite'))
    assert.equal(meta.details.permission_check, 'posix_mode_bits')
    assert.equal(meta.details.files.find((f) => f.name === 'hub.sqlite').mode, '644')
  } else {
    // Windows stat.mode is synthesized (0666/0444), so POSIX permission checks are skipped and documented.
    assert.equal(meta.severity, 'ok')
    assert.equal(meta.code, 'STORAGE_META_OK')
    assert.equal(meta.details.permission_check, 'skipped_windows_acl')
    assert.equal(meta.details.permission_checked, false)
    assert.equal(meta.details.acl_checked, false)
    assert.deepEqual(meta.details.unsafe_permissions, [])
    assert.equal(meta.details.files.find((f) => f.name === 'hub.sqlite').mode, null)
  }
  const backups = findCheck(report, 'backups')
  assert.equal(backups.severity, 'warn')
  assert.equal(backups.code, 'BACKUP_MISSING')
  assert.equal(backups.details.count, 0)
  assert.equal(exitCodeForReport(report), 1)

  if (process.platform !== 'win32') fs.chmodSync(fx.dbPath, 0o600)
  const backupPath = writeBackup(fx.backupsDir)
  report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  assert.equal(findCheck(report, 'backups').code, 'BACKUP_OK')
  fs.writeFileSync(`${backupPath}.sha256`, `${'0'.repeat(64)}  ${path.basename(backupPath)}\n`)
  report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  assert.equal(findCheck(report, 'backups').code, 'BACKUP_SHA256_MISMATCH')
  const old = new Date(NOW - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(backupPath, old, old)
  fs.writeFileSync(`${backupPath}.sha256`, `${sha256(backupPath)}  ${path.basename(backupPath)}\n`)
  report = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: NOW })
  assert.equal(findCheck(report, 'backups').code, 'BACKUP_STALE')
})

test('missing or corrupt database returns structured fail report with exit 2 and no path leak', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-doctor-missing-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const missingPath = path.join(root, 'missing.sqlite')
  const missing = runHubDoctor({ dbPath: missingPath, backupsDir: path.join(root, 'backups', 'hub'), now: NOW })
  assert.equal(missing.schemaVersion, 1)
  assert.deepEqual(missing.summary, { ok: 0, warn: 0, fail: 1 })
  assert.equal(missing.checks[0].id, 'database')
  assert.equal(missing.checks[0].code, 'DB_MISSING')
  assert.equal(exitCodeForReport(missing), 2)
  assert.ok(!JSON.stringify(missing).includes(root))

  const corruptPath = path.join(root, 'corrupt.sqlite')
  fs.writeFileSync(corruptPath, 'not-a-sqlite-db')
  const corrupt = runHubDoctor({ dbPath: corruptPath, backupsDir: path.join(root, 'backups', 'hub'), now: NOW })
  assert.deepEqual(corrupt.summary, { ok: 0, warn: 0, fail: 1 })
  assert.equal(corrupt.checks[0].id, 'database')
  assert.equal(corrupt.checks[0].severity, 'fail')
  assert.equal(corrupt.checks[0].code, 'DB_INVALID')
  assert.equal(exitCodeForReport(corrupt), 2)
  assert.ok(!JSON.stringify(corrupt).includes(root))
})

test('CLI --json prints parseable report and exit codes follow summary', (t) => {
  const fx = makeFixture(t)
  const clean = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
    env: { ...process.env, BOTS_CONTEXT_HUB_DB: fx.dbPath },
    encoding: 'utf8'
  })
  assert.equal(clean.status, 0, clean.stderr)
  const cleanReport = JSON.parse(clean.stdout)
  assert.equal(cleanReport.schemaVersion, 1)
  assert.equal(cleanReport.summary.ok, 7)
  assert.ok(!clean.stdout.includes(fx.root))

  const badPath = path.join(fx.root, 'missing.sqlite')
  const missing = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
    env: { ...process.env, BOTS_CONTEXT_HUB_DB: badPath },
    encoding: 'utf8'
  })
  assert.equal(missing.status, 2, missing.stderr)
  const missingReport = JSON.parse(missing.stdout)
  assert.equal(missingReport.checks[0].code, 'DB_MISSING')
  assert.ok(!missing.stdout.includes(fx.root))
})
