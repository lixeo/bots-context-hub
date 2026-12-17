// Cross-platform read-only SQLite snapshot (WAL copy + Node 24 VACUUM INTO rollback helper).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isRetryableBusyError, sleepSync } from './constants.mjs'
import { createStoreError } from './errors.mjs'

const SNAPSHOT_MAX_BYTES = 256n * 1024n * 1024n
const SNAPSHOT_ATTEMPTS = 3
const SOURCE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

function sourceStat(file, wal = false) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (stat && !stat.isFile()) {
    throw createStoreError(wal ? 'DB_SIDECAR' : 'DB_INVALID', 'Expected a regular SQLite file.')
  }
  return stat
}

function sameFile(a, b) {
  if (!a || !b) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function journalBusy() {
  return createStoreError('ROLLBACK_JOURNAL_ACTIVE', 'SQLite rollback journal is active or changed. Retry later.')
}

function idleJournalStat(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile()) throw journalBusy()
  if (stat.size === 0n) return stat // TRUNCATE
  // PERSIST invalidates the full 28-byte header. The magic alone can be
  // zero while SQLite is still preparing a journal for an active transaction.
  const header = Buffer.alloc(28)
  const fd = fs.openSync(file, SOURCE_READ_FLAGS)
  try {
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.some(byte => byte !== 0) || !sameFile(stat, fs.fstatSync(fd, { bigint: true }))) {
      throw journalBusy()
    }
  } finally {
    fs.closeSync(fd)
  }
  return stat
}

function buildNodeHelperEnv() {
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT
    if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC
    if (process.env.TEMP) env.TEMP = process.env.TEMP
    if (process.env.TMP) env.TMP = process.env.TMP
  }
  return env
}

// Execute rollback-mode SQLite snapshot in a separate Node 24+ process so SQLite
// enforces real shared-lock & hot-journal checks without touching parent POSIX locks.
const nodeRollbackSnapshotHelper = String.raw`
const fs = require('node:fs');
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  process.stderr.write('UNSUPPORTED');
  process.exit(2);
}
const [source, dest, limitRaw] = process.argv.slice(1);
const limit = BigInt(limitRaw);
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
try {
  const stat = fs.lstatSync(source, { bigint: true });
  if (!stat.isFile() || stat.size > limit || stat.size < 100n) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const header = Buffer.alloc(20);
  const fd = fs.openSync(source, readFlags);
  let bytesRead = 0;
  try { bytesRead = fs.readSync(fd, header, 0, 20, 0); } finally { fs.closeSync(fd); }
  if (bytesRead < 20) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const mode = header.readUInt16BE(18);
  if (mode === 0x0202) {
    process.stderr.write('IS_WAL');
    process.exit(2);
  }
  if (mode !== 0x0101) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const jStat = fs.lstatSync(source + '-journal', { bigint: true, throwIfNoEntry: false });
  if (jStat) {
    if (!jStat.isFile()) {
      process.stderr.write('ACTIVE');
      process.exit(2);
    }
    if (jStat.size > 0n) {
      const jBuf = Buffer.alloc(28);
      const jfd = fs.openSync(source + '-journal', readFlags);
      let jRead = 0;
      try { jRead = fs.readSync(jfd, jBuf, 0, 28, 0); } finally { fs.closeSync(jfd); }
      if (jRead !== 28 || jBuf.some((b) => b !== 0)) {
        process.stderr.write('ACTIVE');
        process.exit(2);
      }
    }
  }
} catch (err) {
  if (err && err.code === 'ENOENT') {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  if (err && err.code === 'EBUSY') {
    process.stderr.write('BUSY');
    process.exit(2);
  }
  process.stderr.write('IO_ERROR:' + (err && err.code ? err.code : 'IO'));
  process.exit(2);
}
let db;
try {
  db = new DatabaseSync(source, { readOnly: true, timeout: 250 });
  db.exec('PRAGMA temp_store = MEMORY');
  const escapedDest = dest.replaceAll("'", "''");
  db.exec("VACUUM INTO '" + escapedDest + "'");
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dest, 0o600); } catch {}
  }
} catch (err) {
  const msg = String((err && err.message) || err || '');
  const code = String((err && err.code) || '');
  if (/database is locked|SQLITE_BUSY/i.test(msg)) {
    process.stderr.write('BUSY');
  } else if (/attempt to write a readonly database|SQLITE_READONLY/i.test(msg)) {
    process.stderr.write('ACTIVE');
  } else if (code === 'ERR_UNKNOWN_BUILTIN_MODULE' || /Cannot find module ['"]node:sqlite['"]/i.test(msg)) {
    process.stderr.write('UNSUPPORTED');
  } else {
    const fsMatch = /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(msg) || /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(code);
    process.stderr.write('IO_ERROR:' + (fsMatch ? fsMatch[1] : 'SQLITE'));
  }
  process.exit(2);
} finally {
  try { db?.close(); } catch {}
}
`

