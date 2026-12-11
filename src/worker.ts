// Read-only trusted worker for Bots Context Hub.
// Reuses mcp/store.mjs directly (no duplicate SQL) and never mutates local Orca/Bot configs.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { openStore, parseMarkdownSections, resolveDbPath, type ContextHubStore } from '../mcp/store.mjs'
import {
  applyBotProjection,
  archiveSkills,
  clearBotProjection,
  previewArchiveSkills,
  previewBotProjection,
  previewClearBotProjection,
  previewRestoreSkills,
  restoreSkills,
  scanSkillInventory
} from '../mcp/skills-store.mjs'
import type {
  BotComplianceItem,
  ComplianceAudit,
  HubEntryDetail,
  HubOverview,
  Phase1ContextFile,
  ProviderUsageSummary,
  SkillArchiveApply,
  SkillArchivePreview,
  SkillClearProjectionApply,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillProjectionApply,
  SkillProjectionPreview,
  SkillRestoreApply,
  SkillRestorePreview,
  UsageMetrics
} from './protocol'

const DISCIPLINE_HEADING_TEXT_RE = /群聊上下文与\s*Token\s*纪律/
const GLOBAL_SKILLS_THRESHOLD = 30
const USAGE_WINDOW_DAYS = 7

function resolveBotsDir(): string {
  const override = process.env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.orca', 'bots')
}

function resolveOrcaAppDataDir(): string {
  const override = process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA?.trim()
  if (override) return path.resolve(override)
  const appData = process.env.APPDATA?.trim()
  if (appData) return path.join(appData, 'orca')
  return path.join(os.homedir(), '.config', 'orca')
}

function resolveSkillsDir(): string {
  const globalOverride = process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR?.trim()
  if (globalOverride) return path.resolve(globalOverride)
  const override = process.env.BOTS_CONTEXT_HUB_SKILLS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.agents', 'skills')
}

function resolveMcpServerPath(): string {
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url))
    return path.resolve(thisDir, '..', 'mcp', 'server.mjs')
  } catch {
    return path.resolve(process.cwd(), 'mcp', 'server.mjs')
  }
}

