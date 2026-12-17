// Trusted worker for Bots Context Hub (read-only by default; Tab 4 Skill Governance writes require dry-run preview tokens).
// Reuses mcp/store.mjs and mcp/skills-store.mjs directly without modifying bot.json or unmanaged manual skills.
import { execFile, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { estimatePointerSavings, formatHandle, openReadonlyDatabase, openStore, parseMarkdownSections, resolveDbPath, type ContextHubStore } from '../mcp/store.mjs'
import {
  applyBotProjection,
  applyBotRecovery,
  applyVaultMaintenance,
  archiveSkills,
  clearBotProjection,
  DISCIPLINE_SKILL_ID,
  inspectBundledDisciplineSync,
  previewArchiveSkills,
  previewBotProjection,
  previewBotRecovery,
  previewClearBotProjection,
  previewRestoreSkills,
  previewVaultMaintenance,
  refreshBotDisciplineSkill,
  refreshVaultDisciplineSkill,
  resolveSkillPaths,
  resolveUniqueBotDir,
  restoreSkills,
  scanSkillInventory
} from '../mcp/skills-store.mjs'
import {
  detectCurrentPluginKey,
  resolveShimPaths,
  type ShimPathOptions
} from '../mcp/shim-runtime.mjs'
import {
  buildPlatformExecInvocation,
  collectOrcaElectronCandidates,
  collectStandaloneNodeCandidates,
  compareSemverDesc,
  DEFAULT_TOTAL_PROBE_BUDGET_MS,
  defaultIsExecutable,
  defaultProbeNodeCapabilities,
  defaultReadDirNames,
  isStandaloneNodeBinary,
  isStrictAbsolutePath,
  MIN_MCP_NODE_MAJOR,
  NODE24_PLACEHOLDER,
  parseNodeMajor,
  resolveOrcaAppDataDir,
  SINGLE_PROBE_TIMEOUT_MS,
  stripWinPathQuotes,
  type NodeRuntimeDiscoveryOptions,
  type ResolvedNodeRuntime
} from './platform'
import {
  applyBotMigrationPlan,
  ensureShimsAndPointer,
  getLatestMigrationSummary,
  maybeMigrateLegacyPanelState,
  prepareBotMigrationPlan,
  readMigrationPolicy,
  rollbackBotMigration,
  writeMigrationPolicy,
  type MigrationPlan
} from './migration'
import type {
  BotComplianceItem,
  ComplianceAudit,
  ComplianceAutoMigratePolicy,
  ComplianceMigrationApply,
  ComplianceMigrationPreview,
  ComplianceMigrationRollback,
  DisciplineRefreshApply,
  DisciplineRefreshPreview,
  DisciplineSyncSummary,
  HubEntryDetail,
  HubOverview,
  L3Metrics,
  LocalCommandRequest,
  McpAudit,
  Phase1ContextFile,
  ProviderCoverageSummary,
  ProviderUsageSummary,
  SkillArchiveApply,
  SkillArchivePreview,
  SkillClearProjectionApply,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillMaintenanceInput,
  SkillMaintenancePreview,
  SkillMaintenanceReceipt,
  SkillProjectionApply,
  SkillProjectionPreview,
  SkillRestoreApply,
  SkillRestorePreview,
  UsageMetrics
} from './protocol'

export {
  ensureShimsAndPointer,
  maybeMigrateLegacyPanelState,
  readMigrationPolicy,
  resolveOrcaAppDataDir,
  writeMigrationPolicy,
  type NodeRuntimeDiscoveryOptions,
  type ResolvedNodeRuntime
}

const DISCIPLINE_HEADING_TEXT_RE = /群聊上下文与\s*Token\s*纪律/
const GLOBAL_SKILLS_THRESHOLD = 30
const USAGE_WINDOW_DAYS = 7
const ORCA_CLI_SINGLE_TIMEOUT_MS = 2500
const BOT_TOOLS_SINGLE_TIMEOUT_MS = 8000
const BOT_TOOLS_BUDGET_MS = 20000
const ORCA_CLI_TOTAL_BUDGET_MS = 4000

let cachedDefaultNodeRuntime: { cacheKey: string; result: ResolvedNodeRuntime } | null = null

export function resetMcpNodeRuntimeCache(): void {
  cachedDefaultNodeRuntime = null
}

export function resolveMcpNodeRuntime(options?: NodeRuntimeDiscoveryOptions): ResolvedNodeRuntime {
  const useDefaultCache = options === undefined
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const execPath = options?.execPath ?? process.execPath
  const versions = (options?.versions ?? process.versions) as NodeJS.ProcessVersions & { electron?: string }
  const homeDir = options?.homeDir ?? os.homedir()
  const totalProbeBudgetMs =
    typeof options?.totalProbeBudgetMs === 'number' && Number.isFinite(options.totalProbeBudgetMs) && options.totalProbeBudgetMs > 0
      ? options.totalProbeBudgetMs
      : DEFAULT_TOTAL_PROBE_BUDGET_MS
  const now = options?.now ?? Date.now
  const isExecutable = options?.isExecutable ?? defaultIsExecutable
  const readDirNames = options?.readDirNames ?? defaultReadDirNames
  const probeVersion = options?.probeVersion ?? defaultProbeNodeCapabilities

  const envPathValue = env.PATH ?? env.Path ?? ''
  const overridePath = env.BOTS_CONTEXT_HUB_NODE_PATH?.trim() ?? ''
  const cacheKey = [
    platform,
    execPath,
    homeDir,
    overridePath,
    env.NVM_BIN ?? '',
    env.NVM_DIR ?? '',
    env.NVM_SYMLINK ?? '',
    env.NVM_HOME ?? '',
    env.FNM_DIR ?? '',
    env.FNM_MULTISHELL_PATH ?? '',
    env.XDG_DATA_HOME ?? '',
    env.MISE_DATA_DIR ?? '',
    env.VOLTA_HOME ?? '',
    env.ASDF_DATA_DIR ?? '',
    env.NODENV_ROOT ?? '',
    env.N_PREFIX ?? '',
    env.ProgramFiles ?? '',
    env.ProgramW6432 ?? '',
    env.LOCALAPPDATA ?? '',
    env.APPDATA ?? '',
    envPathValue
  ].join('\0')
  if (useDefaultCache && cachedDefaultNodeRuntime?.cacheKey === cacheKey) {
    return cachedDefaultNodeRuntime.result
  }

  const finish = (result: ResolvedNodeRuntime): ResolvedNodeRuntime => {
    if (useDefaultCache) {
      // Only cache verified runtimes so failed detections retry on the next refresh.
      cachedDefaultNodeRuntime = result.meetsRequirement ? { cacheKey, result } : null
    }
    return result
  }

  const deadline = now() + totalProbeBudgetMs

  if (overridePath) {
    const cleanedOverride = platform === 'win32' ? stripWinPathQuotes(overridePath) : overridePath
    if (!isStrictAbsolutePath(cleanedOverride, platform)) {
      return finish({
        executablePath: NODE24_PLACEHOLDER,
        version: null,
        meetsRequirement: false,
        runtimeKind: 'node',
        source: 'env',
        issueReason: 'BOTS_CONTEXT_HUB_NODE_PATH 必须是平台完整绝对路径，已回退为占位符。'
      })
    }
    if (!isExecutable(cleanedOverride)) {
      return finish({
        executablePath: NODE24_PLACEHOLDER,
        version: null,
        meetsRequirement: false,
        runtimeKind: 'node',
        source: 'env',
        issueReason: 'BOTS_CONTEXT_HUB_NODE_PATH 指向的文件不存在或不可执行，已回退为占位符。'
      })
    }
    const remainingMs = deadline - now()
    const probed =
      remainingMs > 0
        ? probeVersion(cleanedOverride, Math.min(SINGLE_PROBE_TIMEOUT_MS, Math.max(1, remainingMs)))
        : null
    const major = parseNodeMajor(probed)
    if (major !== null && major >= MIN_MCP_NODE_MAJOR) {
      return finish({
        executablePath: cleanedOverride,
        version: probed,
        meetsRequirement: true,
        runtimeKind: 'node',
        source: 'env',
        issueReason: null
      })
    }
    return finish({
      executablePath: NODE24_PLACEHOLDER,
      version: probed,
      meetsRequirement: false,
      runtimeKind: 'node',
      source: 'env',
      issueReason: probed
        ? `BOTS_CONTEXT_HUB_NODE_PATH 版本为 v${probed}（需 >= ${MIN_MCP_NODE_MAJOR} 且支持 node:sqlite + FTS5），已回退为占位符。`
        : 'BOTS_CONTEXT_HUB_NODE_PATH 能力探测失败（需 Node 24+ 且内置 node:sqlite + FTS5），已回退为占位符。'
    })
  }

  const execMajor = parseNodeMajor(versions.node ?? null)
  if (
    !versions.electron &&
    isStrictAbsolutePath(execPath, platform) &&
    isStandaloneNodeBinary(execPath, platform) &&
    execMajor !== null &&
    execMajor >= MIN_MCP_NODE_MAJOR
  ) {
    return finish({
      executablePath: execPath,
      version: versions.node ?? null,
      meetsRequirement: true,
      runtimeKind: 'node',
      source: 'execPath',
      issueReason: null
    })
  }

  const candidates = collectStandaloneNodeCandidates({ platform, env, homeDir, readDirNames })

  let bestLowerVersion: string | null = null
  let budgetExhausted = false
  for (const { candidatePath, source } of candidates) {
    const remainingMs = deadline - now()
    if (remainingMs <= 0) {
      budgetExhausted = true
      break
    }
    if (!isExecutable(candidatePath)) continue
    const perCandidateTimeout = Math.min(SINGLE_PROBE_TIMEOUT_MS, Math.max(1, remainingMs))
    const probed = probeVersion(candidatePath, perCandidateTimeout)
    const major = parseNodeMajor(probed)
    if (major !== null && major >= MIN_MCP_NODE_MAJOR) {
      return finish({
        executablePath: candidatePath,
        version: probed,
        meetsRequirement: true,
        runtimeKind: 'node',
        source,
        issueReason: null
      })
    }
    if (probed && (!bestLowerVersion || compareSemverDesc(probed, bestLowerVersion) < 0)) {
      bestLowerVersion = probed
    }
  }

  // Fallback to Orca Electron binary (ELECTRON_RUN_AS_NODE=1) only after passing capability probe.
  if (!budgetExhausted) {
    const electronCandidates = collectOrcaElectronCandidates({ platform, execPath, versions, env, homeDir })
    const electronEnv = { ELECTRON_RUN_AS_NODE: '1' }
    for (const electronPath of electronCandidates) {
      const remainingMs = deadline - now()
      if (remainingMs <= 0) {
        budgetExhausted = true
        break
      }
      if (!isExecutable(electronPath)) continue
      const perCandidateTimeout = Math.min(SINGLE_PROBE_TIMEOUT_MS, Math.max(1, remainingMs))
      const probed = probeVersion(electronPath, perCandidateTimeout, electronEnv)
      const major = parseNodeMajor(probed)
      if (major !== null && major >= MIN_MCP_NODE_MAJOR) {
        return finish({
          executablePath: electronPath,
          version: probed,
          meetsRequirement: true,
          runtimeKind: 'electron',
          env: electronEnv,
          source: 'electron-fallback',
          issueReason: null
        })
      }
      if (probed && (!bestLowerVersion || compareSemverDesc(probed, bestLowerVersion) < 0)) {
        bestLowerVersion = probed
      }
    }
  }

  return finish({
    executablePath: NODE24_PLACEHOLDER,
    version: bestLowerVersion,
    meetsRequirement: false,
    runtimeKind: 'node',
    source: 'fallback',
    issueReason: budgetExhausted
      ? '本机 Node 探测达到总耗时预算上限，已回退为占位符；可点击刷新重试或设置 BOTS_CONTEXT_HUB_NODE_PATH。'
      : null
  })
}

function resolveBotsDir(): string {
  const override = process.env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.orca', 'bots')
}

function resolveSkillsDir(): string {
  const globalOverride = process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR?.trim()
  if (globalOverride) return path.resolve(globalOverride)
  const override = process.env.BOTS_CONTEXT_HUB_SKILLS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.agents', 'skills')
}

function resolvePluginRootDir(): string {
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url))
    return path.resolve(thisDir, '..')
  } catch {
    return path.resolve(process.cwd())
  }
}