function sanitizeFsErrorCode(err) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{2,24}$/.test(err.code) ? err.code : 'IO'
  return code
}

function snapshotIoError(reason) {
  return createStoreError('SNAPSHOT_IO_ERROR', `Snapshot I/O failed (${reason}). Check temp directory permissions and disk space.`)
}

function copyRollbackSnapshot(source, dest) {
  const unsupported = () => createStoreError('SNAPSHOT_UNSUPPORTED',
    'Non-WAL reads require a Node 24+ runtime with built-in node:sqlite support.')
  const result = spawnSync(
    process.execPath,
    ['-e', nodeRollbackSnapshotHelper, source, dest, String(SNAPSHOT_MAX_BYTES)],
    { env: buildNodeHelperEnv(), encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true }
  )
  if (result.status === 0) return true
  if (result.error?.code === 'ETIMEDOUT') throw createStoreError('SNAPSHOT_BUSY', 'Snapshot timed out. Retry later.')
  if (result.error?.code === 'ENOENT') throw unsupported()
  if (result.error) throw snapshotIoError(sanitizeFsErrorCode(result.error))
  const stderr = (result.stderr || '').trim()
  if (stderr === 'BUSY') throw createStoreError('SNAPSHOT_BUSY', 'SQLite database is busy. Retry later.')
  if (stderr === 'IS_WAL' || stderr === 'CHANGED') return false
  if (stderr === 'ACTIVE') throw journalBusy()
  if (stderr === 'UNSUPPORTED' || /ERR_UNKNOWN_BUILTIN_MODULE|Cannot find module ['"]node:sqlite['"]/i.test(stderr)) {
    throw unsupported()
  }
  const ioMatch = /^IO_ERROR(?::([A-Za-z0-9_]+))?$/.exec(stderr)
  if (ioMatch) throw snapshotIoError(ioMatch[1] ?? 'copy I/O')
  const knownCode = /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(stderr)?.[1]
  throw snapshotIoError(knownCode ?? `helper exit ${result.status ?? 'error'}`)
}

// Closing any descriptor for the same inode drops this process's POSIX
// record locks. Keep both header and main-file reads in a separate process.
function readSourcePrefix(file, bytes, output = 'pipe') {
  const options = { env: {}, timeout: output === 'pipe' ? 500 : 5000, maxBuffer: 1024,
    stdio: ['ignore', output, 'ignore'], windowsHide: true }
  let result = process.platform !== 'win32'
    ? spawnSync('/usr/bin/head', ['-c', String(bytes), file], options)
    : { error: { code: 'ENOENT' }, status: null, stdout: Buffer.alloc(0) }
  if (result.error?.code === 'ENOENT') {
    result = spawnSync(process.execPath, ['-e',
      'require("node:fs").createReadStream(process.argv[1], {end: Number(process.argv[2])-1}).pipe(process.stdout)',
      file, String(bytes)], { ...options, env: buildNodeHelperEnv() })
  }
  if (result.status !== 0) throw createStoreError('DB_HEADER', 'Unable to read SQLite source safely.')
  return result.stdout
}

function openSnapshotDest(dest) {
  try {
    return fs.openSync(dest, 'wx', 0o600)
  } catch (err) {
    throw snapshotIoError(sanitizeFsErrorCode(err))
  }
}

// Copy exactly the sampled length. A growing WAL must never extend the byte budget.
function copySnapshotFile(source, dest, stat, buffer, main = false) {
  if (main && process.platform !== 'win32') {
    const output = openSnapshotDest(dest)
    try {
      readSourcePrefix(source, stat.size, output)
      return fs.fstatSync(output, { bigint: true }).size === stat.size
    } finally { fs.closeSync(output) }
  }
  const input = fs.openSync(source, SOURCE_READ_FLAGS)
  try {
    if (!sameFile(stat, fs.fstatSync(input, { bigint: true }))) return false
    const output = openSnapshotDest(dest)
    try {
      let remaining = Number(stat.size)
      while (remaining > 0) {
        const n = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), null)
        if (!n) return false
        try {
          fs.writeFileSync(output, buffer.subarray(0, n))
        } catch (err) {
          throw snapshotIoError(sanitizeFsErrorCode(err))
        }
        remaining -= n
      }
    } finally {
      fs.closeSync(output)
    }
  } finally {
    fs.closeSync(input)
  }
  return true
}

function journalMode(file, source = false) {
  if (source && process.platform !== 'win32') {
    const header = readSourcePrefix(file, 20)
    return header.length === 20 ? header.readUInt16BE(18) : null
  }
  const fd = fs.openSync(file, SOURCE_READ_FLAGS)
  try {
    const header = Buffer.alloc(2)
    if (fs.readSync(fd, header, 0, 2, 18) !== 2) return null
    return header.readUInt16BE(0)
  } finally {
    fs.closeSync(fd)
  }
}

