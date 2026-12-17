// Atomic per-Bot .orca/bot-tools.json migration with CAS, 0o600 backups, journal, and rollback.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveShimPaths, type ShimPathOptions } from '../../mcp/shim-runtime.mjs'
import type { ResolvedNodeRuntime } from '../platform'
import {
  atomicWriteFileWithFsync,
  isPlainRecord,
  readRegularBytesBounded,
  sha256Buffer,
  sha256Text
} from './shim-sync'

const MIGRATION_TX_ID_RE = /^mig-[0-9]{10,20}-[a-f0-9]{12}$/
const HUB_SERVICE_NAME = 'bots-context-hub'
const MAX_BOT_TOOLS_BYTES = 2 * 1024 * 1024

export interface MigrationTargetBot {
  botId: string
  dirName: string
  botName: string
  botRoot: string
  beforeMode: 'stale' | 'direct' | 'missing' | 'shim'
  action: 'migrate' | 'attach' | 'noop'
  beforeSha256: string
  existedBefore: boolean
}

export interface MigrationJournalBotRecord {
  botId: string
  dirName: string
  botName: string
  action: 'migrate' | 'attach'
  existedBefore: boolean
  beforeSha256: string
  afterSha256: string
  backupFile: string | null
  rolledBack?: boolean
}

export interface MigrationJournal {
  version: 1
  txId: string
  createdAt: number
  status: 'in_progress' | 'committed' | 'rolled_back' | 'rolled_back_on_error'
  runtimeKind: 'node' | 'electron'
  usesShim: boolean
  bots: MigrationJournalBotRecord[]
}

export interface LatestMigrationSummary {
  txId: string
  createdAt: number
  botCount: number
  botNames: string[]
  canRollback: boolean
}

export interface MigrationPlan {
  items: MigrationTargetBot[]
  runtime: ResolvedNodeRuntime
  targetScriptPath: string
  usesShim: boolean
}

export interface MigrationApplyResult {
  txId: string
  status: 'committed' | 'noop'
  migratedCount: number
  attachedCount: number
  usesElectronFallback: boolean
  canRollback: boolean
  bots: Array<{
    botId: string
    botName: string
    action: 'migrate' | 'attach' | 'noop'
    status: 'migrated' | 'attached' | 'unchanged'
  }>
}

export interface MigrationRollbackResult {
  txId: string
  restoredCount: number
  skippedModifiedCount: number
  bots: Array<{
    botId: string
    botName: string
    status: 'restored' | 'removed_new' | 'skipped_modified'
  }>
}