function resolveMcpServerPath(): string {
  return path.resolve(resolvePluginRootDir(), 'mcp', 'server.mjs')
}

function resolveBundledDisciplineDir(): string {
  return path.resolve(resolvePluginRootDir(), 'skills', DISCIPLINE_SKILL_ID)
}

function psSingleQuote(raw: string): string {
  // PowerShell 5.1 treats ASCII ' and Unicode U+2018..U+201B as single-quote delimiters.
  return `'${raw.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
}

function escapePsNativeArg(raw: string): string {
  // Escape embedded double quotes for PowerShell 5.1 -> Win32 CommandLineToArgvW.
  // When raw contains whitespace, PowerShell wraps the native arg in outer "...",
  // so trailing backslashes must also be doubled to avoid escaping the closing quote.
  const escapedQuotes = raw.replace(/(\\*)"/g, '$1$1\\"')
  return /\s/.test(raw) ? escapedQuotes.replace(/(\\+)$/, '$1$1') : escapedQuotes
}

function posixSingleQuote(raw: string): string {
  // POSIX sh/bash/zsh: inside single quotes every char is literal except ASCII '.
  return `'${raw.replace(/'/g, `'\\''`)}'`
}

function posixOuterQuote(raw: string): string {
  // Wrap a single-quoted inner command for bash/zsh: use clean outer double quotes when there is
  // no '!' (avoiding interactive history expansion), otherwise fall back to POSIX single quotes.
  if (raw.includes('!')) return posixSingleQuote(raw)
  return `"${raw.replace(/([\\"$`])/g, '\\$1')}"`
}

function quoteMcpToken(raw: string): string {
  // Single-quoted segments keep $, `, \, ", spaces, and trailing \ literal in Orca's tokenizer
  // under both 'literal' (win32) and 'escape' (posix) modes with divergesFromShell=false;
  // embedded ASCII ' is spliced as double-quoted "'" (adjacent segments join into one token).
  return `'${raw.replace(/'/g, `'"'"'`)}'`
}

/**
 * Cross-platform command formatter for `orca bot tools add`.
 * Produces exact argv: [<command>, "--name", "bots-context-hub", "--bot", <botTarget>, "--environment", "local"].
 * - Both platforms emit single-quoted inner command tokens so Orca's second-layer tokenizer
 *   ('literal' on win32, 'escape' on posix) recovers exact [executable, script] with divergesFromShell=false.
 * - win32: PowerShell 5.1+ single-quoting + CommandLineToArgvW quote/trailing-backslash escaping.
 * - posix (linux/darwin): bash/zsh outer quoting (double quotes when no '!', else single quotes).
 */
function formatCliCommandToken(cliCommand: string | undefined, platform: NodeJS.Platform): string {
  const trimmed = cliCommand?.trim()
  if (!trimmed) return platform === 'linux' ? 'orca-ide' : 'orca'
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) return trimmed
  if (platform === 'win32') return `& ${psSingleQuote(trimmed)}`
  return posixSingleQuote(trimmed)
}

export function formatBotToolsAddCommand(
  mcpServerPath: string,
  botTarget: string,
  nodePath: string = resolveMcpNodeRuntime().executablePath,
  platform: NodeJS.Platform = process.platform,
  options?: { cliCommand?: string; env?: Record<string, string> }
): string {
  const envPrefix = options?.env && Object.keys(options.env).length > 0
    ? Object.entries(options.env)
      .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string')
      .map(([k, v]) => `${k}=${v}`)
      .join(' ') + ' '
    : ''
  const innerCmd = `${envPrefix}${quoteMcpToken(nodePath)} ${quoteMcpToken(mcpServerPath)}`
  const cliToken = formatCliCommandToken(options?.cliCommand, platform)
  if (platform === 'win32') {
    return `${cliToken} bot tools add ${psSingleQuote(escapePsNativeArg(innerCmd))} --name bots-context-hub --bot ${psSingleQuote(escapePsNativeArg(botTarget))} --environment local`
  }
  return `${cliToken} bot tools add ${posixOuterQuote(innerCmd)} --name bots-context-hub --bot ${posixSingleQuote(botTarget)} --environment local`
}

export function formatBotToolsReattachCommand(
  mcpServerPath: string,
  botTarget: string,
  nodePath: string = resolveMcpNodeRuntime().executablePath,
  platform: NodeJS.Platform = process.platform,
  options?: { cliCommand?: string; env?: Record<string, string> }
): string {
  const addCmd = formatBotToolsAddCommand(mcpServerPath, botTarget, nodePath, platform, options)
  const cliToken = formatCliCommandToken(options?.cliCommand, platform)
  if (platform === 'win32') {
    const rmCmd = `${cliToken} bot tools rm bots-context-hub --bot ${psSingleQuote(escapePsNativeArg(botTarget))} --environment local`
    return `${rmCmd}; if ($?) { ${addCmd} }`
  }
  const rmCmd = `${cliToken} bot tools rm bots-context-hub --bot ${posixSingleQuote(botTarget)} --environment local`
  return `${rmCmd} && ${addCmd}`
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
      dbPath: 'hub.sqlite',
      dbExists,
      missingAuthors: aggregates.missing_authors,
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
    try {
      return store.getEntry(params)
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : ''
      if (params.section !== undefined && code === 'SECTION_NOT_FOUND') {
        const fallback = store.getEntry({
          handle: params.handle,
          offset: 0,
          max_chars: params.max_chars
        })
        return { ...fallback, section_fallback: true }
      }
      throw err
    }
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

  return {
    claude,
    codex,
    opencode,
    providerCoverage: buildProviderCoverage(activeLookup),
    globalSkillsCount,
    globalSkillsThreshold: GLOBAL_SKILLS_THRESHOLD,
    globalSkillsWarning: globalSkillsCount > GLOBAL_SKILLS_THRESHOLD,
    skillsDir: '全局技能目录',
    l3: readL3Metrics(now),
    refreshedAt: Date.now()
  }
}

function readRegularFileText(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024 ||
        fs.realpathSync(filePath) !== path.resolve(filePath)) return null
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
  agent: string | null
}

export interface OrcaCliDiscoveryOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execPath?: string
  homeDir?: string
  isExecutable?: (candidate: string) => boolean
  readFileHead?: (candidate: string) => string | null
  resolveRealPath?: (candidate: string) => string | null
}

export interface QueryActiveOrcaBotsOptions extends OrcaCliDiscoveryOptions {
  totalBudgetMs?: number
  now?: () => number
  enableCache?: boolean
  execCli?: (cliPath: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv) => string
}

const LINUX_GNOME_ORCA_PATHS = new Set(['/usr/bin/orca', '/bin/orca', '/usr/games/orca'])
const GNOME_ORCA_SIGNATURE_RE = /The Orca Team|Igalia|from orca import|orca\.ax_object|screen reader/i
const ORCA_CLI_HANDOFF_ENV_RE = /^orca_cli_(command|handoff)$/i

export function buildOrcaCliSubprocessEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (ORCA_CLI_HANDOFF_ENV_RE.test(key)) continue
    clean[key] = value
  }
  return clean
}

