#!/usr/bin/env node
// Manual Context Hub backup CLI: snapshot VACUUM backup, 0600 + sha256 sidecar, prune retention.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupDatabase, HUB_BACKUP_FILE_RE, resolveDbPath } from '../mcp/store.mjs'

export const HUB_BACKUP_SCHEMA_VERSION = 1
export const DEFAULT_RETAIN = 7
const MIN_RETAIN = 1
const MAX_RETAIN = 1000
const BACKUP_DIR_LABEL = 'backups/hub'

const SAFE_ERROR_MESSAGES = Object.freeze({
  INVALID_ARGS: '无效的命令行参数。',
  INVALID_RETAIN: '保留份数必须是 1..1000 的整数。',
  BACKUP_SOURCE_MISSING: '备份源数据库不存在或不是普通文件。',
  BACKUP_DEST_DIR_INVALID: '备份目标目录无效。',
  BACKUP_SNAPSHOT_PATH_UNAVAILABLE: '无法访问私有快照副本。',
  BACKUP_VACUUM_FAILED: '无法生成备份快照。',
  BACKUP_VERIFY_FAILED: '备份校验失败。',
  BACKUP_DEST_EXISTS: '目标备份文件已存在，未覆盖。',
  BACKUP_PUBLISH_FAILED: '无法发布备份文件。',
  BACKUP_INVALID_PARAMS: '备份参数无效。',
  DB_TOO_LARGE: '数据库或 WAL 超过快照大小上限。',
  DB_INVALID: '数据库文件无效。',
  DB_SIDECAR: '数据库 WAL 侧车异常。',
  DB_HEADER: '数据库头无效。',
  ROLLBACK_JOURNAL_ACTIVE: '数据库回滚日志处于活动状态。',
  SNAPSHOT_BUSY: '数据库快照忙，请稍后重试。',
  SNAPSHOT_IO_ERROR: '快照 I/O 失败。',
  SNAPSHOT_UNSUPPORTED: '当前运行时无法执行快照读取。',
  DB_UNSTABLE: '数据库在快照期间发生变化。',
  BACKUP_FAILED: '备份失败。'
})

const USAGE = `hub-backup: create a single-file Context Hub backup and prune old backups

Usage:
  node scripts/hub-backup.mjs [--json] [--db <path>] [--backups-dir <path>] [--retain <n>] [--no-prune] [--help]

Options:
  --json                Print machine-readable JSON result
  --db <path>           Source hub database (default: resolved Context Hub DB)
  --backups-dir <path>  Backup directory (default: backups/hub beside DB)
  --retain <n>          Keep newest n backups, 1..1000 (default: 7)
  --no-prune            Skip old-backup pruning
  --help                Show this help
`

function safeIso(value) {
  try {
    const ms = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : Date.now()
    return new Date(ms).toISOString()
  } catch {
    return new Date().toISOString()
  }
}

function sanitizeErrorCode(err) {
  const raw = typeof err?.code === 'string' ? err.code : ''
  return Object.hasOwn(SAFE_ERROR_MESSAGES, raw) ? raw : 'BACKUP_FAILED'
}

function makeFailureResult(code, createdAt) {
  const safeCode = Object.hasOwn(SAFE_ERROR_MESSAGES, code) ? code : 'BACKUP_FAILED'
  return {
    schemaVersion: HUB_BACKUP_SCHEMA_VERSION,
    ok: false,
    createdAt,
    error: { code: safeCode, message: SAFE_ERROR_MESSAGES[safeCode] }
  }
}

function makeCliError(code) {
  return Object.assign(new Error(SAFE_ERROR_MESSAGES[code] ?? SAFE_ERROR_MESSAGES.BACKUP_FAILED), { code })
}

