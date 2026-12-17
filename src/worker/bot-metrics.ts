// Per-Bot & per-Group Token attribution (Claude + Codex + Pi) with honest Antigravity/OpenCode blind spots.
// Strict privacy boundary: NEVER reads prompt/reply/transcript text, SOUL.md, MEMORY.md, or credentials.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveOrcaAppDataDir } from '../platform'
import { resolveBotsDir } from '../plugin-paths'
import type {
  AttributionConfidence,
  BotTokenMetrics,
  GroupTokenMetrics,
  TokenBreakdown
} from '../protocol'
import { isRecord } from './compliance'
import {
  openReadonlyOrcaDb,
  readDiskBotsMeta,
  readItemSessionOwners,
  readOrcaGroupsRaw,
  type ParsedGroupRecord
} from './orca-db'
import { queryActiveOrcaBots } from './orca-cli'

const MAX_PI_FILES = 200
const MAX_PI_FILE_BYTES = 16 * 1024 * 1024
const MAX_AGY_DIRS = 32

export interface BotMetricsOptions {
  orcaAppDataDir?: string
  botsDir?: string
  piSessionsDir?: string | null
  agySessionsDir?: string | null
  now?: Date
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
}

export interface BotMetricsBundle {
  botMetrics: BotTokenMetrics[]
  groupMetrics: GroupTokenMetrics[]
  attributionSnapshotAt: number
  attributionWarnings: string[]
}

interface SessionTarget {
  orcaSessionId: string
  botId: string
  groupIds: string[]
  confidence: AttributionConfidence
}

interface PiFileUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number | null
  turnCount: number
  lastTimestampMs: number | null
}

function emptyBreakdown(): TokenBreakdown {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: null
  }
}

function addBreakdown(target: TokenBreakdown, delta: Partial<TokenBreakdown>): void {
  target.inputTokens += delta.inputTokens ?? 0
  target.outputTokens += delta.outputTokens ?? 0
  target.cacheReadTokens += delta.cacheReadTokens ?? 0
  target.cacheWriteTokens += delta.cacheWriteTokens ?? 0
  target.reasoningTokens += delta.reasoningTokens ?? 0
  target.totalTokens += delta.totalTokens ?? 0
  if (typeof delta.costUsd === 'number' && Number.isFinite(delta.costUsd)) {
    target.costUsd = (target.costUsd ?? 0) + delta.costUsd
  }
}

function asNonNegNumber(val: unknown): number {
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function parseTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.trunc(val)
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms) && ms > 0) return Math.trunc(ms)
  }
  return null
}