function defaultReadFileHead(candidate: string): string | null {
  try {
    const stat = fs.statSync(candidate)
    if (!stat.isFile()) return null
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
    const fd = fs.openSync(candidate, flags)
    try {
      const opened = fs.fstatSync(fd)
      if (!opened.isFile()) return null
      const buf = Buffer.alloc(1024)
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function defaultResolveRealPath(candidate: string): string | null {
  try {
    return fs.realpathSync(candidate)
  } catch {
    return null
  }
}

function defaultExecOrcaCli(
  cliPath: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env
): string {
  const cleanEnv = buildOrcaCliSubprocessEnv(env)
  const invocation = buildPlatformExecInvocation(cliPath, args, process.platform, cleanEnv)
  const res = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    env: cleanEnv,
    timeout: Math.max(1, Math.floor(timeoutMs)),
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw Object.assign(new Error(`Command exited with status ${res.status ?? res.signal ?? 'unknown'}`), {
      status: res.status,
      signal: res.signal
    })
  }
  return res.stdout ?? ''
}

function isLinuxGnomeScreenReader(
  candidate: string,
  readFileHead: (candidate: string) => string | null,
  resolveRealPath: (candidate: string) => string | null
): boolean {
  const normalized = path.posix.normalize(candidate)
  if (LINUX_GNOME_ORCA_PATHS.has(normalized)) return true
  const real = resolveRealPath(normalized)
  if (real && LINUX_GNOME_ORCA_PATHS.has(path.posix.normalize(real))) return true
  const head = readFileHead(normalized)
  if (!head) return false
  const isPythonScript = /^#!.*\bpython/i.test(head)
  if (isPythonScript && (path.posix.basename(normalized) === 'orca' || GNOME_ORCA_SIGNATURE_RE.test(head))) {
    return true
  }
  return GNOME_ORCA_SIGNATURE_RE.test(head)
}

function* iterateRawOrcaCliPaths(
  options: OrcaCliDiscoveryOptions | undefined,
  preferredFirst?: string | null
): Generator<string> {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const execPath = options?.execPath ?? process.execPath
  const homeDir = options?.homeDir ?? os.homedir()
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const pathSep = platform === 'win32' ? ';' : ':'
  const envPathValue = env.PATH ?? env.Path ?? ''

  const seen = new Set<string>()
  const normalizeCandidate = (candidatePath: string): string | null => {
    const trimmed = candidatePath.trim()
    if (!isStrictAbsolutePath(trimmed, platform)) return null
    const normalized = pathApi.normalize(trimmed)
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized
    if (seen.has(key)) return null
    seen.add(key)
    return normalized
  }

  function* yieldCandidate(candidatePath: string): Generator<string> {
    const normalized = normalizeCandidate(candidatePath)
    if (normalized) yield normalized
  }

  function* yieldFromStrictPath(binNames: string[]): Generator<string> {
    for (const dir of envPathValue.split(pathSep)) {
      const trimmedDir = platform === 'win32' ? stripWinPathQuotes(dir) : dir.trim()
      if (!isStrictAbsolutePath(trimmedDir, platform)) continue
      for (const binName of binNames) {
        yield* yieldCandidate(pathApi.join(trimmedDir, binName))
      }
    }
  }

  if (preferredFirst) {
    yield* yieldCandidate(preferredFirst)
  }

  // 1. Explicit ORCA_CLI_COMMAND override (strict absolute path, or bare command name resolved only in strict absolute PATH).
  const rawOverride = env.ORCA_CLI_COMMAND?.trim() ?? ''
  if (rawOverride) {
    if (isStrictAbsolutePath(rawOverride, platform)) {
      yield* yieldCandidate(rawOverride)
    } else if (!/[\\/]/.test(rawOverride)) {
      yield* yieldFromStrictPath([rawOverride])
    }
  }

  // 2. Platform-specific safe candidates.
  if (platform === 'linux') {
    const appDataOverride = env.BOTS_CONTEXT_HUB_ORCA_APPDATA?.trim() ?? ''
    if (isStrictAbsolutePath(appDataOverride, platform)) {
      yield* yieldCandidate(path.posix.join(appDataOverride, 'linux-orca-cli-shim', 'orca'))
    }
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() ?? ''
    if (isStrictAbsolutePath(xdgConfigHome, platform)) {
      yield* yieldCandidate(path.posix.join(xdgConfigHome, 'orca', 'linux-orca-cli-shim', 'orca'))
    }
    if (isStrictAbsolutePath(homeDir, platform)) {
      yield* yieldCandidate(path.posix.join(homeDir, '.config', 'orca', 'linux-orca-cli-shim', 'orca'))
    }
    if (isStrictAbsolutePath(execPath, platform)) {
      yield* yieldCandidate(path.posix.join(path.posix.dirname(execPath), 'resources', 'bin', 'orca-ide'))
    }
    yield* yieldCandidate('/opt/Orca/resources/bin/orca-ide')
    yield* yieldFromStrictPath(['orca-ide'])
    yield* yieldCandidate('/usr/local/bin/orca-ide')
    yield* yieldCandidate('/usr/bin/orca-ide')
  } else if (platform === 'darwin') {
    yield* yieldFromStrictPath(['orca', 'orca-ide'])
    if (isStrictAbsolutePath(execPath, platform)) {
      const execDir = path.posix.dirname(execPath)
      yield* yieldCandidate(path.posix.join(execDir, '..', 'Resources', 'bin', 'orca-ide'))
      yield* yieldCandidate(path.posix.join(execDir, '..', 'Resources', 'bin', 'orca'))
    }
    yield* yieldCandidate('/Applications/Orca.app/Contents/Resources/bin/orca-ide')
    yield* yieldCandidate('/Applications/Orca.app/Contents/Resources/bin/orca')
    yield* yieldCandidate('/opt/homebrew/bin/orca')
    yield* yieldCandidate('/usr/local/bin/orca')
  } else if (platform === 'win32') {
    yield* yieldFromStrictPath(['orca.exe', 'orca.cmd', 'orca-ide.exe', 'orca-ide.cmd'])
    if (isStrictAbsolutePath(execPath, platform)) {
      const execDir = path.win32.dirname(execPath)
      yield* yieldCandidate(path.win32.join(execDir, 'resources', 'bin', 'orca-ide.exe'))
      yield* yieldCandidate(path.win32.join(execDir, 'resources', 'bin', 'orca.cmd'))
    }
  } else {
    yield* yieldFromStrictPath(['orca-ide', 'orca'])
  }
}

function isSafeExecutableOrcaCli(
  candidate: string,
  platform: NodeJS.Platform,
  isExecutable: (candidate: string) => boolean,
  readFileHead: (candidate: string) => string | null,
  resolveRealPath: (candidate: string) => string | null
): boolean {
  // On Linux, reject known GNOME Screen Reader paths immediately before any stat/open.
  if (platform === 'linux' && LINUX_GNOME_ORCA_PATHS.has(path.posix.normalize(candidate))) {
    return false
  }
  // Verify regular executable file BEFORE opening/reading head so FIFOs, sockets, and missing files never block.
  if (!isExecutable(candidate)) return false
  if (platform === 'linux' && isLinuxGnomeScreenReader(candidate, readFileHead, resolveRealPath)) {
    return false
  }
  return true
}

/**
 * Resolve strictly-absolute, safe Orca CLI candidates in priority order.
 * Never returns relative paths and on Linux strictly excludes /usr/bin/orca & GNOME Screen Reader scripts.
 */
export function resolveOrcaCliCandidates(options?: OrcaCliDiscoveryOptions): string[] {
  const platform = options?.platform ?? process.platform
  const isExecutable = options?.isExecutable ?? defaultIsExecutable
  const readFileHead = options?.readFileHead ?? defaultReadFileHead
  const resolveRealPath = options?.resolveRealPath ?? defaultResolveRealPath

  const candidates: string[] = []
  for (const candidate of iterateRawOrcaCliPaths(options)) {
    if (isSafeExecutableOrcaCli(candidate, platform, isExecutable, readFileHead, resolveRealPath)) {
      candidates.push(candidate)
    }
  }
  return candidates
}

let cachedVerifiedOrcaCli: { cacheKey: string; cliPath: string } | null = null

export function resetOrcaCliCache(): void {
  cachedVerifiedOrcaCli = null
  toolsCache.clear()
}

export function queryActiveOrcaBots(options?: QueryActiveOrcaBotsOptions): {
  available: boolean
  cliPath?: string
  entries: ActiveBotEntry[]
  byName: Map<string, ActiveBotEntry>
  nameCounts: Map<string, number>
  byId: Map<string, ActiveBotEntry>
} {
  const empty = {
    available: false,
    entries: [] as ActiveBotEntry[],
    byName: new Map<string, ActiveBotEntry>(),
    nameCounts: new Map<string, number>(),
    byId: new Map<string, ActiveBotEntry>()
  }

  const addEntry = (
    entries: ActiveBotEntry[],
    byName: Map<string, ActiveBotEntry>,
    nameCounts: Map<string, number>,
    byId: Map<string, ActiveBotEntry>,
    name: string,
    id: string | null,
    agent: string | null
  ) => {
    const rec: ActiveBotEntry = { id, name, agent }
    entries.push(rec)
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
    byName.set(name, rec)
    if (id) byId.set(id, rec)
  }

  const extractAgent = (rec: Record<string, unknown>): string | null => {
    const raw = typeof rec.agent === 'string' ? rec.agent : typeof rec.runtime === 'string' ? rec.runtime : null
    const trimmed = raw?.trim().toLowerCase() ?? ''
    return trimmed && /^[a-z0-9._-]{1,40}$/.test(trimmed) ? trimmed : null
  }

  const useDefaultCache = options === undefined || options.enableCache === true
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const execPath = options?.execPath ?? process.execPath
  const now = options?.now ?? Date.now
  const totalBudgetMs =
    typeof options?.totalBudgetMs === 'number' && Number.isFinite(options.totalBudgetMs) && options.totalBudgetMs > 0
      ? options.totalBudgetMs
      : ORCA_CLI_TOTAL_BUDGET_MS
  const isExecutable = options?.isExecutable ?? defaultIsExecutable
  const readFileHead = options?.readFileHead ?? defaultReadFileHead
  const resolveRealPath = options?.resolveRealPath ?? defaultResolveRealPath
  const execCli = options?.execCli ?? defaultExecOrcaCli

  const envOverride = env.BOTS_CONTEXT_HUB_ACTIVE_BOTS?.trim()
  if (envOverride) {
    try {
      const parsed = JSON.parse(envOverride) as unknown
      if (Array.isArray(parsed)) {
        const entries: ActiveBotEntry[] = []
        const byName = new Map<string, ActiveBotEntry>()
        const nameCounts = new Map<string, number>()
        const byId = new Map<string, ActiveBotEntry>()
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            addEntry(entries, byName, nameCounts, byId, item.trim(), null, null)
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null
            const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null
            if (name) addEntry(entries, byName, nameCounts, byId, name, id, extractAgent(rec))
          }
        }
        return { available: true, entries, byName, nameCounts, byId }
      }
    } catch {
      return empty
    }
    return empty
  }

  if (env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim()) {
    return empty
  }

  const cacheKey = [
    platform,
    execPath,
    env.ORCA_CLI_COMMAND ?? '',
    env.BOTS_CONTEXT_HUB_ORCA_APPDATA ?? '',
    env.ORCA_USER_DATA_PATH ?? '',
    env.ORCA_DEV_USER_DATA_PATH ?? '',
    env.ORCA_PROFILE ?? '',
    env.XDG_CONFIG_HOME ?? '',
    env.PATH ?? env.Path ?? ''
  ].join('\0')

  const preferredCachedCli =
    useDefaultCache && cachedVerifiedOrcaCli?.cacheKey === cacheKey ? cachedVerifiedOrcaCli.cliPath : null
  const childEnv = buildOrcaCliSubprocessEnv(env)

  // Start the budget before scanning candidates and inspect each candidate lazily, stopping on first success.
  const deadline = now() + totalBudgetMs
  for (const cliPath of iterateRawOrcaCliPaths(options, preferredCachedCli)) {
    const remainingBeforeCheck = deadline - now()
    if (remainingBeforeCheck <= 0) break
    if (!isSafeExecutableOrcaCli(cliPath, platform, isExecutable, readFileHead, resolveRealPath)) {
      continue
    }
    const remainingMs = deadline - now()
    if (remainingMs <= 0) break
    try {
      const stdout = execCli(
        cliPath,
        ['bot', 'list', '--environment', 'local', '--json'],
        Math.min(ORCA_CLI_SINGLE_TIMEOUT_MS, Math.max(1, remainingMs)),
        childEnv
      )
      const parsed = JSON.parse(stdout) as Record<string, unknown>
      if (parsed?.ok === false) continue
      const result = parsed?.result as Record<string, unknown> | undefined
      const list = Array.isArray(result?.bots) ? result.bots : null
      if (!list) continue

      const entries: ActiveBotEntry[] = []
      const byName = new Map<string, ActiveBotEntry>()
      const nameCounts = new Map<string, number>()
      const byId = new Map<string, ActiveBotEntry>()
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null
        const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null
        if (name) addEntry(entries, byName, nameCounts, byId, name, id, extractAgent(rec))
      }
      if (useDefaultCache) {
        cachedVerifiedOrcaCli = { cacheKey, cliPath }
      }
      return { available: true, entries, byName, nameCounts, byId, cliPath }
    } catch {
      // Try next safe candidate within remaining time budget.
    }
  }

  // Never permanently cache failed CLI resolution so newly available shims/CLI work on next refresh.
  if (useDefaultCache) {
    cachedVerifiedOrcaCli = null
  }
  return empty
}

const serviceName = 'bots-context-hub'
const toolsCache = new Map<string, { generation: number; expires: number; audit: McpAudit | null }>()
let probeGeneration = 0
let availableToolSlots = 3
const toolWaiters = new Set<() => void>()

function releaseToolSlot(): void {
  const next = toolWaiters.values().next().value
  if (next) next()
  else availableToolSlots++
}

function acquireToolSlot(deadline: number): Promise<boolean> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.resolve(false)
  if (availableToolSlots > 0) {
    availableToolSlots--
    return Promise.resolve(true)
  }
  return new Promise(resolve => {
    const grant = () => {
      clearTimeout(timer)
      toolWaiters.delete(grant)
      resolve(true)
    }
    const timer = setTimeout(() => {
      toolWaiters.delete(grant)
      resolve(false)
    }, remaining)
    toolWaiters.add(grant)
  })
}
const botIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/

