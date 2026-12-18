// Tab 2 Usage Metrics (Claude/Codex/OpenCode local usage, source freshness, L3 savings, provider coverage).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { estimatePointerSavings, formatHandle, openReadonlyDatabase, resolveDbPath } from '../../mcp/store.mjs'
import { resolveOrcaAppDataDir } from '../platform'
import { resolveSkillsDir } from '../plugin-paths'
import type {
  L3Metrics,
  ProviderCoverageSummary,
  ProviderUsageSummary,
  UsageMetrics
} from '../protocol'
import { isRecord } from './compliance'
import { buildBotAndGroupMetrics } from './bot-metrics'
import { buildContextHealthSummary } from './context-health'
import { queryActiveOrcaBots } from './orca-cli'

const GLOBAL_SKILLS_THRESHOLD = 30
const USAGE_WINDOW_DAYS = 7

function getNowDate(): Date {
  const override = process.env.BOTS_CONTEXT_HUB_NOW_ISO?.trim()
  if (override) {
    const parsed = new Date(override)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

/**
 * Format local calendar day (YYYY-MM-DD) matching Orca 1.4.304 usage-calendar-range.ts.
 */
function formatLocalCalendarDay(baseDate: Date, daysAgo: number): string {
  const dt = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate() - daysAgo)
  const y = dt.getFullYear()
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const d = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Validate YYYY-MM-DD with calendar round-trip check (rejects non-existent dates like 2026-02-30).
 */
export function isValidCalendarDay(dayStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr)
  if (!match) return false
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(y, m - 1, d)
  return dt.getFullYear() === y && dt.getMonth() + 1 === m && dt.getDate() === d
}

function asNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function scanTime(value: unknown): number | null {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null
}

const SOURCE_PROBE_MAX_ENTRIES = 400
const SOURCE_PROBE_MAX_DEPTH = 4
const SOURCE_PROBE_BUDGET_MS = 150
const SOURCE_NEWER_GRACE_MS = 5 * 60 * 1000

export function probeLatestSourceActivityMtime(
  rootDir: string,
  options?: { maxEntries?: number; maxDepth?: number; budgetMs?: number }
): { latestMtimeMs: number | null; truncated: boolean } {
  const maxEntries = options?.maxEntries ?? SOURCE_PROBE_MAX_ENTRIES
  const maxDepth = options?.maxDepth ?? SOURCE_PROBE_MAX_DEPTH
  const deadline = Date.now() + (options?.budgetMs ?? SOURCE_PROBE_BUDGET_MS)
  let visited = 0
  let latestMtimeMs: number | null = null
  let truncated = false

  let rootStat: fs.Stats
  try {
    rootStat = fs.lstatSync(rootDir)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { latestMtimeMs: null, truncated: false }
    }
  } catch {
    return { latestMtimeMs: null, truncated: false }
  }

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || truncated) return
    if (Date.now() > deadline || visited >= maxEntries) {
      truncated = true
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    // Sort directories by mtime descending (then name descending) so recently active projects
    // and newest YYYY/MM/DD session folders are visited before hitting the entry budget.
    const rankedEntries = entries
      .filter((entry) => !entry.name.startsWith('.') && !entry.isSymbolicLink())
      .map((entry) => {
        const fullPath = path.join(dir, entry.name)
        let dirMtime = -1
        if (entry.isDirectory()) {
          try {
            const st = fs.lstatSync(fullPath)
            if (!st.isSymbolicLink() && st.isDirectory() && Number.isFinite(st.mtimeMs)) {
              dirMtime = st.mtimeMs
            }
          } catch {
            dirMtime = -1
          }
        }
        return { entry, fullPath, dirMtime }
      })
      .sort((a, b) => {
        if (a.entry.isDirectory() !== b.entry.isDirectory()) {
          return a.entry.isDirectory() ? -1 : 1
        }
        if (a.entry.isDirectory() && b.dirMtime !== a.dirMtime) {
          return b.dirMtime - a.dirMtime
        }
        return b.entry.name.localeCompare(a.entry.name)
      })
    for (const { entry, fullPath } of rankedEntries) {
      if (Date.now() > deadline || visited >= maxEntries) {
        truncated = true
        return
      }
      visited += 1
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        try {
          const st = fs.lstatSync(fullPath)
          if (!st.isSymbolicLink() && st.isFile() && Number.isFinite(st.mtimeMs)) {
            const mtime = Math.trunc(st.mtimeMs)
            if (latestMtimeMs === null || mtime > latestMtimeMs) {
              latestMtimeMs = mtime
            }
          }
        } catch {
          // Skip unreadable or vanished session files.
        }
      }
    }
  }

  walk(rootDir, 0)
  return { latestMtimeMs, truncated }
}

