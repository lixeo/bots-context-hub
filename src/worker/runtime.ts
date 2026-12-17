// Cached Node 24+ sqlite/FTS5 and Electron fallback runtime discovery.
import os from 'node:os'
import {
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
  SINGLE_PROBE_TIMEOUT_MS,
  stripWinPathQuotes,
  type NodeRuntimeDiscoveryOptions,
  type ResolvedNodeRuntime
} from '../platform'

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