function unknownMcp(issue: McpAudit['issue']): McpAudit {
  return { mcpStatus: 'unknown', attachmentMode: 'none', issue, serviceName: null, transport: null, matchesCurrent: null }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function verifiedNodePaths(runtime = resolveMcpNodeRuntime()): string[] {
  if (!runtime.meetsRequirement) return []
  const executable = runtime.executablePath
  const canonical = defaultResolveRealPath(executable)
  return canonical && canonical !== executable ? [executable, canonical] : [executable]
}

function normalizeServerPathForMatch(rawPath: string): string {
  const slashNorm = rawPath.replace(/\\/g, '/')
  const driveMatch = /^([a-zA-Z]:)(\/.*)$/.exec(slashNorm)
  if (driveMatch) {
    return `${driveMatch[1].toLowerCase()}${path.posix.normalize(driveMatch[2])}`
  }
  return path.posix.normalize(slashNorm)
}

export function isStaleHubServerPath(scriptPath: string, currentServerPath: string): boolean {
  if (path.relative(currentServerPath, scriptPath) === '') return false
  const normScript = normalizeServerPathForMatch(scriptPath)
  const normCurrent = normalizeServerPathForMatch(currentServerPath)
  if (normScript.toLowerCase() === normCurrent.toLowerCase()) return false

  // (a) Same Orca <publisher>.bots-context-hub install root with a different version/contentHash directory.
  const currentRootMatch = /^(.+\/plugins\/[a-z0-9]+(?:-[a-z0-9]+)*\.bots-context-hub)\/[^/]+\/mcp\/server\.mjs$/i.exec(normCurrent)
  if (currentRootMatch) {
    const sharedRootPrefix = `${currentRootMatch[1].toLowerCase()}/`
    const normScriptLower = normScript.toLowerCase()
    if (normScriptLower.startsWith(sharedRootPrefix)) {
      const remainder = normScript.slice(sharedRootPrefix.length)
      if (/^[^/]+\/mcp\/server\.mjs$/i.test(remainder)) {
        return true
      }
    }
  }

  // (b) Standard Orca plugin install layout for any valid publisher key:
  //     .../plugins/<publisher>.bots-context-hub/<16-64 hex hash>/mcp/server.mjs
  return /(?:^|\/)plugins\/[a-z0-9]+(?:-[a-z0-9]+)*\.bots-context-hub\/[a-f0-9]{16,64}\/mcp\/server\.mjs$/i.test(normScript)
}

function pathsMatchNormalized(a: string, b: string): boolean {
  if (path.relative(a, b) === '') return true
  const na = normalizeServerPathForMatch(a)
  const nb = normalizeServerPathForMatch(b)
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

// Orca returns a display string in own[].detail. Never execute it or pass it to the panel.
export function classifyTools(
  stdout: string,
  server: string,
  verifiedNodes = verifiedNodePaths(),
  shimPath: string | null = resolveShimPaths().mcpShimPath
): McpAudit {
  const invalid = unknownMcp('invalid_response')
  let response: unknown
  try { response = JSON.parse(stdout) } catch { return invalid }
  if (!isRecord(response)) return invalid
  if (response.ok === false) return unknownMcp('runtime_unavailable')
  if (response.ok !== true || !isRecord(response.result)) return invalid
  if (response.result.runtimeId === null && (!Array.isArray(response.result.own) || response.result.own.length === 0)) {
    return unknownMcp('runtime_unavailable')
  }
  const { own, inherited, problems } = response.result
  if (!Array.isArray(own) || !Array.isArray(inherited) ||
      ![...own, ...inherited].every(row => isRecord(row) && typeof row.name === 'string' && row.name.trim())) return invalid
  if ([...own, ...inherited].some(row => row.name.trim() !== row.name)) return invalid
  const matches = own.filter(row => row.name === serviceName)
  const inheritedHub = inherited.some(row => row.name === serviceName)
  const other: McpAudit = { mcpStatus: 'attached_other_source', attachmentMode: 'direct', issue: 'other_source',
    serviceName, transport: null, matchesCurrent: null, staleHubInstall: false }
  const broken: McpAudit = { ...other, mcpStatus: 'misconfigured', attachmentMode: 'none', issue: 'invalid_config' }
  if (problems != null && (!isRecord(problems) || Object.keys(problems).length)) {
    return isRecord(problems) && Object.hasOwn(problems, serviceName) ? broken : invalid
  }
  if (!matches.length) {
    return inheritedHub ? other : { ...invalid, mcpStatus: 'missing', attachmentMode: 'none', issue: null }
  }
  if (matches.length !== 1 || inheritedHub) return broken
  const row = matches[0]
  if (row.remote === true) return { ...broken, transport: 'remote', matchesCurrent: false }
  if (row.remote !== false || typeof row.detail !== 'string') return broken
  const detail = row.detail.trim().replace(/^ELECTRON_RUN_AS_NODE=1\s+/, '')
  // Match the verified prefix first because both displayed paths can contain spaces.
  const executable = verifiedNodes.find(node => detail.startsWith(node + ' '))
    ?? /^(.+?[\\/](?:node|orca(?:-ide)?)(?:\.exe)?|node(?:\.exe)?)\s+/i.exec(detail)?.[1]
  const script = executable ? detail.slice(executable.length).trimStart() : ''
  if (!executable || (!path.isAbsolute(executable) && !/^node(?:\.exe)?$/i.test(executable)) ||
      !path.isAbsolute(script) || !/[\\/](?:server|mcp-shim)\.mjs$/i.test(script)) {
    return { ...broken, transport: 'stdio', matchesCurrent: false }
  }
  if (shimPath && pathsMatchNormalized(shimPath, script)) {
    return { ...other, transport: 'stdio', matchesCurrent: true, staleHubInstall: false,
      attachmentMode: 'shim', mcpStatus: 'attached_current', issue: null }
  }
  const matchesCurrent = pathsMatchNormalized(server, script)
  if (matchesCurrent) {
    return { ...other, transport: 'stdio', matchesCurrent: true, staleHubInstall: false,
      attachmentMode: 'direct', mcpStatus: 'attached_current', issue: null }
  }
  if (isStaleHubServerPath(script, server)) {
    return { ...other, transport: 'stdio', matchesCurrent: false, staleHubInstall: true,
      attachmentMode: 'direct', mcpStatus: 'attached_stale_version', issue: 'stale_version' }
  }
  return { ...other, transport: 'stdio', matchesCurrent: false, staleHubInstall: false,
    attachmentMode: 'direct', mcpStatus: 'attached_other_source', issue: 'other_source' }
}

type ToolsRunner = (cli: string, args: string[], timeout: number, env: NodeJS.ProcessEnv) => Promise<string>

const runBotTools: ToolsRunner = (cli, args, timeout, env) => new Promise((resolve, reject) => {
  const invocation = buildPlatformExecInvocation(cli, args, process.platform, env)
  execFile(invocation.command, invocation.args, {
    timeout,
    killSignal: 'SIGKILL',
    env,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    maxBuffer: 512 * 1024
  },
    (error, stdout) => error ? reject(error) : resolve(stdout))
})

export async function probeBotTools(ids: string[], cli: string, server: string, refresh: boolean,
  run = runBotTools, budgetMs = BOT_TOOLS_BUDGET_MS, verifiedNodes = verifiedNodePaths()): Promise<Map<string, McpAudit>> {
  const env = buildOrcaCliSubprocessEnv()
  const shimPath = resolveShimPaths().mcpShimPath
  const namespace = [os.hostname(), cli, server, shimPath, verifiedNodes, resolveOrcaAppDataDir(), resolveBotsDir(),
    env.ORCA_PROFILE, env.ORCA_USER_DATA_PATH, env.ORCA_DEV_USER_DATA_PATH, env.ORCA_USER_DATA_DIR, env.ORCA_HOME, env.HOME, env.USERPROFILE]
  const results = new Map<string, McpAudit>()
  const deadline = Date.now() + budgetMs
  for (const [key, item] of toolsCache) {
    if (item.expires <= Date.now()) toolsCache.delete(key)
  }
  // Claim each generation before waiting for a slot, so a late result from an
  // older audit cannot replace the outcome of a newer refresh (including failure).
  const generation = ++probeGeneration
  await Promise.all([...new Set(ids)].map(async id => {
    if (!botIdPattern.test(id)) return
    const key = JSON.stringify([...namespace, id])
    const cached = toolsCache.get(key)
    if (!refresh && cached?.audit && cached.expires > Date.now()) {
      results.set(id, cached.audit)
      return
    }
    if (cached || toolsCache.size < 512) {
      toolsCache.set(key, { generation, expires: deadline, audit: null })
    }
    let audit = unknownMcp('timeout')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!await acquireToolSlot(deadline)) return
      const timeout = Math.min(BOT_TOOLS_SINGLE_TIMEOUT_MS, deadline - Date.now())
      if (timeout <= 0) {
        releaseToolSlot()
        return
      }
      const args = ['bot', 'tools', '--environment', 'local', '--bot', id, '--json']
      // A response deadline can elapse before execFile finishes killing the child.
      // Release the shared slot only once the underlying process has settled.
      const processResult = Promise.resolve().then(() => run(cli, args, timeout, env)).finally(releaseToolSlot)
      const output = await Promise.race([
        processResult,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeout) })
      ])
      if (output !== null) audit = classifyTools(output, server, verifiedNodes, shimPath)
    } catch (err) {
      audit = unknownMcp(
        isRecord(err) && err.killed
          ? 'timeout'
          : isRecord(err) && typeof err.code === 'number' && err.code !== 0
            ? 'runtime_unavailable'
            : 'unavailable'
      )
    } finally {
      clearTimeout(timer)
      results.set(id, audit)
      if (toolsCache.get(key)?.generation === generation) {
        if (audit.mcpStatus === 'unknown') toolsCache.delete(key)
        else toolsCache.set(key, { generation, audit, expires: Date.now() + 15000 })
      }
    }
  }))
  return results
}

function hasPrivateConfig(root: string, id: string): boolean {
  try {
    if (!botIdPattern.test(id)) return false
    const bot = JSON.parse(readRegularFileText(path.join(root, 'bot.json')) ?? 'null')
    if (bot?.id !== id) return false
    const config = JSON.parse(readRegularFileText(path.join(root, '.orca', 'bot-tools.json')) ?? 'null')
    return isRecord(config) && Object.keys(config).length > 0
  } catch { return false }
}

export function formatWorkerCli(
  node: string,
  serverOrCli: string,
  platform = process.platform,
  env?: Record<string, string>
): string {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const cli = /[\\/](?:cli|cli-shim)\.mjs$/i.test(serverOrCli)
    ? serverOrCli
    : paths.join(paths.dirname(serverOrCli), 'cli.mjs')
  const args = [cli, 'get', 'ctx://scope/key', '--section', '1']
  const electronPrefix = env?.ELECTRON_RUN_AS_NODE === '1'
    ? (windows ? `$env:ELECTRON_RUN_AS_NODE='1'; ` : 'ELECTRON_RUN_AS_NODE=1 ')
    : ''
  if (windows) {
    const quotedArgs = args.map((arg) => psSingleQuote(escapePsNativeArg(arg)))
    return `${electronPrefix}& ${psSingleQuote(node)} ${quotedArgs.join(' ')}`
  }
  return `${electronPrefix}${[node, ...args].map(posixSingleQuote).join(' ')}`
}

interface AuditOptions {
  runTools?: ToolsRunner
  serverPath?: string
}

function readableScript(script: string): boolean {
  try {
    if (!path.isAbsolute(script) || /[\r\n]/.test(script) || !fs.statSync(script).isFile()) return false
    fs.accessSync(script, fs.constants.R_OK)
    return true
  } catch { return false }
}

function localCommandSupport(server: string, allowShim = true) {
  const runtime = resolveMcpNodeRuntime({})
  const shimPaths = resolveShimPaths()
  const shimReady = allowShim && readableScript(shimPaths.mcpShimPath) && readableScript(shimPaths.cliShimPath)
  const serverScriptReadable = readableScript(server)
  const workerCliReadable = readableScript(path.join(path.dirname(server), 'cli.mjs'))
  const nodeMeetsRequirement = runtime.meetsRequirement && !/[\r\n]/.test(runtime.executablePath)
    && defaultIsExecutable(runtime.executablePath)
  return {
    runtime,
    node: runtime.executablePath,
    shimPaths,
    shimReady,
    verifiedNodes: nodeMeetsRequirement ? verifiedNodePaths(runtime) : [],
    status: {
      nodeMeetsRequirement,
      runtimeKind: runtime.runtimeKind,
      shimReady,
      serverScriptReadable,
      workerCliReadable,
      nodeVersion: runtime.version?.match(/^v?(\d+\.\d+\.\d+)/)?.[1] ?? null,
      nodeIssueReason: nodeMeetsRequirement ? null : '未找到可执行的 Node 24+ 或内置 Electron 运行时，请检查 BOTS_CONTEXT_HUB_NODE_PATH。',
      canGenerateRegisterCommand: nodeMeetsRequirement && (shimReady || serverScriptReadable),
      canGenerateWorkerCliCommand: nodeMeetsRequirement && (shimReady || workerCliReadable)
    }
  }
}

