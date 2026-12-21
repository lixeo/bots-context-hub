#!/usr/bin/env node
// Read-only Context Hub doctor: snapshot-based SQLite/FS checks, JSON report, exit codes 0/1/2.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  formatHandle,
  MAX_SSOT_LIST_ITEMS,
  openReadonlyDatabase,
  resolveDbPath
} from '../mcp/store.mjs'

export const HUB_DOCTOR_SCHEMA_VERSION = 1
export const MAX_REPORTED_HANDLES = 10
export const SSOT_WARN_THRESHOLD = 80
export const SSOT_FAIL_THRESHOLD = MAX_SSOT_LIST_ITEMS
const BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const DB_LABEL = 'hub.sqlite'
const BACKUP_LABEL = 'backups/hub'

function makeCheck(id, severity, code, summary, details = {}) {
  return { id, severity, code, summary, details }
}

function summarize(checks) {
  const summary = { ok: 0, warn: 0, fail: 0 }
  for (const item of checks) summary[item.severity] += 1
  return summary
}

function makeReport(generatedAt, checks) {
  return { schemaVersion: HUB_DOCTOR_SCHEMA_VERSION, generatedAt, summary: summarize(checks), checks }
}

function sanitizedErrorCode(err) {
  const raw = typeof err?.code === 'string' ? err.code : ''
  return /^[A-Z][A-Z0-9_]{1,40}$/.test(raw) ? raw : 'ERROR'
}

function firstColumnValue(row) {
  return row ? Object.values(row)[0] : null
}

function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type IN ('table','virtual table','view') AND name = ? LIMIT 1").get(name)
    )
  } catch {
    return false
  }
}

function quoteFtsPhrase(value) {
  return `"${String(value).replaceAll('"', '""')}"`
}

function createHandleBudget(limit = MAX_REPORTED_HANDLES) {
  const seen = new Set()
  return {
    claim(scope, key, fallbackId) {
      const safeScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'unknown'
      const safeKey = typeof key === 'string' && key.trim()
        ? key.trim()
        : String(fallbackId ?? 'unknown').slice(0, 36)
      const handle = formatHandle(safeScope, safeKey)
      if (seen.has(handle)) return { handle, allowed: true, added: false }
      if (seen.size >= limit) return { handle, allowed: false, added: false }
      seen.add(handle)
      return { handle, allowed: true, added: true }
    }
  }
}

function checkIntegrity(db) {
  const integrityRows = db.prepare('PRAGMA integrity_check').all()
  const quickRows = db.prepare('PRAGMA quick_check').all()
  const integrityOk = integrityRows.length === 1 && firstColumnValue(integrityRows[0]) === 'ok'
  const quickOk = quickRows.length === 1 && firstColumnValue(quickRows[0]) === 'ok'
  const ok = integrityOk && quickOk
  return makeCheck(
    'integrity',
    ok ? 'ok' : 'fail',
    ok ? 'INTEGRITY_OK' : 'INTEGRITY_FAILED',
    ok ? 'integrity_check 与 quick_check 均通过' : '数据库完整性检查未通过',
    { integrity_check: integrityOk ? 'ok' : 'failed', quick_check: quickOk ? 'ok' : 'failed' }
  )
}

