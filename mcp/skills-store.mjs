import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
export const BOT_MANAGED_LOCK_FILENAME = '.managed.lock'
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

function assertPlainObject(value, label = 'arguments') {
  if (!isPlainObject(value)) {
    throw createStoreError('INVALID_PARAMS', `${label} must be a JSON object`)
  }
}

function assertAllowedKeys(obj, allowedKeys, contextName) {
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw createStoreError('INVALID_PARAMS', `Unknown property in ${contextName}`)
    }
  }
}

function assertSafeIntegerRange(value, fieldName, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Field "${fieldName}" must be an integer between ${min} and ${max}`
    )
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

/**
 * Strict slug validation without silent trimming or raw input echoing.
 */
export function validateSkillId(skillId, fieldName = 'skill_id') {
  if (typeof skillId !== 'string' || !SKILL_ID_RE.test(skillId)) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Field "${fieldName}" must be a valid skill slug matching /^[a-z0-9][a-z0-9._-]{0,127}$/`
    )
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
    botDirName.startsWith('.')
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

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

/**
 * Cross-process exclusive file lock with ownerToken verification and dead-PID atomic reclaim.
 */
export function withExclusiveLock(lockFilePath, fn) {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true })
  const ownerToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`
  const payload = JSON.stringify({ pid: process.pid, ownerToken, acquiredAt: Date.now() })
  const deadline = Date.now() + 3000
  let acquired = false

  while (!acquired) {
    try {
      const fd = fs.openSync(lockFilePath, 'wx')
      try {
        fs.writeFileSync(fd, payload, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw createStoreError('LOCK_ERROR', 'Unable to acquire exclusive lock')
      }
      try {
        const raw = fs.readFileSync(lockFilePath, 'utf8')
        const parsed = JSON.parse(raw)
        if (isPlainObject(parsed) && typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
          const reclaimPath = `${lockFilePath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
          try {
            fs.renameSync(lockFilePath, reclaimPath)
            try {
              fs.unlinkSync(reclaimPath)
            } catch {
              // Ignore tombstone cleanup error
            }
            continue
          } catch {
            // Raced by another process; retry
          }
        }
      } catch {
        // Lock file may be mid-write or already released
      }
      if (Date.now() >= deadline) {
        throw createStoreError('LOCK_TIMEOUT', 'Exclusive lock busy; please retry')
      }
      sleepSync(20 + Math.floor(Math.random() * 25))
    }
  }

  try {
    return fn()
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockFilePath, 'utf8'))
      if (isPlainObject(current) && current.ownerToken === ownerToken) {
        fs.unlinkSync(lockFilePath)
      }
    } catch {
      // Already released or replaced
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

function formatAliasRootLabel(aliasDir, idx) {
  const norm = aliasDir.replace(/\\/g, '/').toLowerCase()
  if (norm.endsWith('/.claude/skills')) return '~/.claude/skills'
  if (norm.endsWith('/.gemini/config/skills')) return '~/.gemini/config/skills'
  return `alias[${idx}]`
}

function formatAliasEntryLabel(aliasDir, idx, entryName) {
  return `${formatAliasRootLabel(aliasDir, idx)}/${entryName}`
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
    aliasDirs = [
      path.join(home, '.claude', 'skills'),
      path.join(home, '.gemini', 'config', 'skills')
    ]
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
    vaultLockPath: path.join(vaultDir, VAULT_LOCK_FILENAME),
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
  for (const fileName of ['.orca-skill-digests', '.orca-skill-digests.json']) {
    const filePath = path.join(globalSkillsDir, fileName)
    const probe = lstatSafe(filePath)
    if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isFile()) continue
    try {
      const raw = fs.readFileSync(filePath, 'utf8')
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

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (lstatSafe(tmpPath).exists) fs.unlinkSync(tmpPath)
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
  const probe = lstatSafe(packageDir)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package must be a regular directory')
  }
  const rootReal = fs.realpathSync(packageDir)
  const files = []

  const walk = (curDir, relPrefix) => {
    const entries = fs.readdirSync(curDir)
    entries.sort()
    for (const name of entries) {
      const fullPath = path.join(curDir, name)
      const relPath = relPrefix ? `${relPrefix}/${name}` : name
      const entryLstat = fs.lstatSync(fullPath)
      if (entryLstat.isSymbolicLink()) {
        throw createStoreError('PATH_ESCAPE', 'Symlink entries inside a skill package are forbidden')
      }
      if (entryLstat.isDirectory()) {
        walk(fullPath, relPath)
      } else if (entryLstat.isFile()) {
        const realFile = fs.realpathSync(fullPath)
        if (!isPathInside(rootReal, realFile)) {
          throw createStoreError('PATH_ESCAPE', 'Skill package file escapes physical boundary')
        }
        const buf = fs.readFileSync(realFile)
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

  const skillMdEntry = files.find((f) => f.relPath === 'SKILL.md')
  if (!skillMdEntry) {
    throw createStoreError('INVALID_SKILL_PACKAGE', 'Skill package is missing regular SKILL.md')
  }

  const digestInput = files.map((f) => `${f.relPath}\0${f.sha256}\0${f.size}\n`).join('')
  return {
    packageSha256: sha256Text(digestInput),
    skillMdSha256: skillMdEntry.sha256,
    fileCount: files.length,
    files
  }
}

/**
 * Copy a verified regular-file skill directory without following or copying any symlinks.
 */
function copyDirectoryNoSymlinks(srcRealDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(srcRealDir)
  entries.sort()
  for (const name of entries) {
    const srcChild = path.join(srcRealDir, name)
    const destChild = path.join(destDir, name)
    const entryLstat = fs.lstatSync(srcChild)
    if (entryLstat.isSymbolicLink()) {
      throw createStoreError('PATH_ESCAPE', 'Refusing to copy symlink inside skill package')
    }
    if (entryLstat.isDirectory()) {
      copyDirectoryNoSymlinks(srcChild, destChild)
    } else if (entryLstat.isFile()) {
      fs.copyFileSync(srcChild, destChild)
    } else {
      throw createStoreError('INVALID_SKILL_PACKAGE', 'Refusing to copy non-regular file inside skill package')
    }
  }
}

/**
 * Publish staged directory to destination WITHOUT ever overwriting an existing path.
 */
function publishDirNoOverwrite(stagingDir, destDir) {
  const destProbe = lstatSafe(destDir)
  if (destProbe.exists) {
    throw createStoreError('DESTINATION_EXISTS', 'Target destination already exists')
  }
  try {
    fs.renameSync(stagingDir, destDir)
  } catch (err) {
    if (err?.code === 'EEXIST' || err?.code === 'ENOTEMPTY' || err?.code === 'EPERM' || lstatSafe(destDir).exists) {
      throw createStoreError('DESTINATION_EXISTS', 'Target destination already exists')
    }
    throw createStoreError('IO_ERROR', 'Failed to publish skill directory')
  }
}

function stageCopyVerifiedPackage(srcRealDir, destParentDir, stagingTag) {
  const srcManifest = computePackageManifestAndHash(srcRealDir)
  fs.mkdirSync(destParentDir, { recursive: true })
  const stagingDir = path.join(
    destParentDir,
    `.staging-${stagingTag}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  )
  try {
    copyDirectoryNoSymlinks(srcRealDir, stagingDir)
    const stagedManifest = computePackageManifestAndHash(stagingDir)
    if (stagedManifest.packageSha256 !== srcManifest.packageSha256) {
      throw createStoreError('COPY_VERIFY_FAILED', 'Whole-package SHA-256 verification failed after copy')
    }
    return { stagingDir, manifest: srcManifest }
  } catch (err) {
    try {
      if (lstatSafe(stagingDir).exists) fs.rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // Ignore staging cleanup
    }
    throw err
  }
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
  const rootReal = realpathOrNullOnEnoent(rootDir)
  if (!rootReal) return null

  const skillDir = path.join(rootDir, skillId)
  const dirProbe = lstatSafe(skillDir)
  if (!dirProbe.exists) return null

  if (dirProbe.lstat.isSymbolicLink() || !dirProbe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} must be a regular directory`)
  }
  const realDir = fs.realpathSync(skillDir)
  if (!isPathInside(rootReal, realDir)) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} escapes root boundary`)
  }

  const skillMdPath = path.join(realDir, 'SKILL.md')
  const mdProbe = lstatSafe(skillMdPath)
  if (!mdProbe.exists || mdProbe.lstat.isSymbolicLink() || !mdProbe.lstat.isFile()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', `Skill "${skillId}" in ${source} is missing a regular SKILL.md`)
  }
  const skillMdReal = fs.realpathSync(skillMdPath)
  if (!isPathInside(realDir, skillMdReal)) {
    throw createStoreError('PATH_ESCAPE', `SKILL.md in "${skillId}" escapes skill directory`)
  }

  const content = fs.readFileSync(skillMdReal, 'utf8')
  const frontmatter = parseSkillFrontmatter(content)
  const sections = parseMarkdownSections(content)
  const name = frontmatter.name || skillId
  const description = frontmatter.description || ''
  const category = classifySkill(skillId, frontmatter, orcaDigestIds)
  const estimatedMetadataTokens = estimateMetadataTokens(name, description)
  const hasReferences = hasNonEmptyRegularSubdir(realDir, 'references')
  const hasScripts = hasNonEmptyRegularSubdir(realDir, 'scripts')

  let packageSha256 = null
  if (includePackageHash) {
    packageSha256 = computePackageManifestAndHash(realDir).packageSha256
  }

  return {
    skillId,
    name,
    description,
    source,
    category,
    path: skillDir,
    realPath: realDir,
    skillMdRealPath: skillMdReal,
    sha256: sha256Text(content),
    packageSha256,
    charCount: content.length,
    sectionCount: sections.length,
    hasReferences,
    hasScripts,
    estimatedMetadataTokens,
    upstreamVersion: frontmatter.upstreamVersion,
    upstreamCommit: frontmatter.upstreamCommit,
    updatedAt: Math.floor(mdProbe.lstat.mtimeMs)
  }
}

function scanDirectorySkills(rootDir, source, orcaDigestIds) {
  const rootReal = realpathOrNullOnEnoent(rootDir)
  if (!rootReal) return []

  const entries = fs.readdirSync(rootDir)
  entries.sort()
  const records = []
  for (const entryName of entries) {
    if (entryName.startsWith('.')) continue
    if (!SKILL_ID_RE.test(entryName)) continue
    try {
      const rec = inspectSkillPackageStrict(entryName, rootDir, source, orcaDigestIds)
      if (rec) records.push(rec)
    } catch {
      // Skip invalid/corrupt individual directories during bulk inventory scan
    }
  }
  return records
}

function findMatchingAliasRecords(skillId, globalSkillReal, aliasDirs) {
  const matches = []
  for (let i = 0; i < aliasDirs.length; i += 1) {
    const aliasDir = aliasDirs[i]
    const aliasRootReal = realpathOrNullOnEnoent(aliasDir)
    if (!aliasRootReal) continue
    const candidate = path.join(aliasDir, skillId)
    const probe = lstatSafe(candidate)
    if (!probe.exists || !probe.lstat.isSymbolicLink()) continue
    const targetReal = realpathOrNullOnEnoent(candidate)
    if (!targetReal) continue
    if (normalizeForCompare(targetReal) === normalizeForCompare(globalSkillReal)) {
      matches.push({
        aliasRoot: aliasDir,
        aliasIndex: i,
        entryName: skillId,
        linkType: process.platform === 'win32' ? 'junction' : 'dir',
        originalTarget: globalSkillReal,
        linkPath: candidate,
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
  const { vaultManifestPath } = resolveSkillPaths(options)
  const probe = lstatSafe(vaultManifestPath)
  if (!probe.exists) {
    return { version: 2, revision: 0, archived: {} }
  }
  if (probe.lstat.isSymbolicLink() || !probe.lstat.isFile()) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest must be a regular file')
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(vaultManifestPath, 'utf8'))
  } catch {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest JSON is corrupted or unreadable')
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.archived)) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest schema is invalid')
  }
  const revision = parsed.revision === undefined ? 0 : parsed.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest revision field is invalid')
  }
  const archived = Object.create(null)
  for (const key of Object.keys(parsed.archived)) {
    if (!SKILL_ID_RE.test(key) || !isPlainObject(parsed.archived[key])) {
      throw createStoreError('MANIFEST_CORRUPT', 'Vault manifest contains invalid skill entry')
    }
    archived[key] = parsed.archived[key]
  }
  return { version: 2, revision, archived }
}

export function loadRoleProfiles(options = {}) {
  const { profilesPath } = resolveSkillPaths(options)
  const merged = {}
  for (const [k, v] of Object.entries(DEFAULT_ROLE_PROFILES)) {
    merged[k] = v.slice()
  }
  const probe = lstatSafe(profilesPath)
  if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isFile()) {
    return merged
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(profilesPath, 'utf8'))
    if (isPlainObject(parsed)) {
      for (const [profileName, list] of Object.entries(parsed)) {
        if (typeof profileName !== 'string' || !profileName.trim() || !Array.isArray(list)) continue
        const validIds = []
        for (const id of list) {
          if (typeof id === 'string' && SKILL_ID_RE.test(id)) {
            validIds.push(id)
          }
        }
        merged[profileName.trim()] = Array.from(new Set(validIds))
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
  const probe = lstatSafe(botSkillsDir)
  if (!probe.exists) {
    if (!createIfMissing) {
      return { exists: false, dir: botSkillsDir }
    }
    fs.mkdirSync(botSkillsDir)
    const createdProbe = lstatSafe(botSkillsDir)
    if (!createdProbe.exists || createdProbe.lstat.isSymbolicLink() || !createdProbe.lstat.isDirectory()) {
      throw createStoreError('INVALID_BOT_SKILLS_DIR', 'Bot skills directory could not be verified as a regular directory')
    }
  } else if (probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Bot skills directory must be a regular directory (not a symlink or junction)')
  }

  const skillsReal = fs.realpathSync(botSkillsDir)
  if (normalizeForCompare(skillsReal) !== normalizeForCompare(path.join(botRealDir, 'skills'))) {
    throw createStoreError('PATH_ESCAPE', 'Bot skills directory physical path does not match bot root')
  }
  return { exists: true, dir: skillsReal }
}

/**
 * Read <botDir>/skills/.orca-skill-managed.json strictly.
 * Returns empty revision-0 manifest ONLY on ENOENT.
 * Throws MANIFEST_CORRUPT if file exists but is unreadable, symlinked, or invalid JSON/schema.
 */
export function readBotManagedManifest(botDir) {
  const botReal = fs.realpathSync(botDir)
  const skillsInfo = resolveVerifiedBotSkillsDir(botReal, { createIfMissing: false })
  if (!skillsInfo.exists) {
    return { version: 2, revision: 0, profile: null, skills: Object.create(null) }
  }
  const manifestPath = path.join(skillsInfo.dir, MANAGED_MANIFEST_FILENAME)
  const probe = lstatSafe(manifestPath)
  if (!probe.exists) {
    return { version: 2, revision: 0, profile: null, skills: Object.create(null) }
  }
  if (probe.lstat.isSymbolicLink() || !probe.lstat.isFile()) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest must be a regular file')
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest JSON is corrupted or unreadable')
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.skills)) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest schema is invalid')
  }
  const revision = parsed.revision === undefined ? 0 : parsed.revision
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest revision field is invalid')
  }
  const skills = Object.create(null)
  for (const key of Object.keys(parsed.skills)) {
    if (!SKILL_ID_RE.test(key) || !isPlainObject(parsed.skills[key])) {
      throw createStoreError('MANIFEST_CORRUPT', 'Bot managed manifest contains invalid skill entry')
    }
    skills[key] = parsed.skills[key]
  }
  return {
    version: 2,
    revision,
    profile: typeof parsed.profile === 'string' ? parsed.profile : null,
    skills
  }
}

/**
 * Shared target verification used by BOTH preview and apply/clear before replacing or deleting a managed skill.
 */
function verifyManagedSkillTarget(botSkillsReal, skillId, managedManifest) {
  validateSkillId(skillId, 'skill_id')
  const isRegistered = hasOwn(managedManifest.skills, skillId)
  const destDir = path.join(botSkillsReal, skillId)
  const probe = lstatSafe(destDir)

  if (!isRegistered) {
    if (probe.exists) {
      return { ok: false, reason: 'manual_skill_conflict', exists: true }
    }
    return { ok: true, exists: false, packageSha256: null }
  }

  if (!probe.exists) {
    return { ok: true, exists: false, packageSha256: null }
  }

  if (probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) {
    return { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', exists: true }
  }

  const destReal = fs.realpathSync(destDir)
  if (normalizeForCompare(destReal) !== normalizeForCompare(path.join(botSkillsReal, skillId))) {
    return { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', exists: true }
  }

  const entry = managedManifest.skills[skillId]
  const expectedPkgHash = typeof entry?.packageSha256 === 'string' ? entry.packageSha256 : null
  if (!expectedPkgHash) {
    return { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', exists: true }
  }

  let currentPkg
  try {
    currentPkg = computePackageManifestAndHash(destReal)
  } catch {
    return { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', exists: true }
  }

  if (currentPkg.packageSha256 !== expectedPkgHash) {
    return { ok: false, reason: 'MANUAL_MODIFICATION_CONFLICT', exists: true }
  }

  return { ok: true, exists: true, packageSha256: currentPkg.packageSha256 }
}

function scanBotSkillsState(botRealDir) {
  const managedManifest = readBotManagedManifest(botRealDir)
  const skillsInfo = resolveVerifiedBotSkillsDir(botRealDir, { createIfMissing: false })

  const managedSkills = []
  const manualSkills = []

  if (skillsInfo.exists) {
    const entries = fs.readdirSync(skillsInfo.dir)
    entries.sort()
    for (const entryName of entries) {
      if (entryName.startsWith('.')) continue
      const fullPath = path.join(skillsInfo.dir, entryName)
      const probe = lstatSafe(fullPath)
      if (!probe.exists || probe.lstat.isSymbolicLink() || !probe.lstat.isDirectory()) continue
      if (hasOwn(managedManifest.skills, entryName)) {
        const meta = managedManifest.skills[entryName]
        managedSkills.push({
          skillId: entryName,
          source: typeof meta?.source === 'string' ? meta.source : 'unknown',
          sha256: typeof meta?.sha256 === 'string' ? meta.sha256 : null,
          packageSha256: typeof meta?.packageSha256 === 'string' ? meta.packageSha256 : null,
          profile: typeof meta?.profile === 'string' ? meta.profile : managedManifest.profile,
          projectedAt: typeof meta?.projectedAt === 'number' ? meta.projectedAt : 0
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
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)
  const vaultManifest = readVaultManifest(options)
  const profiles = loadRoleProfiles(options)

  const globalRaw = scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds)
  const globalSkills = globalRaw.map((rec) => {
    const aliases = findMatchingAliasRecords(rec.skillId, rec.realPath, paths.aliasDirs)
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

  const vaultRaw = scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds)
  const vaultSkills = vaultRaw.map((rec) => {
    const manifestEntry = hasOwn(vaultManifest.archived, rec.skillId) ? vaultManifest.archived[rec.skillId] : null
    const rawLinks = Array.isArray(manifestEntry?.aliasRecords) ? manifestEntry.aliasRecords : []
    const labels = rawLinks.map((r, idx) =>
      typeof r?.aliasRoot === 'string' && typeof r?.entryName === 'string'
        ? formatAliasEntryLabel(r.aliasRoot, idx, r.entryName)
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
      manifestState: typeof manifestEntry?.state === 'string' ? manifestEntry.state : 'unmanifested',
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

  const bots = []
  const botsRootReal = realpathOrNullOnEnoent(paths.botsDir)
  if (botsRootReal) {
    const entries = fs.readdirSync(paths.botsDir)
    entries.sort()
    for (const entryName of entries) {
      if (entryName.startsWith('.')) continue
      const botRoot = path.join(paths.botsDir, entryName)
      const dirProbe = lstatSafe(botRoot)
      if (!dirProbe.exists || dirProbe.lstat.isSymbolicLink() || !dirProbe.lstat.isDirectory()) continue
      const botReal = fs.realpathSync(botRoot)
      if (!isPathInside(botsRootReal, botReal)) continue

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
      bots.push({
        dirName: entryName,
        botName,
        botId,
        profile: state.profile,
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

  return {
    paths: {
      globalSkillsLabel: '~/.agents/skills',
      aliasDirLabels: paths.aliasDirs.map((d, idx) => formatAliasRootLabel(d, idx)),
      vaultLabel: '~/.orca/skill-vault',
      botsLabel: '~/.orca/bots'
    },
    vaultManifestRevision: vaultManifest.revision,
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

function removeSymlinkOrJunction(linkPath) {
  const probe = lstatSafe(linkPath)
  if (!probe.exists || !probe.lstat.isSymbolicLink()) {
    throw createStoreError('CONFLICT', 'Refusing to unlink non-symlink alias entry')
  }
  try {
    fs.unlinkSync(linkPath)
  } catch (err) {
    if (process.platform === 'win32') {
      fs.rmdirSync(linkPath)
    } else {
      throw err
    }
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

export function previewArchiveSkills(skillIds, options = {}) {
  if (!Array.isArray(skillIds) || skillIds.length === 0) {
    throw createStoreError('INVALID_PARAMS', 'Field "skillIds" must be a non-empty array of skill IDs')
  }
  const uniqueIds = Array.from(new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]'))))
  const paths = resolveSkillPaths(options)
  const manifest = readVaultManifest(options)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  const toArchive = []
  const aliasLinksToRemove = []
  const conflicts = []
  const packageHashes = {}
  let estimatedSavedTokens = 0

  for (const skillId of uniqueIds) {
    const destDir = path.join(paths.vaultSkillsDir, skillId)
    const destProbe = lstatSafe(destDir)
    if (destProbe.exists) {
      conflicts.push({ skillId, reason: 'already_in_vault', displayPath: `~/.orca/skill-vault/skills/${skillId}` })
      continue
    }

    let rec
    try {
      rec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds, {
        includePackageHash: true
      })
    } catch (err) {
      conflicts.push({
        skillId,
        reason: err?.code === 'PATH_ESCAPE' ? 'escaping_or_symlink_global_skill' : 'invalid_skill_package',
        displayPath: `~/.agents/skills/${skillId}`
      })
      continue
    }

    if (!rec) {
      conflicts.push({ skillId, reason: 'not_found_in_global', displayPath: `~/.agents/skills/${skillId}` })
      continue
    }

    const aliases = findMatchingAliasRecords(skillId, rec.realPath, paths.aliasDirs)
    for (const a of aliases) {
      aliasLinksToRemove.push({ skillId, displayLabel: a.displayLabel })
    }
    estimatedSavedTokens += rec.estimatedMetadataTokens
    packageHashes[skillId] = rec.packageSha256
    toArchive.push({
      skillId,
      name: rec.name,
      category: rec.category,
      sha256: rec.sha256,
      packageSha256: rec.packageSha256,
      estimatedMetadataTokens: rec.estimatedMetadataTokens,
      aliasLabels: aliases.map((a) => a.displayLabel)
    })
  }

  return {
    dryRun: true,
    manifestRevision: manifest.revision,
    packageHashes,
    toArchive,
    aliasLinksToRemove,
    conflicts,
    estimatedSavedTokens
  }
}

export function archiveSkills(skillIds, options = {}) {
  const paths = resolveSkillPaths(options)
  return withExclusiveLock(paths.vaultLockPath, () => {
    const manifest = readVaultManifest(options)
    const preview = previewArchiveSkills(skillIds, options)
    assertExpectedPreconditions(
      manifest.revision,
      options.expectedRevision,
      preview.packageHashes,
      options.expectedPackageHashes
    )

    const archived = []
    const removedAliasLabels = []
    const items = []
    const conflicts = preview.conflicts.slice()

    for (const c of preview.conflicts) {
      items.push({ skillId: c.skillId, status: 'conflict', reason: c.reason })
    }

    if (preview.toArchive.length > 0) {
      fs.mkdirSync(paths.vaultSkillsDir, { recursive: true })
    }

    const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

    for (const item of preview.toArchive) {
      let rec
      try {
        rec = inspectSkillPackageStrict(item.skillId, paths.globalSkillsDir, 'global', orcaDigestIds, {
          includePackageHash: true
        })
      } catch (err) {
        const reason = err?.code || 'invalid_skill_package'
        conflicts.push({ skillId: item.skillId, reason, displayPath: `~/.agents/skills/${item.skillId}` })
        items.push({ skillId: item.skillId, status: 'conflict', reason })
        continue
      }
      if (!rec) {
        conflicts.push({
          skillId: item.skillId,
          reason: 'not_found_in_global',
          displayPath: `~/.agents/skills/${item.skillId}`
        })
        items.push({ skillId: item.skillId, status: 'skipped', reason: 'not_found_in_global' })
        continue
      }

      const aliasRecords = findMatchingAliasRecords(item.skillId, rec.realPath, paths.aliasDirs)
      const destVaultPath = path.join(paths.vaultSkillsDir, item.skillId)

      let staged
      try {
        staged = stageCopyVerifiedPackage(rec.realPath, paths.vaultSkillsDir, item.skillId)
        publishDirNoOverwrite(staged.stagingDir, destVaultPath)
      } catch (err) {
        if (staged?.stagingDir && lstatSafe(staged.stagingDir).exists) {
          fs.rmSync(staged.stagingDir, { recursive: true, force: true })
        }
        const reason = err?.code === 'DESTINATION_EXISTS' ? 'already_in_vault' : err?.code || 'archive_failed'
        conflicts.push({ skillId: item.skillId, reason, displayPath: `~/.orca/skill-vault/skills/${item.skillId}` })
        items.push({ skillId: item.skillId, status: 'conflict', reason })
        continue
      }

      const archivedAt = Date.now()
      // Phase 1: write pending_cleanup manifest entry atomically BEFORE mutating global/aliases
      manifest.revision += 1
      manifest.archived[item.skillId] = {
        skillId: item.skillId,
        sha256: staged.manifest.skillMdSha256,
        packageSha256: staged.manifest.packageSha256,
        fileCount: staged.manifest.fileCount,
        originalGlobalRoot: fs.realpathSync(paths.globalSkillsDir),
        aliasRecords: aliasRecords.map((a) => ({
          aliasRoot: a.aliasRoot,
          entryName: a.entryName,
          linkType: a.linkType,
          originalTarget: a.originalTarget
        })),
        state: 'pending_cleanup',
        archivedAt
      }
      atomicWriteJson(paths.vaultManifestPath, manifest)

      // Phase 2: remove verified alias links and global original dir
      let cleanupError = null
      for (const a of aliasRecords) {
        try {
          const probe = lstatSafe(a.linkPath)
          const targetReal = probe.exists && probe.lstat.isSymbolicLink() ? realpathOrNullOnEnoent(a.linkPath) : null
          if (targetReal && normalizeForCompare(targetReal) === normalizeForCompare(rec.realPath)) {
            removeSymlinkOrJunction(a.linkPath)
            removedAliasLabels.push(a.displayLabel)
          }
        } catch {
          cleanupError = 'alias_cleanup_failed'
        }
      }

      try {
        fs.rmSync(rec.path, { recursive: true, force: false })
      } catch {
        cleanupError = 'global_cleanup_failed'
      }

      // Phase 3: update manifest to committed (or retain pending_cleanup on recoverable error)
      manifest.revision += 1
      if (!cleanupError) {
        manifest.archived[item.skillId].state = 'committed'
        atomicWriteJson(paths.vaultManifestPath, manifest)
        archived.push({
          skillId: item.skillId,
          sha256: staged.manifest.skillMdSha256,
          packageSha256: staged.manifest.packageSha256,
          archivedAt
        })
        items.push({ skillId: item.skillId, status: 'committed' })
      } else {
        atomicWriteJson(paths.vaultManifestPath, manifest)
        conflicts.push({
          skillId: item.skillId,
          reason: cleanupError,
          displayPath: `~/.agents/skills/${item.skillId}`
        })
        items.push({ skillId: item.skillId, status: 'recoverable_error', reason: cleanupError })
      }
    }

    return {
      dryRun: false,
      manifestRevision: manifest.revision,
      archived,
      removedAliasLabels,
      items,
      conflicts,
      estimatedSavedTokens: preview.estimatedSavedTokens
    }
  })
}

function validateRecordedAliasForRestore(skillId, rec, paths, globalRootForCompare) {
  if (
    !isPlainObject(rec) ||
    typeof rec.aliasRoot !== 'string' ||
    typeof rec.entryName !== 'string' ||
    typeof rec.originalTarget !== 'string'
  ) {
    return { ok: false, reason: 'alias_record_invalid', displayLabel: `alias/${skillId}` }
  }
  if (!SKILL_ID_RE.test(rec.entryName) || rec.entryName !== skillId) {
    return { ok: false, reason: 'alias_entry_invalid', displayLabel: `alias/${skillId}` }
  }
  const linkType = rec.linkType === 'junction' || rec.linkType === 'dir' || rec.linkType === 'file' ? rec.linkType : 'dir'

  // Check aliasRoot belongs to currently configured aliasDirs
  let matchedAliasIdx = -1
  let matchedAliasRoot = null
  for (let i = 0; i < paths.aliasDirs.length; i += 1) {
    if (normalizeForCompare(paths.aliasDirs[i]) === normalizeForCompare(rec.aliasRoot)) {
      matchedAliasIdx = i
      matchedAliasRoot = paths.aliasDirs[i]
      break
    }
  }
  if (matchedAliasIdx === -1 || !matchedAliasRoot) {
    return { ok: false, reason: 'alias_root_not_configured', displayLabel: `unconfigured-alias/${skillId}` }
  }

  const displayLabel = formatAliasEntryLabel(matchedAliasRoot, matchedAliasIdx, rec.entryName)

  // Verify recorded original global root matches current globalSkillsDir
  if (normalizeForCompare(path.dirname(rec.originalTarget)) !== normalizeForCompare(globalRootForCompare)) {
    return { ok: false, reason: 'alias_global_root_mismatch', displayLabel }
  }

  const linkPath = path.join(matchedAliasRoot, rec.entryName)
  const linkProbe = lstatSafe(linkPath)
  if (linkProbe.exists) {
    return { ok: false, reason: 'alias_target_exists', displayLabel }
  }

  return {
    ok: true,
    aliasRoot: matchedAliasRoot,
    entryName: rec.entryName,
    linkType,
    linkPath,
    displayLabel
  }
}

export function previewRestoreSkills(skillIdsOrAll, options = {}) {
  const paths = resolveSkillPaths(options)
  const manifest = readVaultManifest(options)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  let targetIds
  if (skillIdsOrAll === 'all') {
    // 'all' ONLY restores entries explicitly registered in vault-manifest.json
    targetIds = Object.keys(manifest.archived).sort()
  } else if (Array.isArray(skillIdsOrAll) && skillIdsOrAll.length > 0) {
    targetIds = Array.from(new Set(skillIdsOrAll.map((id) => validateSkillId(id, 'skillIds[]'))))
  } else {
    throw createStoreError('INVALID_PARAMS', 'Field "skillIds" must be "all" or a non-empty array of skill IDs')
  }

  const globalRootForCompare = realpathOrNullOnEnoent(paths.globalSkillsDir) ?? paths.globalSkillsDir
  const toRestore = []
  const aliasLinksToRestore = []
  const conflicts = []
  const packageHashes = {}

  for (const skillId of targetIds) {
    if (!hasOwn(manifest.archived, skillId)) {
      conflicts.push({
        skillId,
        reason: 'not_registered_in_manifest',
        displayPath: `~/.orca/skill-vault/skills/${skillId}`
      })
      continue
    }

    const manifestEntry = manifest.archived[skillId]
    let rec
    try {
      rec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds, {
        includePackageHash: true
      })
    } catch (err) {
      conflicts.push({
        skillId,
        reason: err?.code || 'invalid_skill_package',
        displayPath: `~/.orca/skill-vault/skills/${skillId}`
      })
      continue
    }
    if (!rec) {
      conflicts.push({
        skillId,
        reason: 'not_found_in_vault',
        displayPath: `~/.orca/skill-vault/skills/${skillId}`
      })
      continue
    }

    const destGlobalPath = path.join(paths.globalSkillsDir, skillId)
    const destProbe = lstatSafe(destGlobalPath)
    const isPendingAliasRetry = manifestEntry.state === 'pending_alias_restore'

    if (destProbe.exists && !isPendingAliasRetry) {
      conflicts.push({
        skillId,
        reason: 'already_exists_in_global',
        displayPath: `~/.agents/skills/${skillId}`
      })
      continue
    }

    const rawRecords = Array.isArray(manifestEntry.pendingAliasLinks)
      ? manifestEntry.pendingAliasLinks
      : Array.isArray(manifestEntry.aliasRecords)
        ? manifestEntry.aliasRecords
        : []

    const validAliasLabels = []
    for (const rawRec of rawRecords) {
      const checked = validateRecordedAliasForRestore(skillId, rawRec, paths, globalRootForCompare)
      if (!checked.ok) {
        conflicts.push({ skillId, reason: checked.reason, displayPath: checked.displayLabel })
      } else {
        validAliasLabels.push(checked.displayLabel)
        aliasLinksToRestore.push({ skillId, displayLabel: checked.displayLabel })
      }
    }

    packageHashes[skillId] = rec.packageSha256
    toRestore.push({
      skillId,
      packageSha256: rec.packageSha256,
      aliasLabels: validAliasLabels
    })
  }

  return {
    dryRun: true,
    manifestRevision: manifest.revision,
    packageHashes,
    toRestore,
    aliasLinksToRestore,
    conflicts
  }
}

export function restoreSkills(skillIdsOrAll, options = {}) {
  const paths = resolveSkillPaths(options)
  return withExclusiveLock(paths.vaultLockPath, () => {
    const manifest = readVaultManifest(options)
    const preview = previewRestoreSkills(skillIdsOrAll, options)
    assertExpectedPreconditions(
      manifest.revision,
      options.expectedRevision,
      preview.packageHashes,
      options.expectedPackageHashes
    )

    const restored = []
    const restoredAliasLabels = []
    const items = []
    const conflicts = preview.conflicts.slice()

    for (const c of preview.conflicts) {
      if (!preview.toRestore.some((r) => r.skillId === c.skillId)) {
        items.push({ skillId: c.skillId, status: 'conflict', reason: c.reason })
      }
    }

    if (preview.toRestore.length > 0) {
      fs.mkdirSync(paths.globalSkillsDir, { recursive: true })
    }

    const globalRootReal = realpathOrNullOnEnoent(paths.globalSkillsDir) ?? paths.globalSkillsDir
    const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

    for (const item of preview.toRestore) {
      const manifestEntry = manifest.archived[item.skillId]
      if (!manifestEntry) {
        items.push({ skillId: item.skillId, status: 'skipped', reason: 'not_registered_in_manifest' })
        continue
      }

      let rec
      try {
        rec = inspectSkillPackageStrict(item.skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds, {
          includePackageHash: true
        })
      } catch (err) {
        const reason = err?.code || 'invalid_skill_package'
        conflicts.push({
          skillId: item.skillId,
          reason,
          displayPath: `~/.orca/skill-vault/skills/${item.skillId}`
        })
        items.push({ skillId: item.skillId, status: 'conflict', reason })
        continue
      }
      if (!rec) {
        items.push({ skillId: item.skillId, status: 'skipped', reason: 'not_found_in_vault' })
        continue
      }

      const destGlobalPath = path.join(paths.globalSkillsDir, item.skillId)
      const isPendingAliasRetry = manifestEntry.state === 'pending_alias_restore'
      let verifiedSkillMdSha = rec.sha256
      let verifiedPackageSha = rec.packageSha256

      if (!isPendingAliasRetry || !lstatSafe(destGlobalPath).exists) {
        let staged
        try {
          staged = stageCopyVerifiedPackage(rec.realPath, paths.globalSkillsDir, item.skillId)
          publishDirNoOverwrite(staged.stagingDir, destGlobalPath)
          verifiedSkillMdSha = staged.manifest.skillMdSha256
          verifiedPackageSha = staged.manifest.packageSha256
        } catch (err) {
          if (staged?.stagingDir && lstatSafe(staged.stagingDir).exists) {
            fs.rmSync(staged.stagingDir, { recursive: true, force: true })
          }
          const reason = err?.code === 'DESTINATION_EXISTS' ? 'already_exists_in_global' : err?.code || 'restore_failed'
          conflicts.push({ skillId: item.skillId, reason, displayPath: `~/.agents/skills/${item.skillId}` })
          items.push({ skillId: item.skillId, status: 'conflict', reason })
          continue
        }
      }

      const rawRecords = Array.isArray(manifestEntry.pendingAliasLinks)
        ? manifestEntry.pendingAliasLinks
        : Array.isArray(manifestEntry.aliasRecords)
          ? manifestEntry.aliasRecords
          : []

      const failedAliasRecords = []
      for (const rawRec of rawRecords) {
        const checked = validateRecordedAliasForRestore(item.skillId, rawRec, paths, globalRootReal)
        if (!checked.ok) {
          failedAliasRecords.push(rawRec)
          continue
        }
        try {
          fs.mkdirSync(path.dirname(checked.linkPath), { recursive: true })
          const targetGlobalReal = fs.realpathSync(destGlobalPath)
          const symType = checked.linkType === 'junction' && process.platform === 'win32' ? 'junction' : 'dir'
          fs.symlinkSync(targetGlobalReal, checked.linkPath, symType)
          restoredAliasLabels.push(checked.displayLabel)
        } catch {
          failedAliasRecords.push(rawRec)
          conflicts.push({
            skillId: item.skillId,
            reason: 'alias_restore_failed',
            displayPath: checked.displayLabel
          })
        }
      }

      manifest.revision += 1
      if (failedAliasRecords.length > 0) {
        // Recoverable partial state: KEEP vault copy & pending alias metadata so nothing is lost!
        manifest.archived[item.skillId] = {
          ...manifestEntry,
          state: 'pending_alias_restore',
          pendingAliasLinks: failedAliasRecords
        }
        atomicWriteJson(paths.vaultManifestPath, manifest)
        restored.push({
          skillId: item.skillId,
          sha256: verifiedSkillMdSha,
          packageSha256: verifiedPackageSha,
          status: 'recoverable_error'
        })
        items.push({
          skillId: item.skillId,
          status: 'recoverable_error',
          reason: 'pending_alias_restore'
        })
      } else {
        fs.rmSync(rec.path, { recursive: true, force: false })
        delete manifest.archived[item.skillId]
        atomicWriteJson(paths.vaultManifestPath, manifest)
        restored.push({
          skillId: item.skillId,
          sha256: verifiedSkillMdSha,
          packageSha256: verifiedPackageSha,
          status: 'committed'
        })
        items.push({ skillId: item.skillId, status: 'committed' })
      }
    }

    return {
      dryRun: false,
      manifestRevision: manifest.revision,
      restored,
      restoredAliasLabels,
      items,
      conflicts
    }
  })
}

function resolveSkillSourceForProjection(skillId, paths) {
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)
  // Fail-closed: if vault entry exists but is corrupt/escaping, do NOT silently fall back to global!
  const vaultRec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds, {
    includePackageHash: true
  })
  if (vaultRec) {
    return {
      source: 'vault',
      realPath: vaultRec.realPath,
      sha256: vaultRec.sha256,
      packageSha256: vaultRec.packageSha256
    }
  }
  const globalRec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds, {
    includePackageHash: true
  })
  if (globalRec) {
    return {
      source: 'global',
      realPath: globalRec.realPath,
      sha256: globalRec.sha256,
      packageSha256: globalRec.packageSha256
    }
  }
  return null
}

/**
 * Strictly verify a bot directory:
 * - <botDir> is a regular directory inside <botsDir> (no symlink/junction)
 * - <botDir>/bot.json is a regular file containing a JSON object
 * - if expectedBotId is provided, bot.json.id MUST strictly equal expectedBotId
 */
export function resolveBotDirSafe(botDirName, paths, expectedBotId = null) {
  const validName = validateBotDirName(botDirName)
  const botsRootReal = realpathOrNullOnEnoent(paths.botsDir)
  if (!botsRootReal) {
    throw createStoreError('NOT_FOUND', 'Bots directory does not exist')
  }
  const botDir = path.join(paths.botsDir, validName)
  const dirProbe = lstatSafe(botDir)
  if (!dirProbe.exists) {
    throw createStoreError('NOT_FOUND', 'Bot directory not found')
  }
  if (dirProbe.lstat.isSymbolicLink() || !dirProbe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Bot directory must be a regular directory')
  }
  const botReal = fs.realpathSync(botDir)
  if (normalizeForCompare(botReal) !== normalizeForCompare(path.join(botsRootReal, validName))) {
    throw createStoreError('PATH_ESCAPE', 'Bot directory escapes bots root')
  }

  const botJsonPath = path.join(botReal, 'bot.json')
  const bjProbe = lstatSafe(botJsonPath)
  if (!bjProbe.exists || bjProbe.lstat.isSymbolicLink() || !bjProbe.lstat.isFile()) {
    throw createStoreError('NOT_FOUND', 'Bot directory is missing a regular bot.json file')
  }

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'))
  } catch {
    throw createStoreError('INVALID_BOT', 'Bot metadata file bot.json is corrupted')
  }
  if (!isPlainObject(parsed)) {
    throw createStoreError('INVALID_BOT', 'Bot metadata file bot.json must be a JSON object')
  }

  const diskBotId = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : null
  if (expectedBotId !== null && diskBotId !== expectedBotId) {
    throw createStoreError('BOT_IDENTITY_MISMATCH', 'Bot directory bot.json id does not match live active bot id')
  }

  const botName =
    typeof parsed.name === 'string' && parsed.name.trim()
      ? parsed.name.trim()
      : typeof parsed.displayName === 'string' && parsed.displayName.trim()
        ? parsed.displayName.trim()
        : validName

  return { botDirName: validName, botDir: botReal, botId: diskBotId, botName }
}

export function previewBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  const paths = resolveSkillPaths(options)
  const botInfo = resolveBotDirSafe(botDirName, paths, options.expectedBotId ?? null)

  let targetSkillIds
  if (Array.isArray(skillIds)) {
    targetSkillIds = Array.from(new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]'))))
  } else if (typeof profileName === 'string' && profileName.trim()) {
    const profiles = loadRoleProfiles(options)
    const tpl = hasOwn(profiles, profileName.trim()) ? profiles[profileName.trim()] : null
    if (!tpl) {
      throw createStoreError('INVALID_PARAMS', 'Unknown role profile')
    }
    targetSkillIds = tpl.slice()
  } else {
    throw createStoreError('INVALID_PARAMS', 'Either skillIds array or valid profileName must be provided')
  }

  const targetSet = new Set(targetSkillIds)
  const managedManifest = readBotManagedManifest(botInfo.botDir)
  const skillsInfo = resolveVerifiedBotSkillsDir(botInfo.botDir, { createIfMissing: false })

  const toAdd = []
  const toUpdate = []
  const toKeep = []
  const toRemove = []
  const missing = []
  const manualConflicts = []
  const packageHashes = {}

  for (const skillId of targetSkillIds) {
    let resolved
    try {
      resolved = resolveSkillSourceForProjection(skillId, paths)
    } catch (err) {
      manualConflicts.push({
        skillId,
        reason: err?.code || 'invalid_skill_package',
        displayPath: `skills/${skillId}`
      })
      continue
    }
    if (!resolved) {
      missing.push(skillId)
      continue
    }

    if (!skillsInfo.exists) {
      packageHashes[skillId] = resolved.packageSha256
      toAdd.push({
        skillId,
        source: resolved.source,
        sha256: resolved.sha256,
        packageSha256: resolved.packageSha256
      })
      continue
    }

    const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, skillId, managedManifest)
    if (!targetCheck.ok) {
      manualConflicts.push({
        skillId,
        reason: targetCheck.reason,
        displayPath: `skills/${skillId}`
      })
      continue
    }

    packageHashes[skillId] = resolved.packageSha256

    if (!targetCheck.exists) {
      toAdd.push({
        skillId,
        source: resolved.source,
        sha256: resolved.sha256,
        packageSha256: resolved.packageSha256
      })
    } else {
      const existingManaged = managedManifest.skills[skillId]
      if (
        existingManaged.packageSha256 !== resolved.packageSha256 ||
        existingManaged.source !== resolved.source
      ) {
        toUpdate.push({
          skillId,
          source: resolved.source,
          sha256: resolved.sha256,
          packageSha256: resolved.packageSha256
        })
      } else {
        toKeep.push({
          skillId,
          source: resolved.source,
          sha256: resolved.sha256,
          packageSha256: resolved.packageSha256
        })
      }
    }
  }

  for (const managedId of Object.keys(managedManifest.skills)) {
    if (!targetSet.has(managedId)) {
      if (skillsInfo.exists) {
        const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, managedId, managedManifest)
        if (!targetCheck.ok) {
          manualConflicts.push({
            skillId: managedId,
            reason: targetCheck.reason,
            displayPath: `skills/${managedId}`
          })
          continue
        }
      }
      toRemove.push({ skillId: managedId, displayPath: `skills/${managedId}` })
    }
  }

  return {
    dryRun: true,
    botId: botInfo.botId,
    botName: botInfo.botName,
    botDirName: botInfo.botDirName,
    profileName: profileName ?? null,
    manifestRevision: managedManifest.revision,
    packageHashes,
    toAdd,
    toUpdate,
    toKeep,
    toRemove,
    missing,
    manualConflicts
  }
}

export function applyBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  const paths = resolveSkillPaths(options)
  const botInfo = resolveBotDirSafe(botDirName, paths, options.expectedBotId ?? null)
  const skillsInfo = resolveVerifiedBotSkillsDir(botInfo.botDir, { createIfMissing: true })
  const lockPath = path.join(skillsInfo.dir, BOT_MANAGED_LOCK_FILENAME)

  return withExclusiveLock(lockPath, () => {
    const managedManifest = readBotManagedManifest(botInfo.botDir)
    const preview = previewBotProjection(botDirName, skillIds, profileName, options)
    assertExpectedPreconditions(
      managedManifest.revision,
      options.expectedRevision,
      preview.packageHashes,
      options.expectedPackageHashes
    )

    const nextSkills = Object.assign(Object.create(null), managedManifest.skills)
    const projectedAt = Date.now()
    const added = []
    const updated = []
    const removed = []
    const manualConflicts = preview.manualConflicts.slice()

    for (const item of [...preview.toAdd, ...preview.toUpdate]) {
      const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, item.skillId, managedManifest)
      if (!targetCheck.ok) {
        manualConflicts.push({
          skillId: item.skillId,
          reason: targetCheck.reason,
          displayPath: `skills/${item.skillId}`
        })
        continue
      }

      const resolved = resolveSkillSourceForProjection(item.skillId, paths)
      if (!resolved) continue

      const destDir = path.join(skillsInfo.dir, item.skillId)
      const isAdd = preview.toAdd.some((x) => x.skillId === item.skillId)
      const staged = stageCopyVerifiedPackage(resolved.realPath, skillsInfo.dir, item.skillId)

      try {
        if (targetCheck.exists) {
          fs.rmSync(destDir, { recursive: true, force: false })
        }
        publishDirNoOverwrite(staged.stagingDir, destDir)
      } catch (err) {
        if (lstatSafe(staged.stagingDir).exists) {
          fs.rmSync(staged.stagingDir, { recursive: true, force: true })
        }
        throw err
      }

      nextSkills[item.skillId] = {
        skillId: item.skillId,
        source: resolved.source,
        sha256: staged.manifest.skillMdSha256,
        packageSha256: staged.manifest.packageSha256,
        profile: preview.profileName,
        projectedAt
      }
      if (isAdd) added.push(item.skillId)
      else updated.push(item.skillId)
    }

    for (const item of preview.toRemove) {
      const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, item.skillId, managedManifest)
      if (!targetCheck.ok) {
        manualConflicts.push({
          skillId: item.skillId,
          reason: targetCheck.reason,
          displayPath: `skills/${item.skillId}`
        })
        continue
      }
      if (targetCheck.exists) {
        fs.rmSync(path.join(skillsInfo.dir, item.skillId), { recursive: true, force: false })
      }
      delete nextSkills[item.skillId]
      removed.push(item.skillId)
    }

    const nextRevision = managedManifest.revision + 1
    atomicWriteJson(path.join(skillsInfo.dir, MANAGED_MANIFEST_FILENAME), {
      version: 2,
      revision: nextRevision,
      profile: preview.profileName,
      skills: nextSkills
    })

    return {
      dryRun: false,
      botId: botInfo.botId,
      botName: botInfo.botName,
      botDirName: preview.botDirName,
      profileName: preview.profileName,
      manifestRevision: nextRevision,
      added,
      updated,
      removed,
      missing: preview.missing,
      manualConflicts
    }
  })
}

export function previewClearBotProjection(botDirName, options = {}) {
  const paths = resolveSkillPaths(options)
  const botInfo = resolveBotDirSafe(botDirName, paths, options.expectedBotId ?? null)
  const managedManifest = readBotManagedManifest(botInfo.botDir)
  const skillsInfo = resolveVerifiedBotSkillsDir(botInfo.botDir, { createIfMissing: false })
  const state = scanBotSkillsState(botInfo.botDir)

  const toRemove = []
  const manualConflicts = []
  const packageHashes = {}

  for (const managedId of Object.keys(managedManifest.skills).sort()) {
    if (!skillsInfo.exists) continue
    const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, managedId, managedManifest)
    if (!targetCheck.ok) {
      manualConflicts.push({
        skillId: managedId,
        reason: targetCheck.reason,
        displayPath: `skills/${managedId}`
      })
      continue
    }
    if (targetCheck.exists) {
      packageHashes[managedId] = targetCheck.packageSha256
      toRemove.push({ skillId: managedId, displayPath: `skills/${managedId}` })
    }
  }

  return {
    dryRun: true,
    botId: botInfo.botId,
    botName: botInfo.botName,
    botDirName: botInfo.botDirName,
    manifestRevision: managedManifest.revision,
    packageHashes,
    toRemove,
    manualConflicts,
    preservedManualSkills: state.manualSkills
  }
}

export function clearBotProjection(botDirName, options = {}) {
  const paths = resolveSkillPaths(options)
  const botInfo = resolveBotDirSafe(botDirName, paths, options.expectedBotId ?? null)
  const skillsInfo = resolveVerifiedBotSkillsDir(botInfo.botDir, { createIfMissing: false })
  if (!skillsInfo.exists) {
    return {
      dryRun: false,
      botId: botInfo.botId,
      botName: botInfo.botName,
      botDirName: botInfo.botDirName,
      manifestRevision: 0,
      removed: [],
      manualConflicts: [],
      preservedManualSkills: []
    }
  }

  const lockPath = path.join(skillsInfo.dir, BOT_MANAGED_LOCK_FILENAME)
  return withExclusiveLock(lockPath, () => {
    const managedManifest = readBotManagedManifest(botInfo.botDir)
    const preview = previewClearBotProjection(botDirName, options)
    assertExpectedPreconditions(
      managedManifest.revision,
      options.expectedRevision,
      preview.packageHashes,
      options.expectedPackageHashes
    )

    const nextSkills = Object.assign(Object.create(null), managedManifest.skills)
    const removed = []
    const manualConflicts = preview.manualConflicts.slice()

    for (const item of preview.toRemove) {
      const targetCheck = verifyManagedSkillTarget(skillsInfo.dir, item.skillId, managedManifest)
      if (!targetCheck.ok) {
        manualConflicts.push({
          skillId: item.skillId,
          reason: targetCheck.reason,
          displayPath: `skills/${item.skillId}`
        })
        continue
      }
      if (targetCheck.exists) {
        fs.rmSync(path.join(skillsInfo.dir, item.skillId), { recursive: true, force: false })
      }
      delete nextSkills[item.skillId]
      removed.push(item.skillId)
    }

    const nextRevision = managedManifest.revision + 1
    atomicWriteJson(path.join(skillsInfo.dir, MANAGED_MANIFEST_FILENAME), {
      version: 2,
      revision: nextRevision,
      profile: Object.keys(nextSkills).length === 0 ? null : managedManifest.profile,
      skills: nextSkills
    })

    const afterState = scanBotSkillsState(botInfo.botDir)
    return {
      dryRun: false,
      botId: botInfo.botId,
      botName: botInfo.botName,
      botDirName: botInfo.botDirName,
      manifestRevision: nextRevision,
      removed,
      manualConflicts,
      preservedManualSkills: afterState.manualSkills
    }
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
  if (rawReferencePath !== rawReferencePath.trim() || rawReferencePath.includes('\0') || rawReferencePath.includes('\\')) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a normalized POSIX relative path inside references/')
  }
  if (
    rawReferencePath.startsWith('/') ||
    /^[a-zA-Z]:/.test(rawReferencePath) ||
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
    throw createStoreError('NOT_FOUND', 'Skill has no references/ directory')
  }
  if (refsProbe.lstat.isSymbolicLink() || !refsProbe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ must be a regular directory')
  }
  const refsRootReal = fs.realpathSync(refsRoot)
  if (!isPathInside(skillRealDir, refsRootReal)) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ escapes skill directory')
  }

  // Verify every intermediate segment is not a symlink
  const segments = relInsideRefs.split('/')
  let cur = refsRootReal
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i])
    const segProbe = lstatSafe(cur)
    if (!segProbe.exists) {
      throw createStoreError('NOT_FOUND', `Reference file not found: references/${relInsideRefs}`)
    }
    if (segProbe.lstat.isSymbolicLink()) {
      throw createStoreError('PATH_ESCAPE', 'Symlink entries inside references/ are forbidden')
    }
    if (i < segments.length - 1 && !segProbe.lstat.isDirectory()) {
      throw createStoreError('NOT_FOUND', `Reference path segment is not a directory: references/${relInsideRefs}`)
    }
    if (i === segments.length - 1 && !segProbe.lstat.isFile()) {
      throw createStoreError('NOT_FOUND', `Reference path is not a regular file: references/${relInsideRefs}`)
    }
  }

  const candidateReal = fs.realpathSync(cur)
  if (!isPathInside(refsRootReal, candidateReal)) {
    throw createStoreError('PATH_ESCAPE', 'Reference path escapes references/ directory')
  }

  return {
    filePath: candidateReal,
    displayPath: `references/${relInsideRefs}`
  }
}

/**
 * On-demand search across Vault and Global skills (metadata-only, never leaks full SKILL.md body).
 * All parameters are validated strictly BEFORE any disk I/O.
 */
export function searchSkills(params, options = {}) {
  assertPlainObject(params, 'skill_search arguments')
  assertAllowedKeys(params, ['query', 'source', 'category', 'limit'], 'skill_search')

  if (typeof params.query !== 'string') {
    throw createStoreError('INVALID_PARAMS', 'Field "query" must be a string')
  }
  if (codePointLength(params.query) > MAX_QUERY_CHARS) {
    throw createStoreError('INVALID_PARAMS', `Field "query" exceeds max length of ${MAX_QUERY_CHARS} characters`)
  }
  const query = params.query.trim()
  if (!query) {
    throw createStoreError('INVALID_PARAMS', 'Field "query" must be a non-empty string')
  }

  const source = params.source === undefined ? 'all' : params.source
  if (source !== 'all' && source !== 'vault' && source !== 'global') {
    throw createStoreError('INVALID_PARAMS', 'Field "source" must be one of "all", "vault", "global"')
  }

  let category = null
  if (params.category !== undefined) {
    if (
      typeof params.category !== 'string' ||
      codePointLength(params.category) > MAX_CATEGORY_CHARS ||
      !SKILL_CATEGORIES.has(params.category)
    ) {
      throw createStoreError('INVALID_PARAMS', 'Field "category" must be a supported skill category')
    }
    category = params.category
  }

  const limit = params.limit === undefined ? 5 : assertSafeIntegerRange(params.limit, 'limit', 1, 10)

  const paths = resolveSkillPaths(options)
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
  }
  if (source === 'all' || source === 'global') {
    addRecords(scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds))
  }

  const tokens = query.split(/\s+/).filter(Boolean)
  const scored = []

  for (const rec of candidates) {
    if (category && rec.category !== category) continue

    let score = 0
    let matchReason = ''

    if (rec.skillId.toLowerCase() === query.toLowerCase() || rec.name.toLowerCase() === query.toLowerCase()) {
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

  const hits = []
  let bytesUsed = 256
  let truncatedByBudget = false

  for (const { rec, matchReason } of scored.slice(0, limit)) {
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

  return {
    query,
    source,
    category,
    count: hits.length,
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
    throw createStoreError('INVALID_PARAMS', 'Field "source" must be one of "auto", "vault", "global"')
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
        throw createStoreError('INVALID_PARAMS', 'Field "section" number must be a positive integer >= 1')
      }
      sectionQuery = { kind: 'index', value: params.section }
    } else if (typeof params.section === 'string') {
      if (codePointLength(params.section) > MAX_QUERY_CHARS) {
        throw createStoreError('INVALID_PARAMS', `Field "section" exceeds max length of ${MAX_QUERY_CHARS} characters`)
      }
      const trimmed = params.section.trim()
      if (!trimmed) {
        throw createStoreError('INVALID_PARAMS', 'Field "section" string must be non-empty')
      }
      sectionQuery = { kind: 'heading', value: trimmed }
    } else {
      throw createStoreError('INVALID_PARAMS', 'Field "section" must be a positive integer or a non-empty string')
    }
  }

  // Disk access begins ONLY after every parameter is validated.
  const paths = resolveSkillPaths(options)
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
    throw createStoreError('NOT_FOUND', `Skill not found: ${skillId} (source=${source})`, {
      error_code: 'NOT_FOUND',
      skill_id: skillId,
      source
    })
  }

  let targetFilePath = rec.skillMdRealPath
  let displayPath = 'SKILL.md'
  if (relReferencePath !== null) {
    const resolvedRef = resolveReferenceFileSafe(rec.realPath, relReferencePath)
    targetFilePath = resolvedRef.filePath
    displayPath = resolvedRef.displayPath
  }

  const content = fs.readFileSync(targetFilePath, 'utf8')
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
    .slice(0, 30)
    .map((refPath) => safeTruncate(refPath, 128))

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
