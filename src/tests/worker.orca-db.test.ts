// Offline unit tests for openReadonlyOrcaDb large-DB zero-copy routing and B1 zero-shm redline.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import { openReadonlyOrcaDb } from '../worker/orca-db'
import { createTempRoot } from './helpers'

test('openReadonlyOrcaDb: large cold WAL (without -shm) refuses direct open with zero -shm residue and sanitized warning', () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'agent-session-domain.db')
  const writer = new DatabaseSync(dbPath)
  writer.exec('PRAGMA journal_mode = WAL;')
  writer.exec('CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES (\'a\');')
  const walBackup = path.join(root, 'wal-copy')
  fs.copyFileSync(`${dbPath}-wal`, walBackup)
  writer.close()

  // Simulate cold WAL: -wal exists without -shm
  fs.copyFileSync(walBackup, `${dbPath}-wal`)
  fs.rmSync(walBackup, { force: true })
  fs.rmSync(`${dbPath}-shm`, { force: true })
  const beforeFiles = fs.readdirSync(root).sort()
  assert.deepEqual(beforeFiles, ['agent-session-domain.db', 'agent-session-domain.db-wal'])

  const warnings: string[] = []
  const db = openReadonlyOrcaDb(dbPath, 'agent-session-domain.db', warnings, { maxSnapshotBytes: 1024 })
  assert.equal(db, null)
  assert.deepEqual(fs.readdirSync(root).sort(), beforeFiles)
  assert.equal(fs.existsSync(`${dbPath}-shm`), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /缺少 -shm/)
  assert.ok(!warnings[0].includes(root))
})

test('openReadonlyOrcaDb: large active WAL (with existing -shm) performs zero-copy read-only query without mutating directory file set', () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'agent-session-domain.db')
  const liveWriter = new DatabaseSync(dbPath)
  try {
    liveWriter.exec('PRAGMA journal_mode = WAL;')
    liveWriter.exec('CREATE TABLE records (session_id TEXT PRIMARY KEY); INSERT INTO records VALUES (\'sess-live-1\');')
    assert.equal(fs.existsSync(`${dbPath}-shm`), true)
    const beforeFiles = fs.readdirSync(root).sort()

    const warnings: string[] = []
    const ro = openReadonlyOrcaDb(dbPath, 'agent-session-domain.db', warnings, { maxSnapshotBytes: 1024 })
    assert.ok(ro)
    try {
      const row = ro.prepare('SELECT session_id FROM records WHERE session_id = ?').get('sess-live-1') as
        | { session_id: string }
        | undefined
      assert.equal(row?.session_id, 'sess-live-1')
      // PRAGMA query_only = ON must reject any write attempt
      assert.throws(() => ro.exec("INSERT INTO records VALUES ('should-fail')"))
    } finally {
      ro.close()
    }
    assert.deepEqual(warnings, [])
    assert.deepEqual(fs.readdirSync(root).sort(), beforeFiles)
  } finally {
    liveWriter.close()
  }
})

test('openReadonlyOrcaDb: large clean non-WAL DB uses immutable URI read-only open with zero sidecars created, and rejects symlinks & >4GiB ceiling', () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'clean-large.db')
  const writer = new DatabaseSync(dbPath)
  writer.exec('CREATE TABLE meta (k TEXT PRIMARY KEY); INSERT INTO meta VALUES (\'ok\');')
  writer.close()
  const beforeFiles = fs.readdirSync(root).sort()
  assert.deepEqual(beforeFiles, ['clean-large.db'])

  const warnings: string[] = []
  const ro = openReadonlyOrcaDb(dbPath, 'clean-large.db', warnings, { maxSnapshotBytes: 1024 })
  assert.ok(ro)
  try {
    const row = ro.prepare('SELECT k FROM meta').get() as { k: string } | undefined
    assert.equal(row?.k, 'ok')
  } finally {
    ro.close()
  }
  assert.deepEqual(warnings, [])
  assert.deepEqual(fs.readdirSync(root).sort(), beforeFiles)

  // Exceeding hard large-DB ceiling degrades cleanly with sanitized warning
  const capWarnings: string[] = []
  const capped = openReadonlyOrcaDb(dbPath, 'clean-large.db', capWarnings, {
    maxSnapshotBytes: 100,
    maxLargeDbBytes: 100
  })
  assert.equal(capped, null)
  assert.ok(capWarnings.some((w) => /安全上限/.test(w)))
  assert.ok(!JSON.stringify(capWarnings).includes(root))

  // Symlinked DB path is strictly refused with sanitized warning.
  // On Windows without symlink privilege, a directory junction (also a reparse point) is refused the same way.
  const symPath = path.join(root, 'link.db')
  let symlinkPathAvailable = true
  try {
    fs.symlinkSync(dbPath, symPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? ''
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(code)) {
      const junctionTarget = path.join(root, 'link-target')
      fs.mkdirSync(junctionTarget, { recursive: true })
      try {
        fs.symlinkSync(junctionTarget, symPath, 'junction')
      } catch (junctionErr) {
        const junctionCode = (junctionErr as NodeJS.ErrnoException | undefined)?.code ?? ''
        if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(junctionCode)) {
          symlinkPathAvailable = false
        } else {
          throw junctionErr
        }
      }
    } else {
      throw err
    }
  }
  if (symlinkPathAvailable) {
    const symWarnings: string[] = []
    const symDb = openReadonlyOrcaDb(symPath, 'link.db', symWarnings, { maxSnapshotBytes: 1024 })
    assert.equal(symDb, null)
    assert.ok(symWarnings.some((w) => /符号链接/.test(w)))
    assert.ok(!JSON.stringify(symWarnings).includes(root))
  }
})
