// Tests for D2-C2 hub backup/restore: helper safety, naming/sha256/permissions,
// concurrent writer snapshots, overwrite refusal, prune retention, restore and CLI contract.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  backupDatabase,
  HUB_BACKUP_FILE_RE,
  openReadonlyDatabase,
  openStore
} from '../mcp/store.mjs'
import { exitCodeForResult, formatHubBackupResult, runHubBackup } from './hub-backup.mjs'
import { runHubDoctor } from './hub-doctor.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./hub-backup.mjs', import.meta.url))
const FIXED_NOW = Date.UTC(2026, 11, 21, 6, 0, 0)

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function makeTempDir(t, prefix = 'bch-hub-backup-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeFixture(t, { entries = 3, keepOpen = false, ssot = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-hub-backup-'))
  const dbPath = path.join(root, 'hub.sqlite')
  const backupsDir = path.join(root, 'backups', 'hub')
  const store = openStore({ dbPath })
  for (let i = 0; i < entries; i += 1) {
    store.putEntry({
      scope: 'scope-a',
      key: `k-${i}`,
      title: `SECRET_TITLE_${i}`,
      summary: `SECRET_SUMMARY_${i}`,
      content: `SECRET_CONTENT_${i}`,
      author_bot: 'builder'
    })
  }
  if (ssot) store.patchSsot({ scope: 'scope-a', expected_version: 0, goal: 'SECRET_GOAL', add_decisions: ['d1'] })
  if (!keepOpen) store.close()
  t.after(() => {
    try { store.close() } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, dbPath, backupsDir, store }
}

function recordSource(dbPath) {
  const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
  return new Map(files.map((file) => [file, fs.existsSync(file)
    ? { sha: sha256File(file), mtimeNs: fs.statSync(file, { bigint: true }).mtimeNs }
    : null]))
}

function assertSourceUnchanged(dbPath, before) {
  for (const [file, snap] of before) {
    assert.equal(fs.existsSync(file), snap !== null, path.basename(file))
    if (snap) {
      assert.equal(sha256File(file), snap.sha, path.basename(file))
      assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, snap.mtimeNs, path.basename(file))
    }
  }
}

function stampUtc(ms) {
  return `${new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`
}

function seedBackup(backupsDir, fileName, { mtimeMs, sidecar = true } = {}) {
  fs.mkdirSync(backupsDir, { recursive: true })
  const filePath = path.join(backupsDir, fileName)
  fs.writeFileSync(filePath, `fixture:${fileName}`)
  if (mtimeMs !== undefined) fs.utimesSync(filePath, new Date(mtimeMs), new Date(mtimeMs))
  if (sidecar) {
    fs.writeFileSync(`${filePath}.sha256`, `${'a'.repeat(64)}  ${fileName}\n`)
  }
  return filePath
}

function matchingBackupNames(backupsDir) {
  return fs.readdirSync(backupsDir).filter((name) => {
    if (!HUB_BACKUP_FILE_RE.test(name)) return false
    const stat = fs.lstatSync(path.join(backupsDir, name))
    return stat.isFile() && !stat.isSymbolicLink()
  }).sort()
}

const WRITER_SCRIPT = `
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[1];
const count = Number(process.argv[2]);
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 5000;');
const insEntry = db.prepare('INSERT INTO entries (id, scope, key, title, summary, content, sections_json, char_count, author_bot, item_ref, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
const insFts = db.prepare('INSERT INTO entries_fts (entry_id, scope, key, title, summary, content) VALUES (?,?,?,?,?,?)');
process.stdout.write('READY\\n');
for (let i = 0; i < count; i += 1) {
  const id = 'writer-' + process.pid + '-' + i;
  const key = 'writer-key-' + i;
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    insEntry.run(id, 'writer-scope', key, 'WT', 'WS', 'WB', '[]', 2, 'writer', null, now, now);
    insFts.run(id, 'writer-scope', key, 'WT', 'WS', 'WB');
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
}
db.close();
process.stdout.write('DONE\\n');
`