function normalizePathKey(raw: string): string {
  const resolved = path.resolve(raw)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

interface ProviderHandleIndex {
  claudeToTarget: Map<string, SessionTarget>
  codexToTarget: Map<string, SessionTarget>
  piPathToTarget: Map<string, SessionTarget>
  piBaseToTarget: Map<string, SessionTarget>
  agyIdToTarget: Map<string, SessionTarget>
  botSessionCount: Map<string, number>
}

function buildProviderHandleIndex(
  orcaAppDataDir: string,
  groups: ParsedGroupRecord[],
  itemOwners: Map<string, string>,
  dirPathToBotId: Map<string, string>,
  warnings: string[]
): ProviderHandleIndex {
  const claudeToTarget = new Map<string, SessionTarget>()
  const codexToTarget = new Map<string, SessionTarget>()
  const piPathToTarget = new Map<string, SessionTarget>()
  const piBaseToTarget = new Map<string, SessionTarget>()
  const agyIdToTarget = new Map<string, SessionTarget>()
  const botSessionCount = new Map<string, number>()

  // Build Orca sessionId -> { botId, groupIds[] }
  const orcaSessionToBot = new Map<string, { botId: string; groupIds: Set<string> }>()
  for (const group of groups) {
    for (const [sid, botId] of group.sessionToBotId.entries()) {
      const rec = orcaSessionToBot.get(sid) ?? { botId, groupIds: new Set<string>() }
      rec.groupIds.add(group.id)
      orcaSessionToBot.set(sid, rec)
    }
    for (const sid of group.allSessionIds) {
      if (orcaSessionToBot.has(sid)) continue
      const owner = itemOwners.get(sid)
      if (owner) {
        const rec = orcaSessionToBot.get(sid) ?? { botId: owner, groupIds: new Set<string>() }
        rec.groupIds.add(group.id)
        orcaSessionToBot.set(sid, rec)
      }
    }
  }
  for (const [chatId, ownerBotId] of itemOwners.entries()) {
    if (!orcaSessionToBot.has(chatId)) {
      orcaSessionToBot.set(chatId, { botId: ownerBotId, groupIds: new Set<string>() })
    }
  }

  const db = openReadonlyOrcaDb(
    path.join(orcaAppDataDir, 'agent-session-domain.db'),
    'agent-session-domain.db',
    warnings
  )
  if (!db) {
    return { claudeToTarget, codexToTarget, piPathToTarget, piBaseToTarget, agyIdToTarget, botSessionCount }
  }

  try {
    // Strict privacy: parse ONLY provider, providerHandleChain handle IDs, and launchDirectory.
    // NEVER read conversationName, providerConversationTitle, or any message/turn payload.
    for (const row of db.prepare('SELECT session_id, record_json FROM agent_session_records').iterate()) {
      const orcaSessionId = typeof row.session_id === 'string' ? row.session_id.trim() : ''
      const rawJson = typeof row.record_json === 'string' ? row.record_json : ''
      if (!orcaSessionId || !rawJson) continue

      let parsed: unknown
      try {
        parsed = JSON.parse(rawJson)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue

      let mapping = orcaSessionToBot.get(orcaSessionId)
      let confidence: AttributionConfidence = 'exact_session'
      if (!mapping) {
        const launchDir = typeof parsed.launchDirectory === 'string' ? parsed.launchDirectory.trim() : ''
        if (launchDir) {
          const matchedBot = dirPathToBotId.get(normalizePathKey(launchDir))
          if (matchedBot) {
            mapping = { botId: matchedBot, groupIds: new Set<string>() }
            confidence = 'scoped_cwd'
          }
        }
      }
      if (!mapping) continue

      botSessionCount.set(mapping.botId, (botSessionCount.get(mapping.botId) ?? 0) + 1)
      const target: SessionTarget = {
        orcaSessionId,
        botId: mapping.botId,
        groupIds: [...mapping.groupIds],
        confidence
      }

      const provider = typeof parsed.provider === 'string' ? parsed.provider.trim().toLowerCase() : ''
      const chain = Array.isArray(parsed.providerHandleChain) ? parsed.providerHandleChain : []
      for (const entry of chain) {
        if (!isRecord(entry) || !isRecord(entry.handle)) continue
        const handle = entry.handle
        const hProvider = typeof handle.provider === 'string' ? handle.provider.trim().toLowerCase() : ''
        const hAgent = typeof handle.agent === 'string' ? handle.agent.trim().toLowerCase() : ''

        if (typeof handle.sessionId === 'string' && handle.sessionId.trim()) {
          claudeToTarget.set(handle.sessionId.trim(), target)
        }
        if (typeof handle.threadId === 'string' && handle.threadId.trim()) {
          codexToTarget.set(handle.threadId.trim(), target)
        }
        if (typeof handle.nativeId === 'string' && handle.nativeId.trim()) {
          const nativeId = handle.nativeId.trim()
          const isPi = provider === 'pi' || hProvider === 'pi' || hAgent === 'pi' || nativeId.endsWith('.jsonl')
          const isAgy = provider === 'antigravity' || hProvider === 'antigravity' || hAgent === 'antigravity'
          if (isPi) {
            piPathToTarget.set(normalizePathKey(nativeId), target)
            piBaseToTarget.set(path.basename(nativeId), target)
          } else if (isAgy) {
            agyIdToTarget.set(nativeId, target)
          }
        }
      }
    }
  } catch {
    warnings.push('agent-session-domain.db 缺少 agent_session_records 表，会话级 Token 归因已降级。')
  } finally {
    db.close()
  }

  return { claudeToTarget, codexToTarget, piPathToTarget, piBaseToTarget, agyIdToTarget, botSessionCount }
}

/**
 * Strictly parse ONLY `message.usage` numeric fields and `timestamp` from a Pi JSONL session file.
 * NEVER reads or retains message content, text, prompts, or replies.
 */
export function parsePiSessionUsageFile(filePath: string): PiFileUsage | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_PI_FILE_BYTES) {
      return null
    }
  } catch {
    return null
  }

  let content: string
  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let costUsd: number | null = null
  let turnCount = 0
  let lastTimestampMs: number | null = null

  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    if (!line || !line.includes('"usage"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(parsed) || !isRecord(parsed.message) || !isRecord(parsed.message.usage)) continue
    const usage = parsed.message.usage
    const inp = asNonNegNumber(usage.input)
    const out = asNonNegNumber(usage.output)
    const cRead = asNonNegNumber(usage.cacheRead)
    const cWrite = asNonNegNumber(usage.cacheWrite)
    const reas = asNonNegNumber(usage.reasoning)
    const explicitTotal = asNonNegNumber(usage.totalTokens)
    const rowTotal = explicitTotal > 0 ? explicitTotal : inp + out + cRead + cWrite + reas

    inputTokens += inp
    outputTokens += out
    cacheReadTokens += cRead
    cacheWriteTokens += cWrite
    reasoningTokens += reas
    totalTokens += rowTotal
    turnCount += 1

    if (isRecord(usage.cost)) {
      const cTotal = asNonNegNumber(usage.cost.total)
      if (cTotal > 0) costUsd = (costUsd ?? 0) + cTotal
    } else if (typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
      costUsd = (costUsd ?? 0) + usage.cost
    }

    const ts = parseTimestampMs(parsed.timestamp)
    if (ts !== null && (lastTimestampMs === null || ts > lastTimestampMs)) {
      lastTimestampMs = ts
    }
  }

  if (turnCount === 0 && totalTokens === 0) return null
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    turnCount,
    lastTimestampMs
  }
}