function psSingleQuote(raw: string): string {
  // PowerShell 5.1 treats ASCII ' and Unicode U+2018..U+201B as single-quote delimiters.
  return `'${raw.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
}

/**
 * Single centralized command formatter verified on Windows PowerShell 5.1 native command parsing.
 * Produces exact argv: [<command>, "--name", "bots-context-hub", "--bot", <botTarget>, "--environment", "local"].
 */
export function formatBotToolsAddCommand(
  mcpServerPath: string,
  botTarget: string,
  nodePath: string = process.execPath
): string {
  const escInner = (p: string): string => p.replace(/(\\*)"/g, '$1$1\\"')
  const innerCmd = `\\"${escInner(nodePath)}\\" \\"${escInner(mcpServerPath)}\\"`
  return `orca bot tools add ${psSingleQuote(innerCmd)} --name bots-context-hub --bot ${psSingleQuote(botTarget)} --environment local`
}

function extractMarkdownTitle(filePath: string, fallback: string): string {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(1024)
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
      const head = buf.subarray(0, bytesRead).toString('utf8')
      const match = head.match(/^ {0,3}#[ \t]+(.+)$/m)
      return match ? match[1].trim() : fallback
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return fallback
  }
}

function scanPhase1ContextFiles(
  botsDir: string,
  store: ContextHubStore,
  scopeFilter?: string
): Phase1ContextFile[] {
  const contextRoot = path.join(botsDir, 'group-orca', 'context')
  if (!fs.existsSync(contextRoot)) return []

  const results: Phase1ContextFile[] = []
  const walk = (currentDir: string, depth: number): void => {
    if (depth > 4) return
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirents) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue

      let stat: fs.Stats
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (!stat.isFile()) continue

      const relativePath = path.relative(contextRoot, fullPath).replace(/\\/g, '/')
      const parts = relativePath.split('/')
      const scopePart = parts.length > 1 ? parts[0] : 'group-orca'
      if (scopeFilter && scopePart !== scopeFilter) continue

      const withinScopePath = parts.length > 1 ? parts.slice(1).join('/') : relativePath
      // Single canonical key per file: strip one trailing .md extension (exact case-sensitive match).
      const canonicalKey = withinScopePath.replace(/\.md$/i, '')

      const title = extractMarkdownTitle(fullPath, entry.name)
      const isIngested = store.hasEntryInScope(scopePart, [canonicalKey])

      results.push({
        scope: scopePart,
        relativePath,
        fileName: entry.name,
        title,
        sizeBytes: stat.size,
        updatedAt: Math.floor(stat.mtimeMs),
        status: isIngested ? 'ingested' : 'file-only'
      })
    }
  }

  walk(contextRoot, 0)
  results.sort((a, b) => b.updatedAt - a.updatedAt)
  return results
}

export function buildHubOverview(params?: { scope?: string; offset?: number; limit?: number }): HubOverview {
  const normalizedScope = typeof params?.scope === 'string' && params.scope.trim() ? params.scope.trim() : undefined
  const offset =
    typeof params?.offset === 'number' && Number.isSafeInteger(params.offset) && params.offset >= 0
      ? params.offset
      : 0
  const limit =
    typeof params?.limit === 'number' && Number.isSafeInteger(params.limit) && params.limit >= 1
      ? Math.min(200, params.limit)
      : 50

  const dbPath = resolveDbPath()
  const store = openStore({ dbPath, readonly: true })
  try {
    const dbExists = !store.missingReadonlyDb
    const scopes = store.listScopes()
    const ssots = store.listSsots()
    const listArgs: { scope?: string; offset: number; limit: number } = { offset, limit }
    if (normalizedScope) listArgs.scope = normalizedScope
    const index = store.listIndex(listArgs)
    const aggregates = store.getAggregates(normalizedScope ?? null)
    const phase1Files = scanPhase1ContextFiles(resolveBotsDir(), store, normalizedScope)

    return {
      dbPath,
      dbExists,
      scopeFilter: normalizedScope ?? null,
      scopes,
      ssots,
      entries: index.entries,
      entriesOffset: offset,
      entriesLimit: limit,
      entriesHasMore: index.has_more,
      entriesNextOffset: index.next_offset,
      totalEntries: aggregates.total_entries,
      totalChars: aggregates.total_chars,
      estimatedSavedChars: aggregates.total_estimated_saved_chars,
      phase1Files,
      refreshedAt: Date.now()
    }
  } finally {
    store.close()
  }
}

export function readHubEntryDetail(params: {
  handle: string
  section?: number | string
  offset?: number
  max_chars?: number
}): HubEntryDetail {
  const store = openStore({ dbPath: resolveDbPath(), readonly: true })
  try {
    return store.getEntry(params)
  } finally {
    store.close()
  }
}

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

function readProviderUsage(provider: 'claude' | 'codex', filePath: string, now: Date): ProviderUsageSummary {
  const ratioLabel = provider === 'claude' ? '缓存读取 / 总输入' : '缓存输入 / 总输入'
  const empty: ProviderUsageSummary = {
    provider,
    available: false,
    filePath,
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

  if (!fs.existsSync(filePath)) return empty

  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return { ...empty, note: '用量文件存在但无法解析为 JSON，已降级为空态' }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...empty, note: '用量文件结构异常，已降级为空态' }
  }

  const record = parsed as Record<string, unknown>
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
    if (!isValidCalendarDay(day) || day < cutoffDay || day > todayDay) continue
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
    } else if (provider === 'codex') {
      totalTokens += inp + out
    } else {
      totalTokens += inp + out + cRead + cWrite
    }
    turnOrEventCount += turns
  }

  let cacheReadRatio: number | null = null
  let cacheReuseRatio: number | null = null
  if (provider === 'codex') {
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

  return {
    provider,
    available: true,
    filePath,
    daysWindow: USAGE_WINDOW_DAYS,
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
    note: activeDaySet.size === 0 ? `近 ${USAGE_WINDOW_DAYS} 天无用量记录` : null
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

export function buildUsageMetrics(): UsageMetrics {
  const now = getNowDate()
  const orcaDir = resolveOrcaAppDataDir()
  const skillsDir = resolveSkillsDir()
  const claude = readProviderUsage('claude', path.join(orcaDir, 'orca-claude-usage.json'), now)
  const codex = readProviderUsage('codex', path.join(orcaDir, 'orca-codex-usage.json'), now)
  const globalSkillsCount = countGlobalSkills(skillsDir)

  return {
    claude,
    codex,
    globalSkillsCount,
    globalSkillsThreshold: GLOBAL_SKILLS_THRESHOLD,
    globalSkillsWarning: globalSkillsCount > GLOBAL_SKILLS_THRESHOLD,
    skillsDir,
    refreshedAt: Date.now()
  }
}

function readRegularFileText(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

/**
 * Verify SOUL.md contains a real CommonMark ATX (level 1-3) discipline heading
 * using the exact same block parser as parseMarkdownSections (ignoring fences,
 * 4-space indented code blocks, closed/unclosed HTML comments, and HTML closing lines).
 */
/**
 * Strip inline HTML comments (<!-- ... -->) from a heading while preserving CommonMark code spans (`...`).
 */
function stripInlineHtmlCommentsOutsideCodeSpans(heading: string): string {
  let out = ''
  let i = 0
  const len = heading.length

  while (i < len) {
    if (heading[i] === '`') {
      let tickLen = 1
      while (i + tickLen < len && heading[i + tickLen] === '`') {
        tickLen += 1
      }
      // Search for matching closing backtick run of exact length `tickLen`.
      let closePos = -1
      let j = i + tickLen
      while (j < len) {
        if (heading[j] === '`') {
          let run = 1
          while (j + run < len && heading[j + run] === '`') {
            run += 1
          }
          if (run === tickLen) {
            closePos = j + run
            break
          }
          j += run
        } else {
          j += 1
        }
      }
      if (closePos !== -1) {
        out += heading.slice(i, closePos)
        i = closePos
      } else {
        out += heading.slice(i, i + tickLen)
        i += tickLen
      }
      continue
    }

    if (heading.startsWith('<!--', i)) {
      const endIdx = heading.indexOf('-->', i + 4)
      if (endIdx !== -1) {
        i = endIdx + 3
        continue
      }
    }

    out += heading[i]
    i += 1
  }
  return out.trim()
}