export async function buildLocalCommands(
  input: LocalCommandRequest, options: AuditOptions = {}, lookup?: ReturnType<typeof queryActiveOrcaBots>
): Promise<{ command: string }> {
  const explicitServer = options.serverPath
  const server = explicitServer ?? resolveMcpServerPath()
  const allowShim = !explicitServer
  const unavailable = '本机命令不可用，请刷新并检查 Node 24、插件脚本与 Bot 挂载状态。'
  if (input?.kind === 'worker') {
    const { node, runtime, shimPaths, shimReady, status } = localCommandSupport(server, allowShim)
    if (!status.canGenerateWorkerCliCommand) throw new Error(unavailable)
    const targetCli = allowShim && shimReady ? shimPaths.cliShimPath : server
    return { command: formatWorkerCli(node, targetCli, process.platform, runtime.env) }
  }
  if ((input?.kind !== 'register' && input?.kind !== 'reattach') || !Array.isArray(input.botIds) || !input.botIds.length ||
      !input.botIds.every(id => typeof id === 'string' && botIdPattern.test(id))) throw new Error(unavailable)
  const ids = [...new Set(input.botIds)]
  const active = lookup ?? queryActiveOrcaBots()
  if (!active.available || !active.cliPath || !ids.every(id => active.byId.has(id))) throw new Error(unavailable)
  const { node, runtime, shimPaths, shimReady, verifiedNodes, status } = localCommandSupport(server, allowShim)
  const current = await probeBotTools(ids, active.cliPath, server, true, options.runTools, undefined, verifiedNodes)
  const expectedStatus = input.kind === 'reattach' ? 'attached_stale_version' : 'missing'
  if (!status.canGenerateRegisterCommand || !ids.every(id => current.get(id)?.mcpStatus === expectedStatus)) {
    throw new Error(unavailable)
  }
  const targetScript = allowShim && shimReady ? shimPaths.mcpShimPath : server
  const resolvedCli =
    (active.cliPath && defaultIsExecutable(active.cliPath) ? active.cliPath : undefined) ??
    (!lookup ? process.env.ORCA_CLI_COMMAND?.trim() || undefined : undefined)
  const formatter = input.kind === 'reattach' ? formatBotToolsReattachCommand : formatBotToolsAddCommand
  return {
    command: ids.map(id => formatter(targetScript, id, node, process.platform, {
      cliCommand: resolvedCli,
      env: runtime.env
    })).join('\n')
  }
}

export async function buildComplianceAudit(
  refresh = false, activeLookup = queryActiveOrcaBots(), options: AuditOptions = {}
): Promise<ComplianceAudit> {
  const botsDir = resolveBotsDir()
  const botsDirExists = defaultResolveRealPath(botsDir) === path.resolve(botsDir)
  const mcpServerPath = options.serverPath ?? resolveMcpServerPath()
  const { status, verifiedNodes } = localCommandSupport(mcpServerPath, !options.serverPath)
  const commandShellKind: 'posix' | 'powershell' = process.platform === 'win32' ? 'powershell' : 'posix'
  const bots: BotComplianceItem[] = []
  const probes = activeLookup.cliPath
    ? probeBotTools([...activeLookup.byId.keys()], activeLookup.cliPath, mcpServerPath, refresh,
      options.runTools, undefined, verifiedNodes)
    : Promise.resolve(new Map<string, McpAudit>())
  const l1 = new Map<string, BotComplianceItem['l1Status']>()
  try {
    for (const bot of scanSkillInventory().bots) {
      l1.set(JSON.stringify([bot.dirName, bot.botId]), bot.l1Status)
    }
  } catch {
    // A corrupt inventory cannot establish either presence or absence of a projection.
  }
  const audits = await probes

  if (botsDirExists) {
    let dirents: fs.Dirent[] = []
    try {
      dirents = fs.readdirSync(botsDir, { withFileTypes: true })
    } catch {
      dirents = []
    }

    const parsedDiskBots: Array<{
      dirName: string
      botRoot: string
      diskName: string
      diskId: string | null
    }> = []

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
      parsedDiskBots.push({ dirName: entry.name, botRoot, diskName, diskId })
    }

    const diskIdCounts = new Map<string, number>()
    const noIdDiskNameCounts = new Map<string, number>()
    for (const item of parsedDiskBots) {
      if (item.diskId) {
        diskIdCounts.set(item.diskId, (diskIdCounts.get(item.diskId) ?? 0) + 1)
      } else {
        noIdDiskNameCounts.set(item.diskName, (noIdDiskNameCounts.get(item.diskName) ?? 0) + 1)
      }
    }

    // Pass 1: record EVERY live ID present on disk (including duplicates) so no-id directories
    // can never claim a live bot that already has diskId-bearing directory record(s).
    const diskPresentLiveIds = new Set<string>()
    if (activeLookup.available) {
      for (const item of parsedDiskBots) {
        if (!item.diskId) continue
        const live = activeLookup.byId.get(item.diskId)
        if (live?.id) diskPresentLiveIds.add(live.id)
      }
    }

    for (const item of parsedDiskBots) {
      const { dirName, botRoot, diskName, diskId } = item
      // Match against live Orca registry; when diskId is present, NEVER fall back to diskName matching.
      // Only legacy disk entries without diskId may match by unique live name if that live ID does not appear on disk.
      let matchedLive: ActiveBotEntry | undefined
      if (activeLookup.available) {
        if (diskId) {
          matchedLive = (diskIdCounts.get(diskId) ?? 0) === 1 ? activeLookup.byId.get(diskId) : undefined
        } else if (
          (activeLookup.nameCounts.get(diskName) ?? 0) === 1 &&
          (noIdDiskNameCounts.get(diskName) ?? 0) === 1
        ) {
          const candidate = activeLookup.byName.get(diskName)
          if (candidate && (!candidate.id || !diskPresentLiveIds.has(candidate.id))) {
            matchedLive = candidate
          }
        }
      }
      const activeInOrca = Boolean(matchedLive)
      const resolvedName = matchedLive?.name ?? diskName
      const resolvedId = matchedLive?.id ?? diskId
      const mcp = (activeInOrca && resolvedId && audits.get(resolvedId)) || unknownMcp('unavailable')
      const diskHint = (activeInOrca || !activeLookup.available) && mcp.mcpStatus === 'unknown'
        && diskId && diskIdCounts.get(diskId) === 1 && hasPrivateConfig(botRoot, diskId)
      const l1Status = l1.get(JSON.stringify([dirName, diskId])) ?? 'unknown'
      const soulText = readRegularFileText(path.join(botRoot, 'SOUL.md'))
      const hasSoulFile = soulText !== null
      const hasSoulDiscipline = soulText !== null && hasRealDisciplineHeading(soulText)

      const skillText = readRegularFileText(
        path.join(botRoot, 'skills', 'bots-group-context-discipline', 'SKILL.md')
      )
      const hasSkillFile = skillText !== null && skillText.trim().length > 0

      const canMigrateToShim = Boolean(
        status.nodeMeetsRequirement &&
        activeInOrca &&
        resolvedId &&
        diskId &&
        diskIdCounts.get(diskId) === 1 &&
        (mcp.mcpStatus === 'attached_stale_version' ||
          mcp.mcpStatus === 'missing' ||
          (mcp.mcpStatus === 'attached_current' && mcp.attachmentMode !== 'shim'))
      )

      bots.push({
        ...mcp,
        issue: diskHint ? 'unknown_with_disk_config' : mcp.issue,
        l1Status,
        dirName,
        botName: resolvedName,
        botId: resolvedId,
        activeInOrca,
        hasSoulFile,
        hasSoulDiscipline,
        hasSkillFile,
        compliant: hasSoulDiscipline && hasSkillFile,
        canGenerateRegisterCommand: status.canGenerateRegisterCommand && activeInOrca
          && !!resolvedId && mcp.mcpStatus === 'missing',
        canGenerateReattachCommand: status.canGenerateRegisterCommand && activeInOrca
          && !!resolvedId && mcp.mcpStatus === 'attached_stale_version',
        canMigrateToShim
      })
    }
    bots.sort((a, b) => {
      if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
      return a.botName.localeCompare(b.botName) || a.dirName.localeCompare(b.dirName)
    })
  }

  const matched = new Set(bots.filter(b => b.activeInOrca).map(b => b.botId))
  for (const [botId, bot] of activeLookup.byId) {
    if (matched.has(botId)) continue
    const mcp = audits.get(botId) ?? unknownMcp('unavailable')
    bots.push({ ...mcp, l1Status: 'unknown', dirName: '', botName: bot.name,
      botId, activeInOrca: true, hasSoulFile: null, hasSoulDiscipline: null, hasSkillFile: null,
      compliant: null,
      canGenerateRegisterCommand: status.canGenerateRegisterCommand && mcp.mcpStatus === 'missing',
      canGenerateReattachCommand: status.canGenerateRegisterCommand && mcp.mcpStatus === 'attached_stale_version' })
  }
  const activeBotsList = bots.filter(b => b.activeInOrca)

  const policy = readMigrationPolicy()
  const latestMigration = getLatestMigrationSummary()

  return {
    ...status,
    autoMigrateStaleOnActivate: policy.autoMigrateStaleOnActivate,
    latestMigration,
    botsDirExists,
    activeBotCheckAvailable: activeLookup.available,
    totalBots: bots.length,
    activeBots: activeBotsList.length,
    compliantBots: bots.filter((b) => b.compliant).length,
    mcpAttachedCurrent: activeBotsList.filter((b) => b.mcpStatus === 'attached_current').length,
    mcpStaleVersion: activeBotsList.filter((b) => b.mcpStatus === 'attached_stale_version').length,
    l1Matched: activeBotsList.filter((b) => b.l1Status === 'matched').length,
    bots,
    commandShellKind,
    refreshedAt: Date.now()
  }
}

const PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000

interface BotHandleRecord {
  botHandle: string
  botId: string
  dirName: string
}

const botHandleToRecord = new Map<string, BotHandleRecord>()
const botIdentityToHandle = new Map<string, BotHandleRecord>()

function getOrAssignBotHandle(botId: string, dirName: string): BotHandleRecord {
  const identity = JSON.stringify([botId, dirName])
  const existing = botIdentityToHandle.get(identity)
  if (existing) return existing
  const botHandle = `bot-${crypto.randomBytes(16).toString('base64url')}`
  const rec = { botHandle, botId, dirName }
  botIdentityToHandle.set(identity, rec)
  botHandleToRecord.set(botHandle, rec)
  return rec
}

export function formatSkillBotDisplayName(botName: string, botId: string, dirName: string): string {
  return dirName && dirName !== botId ? `${botName} (${dirName} · ${botId})` : `${botName} (${botId})`
}

interface VaultPreviewIntent {
  skillIds: string[]
  manifestRevision: number
  packageHashes: Record<string, string>
  planHashes: Record<string, string>
}

interface BotPreviewIntent {
  target: BotHandleRecord & { displayName: string }
  skillIds: string[] | null
  profileName: string | null
  planHash: string
}

type MaintenanceIntent = (
  | { kind: 'bot_recovery'; target: BotPreviewIntent['target'] }
  | { kind: 'vault_recovery' | 'migration'; skillId: string }
) & { planHash: string }

interface DisciplineRefreshIntent {
  bundleDir: string
  bundledPackageSha256: string
  vaultManifestRevision: number
  vaultNeedsUpdate: boolean
  affectedBots: Array<{
    botHandle: string
    botId: string
    dirName: string
    botName: string
    profile: string | null
  }>
}

type PreviewIntents = {
  archive: VaultPreviewIntent
  restore: VaultPreviewIntent
  projection: BotPreviewIntent
  clear_projection: BotPreviewIntent
  maintenance: MaintenanceIntent
  migration: { plan: MigrationPlan; botsDir: string }
  refresh_discipline: DisciplineRefreshIntent
}

type PreviewTokenRecord = { [A in keyof PreviewIntents]: { action: A; expiresAt: number; intent: PreviewIntents[A] } }[keyof PreviewIntents]
let activePreview: { token: string; record: PreviewTokenRecord } | null = null

// Target the exact token so a delayed cancellation cannot invalidate a newer preview.
function takePreview(token: string): PreviewTokenRecord | null {
  if (!activePreview || activePreview.token !== token) return null
  const { record } = activePreview
  activePreview = null
  return record
}

function issuePreviewToken<A extends keyof PreviewIntents>(action: A, intent: PreviewIntents[A]): { token: string; expiresAt: number } {
  const now = Date.now()
  const token = crypto.randomBytes(24).toString('base64url')
  const expiresAt = now + PREVIEW_TOKEN_TTL_MS
  activePreview = { token, record: { action, intent, expiresAt } as PreviewTokenRecord }
  return { token, expiresAt }
}

function consumePreviewToken<A extends keyof PreviewIntents>(
  token: unknown,
  expectedAction: A
): PreviewIntents[A] {
  const now = Date.now()
  if (typeof token !== 'string' || token.trim().length === 0) {
    const err = new Error('PREVIEW_STALE: 缺少有效的预览令牌，请先重新预览。') as Error & { code?: string }
    err.code = 'PREVIEW_STALE'
    throw err
  }
  const rec = takePreview(token)
  if (!rec || rec.action !== expectedAction || rec.expiresAt <= now) {
    const err = new Error('PREVIEW_STALE: 预览令牌已失效或过期，请重新预览。') as Error & { code?: string }
    err.code = 'PREVIEW_STALE'
    throw err
  }
  return rec.intent as PreviewIntents[A]
}