export interface ReadProviderUsageOptions {
  sourceDir?: string | null
  sourceLatestMtimeMs?: number | null
}

export function readProviderUsage(
  provider: 'claude' | 'codex' | 'opencode',
  filePath: string,
  now: Date,
  options?: ReadProviderUsageOptions
): ProviderUsageSummary {
  const ratioLabel = provider === 'claude' ? '缓存读取 / 总输入' : '缓存输入 / 总输入'
  const empty: ProviderUsageSummary = {
    provider,
    available: false,
    filePath: path.basename(filePath),
    checkedAtMs: now.getTime(),
    fileMtimeMs: null,
    scanEnabled: null,
    lastScanStartedAt: null,
    lastScanCompletedAt: null,
    lastScanError: null,
    overallFirstDate: null,
    overallLastDate: null,
    windowFirstDate: null,
    windowLastDate: null,
    windowDates: [],
    freshnessSource: null,
    freshnessAgeMs: null,
    scanAgeMinutes: null,
    freshnessStatus: 'missing',
    sourceLatestMtimeMs: null,
    sourceNewerThanSnapshot: false,
    sourceLagMinutes: null,
    sourceProbeTruncated: false,
    daysWindow: USAGE_WINDOW_DAYS,
    activeDays: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    cacheReadRatio: null,
    cacheReuseRatio: null,
    cacheRatioLabel: ratioLabel,
    turnOrEventCount: 0,
    note: '未检测到本地用量文件'
  }

  let parsed: unknown
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false })
    if (!stat) return empty
    empty.fileMtimeMs = Math.trunc(stat.mtimeMs)
    if (!stat.isFile()) throw new Error()
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    if (!(error instanceof SyntaxError)) return { ...empty, freshnessStatus: 'read_error', note: '无法读取快照' }
    return { ...empty, freshnessStatus: 'invalid_format', note: '用量文件存在但无法解析为 JSON，已降级为空态' }
  }
  empty.freshnessStatus = 'invalid_format'
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...empty, note: '用量文件结构异常，已降级为空态' }
  }

  const record = parsed as Record<string, unknown>
  const state = record.scanState && typeof record.scanState === 'object'
    ? record.scanState as Record<string, unknown> : record
  const enabled = state.enabled ?? state.scanEnabled
  empty.scanEnabled = typeof enabled === 'boolean' ? enabled : null
  empty.lastScanStartedAt = scanTime(state.lastScanStartedAt)
  empty.lastScanCompletedAt = scanTime(state.lastScanCompletedAt)
  empty.lastScanError = state.lastScanError ? 'scan_error' : null
  empty.freshnessSource = empty.lastScanCompletedAt === null ? 'fileMtimeMs' : 'lastScanCompletedAt'
  const snapshotTime = empty.lastScanCompletedAt ?? empty.fileMtimeMs
  const age = snapshotTime !== null ? now.getTime() - snapshotTime : null
  empty.freshnessAgeMs = age
  empty.scanAgeMinutes = age !== null && age >= 0 ? Math.round(age / 60000) : null

  let sourceLatestMtimeMs: number | null = null
  let sourceProbeTruncated = false
  if (options?.sourceLatestMtimeMs !== undefined) {
    sourceLatestMtimeMs = typeof options.sourceLatestMtimeMs === 'number' && Number.isFinite(options.sourceLatestMtimeMs)
      ? Math.trunc(options.sourceLatestMtimeMs)
      : null
  } else if (options?.sourceDir) {
    const probe = probeLatestSourceActivityMtime(options.sourceDir)
    sourceLatestMtimeMs = probe.latestMtimeMs
    sourceProbeTruncated = probe.truncated
  }
  if (sourceLatestMtimeMs !== null && sourceLatestMtimeMs > now.getTime() + 60_000) {
    sourceLatestMtimeMs = null
  }
  empty.sourceLatestMtimeMs = sourceLatestMtimeMs
  empty.sourceProbeTruncated = sourceProbeTruncated

  const dailyAggregates = Array.isArray(record.dailyAggregates) ? record.dailyAggregates : null
  if (!dailyAggregates) {
    return {
      ...empty,
      available: true,
      note: '缺少 dailyAggregates 字段，已安全降级'
    }
  }

  const todayDay = formatLocalCalendarDay(now, 0)
  const cutoffDay = formatLocalCalendarDay(now, USAGE_WINDOW_DAYS - 1)
  const activeDaySet = new Set<string>()
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let cacheWrite1hTokens = 0
  let totalTokens = 0
  let turnOrEventCount = 0

  for (const row of dailyAggregates) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const item = row as Record<string, unknown>
    const day = typeof item.day === 'string' ? item.day.trim() : ''
    if (!isValidCalendarDay(day)) continue
    if (!empty.overallFirstDate || day < empty.overallFirstDate) empty.overallFirstDate = day
    if (!empty.overallLastDate || day > empty.overallLastDate) empty.overallLastDate = day
    if (day < cutoffDay || day > todayDay) continue
    activeDaySet.add(day)

    const inp = asNumber(item.inputTokens)
    const out = asNumber(item.outputTokens)
    const cRead = asNumber(item.cacheReadTokens ?? item.cachedInputTokens)
    const cWrite = asNumber(item.cacheWriteTokens)
    const cWrite1h = asNumber(item.cacheWrite1hTokens)
    const explicitTotal = asNumber(item.totalTokens)
    const turns = asNumber(item.turnCount ?? item.eventCount)

    inputTokens += inp
    outputTokens += out
    cacheReadTokens += cRead
    cacheWriteTokens += cWrite
    cacheWrite1hTokens += cWrite1h
    if (explicitTotal > 0) {
      totalTokens += explicitTotal
    } else if (provider === 'codex' || provider === 'opencode') {
      totalTokens += inp + out
    } else {
      totalTokens += inp + out + cRead + cWrite
    }
    turnOrEventCount += turns
  }

  let cacheReadRatio: number | null = null
  let cacheReuseRatio: number | null = null
  if (provider === 'codex' || provider === 'opencode') {
    if (inputTokens > 0) {
      cacheReadRatio = Math.min(1, cacheReadTokens / inputTokens)
      cacheReuseRatio = cacheReadRatio
    }
  } else {
    const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens
    if (totalInput > 0) {
      cacheReadRatio = Math.min(1, cacheReadTokens / totalInput)
    }
    const reuseDenom = inputTokens + cacheReadTokens
    if (reuseDenom > 0) {
      cacheReuseRatio = Math.min(1, cacheReadTokens / reuseDenom)
    }
  }

  const windowDates = [...activeDaySet].sort()
  const sourceNewerThanSnapshot = Boolean(
    sourceLatestMtimeMs !== null &&
    snapshotTime !== null &&
    sourceLatestMtimeMs > snapshotTime + SOURCE_NEWER_GRACE_MS
  )
  const sourceLagMinutes =
    sourceNewerThanSnapshot && sourceLatestMtimeMs !== null && snapshotTime !== null
      ? Math.round((sourceLatestMtimeMs - snapshotTime) / 60000)
      : null

  let freshnessStatus: ProviderUsageSummary['freshnessStatus'] = 'fresh'
  if (empty.scanEnabled === false) freshnessStatus = 'scan_disabled'
  else if (empty.lastScanError) freshnessStatus = 'scan_error'
  else if ((state.lastScanStartedAt != null && empty.lastScanStartedAt === null) ||
           (state.lastScanCompletedAt != null && empty.lastScanCompletedAt === null)) freshnessStatus = 'invalid_format'
  else if ((age !== null && age < 0) || (empty.lastScanStartedAt ?? 0) > now.getTime()) freshnessStatus = 'future_timestamp'
  else if (sourceNewerThanSnapshot) freshnessStatus = 'source_newer_than_snapshot'
  else if (age !== null && age > 48 * 3600000) freshnessStatus = 'stale_48h'
  else if (age !== null && age > 24 * 3600000) freshnessStatus = 'stale_24h'
  else if (!windowDates.length) freshnessStatus = 'no_recent_activity'

  return {
    ...empty,
    available: true,
    freshnessStatus,
    sourceNewerThanSnapshot,
    sourceLagMinutes,
    windowDates,
    windowFirstDate: windowDates[0] ?? null,
    windowLastDate: windowDates.at(-1) ?? null,
    activeDays: activeDaySet.size,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    totalTokens,
    cacheReadRatio,
    cacheReuseRatio,
    cacheRatioLabel: ratioLabel,
    turnOrEventCount,
    note: freshnessStatus === 'invalid_format'
      ? (state.lastScanStartedAt != null && empty.lastScanStartedAt === null ? '扫描开始时间格式异常' : '扫描完成时间格式异常')
      : freshnessStatus === 'source_newer_than_snapshot'
        ? '源会话有新活动但 Orca 快照未刷新，请从 Orca 原生用量入口触发采集。'
        : activeDaySet.size === 0 ? `近 ${USAGE_WINDOW_DAYS} 天无用量记录` : null
  }
}

