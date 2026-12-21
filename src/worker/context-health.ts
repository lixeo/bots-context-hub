// Read-only context efficiency & cache health diagnostics (zero transcript text, zero host absolute paths).
import fs from 'node:fs'
import path from 'node:path'
import { resolveOrcaAppDataDir } from '../platform'
import type {
  BotTokenMetrics,
  CacheCollapseDay,
  ContextHealthSummary,
  InflationMetricBasis,
  LowCacheHitBotAlert,
  SessionInflationSummary
} from '../protocol'
import { asNonNegNumber, MAX_USAGE_JSON_BYTES } from './bot-metrics-sources'
import { isRecord } from './compliance'
import { buildContextGuardStatus, type ToolGuardInstallOptions } from './tool-guard-install'

export type { CacheCollapseDay, InflationMetricBasis } from '../protocol'

export const LOW_CACHE_HIT_THRESHOLD = 0.8
export const LOW_CACHE_MIN_TURNS = 10
export const LOW_CACHE_MIN_INPUT_TOKENS = 50_000
export const INFLATION_250K_THRESHOLD = 250_000
export const INFLATION_500K_THRESHOLD = 500_000
export const CACHE_COLLAPSE_MIN_TURNS = 100
export const CACHE_COLLAPSE_MAX_READ_RATIO = 0.75
export const CACHE_COLLAPSE_ZERO_READ_MIN_RATIO = 0.15

const MAX_INFLATION_FILES = 200
const MAX_TUPLES_PER_FILE = 20_000
const MAX_DAILY_AGGREGATE_ROWS = 5000
const INFLATION_SCAN_BUDGET_MS = 80

export interface ContextHealthOptions {
  orcaAppDataDir?: string
  botMetrics?: readonly BotTokenMetrics[]
  guardOptions?: ToolGuardInstallOptions
  lowCacheThreshold?: number
  maxInflationFiles?: number
  maxUsageJsonBytes?: number
  budgetMs?: number
  now?: () => number
}

export function detectLowCacheHitBots(
  botMetrics: readonly BotTokenMetrics[],
  threshold = LOW_CACHE_HIT_THRESHOLD
): LowCacheHitBotAlert[] {
  const alerts: LowCacheHitBotAlert[] = []
  for (const bot of botMetrics) {
    if (!bot.tokenDataAvailable) continue
    const b = bot.breakdown
    const isCodexLike = bot.runtime === 'codex' || bot.runtime === 'opencode' || bot.runtime === 'opencode-go'
    const denom = isCodexLike
      ? b.inputTokens
      : b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
    if (denom <= 0) continue
    if (bot.turnCount < LOW_CACHE_MIN_TURNS && denom < LOW_CACHE_MIN_INPUT_TOKENS) continue

    const ratio = Math.min(1, Math.max(0, b.cacheReadTokens / denom))
    if (ratio >= threshold) continue

    const uncachedInputTokens = isCodexLike
      ? Math.max(0, b.inputTokens - b.cacheReadTokens)
      : b.inputTokens

    alerts.push({
      botId: bot.botId,
      botName: bot.botName,
      runtime: bot.runtime,
      cacheReadRatio: ratio,
      turnCount: bot.turnCount,
      uncachedInputTokens,
      totalTokens: b.totalTokens
    })
  }
  alerts.sort(
    (a, b) =>
      b.uncachedInputTokens - a.uncachedInputTokens ||
      a.cacheReadRatio - b.cacheReadRatio ||
      a.botName.localeCompare(b.botName)
  )
  return alerts
}