const SANITIZED_SKILL_ERROR_MESSAGES: Record<string, string> = {
  PREVIEW_STALE: '预览已过期或磁盘状态已变化，请重新预览后再确认。',
  MANIFEST_CORRUPT: '技能清单文件已损坏或不可读，已拒绝写入以保护数据。',
  BOT_NOT_ACTIVE: '目标 Bot 未在当前 Orca 实时注册表中处于活跃状态。',
  BOT_IDENTITY_MISMATCH: '目标 Bot 目录的 bot.json 身份与实时注册表不一致。',
  BOT_ID_AMBIGUOUS: '检测到多个本地 Bot 目录使用相同身份标识，已拒绝写入以防误操作。',
  RECOVERY_PENDING: '存在未完成的操作，可预览续做或退出。',
  RECOVERY_CONFLICT: '待恢复操作的文件归属或内容已变化，已保留现有文件。',
  LEGACY_MANIFEST: '历史整树指纹或事务归属证据缺失，已保留原内容。',
  MIGRATION_SOURCE_UNVERIFIED: '需要与历史摘要一致的独立全局对照包。',
  NO_PENDING_OPERATION: '当前没有可退出的未完成操作。',
  PUBLISH_UNSUPPORTED: '当前卷或系统缺少独占目录移动能力。',
  PUBLISH_CROSS_VOLUME: '待移动目录与事务工作目录需要位于同一卷。',
  PUBLISH_PATH_UNAVAILABLE: '技能或工作目录不可写。',
  MANUAL_MODIFICATION_CONFLICT: '受管技能目录已被手工修改，已拒绝覆盖或删除。',
  DESTINATION_EXISTS: '目标位置已存在同名条目，已拒绝覆盖。',
  PATH_ESCAPE: '检测到符号链接越界或非普通目录/文件，已拦截操作。',
  SYMLINK_NOT_ALLOWED: '检测到非法符号链接，已拦截操作。',
  INVALID_BOT_SKILLS_DIR: 'Bot skills 目录校验失败，必须是普通物理目录。',
  INVALID_SKILL_PACKAGE: '技能包结构不完整或包含非法条目。',
  UNSUPPORTED_FILESYSTEM: '当前文件系统不支持稳定 inode 标识，写操作已安全拦截。',
  CAS_CONFLICT: '目标 Bot 配置文件在预览后发生变更，已中止写入，请刷新重试。',
  INVALID_BOT_TOOLS: '目标 Bot 的 bot-tools.json 格式无效或存在重复服务名，请先修复。',
  UNSUPPORTED_MCP_STATE: '所选 Bot 当前挂载状态不支持一键迁移（如自定义第三方源），请检查后重试。',
  TX_NOT_FOUND: '未找到对应的迁移事务记录，无法撤销。',
  TX_NOT_ROLLBACKABLE: '该迁移事务已撤销或未完整提交，无法重复撤销。',
  RUNTIME_UNAVAILABLE: '未找到可用的 Node 24+ 或内置 Electron 运行时。',
  ORCA_CLI_UNAVAILABLE: '未找到可用的 Orca CLI，无法核验当前 Bot 挂载状态。',
  LOCK_TIMEOUT: '技能仓库正被其他进程占用，请稍后重试。',
  LOCK_ERROR: '无法获取技能仓库排他锁。',
  INVALID_PARAMS: '请求参数不合法，请检查后重试。',
  SKILL_NOT_FOUND: '未找到目标技能。',
  NOT_FOUND: '未找到目标技能或 Bot。',
  IO_ERROR: '文件系统访问失败，请检查权限后重试。'
}

function toSanitizedSkillError(err: unknown): Error & { code: string } {
  const rawCode =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  // Strict domain whitelist: NEVER pass through raw Node fs error codes (ENOENT/EACCES/EPERM) or system paths.
  const whitelistedCode = Object.prototype.hasOwnProperty.call(SANITIZED_SKILL_ERROR_MESSAGES, rawCode)
    ? rawCode
    : 'IO_ERROR'
  const msg = SANITIZED_SKILL_ERROR_MESSAGES[whitelistedCode]
  const sanitized = new Error(`${whitelistedCode}: ${msg}`) as Error & { code: string }
  sanitized.code = whitelistedCode
  return sanitized
}

function runSanitizedSkillOp<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    throw toSanitizedSkillError(err)
  }
}

function resolveActiveBotByHandle(botHandle: string): BotPreviewIntent['target'] {
  const rec = botHandleToRecord.get(botHandle)
  if (!rec) throw Object.assign(new Error('Unknown Bot handle'), { code: 'BOT_NOT_ACTIVE' })
  const lookup = queryActiveOrcaBots()
  const live = lookup.available ? lookup.byId.get(rec.botId) : undefined
  if (!live) throw Object.assign(new Error('Inactive Bot handle'), { code: 'BOT_NOT_ACTIVE' })
  const disk = resolveUniqueBotDir(resolveSkillPaths(), rec.botId)
  if (disk.botDirName !== rec.dirName) {
    throw Object.assign(new Error('Bot directory changed'), { code: 'BOT_IDENTITY_MISMATCH' })
  }
  return { ...rec, displayName: formatSkillBotDisplayName(live.name, rec.botId, rec.dirName) }
}

function assertBotStillActive(target: BotPreviewIntent['target']): void {
  const lookup = queryActiveOrcaBots()
  if (!lookup.available || !lookup.byId.has(target.botId)) {
    throw Object.assign(new Error('Bot availability changed since preview'), { code: 'PREVIEW_STALE' })
  }
}