function countGlobalSkills(skillsDir: string): number {
  if (!fs.existsSync(skillsDir)) return 0
  try {
    return fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).length
  } catch {
    return 0
  }
}

export function readL3Metrics(now: Date): L3Metrics {
  const empty: L3Metrics = {
    status: 'missing', days: [], totalChars: 0, savedChars: 0, missingAuthors: 0, authors: [], ssots: []
  }
  const dbPath = resolveDbPath()
  const deadline = Date.now() + 750
  const days = Array.from({ length: USAGE_WINDOW_DAYS }, (_, i) => ({
    day: new Date(now.getTime() - (USAGE_WINDOW_DAYS - 1 - i) * 86400000).toISOString().slice(0, 10),
    created: 0, updated: 0
  }))
  const byDay = new Map(days.map(day => [day.day, day]))
  const counts = new Map<string, number>()
  const result: L3Metrics = { ...empty, days, ssots: [], status: 'ok' }
  let db: DatabaseSync | null = null
  try {
    db = openReadonlyDatabase(dbPath)
    if (!db) return empty
    // Stream metadata only. Never show partial totals as complete when a budget is reached.
    let rows = 0
    for (const row of db.prepare(
      'SELECT scope, key, summary, char_count, author_bot, created_at, updated_at FROM entries LIMIT 20001'
    ).iterate()) {
      if (++rows > 20000 || Date.now() > deadline) return { ...empty, status: 'budget_exceeded' }
      const created = byDay.get(new Date(Number(row.created_at)).toISOString().slice(0, 10))
      const updated = byDay.get(new Date(Number(row.updated_at)).toISOString().slice(0, 10))
      if (created) created.created++
      if (updated) updated.updated++
      const author = String(row.author_bot ?? '').trim()
      if (!author) result.missingAuthors++
      else counts.set(author, (counts.get(author) ?? 0) + 1)
      const handle = formatHandle(String(row.scope), String(row.key))
      result.totalChars += Number(row.char_count)
      result.savedChars += estimatePointerSavings(handle, String(row.summary), Number(row.char_count))
    }
    if (counts.size > 200) return { ...empty, status: 'budget_exceeded' }
    result.authors = Array.from(counts, ([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
    for (const row of db.prepare('SELECT scope, version, updated_at, goal FROM ssot LIMIT 201').iterate()) {
      if (result.ssots.length >= 200 || Date.now() > deadline) return { ...empty, status: 'budget_exceeded' }
      result.ssots.push({ scope: String(row.scope), version: Number(row.version),
        updated_at: Number(row.updated_at), goalMissing: !String(row.goal ?? '').trim() })
    }
    result.ssots.sort((a, b) => b.updated_at - a.updated_at)
    return result
  } catch (error) {
    if (isRecord(error)) {
      if (error.code === 'DB_SIDECAR') return { ...empty, status: 'wal_unavailable' }
      if (error.code === 'SNAPSHOT_UNSUPPORTED') return { ...empty, status: 'snapshot_unsupported' }
      if (error.code === 'DB_UNSTABLE' || error.code === 'ROLLBACK_JOURNAL_ACTIVE' || error.code === 'SNAPSHOT_BUSY') {
        return { ...empty, status: 'snapshot_unstable' }
      }
      if (error.code === 'DB_TOO_LARGE') return { ...empty, status: 'budget_exceeded' }
    }
    return { ...empty, status: 'read_error' }
  } finally {
    db?.close()
  }
}

const COVERED_USAGE_PROVIDERS = new Set(['claude', 'codex', 'opencode', 'opencode-go'])

function buildProviderCoverage(lookup: ReturnType<typeof queryActiveOrcaBots>): ProviderCoverageSummary {
  if (!lookup.available) {
    return {
      available: false,
      totalActiveBots: 0,
      coveredBots: 0,
      uncoveredBots: 0,
      coveredByProvider: [],
      uncoveredByProvider: []
    }
  }
  const entries = lookup.entries ?? [...lookup.byId.values()]
  const coveredMap = new Map<string, number>()
  const uncoveredMap = new Map<string, number>()
  let coveredBots = 0
  let uncoveredBots = 0
  for (const bot of entries) {
    const provider = bot.agent?.trim().toLowerCase() || 'unknown'
    if (COVERED_USAGE_PROVIDERS.has(provider)) {
      coveredBots += 1
      coveredMap.set(provider, (coveredMap.get(provider) ?? 0) + 1)
    } else {
      uncoveredBots += 1
      uncoveredMap.set(provider, (uncoveredMap.get(provider) ?? 0) + 1)
    }
  }
  const toSorted = (map: Map<string, number>) =>
    Array.from(map, ([provider, count]) => ({ provider, count })).sort(
      (a, b) => b.count - a.count || a.provider.localeCompare(b.provider)
    )
  return {
    available: true,
    totalActiveBots: entries.length,
    coveredBots,
    uncoveredBots,
    coveredByProvider: toSorted(coveredMap),
    uncoveredByProvider: toSorted(uncoveredMap)
  }
}

export function buildUsageMetrics(activeLookup = queryActiveOrcaBots()): UsageMetrics {
  const now = getNowDate()
  const orcaDir = resolveOrcaAppDataDir()
  const skillsDir = resolveSkillsDir()
  const isolatedAppData = Boolean(process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA?.trim())
  const claudeConfigBase = process.env.CLAUDE_CONFIG_DIR?.trim()
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
    : path.join(os.homedir(), '.claude')
  const codexHomeBase = process.env.CODEX_HOME?.trim()
    ? path.resolve(process.env.CODEX_HOME.trim())
    : path.join(os.homedir(), '.codex')
  const claudeSourceDir =
    process.env.BOTS_CONTEXT_HUB_CLAUDE_PROJECTS_DIR?.trim() ||
    (!isolatedAppData ? path.join(claudeConfigBase, 'projects') : null)
  const codexSourceDir =
    process.env.BOTS_CONTEXT_HUB_CODEX_SESSIONS_DIR?.trim() ||
    (!isolatedAppData ? path.join(codexHomeBase, 'sessions') : null)
  const claude = readProviderUsage('claude', path.join(orcaDir, 'orca-claude-usage.json'), now, {
    sourceDir: claudeSourceDir
  })
  const codex = readProviderUsage('codex', path.join(orcaDir, 'orca-codex-usage.json'), now, {
    sourceDir: codexSourceDir
  })
  const opencode = readProviderUsage('opencode', path.join(orcaDir, 'orca-opencode-usage.json'), now)
  const globalSkillsCount = countGlobalSkills(skillsDir)
  const attribution = buildBotAndGroupMetrics({
    orcaAppDataDir: orcaDir,
    now,
    activeLookup
  })
  const contextHealth = buildContextHealthSummary({
    orcaAppDataDir: orcaDir,
    botMetrics: attribution.botMetrics
  })

  return {
    claude,
    codex,
    opencode,
    providerCoverage: buildProviderCoverage(activeLookup),
    botMetrics: attribution.botMetrics,
    groupMetrics: attribution.groupMetrics,
    attributionSnapshotAt: attribution.attributionSnapshotAt,
    attributionWarnings: attribution.attributionWarnings,
    contextHealth,
    globalSkillsCount,
    globalSkillsThreshold: GLOBAL_SKILLS_THRESHOLD,
    globalSkillsWarning: globalSkillsCount > GLOBAL_SKILLS_THRESHOLD,
    skillsDir: '全局技能目录',
    l3: readL3Metrics(now),
    refreshedAt: Date.now()
  }
}