export function hasRealDisciplineHeading(soulText: string): boolean {
  const sections = parseMarkdownSections(soulText)
  return sections.some((sec) => {
    if (sec.level < 1 || sec.level > 3) return false
    const visibleHeading = stripInlineHtmlCommentsOutsideCodeSpans(sec.heading)
    return DISCIPLINE_HEADING_TEXT_RE.test(visibleHeading)
  })
}

interface ActiveBotEntry {
  id: string | null
  name: string
}

function queryActiveOrcaBots(): {
  available: boolean
  byName: Map<string, ActiveBotEntry>
  byId: Map<string, ActiveBotEntry>
} {
  const empty = { available: false, byName: new Map<string, ActiveBotEntry>(), byId: new Map<string, ActiveBotEntry>() }

  const addEntry = (
    byName: Map<string, ActiveBotEntry>,
    byId: Map<string, ActiveBotEntry>,
    name: string,
    id: string | null
  ) => {
    const rec: ActiveBotEntry = { id, name }
    byName.set(name, rec)
    if (id) byId.set(id, rec)
  }

  const envOverride = process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS?.trim()
  if (envOverride) {
    try {
      const parsed = JSON.parse(envOverride) as unknown
      if (Array.isArray(parsed)) {
        const byName = new Map<string, ActiveBotEntry>()
        const byId = new Map<string, ActiveBotEntry>()
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            addEntry(byName, byId, item.trim(), null)
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null
            const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null
            if (name) addEntry(byName, byId, name, id)
          }
        }
        return { available: true, byName, byId }
      }
    } catch {
      return empty
    }
    return empty
  }

  if (process.env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim()) {
    return empty
  }

  try {
    const cli = process.env.ORCA_CLI_COMMAND?.trim() || 'orca'
    const stdout = execFileSync(cli, ['bot', 'list', '--environment', 'local', '--json'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    })
    const parsed = JSON.parse(stdout) as Record<string, unknown>
    const result = parsed?.result as Record<string, unknown> | undefined
    const list = Array.isArray(result?.bots) ? result.bots : null
    if (!list) return empty

    const byName = new Map<string, ActiveBotEntry>()
    const byId = new Map<string, ActiveBotEntry>()
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null
      if (name) addEntry(byName, byId, name, id)
    }
    return { available: true, byName, byId }
  } catch {
    return empty
  }
}

