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
import {
  asNonNegNumber,
  collectPiJsonlFiles,
  normalizePathKey,
  parsePiSessionUsageFile,
  parseTimestampMs,
  readAgyStepCounts,
  readUsageSessionsArray
} from './bot-metrics-sources'
import { isRecord } from './compliance'
import {
  openReadonlyOrcaDb,
  readDiskBotsMeta,
  readItemSessionOwners,
  readOrcaGroupsRaw,
  type ParsedGroupRecord
} from './orca-db'
import { queryActiveOrcaBots } from './orca-cli'

export { parsePiSessionUsageFile } from './bot-metrics-sources'

export interface BotMetricsOptions {
  orcaAppDataDir?: string
  botsDir?: string
  piSessionsDir?: string | null
  agySessionsDir?: string | null
  now?: Date
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
  maxPiFiles?: number
  maxPiFileBytes?: number
  maxUsageJsonBytes?: number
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

interface PiHandleTarget extends SessionTarget {
  nativeKey: string
}

const BLIND_SPOT_RUNTIMES = new Set(['antigravity', 'opencode', 'opencode-go'])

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

interface ProviderHandleIndex {
  claudeToTarget: Map<string, SessionTarget>
  codexToTarget: Map<string, SessionTarget>
  piPathToTarget: Map<string, PiHandleTarget>
  piBaseCandidates: Map<string, PiHandleTarget[]>
  agyIdToBotId: Map<string, string>
  botSessionCount: Map<string, number>
  inferredRuntimeByBotId: Map<string, string>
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
  const piPathToTarget = new Map<string, PiHandleTarget>()
  const piBaseCandidates = new Map<string, PiHandleTarget[]>()
  const agyIdToBotId = new Map<string, string>()
  const botSessionCount = new Map<string, number>()
  const inferredRuntimeByBotId = new Map<string, string>()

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
    return {
      claudeToTarget,
      codexToTarget,
      piPathToTarget,
      piBaseCandidates,
      agyIdToBotId,
      botSessionCount,
      inferredRuntimeByBotId
    }
  }

