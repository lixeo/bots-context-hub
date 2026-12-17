// Shared runtime pointer validation, Orca userData resolution, and self-contained shim generator.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SHIM_VERSION = 1
export const POINTER_SCHEMA_VERSION = 1
export const PLUGIN_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.bots-context-hub$/
export const CONTENT_HASH_RE = /^[a-f0-9]{64}$/
export const PRIMARY_PLUGIN_KEY = 'lixeo.bots-context-hub'
export const LEGACY_PLUGIN_KEY = 'local.bots-context-hub'

function shimError(code, message) {
  return Object.assign(new Error(message), { code })
}

export function isStrictAbsPath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return false
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(raw) || /^\\\\[^\\/?*:"<>|]+\\[^\\/?*:"<>|]+(?:\\|$)/.test(raw)
  }
  return path.posix.isAbsolute(raw)
}

export function stripWinExtendedPrefix(p) {
  if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('\\\\?\\unc\\')) {
    return '\\\\' + p.slice(8)
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice(4)
  }
  return p
}

export function normalizePathForBoundary(rawPath, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const stripped = platform === 'win32' ? stripWinExtendedPrefix(rawPath) : rawPath
  const normalized = pathApi.normalize(stripped)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isStrictlyInsideDir(parentDir, childPath, platform = process.platform) {
  const sep = platform === 'win32' ? '\\' : '/'
  const parent = normalizePathForBoundary(parentDir, platform)
  const child = normalizePathForBoundary(childPath, platform)
  if (child === parent) return false
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return child.startsWith(prefix)
}

export function resolveContextHubHome(options = {}) {
  const env = options.env ?? process.env
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (typeof options.hubHome === 'string' && options.hubHome.trim()) {
    return pathApi.resolve(options.hubHome.trim())
  }
  const envHome = typeof env.BOTS_CONTEXT_HUB_HOME === 'string' ? env.BOTS_CONTEXT_HUB_HOME.trim() : ''
  if (envHome) return pathApi.resolve(envHome)
  const envDb = typeof env.BOTS_CONTEXT_HUB_DB === 'string' ? env.BOTS_CONTEXT_HUB_DB.trim() : ''
  if (envDb) return pathApi.dirname(pathApi.resolve(envDb))
  return pathApi.join(homeDir, '.orca', 'context-hub')
}

export function resolveShimPaths(options = {}) {
  const platform = options.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const hubHome = resolveContextHubHome(options)
  const binDir = pathApi.join(hubHome, 'bin')
  return {
    hubHome,
    binDir,
    mcpShimPath: pathApi.join(binDir, 'mcp-shim.mjs'),
    cliShimPath: pathApi.join(binDir, 'cli-shim.mjs'),
    pointerPath: pathApi.join(hubHome, 'runtime-pointer.json'),
    policyPath: pathApi.join(hubHome, 'migration-policy.json'),
    migrationsDir: pathApi.join(hubHome, 'migrations')
  }
}

export function resolveOrcaUserDataDir(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const pathApi = platform === 'win32' ? path.win32 : path.posix

  const explicit = typeof options.orcaUserDataDir === 'string' ? options.orcaUserDataDir.trim() : ''
  if (explicit) return pathApi.resolve(explicit)

  const bchOverride = typeof env.BOTS_CONTEXT_HUB_ORCA_APPDATA === 'string' ? env.BOTS_CONTEXT_HUB_ORCA_APPDATA.trim() : ''
  if (bchOverride) return pathApi.resolve(bchOverride)

  const orcaUserData = typeof env.ORCA_USER_DATA_PATH === 'string' ? env.ORCA_USER_DATA_PATH.trim() : ''
  if (orcaUserData) return pathApi.resolve(orcaUserData)

  const devUserData = typeof env.ORCA_DEV_USER_DATA_PATH === 'string' ? env.ORCA_DEV_USER_DATA_PATH.trim() : ''
  if (devUserData) return pathApi.resolve(devUserData)

  let baseDir
  if (platform === 'darwin') {
    baseDir = pathApi.join(homeDir, 'Library', 'Application Support', 'orca')
  } else if (platform === 'win32') {
    const appData = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : ''
    baseDir = appData ? pathApi.join(appData, 'orca') : pathApi.join(homeDir, 'AppData', 'Roaming', 'orca')
  } else {
    const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : ''
    const configRoot = xdg && isStrictAbsPath(xdg, platform) ? xdg : pathApi.join(homeDir, '.config')
    baseDir = pathApi.join(configRoot, 'orca')
  }

  const profile = typeof env.ORCA_PROFILE === 'string' ? env.ORCA_PROFILE.trim() : ''
  if (profile && profile !== 'local-default' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
    return pathApi.join(baseDir, 'profiles', profile)
  }
  return baseDir
}

export function validateRuntimePointer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw shimError('SHIM_POINTER_INVALID', 'runtime-pointer.json must be a JSON object.')
  }
  if (raw.version !== POINTER_SCHEMA_VERSION) {
    throw shimError('SHIM_POINTER_INVALID', 'Unsupported runtime-pointer.json schema version.')
  }
  if (typeof raw.pluginKey !== 'string' || !PLUGIN_KEY_RE.test(raw.pluginKey)) {
    throw shimError('SHIM_POINTER_INVALID', 'runtime-pointer.json contains an invalid pluginKey.')
  }
  return {
    version: POINTER_SCHEMA_VERSION,
    pluginKey: raw.pluginKey,
    shimVersion: typeof raw.shimVersion === 'number' ? raw.shimVersion : SHIM_VERSION,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : null
  }
}