function collectPiJsonlFiles(piSessionsDir: string): string[] {
  let rootReal: string
  try {
    const st = fs.lstatSync(piSessionsDir)
    if (st.isSymbolicLink() || !st.isDirectory()) return []
    rootReal = fs.realpathSync(piSessionsDir)
  } catch {
    return []
  }

  const files: string[] = []
  const visit = (dir: string, depth: number): void => {
    if (depth > 3 || files.length >= MAX_PI_FILES) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= MAX_PI_FILES) return
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const real = fs.realpathSync(full)
          if (isInsideRoot(rootReal, real)) files.push(real)
        } catch {
          // Skip unresolvable files.
        }
      }
    }
  }
  visit(rootReal, 0)
  return files
}

function readAgyStepCounts(
  agySessionsDir: string | null,
  agyIdToTarget: Map<string, SessionTarget>,
  warnings: string[]
): Map<string, number> {
  const stepsByBotId = new Map<string, number>()
  if (!agySessionsDir || agyIdToTarget.size === 0) return stepsByBotId
  let subdirs: fs.Dirent[]
  try {
    subdirs = fs.readdirSync(agySessionsDir, { withFileTypes: true })
  } catch {
    return stepsByBotId
  }

  let visited = 0
  for (const entry of subdirs) {
    if (visited >= MAX_AGY_DIRS) break
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    const dbPath = path.join(agySessionsDir, entry.name, 'conversation_summaries.db')
    const db = openReadonlyOrcaDb(dbPath, 'conversation_summaries.db', warnings)
    if (!db) continue
    visited += 1
    try {
      // Strict privacy: ONLY read conversation_id and numeric step_count; NEVER title/preview/raw_summary.
      for (const row of db.prepare('SELECT conversation_id, step_count FROM conversation_summaries').iterate()) {
        const cid = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
        if (!cid) continue
        const target = agyIdToTarget.get(cid)
        if (!target) continue
        const steps = asNonNegNumber(row.step_count)
        if (steps > 0) {
          stepsByBotId.set(target.botId, (stepsByBotId.get(target.botId) ?? 0) + steps)
        }
      }
    } catch {
      // Optional table.
    } finally {
      db.close()
    }
  }
  return stepsByBotId
}

function readUsageSessionsArray(filePath: string): Array<Record<string, unknown>> | null {
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false })
    if (!stat || !stat.isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
    if (!isRecord(parsed) || !Array.isArray(parsed.sessions)) return null
    return parsed.sessions.filter((item): item is Record<string, unknown> => isRecord(item))
  } catch {
    return null
  }
}

