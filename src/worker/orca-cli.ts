// Cross-platform Orca CLI discovery, Linux GNOME screen-reader guard, and active Bot registry lookup.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildPlatformExecInvocation,
  defaultIsExecutable,
  isStrictAbsolutePath,
  resolveOrcaAppDataDir,
  stripWinPathQuotes
} from '../platform'

const ORCA_CLI_SINGLE_TIMEOUT_MS = 2500
const ORCA_CLI_TOTAL_BUDGET_MS = 4000

export interface ActiveBotEntry {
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

export function defaultResolveRealPath(candidate: string): string | null {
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

export function resetOrcaCliDiscoveryCache(): void {
  cachedVerifiedOrcaCli = null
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
