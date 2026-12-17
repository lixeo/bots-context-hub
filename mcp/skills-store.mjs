import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkMoveHelper, moveDirectoryNoReplace, probeDirectoryMove } from './skill-publish.mjs'
import {
  clampMaxChars,
  codePointLength,
  createStoreError,
  findCaseInsensitiveUtf16Index,
  MAX_QUERY_CHARS,
  MAX_SECTIONS_IN_RESPONSE,
  MAX_SECTIONS_RESPONSE_BYTES,
  MAX_SECTION_HEADING_PREVIEW_CHARS,
  MAX_TOOL_PAYLOAD_BYTES,
  parseMarkdownSections,
  safeSliceRange,
  safeTruncate
} from './store.mjs'

export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
export const GLOBAL_SKILLS_HEALTHY_LIMIT = 12
export const GLOBAL_SKILLS_WARN_LIMIT = 30
export const MANAGED_MANIFEST_FILENAME = '.orca-skill-managed.json'
export const VAULT_MANIFEST_FILENAME = 'vault-manifest.json'
export const PROFILES_FILENAME = 'profiles.json'
export const VAULT_LOCK_FILENAME = '.vault.lock'
export const BOT_MANAGED_LOCK_FILENAME = '.orca-skill-managed.lock'
const BOT_TRANSACTION_FILENAME = '.orca-skill-transaction.json'
const RETAINED_OPERATIONS_FILENAME = '.orca-skill-retained.json'
const TREE_FINGERPRINT_VERSION = 1
const TRANSACTION_VERSION = 2
const SHA256_RE = /^[a-f0-9]{64}$/
const DISK_ID_RE = /^\d+:\d+:-?\d+$/
const TRANSACTION_DIR_RE = /^\.orca-skill-txn-[a-f0-9]{32}$/
const PROFILE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u
const GOVERNANCE_ERROR_CODES = new Set([
  'ALIAS_PENDING', 'COPY_VERIFY_FAILED', 'DESTINATION_EXISTS', 'INVALID_SKILL_PACKAGE', 'IO_ERROR',
  'LEGACY_MANIFEST', 'MANIFEST_CORRUPT', 'PATH_ESCAPE', 'RECOVERY_CONFLICT', 'RECOVERY_PENDING',
  'PUBLISH_UNSUPPORTED', 'PUBLISH_CROSS_VOLUME', 'PUBLISH_PATH_UNAVAILABLE',
  'MIGRATION_SOURCE_UNVERIFIED',
  'SOURCE_CHANGED', 'SYMLINK_NOT_ALLOWED'
])
export const MAX_REFERENCE_PATH_CHARS = 256
export const MAX_CATEGORY_CHARS = 64

export const ORCA_BUNDLED_SKILLS = new Set([
  'orca-cli',
  'orca-computer-use',
  'orca-emulator',
  'orca-emulator-android',
  'orca-jira',
  'orca-linear',
  'orca-per-workspace-env',
  'orca-plugin-authoring',
  'orchestration',
  'jira-tickets',
  'linear-tickets'
])

export const LOW_FREQ_ORCA_SKILLS = new Set([
  'orca-computer-use',
  'orca-emulator',
  'orca-emulator-android',
  'orca-jira',
  'orca-linear',
  'orca-per-workspace-env',
  'orca-plugin-authoring',
  'jira-tickets',
  'linear-tickets'
])

export const DEFAULT_ROLE_PROFILES = Object.freeze({
  'group-common': ['bots-group-context-discipline'],
  lead: ['bots-group-context-discipline', 'architect', 'plan'],
  researcher: ['bots-group-context-discipline', 'how', 'why'],
  builder: ['bots-group-context-discipline', 'typescript-best-practices', 'tdd'],
  reviewer: ['bots-group-context-discipline', 'interrogate', 'blast-radius'],
  verifier: ['bots-group-context-discipline', 'tdd', 'benchmark-checklist']
})

export const SKILL_CATEGORIES = new Set([
  'pstack-principle',
  'pstack-workflow',
  'orca-bundled',
  'bot-discipline',
  'custom'
])

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, Math.floor(ms)))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function governanceReason(error, fallback = 'IO_ERROR') {
  return GOVERNANCE_ERROR_CODES.has(error?.code) ? error.code : fallback
}

function assertPlainObject(value, label = 'arguments') {
  if (!isPlainObject(value)) {
    const msg = `${label} must be a JSON object.`
    throw createStoreError('INVALID_PARAMS', msg, { safeMessage: msg })
  }
}

function assertAllowedKeys(obj, allowedKeys, contextName) {
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const msg = `Unknown property in ${contextName}. Allowed fields: ${allowedKeys.join(', ')}.`
      throw createStoreError('INVALID_PARAMS', msg, { safeMessage: msg, allowed: allowedKeys })
    }
  }
}