function ensureBackupDir(destDir, warnings) {
  const existing = fs.lstatSync(destDir, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw makeCliError('BACKUP_DEST_DIR_INVALID')
  } else {
    try {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 })
    } catch {
      throw makeCliError('BACKUP_DEST_DIR_INVALID')
    }
    const created = fs.lstatSync(destDir, { throwIfNoEntry: false })
    if (!created || created.isSymbolicLink() || !created.isDirectory()) throw makeCliError('BACKUP_DEST_DIR_INVALID')
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(destDir, 0o700)
    } catch {
      warnings.push('BACKUP_DIR_CHMOD_FAILED')
    }
  }
}

function listBackupFiles(backupsDir) {
  let entries = []
  try {
    entries = fs.readdirSync(backupsDir, { withFileTypes: true })
  } catch {
    return null
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !HUB_BACKUP_FILE_RE.test(entry.name)) continue
    const fullPath = path.join(backupsDir, entry.name)
    try {
      const stat = fs.lstatSync(fullPath)
      if (stat.isFile() && !stat.isSymbolicLink()) {
        files.push({ fileName: entry.name, fullPath, stamp: entry.name.slice(4, 20) })
      }
    } catch {
      // Skip vanished or unreadable backup entries.
    }
  }
  return files
}

function pruneBackups(backupsDir, retain, newFileName, warnings) {
  const files = listBackupFiles(backupsDir)
  if (files === null) {
    warnings.push('PRUNE_SCAN_FAILED')
    return { enabled: true, retain, scanned: 0, kept: 0, removed: [], warnings }
  }
  files.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.fileName.localeCompare(a.fileName))
  const newestFileName = files[0]?.fileName ?? null
  const keep = new Set(files.slice(0, retain).map((item) => item.fileName))
  if (newestFileName) keep.add(newestFileName)
  if (newFileName) keep.add(newFileName)
  const removed = []
  for (const item of files) {
    if (keep.has(item.fileName) || item.fileName === newestFileName) continue
    try {
      fs.unlinkSync(item.fullPath)
    } catch {
      warnings.push(`PRUNE_DELETE_FAILED:${item.fileName}`)
      continue
    }
    let sidecarRemoved = false
    const sidecarPath = `${item.fullPath}.sha256`
    try {
      const stat = fs.lstatSync(sidecarPath, { throwIfNoEntry: false })
      if (stat && stat.isFile() && !stat.isSymbolicLink()) {
        try {
          fs.unlinkSync(sidecarPath)
          sidecarRemoved = true
        } catch {
          warnings.push(`PRUNE_DELETE_FAILED:${item.fileName}.sha256`)
        }
      }
    } catch {
      warnings.push(`PRUNE_DELETE_FAILED:${item.fileName}.sha256`)
    }
    removed.push({ fileName: item.fileName, sidecarRemoved })
  }
  return {
    enabled: true,
    retain,
    scanned: files.length,
    kept: files.length - removed.length,
    removed,
    warnings
  }
}

function scanWithoutPrune(backupsDir, retain, warnings) {
  const files = listBackupFiles(backupsDir)
  if (files === null) {
    warnings.push('PRUNE_SCAN_FAILED')
    return { enabled: false, retain, scanned: 0, kept: 0, removed: [], warnings }
  }
  return { enabled: false, retain, scanned: files.length, kept: files.length, removed: [], warnings }
}

export function exitCodeForResult(result) {
  if (!result || result.ok !== true) return 2
  if (Array.isArray(result.prune?.warnings) && result.prune.warnings.length > 0) return 1
  return 0
}

export function formatHubBackupResult(result) {
  if (!result || result.ok !== true) {
    const code = result?.error?.code ?? 'BACKUP_FAILED'
    const message = result?.error?.message ?? SAFE_ERROR_MESSAGES.BACKUP_FAILED
    return `hub-backup: error ${code}: ${message}`
  }
  const lines = [
    `hub-backup: created ${result.backup.fileName} (${result.backup.bytes} bytes, sha256 ${result.backup.sha256})`,
    `hub-backup: prune kept=${result.prune.kept} removed=${result.prune.removed.length}`
  ]
  for (const warning of result.prune.warnings ?? []) {
    lines.push(`hub-backup: warning ${warning}`)
  }
  return lines.join('\n')
}

