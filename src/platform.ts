// Cross-platform path discovery, Node 24+ sqlite/FTS5 capability probing, and Windows .cmd execution helpers.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isStrictAbsPath, resolveOrcaUserDataDir, type ShimPathOptions } from '../mcp/shim-runtime.mjs'

export const MIN_MCP_NODE_MAJOR = 24
export const NODE24_PLACEHOLDER = '<node24-absolute-path>'
export const SINGLE_PROBE_TIMEOUT_MS = 1500
export const DEFAULT_TOTAL_PROBE_BUDGET_MS = 3500

export type NodeRuntimeKind = 'node' | 'electron'

export interface ResolvedNodeRuntime {
  executablePath: string
  version: string | null
  meetsRequirement: boolean
  runtimeKind: NodeRuntimeKind
  env?: Record<string, string>
  source: 'env' | 'execPath' | 'path' | 'version-manager' | 'electron-fallback' | 'fallback'
  issueReason: string | null
}

export interface NodeRuntimeDiscoveryOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execPath?: string
  versions?: NodeJS.ProcessVersions & { electron?: string }
  homeDir?: string
  totalProbeBudgetMs?: number
  now?: () => number
  isExecutable?: (candidate: string) => boolean
  readDirNames?: (dirPath: string) => string[]
  probeVersion?: (candidate: string, timeoutMs: number, extraEnv?: Record<string, string>) => string | null
}

export function resolveOrcaAppDataDir(options?: ShimPathOptions): string {
  return resolveOrcaUserDataDir(options)
}

export function isStrictAbsolutePath(raw: string, platform: NodeJS.Platform = process.platform): boolean {
  return isStrictAbsPath(raw, platform)
}

export function stripWinPathQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseNodeMajor(version: string | null): number | null {
  if (!version) return null
  const match = /^v?(\d+)\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.exec(version.trim())
  if (!match) return null
  const major = Number(match[1])
  return Number.isSafeInteger(major) ? major : null
}

export function compareSemverDesc(a: string, b: string): number {
  const parse = (raw: string): [number, number, number] => {
    const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim())
    return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : [-1, -1, -1]
  }
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i]
  }
  return b.localeCompare(a)
}

export function isStandaloneNodeBinary(execPath: string, platform: NodeJS.Platform): boolean {
  const base = (platform === 'win32' ? path.win32.basename(execPath) : path.posix.basename(execPath)).toLowerCase()
  return platform === 'win32' ? base === 'node.exe' : base === 'node'
}

export function isWindowsBatchFile(filePath: string): boolean {
  return /\.(?:cmd|bat)$/i.test(filePath.trim())
}