test('C2-S2: backup naming, sha256, sidecar, permissions, counts and hub-doctor BACKUP_OK', (t) => {
  const fx = makeFixture(t, { entries: 3 })
  const before = recordSource(fx.dbPath)
  const result = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: FIXED_NOW })
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.ok, true)
  assert.equal(result.createdAt, new Date(FIXED_NOW).toISOString())
  assert.equal(result.backupDir, 'backups/hub')
  assert.equal(exitCodeForResult(result), 0)
  const { fileName, sidecarFileName, sha256, bytes, counts, userVersion } = result.backup
  assert.match(fileName, HUB_BACKUP_FILE_RE)
  assert.ok(fileName.startsWith(`hub-${stampUtc(FIXED_NOW)}-`))
  assert.equal(sidecarFileName, `${fileName}.sha256`)
  assert.equal(fileName.split('-')[2].slice(0, 12), sha256.slice(0, 12))
  assert.deepEqual(counts, { entries: 3, entries_fts: 3, ssot: 1 })
  assert.equal(userVersion, 0)
  const dbFile = path.join(fx.backupsDir, fileName)
  const sidecarFile = path.join(fx.backupsDir, sidecarFileName)
  assert.equal(fs.statSync(dbFile).size, bytes)
  assert.equal(sha256File(dbFile), sha256)
  assert.equal(fs.readFileSync(sidecarFile, 'utf8'), `${sha256}  ${fileName}\n`)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(fx.backupsDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600)
    assert.equal(fs.statSync(sidecarFile).mode & 0o777, 0o600)
  }
  const backupDb = new DatabaseSync(dbFile, { readOnly: true })
  try {
    assert.equal(Object.values(backupDb.prepare('PRAGMA quick_check').get())[0], 'ok')
    assert.equal(String(Object.values(backupDb.prepare('PRAGMA journal_mode').get())[0]), 'delete')
    assert.equal(Number(backupDb.prepare('PRAGMA user_version').get().user_version), userVersion)
    assert.equal(Number(backupDb.prepare('SELECT COUNT(*) AS c FROM entries').get().c), 3)
    assert.equal(Number(backupDb.prepare('SELECT COUNT(*) AS c FROM entries_fts').get().c), 3)
    assert.equal(Number(backupDb.prepare('SELECT COUNT(*) AS c FROM ssot').get().c), 1)
    assert.equal(Number(Object.values(backupDb.prepare('SELECT COUNT(*) AS c FROM entries_fts WHERE entries_fts MATCH ?').get('"k-1"'))[0]), 1)
  } finally {
    backupDb.close()
  }
  assertSourceUnchanged(fx.dbPath, before)
  const out = JSON.stringify(result)
  assert.ok(!out.includes(fx.root))
  assert.ok(!out.includes('SECRET_TITLE_') && !out.includes('SECRET_GOAL'))

  const mtime = new Date(FIXED_NOW)
  fs.utimesSync(dbFile, mtime, mtime)
  const doctor = runHubDoctor({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, now: FIXED_NOW + 60_000 })
  const backupsCheck = doctor.checks.find((c) => c.id === 'backups')
  assert.equal(backupsCheck.severity, 'ok')
  assert.equal(backupsCheck.code, 'BACKUP_OK')
})

test('C2-S1: concurrent writer commits during backup and backup stays consistent', async (t) => {
  const fx = makeFixture(t, { entries: 2 })
  const child = spawn(process.execPath, ['-e', WRITER_SCRIPT, fx.dbPath, '60'], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (!settled && stdout.includes('READY')) {
        settled = true
        resolve()
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.on('close', (code) => {
      if (!settled) {
        settled = true
        reject(new Error(`writer exited ${code}: ${stderr}`))
      }
    })
  })
  const closed = new Promise((resolve) => child.on('close', resolve))
  await ready
  const result = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: Date.now() })
  const exitCode = await closed
  assert.equal(exitCode, 0, stderr)
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const backupFile = path.join(fx.backupsDir, result.backup.fileName)
  assert.equal(sha256File(backupFile), result.backup.sha256)
  const backupDb = new DatabaseSync(backupFile, { readOnly: true })
  try {
    assert.equal(Object.values(backupDb.prepare('PRAGMA integrity_check').get())[0], 'ok')
    assert.equal(Object.values(backupDb.prepare('PRAGMA quick_check').get())[0], 'ok')
    const entries = Number(backupDb.prepare('SELECT COUNT(*) AS c FROM entries').get().c)
    const fts = Number(backupDb.prepare('SELECT COUNT(*) AS c FROM entries_fts').get().c)
    assert.equal(entries, fts)
    assert.equal(entries, result.backup.counts.entries)
    assert.equal(fts, result.backup.counts.entries_fts)
  } finally {
    backupDb.close()
  }
  const sourceDb = new DatabaseSync(fx.dbPath, { readOnly: true })
  try {
    const entries = Number(sourceDb.prepare('SELECT COUNT(*) AS c FROM entries').get().c)
    const fts = Number(sourceDb.prepare('SELECT COUNT(*) AS c FROM entries_fts').get().c)
    assert.equal(entries, 62)
    assert.equal(fts, entries)
  } finally {
    sourceDb.close()
  }
})