export function buildSkillGovernanceInventory(): SkillGovernanceInventory {
  activePreview = null
  return runSanitizedSkillOp(() => {
    const inv = scanSkillInventory()
    const activeLookup = queryActiveOrcaBots()

    // Detect duplicate bot.json ids across disk directories so ambiguous bots are never marked active/selectable
    const idCounts = new Map<string, number>()
    for (const bot of inv.bots) {
      if (bot.botId) {
        idCounts.set(bot.botId, (idCounts.get(bot.botId) ?? 0) + 1)
      }
    }

    const bots = inv.bots
      .map((bot) => {
        const matchedLive =
          activeLookup.available && bot.botId ? activeLookup.byId.get(bot.botId) : undefined
        const resolvedId = matchedLive?.id ?? bot.botId
        if (!resolvedId) return null
        const resolvedName = matchedLive?.name ?? bot.botName
        const isUnique = (idCounts.get(resolvedId) ?? 0) === 1
        const handleRec = getOrAssignBotHandle(resolvedId, bot.dirName)
        return {
          botHandle: handleRec.botHandle,
          botName: resolvedName,
          botId: resolvedId,
          dirName: bot.dirName,
          displayName: formatSkillBotDisplayName(resolvedName, resolvedId, bot.dirName),
          activeInOrca: Boolean(matchedLive) && isUnique,
          profile: bot.profile,
          expectedSkills: bot.expectedSkills,
          missingSources: bot.missingSources,
          profileStatus: bot.profileStatus,
          pendingAction: bot.pendingAction,
          canExitPending: bot.canExitPending,
          retainedSkills: bot.retainedSkills,
          registeredManagedCount: bot.registeredManagedCount,
          manifestRevision: bot.manifestRevision,
          managedSkills: bot.managedSkills,
          manualSkills: bot.manualSkills
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)

    bots.sort((a, b) => {
      if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
      return (
        a.botName.localeCompare(b.botName) ||
        a.dirName.localeCompare(b.dirName) ||
        a.botId.localeCompare(b.botId)
      )
    })

    const activeBotRefsBySkill = new Map<string, string[]>()
    for (const bot of bots) {
      if (!bot.activeInOrca) continue
      for (const managed of bot.managedSkills) {
        const list = activeBotRefsBySkill.get(managed.skillId) ?? []
        if (!list.includes(bot.botName)) list.push(bot.botName)
        activeBotRefsBySkill.set(managed.skillId, list)
      }
    }
    const profileRefsBySkill = new Map<string, string[]>()
    for (const [profileName, skillIds] of Object.entries(inv.profiles)) {
      for (const skillId of skillIds) {
        const list = profileRefsBySkill.get(skillId) ?? []
        if (!list.includes(profileName)) list.push(profileName)
        profileRefsBySkill.set(skillId, list)
      }
    }
    const globalSkills = inv.globalSkills.map((skill) => ({
      ...skill,
      referencedByBots: activeBotRefsBySkill.get(skill.skillId) ?? [],
      referencedByProfiles: profileRefsBySkill.get(skill.skillId) ?? []
    }))

    let disciplineSync: DisciplineSyncSummary | null = null
    try {
      const bundleDir = resolveBundledDisciplineDir()
      if (fs.existsSync(path.join(bundleDir, 'SKILL.md'))) {
        const sync = inspectBundledDisciplineSync(bundleDir, { botsDir: resolveBotsDir() })
        const activeIds = new Set(bots.filter((b) => b.activeInOrca).map((b) => b.botId))
        const activeOutdated = activeLookup.available
          ? sync.outdatedBots.filter((b) => b.botId && activeIds.has(b.botId))
          : sync.outdatedBots
        disciplineSync = {
          skillId: sync.skillId,
          bundledSha256: sync.bundledSha256,
          currentSourceSha256: sync.currentSourceSha256,
          vaultNeedsUpdate: sync.vaultNeedsUpdate,
          outdatedBotCount: activeOutdated.length,
          outdatedBotNames: activeOutdated.map((b) => b.botName),
          needsRefresh: sync.vaultNeedsUpdate || activeOutdated.length > 0
        }
      }
    } catch {
      disciplineSync = null
    }

    return {
      paths: inv.paths,
      unsupportedRoots: inv.unsupportedRoots ?? [],
      disciplineSync,
      vaultManifestRevision: inv.vaultManifestRevision,
      pendingVaultOperations: inv.pendingVaultOperations,
      retainedVaultSkills: inv.retainedVaultSkills,
      tokenEstimateNote: inv.tokenEstimateNote,
      healthyLimit: inv.healthyLimit,
      warnLimit: inv.warnLimit,
      healthStatus: inv.healthStatus,
      globalCount: inv.globalCount,
      vaultCount: inv.vaultCount,
      globalEstimatedTokens: inv.globalEstimatedTokens,
      vaultEstimatedTokens: inv.vaultEstimatedTokens,
      savedEstimatedTokens: inv.savedEstimatedTokens,
      categoryCounts: inv.categoryCounts,
      globalSkills,
      vaultSkills: inv.vaultSkills,
      profiles: inv.profiles,
      activeBotCheckAvailable: activeLookup.available,
      bots,
      refreshedAt: inv.refreshedAt
    }
  })
}

export function previewArchiveAction(input: { skillIds: string[] }): SkillArchivePreview {
  return runSanitizedSkillOp(() => {
    const prev = previewArchiveSkills(input.skillIds)
    const { token, expiresAt } = issuePreviewToken('archive', {
      skillIds: prev.toArchive.map((i) => i.skillId),
      manifestRevision: prev.manifestRevision,
      packageHashes: prev.packageHashes,
      planHashes: prev.planHashes
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      manifestRevision: prev.manifestRevision,
      archivableCount: prev.toArchive.filter(item => !item.cleanupOnly).length,
      toArchive: prev.toArchive,
      aliasLinksToRemove: prev.aliasLinksToRemove,
      conflicts: prev.conflicts,
      estimatedSavedTokens: prev.estimatedSavedTokens
    }
  })
}

export function applyArchiveAction(input: { previewToken: string }): SkillArchiveApply {
  return runSanitizedSkillOp(() => {
    const rec = consumePreviewToken(input?.previewToken, 'archive')
    if (rec.skillIds.length === 0) {
      return {
        dryRun: false,
        manifestRevision: rec.manifestRevision,
        archived: [],
        removedAliasLabels: [],
        items: [],
        conflicts: [],
        errors: [],
        cleanupPending: [],
        estimatedSavedTokens: 0
      }
    }
    return archiveSkills(rec.skillIds, {
      expectedRevision: rec.manifestRevision,
      expectedPackageHashes: rec.packageHashes,
      expectedVaultPlans: rec.planHashes
    })
  })
}

export function previewRestoreAction(input: { skillIds: string[] | 'all' }): SkillRestorePreview {
  return runSanitizedSkillOp(() => {
    const prev = previewRestoreSkills(input.skillIds)
    const { token, expiresAt } = issuePreviewToken('restore', {
      skillIds: prev.toRestore.map((i) => i.skillId),
      manifestRevision: prev.manifestRevision,
      packageHashes: prev.packageHashes,
      planHashes: prev.planHashes
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      manifestRevision: prev.manifestRevision,
      toRestore: prev.toRestore,
      aliasLinksToRestore: prev.aliasLinksToRestore,
      conflicts: prev.conflicts
    }
  })
}

export function applyRestoreAction(input: { previewToken: string }): SkillRestoreApply {
  return runSanitizedSkillOp(() => {
    const rec = consumePreviewToken(input?.previewToken, 'restore')
    if (rec.skillIds.length === 0) {
      return {
        dryRun: false,
        manifestRevision: rec.manifestRevision,
        restored: [],
        partial: [],
        conflicts: [],
        errors: [],
        cleanupPending: [],
        restoredAliasLabels: [],
        items: []
      }
    }
    return restoreSkills(rec.skillIds, {
      expectedRevision: rec.manifestRevision,
      expectedPackageHashes: rec.packageHashes,
      expectedVaultPlans: rec.planHashes
    })
  })
}

export function previewProjectionAction(input: {
  botHandle: string
  profileName?: string | null
  skillIds?: string[] | null
}): SkillProjectionPreview {
  return runSanitizedSkillOp(() => {
    const target = resolveActiveBotByHandle(input.botHandle)
    const skillIds = input.skillIds?.slice() ?? null
    const profileName = input.profileName ?? null
    const prev = previewBotProjection(target.dirName, skillIds, profileName, { expectedBotId: target.botId })
    const { token, expiresAt } = issuePreviewToken('projection', { target, skillIds, profileName, planHash: prev.planHash })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      botHandle: target.botHandle,
      displayName: target.displayName,
      profileName: prev.profileName,
      manifestRevision: prev.manifestRevision,
      toAdd: prev.toAdd,
      toUpdate: prev.toUpdate,
      toKeep: prev.toKeep,
      toRemove: prev.toRemove,
      missing: prev.missing,
      manualConflicts: prev.manualConflicts,
      recovery: prev.recovery
    }
  })
}

export function applyProjectionAction(input: { previewToken: string }): SkillProjectionApply {
  return runSanitizedSkillOp(() => {
    const { target, skillIds, profileName, planHash } = consumePreviewToken(input?.previewToken, 'projection')
    const res = applyBotProjection(target.dirName, skillIds, profileName, {
      expectedBotId: target.botId,
      expectedPlanHash: planHash,
      verifyBotActive: () => assertBotStillActive(target)
    })
    return {
      dryRun: false,
      botHandle: target.botHandle,
      displayName: target.displayName,
      profileName: res.profileName,
      manifestRevision: res.manifestRevision,
      added: res.added,
      updated: res.updated,
      removed: res.removed,
      missing: res.missing,
      manualConflicts: res.manualConflicts,
      items: res.items,
      cleanupPending: res.cleanupPending
    }
  })
}

export function previewClearProjectionAction(input: { botHandle: string }): SkillClearProjectionPreview {
  return runSanitizedSkillOp(() => {
    const target = resolveActiveBotByHandle(input.botHandle)
    const prev = previewClearBotProjection(target.dirName, { expectedBotId: target.botId })
    const { token, expiresAt } = issuePreviewToken('clear_projection', {
      target,
      skillIds: null,
      profileName: null,
      planHash: prev.planHash
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      botHandle: target.botHandle,
      displayName: target.displayName,
      manifestRevision: prev.manifestRevision,
      toRemove: prev.toRemove,
      manualConflicts: prev.manualConflicts,
      preservedManualSkills: prev.preservedManualSkills,
      recovery: prev.recovery
    }
  })
}

export function applyClearProjectionAction(input: { previewToken: string }): SkillClearProjectionApply {
  return runSanitizedSkillOp(() => {
    const { target, planHash } = consumePreviewToken(input?.previewToken, 'clear_projection')
    const res = clearBotProjection(target.dirName, {
      expectedBotId: target.botId,
      expectedPlanHash: planHash,
      verifyBotActive: () => assertBotStillActive(target)
    })
    return {
      dryRun: false,
      botHandle: target.botHandle,
      displayName: target.displayName,
      manifestRevision: res.manifestRevision,
      removed: res.removed,
      manualConflicts: res.manualConflicts,
      preservedManualSkills: res.preservedManualSkills,
      items: res.items,
      cleanupPending: res.cleanupPending
    }
  })
}

export function previewMaintenanceAction(input: SkillMaintenanceInput): SkillMaintenancePreview {
  return runSanitizedSkillOp(() => {
    let displayName: string | null = null
    let intent: MaintenanceIntent
    let preview
    if (input?.kind === 'bot_recovery') {
      const target = resolveActiveBotByHandle(input.botHandle)
      preview = previewBotRecovery(target.dirName, { expectedBotId: target.botId })
      displayName = target.displayName
      intent = { kind: input.kind, target, planHash: preview.planHash }
    } else if (input?.kind === 'vault_recovery' || input?.kind === 'migration') {
      preview = previewVaultMaintenance(input.skillId, input.kind === 'migration' ? 'migrate' : 'recover')
      intent = { kind: input.kind, skillId: input.skillId, planHash: preview.planHash }
    } else {
      throw Object.assign(new Error('Unknown maintenance action'), { code: 'INVALID_PARAMS' })
    }
    const issued = preview.reason ? null : issuePreviewToken('maintenance', intent)
    return {
      skillId: preview.skillId, displayName, mode: preview.mode, reason: preview.reason,
      previewToken: issued?.token ?? null, expiresAt: issued?.expiresAt ?? null
    }
  })
}

export function applyMaintenanceAction(input: { previewToken: string }): SkillMaintenanceReceipt {
  return runSanitizedSkillOp(() => {
    const approved = consumePreviewToken(input?.previewToken, 'maintenance')
    if (approved.kind === 'bot_recovery') {
      const { target, planHash } = approved
      return applyBotRecovery(target.dirName, {
        expectedBotId: target.botId, expectedPlanHash: planHash,
        verifyBotActive: () => assertBotStillActive(target)
      })
    }
    return applyVaultMaintenance(approved.skillId, approved.kind === 'migration' ? 'migrate' : 'recover', {
      expectedPlanHash: approved.planHash
    })
  })
}

export async function previewMigrationAction(
  input: { botIds: string[] },
  options: AuditOptions & ShimPathOptions = {},
  lookup?: ReturnType<typeof queryActiveOrcaBots>
): Promise<ComplianceMigrationPreview> {
  if (!Array.isArray(input?.botIds) || input.botIds.length === 0 ||
      !input.botIds.every((id) => typeof id === 'string' && botIdPattern.test(id))) {
    throw toSanitizedSkillError({ code: 'INVALID_PARAMS' })
  }
  const ids = [...new Set(input.botIds)]
  const active = lookup ?? queryActiveOrcaBots()
  if (!active.available || !ids.every((id) => active.byId.has(id))) {
    throw toSanitizedSkillError({ code: 'BOT_NOT_ACTIVE' })
  }
  if (!active.cliPath) {
    throw toSanitizedSkillError({ code: 'ORCA_CLI_UNAVAILABLE' })
  }

  // Keep dry-run preview strictly read-only: never write shims/pointer during preview.
  // applyMigrationAction() ensures shims/pointer are materialized before writing bot-tools.json.
  const shimPaths = resolveShimPaths(options)
  const server = options.serverPath ?? resolveMcpServerPath()
  const { runtime, verifiedNodes } = localCommandSupport(server)
  if (!runtime.meetsRequirement) {
    throw toSanitizedSkillError({ code: 'RUNTIME_UNAVAILABLE' })
  }
  const targetScriptPath = shimPaths.mcpShimPath
  const usesShim = true

  const audits = await probeBotTools(ids, active.cliPath, server, true, options.runTools, undefined, verifiedNodes)

  const botsDir = resolveBotsDir()
  const skillPaths = resolveSkillPaths({ botsDir })
  const targets: Array<{
    botId: string
    dirName: string
    botName: string
    botRoot: string
    mcpStatus: string
    attachmentMode: 'shim' | 'direct' | 'none'
  }> = []

  try {
    for (const botId of ids) {
      const live = active.byId.get(botId)
      if (!live) throw Object.assign(new Error('Inactive bot'), { code: 'BOT_NOT_ACTIVE' })
      const disk = resolveUniqueBotDir(skillPaths, botId)
      const audit = audits.get(botId)
      // Fail-closed when bot tools probe did not return an audit for this bot.
      const mcpStatus = audit?.mcpStatus ?? 'unknown'
      const attachmentMode = audit?.attachmentMode ?? 'none'
      targets.push({
        botId,
        dirName: disk.botDirName,
        botName: live.name,
        botRoot: disk.botDir,
        mcpStatus,
        attachmentMode
      })
    }
    const plan = prepareBotMigrationPlan(targets, runtime, targetScriptPath, usesShim)
    const { token, expiresAt } = issuePreviewToken('migration', { plan, botsDir })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      usesShim,
      usesElectronFallback: runtime.runtimeKind === 'electron',
      restartHint: true,
      items: plan.items.map((item) => ({
        botId: item.botId,
        botName: item.botName,
        beforeMode: item.beforeMode,
        afterMode: usesShim ? 'shim' : 'direct',
        action: item.action
      }))
    }
  } catch (err) {
    throw toSanitizedSkillError(err)
  }
}

export function applyMigrationAction(
  input: { previewToken: string },
  options: ShimPathOptions = {}
): ComplianceMigrationApply {
  return runSanitizedSkillOp(() => {
    const { plan, botsDir } = consumePreviewToken(input?.previewToken, 'migration')
    if (plan.usesShim) {
      ensureShimsAndPointer({
        ...options,
        pluginRootDir: resolvePluginRootDir()
      })
    }
    const result = applyBotMigrationPlan(plan, { ...options, botsDir })
    toolsCache.clear()
    return {
      dryRun: false,
      txId: result.txId,
      status: result.status,
      migratedCount: result.migratedCount,
      attachedCount: result.attachedCount,
      usesElectronFallback: result.usesElectronFallback,
      restartHint: true,
      canRollback: result.canRollback,
      bots: result.bots
    }
  })
}

export function rollbackMigrationAction(
  input: { txId: string },
  options: ShimPathOptions = {}
): ComplianceMigrationRollback {
  return runSanitizedSkillOp(() => {
    const res = rollbackBotMigration(input?.txId, { ...options, botsDir: resolveBotsDir() })
    toolsCache.clear()
    return res
  })
}

export function setAutoMigratePolicyAction(
  input: { autoMigrateStaleOnActivate: boolean },
  options: ShimPathOptions = {}
): ComplianceAutoMigratePolicy {
  return runSanitizedSkillOp(() => {
    const saved = writeMigrationPolicy(Boolean(input?.autoMigrateStaleOnActivate), options)
    return {
      autoMigrateStaleOnActivate: saved.autoMigrateStaleOnActivate,
      updatedAt: saved.updatedAt
    }
  })
}

export function previewRefreshDisciplineAction(
  options: { bundleDir?: string } = {}
): DisciplineRefreshPreview {
  return runSanitizedSkillOp(() => {
    const bundleDir = options.bundleDir ?? resolveBundledDisciplineDir()
    const sync = inspectBundledDisciplineSync(bundleDir, { botsDir: resolveBotsDir() })
    const activeLookup = queryActiveOrcaBots()
    const affectedBots: DisciplineRefreshIntent['affectedBots'] = []
    const previewBots: DisciplineRefreshPreview['affectedBots'] = []

    for (const bot of sync.outdatedBots) {
      if (!bot.botId) continue
      const live = activeLookup.available ? activeLookup.byId.get(bot.botId) : undefined
      if (activeLookup.available && !live) continue
      const botName = live?.name ?? bot.botName
      const handleRec = getOrAssignBotHandle(bot.botId, bot.dirName)
      const displayName = formatSkillBotDisplayName(botName, bot.botId, bot.dirName)
      affectedBots.push({
        botHandle: handleRec.botHandle,
        botId: bot.botId,
        dirName: bot.dirName,
        botName,
        profile: bot.profile
      })
      previewBots.push({
        botHandle: handleRec.botHandle,
        botName,
        displayName,
        profile: bot.profile,
        currentSha256: bot.currentSha256
      })
    }

    const needsRefresh = sync.vaultNeedsUpdate || affectedBots.length > 0
    const issued = needsRefresh
      ? issuePreviewToken('refresh_discipline', {
          bundleDir,
          bundledPackageSha256: sync.bundledPackageSha256,
          vaultManifestRevision: sync.vaultManifestRevision,
          vaultNeedsUpdate: sync.vaultNeedsUpdate,
          affectedBots
        })
      : null

    return {
      dryRun: true,
      previewToken: issued?.token ?? null,
      expiresAt: issued?.expiresAt ?? null,
      skillId: sync.skillId,
      oldSha256: sync.currentSourceSha256,
      newSha256: sync.bundledSha256,
      vaultNeedsUpdate: sync.vaultNeedsUpdate,
      affectedBots: previewBots,
      needsRefresh
    }
  })
}

export function applyRefreshDisciplineAction(input: { previewToken: string }): DisciplineRefreshApply {
  return runSanitizedSkillOp(() => {
    const intent = consumePreviewToken(input?.previewToken, 'refresh_discipline')
    const botsDir = resolveBotsDir()
    const skillOpts = { botsDir }
    const vaultResult = refreshVaultDisciplineSkill(intent.bundleDir, {
      ...skillOpts,
      expectedRevision: intent.vaultManifestRevision,
      expectedBundledPackageSha256: intent.bundledPackageSha256
    })

    const updatedBots: string[] = []
    const failedBots: Array<{ botName: string; reason: string }> = []
    const skillPaths = resolveSkillPaths(skillOpts)

    for (const bot of intent.affectedBots) {
      try {
        const disk = resolveUniqueBotDir(skillPaths, bot.botId)
        if (disk.botDirName !== bot.dirName) {
          failedBots.push({ botName: bot.botName, reason: 'BOT_IDENTITY_MISMATCH' })
          continue
        }
        refreshBotDisciplineSkill(disk.botDirName, {
          ...skillOpts,
          expectedBotId: bot.botId
        })
        updatedBots.push(bot.botName)
      } catch (err) {
        const code = isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR'
        failedBots.push({ botName: bot.botName, reason: code })
      }
    }

    return {
      dryRun: false,
      skillId: DISCIPLINE_SKILL_ID,
      vaultUpdated: vaultResult.updated,
      manifestRevision: vaultResult.manifestRevision,
      previousSha256: vaultResult.previousSha256,
      newSha256: vaultResult.newSha256,
      updatedBots,
      failedBots
    }
  })
}

export interface KeepWarmBootstrapOptions extends ShimPathOptions {
  pluginRootDir?: string
  serverPath?: string
  runTools?: ToolsRunner
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
  skipStatusBar?: boolean
}

export async function runKeepWarmBootstrap(
  orca?: Partial<OrcaWorkerApi> | null,
  options: KeepWarmBootstrapOptions = {}
): Promise<{
  shimsUpdated: boolean
  pointerUpdated: boolean
  panelStateMigrated: boolean
  autoMigratedCount: number
  statusBarText: string | null
}> {
  const pluginRootDir = options.pluginRootDir ?? resolvePluginRootDir()
  let shimsUpdated = false
  let pointerUpdated = false
  let activePluginKey: string | null = null
  try {
    const ensured = ensureShimsAndPointer({ ...options, pluginRootDir })
    shimsUpdated = ensured.shimsUpdated
    pointerUpdated = ensured.pointerUpdated
    activePluginKey = ensured.activePluginKey
  } catch {
    // Shim/pointer bootstrap failure must never block or crash worker activation.
  }

  let panelStateMigrated = false
  try {
    const detected = detectCurrentPluginKey(pluginRootDir, options.platform)
    const panelMigration = maybeMigrateLegacyPanelState({
      ...options,
      activePluginKey: detected?.pluginKey ?? activePluginKey
    })
    panelStateMigrated = panelMigration.migrated
  } catch {
    // Legacy panel-state migration failure must never block or crash worker activation.
  }

  let autoMigratedCount = 0
  let statusBarText: string | null = null
  let statusBarTone: 'neutral' | 'warning' = 'neutral'
  let statusBarTooltip = 'Bots Context Hub status & migration'

  try {
    const policy = readMigrationPolicy(options)
    const active = options.activeLookup ?? queryActiveOrcaBots()
    const auditOpts: AuditOptions = {
      ...(options.serverPath ? { serverPath: options.serverPath } : {}),
      ...(options.runTools ? { runTools: options.runTools } : {})
    }
    const audit = await buildComplianceAudit(false, active, auditOpts)

    if (policy.autoMigrateStaleOnActivate && active.available) {
      // Opt-in auto-migration ONLY touches active bots currently attached to a stale plugin hash.
      // Never touches missing bots, attached_other_source, or SOUL.md.
      const staleBotIds = audit.bots
        .filter((b) => b.activeInOrca && b.botId && b.mcpStatus === 'attached_stale_version')
        .map((b) => b.botId as string)
      if (staleBotIds.length > 0) {
        const preview = await previewMigrationAction({ botIds: staleBotIds }, options, active)
        const applied = applyMigrationAction({ previewToken: preview.previewToken }, options)
        autoMigratedCount = applied.migratedCount
      }
    }

    const refreshedAudit = autoMigratedCount > 0
      ? await buildComplianceAudit(true, active, auditOpts)
      : audit

    let disciplineNeedsRefresh = false
    try {
      const bundleDir = resolveBundledDisciplineDir()
      if (fs.existsSync(path.join(bundleDir, 'SKILL.md'))) {
        const sync = inspectBundledDisciplineSync(bundleDir, { botsDir: resolveBotsDir() })
        const activeOutdated = active.available
          ? sync.outdatedBots.filter((b) => Boolean(b.botId) && active.byId.has(b.botId!))
          : sync.outdatedBots
        disciplineNeedsRefresh = sync.vaultNeedsUpdate || activeOutdated.length > 0
      }
    } catch {
      disciplineNeedsRefresh = false
    }

    const staleCount = refreshedAudit.mcpStaleVersion ?? 0
    const attachedCount = refreshedAudit.mcpAttachedCurrent ?? 0
    const activeCount = refreshedAudit.activeBots
    if (staleCount > 0) {
      statusBarText = `Hub · 待迁移 (${staleCount})`
      statusBarTone = 'warning'
      statusBarTooltip = `${staleCount} 个活跃 Bot 仍指向旧版插件路径，打开 Tab 3 一键迁移至稳定 Shim`
    } else if (disciplineNeedsRefresh) {
      statusBarText = 'Hub · 纪律待刷新'
      statusBarTone = 'warning'
      statusBarTooltip = '内置群聊纪律技能已有新版，打开 Tab 4 一键刷新'
    } else if (activeCount > 0) {
      statusBarText = `Hub · ${attachedCount}/${activeCount}`
      statusBarTone = 'neutral'
      statusBarTooltip = `Bots Context Hub · ${attachedCount}/${activeCount} 活跃 Bot 已就绪`
    } else {
      statusBarText = 'Context Hub'
      statusBarTone = 'neutral'
    }

    if (
      !options.skipStatusBar &&
      orca?.host &&
      typeof orca.host.call === 'function' &&
      (typeof orca.host.has !== 'function' || orca.host.has('statusBar.update'))
    ) {
      await orca.host.call('statusBar.update', {
        id: 'hub-status',
        text: statusBarText,
        tone: statusBarTone,
        tooltip: statusBarTooltip
      })
    }
  } catch {
    // Status bar / auto-check must never block worker activation.
  }

  return {
    shimsUpdated,
    pointerUpdated,
    panelStateMigrated,
    autoMigratedCount,
    statusBarText
  }
}

function shouldRunKeepWarmOnActivate(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.BOTS_CONTEXT_HUB_SKIP_KEEP_WARM === '1') return false
  const forceKeepWarm = env.BOTS_CONTEXT_HUB_FORCE_KEEP_WARM === '1'
  const isUnderTestRunner =
    Boolean(env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-')) ||
    process.argv.some((arg) => arg === '--test')
  if (isUnderTestRunner && !forceKeepWarm) return false
  const hasExplicitHubHome = Boolean(env.BOTS_CONTEXT_HUB_HOME?.trim())
  const hasTestIsolationOverride = Boolean(
    env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim() ||
    env.BOTS_CONTEXT_HUB_SKILL_VAULT?.trim() ||
    env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR?.trim() ||
    env.BOTS_CONTEXT_HUB_DB?.trim()
  )
  if (hasTestIsolationOverride && !hasExplicitHubHome && !forceKeepWarm) return false
  // Only auto-write shims/pointer from an installed Orca plugin copy (<userData>/plugins/<key>/<hash>)
  // or when BOTS_CONTEXT_HUB_HOME is explicitly configured (prevents `orca plugin check` on a source checkout from mutating host files).
  return forceKeepWarm || hasExplicitHubHome || detectCurrentPluginKey(resolvePluginRootDir()) !== null
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('hub.overview', async (input) => buildHubOverview(input))
  orca.panels.handle('hub.entryDetail', async (input) => readHubEntryDetail(input))
  orca.panels.handle('metrics.usage', async () => buildUsageMetrics())
  orca.panels.handle('compliance.audit', async input => buildComplianceAudit(input?.refresh === true))
  orca.panels.handle('compliance.buildCommands', async input => buildLocalCommands(input))
  orca.panels.handle('compliance.previewMigrate', async input => previewMigrationAction(input))
  orca.panels.handle('compliance.applyMigrate', async input => applyMigrationAction(input))
  orca.panels.handle('compliance.rollbackMigrate', async input => rollbackMigrationAction(input))
  orca.panels.handle('compliance.setAutoMigratePolicy', async input => setAutoMigratePolicyAction(input))
  orca.panels.handle('skills.invalidatePreview', async input => ({ invalidated: !!takePreview(input?.previewToken) }))
  orca.panels.handle('skills.inventory', async () => buildSkillGovernanceInventory())
  orca.panels.handle('skills.previewRefreshDiscipline', async () => previewRefreshDisciplineAction())
  orca.panels.handle('skills.applyRefreshDiscipline', async (input) => applyRefreshDisciplineAction(input))
  orca.panels.handle('skills.previewArchive', async (input) => previewArchiveAction(input))
  orca.panels.handle('skills.archive', async (input) => applyArchiveAction(input))
  orca.panels.handle('skills.previewRestore', async (input) => previewRestoreAction(input))
  orca.panels.handle('skills.restore', async (input) => applyRestoreAction(input))
  orca.panels.handle('skills.previewProjection', async (input) => previewProjectionAction(input))
  orca.panels.handle('skills.applyProjection', async (input) => applyProjectionAction(input))
  orca.panels.handle('skills.previewClearProjection', async (input) => previewClearProjectionAction(input))
  orca.panels.handle('skills.clearProjection', async (input) => applyClearProjectionAction(input))
  orca.panels.handle('skills.previewMaintenance', async (input) => previewMaintenanceAction(input))
  orca.panels.handle('skills.applyMaintenance', async (input) => applyMaintenanceAction(input))

  if (shouldRunKeepWarmOnActivate()) {
    // Idempotent, zero-polling keep-warm bootstrap on worker activation.
    void runKeepWarmBootstrap(orca).catch(() => {})
  }
}
