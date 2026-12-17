// Idempotent stable shim/pointer synchronization, legacy panel-state copy, and migration policy.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  detectCurrentPluginKey,
  LEGACY_PLUGIN_KEY,
  PLUGIN_KEY_RE,
  POINTER_SCHEMA_VERSION,
  PRIMARY_PLUGIN_KEY,
  renderShimScript,
  resolveOrcaUserDataDir,
  resolveShimPaths,
  SHIM_VERSION,
  type ShimPathOptions
} from '../../mcp/shim-runtime.mjs'

export const MAX_PANEL_STATE_BYTES = 5 * 1024 * 1024

export interface MigrationPolicy {
  version: 1
  autoMigrateStaleOnActivate: boolean
  updatedAt: number | null
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function atomicWriteFileWithFsync(filePath: string, content: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(dir, tmpName)
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode)
  let closed = false
  try {
    let offset = 0
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    closed = true
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmpPath, mode) } catch {}
    }
    fs.renameSync(tmpPath, filePath)
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, mode) } catch {}
    }
  } catch (err) {
    if (!closed) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(tmpPath) } catch {}
    throw err
  }
}

export function readRegularBytesBounded(filePath: string, maxBytes: number): Buffer | null {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
    throw Object.assign(new Error('Target file is not a regular bounded file.'), { code: 'INVALID_FILE' })
  }
  return fs.readFileSync(filePath)
}

/**
 * Idempotently ensure ~/.orca/context-hub/bin/{mcp-shim.mjs,cli-shim.mjs} and runtime-pointer.json exist and are up to date.
 */
export function ensureShimsAndPointer(options: ShimPathOptions & { pluginRootDir?: string } = {}): {
  mcpShimPath: string
  cliShimPath: string
  pointerPath: string
  activePluginKey: string | null
  shimsUpdated: boolean
  pointerUpdated: boolean
} {
  const paths = resolveShimPaths(options)
  fs.mkdirSync(paths.binDir, { recursive: true, mode: 0o700 })

  const mcpContent = renderShimScript('mcp')
  const cliContent = renderShimScript('cli')
  let shimsUpdated = false

  const writeIfChanged = (targetPath: string, desired: string): boolean => {
    let existing: string | null = null
    try {
      const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false })
      if (stat?.isFile() && !stat.isSymbolicLink()) {
        existing = fs.readFileSync(targetPath, 'utf8')
      }
    } catch {
      existing = null
    }
    if (existing === desired) return false
    atomicWriteFileWithFsync(targetPath, desired, process.platform === 'win32' ? 0o600 : 0o755)
    return true
  }

  if (writeIfChanged(paths.mcpShimPath, mcpContent)) shimsUpdated = true
  if (writeIfChanged(paths.cliShimPath, cliContent)) shimsUpdated = true

  const detected = options.pluginRootDir ? detectCurrentPluginKey(options.pluginRootDir, options.platform) : null
  const activePluginKey = detected?.pluginKey ?? null

  let existingPointer: { version?: unknown; pluginKey?: unknown; shimVersion?: unknown } | null = null
  try {
    const raw = fs.readFileSync(paths.pointerPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (isPlainRecord(parsed)) existingPointer = parsed
  } catch {
    existingPointer = null
  }

  let desiredKey = activePluginKey
  if (!desiredKey) {
    // When running from a dev checkout, keep an existing valid pointer; otherwise prefer installed key.
    if (typeof existingPointer?.pluginKey === 'string' && PLUGIN_KEY_RE.test(existingPointer.pluginKey)) {
      desiredKey = existingPointer.pluginKey
    } else {
      const pluginsDir = path.join(resolveOrcaUserDataDir(options), 'plugins')
      if (fs.existsSync(path.join(pluginsDir, PRIMARY_PLUGIN_KEY))) {
        desiredKey = PRIMARY_PLUGIN_KEY
      } else if (fs.existsSync(path.join(pluginsDir, LEGACY_PLUGIN_KEY))) {
        desiredKey = LEGACY_PLUGIN_KEY
      } else {
        desiredKey = PRIMARY_PLUGIN_KEY
      }
    }
  }

  let pointerUpdated = false
  if (
    !existingPointer ||
    existingPointer.version !== POINTER_SCHEMA_VERSION ||
    existingPointer.pluginKey !== desiredKey ||
    existingPointer.shimVersion !== SHIM_VERSION
  ) {
    const payload = JSON.stringify(
      {
        version: POINTER_SCHEMA_VERSION,
        pluginKey: desiredKey,
        shimVersion: SHIM_VERSION,
        updatedAt: Date.now()
      },
      null,
      2
    ) + '\n'
    atomicWriteFileWithFsync(paths.pointerPath, payload, 0o600)
    pointerUpdated = true
  }

  return {
    mcpShimPath: paths.mcpShimPath,
    cliShimPath: paths.cliShimPath,
    pointerPath: paths.pointerPath,
    activePluginKey,
    shimsUpdated,
    pointerUpdated
  }
}