test('C2-S5: clean restore works; stale sidecars must be removed; source db/wal/shm unchanged', (t) => {
  const fx = makeFixture(t, { entries: 4, keepOpen: true })
  const sourceFiles = [fx.dbPath, `${fx.dbPath}-wal`, `${fx.dbPath}-shm`]
  for (const file of sourceFiles) assert.ok(fs.existsSync(file), path.basename(file))
  const before = recordSource(fx.dbPath)
  const result = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: FIXED_NOW })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assertSourceUnchanged(fx.dbPath, before)
  const backupFile = path.join(fx.backupsDir, result.backup.fileName)

  const restoreDir = path.join(fx.root, 'restore')
  fs.mkdirSync(restoreDir)
  const restoreDbPath = path.join(restoreDir, 'hub.sqlite')
  fs.copyFileSync(backupFile, restoreDbPath)
  if (process.platform !== 'win32') fs.chmodSync(restoreDbPath, 0o600)
  assert.deepEqual(fs.readdirSync(restoreDir), ['hub.sqlite'])
  const restored = new DatabaseSync(restoreDbPath, { readOnly: true })
  try {
    assert.equal(Object.values(restored.prepare('PRAGMA integrity_check').get())[0], 'ok')
    assert.equal(Object.values(restored.prepare('PRAGMA quick_check').get())[0], 'ok')
    assert.equal(String(Object.values(restored.prepare('PRAGMA journal_mode').get())[0]), 'delete')
    assert.equal(Number(restored.prepare('SELECT COUNT(*) AS c FROM entries').get().c), result.backup.counts.entries)
    assert.equal(Number(restored.prepare('SELECT COUNT(*) AS c FROM entries_fts').get().c), result.backup.counts.entries_fts)
    assert.ok(Number(Object.values(restored.prepare('SELECT COUNT(*) AS c FROM entries_fts WHERE entries_fts MATCH ?').get('"k-1"'))[0]) >= 1)
  } finally {
    restored.close()
  }

  // Stale -wal/-shm from an incompatible schema cause open/query errors until removed.
  const staleDir = path.join(fx.root, 'stale')
  fs.mkdirSync(staleDir)
  const stalePath = path.join(staleDir, 'stale.sqlite')
  const stale = new DatabaseSync(stalePath)
  stale.exec(
    `PRAGMA journal_mode=wal;
     CREATE TABLE entries_fts(entry_id TEXT, scope TEXT, key TEXT, title TEXT, summary TEXT, content TEXT);
     INSERT INTO entries_fts VALUES ('x','s','k','t','s','c');`
  )
  const dirtyDir = path.join(fx.root, 'dirty')
  fs.mkdirSync(dirtyDir)
  const dirtyPath = path.join(dirtyDir, 'hub.sqlite')
  fs.copyFileSync(backupFile, dirtyPath)
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${stalePath}${suffix}`)) fs.copyFileSync(`${stalePath}${suffix}`, `${dirtyPath}${suffix}`)
  }
  stale.close()
  let dirtyError = null
  try {
    const dirty = openReadonlyDatabase(dirtyPath)
    if (!dirty) throw new Error('no snapshot')
    try {
      dirty.prepare("SELECT COUNT(*) AS c FROM entries_fts WHERE entries_fts MATCH ?").get('"k-1"')
    } catch (err) {
      dirtyError = err
    } finally {
      dirty.close()
    }
  } catch (err) {
    dirtyError = err
  }
  assert.ok(dirtyError, 'stale -wal/-shm copy must fail to query restored backup')
  fs.rmSync(`${dirtyPath}-wal`, { force: true })
  fs.rmSync(`${dirtyPath}-shm`, { force: true })
  const cleaned = new DatabaseSync(dirtyPath, { readOnly: true })
  try {
    assert.equal(Number(cleaned.prepare('SELECT COUNT(*) AS c FROM entries').get().c), result.backup.counts.entries)
    assert.equal(Number(cleaned.prepare('SELECT COUNT(*) AS c FROM entries_fts').get().c), result.backup.counts.entries_fts)
  } finally {
    cleaned.close()
  }
})

test('C2-S3: overwrite refused without changes; failures leave no temp/final residue', (t) => {
  const fx = makeFixture(t, { entries: 2 })
  const first = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: FIXED_NOW })
  assert.equal(first.ok, true)
  const backupFile = path.join(fx.backupsDir, first.backup.fileName)
  const sidecarFile = path.join(fx.backupsDir, first.backup.sidecarFileName)
  const shaBefore = sha256File(backupFile)
  const sidecarBefore = fs.readFileSync(sidecarFile, 'utf8')
  const second = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: FIXED_NOW })
  assert.equal(second.ok, false)
  assert.equal(second.error.code, 'BACKUP_DEST_EXISTS')
  assert.equal(exitCodeForResult(second), 2)
  assert.equal(sha256File(backupFile), shaBefore)
  assert.equal(fs.readFileSync(sidecarFile, 'utf8'), sidecarBefore)
  assert.deepEqual(fs.readdirSync(fx.backupsDir).sort(), [first.backup.fileName, first.backup.sidecarFileName].sort())

  const otherRoot = makeTempDir(t, 'bch-hub-backup-fail-')
  const missingPath = path.join(otherRoot, 'missing.sqlite')
  const missingBackups = path.join(otherRoot, 'backups', 'hub')
  const missing = runHubBackup({ dbPath: missingPath, backupsDir: missingBackups, nowMs: FIXED_NOW })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'BACKUP_SOURCE_MISSING')
  assert.equal(exitCodeForResult(missing), 2)
  if (fs.existsSync(missingBackups)) assert.deepEqual(fs.readdirSync(missingBackups), [])

  const badDirPath = path.join(otherRoot, 'not-a-dir')
  fs.writeFileSync(badDirPath, 'x')
  const badDir = runHubBackup({ dbPath: fx.dbPath, backupsDir: badDirPath, nowMs: FIXED_NOW })
  assert.equal(badDir.ok, false)
  assert.equal(badDir.error.code, 'BACKUP_DEST_DIR_INVALID')

  const corruptPath = path.join(otherRoot, 'corrupt.sqlite')
  fs.writeFileSync(corruptPath, 'not-a-sqlite-db')
  const corruptBackups = path.join(otherRoot, 'corrupt-backups')
  const corrupt = runHubBackup({ dbPath: corruptPath, backupsDir: corruptBackups, nowMs: FIXED_NOW })
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.error.code, 'DB_INVALID')
  if (fs.existsSync(corruptBackups)) assert.deepEqual(fs.readdirSync(corruptBackups), [])

  if (process.platform !== 'win32') {
    const readOnlyDir = path.join(otherRoot, 'readonly-backups')
    fs.mkdirSync(readOnlyDir)
    fs.chmodSync(readOnlyDir, 0o555)
    const before = recordSource(fx.dbPath)
    let readOnlyCode = ''
    try {
      backupDatabase(fx.dbPath, readOnlyDir, { nowMs: FIXED_NOW })
    } catch (err) {
      readOnlyCode = err.code
    }
    assert.equal(readOnlyCode, 'BACKUP_VACUUM_FAILED')
    assert.deepEqual(fs.readdirSync(readOnlyDir), [])
    fs.chmodSync(readOnlyDir, 0o700)
    assertSourceUnchanged(fx.dbPath, before)
  }
  const directDir = path.join(otherRoot, 'direct')
  fs.mkdirSync(directDir)
  let directError = ''
  try {
    backupDatabase(missingPath, directDir, { nowMs: FIXED_NOW })
  } catch (err) {
    directError = err.code
  }
  assert.equal(directError, 'BACKUP_SOURCE_MISSING')
  assert.deepEqual(fs.readdirSync(directDir), [])
})

test('C2-S4: prune keeps newest 7 by filename timestamp and protects non-matching entries', (t) => {
  const fx = makeFixture(t, { entries: 1 })
  const names = []
  const base = Date.UTC(2026, 0, 1, 0, 0, 0)
  for (let i = 0; i < 10; i += 1) {
    const stamp = stampUtc(base + i * 24 * 60 * 60 * 1000)
    const name = `hub-${stamp}-${i.toString(16).padStart(12, '0')}.sqlite`
    names.push(name)
    // Reverse mtimes to prove prune sorts by filename timestamp, not mtime.
    seedBackup(fx.backupsDir, name, { mtimeMs: base + (9 - i) * 24 * 60 * 60 * 1000 })
  }
  fs.writeFileSync(path.join(fx.backupsDir, 'notes.txt'), 'keep')
  fs.writeFileSync(path.join(fx.backupsDir, 'hub-custom.sqlite'), 'keep')
  fs.writeFileSync(path.join(fx.backupsDir, '.hub-backup-tmp-old.sqlite'), 'keep')
  fs.writeFileSync(path.join(fx.backupsDir, 'hub-20200101T000000Z-eeeeeeeeeeee.sqlite.sha256'), 'orphan')
  fs.mkdirSync(path.join(fx.backupsDir, 'subdir'))
  let symlinkPath = null
  if (process.platform !== 'win32') {
    symlinkPath = path.join(fx.backupsDir, 'hub-20200101T000000Z-ffffffffffff.sqlite')
    fs.symlinkSync(path.join(fx.backupsDir, 'notes.txt'), symlinkPath)
  }

  const result = runHubBackup({ dbPath: fx.dbPath, backupsDir: fx.backupsDir, nowMs: FIXED_NOW })
  assert.equal(result.ok, true)
  assert.equal(result.prune.enabled, true)
  assert.equal(result.prune.retain, 7)
  assert.equal(result.prune.scanned, 11)
  assert.equal(result.prune.kept, 7)
  assert.equal(result.prune.removed.length, 4)
  const remaining = matchingBackupNames(fx.backupsDir)
  assert.equal(remaining.length, 7)
  assert.ok(remaining.includes(result.backup.fileName))
  for (let i = 0; i < 6; i += 1) assert.ok(remaining.includes(names[9 - i]))
  for (let i = 0; i < 4; i += 1) {
    const removedName = names[i]
    assert.ok(!fs.existsSync(path.join(fx.backupsDir, removedName)))
    assert.ok(!fs.existsSync(path.join(fx.backupsDir, `${removedName}.sha256`)))
  }
  assert.ok(result.prune.removed.every((item) => item.sidecarRemoved === true))
  assert.equal(fs.readFileSync(path.join(fx.backupsDir, 'notes.txt'), 'utf8'), 'keep')
  assert.equal(fs.readFileSync(path.join(fx.backupsDir, 'hub-custom.sqlite'), 'utf8'), 'keep')
  assert.equal(fs.readFileSync(path.join(fx.backupsDir, '.hub-backup-tmp-old.sqlite'), 'utf8'), 'keep')
  assert.ok(fs.existsSync(path.join(fx.backupsDir, 'hub-20200101T000000Z-eeeeeeeeeeee.sqlite.sha256')))
  assert.ok(fs.statSync(path.join(fx.backupsDir, 'subdir')).isDirectory())
  if (symlinkPath) assert.ok(fs.lstatSync(symlinkPath).isSymbolicLink())

  const noPrune = runHubBackup({
    dbPath: fx.dbPath,
    backupsDir: fx.backupsDir,
    nowMs: FIXED_NOW + 1000,
    prune: false
  })
  assert.equal(noPrune.ok, true)
  assert.equal(noPrune.prune.enabled, false)
  assert.deepEqual(noPrune.prune.removed, [])
  assert.equal(noPrune.prune.kept, 8)
  assert.equal(matchingBackupNames(fx.backupsDir).length, 8)

  const fx2 = makeFixture(t, { entries: 1 })
  for (let i = 0; i < 5; i += 1) {
    const stamp = stampUtc(base + i * 24 * 60 * 60 * 1000)
    seedBackup(fx2.backupsDir, `hub-${stamp}-${i.toString(16).padStart(12, '0')}.sqlite`)
  }
  const retainTwo = runHubBackup({ dbPath: fx2.dbPath, backupsDir: fx2.backupsDir, nowMs: FIXED_NOW, retain: 2 })
  assert.equal(retainTwo.ok, true)
  assert.equal(retainTwo.prune.retain, 2)
  assert.equal(retainTwo.prune.kept, 2)
  assert.equal(retainTwo.prune.removed.length, 4)
  assert.equal(matchingBackupNames(fx2.backupsDir).length, 2)
  assert.ok(matchingBackupNames(fx2.backupsDir).includes(retainTwo.backup.fileName))
  assert.equal(exitCodeForResult({ ok: true, prune: { warnings: ['PRUNE_DELETE_FAILED:x'] } }), 1)
})

test('C2-S5 CLI contract: json/help/error exit codes and no path leaks', (t) => {
  const fx = makeFixture(t, { entries: 2 })
  const success = spawnSync(process.execPath, [SCRIPT_PATH, '--json', '--db', fx.dbPath], {
    encoding: 'utf8'
  })
  assert.equal(success.status, 0, success.stderr)
  const successReport = JSON.parse(success.stdout)
  assert.equal(successReport.schemaVersion, 1)
  assert.equal(successReport.ok, true)
  assert.equal(successReport.backupDir, 'backups/hub')
  assert.equal(successReport.prune.enabled, true)
  assert.equal(successReport.prune.retain, 7)
  assert.match(successReport.backup.fileName, HUB_BACKUP_FILE_RE)
  assert.ok(fs.existsSync(path.join(fx.backupsDir, successReport.backup.fileName)))
  for (const text of [success.stdout, success.stderr]) {
    assert.ok(!text.includes(fx.root))
    assert.ok(!text.includes(fx.dbPath))
    assert.ok(!text.includes(fx.backupsDir))
    assert.ok(!text.includes(os.homedir()))
    assert.ok(!text.includes(os.tmpdir()))
  }
  assert.ok(formatHubBackupResult(successReport).includes(`created ${successReport.backup.fileName}`))

  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  for (const flag of ['--json', '--db', '--backups-dir', '--retain', '--no-prune', '--help']) {
    assert.ok(help.stdout.includes(flag), flag)
  }
  assert.ok(!help.stdout.includes(os.homedir()) && !help.stdout.includes(os.tmpdir()))

  for (const [args, code] of [
    [['--json', '--bogus'], 'INVALID_ARGS'],
    [['--json', '--db'], 'INVALID_ARGS'],
    [['--json', '--retain', '0'], 'INVALID_RETAIN'],
    [['--json', '--retain', 'abc'], 'INVALID_RETAIN']
  ]) {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2, args.join(' '))
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.ok, false)
    assert.equal(parsed.error.code, code, args.join(' '))
    assert.ok(!result.stdout.includes(os.homedir()) && !result.stdout.includes(os.tmpdir()))
  }

  const missingDir = makeTempDir(t, 'bch-hub-backup-cli-')
  const missingPath = path.join(missingDir, 'missing.sqlite')
  const customDir = path.join(missingDir, 'custom-backups')
  const failure = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--json', '--db', missingPath, '--backups-dir', customDir],
    { encoding: 'utf8' }
  )
  assert.equal(failure.status, 2)
  const failureReport = JSON.parse(failure.stdout)
  assert.equal(failureReport.ok, false)
  assert.equal(failureReport.error.code, 'BACKUP_SOURCE_MISSING')
  for (const text of [failure.stdout, failure.stderr]) {
    assert.ok(!text.includes(missingDir))
    assert.ok(!text.includes(missingPath))
    assert.ok(!text.includes(customDir))
    assert.ok(!text.includes(os.homedir()) && !text.includes(os.tmpdir()))
  }
  assert.ok(formatHubBackupResult(failureReport).includes('hub-backup: error BACKUP_SOURCE_MISSING'))

  const fx2 = makeFixture(t, { entries: 1 })
  const customOut = path.join(fx2.root, 'custom-backups')
  const custom = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--json', '--db', fx2.dbPath, '--backups-dir', customOut, '--retain', '2', '--no-prune'],
    { encoding: 'utf8' }
  )
  assert.equal(custom.status, 0, custom.stderr)
  const customReport = JSON.parse(custom.stdout)
  assert.equal(customReport.ok, true)
  assert.equal(customReport.prune.enabled, false)
  assert.equal(customReport.prune.retain, 2)
  assert.ok(fs.existsSync(path.join(customOut, customReport.backup.fileName)))
})