export function buildComplianceAudit(): ComplianceAudit {
  const botsDir = resolveBotsDir()
  const botsDirExists = fs.existsSync(botsDir)
  const activeLookup = queryActiveOrcaBots()
  const mcpServerPath = resolveMcpServerPath()
  const bots: BotComplianceItem[] = []

  if (botsDirExists) {
    let dirents: fs.Dirent[] = []
    try {
      dirents = fs.readdirSync(botsDir, { withFileTypes: true })
    } catch {
      dirents = []
    }

    for (const entry of dirents) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const botRoot = path.join(botsDir, entry.name)
      const botJsonText = readRegularFileText(path.join(botRoot, 'bot.json'))
      if (botJsonText === null) continue

      let diskName: string | null = null
      let diskId: string | null = null
      try {
        const parsed = JSON.parse(botJsonText) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const rec = parsed as Record<string, unknown>
        if (typeof rec.name === 'string' && rec.name.trim()) {
          diskName = rec.name.trim()
        } else if (typeof rec.displayName === 'string' && rec.displayName.trim()) {
          diskName = rec.displayName.trim()
        }
        if (typeof rec.id === 'string' && rec.id.trim()) {
          diskId = rec.id.trim()
        }
      } catch {
        continue
      }
      if (!diskName) continue

      // Match against live Orca registry; when CLI list is unavailable or empty, NEVER treat disk bots as mountable.
      const matchedLive = activeLookup.available
        ? (diskId ? activeLookup.byId.get(diskId) : undefined) ?? activeLookup.byName.get(diskName)
        : undefined
      const activeInOrca = Boolean(matchedLive)
      const resolvedName = matchedLive?.name ?? diskName
      const resolvedId = matchedLive?.id ?? diskId
      // Always pass the live registry ID (or live registry name) to --bot, never a stale disk name.
      const mountTarget = matchedLive ? (matchedLive.id ?? matchedLive.name) : null

      const soulText = readRegularFileText(path.join(botRoot, 'SOUL.md'))
      const hasSoulFile = soulText !== null
      const hasSoulDiscipline = soulText !== null && hasRealDisciplineHeading(soulText)

      const skillText = readRegularFileText(
        path.join(botRoot, 'skills', 'bots-group-context-discipline', 'SKILL.md')
      )
      const hasSkillFile = skillText !== null && skillText.trim().length > 0

      bots.push({
        dirName: entry.name,
        botName: resolvedName,
        botId: resolvedId,
        activeInOrca,
        hasSoulFile,
        hasSoulDiscipline,
        hasSkillFile,
        compliant: hasSoulDiscipline && hasSkillFile,
        registerCommand: mountTarget ? formatBotToolsAddCommand(mcpServerPath, mountTarget) : null
      })
    }
    bots.sort((a, b) => {
      if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
      return a.botName.localeCompare(b.botName)
    })
  }

  const activeBotsList = bots.filter((b) => b.activeInOrca && b.registerCommand)
  const registerCommandExample =
    activeBotsList[0]?.registerCommand ?? formatBotToolsAddCommand(mcpServerPath, '<bot-id-or-name>')

  return {
    botsDir,
    botsDirExists,
    activeBotCheckAvailable: activeLookup.available,
    totalBots: bots.length,
    activeBots: activeBotsList.length,
    compliantBots: bots.filter((b) => b.compliant).length,
    bots,
    mcpServerPath,
    registerCommandExample,
    refreshedAt: Date.now()
  }
}