export function detectCurrentPluginKey(pluginRootDir, platform = process.platform) {
  if (typeof pluginRootDir !== 'string' || !pluginRootDir.trim()) return null
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.normalize(pluginRootDir)
  const hashSegment = pathApi.basename(normalized)
  const keyDir = pathApi.dirname(normalized)
  const keySegment = pathApi.basename(keyDir)
  const pluginsDir = pathApi.dirname(keyDir)
  if (
    pathApi.basename(pluginsDir).toLowerCase() === 'plugins' &&
    PLUGIN_KEY_RE.test(keySegment) &&
    CONTENT_HASH_RE.test(hashSegment)
  ) {
    return { pluginKey: keySegment, contentHash: hashSegment }
  }
  return null
}

export function resolvePluginTargetScript(targetRelPath, options = {}) {
  const platform = options.platform ?? process.platform
  const { pointerPath } = resolveShimPaths(options)

  let pointer = null
  if (fs.existsSync(pointerPath)) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    } catch {
      throw shimError('SHIM_POINTER_INVALID', 'Unable to parse runtime-pointer.json.')
    }
    pointer = validateRuntimePointer(parsed)
  }

  const pluginsDir = path.join(resolveOrcaUserDataDir(options), 'plugins')
  const preferredKey = pointer?.pluginKey ?? PRIMARY_PLUGIN_KEY

  const dirExists = (dir) => {
    try {
      return fs.statSync(dir).isDirectory()
    } catch (err) {
      if (err?.code === 'ENOENT') return false
      throw shimError('SHIM_IO_ERROR', `Failed to inspect plugin directory for ${path.basename(dir)}.`)
    }
  }

  let activeKey = null
  if (dirExists(path.join(pluginsDir, preferredKey))) {
    // Target plugin directory exists: lock to this key and fail closed on any corruption.
    activeKey = preferredKey
  } else if (preferredKey === LEGACY_PLUGIN_KEY && dirExists(path.join(pluginsDir, PRIMARY_PLUGIN_KEY))) {
    // Pointer references uninstalled local.bots-context-hub, while lixeo.bots-context-hub is installed.
    activeKey = PRIMARY_PLUGIN_KEY
  } else if (preferredKey !== LEGACY_PLUGIN_KEY && dirExists(path.join(pluginsDir, LEGACY_PLUGIN_KEY))) {
    // Fall back to local.bots-context-hub ONLY when the preferred plugin directory is absent/uninstalled.
    activeKey = LEGACY_PLUGIN_KEY
  } else {
    throw shimError(
      'SHIM_PLUGIN_NOT_INSTALLED',
      `Bots Context Hub plugin is not installed (checked ${preferredKey}${preferredKey !== LEGACY_PLUGIN_KEY ? ` and ${LEGACY_PLUGIN_KEY}` : ` and ${PRIMARY_PLUGIN_KEY}`}). Install it with: orca plugin install lixeo/bots-context-hub`
    )
  }

  const keyDir = path.join(pluginsDir, activeKey)
  const currentFile = path.join(keyDir, 'current')
  let contentHash
  try {
    contentHash = fs.readFileSync(currentFile, 'utf8').trim()
  } catch {
    throw shimError(
      'SHIM_CURRENT_INVALID',
      `Plugin "${activeKey}" is missing a readable "current" version pointer. Reinstall or repair the plugin in Orca.`
    )
  }
  if (!CONTENT_HASH_RE.test(contentHash)) {
    throw shimError(
      'SHIM_CURRENT_INVALID',
      `Plugin "${activeKey}" has an invalid "current" pointer (expected 64 lowercase hex characters).`
    )
  }

  const versionDir = path.join(keyDir, contentHash)
  const targetPath = path.join(versionDir, ...targetRelPath.split('/'))

  let pluginsReal
  let keyReal
  let versionReal
  let targetReal
  try {
    pluginsReal = fs.realpathSync(pluginsDir)
    keyReal = fs.realpathSync(keyDir)
    versionReal = fs.realpathSync(versionDir)
    targetReal = fs.realpathSync(targetPath)
  } catch {
    throw shimError(
      'SHIM_TARGET_MISSING',
      `Plugin "${activeKey}" version ${contentHash.slice(0, 12)} is missing "${targetRelPath}". Reinstall or update the plugin.`
    )
  }

  if (
    !isStrictlyInsideDir(pluginsReal, keyReal, platform) ||
    !isStrictlyInsideDir(keyReal, versionReal, platform) ||
    !isStrictlyInsideDir(versionReal, targetReal, platform)
  ) {
    throw shimError(
      'SHIM_PATH_ESCAPE',
      `Refusing to load "${targetRelPath}" outside plugin "${activeKey}" install root.`
    )
  }

  return {
    pluginKey: activeKey,
    contentHash,
    versionDir: versionReal,
    targetPath: targetReal
  }
}