export function runHubBackup(options = {}) {
  const opts = options ?? {}
  const createdAt = safeIso(opts.nowMs)
  const dbPath = typeof opts.dbPath === 'string' && opts.dbPath.trim()
    ? path.resolve(opts.dbPath.trim())
    : resolveDbPath()
  const backupsDir = typeof opts.backupsDir === 'string' && opts.backupsDir.trim()
    ? path.resolve(opts.backupsDir.trim())
    : path.join(path.dirname(dbPath), 'backups', 'hub')
  const retain = opts.retain === undefined ? DEFAULT_RETAIN : opts.retain
  if (!Number.isInteger(retain) || retain < MIN_RETAIN || retain > MAX_RETAIN) {
    return makeFailureResult('INVALID_RETAIN', createdAt)
  }
  const prune = opts.prune === undefined ? true : Boolean(opts.prune)
  const warnings = []
  try {
    ensureBackupDir(backupsDir, warnings)
  } catch (err) {
    return makeFailureResult(sanitizeErrorCode(err), createdAt)
  }

  let backup
  try {
    backup = backupDatabase(dbPath, backupsDir, { nowMs: opts.nowMs })
  } catch (err) {
    return makeFailureResult(sanitizeErrorCode(err), createdAt)
  }

  let pruneInfo
  try {
    pruneInfo = prune
      ? pruneBackups(backupsDir, retain, backup.fileName, warnings)
      : scanWithoutPrune(backupsDir, retain, warnings)
  } catch {
    warnings.push('PRUNE_SCAN_FAILED')
    pruneInfo = { enabled: prune, retain, scanned: 0, kept: 0, removed: [], warnings }
  }

  return {
    schemaVersion: HUB_BACKUP_SCHEMA_VERSION,
    ok: true,
    createdAt: safeIso(backup.createdAtMs),
    backupDir: BACKUP_DIR_LABEL,
    backup: {
      fileName: backup.fileName,
      sidecarFileName: backup.sidecarFileName,
      sha256: backup.sha256,
      bytes: backup.bytes,
      counts: backup.counts,
      userVersion: backup.userVersion
    },
    prune: pruneInfo
  }
}

function parseCliArgs(argv) {
  const jsonRequested = argv.includes('--json')
  const opts = { dbPath: undefined, backupsDir: undefined, retain: DEFAULT_RETAIN, prune: true }
  const fail = (code) => ({ ok: false, json: jsonRequested, errorCode: code })
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') continue
    if (arg === '--no-prune') {
      opts.prune = false
      continue
    }
    if (arg === '--db' || arg === '--backups-dir' || arg === '--retain') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) return fail('INVALID_ARGS')
      i += 1
      if (arg === '--db') opts.dbPath = value
      else if (arg === '--backups-dir') opts.backupsDir = value
      else {
        if (!/^\d+$/.test(value)) return fail('INVALID_RETAIN')
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < MIN_RETAIN || parsed > MAX_RETAIN) return fail('INVALID_RETAIN')
        opts.retain = parsed
      }
      continue
    }
    return fail('INVALID_ARGS')
  }
  return { ok: true, json: jsonRequested, opts }
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirect) {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(USAGE)
    process.exitCode = 0
  } else {
    const parsed = parseCliArgs(argv)
    const result = parsed.ok
      ? runHubBackup({
          dbPath: parsed.opts.dbPath,
          backupsDir: parsed.opts.backupsDir,
          retain: parsed.opts.retain,
          prune: parsed.opts.prune
        })
      : makeFailureResult(parsed.errorCode, safeIso(undefined))
    if (parsed.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    else process.stdout.write(`${formatHubBackupResult(result)}\n`)
    process.exitCode = exitCodeForResult(result)
  }
}