function readBotToolsCasState(botRoot: string): {
  filePath: string
  exists: boolean
  rawBytes: Buffer | null
  sha256: string
  parsed: Record<string, unknown> & { servers: Array<Record<string, unknown>> }
} {
  const filePath = path.join(botRoot, '.orca', 'bot-tools.json')
  const rawBytes = readRegularBytesBounded(filePath, MAX_BOT_TOOLS_BYTES)
  if (!rawBytes) {
    return {
      filePath,
      exists: false,
      rawBytes: null,
      sha256: 'ABSENT',
      parsed: { servers: [] }
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'))
  } catch {
    throw Object.assign(new Error('Bot tools file contains invalid JSON.'), { code: 'INVALID_BOT_TOOLS' })
  }
  if (!isPlainRecord(parsed) || !Array.isArray(parsed.servers)) {
    throw Object.assign(new Error('Bot tools file must contain a "servers" array.'), { code: 'INVALID_BOT_TOOLS' })
  }
  const seenNames = new Set<string>()
  const servers: Array<Record<string, unknown>> = []
  for (const item of parsed.servers) {
    if (!isPlainRecord(item) || typeof item.name !== 'string' || !item.name.trim()) {
      throw Object.assign(new Error('Bot tools server entry is missing a valid name.'), { code: 'INVALID_BOT_TOOLS' })
    }
    if (seenNames.has(item.name)) {
      throw Object.assign(new Error('Bot tools file contains duplicate server names.'), { code: 'INVALID_BOT_TOOLS' })
    }
    seenNames.add(item.name)
    servers.push(item)
  }
  return {
    filePath,
    exists: true,
    rawBytes,
    sha256: sha256Buffer(rawBytes),
    parsed: { ...parsed, servers }
  }
}

function verifyBotJsonId(botRoot: string, expectedBotId: string): void {
  const botJsonBytes = readRegularBytesBounded(path.join(botRoot, 'bot.json'), 256 * 1024)
  if (!botJsonBytes) {
    throw Object.assign(new Error('Target Bot directory is missing bot.json.'), { code: 'BOT_IDENTITY_MISMATCH' })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(botJsonBytes.toString('utf8'))
  } catch {
    throw Object.assign(new Error('Target Bot bot.json is invalid JSON.'), { code: 'BOT_IDENTITY_MISMATCH' })
  }
  if (!isPlainRecord(parsed) || parsed.id !== expectedBotId) {
    throw Object.assign(new Error('Target Bot directory identity mismatch.'), { code: 'BOT_IDENTITY_MISMATCH' })
  }
}

function buildUpdatedBotToolsJson(
  existing: Record<string, unknown> & { servers: Array<Record<string, unknown>> },
  runtime: ResolvedNodeRuntime,
  targetScriptPath: string
): string {
  const nextServers: Array<Record<string, unknown>> = []
  let found = false

  for (const entry of existing.servers) {
    if (entry.name !== HUB_SERVICE_NAME) {
      nextServers.push(entry)
      continue
    }
    found = true
    // Preserve id and any Orca extras (agentsOff, workspaces, sharedProcess, etc.); replace only stdio launch fields.
    const preservedExtras: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'url' || key === 'transport' || key === 'headers' || key === 'credential' ||
          key === 'command' || key === 'args' || key === 'env') {
        continue
      }
      preservedExtras[key] = value
    }
    const nextEntry: Record<string, unknown> = {
      ...preservedExtras,
      name: HUB_SERVICE_NAME,
      command: runtime.executablePath,
      args: [targetScriptPath]
    }
    const mergedEnv: Record<string, string> = {}
    if (isPlainRecord(entry.env)) {
      for (const [envKey, envVal] of Object.entries(entry.env)) {
        if (envKey === 'ELECTRON_RUN_AS_NODE') continue
        if (typeof envVal === 'string') {
          mergedEnv[envKey] = envVal
        }
      }
    }
    if (runtime.env) {
      for (const [envKey, envVal] of Object.entries(runtime.env)) {
        if (typeof envVal === 'string') {
          mergedEnv[envKey] = envVal
        }
      }
    }
    if (Object.keys(mergedEnv).length > 0) {
      nextEntry.env = mergedEnv
    }
    if (typeof nextEntry.id !== 'string' || !nextEntry.id.trim()) {
      nextEntry.id = crypto.randomUUID()
    }
    nextServers.push(nextEntry)
  }

  if (!found) {
    const created: Record<string, unknown> = {
      name: HUB_SERVICE_NAME,
      command: runtime.executablePath,
      args: [targetScriptPath],
      id: crypto.randomUUID()
    }
    if (runtime.env && Object.keys(runtime.env).length > 0) {
      created.env = { ...runtime.env }
    }
    nextServers.push(created)
  }

  // Final uniqueness assertion matching Orca's BotToolServerSchema invariant.
  const names = new Set<string>()
  for (const srv of nextServers) {
    const n = String(srv.name)
    if (names.has(n)) {
      throw Object.assign(new Error('Duplicate server name generated.'), { code: 'INVALID_BOT_TOOLS' })
    }
    names.add(n)
  }

  const nextDoc: Record<string, unknown> = {
    ...existing,
    servers: nextServers
  }
  return JSON.stringify(nextDoc, null, 2) + '\n'
}

export function prepareBotMigrationPlan(
  targets: Array<{
    botId: string
    dirName: string
    botName: string
    botRoot: string
    mcpStatus: string
    attachmentMode: 'shim' | 'direct' | 'none'
  }>,
  runtime: ResolvedNodeRuntime,
  targetScriptPath: string,
  usesShim: boolean
): MigrationPlan {
  if (!runtime.meetsRequirement) {
    throw Object.assign(new Error('No verified Node 24+ or Electron runtime available.'), { code: 'RUNTIME_UNAVAILABLE' })
  }
  const items: MigrationTargetBot[] = []
  for (const target of targets) {
    verifyBotJsonId(target.botRoot, target.botId)
    const state = readBotToolsCasState(target.botRoot)
    let beforeMode: MigrationTargetBot['beforeMode'] = 'missing'
    let action: MigrationTargetBot['action'] = 'attach'
    if (target.mcpStatus === 'attached_stale_version') {
      beforeMode = 'stale'
      action = 'migrate'
    } else if (target.mcpStatus === 'attached_current') {
      if (target.attachmentMode === 'shim') {
        beforeMode = 'shim'
        action = 'noop'
      } else {
        beforeMode = 'direct'
        action = usesShim ? 'migrate' : 'noop'
      }
    } else if (target.mcpStatus === 'missing') {
      beforeMode = 'missing'
      action = 'attach'
    } else {
      throw Object.assign(
        new Error(`Bot "${target.botName}" is in unsupported MCP state "${target.mcpStatus}" for automatic migration.`),
        { code: 'UNSUPPORTED_MCP_STATE' }
      )
    }

    items.push({
      botId: target.botId,
      dirName: target.dirName,
      botName: target.botName,
      botRoot: target.botRoot,
      beforeMode,
      action,
      beforeSha256: state.sha256,
      existedBefore: state.exists
    })
  }

  return { items, runtime, targetScriptPath, usesShim }
}

