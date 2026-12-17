// Tab 3 Bot MCP/L1 compliance audit, bounded bot-tools probing, and local command generation.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveShimPaths } from '../../mcp/shim-runtime.mjs'
import { resolveUniqueBotDir, scanSkillInventory } from '../../mcp/skills-store.mjs'
import { getLatestMigrationSummary, readMigrationPolicy } from '../migration'
import {
  buildPlatformExecInvocation,
  defaultIsExecutable,
  resolveOrcaAppDataDir
} from '../platform'
import {
  readRegularFileText,
  resolveBotsDir,
  resolveMcpServerPath
} from '../plugin-paths'
import type {
  BotComplianceItem,
  ComplianceAudit,
  LocalCommandRequest,
  McpAudit
} from '../protocol'
import { resolveMcpNodeRuntime } from './runtime'
import {
  buildOrcaCliSubprocessEnv,
  defaultResolveRealPath,
  queryActiveOrcaBots,
  resetOrcaCliDiscoveryCache,
  type ActiveBotEntry
} from './orca-cli'
import {
  formatBotToolsAddCommand,
  formatBotToolsReattachCommand,
  formatWorkerCli
} from './commands'
import { hasRealDisciplineHeading } from './soul'

const BOT_TOOLS_SINGLE_TIMEOUT_MS = 8000
const BOT_TOOLS_BUDGET_MS = 20000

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
export const botIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/

function unknownMcp(issue: McpAudit['issue']): McpAudit {
  return { mcpStatus: 'unknown', attachmentMode: 'none', issue, serviceName: null, transport: null, matchesCurrent: null }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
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

export type ToolsRunner = (cli: string, args: string[], timeout: number, env: NodeJS.ProcessEnv) => Promise<string>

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

export function clearToolsCache(): void {
  toolsCache.clear()
}

export function resetOrcaCliCache(): void {
  resetOrcaCliDiscoveryCache()
  toolsCache.clear()
}

export interface AuditOptions {
  runTools?: ToolsRunner
  serverPath?: string
  skipSoulCheck?: boolean
}

export function readableScript(script: string): boolean {
  try {
    if (!path.isAbsolute(script) || /[\r\n]/.test(script) || !fs.statSync(script).isFile()) return false
    fs.accessSync(script, fs.constants.R_OK)
    return true
  } catch { return false }
}

export function localCommandSupport(server: string, allowShim = true) {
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
      const soulText = options.skipSoulCheck ? null : readRegularFileText(path.join(botRoot, 'SOUL.md'))
      const hasSoulFile = options.skipSoulCheck ? null : soulText !== null
      const hasSoulDiscipline = options.skipSoulCheck ? null : (soulText !== null && hasRealDisciplineHeading(soulText))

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