function readUsageJsonSafe(filePath: string, maxBytes: number): Record<string, unknown> | null {
  try {
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function recordPeak(peaks: Map<string, number>, key: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) return
  const rounded = Math.trunc(value)
  const prev = peaks.get(key) ?? 0
  if (rounded > prev) peaks.set(key, rounded)
}

function extractExplicitPeak(session: Record<string, unknown>): number {
  for (const field of ['peakContextTokens', 'maxContextTokens', 'maxPromptTokens', 'maxTotalInputTokens']) {
    const val = asNonNegNumber(session[field])
    if (val > 0) return val
  }
  return 0
}

function isValidDayString(day: unknown): day is string {
  if (typeof day !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim())
  if (!match) return false
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(y, m - 1, d)
  return dt.getFullYear() === y && dt.getMonth() + 1 === m && dt.getDate() === d
}

function readDayCount(
  row: Record<string, unknown>,
  field: string,
  fallback?: number
): number | null {
  const raw = row[field]
  if (raw === undefined || raw === null) return fallback ?? null
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  if (typeof raw === 'string' && raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

function readAliasedDayCount(
  row: Record<string, unknown>,
  field: string,
  alias: string
): number | null {
  if (row[field] !== undefined && row[field] !== null) return readDayCount(row, field)
  return readDayCount(row, alias)
}

export function scanSessionInflation(
  orcaAppDataDir: string,
  options?: Pick<ContextHealthOptions, 'maxInflationFiles' | 'maxUsageJsonBytes' | 'budgetMs'>
): SessionInflationSummary {
  const maxFiles = options?.maxInflationFiles ?? MAX_INFLATION_FILES
  const maxBytes = options?.maxUsageJsonBytes ?? MAX_USAGE_JSON_BYTES
  const deadline = Date.now() + (options?.budgetMs ?? INFLATION_SCAN_BUDGET_MS)
  const peaks = new Map<string, number>()
  let truncated = false
  let usedTurnPeak = false
  let usedSessionAverage = false

  // 1. Claude usage JSON (prefer exact per-turn prompt tokens from parseResumeState.ownedTokenMaxima).
  const claudeDoc = readUsageJsonSafe(path.join(orcaAppDataDir, 'orca-claude-usage.json'), maxBytes)
  if (claudeDoc) {
    const processedFiles = Array.isArray(claudeDoc.processedFiles) ? claudeDoc.processedFiles : []
    const recentFiles = processedFiles
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .sort((a, b) => asNonNegNumber(b.mtimeMs) - asNonNegNumber(a.mtimeMs))

    let fileIdx = 0
    for (const fileRec of recentFiles) {
      if (fileIdx >= maxFiles || Date.now() > deadline) {
        truncated = true
        break
      }
      fileIdx += 1
      const resume = isRecord(fileRec.parseResumeState) ? fileRec.parseResumeState : null
      const maxima = resume && Array.isArray(resume.ownedTokenMaxima) ? resume.ownedTokenMaxima : null
      if (!maxima || maxima.length === 0) continue
      const projections = resume && Array.isArray(resume.projections) ? resume.projections : []
      let tupleCount = 0
      for (const tuple of maxima) {
        if (tupleCount >= MAX_TUPLES_PER_FILE || Date.now() > deadline) {
          truncated = true
          break
        }
        tupleCount += 1
        if (!Array.isArray(tuple) || tuple.length < 4) continue
        const promptTokens = asNonNegNumber(tuple[0]) + asNonNegNumber(tuple[2]) + asNonNegNumber(tuple[3])
        if (promptTokens <= 0) continue
        usedTurnPeak = true
        const projIndex = typeof tuple[5] === 'number' && Number.isSafeInteger(tuple[5]) ? tuple[5] : -1
        const proj = projIndex >= 0 && projIndex < projections.length && isRecord(projections[projIndex])
          ? projections[projIndex]
          : null
        const sid = typeof proj?.sessionId === 'string' && proj.sessionId.trim()
          ? proj.sessionId.trim()
          : `file-${fileIdx}`
        recordPeak(peaks, `claude:${sid}`, promptTokens)
      }
    }

    const sessions = Array.isArray(claudeDoc.sessions) ? claudeDoc.sessions : []
    let sessIdx = 0
    for (const rawSess of sessions) {
      if (Date.now() > deadline) {
        truncated = true
        break
      }
      if (!isRecord(rawSess)) continue
      sessIdx += 1
      const sid = typeof rawSess.sessionId === 'string' && rawSess.sessionId.trim()
        ? rawSess.sessionId.trim()
        : `sess-${sessIdx}`
      const key = `claude:${sid}`
      const explicitPeak = extractExplicitPeak(rawSess)
      if (explicitPeak > 0) {
        usedTurnPeak = true
        recordPeak(peaks, key, explicitPeak)
        continue
      }
      if (peaks.has(key)) continue
      const turns = asNonNegNumber(rawSess.turnCount)
      if (turns <= 0) continue
      const promptSum =
        asNonNegNumber(rawSess.totalInputTokens) +
        asNonNegNumber(rawSess.totalCacheReadTokens) +
        asNonNegNumber(rawSess.totalCacheWriteTokens)
      if (promptSum > 0) {
        usedSessionAverage = true
        recordPeak(peaks, key, promptSum / turns)
      }
    }
  }

  // 2. Codex usage JSON (explicit peak or conservative per-event average prompt).
  if (Date.now() <= deadline) {
    const codexDoc = readUsageJsonSafe(path.join(orcaAppDataDir, 'orca-codex-usage.json'), maxBytes)
    const sessions = codexDoc && Array.isArray(codexDoc.sessions) ? codexDoc.sessions : []
    let sessIdx = 0
    for (const rawSess of sessions) {
      if (Date.now() > deadline) {
        truncated = true
        break
      }
      if (!isRecord(rawSess)) continue
      sessIdx += 1
      const sid = typeof rawSess.sessionId === 'string' && rawSess.sessionId.trim()
        ? rawSess.sessionId.trim()
        : `sess-${sessIdx}`
      const key = `codex:${sid}`
      const explicitPeak = extractExplicitPeak(rawSess)
      if (explicitPeak > 0) {
        usedTurnPeak = true
        recordPeak(peaks, key, explicitPeak)
        continue
      }
      if (peaks.has(key)) continue
      const events = asNonNegNumber(rawSess.eventCount)
      if (events <= 0) continue
      const avgPrompt = asNonNegNumber(rawSess.totalInputTokens) / events
      if (avgPrompt > 0) {
        usedSessionAverage = true
        recordPeak(peaks, key, avgPrompt)
      }
    }
  } else {
    truncated = true
  }

  let over250kCount = 0
  let over500kCount = 0
  let maxPeakTokens = 0
  for (const peak of peaks.values()) {
    if (peak > maxPeakTokens) maxPeakTokens = peak
    if (peak > INFLATION_250K_THRESHOLD) over250kCount += 1
    if (peak > INFLATION_500K_THRESHOLD) over500kCount += 1
  }

  const metricBasis: InflationMetricBasis =
    usedTurnPeak && usedSessionAverage
      ? 'mixed'
      : usedTurnPeak
        ? 'turn_peak'
        : usedSessionAverage
          ? 'session_average'
          : 'none'

  return {
    metricBasis,
    scannedSessions: peaks.size,
    over250kCount,
    over500kCount,
    maxPeakTokens,
    truncated
  }
}

export function detectCacheCollapseDays(
  orcaAppDataDir: string,
  options?: Pick<ContextHealthOptions, 'maxUsageJsonBytes'>
): CacheCollapseDay[] {
  const maxBytes = options?.maxUsageJsonBytes ?? MAX_USAGE_JSON_BYTES
  const claudeDoc = readUsageJsonSafe(path.join(orcaAppDataDir, 'orca-claude-usage.json'), maxBytes)
  if (!claudeDoc || !Array.isArray(claudeDoc.dailyAggregates)) return []

  const byDay = new Map<
    string,
    { turnCount: number; zeroCacheReadTurnCount: number; cacheReadTokens: number; cacheWriteTokens: number; inputTokens: number }
  >()
  const rows = claudeDoc.dailyAggregates
  // Keep the newest tail rows within the cap; dailyAggregates is ordered by ascending day.
  const start = Math.max(0, rows.length - MAX_DAILY_AGGREGATE_ROWS)
  for (let i = start; i < rows.length; i += 1) {
    const row = rows[i]
    if (!isRecord(row)) continue
    const rawDay = row.day
    if (!isValidDayString(rawDay)) continue
    const day = rawDay.trim()
    const turnCount = readDayCount(row, 'turnCount')
    const zeroCacheReadTurnCount = readDayCount(row, 'zeroCacheReadTurnCount', 0)
    const cacheReadTokens = readAliasedDayCount(row, 'cacheReadTokens', 'cachedInputTokens')
    const cacheWriteTokens = readDayCount(row, 'cacheWriteTokens')
    const inputTokens = readDayCount(row, 'inputTokens')
    if (
      turnCount === null ||
      zeroCacheReadTurnCount === null ||
      cacheReadTokens === null ||
      cacheWriteTokens === null ||
      inputTokens === null
    ) continue

    const cur = byDay.get(day) ?? {
      turnCount: 0,
      zeroCacheReadTurnCount: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 0
    }
    cur.turnCount += turnCount
    cur.zeroCacheReadTurnCount += zeroCacheReadTurnCount
    cur.cacheReadTokens += cacheReadTokens
    cur.cacheWriteTokens += cacheWriteTokens
    cur.inputTokens += inputTokens
    byDay.set(day, cur)
  }

  const days: CacheCollapseDay[] = []
  for (const [day, agg] of byDay) {
    if (agg.turnCount < CACHE_COLLAPSE_MIN_TURNS) continue
    const totalInput = agg.inputTokens + agg.cacheReadTokens + agg.cacheWriteTokens
    if (totalInput <= 0) continue
    const cacheReadRatio = Math.min(1, agg.cacheReadTokens / totalInput)
    const zeroCacheReadRatio = Math.min(1, agg.zeroCacheReadTurnCount / agg.turnCount)
    if (cacheReadRatio >= CACHE_COLLAPSE_MAX_READ_RATIO && zeroCacheReadRatio < CACHE_COLLAPSE_ZERO_READ_MIN_RATIO) continue
    days.push({
      day,
      turnCount: agg.turnCount,
      zeroCacheReadTurnCount: agg.zeroCacheReadTurnCount,
      cacheReadRatio,
      zeroCacheReadRatio,
      cacheReadTokens: agg.cacheReadTokens,
      cacheWriteTokens: agg.cacheWriteTokens
    })
  }
  days.sort((a, b) => a.day.localeCompare(b.day))
  return days
}

export function buildContextHealthSummary(options: ContextHealthOptions = {}): ContextHealthSummary {
  const nowMs = options.now ? options.now() : Date.now()
  const orcaAppDataDir = options.orcaAppDataDir ?? resolveOrcaAppDataDir()
  const lowCacheThreshold = options.lowCacheThreshold ?? LOW_CACHE_HIT_THRESHOLD
  const lowCacheHitBots = detectLowCacheHitBots(options.botMetrics ?? [], lowCacheThreshold)
  const inflation = scanSessionInflation(orcaAppDataDir, options)
  const cacheCollapseDays = detectCacheCollapseDays(orcaAppDataDir, options)
  const guardStatus = buildContextGuardStatus(options.guardOptions)

  return {
    lowCacheThreshold,
    lowCacheHitBots,
    inflation,
    cacheCollapseDays,
    guardStatus,
    refreshedAt: Math.trunc(nowMs)
  }
}