function assertSafeIntegerRange(value, fieldName, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    const msg = `Field "${fieldName}" must be an integer between ${min} and ${max}.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return value
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function truncateUtf8ToBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = safeSliceRange(text, 0, mid).text
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return safeSliceRange(text, 0, lo).text
}

function truncateHeadingPreview(heading, maxChars = MAX_SECTION_HEADING_PREVIEW_CHARS) {
  const str = String(heading ?? '')
  if (str.length <= maxChars) return str
  return `${safeTruncate(str, maxChars - 3)}...`
}

function capSectionsForResponse(sections, maxBytes = MAX_SECTIONS_RESPONSE_BYTES) {
  const capped = []
  let bytesUsed = 2
  let truncated = false

  for (let i = 0; i < sections.length; i += 1) {
    if (capped.length >= MAX_SECTIONS_IN_RESPONSE) {
      truncated = true
      break
    }
    const sec = sections[i]
    const heading = truncateHeadingPreview(sec.heading)
    const item = {
      index: sec.index,
      level: sec.level,
      heading,
      start: sec.start,
      end: sec.end,
      chars: sec.chars
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (capped.length > 0 ? 1 : 0)
    if (capped.length > 0 && bytesUsed + itemBytes > maxBytes) {
      truncated = true
      break
    }
    capped.push(item)
    bytesUsed += itemBytes
  }

  if (capped.length < sections.length) {
    truncated = true
  }

  return {
    sections: capped,
    total_sections: sections.length,
    sections_truncated: truncated
  }
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

/**
 * Strict slug validation without silent trimming or raw input echoing.
 */
export function validateSkillId(skillId, fieldName = 'skill_id') {
  if (
    typeof skillId !== 'string' ||
    !SKILL_ID_RE.test(skillId) ||
    /[. ]$/.test(skillId) ||
    WINDOWS_RESERVED_NAME_RE.test(skillId)
  ) {
    const msg = `Field "${fieldName}" must be a lowercase slug (1-128 chars: a-z, 0-9, ".", "_", "-", starting with a-z or 0-9, not a reserved name or ending with ".").`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return skillId
}

export function validateBotDirName(botDirName) {
  if (
    typeof botDirName !== 'string' ||
    botDirName.length === 0 ||
    botDirName.length > 128 ||
    botDirName !== botDirName.trim() ||
    botDirName === '.' ||
    botDirName === '..' ||
    botDirName.includes('/') ||
    botDirName.includes('\\') ||
    botDirName.includes('\0') ||
    botDirName.startsWith('.') ||
    /[. ]$/.test(botDirName) ||
    WINDOWS_RESERVED_NAME_RE.test(botDirName)
  ) {
    throw createStoreError('INVALID_PARAMS', 'Field "botDirName" must be a valid single directory name')
  }
  return botDirName
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isPathInside(parentPath, childPath) {
  const parent = normalizeForCompare(parentPath)
  const child = normalizeForCompare(childPath)
  if (child === parent) return true
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
  return child.startsWith(prefix)
}

/**
 * Strict lstat helper: returns { exists: false } ONLY on ENOENT.
 * Any other I/O error fails closed immediately.
 */
export function lstatSafe(targetPath) {
  try {
    return { exists: true, lstat: fs.lstatSync(targetPath) }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, lstat: null }
    }
    throw createStoreError('IO_ERROR', 'Failed to inspect target path state')
  }
}

/**
 * Resolve realpath returning null ONLY on ENOENT; other errors fail closed.
 */
function realpathOrNullOnEnoent(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw createStoreError('PATH_ESCAPE', 'Unable to resolve physical path safely')
  }
}

function diskEntry(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath, { bigint: true })
    return { stat, id: diskIdentity(stat) }
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw createStoreError('IO_ERROR', 'Failed to inspect filesystem identity')
  }
}

function diskIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

function readRegularFile(file, identity, { allowHardlinks = false } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try {
    const opened = fs.fstatSync(fd, { bigint: true })
    if (!opened.isFile() || diskIdentity(opened) !== identity) {
      throw createStoreError('PATH_ESCAPE', 'Verified file was replaced before read')
    }
    if (!allowHardlinks && opened.nlink !== 1n) {
      throw createStoreError('PATH_ESCAPE', 'Hardlinked files inside skill storage are forbidden')
    }
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function regularDirectory(dir) {
  const entry = diskEntry(dir)
  if (!entry) return null
  if (!entry.stat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Expected a regular physical directory')
  }
  if (entry.stat.ino === 0n) {
    throw createStoreError('UNSUPPORTED_FILESYSTEM', 'Filesystem does not provide stable directory inode identities')
  }
  return { dir: fs.realpathSync(dir), id: entry.id }
}

function ensureRegularDirectory(dir) {
  const existing = regularDirectory(dir)
  if (existing) return existing
  if (path.dirname(dir) === dir) throw createStoreError('PATH_ESCAPE', 'Filesystem root is unavailable')
  const parent = ensureRegularDirectory(path.dirname(dir))
  const child = path.join(parent.dir, path.basename(dir))
  try {
    fs.mkdirSync(child)
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
  }
  return regularDirectory(child)
}

function assertDirectory(dir, expectedId) {
  const current = regularDirectory(dir)
  if (!current || current.id !== expectedId || normalizeForCompare(current.dir) !== normalizeForCompare(dir)) {
    throw createStoreError('PATH_ESCAPE', 'Verified directory identity changed')
  }
  return current
}

function writableDirectory(dir) {
  const existing = regularDirectory(dir)
  if (!existing && path.dirname(dir) !== dir) return writableDirectory(path.dirname(dir))
  try {
    if (existing) {
      fs.accessSync(existing.dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
      return existing
    }
  } catch {
    // Report only the operation requirement, never the native path.
  }
  throw createStoreError('PUBLISH_PATH_UNAVAILABLE', 'A writable skill directory is unavailable')
}

function requireSameVolume(source, parent) {
  const sourceEntry = diskEntry(source)
  if (sourceEntry && sourceEntry.stat.dev !== diskEntry(parent.dir)?.stat.dev) {
    throw createStoreError('PUBLISH_CROSS_VOLUME', 'Directory move requires the same filesystem')
  }
}

function checkPublishRoots(directories, checkedVolumes) {
  checkMoveHelper()
  for (const dir of directories) {
    const root = writableDirectory(dir)
    if (checkedVolumes) {
      const volume = diskEntry(root.dir).stat.dev
      if (checkedVolumes.has(volume)) continue
      probeDirectoryMove(root.dir)
      checkedVolumes.add(volume)
    }
  }
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

const LOCK_OWNER_FILENAME = 'owner.json'
const UNINITIALIZED_LOCK_GRACE_MS = 2000

/**
 * Publish a complete owner record exclusively using an atomic mkdir lock directory
 * (portable across NTFS, ext4, APFS, FAT/exFAT, SMB, and FUSE). A separate reclaim
 * lock serializes dead-owner cleanup so a stale reader cannot remove a new owner.
 */
export function withExclusiveLock(lockFilePath, fn) {
  const parent = regularDirectory(path.dirname(lockFilePath))
  if (!parent) throw createStoreError('LOCK_ERROR', 'Lock parent is missing')
  return withLock(path.join(parent.dir, path.basename(lockFilePath)), parent, Date.now() + 3000, fn)
}

function readLockOwner(lockPath) {
  const entry = diskEntry(lockPath)
  if (!entry) return null
  if (entry.stat.isDirectory()) {
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    const ownerEntry = diskEntry(ownerFile)
    const uninitialized = (mtimeMs) => ({
      kind: 'dir',
      id: entry.id,
      pid: null,
      token: null,
      parentId: null,
      lockName: path.basename(lockPath),
      uninitializedStale: Date.now() - mtimeMs >= UNINITIALIZED_LOCK_GRACE_MS
    })
    if (!ownerEntry?.stat.isFile()) {
      return uninitialized(Number(entry.stat.mtimeMs))
    }
    const ownerMtime = Math.max(Number(entry.stat.mtimeMs), Number(ownerEntry.stat.mtimeMs))
    try {
      const data = JSON.parse(readRegularFile(ownerFile, ownerEntry.id, { allowHardlinks: true }).toString('utf8'))
      if (!Number.isSafeInteger(data?.pid) || data.pid <= 0 || typeof data.ownerToken !== 'string') {
        return uninitialized(ownerMtime)
      }
      return {
        kind: 'dir',
        id: entry.id,
        pid: data.pid,
        token: data.ownerToken,
        parentId: data.parentId,
        lockName: data.lockName,
        uninitializedStale: false
      }
    } catch {
      return uninitialized(ownerMtime)
    }
  }
  if (entry.stat.isFile()) {
    const ageMs = Date.now() - Number(entry.stat.mtimeMs)
    const uninitializedFile = () => ({
      kind: 'file',
      id: entry.id,
      pid: null,
      token: null,
      parentId: null,
      lockName: path.basename(lockPath),
      uninitializedStale: ageMs >= UNINITIALIZED_LOCK_GRACE_MS
    })
    try {
      const data = JSON.parse(readRegularFile(lockPath, entry.id, { allowHardlinks: true }).toString('utf8'))
      if (!Number.isSafeInteger(data?.pid) || data.pid <= 0 || typeof data.ownerToken !== 'string') {
        return uninitializedFile()
      }
      return {
        kind: 'file',
        id: entry.id,
        pid: data.pid,
        token: data.ownerToken,
        parentId: data.parentId,
        lockName: data.lockName,
        uninitializedStale: false
      }
    } catch {
      return uninitializedFile()
    }
  }
  return null
}

function removeOwnedLockEntry(lockPath, owner) {
  if (diskEntry(lockPath)?.id !== owner.id) return
  if (owner.kind === 'dir') {
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    try { fs.unlinkSync(ownerFile) } catch (err) { if (err?.code !== 'ENOENT') throw err }
    try { fs.rmdirSync(lockPath) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  } else {
    try { fs.unlinkSync(lockPath) } catch (err) { if (err?.code !== 'ENOENT') throw err }
  }
}

function withLock(lockPath, parent, deadline, fn) {
  const token = crypto.randomBytes(16).toString('hex')
  let acquired = false
  let lockDirId = null
  try {
    while (!acquired) {
      assertDirectory(parent.dir, parent.id)
      try {
        fs.mkdirSync(lockPath, { mode: 0o700 })
        const created = diskEntry(lockPath)
        if (!created?.stat.isDirectory()) {
          throw createStoreError('LOCK_ERROR', 'Unable to verify published lock directory')
        }
        lockDirId = created.id
        acquired = true
      } catch (err) {
        if (err?.code !== 'EEXIST') throw createStoreError('LOCK_ERROR', 'Unable to publish exclusive lock')
        if (Date.now() >= deadline) throw createStoreError('LOCK_TIMEOUT', 'Exclusive lock busy; please retry')
        const stale = readLockOwner(lockPath)
        const isStale = stale && (stale.uninitializedStale || (stale.pid !== null && !isPidAlive(stale.pid)))
        if (isStale) {
          const reclaimKey = stale.token ?? `empty-${stale.id}`
          const guard = path.join(parent.dir, `.orca-skill-reclaim-${sha256Text(`${lockPath}\0${reclaimKey}`).slice(0, 32)}`)
          if (guard !== lockPath) {
            withLock(guard, parent, deadline, () => {
              const current = readLockOwner(lockPath)
              const stillStale = current && current.id === stale.id && current.token === stale.token &&
                (current.uninitializedStale || (current.pid !== null && !isPidAlive(current.pid)))
              if (stillStale) removeOwnedLockEntry(lockPath, current)
            })
          } else {
            sleepSync(25)
          }
        } else {
          sleepSync(25)
        }
      }
    }
    assertDirectory(lockPath, lockDirId)
    const ownerFile = path.join(lockPath, LOCK_OWNER_FILENAME)
    fs.writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, ownerToken: token, parentId: parent.id, lockName: path.basename(lockPath) }),
      { flag: 'wx', mode: 0o600, flush: true }
    )
    return fn()
  } finally {
    try {
      assertDirectory(parent.dir, parent.id)
      if (acquired && lockDirId) {
        const current = readLockOwner(lockPath)
        if (
          current &&
          current.kind === 'dir' &&
          current.id === lockDirId &&
          (current.token === token || current.token === null)
        ) {
          removeOwnedLockEntry(lockPath, current)
        }
      }
    } catch {
      // The owner record remains available for dead-process recovery.
    }
  }
}

function parseAliasDirsEnv(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item) => typeof item === 'string' && item.trim().length > 0)
          .map((item) => path.resolve(item.trim()))
      }
    } catch {
      // Fall through to delimiter split
    }
  }
  return trimmed
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s))
}

const KNOWN_ALIAS_ROOT_SUFFIXES = [
  ['/.claude/skills', '~/.claude/skills'],
  ['/.gemini/config/skills', '~/.gemini/config/skills'],
  ['/.gemini/antigravity-cli/skills', '~/.gemini/antigravity-cli/skills'],
  ['/.gemini/skills', '~/.gemini/skills'],
  ['/.codex/skills', '~/.codex/skills'],
  ['/.cursor/skills', '~/.cursor/skills'],
  ['/.continue/skills', '~/.continue/skills'],
  ['/.trae-cn/skills', '~/.trae-cn/skills'],
  ['/.grok/skills', '~/.grok/skills'],
  ['/.augment/skills', '~/.augment/skills'],
  ['/.zcode/skills', '~/.zcode/skills'],
  ['/.codebuddy/skills', '~/.codebuddy/skills'],
  ['/.kiro/skills', '~/.kiro/skills'],
  ['/.openclaude/skills', '~/.openclaude/skills'],
  ['/.factory/skills', '~/.factory/skills'],
  ['/.pi/agent/skills', '~/.pi/agent/skills'],
  ['/.omp/agent/skills', '~/.omp/agent/skills'],
  ['/.qoder/skills', '~/.qoder/skills'],
  ['/.prime/agent/skills', '~/.prime/agent/skills'],
  ['/.copilot/skills', '~/.copilot/skills'],
  ['/.dsh/skills', '~/.dsh/skills'],
  ['/.qwen/skills', '~/.qwen/skills'],
  ['/.hermes/skills', '~/.hermes/skills'],
  ['/opencode/skills', '~/.config/opencode/skills'],
  ['/muse/skills', '~/.config/muse/skills']
]

function formatAliasRootLabel(aliasDir, idx) {
  const norm = aliasDir.replace(/\\/g, '/').toLowerCase()
  for (const [suffix, label] of KNOWN_ALIAS_ROOT_SUFFIXES) {
    if (norm.endsWith(suffix)) return label
  }
  return `alias[${idx}]`
}

function formatAliasEntryLabel(aliasDir, idx, entryName) {
  return `${formatAliasRootLabel(aliasDir, idx)}/${entryName}`
}

function resolveEnvDir(env, key) {
  const raw = env?.[key]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? path.resolve(trimmed) : null
}

function resolveDefaultAliasDirs(home, env, globalSkillsDir) {
  const xdgConfig = resolveEnvDir(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config')
  const qwenDir =
    resolveEnvDir(env, 'QWEN_CONFIG_DIR') ??
    (resolveEnvDir(env, 'QWEN_CLI_HOME') ? path.join(resolveEnvDir(env, 'QWEN_CLI_HOME'), '.qwen') : null) ??
    resolveEnvDir(env, 'QWEN_HOME') ??
    path.join(home, '.qwen')

  const rawCandidates = [
    // Orca 1.4.311 managed provider global roots (11 providers) + env overrides
    resolveEnvDir(env, 'CLAUDE_CONFIG_DIR') ? path.join(resolveEnvDir(env, 'CLAUDE_CONFIG_DIR'), 'skills') : null,
    path.join(home, '.claude', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
    path.join(home, '.cursor', 'skills'),
    path.join(home, '.continue', 'skills'),
    path.join(home, '.trae-cn', 'skills'),
    resolveEnvDir(env, 'GROK_HOME') ? path.join(resolveEnvDir(env, 'GROK_HOME'), 'skills') : null,
    path.join(home, '.grok', 'skills'),
    path.join(home, '.augment', 'skills'),
    path.join(home, '.zcode', 'skills'),
    path.join(home, '.codebuddy', 'skills'),
    resolveEnvDir(env, 'KIRO_HOME') ? path.join(resolveEnvDir(env, 'KIRO_HOME'), 'skills') : null,
    path.join(home, '.kiro', 'skills'),
    resolveEnvDir(env, 'OPENCLAUDE_CONFIG_DIR') ? path.join(resolveEnvDir(env, 'OPENCLAUDE_CONFIG_DIR'), 'skills') : null,
    path.join(home, '.openclaude', 'skills'),
    // Additional runtime global roots from Orca skills.discover (strictly excluding ~/.agents/skills and workspace roots)
    resolveEnvDir(env, 'CODEX_HOME') ? path.join(resolveEnvDir(env, 'CODEX_HOME'), 'skills') : null,
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'skills'),
    path.join(home, '.gemini', 'antigravity-cli', 'skills'),
    path.join(home, '.factory', 'skills'),
    path.join(home, '.pi', 'agent', 'skills'),
    path.join(home, '.omp', 'agent', 'skills'),
    path.join(home, '.qoder', 'skills'),
    path.join(home, '.prime', 'agent', 'skills'),
    path.join(home, '.copilot', 'skills'),
    resolveEnvDir(env, 'DSH_HOME') ? path.join(resolveEnvDir(env, 'DSH_HOME'), 'skills') : null,
    path.join(home, '.dsh', 'skills'),
    path.join(qwenDir, 'skills'),
    path.join(home, '.qwen', 'skills'),
    path.join(xdgConfig, 'opencode', 'skills'),
    path.join(xdgConfig, 'muse', 'skills'),
    resolveEnvDir(env, 'HERMES_HOME') ? path.join(resolveEnvDir(env, 'HERMES_HOME'), 'skills') : null,
    path.join(home, '.hermes', 'skills')
  ]

  const canonicalGlobalNorm = normalizeForCompare(globalSkillsDir)
  const agentsDefaultNorm = normalizeForCompare(path.join(home, '.agents', 'skills'))
  const seen = new Set()
  const out = []
  for (const candidate of rawCandidates) {
    if (!candidate) continue
    const resolved = path.resolve(candidate)
    const key = normalizeForCompare(resolved)
    if (key === canonicalGlobalNorm || key === agentsDefaultNorm || seen.has(key)) continue
    seen.add(key)
    out.push(resolved)
  }
  return out
}

/**
 * Pure path resolver supporting both explicit options and environment overrides.
 */
export function resolveSkillPaths(options = {}) {
  const home = os.homedir()

  let globalSkillsDir
  if (typeof options.globalSkillsDir === 'string' && options.globalSkillsDir.trim()) {
    globalSkillsDir = path.resolve(options.globalSkillsDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR.trim()
  ) {
    globalSkillsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_SKILLS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_SKILLS_DIR.trim()
  ) {
    globalSkillsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_SKILLS_DIR.trim())
  } else {
    globalSkillsDir = path.join(home, '.agents', 'skills')
  }

  let aliasDirs
  if (Array.isArray(options.aliasDirs)) {
    aliasDirs = options.aliasDirs
      .filter((p) => typeof p === 'string' && p.trim().length > 0)
      .map((p) => path.resolve(p.trim()))
  } else if (process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS !== undefined) {
    aliasDirs = parseAliasDirsEnv(process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS) ?? []
  } else {
    aliasDirs = resolveDefaultAliasDirs(home, process.env, globalSkillsDir)
  }

  let vaultDir
  if (typeof options.vaultDir === 'string' && options.vaultDir.trim()) {
    vaultDir = path.resolve(options.vaultDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_SKILL_VAULT === 'string' &&
    process.env.BOTS_CONTEXT_HUB_SKILL_VAULT.trim()
  ) {
    vaultDir = path.resolve(process.env.BOTS_CONTEXT_HUB_SKILL_VAULT.trim())
  } else {
    vaultDir = path.join(home, '.orca', 'skill-vault')
  }

  let botsDir
  if (typeof options.botsDir === 'string' && options.botsDir.trim()) {
    botsDir = path.resolve(options.botsDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_BOTS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_BOTS_DIR.trim()
  ) {
    botsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_BOTS_DIR.trim())
  } else {
    botsDir = path.join(home, '.orca', 'bots')
  }

  return {
    globalSkillsDir,
    aliasDirs,
    vaultDir,
    vaultSkillsDir: path.join(vaultDir, 'skills'),
    vaultManifestPath: path.join(vaultDir, VAULT_MANIFEST_FILENAME),
    vaultLockPath: path.join(path.dirname(vaultDir), `${VAULT_LOCK_FILENAME}-${sha256Text(
      process.platform === 'win32' ? path.basename(vaultDir).toLowerCase() : path.basename(vaultDir)
    ).slice(0, 24)}`),
    profilesPath: path.join(vaultDir, PROFILES_FILENAME),
    botsDir
  }
}

function unquoteYamlScalar(raw) {
  const s = raw.trim()
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1)
    if (s.startsWith('"')) {
      return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    return inner.replace(/''/g, "'")
  }
  return s
}

export function parseSkillFrontmatter(content) {
  const text = typeof content === 'string' ? content : ''
  const result = {
    name: '',
    description: '',
    upstreamVersion: null,
    upstreamCommit: null,
    rawFrontmatter: ''
  }

  const openMatch = text.match(/^---[ \t]*\r?\n/)
  if (!openMatch) return result

  const afterOpen = text.slice(openMatch[0].length)
  const closeMatch = afterOpen.match(/\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!closeMatch || closeMatch.index === undefined) return result

  const fmText = afterOpen.slice(0, closeMatch.index)
  result.rawFrontmatter = fmText
  const lines = fmText.split(/\r?\n/)

  const parsed = {}
  let inMetadata = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue

    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      inMetadata = false
    }

    const kvMatch = line.match(/^([ \t]*)([a-zA-Z0-9_.-]+)[ \t]*:[ \t]*(.*)$/)
    if (!kvMatch) continue

    const key = kvMatch[2]
    const rawVal = kvMatch[3].trim()

    if (indent === 0 && key === 'metadata' && rawVal === '') {
      inMetadata = true
      continue
    }

    if (indent > 0 && !inMetadata) continue

    let value = ''
    if (rawVal === '>' || rawVal === '>-' || rawVal === '|' || rawVal === '|-') {
      const isFolded = rawVal.startsWith('>')
      const blockLines = []
      let j = i + 1
      let blockIndent = null
      while (j < lines.length) {
        const nextLine = lines[j]
        if (!nextLine.trim()) {
          blockLines.push('')
          j += 1
          continue
        }
        const nextIndent = nextLine.length - nextLine.trimStart().length
        if (nextIndent <= indent) break
        if (blockIndent === null) blockIndent = nextIndent
        blockLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)))
        j += 1
      }
      i = j - 1
      value = isFolded
        ? blockLines.join('\n').replace(/\n+/g, ' ').trim()
        : blockLines.join('\n').trim()
    } else {
      value = unquoteYamlScalar(rawVal)
    }

    if (inMetadata) {
      parsed[`metadata.${key}`] = value
    } else {
      parsed[key] = value
    }
  }

  result.name = parsed.name || ''
  result.description = parsed.description || ''
  result.upstreamVersion = parsed['upstream-version'] || parsed['metadata.upstream-version'] || null
  result.upstreamCommit = parsed['upstream-commit'] || parsed['metadata.upstream-commit'] || null
  return result
}

export function estimateMetadataTokens(name, description) {
  const combined = `${name || ''} ${description || ''}`.trim()
  if (!combined) return 0
  let cjk = 0
  let nonCjk = 0
  for (const ch of combined) {
    if (/[\p{Script=Han}\u3040-\u30ff\uac00-\ud7af]/u.test(ch)) {
      cjk += 1
    } else {
      nonCjk += 1
    }
  }
  return Math.round(nonCjk / 4 + cjk)
}

function readOrcaDigestSkillIds(globalSkillsDir) {
  const ids = new Set()
  const root = regularDirectory(globalSkillsDir)
  if (!root) return ids
  for (const fileName of ['.orca-skill-digests', '.orca-skill-digests.json']) {
    const filePath = path.join(root.dir, fileName)
    const probe = diskEntry(filePath)
    if (!probe?.stat.isFile()) continue
    try {
      const raw = readRegularFile(filePath, probe.id).toString('utf8')
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed)) {
        for (const k of Object.keys(parsed)) {
          if (SKILL_ID_RE.test(k)) ids.add(k)
        }
      }
    } catch {
      // Ignore malformed Orca digest hint file
    }
  }
  return ids
}

export function classifySkill(skillId, frontmatter, orcaDigestIds = new Set()) {
  if (skillId === 'bots-group-context-discipline') return 'bot-discipline'
  if (skillId.startsWith('principle-')) return 'pstack-principle'
  if (ORCA_BUNDLED_SKILLS.has(skillId) || orcaDigestIds.has(skillId)) return 'orca-bundled'
  const fmLower = `${frontmatter.rawFrontmatter || ''} ${frontmatter.description || ''}`.toLowerCase()
  if (
    frontmatter.upstreamVersion ||
    frontmatter.upstreamCommit ||
    skillId.includes('pstack') ||
    skillId.startsWith('poteto-') ||
    fmLower.includes('pstack')
  ) {
    return 'pstack-workflow'
  }
  return 'custom'
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function cleanRecordTemps(filePath, parent) {
  const basename = path.basename(filePath)
  const prefix = `${basename}.tmp.`
  for (const name of fs.readdirSync(parent.dir)) {
    if (!name.startsWith(prefix)) continue
    const file = path.join(parent.dir, name)
    const entry = diskEntry(file)
    if (!entry?.stat.isFile()) continue
    try {
      const { _writeReceipt: owner } = JSON.parse(readRegularFile(file, entry.id).toString('utf8'))
      if (owner?.name === name && owner.target === basename && owner.parentId === parent.id && owner.id === entry.id &&
          Number.isSafeInteger(owner.pid) && owner.pid > 0 && !isPidAlive(owner.pid) && diskEntry(file)?.id === entry.id) {
        fs.unlinkSync(file)
      }
    } catch {
      // A partial or unverified temporary record cannot be attributed to a writer.
    }
  }
}

function atomicWriteJson(filePath, data) {
  const parent = regularDirectory(path.dirname(filePath))
  if (!parent) throw createStoreError('PATH_ESCAPE', 'Manifest parent is missing')
  try { cleanRecordTemps(filePath, parent) } catch { /* A stale temporary file cannot block the durable write. */ }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  let ownedId = null
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600)
    try {
      ownedId = diskIdentity(fs.fstatSync(fd, { bigint: true }))
      const receipt = { name: path.basename(tmpPath), target: path.basename(filePath), pid: process.pid,
        parentId: parent.id, id: ownedId }
      fs.writeFileSync(fd, `${JSON.stringify({ ...data, _writeReceipt: receipt }, null, 2)}\n`, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    assertDirectory(parent.dir, parent.id)
    if (diskEntry(tmpPath)?.id !== ownedId) throw createStoreError('RECOVERY_CONFLICT', 'Temporary record changed')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (ownedId && diskEntry(tmpPath)?.id === ownedId) fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup error
    }
    throw err
  }
}

/**
 * Compute deterministic whole-package file manifest & SHA-256.
 * Strictly rejects any symlink or non-regular file inside the package.
 */
export function computePackageManifestAndHash(packageDir) {
  const manifest = inspectPackageTree(packageDir)
  if (!manifest.skillMdSha256) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package is missing regular SKILL.md')
  }
  return manifest
}

function inspectPackageTree(packageDir) {
  const probe = lstatSafe(packageDir)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package must be a regular directory')
  }
  const rootReal = fs.realpathSync(packageDir)
  const files = []
  const directories = []

  const walk = (curDir, relPrefix) => {
    const entries = fs.readdirSync(curDir)
    entries.sort()
    for (const name of entries) {
      const fullPath = path.join(curDir, name)
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      const entry = diskEntry(fullPath)
      if (!entry || entry.stat.isSymbolicLink()) {
        throw createStoreError('PATH_ESCAPE', 'Symlink entries inside a skill package are forbidden')
      }
      if (entry.stat.isDirectory()) {
        directories.push(relPath)
        walk(fullPath, relPath)
      } else if (entry.stat.isFile()) {
        if (entry.stat.nlink !== 1n) {
          throw createStoreError('PATH_ESCAPE', 'Hardlinked files inside a skill package are forbidden')
        }
        const realFile = fs.realpathSync(fullPath)
        if (!isPathInside(rootReal, realFile)) {
          throw createStoreError('PATH_ESCAPE', 'Skill package file escapes physical boundary')
        }
        const buf = readRegularFile(realFile, entry.id)
        files.push({
          relPath,
          sha256: sha256Buffer(buf),
          size: buf.length
        })
      } else {
        throw createStoreError('INVALID_SKILL_PACKAGE', 'Non-regular file inside skill package is forbidden')
      }
    }
  }

  walk(rootReal, '')
  files.sort((a, b) => a.relPath.localeCompare(b.relPath))

  const digestInput = files.map((f) => `${f.relPath}\0${f.sha256}\0${f.size}\n`).join('')
  return {
    packageSha256: sha256Text(digestInput),
    skillMdSha256: files.find((file) => file.relPath === 'SKILL.md')?.sha256 ?? null,
    fileCount: files.length,
    files,
    directories
  }
}

/** Copy a verified tree into an already owned private directory. */
function copyPackageContents(srcDir, destDir) {
  for (const name of fs.readdirSync(srcDir).sort()) {
    const source = path.join(srcDir, name)
    const destination = path.join(destDir, name)
    const entry = diskEntry(source)
    if (entry?.stat.isDirectory()) {
      assertDirectory(source, entry.id)
      fs.mkdirSync(destination)
      copyPackageContents(source, destination)
    } else if (entry?.stat.isFile()) {
      const data = readRegularFile(source, entry.id)
      fs.writeFileSync(destination, data, { flag: 'wx', mode: (Number(entry.stat.mode & 0o777n) | 0o200), flush: true })
    } else {
      throw createStoreError('INVALID_SKILL_PACKAGE', 'Refusing to copy a non-regular skill entry')
    }
  }
}

function packageFingerprint(manifest, version = TREE_FINGERPRINT_VERSION) {
  if (version === 0) return sha256Text(JSON.stringify([manifest.packageSha256, manifest.directories]))
  const files = manifest.files.map(({ relPath, size, sha256 }) => [relPath, size, sha256])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256Text(JSON.stringify([version, manifest.directories.slice().sort(), files]))
}

function validFingerprint(version, digest) {
  return [0, TREE_FINGERPRINT_VERSION].includes(version) && typeof digest === 'string' && SHA256_RE.test(digest)
}

function directoryReservation(parent) {
  return { name: `.orca-skill-txn-${crypto.randomBytes(16).toString('hex')}`, id: null, parentId: parent.id, retained: [] }
}

function validReservation(reservation, older = false) {
  return isPlainObject(reservation) && TRANSACTION_DIR_RE.test(reservation.name) &&
    DISK_ID_RE.test(reservation.parentId) && (reservation.id === null || DISK_ID_RE.test(reservation.id)) &&
    (older || (Array.isArray(reservation.retained) && reservation.retained.every((name) => TRANSACTION_DIR_RE.test(name))))
}

function reservationPath(parent, reservation) {
  if (!validReservation(reservation, true) || parent.id !== reservation.parentId) {
    throw createStoreError('RECOVERY_CONFLICT', 'Transaction directory parent changed')
  }
  return path.join(parent.dir, reservation.name)
}

/** The intent is durable before mkdir. An unproved occupant is left in place. */
function reservePrivateDirectory(parent, reservation, save) {
  assertDirectory(parent.dir, parent.id)
  let dir = reservationPath(parent, reservation)
  if (reservation.id) return assertDirectory(dir, reservation.id)
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err
    reservation.retained.push(reservation.name)
    reservation.name = directoryReservation(parent).name
    save()
    dir = reservationPath(parent, reservation)
    fs.mkdirSync(dir, { mode: 0o700 })
  }
  const created = regularDirectory(dir)
  reservation.id = created.id
  save()
  return created
}

function workspaceSnapshot(parent, reservation) {
  if (!parent || parent.id !== reservation?.parentId) return null
  const dir = reservationPath(parent, reservation)
  const entry = diskEntry(dir)
  return entry && { dir, id: entry.id, owned: entry.stat.isDirectory() && entry.id === reservation.id }
}

function verifyRecordedPackage(target, id, fingerprint, version = TREE_FINGERPRINT_VERSION) {
  const entry = diskEntry(target)
  if (entry?.id !== id || !entry?.stat.isDirectory() ||
      packageFingerprint(computePackageManifestAndHash(target), version) !== fingerprint) {
    throw createStoreError('RECOVERY_CONFLICT', 'Skill package identity or content changed')
  }
}

function preparePackage(source, sourceId, workspace, operation, save) {
  if (operation.targetId) return
  verifyRecordedPackage(source, sourceId, operation.fingerprint)
  if (!operation.staging) {
    operation.staging = directoryReservation(workspace)
    save()
  }
  const staging = reservePrivateDirectory(workspace, operation.staging, save)
  // A copy interrupted after ownership was saved can be rebuilt in this private directory.
  for (const name of fs.readdirSync(staging.dir)) fs.rmSync(path.join(staging.dir, name), { recursive: true })
  copyPackageContents(source, staging.dir)
  if (packageFingerprint(computePackageManifestAndHash(staging.dir)) !== operation.fingerprint) {
    throw createStoreError('COPY_VERIFY_FAILED', 'Staged package did not match the verified source')
  }
  verifyRecordedPackage(source, sourceId, operation.fingerprint)
  operation.targetId = staging.id
  save()
}

function publishPreparedPackage(parent, workspace, operation, dest) {
  assertDirectory(parent.dir, parent.id)
  if (!diskEntry(dest)) {
    const staged = reservationPath(workspace, operation.staging)
    verifyRecordedPackage(staged, operation.targetId, operation.fingerprint)
    moveDirectoryNoReplace(staged, dest)
  } else if (diskEntry(dest)?.id !== operation.targetId) {
    throw createStoreError('DESTINATION_EXISTS', 'Skill destination is occupied')
  }
  verifyRecordedPackage(dest, operation.targetId, operation.fingerprint)
}

function movePackageToBackup(target, parent, workspace, previous) {
  assertDirectory(parent.dir, parent.id)
  assertDirectory(workspace.dir, workspace.id)
  const backup = path.join(workspace.dir, 'old')
  if (!diskEntry(backup)) {
    verifyRecordedPackage(target, previous.id, previous.fingerprint)
    moveDirectoryNoReplace(target, backup)
  }
  verifyRecordedPackage(backup, previous.id, previous.fingerprint)
}

function makeWritableTree(targetDir) {
  try {
    fs.chmodSync(targetDir, 0o700)
  } catch {
    // Ignore on platforms/FS that do not enforce POSIX mode bits.
  }
  let entries = []
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(targetDir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      makeWritableTree(full)
    } else if (entry.isFile()) {
      try { fs.chmodSync(full, 0o600) } catch {}
    }
  }
}

// Cleanup follows durable directory identities, even after a partial removal.
// Unverified siblings and any replaced private child are deliberately retained.
function cleanWorkspace(parent, reservation, children) {
  const snapshot = workspaceSnapshot(parent, reservation)
  let retained = Boolean(reservation?.retained?.length)
  if (!snapshot) return retained || parent?.id !== reservation?.parentId
  if (!snapshot.owned) return true
  assertDirectory(snapshot.dir, reservation.id)
  for (const child of children.filter(Boolean)) {
    retained ||= Boolean(child.retained?.length)
    const target = path.join(snapshot.dir, child.name)
    const entry = diskEntry(target)
    if (entry?.stat.isDirectory() && entry.id === child.id) {
      makeWritableTree(target)
      fs.rmSync(target, { recursive: true })
    }
  }
  if (fs.readdirSync(snapshot.dir).length) return true
  assertDirectory(snapshot.dir, reservation.id)
  fs.rmdirSync(snapshot.dir)
  return retained
}

function readRetainedOperations(parent) {
  if (!parent) return Object.create(null)
  const file = path.join(parent.dir, RETAINED_OPERATIONS_FILENAME)
  const entry = diskEntry(file)
  if (!entry) return Object.create(null)
  try {
    if (entry.stat.isFile()) {
      const data = JSON.parse(readRegularFile(file, entry.id).toString('utf8'))
      if (data?.version === 1 && isPlainObject(data.operations)) return data.operations
    }
  } catch {
    // Existing retention evidence must not be overwritten if it cannot be read.
  }
  throw createStoreError('MANIFEST_CORRUPT', 'Retained operation records could not be read')
}

function retainOperation(parent, skillId, operation, roots) {
  assertDirectory(parent.dir, parent.id)
  const operations = readRetainedOperations(parent)
  operations[operation.workspace.name] = { skillId, action: operation.action, roots, operation }
  atomicWriteJson(path.join(parent.dir, RETAINED_OPERATIONS_FILENAME), { version: 1, operations })
}

function retainedSkillIds(parent) {
  return [...new Set(Object.values(readRetainedOperations(parent))
    .map((record) => record?.skillId).filter((id) => typeof id === 'string' && SKILL_ID_RE.test(id)))].sort()
}

function hasNonEmptyRegularSubdir(skillRealDir, subName) {
  const subPath = path.join(skillRealDir, subName)
  const probe = lstatSafe(subPath)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) return false
  const subReal = fs.realpathSync(subPath)
  if (!isPathInside(skillRealDir, subReal)) return false
  const entries = fs.readdirSync(subReal)
  for (const name of entries) {
    if (name.startsWith('.')) continue
    const childProbe = lstatSafe(path.join(subReal, name))
    if (childProbe.exists && !childProbe.lstat.isSymbolicLink() && (childProbe.lstat.isFile() || childProbe.lstat.isDirectory())) {
      return true
    }
  }
  return false
}

/**
 * Enumerate regular .md files strictly inside <skillRealDir>/references/ without following symlinks.
 */
function listRelativeReferenceFiles(skillRealDir) {
  const refsPath = path.join(skillRealDir, 'references')
  const probe = lstatSafe(refsPath)
  if (!probe.exists) return []
  if (probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) return []
  const refsReal = fs.realpathSync(refsPath)
  if (!isPathInside(skillRealDir, refsReal)) return []

  const out = []
  const walk = (curDir, depth) => {
    if (depth > 4) return
    const entries = fs.readdirSync(curDir)
    entries.sort()
    for (const name of entries) {
      if (name.startsWith('.')) continue
      const full = path.join(curDir, name)
      const childProbe = lstatSafe(full)
      if (!childProbe.exists || childProbe.lstat.isSymbolicLink()) continue
      if (childProbe.lstat.isDirectory()) {
        const dirReal = fs.realpathSync(full)
        if (isPathInside(refsReal, dirReal)) {
          walk(dirReal, depth + 1)
        }
      } else if (childProbe.lstat.isFile() && name.toLowerCase().endsWith('.md')) {
        const fileReal = fs.realpathSync(full)
        if (isPathInside(refsReal, fileReal)) {
          const rel = path.relative(refsReal, fileReal).replace(/\\/g, '/')
          out.push(`references/${rel}`)
        }
      }
    }
  }
  walk(refsReal, 0)
  out.sort()
  return out
}

/**
 * Unified fail-closed skill package validator and reader.
 * Returns null ONLY when the target skill directory is genuinely ENOENT.
 * Throws structured error on symlink escape, corrupt package, or missing SKILL.md.
 */
function inspectSkillPackageStrict(skillId, rootDir, source, orcaDigestIds, { includePackageHash = false } = {}) {
  const root = regularDirectory(rootDir)
  if (!root) return null

  const skillDir = path.join(root.dir, skillId)
  const dirProbe = diskEntry(skillDir)
  if (!dirProbe) return null

  if (dirProbe.stat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', `Skill "${skillId}" in ${source} must not be a symlink`)
  }
  if (!dirProbe.stat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} must be a regular directory`)
  }
  const realDir = fs.realpathSync(skillDir)
  if (normalizeForCompare(realDir) !== normalizeForCompare(skillDir)) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} escapes root boundary`)
  }

  const skillMdPath = path.join(realDir, 'SKILL.md')
  const mdProbe = diskEntry(skillMdPath)
  if (!mdProbe) {
    throw createStoreError('INVALID_SKILL_PACKAGE', `Skill "${skillId}" in ${source} is missing SKILL.md`)
  }
  if (mdProbe.stat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', `SKILL.md in "${skillId}" must not be a symlink`)
  }
  if (!mdProbe.stat.isFile()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', `SKILL.md in "${skillId}" must be a regular file`)
  }
  const skillMdReal = fs.realpathSync(skillMdPath)
  if (!isPathInside(realDir, skillMdReal)) {
    throw createStoreError('PATH_ESCAPE', `SKILL.md in "${skillId}" escapes skill directory`)
  }

  const skillBytes = readRegularFile(skillMdReal, mdProbe.id)
  const content = skillBytes.toString('utf8')
  const frontmatter = parseSkillFrontmatter(content)
  const sections = parseMarkdownSections(content)
  const name = frontmatter.name || skillId
  const description = frontmatter.description || ''
  const category = classifySkill(skillId, frontmatter, orcaDigestIds)
  const estimatedMetadataTokens = estimateMetadataTokens(name, description)
  const hasReferences = hasNonEmptyRegularSubdir(realDir, 'references')
  const hasScripts = hasNonEmptyRegularSubdir(realDir, 'scripts')

  const pkg = includePackageHash ? computePackageManifestAndHash(realDir) : null
  const sha256 = sha256Buffer(skillBytes)
  if (pkg && pkg.skillMdSha256 !== sha256) {
    throw createStoreError('SOURCE_CHANGED', 'Skill metadata changed during inspection')
  }

  return {
    skillId,
    name,
    description,
    source,
    category,
    path: skillDir,
    realPath: realDir,
    content,
    sha256,
    packageSha256: pkg?.packageSha256 ?? null,
    fingerprint: pkg && packageFingerprint(pkg),
    legacyFingerprint: pkg && packageFingerprint(pkg, 0),
    directoryId: dirProbe.id,
    rootId: root.id,
    charCount: content.length,
    sectionCount: sections.length,
    hasReferences,
    hasScripts,
    estimatedMetadataTokens,
    upstreamVersion: frontmatter.upstreamVersion,
    upstreamCommit: frontmatter.upstreamCommit,
    updatedAt: Number(mdProbe.stat.mtimeMs)
  }
}

function scanDirectorySkills(rootDir, source, orcaDigestIds) {
  const root = regularDirectory(rootDir)
  if (!root) return []

  const entries = fs.readdirSync(root.dir)
  entries.sort()
  const records = []
  for (const entryName of entries) {
    if (entryName.startsWith('.')) continue
    if (!SKILL_ID_RE.test(entryName)) continue
    try {
      const rec = inspectSkillPackageStrict(entryName, root.dir, source, orcaDigestIds)
      if (rec) records.push(rec)
    } catch {
      // Skip invalid/corrupt individual directories during bulk inventory scan
    }
  }
  return records
}

export function resolveWindowsPowerShellPath(env = process.env) {
  const rawRoot =
    typeof env?.SystemRoot === 'string' && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : typeof env?.SYSTEMROOT === 'string' && env.SYSTEMROOT.trim()
        ? env.SYSTEMROOT.trim()
        : 'C:\\Windows'
  return path.win32.join(rawRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function aliasLinkType(_linkPath) {
  // On Windows, always record and recreate directory aliases as junctions so restore works
  // without Developer Mode / SeCreateSymbolicLinkPrivilege and without spawning PowerShell.
  return process.platform === 'win32' ? 'junction' : 'dir'
}

function findMatchingAliasRecords(skillId, globalSkillReal, aliasDirs, { includeIdentity = false, unsupportedRoots = null } = {}) {
  const matches = []
  const seenRoots = new Set()
  for (let i = 0; i < aliasDirs.length; i += 1) {
    const aliasDir = aliasDirs[i]
    let root = null
    try {
      root = regularDirectory(aliasDir)
    } catch (err) {
      if (err?.code === 'UNSUPPORTED_FILESYSTEM' && unsupportedRoots) {
        const label = formatAliasRootLabel(aliasDir, i)
        if (!unsupportedRoots.some((u) => u.label === label)) {
          unsupportedRoots.push({ label, reason: 'UNSUPPORTED_FILESYSTEM' })
        }
        continue
      }
      throw err
    }
    if (!root || seenRoots.has(root.id)) continue
    seenRoots.add(root.id)
    const candidate = path.join(root.dir, skillId)
    const probe = diskEntry(candidate)
    if (!probe?.stat.isSymbolicLink()) continue
    const targetReal = realpathOrNullOnEnoent(candidate)
    if (!targetReal) continue
    if (normalizeForCompare(targetReal) === normalizeForCompare(globalSkillReal)) {
      matches.push({
        aliasRoot: aliasDir,
        rootId: root.id,
        entryName: skillId,
        linkType: includeIdentity ? aliasLinkType(candidate) : null,
        originalTarget: globalSkillReal,
        rawTarget: includeIdentity ? fs.readlinkSync(candidate) : null,
        linkId: probe.id,
        displayLabel: formatAliasEntryLabel(aliasDir, i, skillId)
      })
    }
  }
  return matches
}

/**
 * Read vault-manifest.json strictly.
 * Returns empty revision-0 manifest ONLY on ENOENT.
 * Throws MANIFEST_CORRUPT if file exists but is unreadable, symlinked, invalid JSON, or invalid schema.
 */
export function readVaultManifest(options = {}) {
  const { vaultDir } = resolveSkillPaths(options)
  const root = regularDirectory(vaultDir)
  if (!root) return { version: 2, revision: 0, archived: Object.create(null) }
  const vaultManifestPath = path.join(root.dir, VAULT_MANIFEST_FILENAME)
  const probe = diskEntry(vaultManifestPath)
  if (!probe) {
    return { version: 2, revision: 0, archived: Object.create(null) }
  }
  if (!probe.stat.isFile()) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest must be a regular file')
  }
  let parsed
  try {
    parsed = JSON.parse(readRegularFile(vaultManifestPath, probe.id).toString('utf8'))
  } catch {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest JSON is corrupted or unreadable')
  }
  if (!isPlainObject(parsed) || ![1, 2].includes(parsed.version) || !isPlainObject(parsed.archived)) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest schema is invalid')
  }
  const revision = parsed.revision === undefined ? 0 : parsed.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest revision field is invalid')
  }
  const archived = Object.create(null)
  for (const key of Object.keys(parsed.archived)) {
    const entry = parsed.archived[key]
    if (!SKILL_ID_RE.test(key) || !isPlainObject(entry) || entry.skillId !== key ||
        !SHA256_RE.test(entry.sha256) || (entry.packageSha256 !== undefined && !SHA256_RE.test(entry.packageSha256)) ||
        (entry.state !== undefined && !['committed', 'pending_cleanup', 'pending_alias_restore', 'restored_cleanup', 'retained_recovery'].includes(entry.state)) ||
        ((entry.fingerprintVersion !== undefined || entry.treeFingerprint !== undefined) &&
          !validFingerprint(entry.fingerprintVersion, entry.treeFingerprint)) ||
        (entry.originalGlobalRootId !== undefined && !DISK_ID_RE.test(entry.originalGlobalRootId)) ||
        (entry.originalGlobalRoot !== undefined && (typeof entry.originalGlobalRoot !== 'string' || !path.isAbsolute(entry.originalGlobalRoot))) ||
        (entry.aliasRecords !== undefined && (!Array.isArray(entry.aliasRecords) ||
          entry.aliasRecords.some((record) => !isPlainObject(record) || record.entryName !== key ||
            typeof record.aliasRoot !== 'string' || !path.isAbsolute(record.aliasRoot) ||
            typeof record.originalTarget !== 'string' || !path.isAbsolute(record.originalTarget) ||
            !['dir', 'junction', 'file'].includes(record.linkType) ||
            (record.rawTarget != null && (typeof record.rawTarget !== 'string' || record.rawTarget.includes('\0'))) ||
            (record.rootId != null && !DISK_ID_RE.test(record.rootId)) ||
            (record.linkId != null && !DISK_ID_RE.test(record.linkId)))))) {
      throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest contains invalid skill entry')
    }
    archived[key] = entry
  }
  return { version: 2, revision, archived }
}

export function loadRoleProfiles(options = {}) {
  const { vaultDir } = resolveSkillPaths(options)
  const merged = Object.create(null)
  for (const [k, v] of Object.entries(DEFAULT_ROLE_PROFILES)) {
    merged[k] = v.slice()
  }
  const root = regularDirectory(vaultDir)
  if (!root) return merged
  const profilesPath = path.join(root.dir, PROFILES_FILENAME)
  const probe = diskEntry(profilesPath)
  if (!probe?.stat.isFile()) return merged
  try {
    const parsed = JSON.parse(readRegularFile(profilesPath, probe.id).toString('utf8'))
    if (isPlainObject(parsed)) {
      for (const [profileName, list] of Object.entries(parsed)) {
        if (!PROFILE_NAME_RE.test(profileName) || profileName !== profileName.trim() || !Array.isArray(list)) continue
        const validIds = []
        for (const id of list) {
          if (typeof id === 'string' && SKILL_ID_RE.test(id)) {
            validIds.push(id)
          }
        }
        merged[profileName] = Array.from(new Set(validIds))
      }
    }
  } catch {
    // Fallback to defaults on malformed profiles.json
  }
  return merged
}

/**
 * Verify <botDir>/skills is a physical direct child regular directory (never symlink/junction).
 */
export function resolveVerifiedBotSkillsDir(botRealDir, { createIfMissing = false } = {}) {
  const botSkillsDir = path.join(botRealDir, 'skills')
  let root = regularDirectory(botSkillsDir)
  if (!root && createIfMissing) {
    fs.mkdirSync(botSkillsDir)
    root = regularDirectory(botSkillsDir)
  }
  if (!root) return { exists: false, dir: botSkillsDir, id: null }
  if (normalizeForCompare(root.dir) !== normalizeForCompare(botSkillsDir)) {
    throw createStoreError('PATH_ESCAPE', 'Bot skills directory physical path does not match bot root')
  }
  return { exists: true, ...root }
}

/**
 * Read <botDir>/skills/.orca-skill-managed.json strictly.
 * Returns empty revision-0 manifest ONLY on ENOENT.
 * Throws MANIFEST_CORRUPT if file exists but is unreadable, symlinked, or invalid JSON/schema.
 */
export function readBotManagedManifest(botDir) {
  const bot = regularDirectory(botDir)
  if (!bot) throw createStoreError('NOT_FOUND', 'Bot directory not found')
  const skillsInfo = resolveVerifiedBotSkillsDir(bot.dir)
  if (!skillsInfo.exists) {
    return { version: 2, revision: 0, profile: null, skills: Object.create(null) }
  }
  const manifestPath = path.join(skillsInfo.dir, MANAGED_MANIFEST_FILENAME)
  const probe = diskEntry(manifestPath)
  if (!probe) {
    return { version: 2, revision: 0, profile: null, skills: Object.create(null) }
  }
  if (!probe.stat.isFile()) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest must be a regular file')
  }
  let parsed
  try {
    parsed = JSON.parse(readRegularFile(manifestPath, probe.id).toString('utf8'))
  } catch {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest JSON is corrupted or unreadable')
  }
  if (!isPlainObject(parsed) || ![1, 2].includes(parsed.version) || !isPlainObject(parsed.skills)) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest schema is invalid')
  }
  const revision = parsed.revision === undefined ? 0 : parsed.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest revision field is invalid')
  }
  const skills = Object.create(null)
  for (const key of Object.keys(parsed.skills)) {
    const entry = parsed.skills[key]
    if (!SKILL_ID_RE.test(key) || !isPlainObject(entry) || entry.skillId !== key ||
        !SHA256_RE.test(entry.sha256) || (entry.packageSha256 !== undefined && !SHA256_RE.test(entry.packageSha256)) ||
        (entry.directoryId !== undefined && !DISK_ID_RE.test(entry.directoryId)) ||
        (entry.fingerprint !== undefined && !SHA256_RE.test(entry.fingerprint)) ||
        (entry.fingerprintVersion !== undefined && !validFingerprint(entry.fingerprintVersion, entry.fingerprint))) {
      throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest contains invalid skill entry')
    }
    skills[key] = entry
  }
  return {
    version: 2,
    revision,
    profile: typeof parsed.profile === 'string' && PROFILE_NAME_RE.test(parsed.profile) ? parsed.profile : null,
    skills,
    ...(typeof parsed.lastTransaction === 'string' && /^[a-f0-9]{32}$/.test(parsed.lastTransaction)
      ? { lastTransaction: parsed.lastTransaction } : {})
  }
}

/**
 * Shared target verification used by BOTH preview and apply/clear before replacing or deleting a managed skill.
 */
function verifyManagedSkillTarget(botSkillsReal, skillId, managedManifest) {
  validateSkillId(skillId, 'skill_id')
  const isRegistered = hasOwn(managedManifest.skills, skillId)
  const destDir = path.join(botSkillsReal, skillId)
  const entry = diskEntry(destDir)
  const observed = entry ? { id: entry.id, changedAt: String(entry.stat.ctimeNs) } : null

  if (!isRegistered) {
    if (entry) {
      return { ok: false, reason: 'manual_skill_conflict', observed }
    }
    return { ok: true, observed }
  }

  if (!entry) return { ok: true, observed }
  const conflict = { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', observed }
  const expected = managedManifest.skills[skillId]
  if (!entry.stat.isDirectory() || (expected.directoryId && expected.directoryId !== entry.id)) return conflict
  try {
    assertDirectory(destDir, entry.id)
    const pkg = computePackageManifestAndHash(destDir)
    const fingerprint = packageFingerprint(pkg)
    observed.fingerprint = fingerprint
    if (pkg.skillMdSha256 !== expected.sha256 ||
        packageFingerprint(pkg, expected.fingerprintVersion ?? 0) !== expected.fingerprint) {
      return conflict
    }
    return { ok: true, observed, previous: { id: entry.id, fingerprint }, packageSha256: pkg.packageSha256 }
  } catch {
    return conflict
  }
}

function scanBotSkillsState(botRealDir) {
  const pending = readBotTransaction(botRealDir)
  let state
  try {
    state = readBotPlanState(botRealDir, pending)
  } catch (err) {
    if (!pending) throw err
    state = { manifest: { revision: 0, profile: null, skills: {} }, skills: { exists: false } }
  }
  const { manifest: managedManifest, skills: skillsInfo } = state

  const disciplineId = 'bots-group-context-discipline'
  let l1Status = 'missing'
  if (pending) l1Status = 'unknown'
  else if (hasOwn(managedManifest.skills, disciplineId)) {
    const target = skillsInfo.exists && verifyManagedSkillTarget(skillsInfo.dir, disciplineId, managedManifest)
    l1Status = target?.ok && target.previous ? 'matched' : 'drifted'
  } else if (skillsInfo.exists && diskEntry(path.join(skillsInfo.dir, disciplineId))) {
    try {
      computePackageManifestAndHash(path.join(skillsInfo.dir, disciplineId))
      l1Status = 'manual_only'
    } catch {
      l1Status = 'unknown'
    }
  }

  const managedSkills = []
  const manualSkills = []

  if (skillsInfo.exists) {
    const entries = fs.readdirSync(skillsInfo.dir)
    entries.sort()
    for (const entryName of entries) {
      if (!SKILL_ID_RE.test(entryName)) continue
      const fullPath = path.join(skillsInfo.dir, entryName)
      const probe = lstatSafe(fullPath)
      if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) continue
      if (hasOwn(managedManifest.skills, entryName)) {
        const meta = managedManifest.skills[entryName]
        managedSkills.push({
          skillId: entryName,
          source: ['vault', 'global'].includes(meta.source) ? meta.source : 'unknown',
          sha256: meta.sha256,
          packageSha256: meta.packageSha256 ?? null,
          profile: typeof meta.profile === 'string' && PROFILE_NAME_RE.test(meta.profile) ? meta.profile : managedManifest.profile,
          projectedAt: Number.isSafeInteger(meta.projectedAt) && meta.projectedAt >= 0 ? meta.projectedAt : 0
        })
      } else {
        manualSkills.push(entryName)
      }
    }
  }

  managedSkills.sort((a, b) => a.skillId.localeCompare(b.skillId))
  manualSkills.sort()

  return {
    revision: managedManifest.revision,
    profile: managedManifest.profile,
    pendingAction: pending?.action ?? null,
    canExitPending: Boolean(pending && !isBotCleanup(pending, managedManifest)),
    retainedSkills: retainedSkillIds(regularDirectory(botRealDir)),
    l1Status,
    registeredManagedCount: Object.keys(managedManifest.skills).length,
    managedSkills,
    manualSkills
  }
}

/**
 * Read-only scan of global skills, vault skills, alias links, and bot projections.
 * Returns sanitized DTOs with logical path labels (zero host absolute paths).
 */
export function scanSkillInventory(options = {}) {
  const paths = resolveSkillPaths(options)
  const unsupportedRoots = []
  const recordUnsupported = (label) => {
    if (!unsupportedRoots.some((item) => item.label === label)) {
      unsupportedRoots.push({ label, reason: 'UNSUPPORTED_FILESYSTEM' })
    }
  }
  let orcaDigestIds = new Set()
  try {
    orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.agents/skills')
    else throw err
  }
  let vaultManifest = { version: 2, revision: 0, archived: Object.create(null) }
  try {
    vaultManifest = readVaultManifest(options)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.orca/skill-vault')
    else throw err
  }
  let profiles = { ...DEFAULT_ROLE_PROFILES }
  try {
    profiles = loadRoleProfiles(options)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.orca/skill-vault')
    else throw err
  }

  let globalRaw = []
  try {
    globalRaw = scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.agents/skills')
    else throw err
  }
  const globalSkills = globalRaw.map((rec) => {
    const aliases = findMatchingAliasRecords(rec.skillId, rec.realPath, paths.aliasDirs, { unsupportedRoots })
    return {
      skillId: rec.skillId,
      name: rec.name,
      description: rec.description,
      source: 'global',
      category: rec.category,
      sha256: rec.sha256,
      charCount: rec.charCount,
      sectionCount: rec.sectionCount,
      hasReferences: rec.hasReferences,
      hasScripts: rec.hasScripts,
      estimatedMetadataTokens: rec.estimatedMetadataTokens,
      aliasCount: aliases.length,
      aliasLabels: aliases.map((a) => a.displayLabel),
      upstreamVersion: rec.upstreamVersion,
      upstreamCommit: rec.upstreamCommit,
      updatedAt: rec.updatedAt
    }
  })

  let vaultRaw = []
  try {
    vaultRaw = scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.orca/skill-vault/skills')
    else throw err
  }
  const vaultSkills = vaultRaw.map((rec) => {
    const manifestEntry = hasOwn(vaultManifest.archived, rec.skillId) ? vaultManifest.archived[rec.skillId] : null
    const rawLinks = Array.isArray(manifestEntry?.aliasRecords) ? manifestEntry.aliasRecords : []
    const labels = rawLinks.map((r, idx) =>
      typeof r?.aliasRoot === 'string'
        ? formatAliasEntryLabel(r.aliasRoot, idx, rec.skillId)
        : `alias[${idx}]/${rec.skillId}`
    )
    return {
      skillId: rec.skillId,
      name: rec.name,
      description: rec.description,
      source: 'vault',
      category: rec.category,
      sha256: rec.sha256,
      charCount: rec.charCount,
      sectionCount: rec.sectionCount,
      hasReferences: rec.hasReferences,
      hasScripts: rec.hasScripts,
      estimatedMetadataTokens: rec.estimatedMetadataTokens,
      recordedAliasCount: labels.length,
      recordedAliasLabels: labels,
      manifestState: !manifestEntry ? 'unmanifested' :
        manifestEntry.state === 'committed' && !manifestEntry.operation && !validFingerprint(manifestEntry.fingerprintVersion, manifestEntry.treeFingerprint)
          ? 'legacy' : manifestEntry.state ?? 'legacy',
      archivedAt: typeof manifestEntry?.archivedAt === 'number' ? manifestEntry.archivedAt : rec.updatedAt,
      upstreamVersion: rec.upstreamVersion,
      upstreamCommit: rec.upstreamCommit,
      updatedAt: rec.updatedAt
    }
  })

  const categoryCounts = {
    'pstack-principle': 0,
    'pstack-workflow': 0,
    'orca-bundled': 0,
    'bot-discipline': 0,
    custom: 0
  }
  let globalEstimatedTokens = 0
  for (const s of globalSkills) {
    categoryCounts[s.category] = (categoryCounts[s.category] ?? 0) + 1
    globalEstimatedTokens += s.estimatedMetadataTokens
  }

  let vaultEstimatedTokens = 0
  for (const s of vaultSkills) {
    vaultEstimatedTokens += s.estimatedMetadataTokens
  }

  const availableSourceIds = new Set([
    ...globalSkills.map((s) => s.skillId),
    ...vaultSkills.map((s) => s.skillId)
  ])
  const bots = []
  let botsRoot = null
  try {
    botsRoot = regularDirectory(paths.botsDir)
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.orca/bots')
    else throw err
  }
  if (botsRoot) {
    const entries = fs.readdirSync(botsRoot.dir)
    entries.sort()
    for (const entryName of entries) {
      if (entryName.startsWith('.')) continue
      const botRoot = path.join(botsRoot.dir, entryName)
      const dirProbe = lstatSafe(botRoot)
      if (!dirProbe.exists || dirProbe.lstat.isSymbolicLink() || !dirProbe.lstat.isDirectory()) continue
      const botReal = fs.realpathSync(botRoot)
      if (normalizeForCompare(botReal) !== normalizeForCompare(botRoot)) continue

      const botJsonPath = path.join(botReal, 'bot.json')
      const bjProbe = lstatSafe(botJsonPath)
      if (!bjProbe.exists || bjProbe.lstat.isSymbolicLink() || !bjProbe.lstat.isFile()) continue

      let botName = entryName
      let botId = null
      try {
        const parsed = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'))
        if (!isPlainObject(parsed)) continue
        if (typeof parsed.name === 'string' && parsed.name.trim()) botName = parsed.name.trim()
        else if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) {
          botName = parsed.displayName.trim()
        }
        if (typeof parsed.id === 'string' && parsed.id.trim()) botId = parsed.id.trim()
      } catch {
        continue
      }

      const state = scanBotSkillsState(botReal)
      const expectedSkills =
        state.profile && hasOwn(profiles, state.profile) ? profiles[state.profile].slice() : []
      const missingSources = expectedSkills.filter((skillId) => !availableSourceIds.has(skillId))
      const profileStatus =
        !state.profile || !hasOwn(profiles, state.profile)
          ? 'unassigned'
          : missingSources.length > 0
            ? 'partial_missing_sources'
            : 'complete'
      bots.push({
        dirName: entryName,
        botName,
        botId,
        profile: state.profile,
        expectedSkills,
        missingSources,
        profileStatus,
        pendingAction: state.pendingAction,
        canExitPending: state.canExitPending,
        retainedSkills: state.retainedSkills,
        l1Status: state.l1Status,
        registeredManagedCount: state.registeredManagedCount,
        manifestRevision: state.revision,
        managedSkills: state.managedSkills,
        manualSkills: state.manualSkills
      })
    }
    bots.sort((a, b) => a.botName.localeCompare(b.botName))
  }

  const globalCount = globalSkills.length
  const healthStatus =
    globalCount <= GLOBAL_SKILLS_HEALTHY_LIMIT
      ? 'healthy'
      : globalCount <= GLOBAL_SKILLS_WARN_LIMIT
        ? 'warning'
        : 'over_limit'

  let retainedVaultSkills = []
  try {
    retainedVaultSkills = retainedSkillIds(regularDirectory(paths.vaultDir))
  } catch (err) {
    if (err?.code === 'UNSUPPORTED_FILESYSTEM') recordUnsupported('~/.orca/skill-vault')
    else throw err
  }

  return {
    paths: {
      globalSkillsLabel: '~/.agents/skills',
      aliasDirLabels: paths.aliasDirs.map((d, idx) => formatAliasRootLabel(d, idx)),
      vaultLabel: '~/.orca/skill-vault',
      botsLabel: '~/.orca/bots'
    },
    unsupportedRoots,
    vaultManifestRevision: vaultManifest.revision,
    retainedVaultSkills,
    pendingVaultOperations: Object.entries(vaultManifest.archived)
      .flatMap(([skillId, entry]) => {
        const operation = entry.operation ? validateVaultOperation(entry.operation) : null
        if (operation) return [{ skillId, action: operation.action, canExit: !isVaultCleanup(operation),
          phase: isVaultCleanup(operation) ? 'cleanup' : operation.version ? 'retry' : 'legacy' }]
        if (entry.state === 'pending_cleanup') return [{ skillId, action: 'archive', phase: 'legacy', canExit: false }]
        if (entry.state === 'pending_alias_restore') return [{ skillId, action: 'restore', phase: 'legacy', canExit: false }]
        return []
      }),
    tokenEstimateNote: '元数据库存估算口径：Math.round(nonCjk / 4 + cjk)（基于 name + description）',
    healthyLimit: GLOBAL_SKILLS_HEALTHY_LIMIT,
    warnLimit: GLOBAL_SKILLS_WARN_LIMIT,
    healthStatus,
    globalCount,
    vaultCount: vaultSkills.length,
    globalEstimatedTokens,
    vaultEstimatedTokens,
    savedEstimatedTokens: vaultEstimatedTokens,
    categoryCounts,
    globalSkills,
    vaultSkills,
    profiles,
    bots,
    refreshedAt: Date.now()
  }
}

function assertExpectedPreconditions(currentRevision, expectedRevision, actualHashes, expectedPackageHashes) {
  if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
    throw createStoreError('PREVIEW_STALE', 'Manifest changed since preview; please preview again')
  }
  if (expectedPackageHashes && isPlainObject(expectedPackageHashes)) {
    for (const [skillId, expectedHash] of Object.entries(expectedPackageHashes)) {
      if (actualHashes[skillId] !== expectedHash) {
        throw createStoreError('PREVIEW_STALE', 'Skill package changed since preview; please preview again')
      }
    }
  }
}

function skillDisplayPath(source, skillId) {
  return (source === 'vault' ? '~/.orca/skill-vault/skills/' : '~/.agents/skills/') + skillId
}

function validateRecordedAlias(skillId, rec, paths, globalRoot, targetId = null) {
  const fallbackLabel = `alias/${skillId}`
  if (!isPlainObject(rec) || rec.entryName !== skillId ||
      typeof rec.aliasRoot !== 'string' || typeof rec.originalTarget !== 'string' ||
      !['dir', 'junction'].includes(rec.linkType)) {
    return { reason: 'alias_record_invalid', displayLabel: fallbackLabel }
  }
  const index = paths.aliasDirs.findIndex((dir) => normalizeForCompare(dir) === normalizeForCompare(rec.aliasRoot))
  if (index < 0) return { reason: 'alias_root_not_configured', displayLabel: fallbackLabel }
  const displayLabel = formatAliasEntryLabel(paths.aliasDirs[index], index, skillId)
  const root = regularDirectory(paths.aliasDirs[index])
  if (!root || (rec.rootId && root.id !== rec.rootId)) {
    return { reason: 'alias_root_changed', displayLabel, rootId: root?.id }
  }
  const linkPath = path.join(root.dir, skillId)
  const target = path.join(globalRoot.dir, skillId)
  const rawTarget = rec.rawTarget ?? target
  const resolvedRaw = path.resolve(root.dir, rawTarget)
  const rawParent = realpathOrNullOnEnoent(path.dirname(resolvedRaw)) ?? path.dirname(resolvedRaw)
  if (normalizeForCompare(rec.originalTarget) !== normalizeForCompare(target) ||
      normalizeForCompare(path.join(rawParent, path.basename(resolvedRaw))) !== normalizeForCompare(target)) {
    return { reason: 'alias_global_root_mismatch', displayLabel, rootId: root.id }
  }
  const occupant = diskEntry(linkPath)
  const staysCorrect = occupant?.stat.isSymbolicLink() && targetId &&
    fs.readlinkSync(linkPath) === rawTarget && aliasLinkType(linkPath) === rec.linkType &&
    realpathOrNullOnEnoent(linkPath) === target && diskEntry(target)?.id === targetId
  return {
    reason: occupant && !staysCorrect ? 'alias_target_exists' : null,
    displayLabel, linkPath, rawTarget, rootId: root.id, occupantId: occupant?.id ?? null,
    alreadyRestored: Boolean(staysCorrect)
  }
}

function describePackage(rec) {
  return { id: rec.directoryId, fingerprint: rec.fingerprint }
}

function isVaultCleanup(operation) {
  return ['cleanup', 'finalizing'].includes(operation?.phase)
}

function validateVaultOperation(operation) {
  const legacy = operation?.version === undefined
  if (!isPlainObject(operation) || !['archive', 'restore'].includes(operation.action) ||
      !(legacy ? ['working', 'finalizing'].includes(operation.phase) :
        operation.version === TRANSACTION_VERSION && ['working', 'retire', 'cleanup'].includes(operation.phase)) ||
      !SHA256_RE.test(operation.fingerprint) ||
      (operation.targetId !== null && !DISK_ID_RE.test(operation.targetId)) ||
      !DISK_ID_RE.test(operation.previous?.id) || !SHA256_RE.test(operation.previous?.fingerprint) ||
      !DISK_ID_RE.test(operation.globalId) || !DISK_ID_RE.test(operation.vaultSkillsId) ||
      !validReservation(operation.workspace, legacy) || !validReservation(operation.backupWorkspace, legacy) ||
      (!legacy && operation.staging !== null && !validReservation(operation.staging))) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault transaction record is invalid')
  }
  return operation
}

function checkArchiveAlias(skillId, alias, paths, globalRoot, previousId) {
  const check = validateRecordedAlias(skillId, alias, paths, globalRoot)
  if (check.reason !== 'alias_target_exists' || check.occupantId !== alias.linkId) return check
  const link = diskEntry(check.linkPath)
  if (link?.stat.isSymbolicLink() && fs.readlinkSync(check.linkPath) === alias.rawTarget &&
      realpathOrNullOnEnoent(check.linkPath) === alias.originalTarget &&
      diskEntry(alias.originalTarget)?.id === previousId) {
    return { ...check, reason: null }
  }
  return check
}

function checkVaultAliases(action, skillId, records, paths, globalRoot, previousId, publishedId) {
  return records.map((alias) => action === 'archive'
    ? checkArchiveAlias(skillId, alias, paths, globalRoot, previousId)
    : validateRecordedAlias(skillId, alias, paths, globalRoot, publishedId))
}

function cleanupRoot(dir) {
  try {
    const entry = diskEntry(dir)
    return entry?.stat.isDirectory() ? regularDirectory(dir) : null
  } catch {
    return null
  }
}

function matchesVaultTree(entry, rec) {
  const fingerprint = entry.fingerprintVersion === 0 ? rec.legacyFingerprint : rec.fingerprint
  return entry.sha256 === rec.sha256 && entry.treeFingerprint === fingerprint
}

function hasTrustedVaultTree(entry) {
  return Boolean(entry && (entry.state ?? 'committed') === 'committed' &&
    (!entry.operation || (entry.operation.action === 'archive' && isVaultCleanup(entry.operation))) &&
    validFingerprint(entry.fingerprintVersion, entry.treeFingerprint))
}

function requireVaultTree(entry, rec) {
  if (!hasTrustedVaultTree(entry)) {
    throw createStoreError('LEGACY_MANIFEST', 'Vault package lacks a verified historical directory tree')
  }
  if (!rec || !matchesVaultTree(entry, rec)) {
    throw createStoreError('RECOVERY_CONFLICT', 'Archived skill tree differs from the registered package')
  }
}

function buildVaultPreview(action, selection, options, checkedVolumes = null) {
  const isArchive = action === 'archive'
  const paths = resolveSkillPaths(options)
  const manifest = readVaultManifest(options)
  let ids
  if (!isArchive && selection === 'all') ids = Object.keys(manifest.archived).sort()
  else if (Array.isArray(selection) && selection.length) {
    ids = [...new Set(selection.map((id) => validateSkillId(id, 'skillIds[]')))]
  } else {
    throw createStoreError('INVALID_PARAMS', 'A non-empty skill selection is required')
  }

  const vaultRoot = regularDirectory(paths.vaultDir)
  const globalRoot = cleanupRoot(paths.globalSkillsDir)
  const vaultSkills = cleanupRoot(paths.vaultSkillsDir)
  const source = isArchive ? 'global' : 'vault'
  const target = isArchive ? 'vault' : 'global'
  const sourceRoot = isArchive ? globalRoot : vaultSkills
  const targetRoot = isArchive ? vaultSkills : globalRoot
  const targetDir = isArchive ? paths.vaultSkillsDir : paths.globalSkillsDir
  const globalPath = globalRoot?.dir ?? paths.globalSkillsDir
  const vaultPath = vaultRoot?.dir ?? paths.vaultDir
  const conflicts = []
  const packageHashes = Object.create(null)
  const planHashes = Object.create(null)
  const plans = []
  const aliases = []

  for (const skillId of ids) {
    const entry = manifest.archived[skillId]
    const operation = entry?.operation ? validateVaultOperation(entry.operation) : null
    const sourceDisplay = skillDisplayPath(source, skillId)
    const destDisplay = skillDisplayPath(target, skillId)
    const fail = (reason, displayPath = sourceDisplay) => conflicts.push({ skillId, reason, displayPath })
    if (operation && operation.action !== action) {
      fail('RECOVERY_PENDING')
      continue
    }
    if (isVaultCleanup(operation)) {
      packageHashes[skillId] = entry.packageSha256
      planHashes[skillId] = sha256Text(JSON.stringify([action, vaultRoot, entry]))
      plans.push({ skillId, entry, operation, cleanupOnly: true, aliasStates: [] })
      continue
    }
    if ((operation && operation.version === undefined) || (!operation && entry && !hasTrustedVaultTree(entry))) {
      fail('LEGACY_MANIFEST')
      continue
    }
    if (isPathInside(globalPath, vaultPath) || isPathInside(vaultPath, globalPath)) {
      fail('PATH_ESCAPE')
      continue
    }
    if ((!globalRoot && diskEntry(paths.globalSkillsDir)) || (!vaultSkills && diskEntry(paths.vaultSkillsDir))) {
      fail('PATH_ESCAPE')
      continue
    }
    if (!isArchive && !entry) {
      fail('not_registered_in_manifest')
      continue
    }

    const dest = path.join(targetRoot?.dir ?? targetDir, skillId)
    const occupant = diskEntry(dest)
    if (operation && (operation.globalId !== globalRoot?.id || operation.vaultSkillsId !== vaultSkills?.id)) {
      fail('RECOVERY_CONFLICT', destDisplay)
      continue
    }
    const previousWorkspace = operation && workspaceSnapshot(sourceRoot, operation.backupWorkspace)
    const oldMoved = operation?.phase === 'retire' && previousWorkspace?.owned &&
      diskEntry(path.join(previousWorkspace.dir, 'old'))?.id === operation.previous.id
    if ((isArchive && !operation && entry) || (occupant && !oldMoved && occupant.id !== operation?.targetId)) {
      fail(isArchive ? 'already_in_vault' : 'already_exists_in_global', destDisplay)
      continue
    }

    try {
      let rec = null
      let recordedAliases = entry?.aliasRecords ?? []
      if (!operation) {
        const digest = readOrcaDigestSkillIds(paths.globalSkillsDir)
        rec = inspectSkillPackageStrict(skillId, sourceRoot?.dir ?? (isArchive ? paths.globalSkillsDir : paths.vaultSkillsDir), source, digest, {
          includePackageHash: true
        })
        if (!rec) {
          fail(`not_found_in_${source}`)
          continue
        }
        if (isArchive) {
          recordedAliases = findMatchingAliasRecords(skillId, rec.realPath, paths.aliasDirs, { includeIdentity: true })
        } else {
          if (!globalRoot || normalizeForCompare(entry.originalGlobalRoot ?? '') !== normalizeForCompare(globalRoot.dir) ||
              entry.originalGlobalRootId !== globalRoot.id) {
            fail('global_root_changed', destDisplay)
            continue
          }
          requireVaultTree(entry, rec)
        }
      }
      const aliasStates = operation?.phase === 'retire' ? [] : checkVaultAliases(
        action, skillId, recordedAliases, paths, globalRoot, operation?.previous.id ?? rec?.directoryId, operation?.targetId
      )
      const blocked = aliasStates.filter((state) => state.reason)
      if (blocked.length) {
        for (const { reason, displayLabel } of blocked) fail(reason, displayLabel)
        continue
      }
      const aliasParents = aliasStates.filter((state) => state.linkPath && (isArchive ? state.occupantId : !state.alreadyRestored))
        .map((state) => path.dirname(state.linkPath))
      const publicSource = path.join(sourceRoot.dir, skillId)
      writableDirectory(paths.vaultDir)
      writableDirectory(path.dirname(paths.vaultLockPath))
      for (const parent of aliasParents) writableDirectory(parent)
      if (!oldMoved) {
        requireSameVolume(publicSource, sourceRoot)
        checkPublishRoots([sourceRoot.dir, targetRoot?.dir ?? targetDir], checkedVolumes)
      }
      for (const state of aliasStates) {
        if (!state.alreadyRestored && (!isArchive || state.occupantId)) {
          aliases.push({ skillId, displayLabel: state.displayLabel })
        }
      }
      packageHashes[skillId] = entry?.packageSha256 ?? rec?.packageSha256
      planHashes[skillId] = sha256Text(JSON.stringify([
        skillId, action, globalRoot, paths.globalSkillsDir, vaultRoot, targetDir, vaultSkills, occupant?.id,
        rec && describePackage(rec), entry, recordedAliases, aliasStates
      ]))
      plans.push({ skillId, rec, entry, operation, cleanupOnly: false, recordedAliases, aliasStates })
    } catch (err) {
      fail(governanceReason(err, 'invalid_skill_package'))
    }
  }
  return { paths, manifest, vaultRoot, vaultSkills, globalRoot, conflicts, packageHashes, planHashes, plans, aliases }
}

function archivePreview(plan) {
  const { manifest, plans, aliases, conflicts, packageHashes, planHashes } = plan
  const toArchive = plans.map(({ skillId, rec, entry, aliasStates, cleanupOnly }) => ({
    skillId,
    cleanupOnly,
    name: rec?.name ?? skillId,
    category: rec?.category ?? 'custom',
    sha256: entry?.sha256 ?? rec.sha256,
    packageSha256: entry?.packageSha256 ?? rec.packageSha256,
    estimatedMetadataTokens: rec?.estimatedMetadataTokens ?? 0,
    aliasLabels: aliasStates.filter((state) => !state.reason && state.occupantId).map((state) => state.displayLabel)
  }))
  return {
    dryRun: true, manifestRevision: manifest.revision, packageHashes, planHashes,
    toArchive, aliasLinksToRemove: aliases, conflicts,
    estimatedSavedTokens: toArchive.reduce((sum, item) => sum + item.estimatedMetadataTokens, 0)
  }
}

export function previewArchiveSkills(skillIds, options = {}) {
  return archivePreview(buildVaultPreview('archive', skillIds, options))
}

export function previewRestoreSkills(skillIdsOrAll, options = {}) {
  const { manifest, plans, aliases, conflicts, packageHashes, planHashes } = buildVaultPreview('restore', skillIdsOrAll, options)
  return {
    dryRun: true, manifestRevision: manifest.revision, packageHashes, planHashes,
    toRestore: plans.map(({ skillId, aliasStates, cleanupOnly }) => ({
      skillId, cleanupOnly, packageSha256: packageHashes[skillId],
      aliasLabels: aliasStates.filter((state) => !state.reason && !state.alreadyRestored).map((state) => state.displayLabel)
    })),
    aliasLinksToRestore: aliases, conflicts
  }
}

function startVaultOperation(action, plan, globalRoot, vaultSkills, manifest, save) {
  const isArchive = action === 'archive'
  const target = isArchive ? vaultSkills : globalRoot
  const source = isArchive ? globalRoot : vaultSkills
  const { skillId, rec, recordedAliases, aliasStates } = plan
  const previous = describePackage(rec)
  const entry = {
    skillId, sha256: rec.sha256, packageSha256: rec.packageSha256,
    fingerprintVersion: TREE_FINGERPRINT_VERSION, treeFingerprint: rec.fingerprint,
    originalGlobalRoot: globalRoot.dir, originalGlobalRootId: globalRoot.id,
    archivedAt: plan.entry?.archivedAt ?? Date.now(),
    aliasRecords: recordedAliases.map(({ displayLabel, ...alias }, index) => ({
      ...alias, rootId: alias.rootId ?? aliasStates[index]?.rootId ?? null
    })),
    state: isArchive ? 'pending_cleanup' : 'pending_alias_restore',
    operation: {
      version: TRANSACTION_VERSION, action, phase: 'working', targetId: null,
      fingerprint: previous.fingerprint, previous, globalId: globalRoot.id, vaultSkillsId: vaultSkills.id,
      workspace: directoryReservation(target), backupWorkspace: directoryReservation(source), staging: null
    }
  }
  manifest.archived[skillId] = entry
  save()
  return entry
}

function commitVaultData(entry, paths, globalRoot, vaultSkills, save, aliasLabels) {
  const { skillId, operation } = entry
  const isArchive = operation.action === 'archive'
  const target = isArchive ? vaultSkills : globalRoot
  const source = isArchive ? globalRoot : vaultSkills
  const dest = path.join(target.dir, skillId)
  const original = path.join(source.dir, skillId)
  assertDirectory(globalRoot.dir, operation.globalId)
  assertDirectory(vaultSkills.dir, operation.vaultSkillsId)

  const backup = reservePrivateDirectory(source, operation.backupWorkspace, save)
  if (operation.phase === 'working') {
    const workspace = reservePrivateDirectory(target, operation.workspace, save)
    preparePackage(original, operation.previous.id, workspace, operation, save)
    verifyRecordedPackage(original, operation.previous.id, operation.previous.fingerprint)
    publishPreparedPackage(target, workspace, operation, dest)

    let pendingAliases = 0
    for (const alias of entry.aliasRecords) {
      try {
        const checked = isArchive
          ? checkArchiveAlias(skillId, alias, paths, globalRoot, operation.previous.id)
          : validateRecordedAlias(skillId, alias, paths, globalRoot, operation.targetId)
        if (checked.reason) throw createStoreError('RECOVERY_CONFLICT', 'Alias destination changed')
        if (isArchive) {
          if (!checked.occupantId) continue
          fs.unlinkSync(checked.linkPath)
        } else {
          if (checked.alreadyRestored) continue
          const linkType = process.platform === 'win32' ? 'junction' : alias.linkType
          fs.symlinkSync(checked.rawTarget, checked.linkPath, linkType)
        }
        aliasLabels.push(checked.displayLabel)
      } catch {
        pendingAliases += 1
      }
    }
    if (pendingAliases) return pendingAliases
    operation.phase = 'retire'
    save()
  }

  if (!diskEntry(path.join(backup.dir, 'old'))) {
    verifyRecordedPackage(dest, operation.targetId, operation.fingerprint)
  }
  movePackageToBackup(original, source, backup, operation.previous)
  entry.state = isArchive ? 'committed' : 'restored_cleanup'
  operation.phase = 'cleanup'
  save()
  return 0
}

function cleanVaultOperation(entry, manifest, globalRoot, vaultRoot, vaultSkills, save) {
  const { skillId, operation } = entry
  const isArchive = operation.action === 'archive'
  const target = isArchive ? vaultSkills : globalRoot
  const source = isArchive ? globalRoot : vaultSkills
  const retainedTarget = cleanWorkspace(target, operation.workspace, [operation.staging])
  const retainedSource = cleanWorkspace(source, operation.backupWorkspace, [{ name: 'old', id: operation.previous.id }])
  if (retainedTarget || retainedSource) retainOperation(vaultRoot, skillId, operation,
    { global: globalRoot?.dir, vaultSkills: vaultSkills?.dir })
  if (isArchive) {
    if (operation.phase === 'finalizing') {
      // The former finalizing phase followed package and alias verification and source retirement.
      entry.fingerprintVersion = 0
      entry.treeFingerprint = operation.fingerprint
    }
    entry.state = 'committed'
    delete entry.operation
  } else {
    delete manifest.archived[skillId]
  }
  save()
  return retainedTarget || retainedSource
}

function applyVaultOperation(action, selection, options) {
  const isArchive = action === 'archive'
  const paths = resolveSkillPaths(options)
  const assertApproved = (preview) => {
    assertExpectedPreconditions(preview.manifest.revision, options.expectedRevision, preview.packageHashes, options.expectedPackageHashes)
    assertExpectedPreconditions(preview.manifest.revision, undefined, preview.planHashes, options.expectedVaultPlans)
  }
  const run = (preview) => {
    assertApproved(preview)
    let { manifest, globalRoot, vaultRoot, vaultSkills } = preview

    const items = []
    const completed = []
    const partial = []
    const errors = []
    const cleanupPending = []
    const aliasLabels = []
    for (const { skillId, reason } of preview.conflicts) {
      if (!items.some((item) => item.skillId === skillId)) items.push({ skillId, status: 'conflict', reason })
    }
    if (preview.plans.some((plan) => !plan.cleanupOnly)) {
      vaultRoot ??= ensureRegularDirectory(paths.vaultDir)
      vaultSkills ??= ensureRegularDirectory(path.join(vaultRoot.dir, 'skills'))
    }

    function save() {
      assertDirectory(vaultRoot.dir, vaultRoot.id)
      manifest.revision += 1
      atomicWriteJson(path.join(vaultRoot.dir, VAULT_MANIFEST_FILENAME), manifest)
    }

    function recordCommit(entry, reason) {
      const { skillId, sha256, packageSha256, archivedAt } = entry
      completed.push(isArchive ? { skillId, sha256, packageSha256, archivedAt }
        : { skillId, sha256, packageSha256, status: 'committed' })
      items.push({ skillId, status: 'committed', ...(reason ? { reason } : {}) })
    }

    for (const plan of preview.plans) {
      const { skillId } = plan
      let pendingAliasCount = 0
      try {
        const entry = plan.operation ? manifest.archived[skillId]
          : startVaultOperation(action, plan, globalRoot, vaultSkills, manifest, save)
        if (!plan.cleanupOnly) {
          pendingAliasCount = commitVaultData(entry, paths, globalRoot, vaultSkills, save, aliasLabels)
          if (pendingAliasCount) throw createStoreError('ALIAS_PENDING', 'One or more aliases require attention')
        }
        const retained = cleanVaultOperation(entry, manifest, globalRoot, vaultRoot, vaultSkills, save)
        recordCommit(entry, retained ? 'UNVERIFIED_SCRATCH_RETAINED' : null)
      } catch (err) {
        manifest = readVaultManifest(options)
        const entry = manifest.archived[skillId]
        const reason = governanceReason(err)
        const displayPath = skillDisplayPath(isArchive ? 'global' : 'vault', skillId)
        errors.push({ skillId, reason, displayPath })
        if (isVaultCleanup(entry?.operation)) {
          cleanupPending.push(skillId)
          recordCommit(entry, 'CLEANUP_PENDING')
        } else if (entry?.operation?.action === action) {
          partial.push({ skillId, sha256: entry.sha256, packageSha256: entry.packageSha256, pendingAliasCount })
          items.push({ skillId, status: 'recoverable_error', reason })
        } else {
          items.push({ skillId, status: 'conflict', reason })
        }
      }
    }
    const common = { dryRun: false, manifestRevision: manifest.revision, items, conflicts: preview.conflicts, cleanupPending }
    return isArchive
      ? { ...common, archived: completed, errors, removedAliasLabels: aliasLabels,
          estimatedSavedTokens: archivePreview(preview).estimatedSavedTokens }
      : { ...common, restored: completed, partial, errors, restoredAliasLabels: aliasLabels }
  }
  const initial = buildVaultPreview(action, selection, options)
  if (!initial.plans.length) return run(initial)
  // Check from the existing filesystem before creating a missing ledger root or lock parent.
  const checkedVolumes = new Set()
  const preflight = buildVaultPreview(action, selection, options, checkedVolumes)
  if (!preflight.plans.length) return run(preflight)
  assertApproved(preflight)
  const parent = ensureRegularDirectory(path.dirname(paths.vaultLockPath))
  return withExclusiveLock(path.join(parent.dir, path.basename(paths.vaultLockPath)),
    () => run(buildVaultPreview(action, selection, options, checkedVolumes)))
}

export function archiveSkills(skillIds, options = {}) {
  return applyVaultOperation('archive', skillIds, options)
}

export function restoreSkills(skillIdsOrAll, options = {}) {
  return applyVaultOperation('restore', skillIdsOrAll, options)
}

function resolveSkillSourceForProjection(skillId, paths) {
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)
  const { archived } = readVaultManifest(paths)
  const entry = archived[skillId]
  const vault = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds, { includePackageHash: true })
  if (entry || vault) {
    requireVaultTree(entry, vault)
    return vault
  }
  return inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds, { includePackageHash: true })
}

export function resolveBotDirSafe(botDirName, paths, expectedBotId = null) {
  const validName = validateBotDirName(botDirName)
  const root = regularDirectory(paths.botsDir)
  if (!root) throw createStoreError('NOT_FOUND', 'Bots directory does not exist')
  const botDir = path.join(root.dir, validName)
  const bot = regularDirectory(botDir)
  if (!bot) throw createStoreError('NOT_FOUND', 'Bot directory not found')
  assertDirectory(botDir, bot.id)

  const botJsonPath = path.join(bot.dir, 'bot.json')
  const metadata = diskEntry(botJsonPath)
  if (!metadata?.stat.isFile()) {
    throw createStoreError('NOT_FOUND', 'Bot directory is missing a regular bot.json file')
  }
  const text = readRegularFile(botJsonPath, metadata.id).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw createStoreError('INVALID_BOT', 'Bot metadata file bot.json is corrupted')
  }
  if (!isPlainObject(parsed)) throw createStoreError('INVALID_BOT', 'Bot metadata must be a JSON object')

  const botId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : null
  if (expectedBotId !== null && botId !== expectedBotId) {
    throw createStoreError('BOT_IDENTITY_MISMATCH', 'Bot directory does not match the selected identity')
  }
  const botName = [parsed.name, parsed.displayName].find((name) => typeof name === 'string' && name.trim()) ?? validName
  return {
    botDirName: validName, botDir: bot.dir, dirId: bot.id, botId, botName,
    identity: sha256Text(JSON.stringify([root, bot, metadata.id, text]))
  }
}

export function resolveUniqueBotDir(paths, botId) {
  const root = regularDirectory(paths.botsDir)
  if (!root) throw createStoreError('NOT_FOUND', 'Bots directory does not exist')
  let found = null
  for (const name of fs.readdirSync(root.dir)) {
    if (name.startsWith('.')) continue
    let match
    try {
      match = resolveBotDirSafe(name, paths, botId)
    } catch (err) {
      if (['INVALID_BOT', 'INVALID_PARAMS', 'NOT_FOUND', 'BOT_IDENTITY_MISMATCH', 'PATH_ESCAPE'].includes(err?.code)) {
        continue
      }
      throw err
    }
    if (found) throw createStoreError('BOT_ID_AMBIGUOUS', 'Several Bot directories have the selected identity')
    found = match
  }
  assertDirectory(root.dir, root.id)
  if (!found) throw createStoreError('BOT_IDENTITY_MISMATCH', 'The selected Bot has no matching directory')
  return found
}

function verifyBotSelection(botDirName, paths, expectedBotId) {
  if (!expectedBotId) return resolveBotDirSafe(botDirName, paths)
  const selected = resolveUniqueBotDir(paths, expectedBotId)
  if (selected.botDirName !== botDirName) {
    throw createStoreError('BOT_IDENTITY_MISMATCH', 'Bot directory changed')
  }
  return selected
}

function readBotTransaction(botDir) {
  const journal = path.join(botDir, BOT_TRANSACTION_FILENAME)
  const file = diskEntry(journal)
  if (!file) return null
  let operation
  try {
    if (file.stat.isFile()) {
      operation = JSON.parse(readRegularFile(journal, file.id).toString('utf8'))
      if (isPlainObject(operation)) delete operation._writeReceipt
    }
  } catch {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot transaction could not be read')
  }
  if (!isPlainObject(operation) || !['projection', 'clear_projection', 'refresh_discipline'].includes(operation.action) ||
      !['add', 'update', 'remove'].includes(operation.kind) ||
      typeof operation.skillId !== 'string' || !SKILL_ID_RE.test(operation.skillId) ||
      !SHA256_RE.test(operation.botIdentity) || !SHA256_RE.test(operation.baseHash) ||
      (operation.commitHash !== null && !SHA256_RE.test(operation.commitHash)) ||
      (operation.skillsId !== null && !DISK_ID_RE.test(operation.skillsId)) ||
      (operation.targetId !== null && !DISK_ID_RE.test(operation.targetId)) ||
      (operation.previous !== null && (!DISK_ID_RE.test(operation.previous?.id) || !SHA256_RE.test(operation.previous?.fingerprint))) ||
      (operation.kind !== 'remove' && (!SHA256_RE.test(operation.fingerprint) ||
        !['global', 'vault'].includes(operation.source) || !SHA256_RE.test(operation.sha256) ||
        !SHA256_RE.test(operation.packageSha256))) ||
      (operation.profileName !== null && (typeof operation.profileName !== 'string' || !PROFILE_NAME_RE.test(operation.profileName)))) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot transaction record is invalid')
  }
  const legacy = operation.version === undefined
  if (!validReservation(operation.workspace, legacy) || (!legacy && (
    operation.version !== TRANSACTION_VERSION || !['working', 'cleanup'].includes(operation.phase) ||
    !DISK_ID_RE.test(operation.botDirId) || !/^[a-f0-9]{32}$/.test(operation.transactionId) ||
    (operation.kind !== 'remove' && (!DISK_ID_RE.test(operation.sourceId) || !DISK_ID_RE.test(operation.sourceRootId))) ||
    (operation.staging !== null && !validReservation(operation.staging)) ||
    (operation.skillsSeed !== null && !validReservation(operation.skillsSeed))))) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot transaction ownership record is invalid')
  }
  return operation
}

function managedManifestHash(manifest) {
  return sha256Text(JSON.stringify(manifest))
}

function isBotCleanup(operation, manifest) {
  return Boolean(operation && (operation.phase === 'cleanup' ||
    (operation.commitHash && operation.commitHash === managedManifestHash(manifest)) ||
    (operation.transactionId && operation.transactionId === manifest.lastTransaction)))
}

function readBotPlanState(botDir, pending) {
  try {
    const skills = resolveVerifiedBotSkillsDir(botDir)
    return { skills, manifest: readBotManagedManifest(botDir) }
  } catch (err) {
    if (pending?.phase !== 'cleanup') throw err
    // A durable commit permits private cleanup even when the public root has changed.
    return {
      skills: { dir: path.join(botDir, 'skills'), id: null, exists: false },
      manifest: { version: 2, revision: pending.committedRevision ?? 0, profile: null, skills: Object.create(null) }
    }
  }
}

function projectionChange(source) {
  const { skillId, sha256, packageSha256 } = source
  return { skillId, source: source.source, sha256, packageSha256 }
}

function selectedProjectionIds(skillIds, profileName, options) {
  if (Array.isArray(skillIds)) return [...new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]')))]
  const profiles = loadRoleProfiles(options)
  if (!profileName || !hasOwn(profiles, profileName)) {
    throw createStoreError('INVALID_PARAMS', 'Either skillIds or a valid profileName is required')
  }
  return profiles[profileName]
}

function inspectProjectionSource(skillId, paths) {
  try {
    return { resolved: resolveSkillSourceForProjection(skillId, paths), reason: null }
  } catch (err) {
    return { resolved: null, reason: governanceReason(err, 'invalid_skill_package') }
  }
}

function observeOperationDirectory(dir, expectedId) {
  const entry = diskEntry(dir)
  if (!entry) return null
  const observed = { id: entry.id, changedAt: String(entry.stat.ctimeNs), fingerprint: null }
  if (!entry.stat.isDirectory() || (expectedId && entry.id !== expectedId)) return observed
  try {
    observed.fingerprint = packageFingerprint(inspectPackageTree(dir))
  } catch (err) {
    observed.fingerprint = governanceReason(err)
  }
  return observed
}

function checkBotStep(bot, skills, skillId, kind, previous, checkedVolumes) {
  writableDirectory(bot.dir)
  writableDirectory(skills.dir)
  if (kind === 'remove' && !previous) return
  if (skills.exists) {
    requireSameVolume(skills.dir, bot)
    const dest = path.join(skills.dir, skillId)
    if (previous && diskEntry(dest)?.id === previous.id) requireSameVolume(dest, bot)
  }
  checkPublishRoots([bot.dir, skills.dir], checkedVolumes)
}

function resolveApprovedBotSource(operation, paths) {
  const source = resolveSkillSourceForProjection(operation.skillId, paths)
  if (source?.source !== operation.source || source?.rootId !== operation.sourceRootId ||
      source?.directoryId !== operation.sourceId || source?.fingerprint !== operation.fingerprint) {
    throw createStoreError('SOURCE_CHANGED', 'Approved projection source changed')
  }
  return source
}

function buildBotPlan(action, botInfo, paths, skillIds, profileName, options) {
  const bot = { dir: botInfo.botDir, id: botInfo.dirId }
  const pending = readBotTransaction(bot.dir)
  const { skills, manifest } = readBotPlanState(bot.dir, pending)
  const cleanupOnly = isBotCleanup(pending, manifest)
  const isClear = action === 'clear_projection'
  const preservedManualSkills = skills.exists ? fs.readdirSync(skills.dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SKILL_ID_RE.test(entry.name) &&
      !hasOwn(manifest.skills, entry.name) && entry.name !== pending?.skillId)
    .map((entry) => entry.name).sort() : []
  const observedManual = preservedManualSkills.map((id) => [id, diskEntry(path.join(skills.dir, id))?.id ?? null])
  const { botId, botName, botDirName } = botInfo
  const preview = {
    dryRun: true, botId, botName, botDirName, profileName,
    manifestRevision: manifest.revision, skillsDirExists: skills.exists,
    packageHashes: Object.create(null), targetHashes: Object.create(null),
    toAdd: [], toUpdate: [], toKeep: [], toRemove: [], missing: [],
    manualConflicts: [], preservedManualSkills, recovery: null
  }
  const steps = []
  const observations = []
  const removal = (skillId) => ({ skillId, displayPath: `skills/${skillId}` })
  const conflict = (skillId, reason) => preview.manualConflicts.push({ ...removal(skillId), reason })

  function recordStep(kind, skillId, previous = null, source = null) {
    try {
      checkBotStep(bot, skills, skillId, kind, previous)
    } catch (err) {
      conflict(skillId, governanceReason(err))
      return
    }
    steps.push({ kind, skillId, previous, source })
    if (kind === 'remove') preview.toRemove.push({ ...removal(skillId), registryOnly: !previous })
    else if (kind === 'add') preview.toAdd.push(projectionChange(source))
    else preview.toUpdate.push(projectionChange(source))
  }

  if (pending) {
    if (pending.action !== action) throw createStoreError('RECOVERY_PENDING', 'A Bot skill transaction must be retried first')
    preview.profileName = pending.profileName
    if (cleanupOnly) {
      preview.recovery = { skillId: pending.skillId, kind: 'cleanup' }
      steps.push({ kind: pending.kind, skillId: pending.skillId })
    } else if (pending.version === undefined) {
      preview.recovery = { skillId: pending.skillId, kind: 'legacy' }
      conflict(pending.skillId, 'LEGACY_MANIFEST')
    } else {
      preview.recovery = { skillId: pending.skillId, kind: pending.kind }
      const workspace = workspaceSnapshot(bot, pending.workspace)
      const dest = path.join(skills.dir, pending.skillId)
      const ownedId = pending.targetId ?? pending.previous?.id
      const occupant = ownedId ? observeOperationDirectory(dest, ownedId) : diskEntry(dest)?.id
      observations.push(occupant, workspace, workspace?.owned && observeOperationDirectory(path.join(workspace.dir, 'old')),
        workspace?.owned && pending.staging && observeOperationDirectory(path.join(workspace.dir, pending.staging.name)))
      try {
        if (pending.kind !== 'remove') resolveApprovedBotSource(pending, paths)
        recordStep(pending.kind, pending.skillId, pending.previous, pending)
      } catch (err) {
        conflict(pending.skillId, governanceReason(err))
      }
    }
  } else {
    const selected = isClear ? [] : selectedProjectionIds(skillIds, profileName, options)
    const wanted = new Set(selected)
    for (const skillId of selected) {
      const { resolved, reason } = inspectProjectionSource(skillId, paths)
      const target = verifyManagedSkillTarget(skills.dir, skillId, manifest)
      observations.push([skillId, resolved && describePackage(resolved), resolved?.source, resolved?.rootId, resolved?.realPath, target.observed, reason])
      if (reason) conflict(skillId, reason)
      else if (!resolved) preview.missing.push(skillId)
      else if (!target.ok) conflict(skillId, target.reason)
      else {
        preview.packageHashes[skillId] = resolved.packageSha256
        if (target.previous) preview.targetHashes[skillId] = target.packageSha256
        if (!target.previous) recordStep('add', skillId, null, resolved)
        else if (target.previous.fingerprint !== resolved.fingerprint ||
                 manifest.skills[skillId].source !== resolved.source) {
          recordStep('update', skillId, target.previous, resolved)
        } else preview.toKeep.push(projectionChange(resolved))
      }
    }
    for (const skillId of Object.keys(manifest.skills).sort()) {
      if (wanted.has(skillId)) continue
      const target = verifyManagedSkillTarget(skills.dir, skillId, manifest)
      observations.push([skillId, target.observed])
      if (!target.ok) conflict(skillId, target.reason)
      else {
        if (target.previous) {
          preview.targetHashes[skillId] = target.packageSha256
          if (isClear) preview.packageHashes[skillId] = target.packageSha256
        }
        recordStep('remove', skillId, target.previous ?? null)
      }
    }
  }

  preview.planHash = sha256Text(JSON.stringify(cleanupOnly ? [action, botInfo.identity, pending] : [
    action, botInfo.identity, skills, manifest,
    skills.exists ? diskEntry(path.join(skills.dir, MANAGED_MANIFEST_FILENAME))?.id : null,
    skillIds, profileName, observations, observedManual, pending, preview
  ]))
  return { bot, paths, skills, manifest, pending, preview, steps, cleanupOnly }
}

function buildProjectionPlan(action, botDirName, skillIds, profileName, options) {
  const paths = resolveSkillPaths(options)
  const bot = verifyBotSelection(botDirName, paths, options.expectedBotId)
  if (profileName !== null && (typeof profileName !== 'string' || !PROFILE_NAME_RE.test(profileName))) {
    throw createStoreError('INVALID_PARAMS', 'Invalid role profile name')
  }
  return { ...buildBotPlan(action, bot, paths, skillIds, profileName, options), botInfo: bot }
}

export function previewBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  return buildProjectionPlan('projection', botDirName, skillIds, profileName, options).preview
}

export function previewClearBotProjection(botDirName, options = {}) {
  return buildProjectionPlan('clear_projection', botDirName, null, null, options).preview
}

function startBotOperation(plan, step, manifest, action, save) {
  const { bot, skills, botInfo, preview } = plan
  const { kind, skillId, previous, source } = step
  const operation = {
    version: TRANSACTION_VERSION, phase: 'working', transactionId: crypto.randomBytes(16).toString('hex'),
    action, kind, skillId, previous, workspace: directoryReservation(bot), staging: null,
    skillsId: skills.id, skillsSeed: null, botIdentity: botInfo.identity, botDirId: bot.id,
    profileName: action === 'projection' ? preview.profileName : manifest.profile,
    baseHash: managedManifestHash(manifest), commitHash: null, targetId: null,
    source: source?.source ?? null, sha256: source?.sha256 ?? null, sourceId: source?.directoryId ?? null,
    sourceRootId: source?.rootId ?? null, packageSha256: source?.packageSha256 ?? null,
    fingerprint: source?.fingerprint ?? null, projectedAt: Date.now()
  }
  save(operation)
  return operation
}

function ensureBotSkills(bot, workspace, operation, save) {
  const target = path.join(bot.dir, 'skills')
  if (!operation.skillsId) {
    if (!operation.skillsSeed) {
      operation.skillsSeed = directoryReservation(workspace)
      save(operation)
    }
    const seed = reservePrivateDirectory(workspace, operation.skillsSeed, () => save(operation))
    if (fs.readdirSync(seed.dir).length !== 0) {
      throw createStoreError('RECOVERY_CONFLICT', 'Private Bot skills reservation is occupied')
    }
    operation.skillsId = seed.id
    save(operation)
  }
  const current = diskEntry(target)
  if (!current && operation.skillsSeed) {
    const seed = reservationPath(workspace, operation.skillsSeed)
    assertDirectory(seed, operation.skillsId)
    if (fs.readdirSync(seed).length !== 0) {
      throw createStoreError('RECOVERY_CONFLICT', 'Private Bot skills reservation changed')
    }
    moveDirectoryNoReplace(seed, target)
  } else if (current && current.id !== operation.skillsId) {
    throw createStoreError('DESTINATION_EXISTS', 'The Bot skills directory is occupied')
  }
  return assertDirectory(target, operation.skillsId)
}

function commitBotData(plan, operation, manifest, save) {
  const { bot, botInfo, paths } = plan
  if (operation.botIdentity !== botInfo.identity || operation.baseHash !== managedManifestHash(manifest)) {
    throw createStoreError('RECOVERY_CONFLICT', 'Bot or managed manifest changed since the transaction')
  }
  const source = operation.kind !== 'remove' ? resolveApprovedBotSource(operation, paths) : null
  const workspace = reservePrivateDirectory(bot, operation.workspace, () => save(operation))
  if (source && !operation.targetId) {
    preparePackage(source.realPath, operation.sourceId, workspace, operation, () => save(operation))
  }
  const skills = ensureBotSkills(bot, workspace, operation, save)
  const dest = path.join(skills.dir, operation.skillId)
  if (operation.previous) movePackageToBackup(dest, skills, workspace, operation.previous)
  const nextSkills = Object.assign(Object.create(null), manifest.skills)
  if (operation.kind === 'remove') delete nextSkills[operation.skillId]
  else {
    publishPreparedPackage(skills, workspace, operation, dest)
    nextSkills[operation.skillId] = {
      skillId: operation.skillId, source: operation.source, sha256: operation.sha256,
      packageSha256: operation.packageSha256, fingerprint: operation.fingerprint,
      fingerprintVersion: TREE_FINGERPRINT_VERSION, directoryId: operation.targetId,
      profile: operation.profileName, projectedAt: operation.projectedAt
    }
  }

  const result = {
    version: 2, revision: manifest.revision + 1,
    profile: operation.action === 'clear_projection' && !Object.keys(nextSkills).length ? null : operation.profileName,
    skills: nextSkills, lastTransaction: operation.transactionId
  }
  operation.commitHash = managedManifestHash(result)
  save(operation)
  assertDirectory(skills.dir, operation.skillsId)
  if (managedManifestHash(readBotManagedManifest(bot.dir)) !== operation.baseHash) {
    throw createStoreError('RECOVERY_CONFLICT', 'Managed manifest changed during the transaction')
  }
  atomicWriteJson(path.join(skills.dir, MANAGED_MANIFEST_FILENAME), result)
  return result
}

function cleanBotOperation(bot, operation, manifest, journalPath, save) {
  assertDirectory(bot.dir, operation.botDirId ?? operation.workspace.parentId)
  if (operation.phase !== 'cleanup') {
    operation.phase = 'cleanup'
    operation.committedRevision = manifest.revision
    save(operation)
  }
  const retained = cleanWorkspace(bot, operation.workspace, [
    operation.staging, operation.skillsSeed, operation.previous && { name: 'old', id: operation.previous.id }
  ])
  if (retained) retainOperation(bot, operation.skillId, operation, { bot: bot.dir })
  assertDirectory(bot.dir, bot.id)
  fs.unlinkSync(journalPath)
  return retained
}

function applyBotPlan(action, botDirName, skillIds, profileName, options) {
  const recheck = (fn) => {
    try {
      return fn()
    } catch (err) {
      if (!options.expectedPlanHash) throw err
      throw createStoreError('PREVIEW_STALE', 'Bot projection plan can no longer be verified')
    }
  }
  const paths = resolveSkillPaths(options)
  const beforeLock = recheck(() => verifyBotSelection(botDirName, paths, options.expectedBotId))
  return withExclusiveLock(path.join(beforeLock.botDir, BOT_MANAGED_LOCK_FILENAME), () => {
    const plan = recheck(() => {
      options.verifyBotActive?.()
      const current = buildProjectionPlan(action, botDirName, skillIds, profileName, options)
      if (current.botInfo.identity !== beforeLock.identity ||
          (options.expectedPlanHash && current.preview.planHash !== options.expectedPlanHash)) {
        throw createStoreError('PREVIEW_STALE', 'Bot projection plan changed since preview')
      }
      return current
    })
    const { bot, preview, steps, pending, cleanupOnly } = plan
    let manifest = plan.manifest
    assertExpectedPreconditions(manifest.revision, options.expectedRevision, preview.packageHashes, options.expectedPackageHashes)

    const journalPath = path.join(bot.dir, BOT_TRANSACTION_FILENAME)
    const save = (operation) => {
      assertDirectory(bot.dir, bot.id)
      atomicWriteJson(journalPath, operation)
    }
    const items = []
    const cleanupPending = []
    const completed = { add: [], update: [], remove: [] }
    const checkedVolumes = new Set()
    let blocked = false
    for (const step of steps) {
      if (blocked) {
        items.push({ skillId: step.skillId, status: 'skipped', reason: 'previous_item_failed' })
        continue
      }
      try {
        assertDirectory(bot.dir, bot.id)
        if (!cleanupOnly) checkBotStep(bot, plan.skills, step.skillId, step.kind, step.previous, checkedVolumes)
        const operation = pending ?? startBotOperation(plan, step, manifest, action, save)
        if (!cleanupOnly) manifest = commitBotData(plan, operation, manifest, save)
        const retained = cleanBotOperation(bot, operation, manifest, journalPath, save)
        if (!cleanupOnly) {
          plan.skills = { dir: path.join(bot.dir, 'skills'), id: operation.skillsId, exists: true }
          completed[step.kind].push(step.skillId)
        }
        items.push({ skillId: step.skillId, status: 'committed',
          ...(retained ? { reason: 'UNVERIFIED_SCRATCH_RETAINED' } : {}) })
      } catch (err) {
        blocked = true
        const operation = readBotTransaction(bot.dir)
        manifest = readBotPlanState(bot.dir, operation).manifest
        if (isBotCleanup(operation, manifest)) {
          cleanupPending.push(step.skillId)
          if (!cleanupOnly) completed[step.kind].push(step.skillId)
          items.push({ skillId: step.skillId, status: 'committed', reason: 'CLEANUP_PENDING' })
        } else {
          items.push({ skillId: step.skillId, status: operation ? 'recoverable_error' : 'conflict', reason: governanceReason(err) })
        }
      }
    }
    if (!steps.length && preview.toKeep.length && manifest.profile !== preview.profileName) {
      assertDirectory(plan.skills.dir, plan.skills.id)
      manifest = { ...manifest, profile: preview.profileName, revision: manifest.revision + 1 }
      atomicWriteJson(path.join(plan.skills.dir, MANAGED_MANIFEST_FILENAME), manifest)
    }
    for (const { skillId, reason } of preview.manualConflicts) items.push({ skillId, status: 'conflict', reason })
    for (const skillId of preview.missing) items.push({ skillId, status: 'skipped', reason: 'not_found' })

    return {
      dryRun: false,
      botId: preview.botId, botName: preview.botName, botDirName: preview.botDirName,
      profileName: preview.profileName, manifestRevision: manifest.revision,
      added: completed.add, updated: completed.update, removed: completed.remove,
      missing: preview.missing, manualConflicts: preview.manualConflicts, items,
      preservedManualSkills: preview.preservedManualSkills, cleanupPending
    }
  })
}

export function applyBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  return applyBotPlan('projection', botDirName, skillIds, profileName, options)
}

export function clearBotProjection(botDirName, options = {}) {
  return applyBotPlan('clear_projection', botDirName, null, null, options)
}

function migrationPreview(skillId, paths, entry) {
  if (!entry || entry.operation || hasTrustedVaultTree(entry) ||
      !['committed', 'retained_recovery'].includes(entry.state ?? 'committed') ||
      !SHA256_RE.test(entry.packageSha256)) {
    throw createStoreError('MIGRATION_SOURCE_UNVERIFIED', 'A registered historical file digest is required for migration')
  }
  const globalRoot = regularDirectory(paths.globalSkillsDir)
  if (!globalRoot || typeof entry.originalGlobalRoot !== 'string' ||
      normalizeForCompare(entry.originalGlobalRoot) !== normalizeForCompare(globalRoot.dir) ||
      (entry.originalGlobalRootId && globalRoot.id !== entry.originalGlobalRootId)) {
    throw createStoreError('MIGRATION_SOURCE_UNVERIFIED', 'The original Global directory is unavailable')
  }
  const digest = new Set()
  let vault
  let trusted
  try {
    vault = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', digest, { includePackageHash: true })
    trusted = inspectSkillPackageStrict(skillId, globalRoot.dir, 'global', digest, { includePackageHash: true })
  } catch (err) {
    if (err?.code === 'PATH_ESCAPE' || err?.code === 'SYMLINK_NOT_ALLOWED' || err?.code === 'INVALID_SKILL_PACKAGE') {
      throw createStoreError('MIGRATION_SOURCE_UNVERIFIED', 'Independent package and historical file digests must agree')
    }
    throw err
  }
  if (!vault || !trusted || vault.directoryId === trusted.directoryId ||
      vault.fingerprint !== trusted.fingerprint || vault.sha256 !== entry.sha256 ||
      vault.packageSha256 !== entry.packageSha256) {
    throw createStoreError('MIGRATION_SOURCE_UNVERIFIED', 'Independent package and historical file digests must agree')
  }
  const tree = computePackageManifestAndHash(vault.realPath)
  for (const relPath of [...tree.directories, ...tree.files.map((file) => file.relPath)]) {
    const archivedEntry = diskEntry(path.join(vault.realPath, relPath))
    const trustedEntry = diskEntry(path.join(trusted.realPath, relPath))
    if (!archivedEntry || !trustedEntry || archivedEntry.id === trustedEntry.id) {
      throw createStoreError('MIGRATION_SOURCE_UNVERIFIED', 'The corroborating package must have independent entries')
    }
  }
  return {
    mode: 'migrate', fingerprint: vault.fingerprint, globalRoot,
    observed: [describePackage(vault), describePackage(trusted), globalRoot.id]
  }
}

function verifiedPrevious(pathname, previous, operation) {
  if (!pathname || !previous || diskEntry(pathname)?.id !== previous.id) return false
  try {
    verifyRecordedPackage(pathname, previous.id, previous.fingerprint,
      operation.version === undefined ? 0 : TREE_FINGERPRINT_VERSION)
    return true
  } catch {
    return false
  }
}

function inspectAbandonment(skillId, operation, originalRoot, backupParent, reservation, mayRestore) {
  const original = originalRoot && path.join(originalRoot.dir, skillId)
  const occupant = original && diskEntry(original)
  const workspace = workspaceSnapshot(backupParent, reservation)
  const backup = workspace?.owned ? path.join(workspace.dir, 'old') : null
  const trustedOriginal = verifiedPrevious(original, operation.previous, operation)
  const trustedBackup = verifiedPrevious(backup, operation.previous, operation)
  let restoreOriginal = Boolean(mayRestore && trustedBackup && originalRoot && !occupant)
  if (restoreOriginal) {
    try {
      requireSameVolume(backup, originalRoot)
      checkPublishRoots([workspace.dir, originalRoot.dir], new Set())
    } catch {
      restoreOriginal = false
    }
  }
  return {
    mode: restoreOriginal ? 'restore_original' : 'release',
    original, originalRoot, backup, workspace, trustedOriginal,
    observed: [originalRoot, occupant?.id ?? null, workspace, trustedOriginal, trustedBackup]
  }
}

function recoverOriginal(plan, operation) {
  if (plan.mode !== 'restore_original') return plan.trustedOriginal
  assertDirectory(plan.originalRoot.dir, plan.originalRoot.id)
  assertDirectory(plan.workspace.dir, plan.workspace.id)
  const version = operation.version === undefined ? 0 : TREE_FINGERPRINT_VERSION
  verifyRecordedPackage(plan.backup, operation.previous.id, operation.previous.fingerprint, version)
  moveDirectoryNoReplace(plan.backup, plan.original)
  verifyRecordedPackage(plan.original, operation.previous.id, operation.previous.fingerprint, version)
  return true
}

function cleanAbandonedWorkspace(parent, operation) {
  try {
    const workspace = workspaceSnapshot(parent, operation.workspace)
    const children = []
    if (workspace?.owned && operation.staging && operation.targetId === operation.staging.id &&
        verifiedPrevious(path.join(workspace.dir, operation.staging.name),
          { id: operation.targetId, fingerprint: operation.fingerprint }, operation)) {
      children.push(operation.staging)
    }
    if (workspace?.owned && operation.skillsSeed?.id) {
      const seed = path.join(workspace.dir, operation.skillsSeed.name)
      const current = diskEntry(seed)
      if (current?.stat.isDirectory() && current.id === operation.skillsSeed.id && !fs.readdirSync(seed).length) {
        children.push(operation.skillsSeed)
      }
    }
    return cleanWorkspace(parent, operation.workspace, children)
  } catch {
    return true
  }
}

function retainAbandonedBackup(parent, reservation) {
  try { return cleanWorkspace(parent, reservation, []) } catch { return true }
}

function maintenanceResult(skillId, subject, mode, observations, reason = null) {
  return {
    skillId, subject, mode, reason,
    planHash: sha256Text(JSON.stringify([skillId, subject, mode, observations, reason]))
  }
}

function checkMaintenanceApproval(preview, expectedPlanHash) {
  if (!expectedPlanHash || preview.planHash !== expectedPlanHash) {
    throw createStoreError('PREVIEW_STALE', 'The maintenance plan changed or was not approved')
  }
  if (preview.reason) throw createStoreError(preview.reason, 'The maintenance plan cannot be executed')
}

function buildVaultMaintenance(skillId, action, options) {
  validateSkillId(skillId)
  const paths = resolveSkillPaths(options)
  const vaultRoot = regularDirectory(paths.vaultDir)
  const manifest = readVaultManifest(options)
  const entry = manifest.archived[skillId]
  const result = (mode, observed, reason) =>
    maintenanceResult(skillId, 'vault', mode, [action, vaultRoot, manifest.revision, entry, observed], reason)
  if (action === 'migrate') {
    try {
      const migration = migrationPreview(skillId, paths, entry)
      return { preview: result(migration.mode, migration.observed), paths, vaultRoot, manifest, entry, migration }
    } catch (err) {
      return { preview: result('migrate', null, governanceReason(err, 'MIGRATION_SOURCE_UNVERIFIED')) }
    }
  }
  const operation = entry?.operation && validateVaultOperation(entry.operation)
  if (!operation || isVaultCleanup(operation)) return { preview: result('release', null, 'NO_PENDING_OPERATION') }
  const globalRoot = cleanupRoot(paths.globalSkillsDir)
  const vaultSkills = cleanupRoot(paths.vaultSkillsDir)
  const global = globalRoot?.id === operation.globalId ? globalRoot : null
  const vault = vaultSkills?.id === operation.vaultSkillsId ? vaultSkills : null
  const isArchive = operation.action === 'archive'
  const originalRoot = isArchive ? global : vault
  const target = isArchive ? vault : global
  const dest = target ? diskEntry(path.join(target.dir, skillId)) : null
  const abandonment = inspectAbandonment(skillId, operation, originalRoot, originalRoot, operation.backupWorkspace, true)
  return {
    preview: result(abandonment.mode, [global, vault, dest?.id, abandonment.observed]),
    paths, vaultRoot, manifest, entry, operation, abandonment, global, vault, dest
  }
}

export function previewVaultMaintenance(skillId, action, options = {}) {
  return buildVaultMaintenance(skillId, action, options).preview
}

export function applyVaultMaintenance(skillId, action, options = {}) {
  const initial = buildVaultMaintenance(skillId, action, options)
  checkMaintenanceApproval(initial.preview, options.expectedPlanHash)
  return withExclusiveLock(initial.paths.vaultLockPath, () => {
    const plan = buildVaultMaintenance(skillId, action, options)
    checkMaintenanceApproval(plan.preview, options.expectedPlanHash)
    const { manifest, vaultRoot, entry, migration } = plan
    assertDirectory(vaultRoot.dir, vaultRoot.id)
    let retained = false
    if (migration) {
      entry.state = 'committed'
      entry.treeFingerprint = migration.fingerprint
      entry.fingerprintVersion = TREE_FINGERPRINT_VERSION
      entry.originalGlobalRootId = migration.globalRoot.id
    } else {
      const { operation, abandonment, global, vault } = plan
      const restored = recoverOriginal(abandonment, operation)
      const isArchive = operation.action === 'archive'
      const source = isArchive ? global : vault
      const target = isArchive ? vault : global
      // Never remove a public package or change aliases while releasing an unfinished operation.
      const targetRetained = cleanAbandonedWorkspace(target, operation)
      const backupRetained = retainAbandonedBackup(source, operation.backupWorkspace)
      retained = targetRetained || backupRetained || Boolean(plan.dest) || !restored
      if (retained) retainOperation(vaultRoot, skillId, operation,
        { global: global?.dir ?? plan.paths.globalSkillsDir, vaultSkills: vault?.dir ?? plan.paths.vaultSkillsDir })
      if (isArchive && !plan.dest && target) delete manifest.archived[skillId]
      else {
        delete entry.operation
        entry.state = !isArchive && restored ? 'committed' : 'retained_recovery'
      }
    }
    manifest.revision += 1
    atomicWriteJson(path.join(vaultRoot.dir, VAULT_MANIFEST_FILENAME), manifest)
    return { skillId, mode: plan.preview.mode, retained }
  })
}

function buildBotRecovery(botDirName, options) {
  const paths = resolveSkillPaths(options)
  const botInfo = verifyBotSelection(botDirName, paths, options.expectedBotId)
  const bot = { dir: botInfo.botDir, id: botInfo.dirId }
  const operation = readBotTransaction(bot.dir)
  const result = (mode, observed, reason) => maintenanceResult(operation?.skillId ?? '', 'bot', mode,
    [botInfo.identity, operation, observed], reason)
  if (!operation || operation.phase === 'cleanup') return { preview: result('release', null, 'NO_PENDING_OPERATION') }
  let manifest
  try {
    manifest = readBotManagedManifest(bot.dir)
  } catch {
    // Without the public manifest, release can preserve every piece of data but cannot restore a backup.
  }
  if (manifest && isBotCleanup(operation, manifest)) return { preview: result('release', null, 'NO_PENDING_OPERATION') }
  const currentSkills = cleanupRoot(path.join(bot.dir, 'skills'))
  const skills = currentSkills?.id === operation.skillsId ? currentSkills : null
  const verifiedBot = bot.id === (operation.botDirId ?? operation.workspace.parentId)
  const mayRestore = verifiedBot && operation.botIdentity === botInfo.identity && manifest &&
    managedManifestHash(manifest) === operation.baseHash
  const abandonment = inspectAbandonment(operation.skillId, operation, skills, verifiedBot ? bot : null, operation.workspace, mayRestore)
  const observed = [manifest && managedManifestHash(manifest), abandonment.observed, verifiedBot]
  return {
    preview: result(abandonment.mode, observed), bot, operation, abandonment, verifiedBot, manifest
  }
}

export function previewBotRecovery(botDirName, options = {}) {
  return buildBotRecovery(botDirName, options).preview
}

export function applyBotRecovery(botDirName, options = {}) {
  const initial = buildBotRecovery(botDirName, options)
  checkMaintenanceApproval(initial.preview, options.expectedPlanHash)
  return withExclusiveLock(path.join(initial.bot.dir, BOT_MANAGED_LOCK_FILENAME), () => {
    options.verifyBotActive?.()
    const plan = buildBotRecovery(botDirName, options)
    checkMaintenanceApproval(plan.preview, options.expectedPlanHash)
    const { bot, operation, abandonment } = plan
    const restored = recoverOriginal(abandonment, operation)
    const unverified = !plan.manifest || managedManifestHash(plan.manifest) !== operation.baseHash ||
      !plan.verifiedBot || (operation.previous && !restored) || Boolean(operation.targetId)
    const retained = cleanAbandonedWorkspace(plan.verifiedBot ? bot : null, operation) || Boolean(unverified)
    if (retained) retainOperation(bot, operation.skillId, operation, { bot: bot.dir })
    assertDirectory(bot.dir, bot.id)
    fs.unlinkSync(path.join(bot.dir, BOT_TRANSACTION_FILENAME))
    return { skillId: operation.skillId, mode: plan.preview.mode, retained }
  })
}

/**
 * Validate reference_path strictly BEFORE any disk access.
 */
export function validateReferencePathInput(rawReferencePath) {
  if (typeof rawReferencePath !== 'string') {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a non-empty string')
  }
  if (rawReferencePath.length === 0 || codePointLength(rawReferencePath) > MAX_REFERENCE_PATH_CHARS) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Field "reference_path" must be between 1 and ${MAX_REFERENCE_PATH_CHARS} characters`
    )
  }
  if (rawReferencePath !== rawReferencePath.trim() || /[\x00-\x1f\x7f\\:]/.test(rawReferencePath)) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a normalized POSIX relative path inside references/')
  }
  if (
    rawReferencePath.startsWith('/') ||
    rawReferencePath.split('/').some((seg) => seg === '' || seg === '..' || seg === '.')
  ) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a relative path without ".", "..", or absolute prefix')
  }
  const relInsideRefs = rawReferencePath.startsWith('references/')
    ? rawReferencePath.slice('references/'.length)
    : rawReferencePath
  if (!relInsideRefs || !relInsideRefs.toLowerCase().endsWith('.md')) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must target a .md file inside references/')
  }
  return relInsideRefs
}