function checkFtsDrift(db, handleBudget) {
  const hasEntries = tableExists(db, 'entries')
  const hasFts = tableExists(db, 'entries_fts')
  if (!hasEntries || !hasFts) {
    return makeCheck('fts_drift', 'fail', 'FTS_SCHEMA_MISSING', 'entries 或 entries_fts 表缺失', {
      entries_table: hasEntries,
      fts_table: hasFts
    })
  }
  const entriesCount = Number(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count)
  const ftsCount = Number(db.prepare('SELECT COUNT(*) AS count FROM entries_fts').get().count)
  const missingCount = Number(
    db.prepare(
      `SELECT COUNT(*) AS count FROM entries e
       LEFT JOIN entries_fts f ON f.entry_id = e.id
       WHERE f.entry_id IS NULL`
    ).get().count
  )
  const orphanCount = Number(
    db.prepare(
      `SELECT COUNT(*) AS count FROM entries_fts f
       LEFT JOIN entries e ON e.id = f.entry_id
       WHERE e.id IS NULL`
    ).get().count
  )
  let duplicateCount = 0
  for (const row of db.prepare(
    'SELECT entry_id, COUNT(*) AS count FROM entries_fts GROUP BY entry_id HAVING COUNT(*) > 1'
  ).all()) {
    duplicateCount += Number(row.count) - 1
  }
  const mismatchWhere = `e.scope IS NOT f.scope OR e.key IS NOT f.key OR e.title IS NOT f.title
    OR e.summary IS NOT f.summary OR e.content IS NOT f.content`
  const mismatchCount = Number(
    db.prepare(
      `SELECT COUNT(*) AS count FROM entries e JOIN entries_fts f ON f.entry_id = e.id WHERE ${mismatchWhere}`
    ).get().count
  )

  const handles = []
  const record = (row) => {
    const claimed = handleBudget.claim(row.scope, row.key, row.entry_id)
    if (claimed.added) handles.push(claimed.handle)
  }
  for (const row of db.prepare(
    `SELECT e.scope AS scope, e.key AS key FROM entries e
     LEFT JOIN entries_fts f ON f.entry_id = e.id
     WHERE f.entry_id IS NULL ORDER BY e.scope, e.key LIMIT ?`
  ).all(MAX_REPORTED_HANDLES)) {
    record(row)
  }
  for (const row of db.prepare(
    `SELECT f.scope AS scope, f.key AS key, f.entry_id AS entry_id FROM entries_fts f
     LEFT JOIN entries e ON e.id = f.entry_id
     WHERE e.id IS NULL ORDER BY f.scope, f.key, f.entry_id LIMIT ?`
  ).all(MAX_REPORTED_HANDLES)) {
    record(row)
  }
  for (const row of db.prepare(
    `SELECT f.scope AS scope, f.key AS key, f.entry_id AS entry_id FROM entries_fts f
     WHERE f.entry_id IN (SELECT entry_id FROM entries_fts GROUP BY entry_id HAVING COUNT(*) > 1)
     ORDER BY f.scope, f.key, f.entry_id LIMIT ?`
  ).all(MAX_REPORTED_HANDLES)) {
    record(row)
  }
  for (const row of db.prepare(
    `SELECT e.scope AS scope, e.key AS key FROM entries e JOIN entries_fts f ON f.entry_id = e.id
     WHERE ${mismatchWhere} ORDER BY e.scope, e.key LIMIT ?`
  ).all(MAX_REPORTED_HANDLES)) {
    record(row)
  }

  const drift = entriesCount !== ftsCount || missingCount > 0 || orphanCount > 0 ||
    duplicateCount > 0 || mismatchCount > 0
  return makeCheck(
    'fts_drift',
    drift ? 'fail' : 'ok',
    drift ? 'FTS_DRIFT_DETECTED' : 'FTS_DRIFT_NONE',
    drift
      ? `检测到 FTS 漂移（missing=${missingCount}, orphan=${orphanCount}, duplicate=${duplicateCount}, mismatch=${mismatchCount}）`
      : 'entries 与 entries_fts 一致',
    {
      entries: entriesCount,
      entries_fts: ftsCount,
      missing: missingCount,
      orphan: orphanCount,
      duplicate: duplicateCount,
      content_mismatch: mismatchCount,
      handles
    }
  )
}