/**
 * Safely copy legacy plugins-data/local.bots-context-hub/panel-state.json to the new key's panel-state.json
 * ONLY when running under a non-local key, target does not exist, and source is a valid JSON file.
 * Never overwrites target and never deletes source.
 */
export function maybeMigrateLegacyPanelState(options: ShimPathOptions & { activePluginKey?: string | null } = {}): {
  migrated: boolean
  reason: 'migrated' | 'not_applicable' | 'target_exists' | 'source_missing' | 'source_invalid'
} {
  const activeKey = options.activePluginKey ?? null
  if (!activeKey || activeKey === LEGACY_PLUGIN_KEY || !PLUGIN_KEY_RE.test(activeKey)) {
    return { migrated: false, reason: 'not_applicable' }
  }
  const userDataDir = resolveOrcaUserDataDir(options)
  const pluginsDataDir = path.join(userDataDir, 'plugins-data')
  const sourcePath = path.join(pluginsDataDir, LEGACY_PLUGIN_KEY, 'panel-state.json')
  const targetPath = path.join(pluginsDataDir, activeKey, 'panel-state.json')

  if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
    return { migrated: false, reason: 'target_exists' }
  }
  let rawBytes: Buffer | null
  try {
    rawBytes = readRegularBytesBounded(sourcePath, MAX_PANEL_STATE_BYTES)
  } catch {
    return { migrated: false, reason: 'source_invalid' }
  }
  if (!rawBytes) {
    return { migrated: false, reason: 'source_missing' }
  }
  try {
    const parsed = JSON.parse(rawBytes.toString('utf8'))
    if (!isPlainRecord(parsed)) return { migrated: false, reason: 'source_invalid' }
  } catch {
    return { migrated: false, reason: 'source_invalid' }
  }
  atomicWriteFileWithFsync(targetPath, rawBytes, 0o600)
  return { migrated: true, reason: 'migrated' }
}

export function readMigrationPolicy(options: ShimPathOptions = {}): MigrationPolicy {
  const { policyPath } = resolveShimPaths(options)
  try {
    const raw = readRegularBytesBounded(policyPath, 16 * 1024)
    if (!raw) return { version: 1, autoMigrateStaleOnActivate: false, updatedAt: null }
    const parsed = JSON.parse(raw.toString('utf8'))
    if (!isPlainRecord(parsed)) return { version: 1, autoMigrateStaleOnActivate: false, updatedAt: null }
    return {
      version: 1,
      autoMigrateStaleOnActivate: parsed.autoMigrateStaleOnActivate === true,
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null
    }
  } catch {
    return { version: 1, autoMigrateStaleOnActivate: false, updatedAt: null }
  }
}

export function writeMigrationPolicy(autoMigrateStaleOnActivate: boolean, options: ShimPathOptions = {}): MigrationPolicy {
  const { policyPath } = resolveShimPaths(options)
  const policy: MigrationPolicy = {
    version: 1,
    autoMigrateStaleOnActivate: Boolean(autoMigrateStaleOnActivate),
    updatedAt: Date.now()
  }
  atomicWriteFileWithFsync(policyPath, JSON.stringify(policy, null, 2) + '\n', 0o600)
  return policy
}