function rollbackJournalRecords(
  records: MigrationJournalBotRecord[],
  txDir: string,
  botsDir: string
): Array<{ botId: string; botName: string; status: 'restored' | 'removed_new' | 'skipped_modified' }> {
  const outcomes: Array<{ botId: string; botName: string; status: 'restored' | 'removed_new' | 'skipped_modified' }> = []
  for (const rec of [...records].reverse()) {
    const botRoot = path.join(botsDir, rec.dirName)
    verifyBotJsonId(botRoot, rec.botId)
    const filePath = path.join(botRoot, '.orca', 'bot-tools.json')
    const currentBytes = readRegularBytesBounded(filePath, MAX_BOT_TOOLS_BYTES)
    const currentSha = currentBytes ? sha256Buffer(currentBytes) : 'ABSENT'
    if (currentSha !== rec.afterSha256) {
      outcomes.push({ botId: rec.botId, botName: rec.botName, status: 'skipped_modified' })
      continue
    }
    if (!rec.existedBefore) {
      try { fs.unlinkSync(filePath) } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      rec.rolledBack = true
      outcomes.push({ botId: rec.botId, botName: rec.botName, status: 'removed_new' })
      continue
    }
    if (!rec.backupFile) {
      outcomes.push({ botId: rec.botId, botName: rec.botName, status: 'skipped_modified' })
      continue
    }
    const backupBytes = fs.readFileSync(path.join(txDir, rec.backupFile))
    if (sha256Buffer(backupBytes) !== rec.beforeSha256) {
      throw Object.assign(new Error('Backup integrity check failed during rollback.'), { code: 'BACKUP_CORRUPT' })
    }
    atomicWriteFileWithFsync(filePath, backupBytes, 0o600)
    const verifyBytes = fs.readFileSync(filePath)
    if (sha256Buffer(verifyBytes) !== rec.beforeSha256) {
      throw Object.assign(new Error('Post-rollback verification failed.'), { code: 'ROLLBACK_VERIFY_FAILED' })
    }
    rec.rolledBack = true
    outcomes.push({ botId: rec.botId, botName: rec.botName, status: 'restored' })
  }
  return outcomes
}