/**
 * Render a self-contained, zero-dependency ESM shim script for ~/.orca/context-hub/bin/.
 */
export function renderShimScript(kind) {
  if (kind !== 'mcp' && kind !== 'cli') {
    throw shimError('INVALID_PARAMS', `Unknown shim kind: ${kind}`)
  }
  const targetRelPath = kind === 'mcp' ? 'mcp/server.mjs' : 'mcp/cli.mjs'
  const invokeBlock = kind === 'mcp'
    ? `  if (typeof mod.startStdioServer !== 'function') {
    fail('SHIM_ENTRY_INVALID', 'Resolved mcp/server.mjs does not export startStdioServer().')
  }
  process.stderr.on('error', () => {})
  const srv = mod.startStdioServer({
    onDiagnostic: (message) => process.stderr.write(\`\${message}\\n\`, () => {}),
    onFatalClose: (code) => {
      if (typeof process.stdin.destroy === 'function') process.stdin.destroy()
      process.exitCode = code
    }
  })
  const shutdown = () => {
    srv.close()
    process.stdin.destroy()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)`
    : `  if (typeof mod.runCliAndPrint === 'function') {
    await mod.runCliAndPrint(process.argv.slice(2))
  } else if (typeof mod.run === 'function') {
    const result = await mod.run(process.argv.slice(2))
    console.log(typeof result === 'string' ? result : JSON.stringify(result))
  } else {
    fail('SHIM_ENTRY_INVALID', 'Resolved mcp/cli.mjs does not export run().')
  }`

  return `#!/usr/bin/env node
// bots-context-hub stable ${kind} shim (version=${SHIM_VERSION})
// Managed automatically by Bots Context Hub. Do not edit manually.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SHIM_VERSION = ${SHIM_VERSION}
const POINTER_SCHEMA_VERSION = ${POINTER_SCHEMA_VERSION}
const PLUGIN_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\\.bots-context-hub$/
const CONTENT_HASH_RE = /^[a-f0-9]{64}$/
const PRIMARY_PLUGIN_KEY = '${PRIMARY_PLUGIN_KEY}'
const LEGACY_PLUGIN_KEY = '${LEGACY_PLUGIN_KEY}'
const TARGET_REL_PATH = '${targetRelPath}'

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function isStrictAbsPath(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\\0')) return false
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\\\/]/.test(raw) || /^\\\\\\\\[^\\\\/?*:"<>|]+\\\\[^\\\\/?*:"<>|]+(?:\\\\|$)/.test(raw)
  }
  return path.posix.isAbsolute(raw)
}

function stripWinExtendedPrefix(p) {
  if (p.startsWith('\\\\\\\\?\\\\UNC\\\\') || p.startsWith('\\\\\\\\?\\\\unc\\\\')) return '\\\\\\\\' + p.slice(8)
  if (p.startsWith('\\\\\\\\?\\\\')) return p.slice(4)
  return p
}

function normalizeForBoundary(p) {
  const stripped = process.platform === 'win32' ? stripWinExtendedPrefix(p) : p
  const normalized = path.normalize(stripped)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isStrictlyInsideDir(parentDir, childPath) {
  const parent = normalizeForBoundary(parentDir)
  const child = normalizeForBoundary(childPath)
  if (child === parent) return false
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep
  return child.startsWith(prefix)
}

function resolveHubHome() {
  const envHome = typeof process.env.BOTS_CONTEXT_HUB_HOME === 'string' ? process.env.BOTS_CONTEXT_HUB_HOME.trim() : ''
  if (envHome) return path.resolve(envHome)
  const envDb = typeof process.env.BOTS_CONTEXT_HUB_DB === 'string' ? process.env.BOTS_CONTEXT_HUB_DB.trim() : ''
  if (envDb) return path.dirname(path.resolve(envDb))
  return path.join(os.homedir(), '.orca', 'context-hub')
}

function resolveOrcaUserDataDir() {
  const env = process.env
  const bchOverride = typeof env.BOTS_CONTEXT_HUB_ORCA_APPDATA === 'string' ? env.BOTS_CONTEXT_HUB_ORCA_APPDATA.trim() : ''
  if (bchOverride) return path.resolve(bchOverride)
  const orcaUserData = typeof env.ORCA_USER_DATA_PATH === 'string' ? env.ORCA_USER_DATA_PATH.trim() : ''
  if (orcaUserData) return path.resolve(orcaUserData)
  const devUserData = typeof env.ORCA_DEV_USER_DATA_PATH === 'string' ? env.ORCA_DEV_USER_DATA_PATH.trim() : ''
  if (devUserData) return path.resolve(devUserData)

  let baseDir
  if (process.platform === 'darwin') {
    baseDir = path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  } else if (process.platform === 'win32') {
    const appData = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : ''
    baseDir = appData ? path.join(appData, 'orca') : path.join(os.homedir(), 'AppData', 'Roaming', 'orca')
  } else {
    const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : ''
    const configRoot = xdg && isStrictAbsPath(xdg) ? xdg : path.join(os.homedir(), '.config')
    baseDir = path.join(configRoot, 'orca')
  }
  const profile = typeof env.ORCA_PROFILE === 'string' ? env.ORCA_PROFILE.trim() : ''
  if (profile && profile !== 'local-default' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
    return path.join(baseDir, 'profiles', profile)
  }
  return baseDir
}

function resolveTarget() {
  const pointerPath = path.join(resolveHubHome(), 'runtime-pointer.json')
  let preferredKey = PRIMARY_PLUGIN_KEY
  if (fs.existsSync(pointerPath)) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    } catch {
      fail('SHIM_POINTER_INVALID', 'Unable to parse runtime-pointer.json.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.version !== POINTER_SCHEMA_VERSION ||
        typeof parsed.pluginKey !== 'string' || !PLUGIN_KEY_RE.test(parsed.pluginKey)) {
      fail('SHIM_POINTER_INVALID', 'runtime-pointer.json is invalid or has an unapproved pluginKey.')
    }
    preferredKey = parsed.pluginKey
  }

  const pluginsDir = path.join(resolveOrcaUserDataDir(), 'plugins')
  const dirExists = (dir) => {
    try { return fs.statSync(dir).isDirectory() } catch (err) {
      if (err && err.code === 'ENOENT') return false
      fail('SHIM_IO_ERROR', 'Unable to inspect Orca plugin directory.')
    }
  }

  let activeKey
  if (dirExists(path.join(pluginsDir, preferredKey))) {
    activeKey = preferredKey
  } else if (preferredKey === LEGACY_PLUGIN_KEY && dirExists(path.join(pluginsDir, PRIMARY_PLUGIN_KEY))) {
    activeKey = PRIMARY_PLUGIN_KEY
  } else if (preferredKey !== LEGACY_PLUGIN_KEY && dirExists(path.join(pluginsDir, LEGACY_PLUGIN_KEY))) {
    activeKey = LEGACY_PLUGIN_KEY
  } else {
    fail('SHIM_PLUGIN_NOT_INSTALLED', 'Bots Context Hub plugin is not installed. Run: orca plugin install lixeo/bots-context-hub')
  }

  const keyDir = path.join(pluginsDir, activeKey)
  let contentHash
  try {
    contentHash = fs.readFileSync(path.join(keyDir, 'current'), 'utf8').trim()
  } catch {
    fail('SHIM_CURRENT_INVALID', \`Plugin "\${activeKey}" is missing a readable "current" version pointer.\`)
  }
  if (!CONTENT_HASH_RE.test(contentHash)) {
    fail('SHIM_CURRENT_INVALID', \`Plugin "\${activeKey}" has an invalid "current" hash.\`)
  }

  const versionDir = path.join(keyDir, contentHash)
  const targetPath = path.join(versionDir, ...TARGET_REL_PATH.split('/'))
  let pluginsReal
  let keyReal
  let versionReal
  let targetReal
  try {
    pluginsReal = fs.realpathSync(pluginsDir)
    keyReal = fs.realpathSync(keyDir)
    versionReal = fs.realpathSync(versionDir)
    targetReal = fs.realpathSync(targetPath)
  } catch {
    fail('SHIM_TARGET_MISSING', \`Plugin "\${activeKey}" is missing "\${TARGET_REL_PATH}". Reinstall or update the plugin.\`)
  }

  if (
    !isStrictlyInsideDir(pluginsReal, keyReal) ||
    !isStrictlyInsideDir(keyReal, versionReal) ||
    !isStrictlyInsideDir(versionReal, targetReal)
  ) {
    fail('SHIM_PATH_ESCAPE', \`Refusing to load "\${TARGET_REL_PATH}" outside plugin "\${activeKey}".\`)
  }
  return targetReal
}

async function main() {
  const targetPath = resolveTarget()
  const mod = await import(pathToFileURL(targetPath).href)
${invokeBlock}
}

main().catch((err) => {
  const code = err && typeof err.code === 'string' ? err.code : 'SHIM_ERROR'
  const msg = err && typeof err.message === 'string' ? err.message : 'Unable to start Bots Context Hub shim.'
  process.stderr.write(\`[bots-context-hub shim v\${SHIM_VERSION}] \${code}: \${msg}\\n\`)
  process.exitCode = 1
})
`
}