  try {
    // Strict privacy: parse ONLY provider, providerHandleChain handle IDs, and launchDirectory.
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

      const provider = typeof parsed.provider === 'string' ? parsed.provider.trim().toLowerCase() : ''
      if (provider && !inferredRuntimeByBotId.has(mapping.botId)) {
        inferredRuntimeByBotId.set(mapping.botId, provider)
      }

      botSessionCount.set(mapping.botId, (botSessionCount.get(mapping.botId) ?? 0) + 1)
      const target: SessionTarget = {
        orcaSessionId,
        botId: mapping.botId,
        groupIds: [...mapping.groupIds],
        confidence
      }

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
            const nativeKey = normalizePathKey(nativeId)
            const piTarget: PiHandleTarget = { ...target, nativeKey }
            piPathToTarget.set(nativeKey, piTarget)
            const base = path.basename(nativeId)
            const list = piBaseCandidates.get(base) ?? []
            if (!list.some((item) => item.nativeKey === nativeKey)) {
              list.push(piTarget)
              piBaseCandidates.set(base, list)
            }
          } else if (isAgy) {
            agyIdToBotId.set(nativeId, target.botId)
          }
        }
      }
    }
  } catch {
    warnings.push('agent-session-domain.db 缺少 agent_session_records 表，会话级 Token 归因已降级。')
  } finally {
    db.close()
  }

  return {
    claudeToTarget,
    codexToTarget,
    piPathToTarget,
    piBaseCandidates,
    agyIdToBotId,
    botSessionCount,
    inferredRuntimeByBotId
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

  // N3: Backfill missing runtime from agent_session_records.provider when bot.json.agent & CLI are absent.
  for (const [botId, provider] of index.inferredRuntimeByBotId.entries()) {
    const bot = botsById.get(botId)
    if (bot && bot.runtime === 'unknown') bot.runtime = provider
  }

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
    // N3: Never accumulate tokens for blind-spot runtimes into botMetrics OR groupMetrics (consistent ledger).
    if (BLIND_SPOT_RUNTIMES.has(bot.runtime)) return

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
  const claudeSessions = readUsageSessionsArray(
    path.join(orcaAppDataDir, 'orca-claude-usage.json'),
    'orca-claude-usage.json',
    warnings,
    { maxBytes: options.maxUsageJsonBytes }
  )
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
      recordSessionAttribution(
        target,
        {
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cRead,
          cacheWriteTokens: cWrite,
          reasoningTokens: 0,
          totalTokens: inp + out + cRead + cWrite,
          costUsd: null
        },
        asNonNegNumber(sess.turnCount),
        parseTimestampMs(sess.lastTimestamp)
      )
    }
  }

  // 2. Codex sessions attribution
  const codexSessions = readUsageSessionsArray(
    path.join(orcaAppDataDir, 'orca-codex-usage.json'),
    'orca-codex-usage.json',
    warnings,
    { maxBytes: options.maxUsageJsonBytes }
  )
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
      recordSessionAttribution(
        target,
        {
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cRead,
          cacheWriteTokens: 0,
          reasoningTokens: reas,
          totalTokens: explicitTotal > 0 ? explicitTotal : inp + out,
          costUsd: null
        },
        asNonNegNumber(sess.eventCount),
        parseTimestampMs(sess.lastTimestamp)
      )
    }
  }

  // 3. Pi JSONL sessions attribution (B4: exact path first, strict unique basename fallback, per-nativeKey dedup)
  if (piSessionsDir && (index.piPathToTarget.size > 0 || index.piBaseCandidates.size > 0)) {
    const piFiles = collectPiJsonlFiles(piSessionsDir, warnings, { maxFiles: options.maxPiFiles })
    const diskBaseCounts = new Map<string, number>()
    for (const fp of piFiles) {
      const base = path.basename(fp)
      diskBaseCounts.set(base, (diskBaseCounts.get(base) ?? 0) + 1)
    }

    const matchedNativeKeys = new Set<string>()
    const matchedFiles = new Set<string>()
    const processPiMatch = (filePath: string, target: PiHandleTarget): void => {
      if (matchedNativeKeys.has(target.nativeKey)) return
      matchedNativeKeys.add(target.nativeKey)
      matchedFiles.add(filePath)
      const parsed = parsePiSessionUsageFile(filePath, warnings, { maxFileBytes: options.maxPiFileBytes })
      if (!parsed) return
      recordSessionAttribution(
        target,
        {
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
          cacheReadTokens: parsed.cacheReadTokens,
          cacheWriteTokens: parsed.cacheWriteTokens,
          reasoningTokens: parsed.reasoningTokens,
          totalTokens: parsed.totalTokens,
          costUsd: parsed.costUsd
        },
        parsed.turnCount,
        parsed.lastTimestampMs
      )
    }

    // Pass 1: exact normalized path match (zero ambiguity, zero cross-directory double-counting).
    for (const filePath of piFiles) {
      const exact = index.piPathToTarget.get(normalizePathKey(filePath))
      if (exact) processPiMatch(filePath, exact)
    }

    // Pass 2: basename fallback ONLY when strictly unique on disk AND strictly unique in handle index
    // AND not already satisfied by Pass 1.
    let skippedAmbiguousBase = false
    for (const filePath of piFiles) {
      if (matchedFiles.has(filePath)) continue
      const base = path.basename(filePath)
      const candidates = index.piBaseCandidates.get(base)
      if (!candidates || candidates.length === 0) continue
      const remaining = candidates.filter((c) => !matchedNativeKeys.has(c.nativeKey))
      if (remaining.length === 0) continue
      if (candidates.length === 1 && (diskBaseCounts.get(base) ?? 0) === 1) {
        processPiMatch(filePath, remaining[0])
      } else {
        skippedAmbiguousBase = true
      }
    }
    if (skippedAmbiguousBase) {
      warnings.push('检测到跨目录同名 Pi 会话文件冲突，已按精确路径去重并跳过歧义同名文件。')
    }
  }

  // 4. Optional Antigravity step counts (NEVER fabricates token counts)
  const agyStepCounts = readAgyStepCounts(agySessionsDir, index.agyIdToBotId, warnings)
  const opencodeFileExists = Boolean(
    fs.lstatSync(path.join(orcaAppDataDir, 'orca-opencode-usage.json'), { throwIfNoEntry: false })?.isFile()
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
      // N3: Symmetric per-Group coverage — count member as covered ONLY if it has attributed sessions in THIS Group.
      const isCoveredInGroup = attributedSet.has(m.botId)
      if (!isCoveredInGroup) {
        blindSpotBotNames.push(bm?.botName ?? m.botId)
        const reason =
          bm?.blindSpotReason ??
          (bm?.tokenDataAvailable ? '本群暂无已归因会话记录' : '尚未匹配到该 Bot 的本地会话用量')
        blindSpotReasonsSet.add(reason)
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