export function applyBotMigrationPlan(
  plan: MigrationPlan,
  options: ShimPathOptions & { botsDir?: string } = {}
): MigrationApplyResult {
  const actionable = plan.items.filter((item) => item.action !== 'noop')
  if (actionable.length === 0) {
    return {
      txId: '',
      status: 'noop',
      migratedCount: 0,
      attachedCount: 0,
      usesElectronFallback: plan.runtime.runtimeKind === 'electron',
      canRollback: false,
      bots: plan.items.map((item) => ({
        botId: item.botId,
        botName: item.botName,
        action: 'noop',
        status: 'unchanged'
      }))
    }
  }

  const { migrationsDir } = resolveShimPaths(options)
  const botsDir = options.botsDir ?? path.join(options.homeDir ?? os.homedir(), '.orca', 'bots')
  const txId = `mig-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  const txDir = path.join(migrationsDir, txId)
  fs.mkdirSync(txDir, { recursive: true, mode: 0o700 })

  const journalPath = path.join(txDir, 'journal.json')
  const journal: MigrationJournal = {
    version: 1,
    txId,
    createdAt: Date.now(),
    status: 'in_progress',
    runtimeKind: plan.runtime.runtimeKind,
    usesShim: plan.usesShim,
    bots: []
  }
  const saveJournal = (): void => {
    atomicWriteFileWithFsync(journalPath, JSON.stringify(journal, null, 2) + '\n', 0o600)
  }
  saveJournal()

  const botResults: MigrationApplyResult['bots'] = []
  let migratedCount = 0
  let attachedCount = 0

  try {
    for (const item of plan.items) {
      if (item.action === 'noop') {
        botResults.push({ botId: item.botId, botName: item.botName, action: 'noop', status: 'unchanged' })
        continue
      }
      verifyBotJsonId(item.botRoot, item.botId)
      const current = readBotToolsCasState(item.botRoot)
      if (current.sha256 !== item.beforeSha256) {
        throw Object.assign(
          new Error(`Bot "${item.botName}" configuration changed concurrently; aborting migration.`),
          { code: 'CAS_CONFLICT' }
        )
      }

      let backupFile: string | null = null
      if (current.exists && current.rawBytes) {
        backupFile = `${item.dirName}.bot-tools.json.bak`
        atomicWriteFileWithFsync(path.join(txDir, backupFile), current.rawBytes, 0o600)
      }

      const nextText = buildUpdatedBotToolsJson(current.parsed, plan.runtime, plan.targetScriptPath)
      const expectedAfterSha = sha256Text(nextText)

      atomicWriteFileWithFsync(current.filePath, nextText, 0o600)
      const writtenBytes = fs.readFileSync(current.filePath)
      if (sha256Buffer(writtenBytes) !== expectedAfterSha) {
        throw Object.assign(new Error('Post-write SHA-256 verification failed.'), { code: 'WRITE_VERIFY_FAILED' })
      }

      journal.bots.push({
        botId: item.botId,
        dirName: item.dirName,
        botName: item.botName,
        action: item.action,
        existedBefore: current.exists,
        beforeSha256: current.sha256,
        afterSha256: expectedAfterSha,
        backupFile
      })
      saveJournal()

      if (item.action === 'migrate') {
        migratedCount += 1
        botResults.push({ botId: item.botId, botName: item.botName, action: 'migrate', status: 'migrated' })
      } else {
        attachedCount += 1
        botResults.push({ botId: item.botId, botName: item.botName, action: 'attach', status: 'attached' })
      }
    }

    journal.status = 'committed'
    saveJournal()
    atomicWriteFileWithFsync(
      path.join(migrationsDir, 'latest.json'),
      JSON.stringify({ version: 1, txId, updatedAt: Date.now() }, null, 2) + '\n',
      0o600
    )

    return {
      txId,
      status: 'committed',
      migratedCount,
      attachedCount,
      usesElectronFallback: plan.runtime.runtimeKind === 'electron',
      canRollback: true,
      bots: botResults
    }
  } catch (err) {
    if (journal.bots.length > 0) {
      try {
        rollbackJournalRecords(journal.bots, txDir, botsDir)
      } catch {
        // Keep journal intact for manual inspection if rollback itself fails.
      }
    }
    journal.status = 'rolled_back_on_error'
    try { saveJournal() } catch {}
    throw err
  }
}

export function rollbackBotMigration(
  txId: string,
  options: ShimPathOptions & { botsDir?: string } = {}
): MigrationRollbackResult {
  if (typeof txId !== 'string' || !MIGRATION_TX_ID_RE.test(txId)) {
    throw Object.assign(new Error('Invalid migration transaction ID.'), { code: 'INVALID_PARAMS' })
  }
  const { migrationsDir } = resolveShimPaths(options)
  const botsDir = options.botsDir ?? path.join(options.homeDir ?? os.homedir(), '.orca', 'bots')
  const txDir = path.join(migrationsDir, txId)
  const journalPath = path.join(txDir, 'journal.json')
  const raw = readRegularBytesBounded(journalPath, 2 * 1024 * 1024)
  if (!raw) {
    throw Object.assign(new Error('Migration transaction not found.'), { code: 'TX_NOT_FOUND' })
  }
  const journal = JSON.parse(raw.toString('utf8')) as MigrationJournal
  if (journal.status !== 'committed') {
    throw Object.assign(new Error('Migration transaction is already rolled back or incomplete.'), { code: 'TX_NOT_ROLLBACKABLE' })
  }

  const bots = rollbackJournalRecords(journal.bots, txDir, botsDir)
  journal.status = 'rolled_back'
  atomicWriteFileWithFsync(journalPath, JSON.stringify(journal, null, 2) + '\n', 0o600)

  const restoredCount = bots.filter((b) => b.status === 'restored' || b.status === 'removed_new').length
  const skippedModifiedCount = bots.filter((b) => b.status === 'skipped_modified').length
  return { txId, restoredCount, skippedModifiedCount, bots }
}

export function getLatestMigrationSummary(options: ShimPathOptions = {}): LatestMigrationSummary | null {
  const { migrationsDir } = resolveShimPaths(options)
  const latestPath = path.join(migrationsDir, 'latest.json')
  try {
    const raw = readRegularBytesBounded(latestPath, 16 * 1024)
    if (!raw) return null
    const latest = JSON.parse(raw.toString('utf8')) as { txId?: unknown }
    if (typeof latest.txId !== 'string' || !MIGRATION_TX_ID_RE.test(latest.txId)) return null
    const journalRaw = readRegularBytesBounded(path.join(migrationsDir, latest.txId, 'journal.json'), 2 * 1024 * 1024)
    if (!journalRaw) return null
    const journal = JSON.parse(journalRaw.toString('utf8')) as MigrationJournal
    if (journal.status !== 'committed' || !Array.isArray(journal.bots) || journal.bots.length === 0) return null
    return {
      txId: journal.txId,
      createdAt: journal.createdAt,
      botCount: journal.bots.length,
      botNames: journal.bots.map((b) => b.botName),
      canRollback: true
    }
  } catch {
    return null
  }
}