function resolveReferenceFileSafe(skillRealDir, relInsideRefs) {
  const refsRoot = path.join(skillRealDir, 'references')
  const refsProbe = lstatSafe(refsRoot)
  if (!refsProbe.exists) {
    throw createStoreError('REFERENCE_NOT_FOUND', 'Skill has no references/ directory')
  }
  if (refsProbe.lstat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', 'Skill references/ must not be a symlink')
  }
  if (!refsProbe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ must be a regular directory')
  }
  const refsRootReal = fs.realpathSync(refsRoot)
  if (!isPathInside(skillRealDir, refsRootReal)) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ escapes skill directory')
  }

  // Verify every intermediate segment is not a symlink
  const segments = relInsideRefs.split('/')
  let cur = refsRootReal
  let identity
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i])
    const segProbe = diskEntry(cur)
    if (!segProbe) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference file not found: references/${relInsideRefs}`)
    }
    if (segProbe.stat.isSymbolicLink()) {
      throw createStoreError('SYMLINK_NOT_ALLOWED', 'Symlink entries inside references/ are forbidden')
    }
    if (i < segments.length - 1 && !segProbe.stat.isDirectory()) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference path segment is not a directory: references/${relInsideRefs}`)
    }
    if (i === segments.length - 1 && !segProbe.stat.isFile()) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference path is not a regular file: references/${relInsideRefs}`)
    }
    identity = segProbe.id
  }

  const candidateReal = fs.realpathSync(cur)
  if (!isPathInside(refsRootReal, candidateReal)) {
    throw createStoreError('PATH_ESCAPE', 'Reference path escapes references/ directory')
  }

  return {
    filePath: candidateReal,
    identity,
    displayPath: `references/${relInsideRefs}`
  }
}

/**
 * On-demand search across Vault and Global skills (metadata-only, never leaks full SKILL.md body).
 * All parameters are validated strictly BEFORE any disk I/O.
 */
export function searchSkills(params, options = {}) {
  assertPlainObject(params, 'skill_search arguments')
  assertAllowedKeys(params, ['query', 'source', 'category', 'limit', 'offset'], 'skill_search')

  if (typeof params.query !== 'string') {
    const msg = 'Field "query" must be a string.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }
  if (codePointLength(params.query) > MAX_QUERY_CHARS) {
    const msg = `Field "query" exceeds max length of ${MAX_QUERY_CHARS} characters.`
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }
  const query = params.query.trim()
  if (!query) {
    const msg = 'Field "query" must be a non-empty string.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }

  const source = params.source === undefined ? 'all' : params.source
  if (source !== 'all' && source !== 'vault' && source !== 'global') {
    const msg = 'Field "source" must be one of "all", "vault", "global".'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'source', safeMessage: msg })
  }

  let category = null
  if (params.category !== undefined) {
    if (
      typeof params.category !== 'string' ||
      codePointLength(params.category) > MAX_CATEGORY_CHARS ||
      !SKILL_CATEGORIES.has(params.category)
    ) {
      const msg = `Field "category" must be one of: ${Array.from(SKILL_CATEGORIES).join(', ')}.`
      throw createStoreError('INVALID_PARAMS', msg, { field: 'category', safeMessage: msg })
    }
    category = params.category
  }

  const limit = params.limit === undefined ? 5 : assertSafeIntegerRange(params.limit, 'limit', 1, 10)
  const offset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  const paths = resolveSkillPaths(options)
  if (source !== 'global') regularDirectory(paths.vaultDir)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  const candidates = []
  const seenIds = new Set()
  const addRecords = (recs) => {
    for (const rec of recs) {
      if (seenIds.has(rec.skillId)) continue
      seenIds.add(rec.skillId)
      candidates.push(rec)
    }
  }

  if (source === 'all' || source === 'vault') {
    addRecords(scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds))
    const vault = regularDirectory(paths.vaultSkillsDir)
    if (vault) {
      for (const id of fs.readdirSync(vault.dir)) {
        if (SKILL_ID_RE.test(id)) seenIds.add(id)
      }
    }
  }
  if (source === 'all' || source === 'global') {
    addRecords(scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds))
  }

  const tokens = query.split(/\s+/).filter(Boolean)
  const isWildcard = query === '*'
  const scored = []

  for (const rec of candidates) {
    if (category && rec.category !== category) continue

    let score = 0
    let matchReason = ''

    if (isWildcard) {
      score = 10
      matchReason = 'wildcard_all'
    } else if (rec.skillId.toLowerCase() === query.toLowerCase() || rec.name.toLowerCase() === query.toLowerCase()) {
      score = 100
      matchReason = 'exact_name'
    } else if (
      findCaseInsensitiveUtf16Index(rec.skillId, query) >= 0 ||
      findCaseInsensitiveUtf16Index(rec.name, query) >= 0
    ) {
      score = 80
      matchReason = 'name_literal'
    } else if (findCaseInsensitiveUtf16Index(rec.description, query) >= 0) {
      score = 60
      matchReason = 'description_literal'
    } else if (tokens.length > 1) {
      let matchedTokens = 0
      const haystack = `${rec.skillId} ${rec.name} ${rec.description}`
      for (const tok of tokens) {
        if (findCaseInsensitiveUtf16Index(haystack, tok) >= 0) {
          matchedTokens += 1
        }
      }
      if (matchedTokens > 0) {
        score = Math.round((matchedTokens / tokens.length) * 40)
        matchReason = 'token_match'
      }
    }

    if (score > 0) {
      scored.push({ rec, score, matchReason })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.rec.skillId.localeCompare(b.rec.skillId)
  })

  const total = scored.length
  const hits = []
  let bytesUsed = 256
  let truncatedByBudget = false

  for (const { rec, matchReason } of scored.slice(offset, offset + limit)) {
    const summaryName = safeTruncate(String(rec.name || rec.skillId), 128)
    const summaryDesc =
      rec.description.length > 320 ? `${safeTruncate(rec.description, 317)}...` : rec.description
    const hit = {
      skill_id: rec.skillId,
      name: summaryName,
      description: summaryDesc,
      source: rec.source,
      category: rec.category,
      section_count: rec.sectionCount,
      has_references: rec.hasReferences,
      has_scripts: rec.hasScripts,
      estimated_metadata_tokens: rec.estimatedMetadataTokens,
      match_reason: matchReason
    }
    const hitBytes = Buffer.byteLength(JSON.stringify(hit), 'utf8') + 1
    if (hits.length > 0 && bytesUsed + hitBytes > MAX_TOOL_PAYLOAD_BYTES) {
      truncatedByBudget = true
      break
    }
    hits.push(hit)
    bytesUsed += hitBytes
  }

  const hasMore = offset + hits.length < total
  return {
    query,
    source,
    category,
    count: hits.length,
    total,
    offset,
    has_more: hasMore,
    next_offset: hasMore ? offset + hits.length : null,
    truncated: truncatedByBudget || hasMore,
    truncated_by_budget: truncatedByBudget,
    hits
  }
}

/**
 * On-demand sectioned content fetch for Vault or Global skills.
 * Validates ALL params strictly before any disk access, and fails closed on corrupt Vault entries in source='auto'.
 */
export function getSkillContent(params, options = {}) {
  assertPlainObject(params, 'skill_get arguments')
  assertAllowedKeys(
    params,
    ['skill_id', 'source', 'section', 'reference_path', 'offset', 'max_chars'],
    'skill_get'
  )

  const skillId = validateSkillId(params.skill_id, 'skill_id')
  const source = params.source === undefined ? 'auto' : params.source
  if (source !== 'auto' && source !== 'vault' && source !== 'global') {
    const msg = 'Field "source" must be one of "auto", "vault", "global".'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'source', safeMessage: msg })
  }

  const relReferencePath =
    params.reference_path !== undefined ? validateReferencePathInput(params.reference_path) : null

  const maxChars = clampMaxChars(params.max_chars)
  const relOffset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  let sectionQuery = null
  if (params.section !== undefined) {
    if (typeof params.section === 'number') {
      if (!Number.isSafeInteger(params.section) || params.section < 1) {
        const msg = 'Field "section" number must be a positive integer >= 1.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      sectionQuery = { kind: 'index', value: params.section }
    } else if (typeof params.section === 'string') {
      if (codePointLength(params.section) > MAX_QUERY_CHARS) {
        const msg = `Field "section" exceeds max length of ${MAX_QUERY_CHARS} characters.`
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      const trimmed = params.section.trim()
      if (!trimmed) {
        const msg = 'Field "section" string must be non-empty.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      sectionQuery = { kind: 'heading', value: trimmed }
    } else {
      const msg = 'Field "section" must be a positive integer (>= 1) or a non-empty string.'
      throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
    }
  }

  // Disk access begins ONLY after every parameter is validated.
  const paths = resolveSkillPaths(options)
  if (source !== 'global') regularDirectory(paths.vaultDir)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  let rec = null
  if (source === 'vault') {
    rec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds)
  } else if (source === 'global') {
    rec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds)
  } else {
    // Fail-closed: if Vault entry exists but is corrupt/escaping, inspectSkillPackageStrict throws immediately (no silent fallback to global!).
    rec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds)
    if (!rec) {
      rec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds)
    }
  }

  if (!rec) {
    throw createStoreError('SKILL_NOT_FOUND', `Skill not found: ${skillId} (source=${source})`, {
      error_code: 'SKILL_NOT_FOUND',
      skill_id: skillId,
      source
    })
  }

  let content = rec.content
  let displayPath = 'SKILL.md'
  if (relReferencePath !== null) {
    const resolvedRef = resolveReferenceFileSafe(rec.realPath, relReferencePath)
    content = readRegularFile(resolvedRef.filePath, resolvedRef.identity).toString('utf8')
    displayPath = resolvedRef.displayPath
  }

  const sections = parseMarkdownSections(content)

  let targetStart = 0
  let targetEnd = content.length
  let selectedSection = null

  if (sectionQuery) {
    if (sectionQuery.kind === 'index') {
      const found = sections.find((s) => s.index === sectionQuery.value)
      if (!found) {
        throw createStoreError(
          'SECTION_NOT_FOUND',
          `Section ${sectionQuery.value} not found in ${skillId}/${displayPath} (available: 1..${sections.length})`,
          {
            error_code: 'SECTION_NOT_FOUND',
            skill_id: skillId,
            file_path: displayPath,
            section: sectionQuery.value,
            total_sections: sections.length
          }
        )
      }
      selectedSection = found
    } else {
      const found = sections.find(
        (s) => findCaseInsensitiveUtf16Index(String(s.heading || ''), sectionQuery.value) >= 0
      )
      if (!found) {
        throw createStoreError(
          'SECTION_NOT_FOUND',
          `Requested heading section not found in ${skillId}/${displayPath}`,
          {
            error_code: 'SECTION_NOT_FOUND',
            skill_id: skillId,
            file_path: displayPath
          }
        )
      }
      selectedSection = found
    }
    targetStart = selectedSection.start
    targetEnd = selectedSection.end
  }

  const sectionLength = targetEnd - targetStart
  let sliceStart = Math.min(targetEnd, targetStart + relOffset)
  if (
    sliceStart > targetStart &&
    sliceStart < targetEnd &&
    isLowSurrogate(content.charCodeAt(sliceStart)) &&
    isHighSurrogate(content.charCodeAt(sliceStart - 1))
  ) {
    sliceStart += 1
  }

  if (sliceStart < targetEnd) {
    const nextCodePoint = content.codePointAt(sliceStart)
    const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
    if (maxChars < minRequired) {
      throw createStoreError(
        'BUDGET_TOO_SMALL',
        `max_chars=${maxChars} is too small for the next Unicode code point at offset ${sliceStart - targetStart} (requires at least ${minRequired} UTF-16 code units)`,
        {
          error_code: 'BUDGET_TOO_SMALL',
          skill_id: skillId,
          file_path: displayPath,
          offset: sliceStart - targetStart,
          requested_max_chars: maxChars,
          min_required_chars: minRequired
        }
      )
    }
  }

  const sliceEnd = Math.min(targetEnd, sliceStart + maxChars)
  let sliced = safeSliceRange(content, sliceStart, sliceEnd)

  const maxTextBytes = 16 * 1024
  if (Buffer.byteLength(sliced.text, 'utf8') > maxTextBytes) {
    const fitted = truncateUtf8ToBytes(sliced.text, maxTextBytes)
    sliced = { start: sliced.start, end: sliced.start + fitted.length, text: fitted }
  }

  const hasMore = sliced.end < targetEnd
  const nextOffset = hasMore ? sliced.end - targetStart : null
  const truncationNotice = hasMore
    ? `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; max_chars=${maxChars}). Call skill_get with offset=${nextOffset} to continue.`
    : null

  const sectionView = capSectionsForResponse(sections, MAX_SECTIONS_RESPONSE_BYTES)
  const namePreview = safeTruncate(String(rec.name || rec.skillId), 128)
  const descPreview = truncateUtf8ToBytes(String(rec.description || ''), 512)
  const selectedSectionPreview = selectedSection
    ? { ...selectedSection, heading: truncateHeadingPreview(selectedSection.heading) }
    : null
  const availableReferences = listRelativeReferenceFiles(rec.realPath)
    .filter((refPath) => {
      try {
        validateReferencePathInput(refPath)
        return true
      } catch {
        return false
      }
    })
    .slice(0, 30)

  return {
    skill_id: rec.skillId,
    source: rec.source,
    category: rec.category,
    file_path: displayPath,
    name: namePreview,
    description: descPreview,
    text: sliced.text,
    offset: sliced.start - targetStart,
    returned_chars: sliced.text.length,
    total_chars: content.length,
    section_chars: sectionLength,
    selected_section: selectedSectionPreview,
    truncated: hasMore,
    next_offset: nextOffset,
    truncation_notice: truncationNotice,
    sections: sectionView.sections,
    total_sections: sectionView.total_sections,
    sections_truncated: sectionView.sections_truncated,
    references: availableReferences,
    updated_at: rec.updatedAt
  }
}

export const DISCIPLINE_SKILL_ID = 'bots-group-context-discipline'

/**
 * Inspect bundled discipline skill package against Vault / Global and projected Bots.
 */
export function inspectBundledDisciplineSync(bundleSkillDir, options = {}) {
  const paths = resolveSkillPaths(options)
  const bundleDir = path.resolve(bundleSkillDir)
  const bundleManifest = computePackageManifestAndHash(bundleDir)
  const vaultRec = inspectSkillPackageStrict(DISCIPLINE_SKILL_ID, paths.vaultSkillsDir, 'vault', new Set(), { includePackageHash: true })
  const globalRec = inspectSkillPackageStrict(DISCIPLINE_SKILL_ID, paths.globalSkillsDir, 'global', new Set(), { includePackageHash: true })
  const vaultManifest = readVaultManifest(options)

  const targetSource = vaultRec ? 'vault' : globalRec ? 'global' : 'vault'
  const currentSourceSha256 = vaultRec?.sha256 ?? globalRec?.sha256 ?? null
  const currentSourcePackageSha256 = vaultRec?.packageSha256 ?? globalRec?.packageSha256 ?? null
  const vaultNeedsUpdate = !vaultRec || vaultRec.packageSha256 !== bundleManifest.packageSha256

  const outdatedBots = []
  const botsRoot = regularDirectory(paths.botsDir)
  if (botsRoot) {
    for (const entryName of fs.readdirSync(botsRoot.dir).sort()) {
      if (entryName.startsWith('.')) continue
      const botRoot = path.join(botsRoot.dir, entryName)
      const dirProbe = lstatSafe(botRoot)
      if (!dirProbe.exists || dirProbe.lstat.isSymbolicLink() || !dirProbe.lstat.isDirectory()) continue
      const botReal = fs.realpathSync(botRoot)
      if (normalizeForCompare(botReal) !== normalizeForCompare(botRoot)) continue
      const botJsonPath = path.join(botReal, 'bot.json')
      const bjProbe = lstatSafe(botJsonPath)
      if (!bjProbe.exists || bjProbe.lstat.isSymbolicLink() || !bjProbe.lstat.isFile()) continue
      let botName = entryName
      let botId = null
      try {
        const parsed = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'))
        if (!isPlainObject(parsed)) continue
        if (typeof parsed.name === 'string' && parsed.name.trim()) botName = parsed.name.trim()
        else if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) botName = parsed.displayName.trim()
        if (typeof parsed.id === 'string' && parsed.id.trim()) botId = parsed.id.trim()
      } catch {
        continue
      }
      const managed = readBotManagedManifest(botReal)
      const entry = managed.skills?.[DISCIPLINE_SKILL_ID]
      if (!entry) continue
      const currentBotPkgHash = entry.packageSha256 ?? null
      const currentBotSha256 = entry.sha256 ?? null
      if (currentBotPkgHash !== bundleManifest.packageSha256 || currentBotSha256 !== bundleManifest.skillMdSha256) {
        outdatedBots.push({
          dirName: entryName,
          botName,
          botId,
          profile: managed.profile,
          currentSha256: currentBotSha256,
          currentPackageSha256: currentBotPkgHash
        })
      }
    }
  }

  return {
    skillId: DISCIPLINE_SKILL_ID,
    bundledSha256: bundleManifest.skillMdSha256,
    bundledPackageSha256: bundleManifest.packageSha256,
    targetSource,
    vaultPresent: Boolean(vaultRec),
    vaultSha256: vaultRec?.sha256 ?? null,
    vaultPackageSha256: vaultRec?.packageSha256 ?? null,
    currentSourceSha256,
    currentSourcePackageSha256,
    vaultManifestRevision: vaultManifest.revision,
    vaultNeedsUpdate,
    outdatedBots,
    needsRefresh: vaultNeedsUpdate || outdatedBots.length > 0
  }
}

/**
 * Update Vault's bots-group-context-discipline package from the bundled plugin skill using
 * the Vault exclusive lock and two-phase staging + atomic backup/publish transaction.
 */
export function refreshVaultDisciplineSkill(bundleSkillDir, options = {}) {
  const paths = resolveSkillPaths(options)
  const bundleDir = path.resolve(bundleSkillDir)
  const bundleEntry = regularDirectory(bundleDir)
  if (!bundleEntry) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Bundled discipline skill directory is missing')
  }
  const bundleManifest = computePackageManifestAndHash(bundleEntry.dir)
  const bundleFingerprint = packageFingerprint(bundleManifest)
  const lockParent = ensureRegularDirectory(path.dirname(paths.vaultLockPath))

  return withExclusiveLock(path.join(lockParent.dir, path.basename(paths.vaultLockPath)), () => {
    const vaultRoot = ensureRegularDirectory(paths.vaultDir)
    const vaultSkills = ensureRegularDirectory(path.join(vaultRoot.dir, 'skills'))
    checkPublishRoots([vaultSkills.dir], new Set())

    const manifest = readVaultManifest(options)
    if (options.expectedRevision !== undefined && manifest.revision !== options.expectedRevision) {
      throw createStoreError('PREVIEW_STALE', 'Vault manifest revision changed since preview')
    }
    if (options.expectedBundledPackageSha256 && options.expectedBundledPackageSha256 !== bundleManifest.packageSha256) {
      throw createStoreError('PREVIEW_STALE', 'Bundled discipline skill changed since preview')
    }

    const prevRecord = hasOwn(manifest.archived, DISCIPLINE_SKILL_ID) ? manifest.archived[DISCIPLINE_SKILL_ID] : null
    if (
      prevRecord?.operation ||
      (prevRecord?.state && prevRecord.state !== 'committed' && prevRecord.state !== 'retained_recovery')
    ) {
      throw createStoreError('RECOVERY_PENDING', 'Vault discipline skill has a pending transaction that must be recovered first')
    }

    const destDir = path.join(vaultSkills.dir, DISCIPLINE_SKILL_ID)
    const existing = inspectSkillPackageStrict(DISCIPLINE_SKILL_ID, vaultSkills.dir, 'vault', new Set(), { includePackageHash: true })
    if (existing && existing.packageSha256 === bundleManifest.packageSha256) {
      return {
        updated: false,
        manifestRevision: manifest.revision,
        previousSha256: existing.sha256,
        newSha256: bundleManifest.skillMdSha256,
        newPackageSha256: bundleManifest.packageSha256
      }
    }

    const workspace = directoryReservation(vaultSkills)
    const backupWorkspace = directoryReservation(vaultSkills)
    const stagingDir = path.join(vaultSkills.dir, workspace.name)
    const backupDir = path.join(vaultSkills.dir, backupWorkspace.name)
    let stagedCreated = false
    let backupCreated = false
    let movedOldToBackup = false
    let movedNewToDest = false
    let manifestCommitted = false

    try {
      fs.mkdirSync(stagingDir, { mode: 0o700 })
      stagedCreated = true
      copyPackageContents(bundleEntry.dir, stagingDir)
      const verified = computePackageManifestAndHash(stagingDir)
      if (verified.packageSha256 !== bundleManifest.packageSha256 || packageFingerprint(verified) !== bundleFingerprint) {
        throw createStoreError('COPY_VERIFY_FAILED', 'Staged discipline package verification failed')
      }

      if (existing) {
        fs.mkdirSync(backupDir, { mode: 0o700 })
        backupCreated = true
        moveDirectoryNoReplace(destDir, path.join(backupDir, 'old'))
        movedOldToBackup = true
      }

      moveDirectoryNoReplace(stagingDir, destDir)
      stagedCreated = false
      movedNewToDest = true

      const globalRootId = prevRecord?.originalGlobalRootId ?? regularDirectory(paths.globalSkillsDir)?.id
      manifest.archived[DISCIPLINE_SKILL_ID] = {
        skillId: DISCIPLINE_SKILL_ID,
        sha256: bundleManifest.skillMdSha256,
        packageSha256: bundleManifest.packageSha256,
        fingerprintVersion: TREE_FINGERPRINT_VERSION,
        treeFingerprint: bundleFingerprint,
        originalGlobalRoot: prevRecord?.originalGlobalRoot ?? paths.globalSkillsDir,
        ...(globalRootId ? { originalGlobalRootId: globalRootId } : {}),
        archivedAt: prevRecord?.archivedAt ?? Date.now(),
        aliasRecords: Array.isArray(prevRecord?.aliasRecords) ? prevRecord.aliasRecords : [],
        state: 'committed'
      }
      manifest.revision += 1
      atomicWriteJson(path.join(vaultRoot.dir, VAULT_MANIFEST_FILENAME), manifest)
      manifestCommitted = true

      if (backupCreated) {
        makeWritableTree(backupDir)
        fs.rmSync(backupDir, { recursive: true, force: true })
        backupCreated = false
      }

      return {
        updated: true,
        manifestRevision: manifest.revision,
        previousSha256: existing?.sha256 ?? null,
        newSha256: bundleManifest.skillMdSha256,
        newPackageSha256: bundleManifest.packageSha256
      }
    } catch (err) {
      if (!manifestCommitted) {
        if (movedNewToDest) {
          let vacated = false
          try {
            moveDirectoryNoReplace(destDir, stagingDir)
            stagedCreated = true
            vacated = true
          } catch {
            try {
              makeWritableTree(destDir)
              fs.rmSync(destDir, { recursive: true, force: true })
              vacated = !diskEntry(destDir)
            } catch {}
          }
          if (vacated) movedNewToDest = false
        }
        if (movedOldToBackup && !diskEntry(destDir)) {
          try {
            moveDirectoryNoReplace(path.join(backupDir, 'old'), destDir)
            movedOldToBackup = false
          } catch {}
        }
        if (stagedCreated) {
          try { makeWritableTree(stagingDir); fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
        }
        if (backupCreated && !movedOldToBackup) {
          try { makeWritableTree(backupDir); fs.rmSync(backupDir, { recursive: true, force: true }) } catch {}
        }
      }
      throw err
    }
  })
}

/**
 * Atomically refresh ONLY the already-managed bots-group-context-discipline skill on a single Bot.
 * Uses the Bot exclusive lock, transaction journal, and commitBotData so that the Bot's existing
 * profile (including profile: null custom projections), all other managed/manual skills, and SOUL.md
 * remain byte-for-byte untouched.
 */
export function refreshBotDisciplineSkill(botDirName, options = {}) {
  const paths = resolveSkillPaths(options)
  const beforeLock = verifyBotSelection(botDirName, paths, options.expectedBotId)
  return withExclusiveLock(path.join(beforeLock.botDir, BOT_MANAGED_LOCK_FILENAME), () => {
    const botInfo = verifyBotSelection(botDirName, paths, options.expectedBotId)
    if (botInfo.identity !== beforeLock.identity) {
      throw createStoreError('BOT_IDENTITY_MISMATCH', 'Bot directory changed before lock')
    }
    const bot = { dir: botInfo.botDir, id: botInfo.dirId }
    const pending = readBotTransaction(bot.dir)
    const { skills, manifest: initialManifest } = readBotPlanState(bot.dir, pending)
    let manifest = initialManifest
    const journalPath = path.join(bot.dir, BOT_TRANSACTION_FILENAME)
    const save = (operation) => {
      assertDirectory(bot.dir, bot.id)
      atomicWriteJson(journalPath, operation)
    }

    if (pending) {
      if (
        pending.action !== 'refresh_discipline' ||
        pending.skillId !== DISCIPLINE_SKILL_ID ||
        pending.version === undefined
      ) {
        throw createStoreError('RECOVERY_PENDING', 'A Bot skill transaction must be retried first')
      }
      const plan = { bot, skills, botInfo, paths, preview: { profileName: manifest.profile } }
      if (!isBotCleanup(pending, manifest)) {
        resolveApprovedBotSource(pending, paths)
        manifest = commitBotData(plan, pending, manifest, save)
      }
      cleanBotOperation(bot, pending, manifest, journalPath, save)
      const rec = manifest.skills[DISCIPLINE_SKILL_ID]
      return {
        updated: true,
        botId: botInfo.botId,
        botName: botInfo.botName,
        botDirName: botInfo.botDirName,
        profileName: manifest.profile,
        manifestRevision: manifest.revision,
        sha256: rec?.sha256 ?? null,
        packageSha256: rec?.packageSha256 ?? null
      }
    }

    if (!hasOwn(manifest.skills, DISCIPLINE_SKILL_ID)) {
      throw createStoreError('NOT_FOUND', 'Bot does not have a managed discipline skill projection')
    }

    const resolved = resolveSkillSourceForProjection(DISCIPLINE_SKILL_ID, paths)
    if (!resolved) {
      throw createStoreError('SKILL_NOT_FOUND', 'Discipline skill source is missing from Vault and Global')
    }

    const target = verifyManagedSkillTarget(skills.dir, DISCIPLINE_SKILL_ID, manifest)
    if (!target.ok) {
      throw createStoreError(target.reason, 'Managed discipline skill target cannot be overwritten safely')
    }

    if (
      target.previous &&
      target.previous.fingerprint === resolved.fingerprint &&
      manifest.skills[DISCIPLINE_SKILL_ID].source === resolved.source
    ) {
      return {
        updated: false,
        botId: botInfo.botId,
        botName: botInfo.botName,
        botDirName: botInfo.botDirName,
        profileName: manifest.profile,
        manifestRevision: manifest.revision,
        sha256: resolved.sha256,
        packageSha256: resolved.packageSha256
      }
    }

    const kind = target.previous ? 'update' : 'add'
    assertDirectory(bot.dir, bot.id)
    checkBotStep(bot, skills, DISCIPLINE_SKILL_ID, kind, target.previous, new Set())
    const plan = { bot, skills, botInfo, paths, preview: { profileName: manifest.profile } }
    const step = { kind, skillId: DISCIPLINE_SKILL_ID, previous: target.previous, source: resolved }
    const operation = startBotOperation(plan, step, manifest, 'refresh_discipline', save)
    manifest = commitBotData(plan, operation, manifest, save)
    cleanBotOperation(bot, operation, manifest, journalPath, save)

    return {
      updated: true,
      botId: botInfo.botId,
      botName: botInfo.botName,
      botDirName: botInfo.botDirName,
      profileName: manifest.profile,
      manifestRevision: manifest.revision,
      sha256: resolved.sha256,
      packageSha256: resolved.packageSha256
    }
  })
}