export function buildSkillGovernanceInventory(): SkillGovernanceInventory {
  const inv = scanSkillInventory()
  const activeLookup = queryActiveOrcaBots()

  const bots = inv.bots.map((bot) => {
    const matchedLive = activeLookup.available
      ? (bot.botId ? activeLookup.byId.get(bot.botId) : undefined) ?? activeLookup.byName.get(bot.botName)
      : undefined
    return {
      dirName: bot.dirName,
      botName: matchedLive?.name ?? bot.botName,
      botId: matchedLive?.id ?? bot.botId,
      activeInOrca: Boolean(matchedLive),
      profile: bot.profile,
      managedSkills: bot.managedSkills,
      manualSkills: bot.manualSkills
    }
  })
  bots.sort((a, b) => {
    if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
    return a.botName.localeCompare(b.botName)
  })

  return {
    ...inv,
    activeBotCheckAvailable: activeLookup.available,
    bots
  }
}

export function previewArchiveAction(input: { skillIds: string[] }): SkillArchivePreview {
  return previewArchiveSkills(input.skillIds)
}

export function applyArchiveAction(input: { skillIds: string[] }): SkillArchiveApply {
  return archiveSkills(input.skillIds)
}

export function previewRestoreAction(input: { skillIds: string[] | 'all' }): SkillRestorePreview {
  return previewRestoreSkills(input.skillIds)
}

export function applyRestoreAction(input: { skillIds: string[] | 'all' }): SkillRestoreApply {
  return restoreSkills(input.skillIds)
}

export function previewProjectionAction(input: {
  botDirName: string
  profileName?: string | null
  skillIds?: string[] | null
}): SkillProjectionPreview {
  return previewBotProjection(input.botDirName, input.skillIds ?? null, input.profileName ?? null)
}

export function applyProjectionAction(input: {
  botDirName: string
  profileName?: string | null
  skillIds?: string[] | null
}): SkillProjectionApply {
  return applyBotProjection(input.botDirName, input.skillIds ?? null, input.profileName ?? null)
}

export function previewClearProjectionAction(input: { botDirName: string }): SkillClearProjectionPreview {
  return previewClearBotProjection(input.botDirName)
}

export function applyClearProjectionAction(input: { botDirName: string }): SkillClearProjectionApply {
  return clearBotProjection(input.botDirName)
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('hub.overview', async (input) => buildHubOverview(input))
  orca.panels.handle('hub.entryDetail', async (input) => readHubEntryDetail(input))
  orca.panels.handle('metrics.usage', async () => buildUsageMetrics())
  orca.panels.handle('compliance.audit', async () => buildComplianceAudit())
  orca.panels.handle('skills.inventory', async () => buildSkillGovernanceInventory())
  orca.panels.handle('skills.previewArchive', async (input) => previewArchiveAction(input))
  orca.panels.handle('skills.archive', async (input) => applyArchiveAction(input))
  orca.panels.handle('skills.previewRestore', async (input) => previewRestoreAction(input))
  orca.panels.handle('skills.restore', async (input) => applyRestoreAction(input))
  orca.panels.handle('skills.previewProjection', async (input) => previewProjectionAction(input))
  orca.panels.handle('skills.applyProjection', async (input) => applyProjectionAction(input))
  orca.panels.handle('skills.previewClearProjection', async (input) => previewClearProjectionAction(input))
  orca.panels.handle('skills.clearProjection', async (input) => applyClearProjectionAction(input))
}