const UNSAFE_WIN_CMD_CHAR_RE = /[\r\n\0%!"]/

function assertSafeWinCmdToken(value: string, label: string): void {
  if (typeof value !== 'string' || UNSAFE_WIN_CMD_CHAR_RE.test(value)) {
    throw Object.assign(
      new Error(`Refusing unsafe Windows cmd.exe character in ${label}.`),
      { code: 'UNSAFE_WIN_CMD_ARG' }
    )
  }
}

function escapeWinCmdArg(arg: string, label: string): string {
  assertSafeWinCmdToken(arg, label)
  if (!arg) return '""'
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg
  // Double trailing backslashes so CommandLineToArgvW does not escape the closing quote.
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`
}

export interface PlatformExecInvocation {
  command: string
  args: string[]
  windowsVerbatimArguments: boolean
}

export interface PlatformExecOptions {
  fileExists?: (candidate: string) => boolean
  readBatchFile?: (batchPath: string) => string | null
}

function defaultFileExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function defaultReadBatchFile(batchPath: string): string | null {
  try {
    const stat = fs.lstatSync(batchPath)
    if (!stat.isFile() || stat.size > 16 * 1024) return null
    return fs.readFileSync(batchPath, 'utf8')
  } catch {
    return null
  }
}

function expandBatchDirRef(rawPath: string, batchDir: string): string {
  const withTrailingSep = batchDir.endsWith('\\') ? batchDir : `${batchDir}\\`
  const expanded = rawPath
    .replace(/%~dp0/gi, withTrailingSep)
    .replace(/%dp0%/gi, withTrailingSep)
  return path.win32.normalize(expanded)
}

function resolveWindowsBatchTarget(
  cliPath: string,
  options: PlatformExecOptions = {}
): { command: string; prefixArgs: string[] } | null {
  const fileExists = options.fileExists ?? defaultFileExists
  const readBatchFile = options.readBatchFile ?? defaultReadBatchFile
  const batchDir = path.win32.dirname(cliPath)

  // 1. Prefer a direct sibling .exe (e.g. orca.cmd -> orca.exe) to bypass cmd.exe completely.
  const siblingExe = cliPath.replace(/\.(?:cmd|bat)$/i, '.exe')
  if (siblingExe !== cliPath && isStrictAbsolutePath(siblingExe, 'win32') && fileExists(siblingExe)) {
    return { command: siblingExe, prefixArgs: [] }
  }

  // 2. Inspect simple .cmd/.bat shim wrappers for direct Node script or .exe delegation.
  const content = readBatchFile(cliPath)
  if (!content) return null
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^@?echo\b/i.test(line) || /^rem\b/i.test(line) || line.startsWith('::')) continue
    // Pattern A: "<node.exe>" "<script.(m|c)?js>" %*
    const nodeMatch = /^@?"([^"]+?node\.exe)"\s+"([^"]+?\.(?:mjs|cjs|js))"\s+%\*\s*$/i.exec(line)
    if (nodeMatch) {
      const nodeBin = expandBatchDirRef(nodeMatch[1], batchDir)
      const scriptPath = expandBatchDirRef(nodeMatch[2], batchDir)
      if (
        isStrictAbsolutePath(nodeBin, 'win32') &&
        isStrictAbsolutePath(scriptPath, 'win32') &&
        fileExists(nodeBin) &&
        fileExists(scriptPath)
      ) {
        return { command: nodeBin, prefixArgs: [scriptPath] }
      }
    }
    // Pattern B: "<target.exe>" %*
    const exeMatch = /^@?"([^"]+?\.exe)"\s+%\*\s*$/i.exec(line)
    if (exeMatch) {
      const exePath = expandBatchDirRef(exeMatch[1], batchDir)
      if (isStrictAbsolutePath(exePath, 'win32') && fileExists(exePath)) {
        return { command: exePath, prefixArgs: [] }
      }
    }
  }
  return null
}

/**
 * Node's execFile/execFileSync on Windows cannot directly invoke .cmd/.bat shims.
 * Prefer resolving the underlying .exe or Node entry script directly; otherwise fall back
 * to ComSpec (`cmd.exe /d /s /c`) with strict fail-closed character validation and
 * `windowsVerbatimArguments: true`.
 */
export function buildPlatformExecInvocation(
  cliPath: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  options: PlatformExecOptions = {}
): PlatformExecInvocation {
  if (platform === 'win32' && isWindowsBatchFile(cliPath)) {
    const direct = resolveWindowsBatchTarget(cliPath, options)
    if (direct) {
      return {
        command: direct.command,
        args: [...direct.prefixArgs, ...args],
        windowsVerbatimArguments: false
      }
    }
    assertSafeWinCmdToken(cliPath, 'cliPath')
    const comspec = (env.ComSpec || env.COMSPEC || 'cmd.exe').trim() || 'cmd.exe'
    const quotedCli = `"${cliPath.replace(/(\\+)$/, '$1$1')}"`
    const quotedArgs = args.map((arg, idx) => escapeWinCmdArg(arg, `args[${idx}]`))
    const cmdLine = `"${quotedCli}${quotedArgs.length > 0 ? ` ${quotedArgs.join(' ')}` : ''}"`
    return {
      command: comspec,
      args: ['/d', '/s', '/c', cmdLine],
      windowsVerbatimArguments: true
    }
  }
  return { command: cliPath, args, windowsVerbatimArguments: false }
}

export function defaultIsExecutable(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate)
    if (!stat.isFile()) return false
    fs.accessSync(candidate, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function defaultReadDirNames(dirPath: string): string[] {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    const out: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        out.push(entry.name)
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(path.join(dirPath, entry.name)).isDirectory()) {
            out.push(entry.name)
          }
        } catch {
          // Ignore broken symlinks inside version-manager roots.
        }
      }
    }
    return out
  } catch {
    return []
  }
}

const NODE_CAPABILITY_PROBE_SCRIPT = [
  'const v = process.versions.node;',
  'const major = Number(String(v).split(".")[0]);',
  'if (!Number.isSafeInteger(major) || major < 24) { process.stdout.write(v); process.exit(0); }',
  'const { DatabaseSync } = require("node:sqlite");',
  'const db = new DatabaseSync(":memory:");',
  'db.exec("CREATE VIRTUAL TABLE _bch_probe USING fts5(body)");',
  'db.exec("INSERT INTO _bch_probe(body) VALUES (\'ok\')");',
  'const hit = db.prepare("SELECT body FROM _bch_probe WHERE _bch_probe MATCH \'ok\'").get();',
  'db.close();',
  'if (!hit || hit.body !== "ok") process.exit(2);',
  'process.stdout.write(v);'
].join(' ')

/**
 * Probe candidate executable for Node version AND real node:sqlite + FTS5 capability.
 * For Node < 24, returns the lower version string so diagnostics can report it.
 * For Node >= 24 without working node:sqlite + FTS5, returns null so it is rejected.
 */
export function defaultProbeNodeCapabilities(
  candidate: string,
  timeoutMs = SINGLE_PROBE_TIMEOUT_MS,
  extraEnv?: Record<string, string>
): string | null {
  try {
    const env: NodeJS.ProcessEnv = extraEnv ? { ...process.env, ...extraEnv } : process.env
    const out = execFileSync(candidate, ['-e', NODE_CAPABILITY_PROBE_SCRIPT], {
      encoding: 'utf8',
      env,
      timeout: Math.max(1, Math.floor(timeoutMs)),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    }).trim()
    return parseNodeMajor(out) !== null ? out : null
  } catch {
    return null
  }
}

export function collectOrcaElectronCandidates(options: {
  platform: NodeJS.Platform
  execPath: string
  versions: NodeJS.ProcessVersions & { electron?: string }
  env: NodeJS.ProcessEnv
  homeDir: string
}): string[] {
  const { platform, execPath, versions, env, homeDir } = options
  const out: string[] = []
  const seen = new Set<string>()
  const add = (candidate: string | undefined): void => {
    if (!candidate) return
    const trimmed = stripWinPathQuotes(candidate)
    if (!isStrictAbsolutePath(trimmed, platform)) return
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }

  if (versions.electron && isStrictAbsolutePath(execPath, platform)) {
    add(execPath)
  }
  if (platform === 'linux') {
    add('/opt/Orca/orca-ide')
    add('/usr/lib/orca/orca-ide')
  } else if (platform === 'darwin') {
    add('/Applications/Orca.app/Contents/MacOS/Orca')
    if (isStrictAbsolutePath(homeDir, platform)) {
      add(path.posix.join(homeDir, 'Applications', 'Orca.app', 'Contents', 'MacOS', 'Orca'))
    }
  } else if (platform === 'win32') {
    const localAppData = stripWinPathQuotes(env.LOCALAPPDATA ?? '')
    if (isStrictAbsolutePath(localAppData, platform)) {
      add(path.win32.join(localAppData, 'Programs', 'Orca', 'Orca.exe'))
      add(path.win32.join(localAppData, 'Orca', 'Orca.exe'))
    }
    for (const pf of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
      const cleaned = stripWinPathQuotes(pf ?? '')
      if (isStrictAbsolutePath(cleaned, platform)) {
        add(path.win32.join(cleaned, 'Orca', 'Orca.exe'))
      }
    }
  }
  return out
}

export function collectStandaloneNodeCandidates(options: {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  homeDir: string
  readDirNames: (dirPath: string) => string[]
}): Array<{ candidatePath: string; source: 'path' | 'version-manager' }> {
  const { platform, env, homeDir, readDirNames } = options
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const binName = platform === 'win32' ? 'node.exe' : 'node'
  const envPathValue = env.PATH ?? env.Path ?? ''

  const candidates: Array<{ candidatePath: string; source: 'path' | 'version-manager' }> = []
  const seen = new Set<string>()
  const addCandidate = (candidatePath: string, source: 'path' | 'version-manager'): void => {
    const trimmed = platform === 'win32' ? stripWinPathQuotes(candidatePath) : candidatePath.trim()
    if (!isStrictAbsolutePath(trimmed, platform)) return
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ candidatePath: trimmed, source })
  }

  const addVersionedRoot = (rootDir: string, buildBinPath: (entry: string) => string): void => {
    const cleaned = platform === 'win32' ? stripWinPathQuotes(rootDir) : rootDir.trim()
    if (!isStrictAbsolutePath(cleaned, platform)) return
    const entries = readDirNames(cleaned).slice().sort(compareSemverDesc)
    for (const entry of entries) {
      addCandidate(buildBinPath(entry), 'version-manager')
    }
  }

  const pathSep = platform === 'win32' ? ';' : ':'
  for (const dir of envPathValue.split(pathSep)) {
    const cleanedDir = platform === 'win32' ? stripWinPathQuotes(dir) : dir.trim()
    if (isStrictAbsolutePath(cleanedDir, platform)) {
      addCandidate(pathApi.join(cleanedDir, binName), 'path')
    }
  }

  const nvmBin = (platform === 'win32' ? stripWinPathQuotes(env.NVM_BIN ?? '') : env.NVM_BIN?.trim()) ?? ''
  if (isStrictAbsolutePath(nvmBin, platform)) {
    addCandidate(pathApi.join(nvmBin, binName), 'version-manager')
  }

  const fnmMultishell = (platform === 'win32' ? stripWinPathQuotes(env.FNM_MULTISHELL_PATH ?? '') : env.FNM_MULTISHELL_PATH?.trim()) ?? ''
  if (isStrictAbsolutePath(fnmMultishell, platform)) {
    addCandidate(
      platform === 'win32' ? path.win32.join(fnmMultishell, 'node.exe') : path.posix.join(fnmMultishell, 'bin', 'node'),
      'version-manager'
    )
  }

  if (platform === 'win32') {
    const nvmSymlink = stripWinPathQuotes(env.NVM_SYMLINK ?? '')
    if (isStrictAbsolutePath(nvmSymlink, platform)) {
      addCandidate(path.win32.join(nvmSymlink, 'node.exe'), 'version-manager')
    }
    const nvmHome = stripWinPathQuotes(env.NVM_HOME ?? '')
    if (isStrictAbsolutePath(nvmHome, platform)) {
      addVersionedRoot(nvmHome, (entry) => path.win32.join(nvmHome, entry, 'node.exe'))
    }
    const fnmDirEnv = stripWinPathQuotes(env.FNM_DIR ?? '')
    const localAppData = stripWinPathQuotes(env.LOCALAPPDATA ?? '')
    const appData = stripWinPathQuotes(env.APPDATA ?? '')
    for (const fnmBase of [
      fnmDirEnv,
      appData ? path.win32.join(appData, 'fnm') : '',
      localAppData ? path.win32.join(localAppData, 'fnm') : ''
    ]) {
      if (isStrictAbsolutePath(fnmBase, platform)) {
        const root = path.win32.join(fnmBase, 'node-versions')
        addVersionedRoot(root, (entry) => path.win32.join(root, entry, 'installation', 'node.exe'))
      }
    }
    const voltaHome = stripWinPathQuotes(env.VOLTA_HOME ?? '') || (localAppData ? path.win32.join(localAppData, 'Volta') : '')
    if (isStrictAbsolutePath(voltaHome, platform)) {
      const voltaRoot = path.win32.join(voltaHome, 'tools', 'image', 'node')
      addVersionedRoot(voltaRoot, (entry) => path.win32.join(voltaRoot, entry, 'node.exe'))
    }
    const miseDataDir = stripWinPathQuotes(env.MISE_DATA_DIR ?? '') || (localAppData ? path.win32.join(localAppData, 'mise') : '')
    if (isStrictAbsolutePath(miseDataDir, platform)) {
      const miseRoot = path.win32.join(miseDataDir, 'installs', 'node')
      addVersionedRoot(miseRoot, (entry) => path.win32.join(miseRoot, entry, 'node.exe'))
    }
    const scoopDir = stripWinPathQuotes(env.SCOOP ?? '') || (isStrictAbsolutePath(homeDir, platform) ? path.win32.join(homeDir, 'scoop') : '')
    if (isStrictAbsolutePath(scoopDir, platform)) {
      addCandidate(path.win32.join(scoopDir, 'apps', 'nodejs', 'current', 'node.exe'), 'version-manager')
      addCandidate(path.win32.join(scoopDir, 'apps', 'nodejs-lts', 'current', 'node.exe'), 'version-manager')
    }
    if (isStrictAbsolutePath(localAppData, platform)) {
      const wingetRoot = path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Packages')
      for (const pkg of readDirNames(wingetRoot)) {
        if (/^OpenJS\.NodeJS/i.test(pkg)) {
          addCandidate(path.win32.join(wingetRoot, pkg, 'node.exe'), 'version-manager')
        }
      }
    }
    const chocoDir = stripWinPathQuotes(env.ChocolateyInstall ?? '') ||
      (env.ProgramData ? path.win32.join(stripWinPathQuotes(env.ProgramData), 'chocolatey') : '')
    if (isStrictAbsolutePath(chocoDir, platform)) {
      addCandidate(path.win32.join(chocoDir, 'bin', 'node.exe'), 'path')
    }
    for (const pf of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
      const cleaned = stripWinPathQuotes(pf ?? '')
      if (isStrictAbsolutePath(cleaned, platform)) {
        addCandidate(path.win32.join(cleaned, 'nodejs', 'node.exe'), 'path')
      }
    }
  } else {
    const xdgDataHome = env.XDG_DATA_HOME?.trim() ?? ''
    const defaultXdgData = isStrictAbsolutePath(xdgDataHome, platform)
      ? xdgDataHome
      : isStrictAbsolutePath(homeDir, platform)
        ? path.posix.join(homeDir, '.local', 'share')
        : ''

    const nvmDirEnv = env.NVM_DIR?.trim() ?? ''
    const nvmRoot = isStrictAbsolutePath(nvmDirEnv, platform)
      ? path.posix.join(nvmDirEnv, 'versions', 'node')
      : isStrictAbsolutePath(homeDir, platform)
        ? path.posix.join(homeDir, '.nvm', 'versions', 'node')
        : ''
    if (nvmRoot) {
      addVersionedRoot(nvmRoot, (entry) => path.posix.join(nvmRoot, entry, 'bin', 'node'))
    }

    const fnmRoots: string[] = []
    const fnmDirEnv = env.FNM_DIR?.trim() ?? ''
    if (isStrictAbsolutePath(fnmDirEnv, platform)) fnmRoots.push(path.posix.join(fnmDirEnv, 'node-versions'))
    if (platform === 'darwin' && isStrictAbsolutePath(homeDir, platform)) {
      fnmRoots.push(path.posix.join(homeDir, 'Library', 'Application Support', 'fnm', 'node-versions'))
    }
    if (defaultXdgData) fnmRoots.push(path.posix.join(defaultXdgData, 'fnm', 'node-versions'))
    if (isStrictAbsolutePath(homeDir, platform)) fnmRoots.push(path.posix.join(homeDir, '.fnm', 'node-versions'))
    for (const fnmRoot of fnmRoots) {
      addVersionedRoot(fnmRoot, (entry) => path.posix.join(fnmRoot, entry, 'installation', 'bin', 'node'))
    }

    const miseDataEnv = env.MISE_DATA_DIR?.trim() ?? ''
    const miseRoot = isStrictAbsolutePath(miseDataEnv, platform)
      ? path.posix.join(miseDataEnv, 'installs', 'node')
      : defaultXdgData
        ? path.posix.join(defaultXdgData, 'mise', 'installs', 'node')
        : ''
    if (miseRoot) {
      addVersionedRoot(miseRoot, (entry) => path.posix.join(miseRoot, entry, 'bin', 'node'))
    }

    const voltaEnv = env.VOLTA_HOME?.trim() ?? ''
    const voltaRoot = isStrictAbsolutePath(voltaEnv, platform)
      ? path.posix.join(voltaEnv, 'tools', 'image', 'node')
      : isStrictAbsolutePath(homeDir, platform)
        ? path.posix.join(homeDir, '.volta', 'tools', 'image', 'node')
        : ''
    if (voltaRoot) {
      addVersionedRoot(voltaRoot, (entry) => path.posix.join(voltaRoot, entry, 'bin', 'node'))
    }

    const asdfEnv = env.ASDF_DATA_DIR?.trim() ?? ''
    const asdfRoot = isStrictAbsolutePath(asdfEnv, platform)
      ? path.posix.join(asdfEnv, 'installs', 'nodejs')
      : isStrictAbsolutePath(homeDir, platform)
        ? path.posix.join(homeDir, '.asdf', 'installs', 'nodejs')
        : ''
    if (asdfRoot) {
      addVersionedRoot(asdfRoot, (entry) => path.posix.join(asdfRoot, entry, 'bin', 'node'))
    }

    const nodenvEnv = env.NODENV_ROOT?.trim() ?? ''
    const nodenvRoot = isStrictAbsolutePath(nodenvEnv, platform)
      ? path.posix.join(nodenvEnv, 'versions')
      : isStrictAbsolutePath(homeDir, platform)
        ? path.posix.join(homeDir, '.nodenv', 'versions')
        : ''
    if (nodenvRoot) {
      addVersionedRoot(nodenvRoot, (entry) => path.posix.join(nodenvRoot, entry, 'bin', 'node'))
    }

    const nPrefix = env.N_PREFIX?.trim() ?? ''
    if (isStrictAbsolutePath(nPrefix, platform)) {
      addCandidate(path.posix.join(nPrefix, 'bin', 'node'), 'version-manager')
      const nVersions = path.posix.join(nPrefix, 'n', 'versions', 'node')
      addVersionedRoot(nVersions, (entry) => path.posix.join(nVersions, entry, 'bin', 'node'))
    }

    addCandidate('/opt/homebrew/bin/node', 'path')
    addCandidate('/usr/local/bin/node', 'path')
    if (platform === 'linux') {
      addCandidate('/home/linuxbrew/.linuxbrew/bin/node', 'path')
    }
    addCandidate('/usr/bin/node', 'path')
  }

  return candidates
}