export function buildBotAndGroupMetrics(options: BotMetricsOptions = {}): BotMetricsBundle {
  const nowMs = (options.now ?? new Date()).getTime()
  const orcaAppDataDir = options.orcaAppDataDir ?? resolveOrcaAppDataDir()
  const botsDir = options.botsDir ?? resolveBotsDir()
  const isolatedAppData = Boolean(process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA?.trim())
  const piSessionsDir =
    options.piSessionsDir !== undefined
      ? options.piSessionsDir
      : process.env.BOTS_CONTEXT_HUB_PI_SESSIONS_DIR?.trim() ||
        (!isolatedAppData ? path.join(os.homedir(), '.pi', 'agent', 'sessions') : null)
  const agySessionsDir =
    options.agySessionsDir !== undefined
      ? options.agySessionsDir
      : path.join(orcaAppDataDir, 'agy-sessions')

  const warnings: string[] = []
  const rawGroups = readOrcaGroupsRaw(orcaAppDataDir, warnings)
  const activeLookup = options.activeLookup ?? queryActiveOrcaBots()
  const diskBots = readDiskBotsMeta(botsDir)

  // Build canonical Bot catalog (active registry + disk bots + group members)
  interface BotAccum {
    botId: string
    botName: string
    runtime: string
    groupIds: Set<string>
    groupNames: Set<string>
    confidence: AttributionConfidence
    matchedSessions: number
    turnCount: number
    breakdown: TokenBreakdown
    lastActivityAt: number | null
  }

  const botsById = new Map<string, BotAccum>()
  const dirPathToBotId = new Map<string, string>()

  const ensureBot = (botId: string, name?: string | null, runtime?: string | null): BotAccum => {
    const existing = botsById.get(botId)
    if (existing) {
      if (name && existing.botName === botId) existing.botName = name
      if (runtime && existing.runtime === 'unknown') existing.runtime = runtime
      return existing
    }
    const created: BotAccum = {
      botId,
      botName: name?.trim() || botId,
      runtime: runtime?.trim().toLowerCase() || 'unknown',
      groupIds: new Set<string>(),
      groupNames: new Set<string>(),
      confidence: 'unattributed',
      matchedSessions: 0,
      turnCount: 0,
      breakdown: emptyBreakdown(),
      lastActivityAt: null
    }
    botsById.set(botId, created)
    return created
  }

  if (activeLookup.available) {
    for (const live of activeLookup.entries) {
      if (live.id) ensureBot(live.id, live.name, live.agent)
    }
  }
  for (const disk of diskBots) {
    if (!disk.botId) continue
    ensureBot(disk.botId, disk.botName, disk.agent)
    dirPathToBotId.set(normalizePathKey(path.join(botsDir, disk.dirName)), disk.botId)
  }
  for (const group of rawGroups.groups) {
    for (const m of group.members) {
      const acc = ensureBot(m.botId)
      acc.groupIds.add(group.id)
      acc.groupNames.add(group.name)
    }
  }

  const itemOwners = readItemSessionOwners(orcaAppDataDir, warnings)
  const index = buildProviderHandleIndex(orcaAppDataDir, rawGroups.groups, itemOwners, dirPathToBotId, warnings)

  // Track group breakdowns directly from group-scoped sessions to prevent cross-Group double counting.
  const groupBreakdowns = new Map<string, TokenBreakdown>(
    rawGroups.groups.map((g) => [g.id, emptyBreakdown()])
  )
  const groupAttributedBotIds = new Map<string, Set<string>>(
    rawGroups.groups.map((g) => [g.id, new Set<string>()])
  )

  const recordSessionAttribution = (
    target: SessionTarget,
    delta: TokenBreakdown,
    turns: number,
    lastTs: number | null
  ) => {
    const bot = ensureBot(target.botId)
    addBreakdown(bot.breakdown, delta)
    bot.matchedSessions += 1
    bot.turnCount += turns
    if (bot.confidence === 'unattributed' || target.confidence === 'exact_session') {
      bot.confidence = target.confidence
    }
    if (lastTs !== null && (bot.lastActivityAt === null || lastTs > bot.lastActivityAt)) {
      bot.lastActivityAt = lastTs
    }
    for (const gid of target.groupIds) {
      const gb = groupBreakdowns.get(gid)
      if (gb) addBreakdown(gb, delta)
      groupAttributedBotIds.get(gid)?.add(target.botId)
    }
  }

  // 1. Claude sessions attribution
  const claudeSessions = readUsageSessionsArray(path.join(orcaAppDataDir, 'orca-claude-usage.json'))
  if (claudeSessions) {
    for (const sess of claudeSessions) {
      const sid = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : ''
      let target = sid ? index.claudeToTarget.get(sid) : undefined
      if (!target && typeof sess.lastCwd === 'string' && sess.lastCwd.trim()) {
        const cwdBot = dirPathToBotId.get(normalizePathKey(sess.lastCwd))
        if (cwdBot) {
          target = { orcaSessionId: sid, botId: cwdBot, groupIds: [], confidence: 'scoped_cwd' }
        }
      }
      if (!target) continue

      const inp = asNonNegNumber(sess.totalInputTokens)
      const out = asNonNegNumber(sess.totalOutputTokens)
      const cRead = asNonNegNumber(sess.totalCacheReadTokens)
      const cWrite = asNonNegNumber(sess.totalCacheWriteTokens)
      const delta: TokenBreakdown = {
        inputTokens: inp,
        outputTokens: out,
        cacheReadTokens: cRead,
        cacheWriteTokens: cWrite,
        reasoningTokens: 0,
        totalTokens: inp + out + cRead + cWrite,
        costUsd: null
      }
      recordSessionAttribution(target, delta, asNonNegNumber(sess.turnCount), parseTimestampMs(sess.lastTimestamp))
    }
  }

  // 2. Codex sessions attribution
  const codexSessions = readUsageSessionsArray(path.join(orcaAppDataDir, 'orca-codex-usage.json'))
  if (codexSessions) {
    for (const sess of codexSessions) {
      const sid = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : ''
      const target = sid ? index.codexToTarget.get(sid) : undefined
      if (!target) continue

      const inp = asNonNegNumber(sess.totalInputTokens)
      const out = asNonNegNumber(sess.totalOutputTokens)
      const cRead = asNonNegNumber(sess.totalCachedInputTokens)
      const reas = asNonNegNumber(sess.totalReasoningOutputTokens)
      const explicitTotal = asNonNegNumber(sess.totalTokens)
      const delta: TokenBreakdown = {
        inputTokens: inp,
        outputTokens: out,
        cacheReadTokens: cRead,
        cacheWriteTokens: 0,
        reasoningTokens: reas,
        totalTokens: explicitTotal > 0 ? explicitTotal : inp + out,
        costUsd: null
      }
      recordSessionAttribution(target, delta, asNonNegNumber(sess.eventCount), parseTimestampMs(sess.lastTimestamp))
    }
  }

  // 3. Pi JSONL sessions attribution (usage metadata ONLY)
  if (piSessionsDir && (index.piPathToTarget.size > 0 || index.piBaseToTarget.size > 0)) {
    const piFiles = collectPiJsonlFiles(piSessionsDir)
    for (const filePath of piFiles) {
      const target =
        index.piPathToTarget.get(normalizePathKey(filePath)) ??
        index.piBaseToTarget.get(path.basename(filePath))
      if (!target) continue
      const parsed = parsePiSessionUsageFile(filePath)
      if (!parsed) continue
      const delta: TokenBreakdown = {
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheWriteTokens: parsed.cacheWriteTokens,
        reasoningTokens: parsed.reasoningTokens,
        totalTokens: parsed.totalTokens,
        costUsd: parsed.costUsd
      }
      recordSessionAttribution(target, delta, parsed.turnCount, parsed.lastTimestampMs)
    }
  }

  // 4. Optional Antigravity step counts (NEVER fabricates token counts)
  const agyStepCounts = readAgyStepCounts(agySessionsDir, index.agyIdToTarget, warnings)
  const opencodeFileExists = Boolean(
    fs.statSync(path.join(orcaAppDataDir, 'orca-opencode-usage.json'), { throwIfNoEntry: false })?.isFile()
  )

  const botMetrics: BotTokenMetrics[] = [...botsById.values()].map((acc) => {
    const rt = acc.runtime
    if (rt === 'antigravity') {
      return {
        botId: acc.botId,
        botName: acc.botName,
        runtime: rt,
        groupIds: [...acc.groupIds],
        groupNames: [...acc.groupNames],
        confidence: 'unattributed',
        tokenDataAvailable: false,
        blindSpotReason: '运行时未上报 Token 用量',
        sessionCount: index.botSessionCount.get(acc.botId) ?? 0,
        matchedSessions: 0,
        turnCount: 0,
        stepCount: agyStepCounts.get(acc.botId) ?? null,
        breakdown: emptyBreakdown(),
        lastActivityAt: acc.lastActivityAt,
        snapshotAt: nowMs
      }
    }
    if (rt === 'opencode' || rt === 'opencode-go') {
      return {
        botId: acc.botId,
        botName: acc.botName,
        runtime: rt,
        groupIds: [...acc.groupIds],
        groupNames: [...acc.groupNames],
        confidence: 'unattributed',
        tokenDataAvailable: false,
        blindSpotReason: opencodeFileExists ? '尚未匹配到 OpenCode 会话归因' : '本机未发现用量文件',
        sessionCount: index.botSessionCount.get(acc.botId) ?? 0,
        matchedSessions: 0,
        turnCount: 0,
        stepCount: null,
        breakdown: emptyBreakdown(),
        lastActivityAt: acc.lastActivityAt,
        snapshotAt: nowMs
      }
    }

    const attributed = acc.matchedSessions > 0 && acc.confidence !== 'unattributed'
    const blindSpotReason = attributed
      ? null
      : rt === 'claude' || rt === 'codex' || rt === 'pi'
        ? '尚未匹配到该 Bot 的本地会话用量'
        : '该运行时暂未接入本地用量归因'

    return {
      botId: acc.botId,
      botName: acc.botName,
      runtime: rt,
      groupIds: [...acc.groupIds],
      groupNames: [...acc.groupNames],
      confidence: attributed ? acc.confidence : 'unattributed',
      tokenDataAvailable: attributed,
      blindSpotReason,
      sessionCount: index.botSessionCount.get(acc.botId) ?? 0,
      matchedSessions: acc.matchedSessions,
      turnCount: acc.turnCount,
      stepCount: null,
      breakdown: acc.breakdown,
      lastActivityAt: acc.lastActivityAt,
      snapshotAt: nowMs
    }
  })

  botMetrics.sort((a, b) => {
    if (a.tokenDataAvailable !== b.tokenDataAvailable) return a.tokenDataAvailable ? -1 : 1
    if (b.breakdown.totalTokens !== a.breakdown.totalTokens) {
      return b.breakdown.totalTokens - a.breakdown.totalTokens
    }
    return a.botName.localeCompare(b.botName)
  })

  const botMetricById = new Map(botMetrics.map((b) => [b.botId, b]))

  const groupMetrics: GroupTokenMetrics[] = rawGroups.groups.map((group) => {
    const attributedSet = groupAttributedBotIds.get(group.id) ?? new Set<string>()
    const blindSpotBotNames: string[] = []
    const blindSpotReasonsSet = new Set<string>()

    for (const m of group.members) {
      const bm = botMetricById.get(m.botId)
      const isCoveredInGroup = attributedSet.has(m.botId) || Boolean(bm?.tokenDataAvailable)
      if (!isCoveredInGroup) {
        blindSpotBotNames.push(bm?.botName ?? m.botId)
        if (bm?.blindSpotReason) blindSpotReasonsSet.add(bm.blindSpotReason)
      }
    }

    const totalMembers = group.members.length
    const blindSpotMembers = blindSpotBotNames.length
    const attributedMembers = Math.max(0, totalMembers - blindSpotMembers)

    return {
      groupId: group.id,
      groupName: group.name,
      totalMembers,
      attributedMembers,
      blindSpotMembers,
      coverageRatio: totalMembers > 0 ? attributedMembers / totalMembers : null,
      blindSpotBotNames,
      blindSpotReasons: [...blindSpotReasonsSet],
      breakdown: groupBreakdowns.get(group.id) ?? emptyBreakdown(),
      snapshotAt: nowMs
    }
  })

  return {
    botMetrics,
    groupMetrics,
    attributionSnapshotAt: nowMs,
    attributionWarnings: warnings
  }
}