function removeSnapshot(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
}

class ReadonlySnapshot extends DatabaseSync {
  #dir

  constructor(tempDir) {
    super(path.join(tempDir, 'hub.sqlite'), { readOnly: true, timeout: 250 })
    this.#dir = tempDir
  }

  close() {
    if (!this.isOpen) return
    try {
      if (this.isTransaction) this.exec('ROLLBACK')
    } finally {
      try { super.close() } finally {
        removeSnapshot(this.#dir)
      }
    }
  }

  [Symbol.dispose]() {
    this.close()
  }
}

export function resolveSnapshotTempParent(source, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const hubHome = typeof env?.BOTS_CONTEXT_HUB_HOME === 'string' && env.BOTS_CONTEXT_HUB_HOME.trim()
      ? path.resolve(env.BOTS_CONTEXT_HUB_HOME.trim())
      : null
    const baseDir = hubHome ?? path.dirname(source)
    return path.join(baseDir, '.tmp-snapshots')
  }
  return os.tmpdir()
}

function openSnapshotAttempt(source) {
  const wal = source + '-wal'
  const journal = source + '-journal'
  const mainBefore = sourceStat(source)
  const walBefore = sourceStat(wal, true)
  const journalBefore = idleJournalStat(journal)
  if (!mainBefore) return null
  if (mainBefore.size + (walBefore?.size ?? 0n) > SNAPSHOT_MAX_BYTES) {
    throw createStoreError('DB_TOO_LARGE', 'Hub database and WAL exceed the 256 MiB snapshot budget.')
  }
  if (mainBefore.size < 100n) throw createStoreError('DB_INVALID', 'Incomplete SQLite database.')
  const mode = journalMode(source, true)
  if (!sameFile(mainBefore, sourceStat(source)) || !sameFile(walBefore, sourceStat(wal, true))) return null
  if (mode !== 0x0101 && mode !== 0x0202) throw createStoreError('DB_INVALID', 'Invalid SQLite journal mode.')
  if (walBefore && walBefore.size > 0n && walBefore.size < 32n) {
    throw createStoreError('DB_SIDECAR', 'Incomplete WAL header.')
  }

  let dir
  try {
    const tempParent = resolveSnapshotTempParent(source)
    if (process.platform === 'win32') {
      fs.mkdirSync(tempParent, { recursive: true, mode: 0o700 })
    }
    dir = fs.mkdtempSync(path.join(tempParent, 'context-hub-read-'))
    fs.chmodSync(dir, 0o700)
  } catch (err) {
    if (dir) removeSnapshot(dir)
    throw snapshotIoError(sanitizeFsErrorCode(err))
  }
  const file = path.join(dir, 'hub.sqlite')
  let db
  let ready = false
  try {
    if (mode === 0x0202) {
      if (journalBefore) throw journalBusy()
      const buffer = Buffer.allocUnsafe(256 * 1024)
      if (!copySnapshotFile(source, file, mainBefore, buffer, true)) return null
      if (walBefore && !copySnapshotFile(wal, file + '-wal', walBefore, buffer)) return null
      if (!sameFile(walBefore, sourceStat(wal, true))) return null
    } else if (!copyRollbackSnapshot(source, file)) {
      return null
    }
    if (journalMode(file) !== mode || !sameFile(mainBefore, sourceStat(source))) return null
    db = new ReadonlySnapshot(dir)
    db.exec('PRAGMA query_only = ON; BEGIN DEFERRED')
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
    if (!sameFile(journalBefore, idleJournalStat(journal))) throw journalBusy()
    if (!sameFile(mainBefore, sourceStat(source)) || !sameFile(walBefore, sourceStat(wal, true))) return null
    ready = true
    return db
  } finally {
    if (!ready) {
      if (db) db.close()
      else removeSnapshot(dir)
    }
  }
}

export function openReadonlyDatabase(dbPath) {
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })) return null
  const source = fs.realpathSync(dbPath)
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    if (attempt) sleepSync(attempt * 10)
    try {
      const db = openSnapshotAttempt(source)
      if (db) return db
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      if ((err?.code === 'ROLLBACK_JOURNAL_ACTIVE' || err?.code === 'SNAPSHOT_BUSY') &&
          attempt + 1 < SNAPSHOT_ATTEMPTS) continue
      if (isRetryableBusyError(err)) throw createStoreError('SNAPSHOT_BUSY', 'SQLite database is busy. Retry later.')
      throw err
    }
  }
  throw createStoreError('DB_UNSTABLE', 'Hub database or WAL changed during all snapshot attempts. Retry later.')
}