function runDeepFtsIntegrityCheck(db) {
  const main = db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')
  if (!main || typeof main.file !== 'string' || !main.file) {
    throw Object.assign(new Error('Snapshot path unavailable'), { code: 'DEEP_COPY_UNAVAILABLE' })
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-doctor-deep-'))
  try {
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
    const dest = path.join(dir, 'hub.sqlite')
    for (const suffix of ['', '-wal']) {
      const src = `${main.file}${suffix}`
      if (!fs.existsSync(src)) continue
      const dst = `${dest}${suffix}`
      fs.copyFileSync(src, dst)
      if (process.platform !== 'win32') fs.chmodSync(dst, 0o600)
    }
    const writable = new DatabaseSync(dest)
    try {
      writable.exec('PRAGMA busy_timeout = 1000;')
      writable.prepare("INSERT INTO entries_fts(entries_fts) VALUES('integrity-check')").run()
    } finally {
      writable.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function checkFtsSmoke(db, deep, handleBudget) {
  if (!tableExists(db, 'entries') || !tableExists(db, 'entries_fts')) {
    return makeCheck('fts_smoke', 'fail', 'FTS_SCHEMA_MISSING', 'entries 或 entries_fts 表缺失', {
      tested: false,
      deep
    })
  }
  const total = Number(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count)
  if (total === 0) {
    return makeCheck('fts_smoke', 'ok', 'FTS_SMOKE_EMPTY', '无条目可做 FTS 冒烟', {
      tested: false,
      entries: 0,
      deep
    })
  }
  const healthyCandidates = db.prepare(
    `SELECT DISTINCT e.scope AS scope, e.key AS key FROM entries e
     JOIN entries_fts f ON f.entry_id = e.id
     WHERE e.key IS NOT NULL AND TRIM(e.key) <> '' ORDER BY e.scope, e.key LIMIT 5`
  ).all()
  const candidates = healthyCandidates.length > 0
    ? healthyCandidates
    : db.prepare(
      "SELECT scope, key FROM entries WHERE key IS NOT NULL AND TRIM(key) <> '' ORDER BY scope, key LIMIT 5"
    ).all()
  let sampleRow = null
  let matches = 0
  let tried = 0
  for (const row of candidates) {
    tried += 1
    try {
      const hit = db.prepare('SELECT COUNT(*) AS count FROM entries_fts WHERE entries_fts MATCH ?').get(
        quoteFtsPhrase(row.key)
      )
      const count = Number(hit?.count ?? 0)
      if (count > 0) {
        sampleRow = row
        matches = count
        break
      }
    } catch {
      // Try the next candidate key if this phrase is not a valid FTS query.
    }
  }
  if (sampleRow === null) {
    return makeCheck('fts_smoke', 'fail', 'FTS_SMOKE_NO_HIT', 'FTS 冒烟查询未命中任何现有条目', {
      tested: true,
      candidates: tried,
      matches: 0,
      deep
    })
  }
  const claimed = handleBudget.claim(sampleRow.scope, sampleRow.key)
  const details = {
    tested: true,
    candidates: tried,
    matches,
    handle: claimed.allowed ? claimed.handle : null,
    deep: Boolean(deep)
  }
  if (!claimed.allowed) details.handle_omitted = true
  if (deep) {
    try {
      runDeepFtsIntegrityCheck(db)
      details.fts_integrity = 'ok'
    } catch (err) {
      return makeCheck('fts_smoke', 'fail', 'FTS_INTEGRITY_FAILED', '私有可写副本 FTS integrity-check 失败', {
        ...details,
        fts_integrity: 'failed',
        error_code: sanitizedErrorCode(err)
      })
    }
  }
  return makeCheck('fts_smoke', 'ok', 'FTS_SMOKE_OK', 'FTS MATCH 冒烟通过', details)
}

function checkAuthors(db) {
  if (!tableExists(db, 'entries')) {
    return makeCheck('authors', 'fail', 'ENTRIES_TABLE_MISSING', 'entries 表缺失', {})
  }
  const row = db.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN author_bot IS NULL OR TRIM(author_bot) = '' THEN 1 ELSE 0 END) AS missing
     FROM entries`
  ).get()
  const totalEntries = Number(row?.total ?? 0)
  const missingAuthors = Number(row?.missing ?? 0)
  if (missingAuthors > 0) {
    return makeCheck(
      'authors',
      'warn',
      'AUTHORS_MISSING',
      `存在 ${missingAuthors} 条缺失 author_bot 的条目`,
      { total_entries: totalEntries, missing_authors: missingAuthors }
    )
  }
  return makeCheck('authors', 'ok', 'AUTHORS_OK', '所有条目均有 author_bot', {
    total_entries: totalEntries,
    missing_authors: 0
  })
}

function parseListField(raw) {
  if (typeof raw !== 'string') return { count: 0, valid: false }
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? { count: parsed.length, valid: true } : { count: 0, valid: false }
  } catch {
    return { count: 0, valid: false }
  }
}

function ssotSeverityForCount(count) {
  if (count >= SSOT_FAIL_THRESHOLD) return 'fail'
  if (count >= SSOT_WARN_THRESHOLD) return 'warn'
  return 'ok'
}

function severityRank(severity) {
  return severity === 'fail' ? 2 : severity === 'warn' ? 1 : 0
}

function maxSeverity(a, b) {
  return severityRank(a) >= severityRank(b) ? a : b
}

function checkSsotCaps(db) {
  const base = { warn_threshold: SSOT_WARN_THRESHOLD, fail_threshold: SSOT_FAIL_THRESHOLD }
  if (!tableExists(db, 'ssot')) {
    return makeCheck('ssot_caps', 'warn', 'SSOT_TABLE_MISSING', '未发现 ssot 表', {
      ...base,
      invalid_scopes: 0,
      scopes: []
    })
  }
  const rows = db.prepare(
    'SELECT scope, decisions_json, constraints_json, open_questions_json FROM ssot ORDER BY scope'
  ).all()
  const scopes = rows.map((row) => {
    const fields = [
      ['decisions', row.decisions_json],
      ['constraints', row.constraints_json],
      ['open_questions', row.open_questions_json]
    ].map(([name, raw]) => [name, parseListField(raw)])
    const invalidLists = fields.filter(([, parsed]) => !parsed.valid).map(([name]) => name)
    let severity = 'ok'
    for (const [, parsed] of fields) severity = maxSeverity(severity, ssotSeverityForCount(parsed.count))
    if (invalidLists.length > 0) severity = maxSeverity(severity, 'warn')
    const counts = Object.fromEntries(fields.map(([name, parsed]) => [name, parsed.count]))
    const item = {
      scope: String(row.scope),
      decisions: counts.decisions,
      constraints: counts.constraints,
      open_questions: counts.open_questions,
      severity
    }
    if (invalidLists.length > 0) item.invalid_lists = invalidLists
    return item
  })
  scopes.sort((a, b) => {
    const maxA = Math.max(a.decisions, a.constraints, a.open_questions)
    const maxB = Math.max(b.decisions, b.constraints, b.open_questions)
    return severityRank(b.severity) - severityRank(a.severity) || maxB - maxA || a.scope.localeCompare(b.scope)
  })
  const failScopes = scopes.filter((item) => item.severity === 'fail').length
  const warnScopes = scopes.filter((item) => item.severity === 'warn').length
  const invalidScopes = scopes.filter((item) => Array.isArray(item.invalid_lists) && item.invalid_lists.length > 0).length
  const severity = failScopes > 0 ? 'fail' : warnScopes > 0 ? 'warn' : 'ok'
  const code = failScopes > 0
    ? 'SSOT_CAP_EXCEEDED'
    : invalidScopes > 0
      ? 'SSOT_LIST_INVALID'
      : warnScopes > 0
        ? 'SSOT_CAP_NEAR'
        : 'SSOT_CAPS_OK'
  const summaryParts = []
  if (failScopes > 0) summaryParts.push(`fail scope ${failScopes} 个`)
  if (warnScopes > 0) summaryParts.push(`warn scope ${warnScopes} 个`)
  if (invalidScopes > 0) summaryParts.push(`非法列表 JSON scope ${invalidScopes} 个`)
  const summary = summaryParts.length > 0
    ? `SSOT 检查异常：${summaryParts.join('，')}`
    : 'SSOT 列表计数均在阈值内'
  return makeCheck('ssot_caps', severity, code, summary, {
    ...base,
    fail_scopes: failScopes,
    warn_scopes: warnScopes,
    invalid_scopes: invalidScopes,
    scopes
  })
}

function checkStorageMeta(db, dbPath) {
  // Windows exposes synthesized 0666/0444 bits in stat.mode instead of POSIX permissions or real ACLs.
  const windows = process.platform === 'win32'
  const details = {
    journal_mode: String(firstColumnValue(db.prepare('PRAGMA journal_mode').get()) ?? 'unknown'),
    user_version: Number(firstColumnValue(db.prepare('PRAGMA user_version').get()) ?? 0),
    page_count: Number(firstColumnValue(db.prepare('PRAGMA page_count').get()) ?? 0),
    page_size: Number(firstColumnValue(db.prepare('PRAGMA page_size').get()) ?? 0),
    freelist_count: Number(firstColumnValue(db.prepare('PRAGMA freelist_count').get()) ?? 0),
    wal_bytes: 0,
    files: [],
    unsafe_permissions: [],
    permission_check: windows ? 'skipped_windows_acl' : 'posix_mode_bits',
    permission_checked: !windows,
    acl_checked: false
  }
  const specs = [
    { name: DB_LABEL, file: dbPath },
    { name: 'hub.sqlite-wal', file: `${dbPath}-wal` },
    { name: 'hub.sqlite-shm', file: `${dbPath}-shm` }
  ]
  for (const spec of specs) {
    const stat = fs.lstatSync(spec.file, { throwIfNoEntry: false })
    if (!stat) {
      details.files.push({
        name: spec.name,
        exists: false,
        mode: null,
        safe: true,
        permission_checked: !windows
      })
      continue
    }
    const rawMode = stat.mode & 0o777
    const safe = windows ? true : (rawMode & 0o077) === 0
    if (!safe) details.unsafe_permissions.push(spec.name)
    if (spec.name === 'hub.sqlite-wal' && stat.isFile()) details.wal_bytes = stat.size
    details.files.push({
      name: spec.name,
      exists: true,
      mode: windows ? null : rawMode.toString(8).padStart(3, '0'),
      safe,
      permission_checked: !windows,
      size_bytes: stat.size
    })
  }
  if (details.unsafe_permissions.length > 0) {
    return makeCheck(
      'storage_meta',
      'warn',
      'STORAGE_PERMISSIONS_WIDE',
      `hub 相关文件权限过宽：${details.unsafe_permissions.join(', ')}`,
      details
    )
  }
  const summary = windows
    ? '存储元数据正常（Windows 跳过 POSIX 权限位与 ACL 校验）'
    : '存储元数据与权限正常'
  return makeCheck('storage_meta', 'ok', 'STORAGE_META_OK', summary, details)
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let bytesRead = 0
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function checkBackups(backupsDir, nowMs) {
  let entries = []
  try {
    entries = fs.readdirSync(backupsDir, { withFileTypes: true })
  } catch {
    entries = []
  }
  const backups = []
  for (const entry of entries) {
    if (!entry.isFile() || !/^hub-.*\.sqlite$/.test(entry.name)) continue
    try {
      const stat = fs.lstatSync(path.join(backupsDir, entry.name))
      if (stat.isFile()) backups.push({ name: entry.name, mtimeMs: stat.mtimeMs, sizeBytes: stat.size })
    } catch {
      // Skip vanished or unreadable backup entries.
    }
  }
  const base = { backup_dir: BACKUP_LABEL, count: backups.length, max_age_ms: BACKUP_MAX_AGE_MS }
  if (backups.length === 0) {
    return makeCheck('backups', 'warn', 'BACKUP_MISSING', '未发现 hub 备份', { ...base, latest: null })
  }
  backups.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  const latest = backups[0]
  const ageMs = Math.max(0, Math.trunc(nowMs - latest.mtimeMs))
  const stale = ageMs > BACKUP_MAX_AGE_MS
  const backupFile = path.join(backupsDir, latest.name)
  const sidecarName = `${latest.name}.sha256`
  const sidecarPath = path.join(backupsDir, sidecarName)
  let shaStatus = 'missing'
  try {
    const st = fs.lstatSync(sidecarPath, { throwIfNoEntry: false })
    if (st?.isFile()) {
      const match = /([a-f0-9]{64})/i.exec(fs.readFileSync(sidecarPath, 'utf8'))
      shaStatus = match
        ? (sha256File(backupFile) === match[1].toLowerCase() ? 'ok' : 'mismatch')
        : 'invalid'
    }
  } catch {
    shaStatus = 'missing'
  }
  const details = {
    ...base,
    latest: {
      name: latest.name,
      age_ms: ageMs,
      age_hours: Math.round((ageMs / 3600000) * 100) / 100,
      size_bytes: latest.sizeBytes,
      sha256_status: shaStatus,
      sha256_sidecar: sidecarName,
      stale
    }
  }
  if (shaStatus === 'missing') {
    return makeCheck('backups', 'warn', 'BACKUP_SHA256_MISSING', '最新备份缺少 .sha256 校验文件', details)
  }
  if (shaStatus !== 'ok') {
    return makeCheck('backups', 'warn', 'BACKUP_SHA256_MISMATCH', '最新备份 .sha256 校验失败', details)
  }
  if (stale) {
    return makeCheck('backups', 'warn', 'BACKUP_STALE', '最新备份已过期', details)
  }
  return makeCheck('backups', 'ok', 'BACKUP_OK', '存在近期且校验通过的 hub 备份', details)
}

export function exitCodeForReport(report) {
  if ((report?.summary?.fail ?? 0) > 0) return 2
  if ((report?.summary?.warn ?? 0) > 0) return 1
  return 0
}

export function formatHubDoctorReport(report) {
  const lines = [
    `hub-doctor: ok=${report.summary.ok} warn=${report.summary.warn} fail=${report.summary.fail}`
  ]
  for (const item of report.checks) {
    lines.push(`[${item.severity.toUpperCase()}] ${item.id} ${item.code}: ${item.summary}`)
  }
  return lines.join('\n')
}

export function runHubDoctor(options = {}) {
  const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const dbPath = options.dbPath ? path.resolve(options.dbPath) : resolveDbPath()
  const backupsDir = options.backupsDir
    ? path.resolve(options.backupsDir)
    : path.join(path.dirname(dbPath), 'backups', 'hub')
  const deep = Boolean(options.deep)

  let db
  try {
    db = openReadonlyDatabase(dbPath)
  } catch (err) {
    const code = sanitizedErrorCode(err)
    return makeReport(generatedAt, [
      makeCheck('database', 'fail', code, '只读快照打开失败', { error_code: code })
    ])
  }
  if (!db) {
    return makeReport(generatedAt, [
      makeCheck('database', 'fail', 'DB_MISSING', '未找到 hub 数据库', { file: DB_LABEL })
    ])
  }

  try {
    const checks = []
    const run = (id, fn) => {
      try {
        checks.push(fn())
      } catch (err) {
        const code = sanitizedErrorCode(err)
        checks.push(makeCheck(id, 'fail', 'CHECK_FAILED', `检查 ${id} 执行失败`, { error_code: code }))
      }
    }
    const handleBudget = createHandleBudget(MAX_REPORTED_HANDLES)
    run('integrity', () => checkIntegrity(db))
    run('fts_drift', () => checkFtsDrift(db, handleBudget))
    run('fts_smoke', () => checkFtsSmoke(db, deep, handleBudget))
    run('authors', () => checkAuthors(db))
    run('ssot_caps', () => checkSsotCaps(db))
    run('storage_meta', () => checkStorageMeta(db, dbPath))
    run('backups', () => checkBackups(backupsDir, nowMs))
    return makeReport(generatedAt, checks)
  } finally {
    try {
      db.close()
    } catch {
      // Ignore snapshot close failures.
    }
  }
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirect) {
  const args = process.argv.slice(2)
  const report = runHubDoctor({ deep: args.includes('--deep') })
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatHubDoctorReport(report)}\n`)
  }
  process.exitCode = exitCodeForReport(report)
}
