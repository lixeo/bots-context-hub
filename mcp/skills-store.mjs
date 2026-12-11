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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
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
      throw createStoreError('INVALID_PARAMS', `Unknown property "${key}" in ${contextName}`)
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

export function validateSkillId(skillId, fieldName = 'skill_id') {
  if (typeof skillId !== 'string') {
    throw createStoreError('INVALID_PARAMS', `Field "${fieldName}" must be a string`)
  }
  const trimmed = skillId.trim()
  if (!SKILL_ID_RE.test(trimmed)) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Invalid ${fieldName} "${skillId}": must match ${SKILL_ID_RE.source}`
    )
  }
  return trimmed
}

export function validateBotDirName(botDirName) {
  if (typeof botDirName !== 'string') {
    throw createStoreError('INVALID_PARAMS', 'Field "botDirName" must be a non-empty string')
  }
  const trimmed = botDirName.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    trimmed.startsWith('.')
  ) {
    throw createStoreError('INVALID_PARAMS', `Invalid botDirName "${botDirName}"`)
  }
  return trimmed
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

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return null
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
    profilesPath: path.join(vaultDir, PROFILES_FILENAME),
    botsDir
  }
}

function unquoteYamlScalar(raw) {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    const inner = s.slice(1, -1)
    if (s.startsWith('"')) {
      return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    return inner.replace(/''/g, "'")
  }
  return s
}

/**
 * Zero-dependency YAML frontmatter parser for SKILL.md.
 * Extracts name, description, upstream-version, upstream-commit (top-level or under metadata:).
 */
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
        ? blockLines
            .join('\n')
            .replace(/\n+/g, ' ')
            .trim()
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

/**
 * Estimate metadata inventory tokens using the approved formula:
 * Math.round(nonCjk / 4 + cjk)
 */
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
    if (!fs.existsSync(filePath)) continue
    try {
      const raw = fs.readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed)) {
        for (const k of Object.keys(parsed)) {
          if (SKILL_ID_RE.test(k)) ids.add(k)
        }
      }
    } catch {
      // Ignore malformed digest marker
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

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup error
    }
    throw err
  }
}

function hasNonEmptySubdir(dirPath, subName) {
  const sub = path.join(dirPath, subName)
  try {
    const stat = fs.statSync(sub)
    if (!stat.isDirectory()) return false
    const entries = fs.readdirSync(sub)
    return entries.some((name) => !name.startsWith('.'))
  } catch {
    return false
  }
}

function listRelativeReferenceFiles(skillDir) {
  const refsRoot = path.join(skillDir, 'references')
  const refsReal = safeRealpath(refsRoot)
  if (!refsReal) return []
  try {
    if (!fs.statSync(refsReal).isDirectory()) return []
  } catch {
    return []
  }

  const out = []
  const walk = (curDir, depth) => {
    if (depth > 4) return
    let entries
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(curDir, entry.name)
      const fullReal = safeRealpath(full)
      if (!fullReal || !isPathInside(refsReal, fullReal)) continue
      try {
        const stat = fs.statSync(fullReal)
        if (stat.isDirectory()) {
          walk(fullReal, depth + 1)
        } else if (stat.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          const rel = path.relative(refsReal, fullReal).replace(/\\/g, '/')
          out.push(`references/${rel}`)
        }
      } catch {
        // Skip unreadable entries
      }
    }
  }
  walk(refsReal, 0)
  out.sort()
  return out
}

function readSkillRecord(skillId, skillDir, rootReal, source, orcaDigestIds) {
  let lstat
  try {
    lstat = fs.lstatSync(skillDir)
  } catch {
    return null
  }
  const realDir = safeRealpath(skillDir)
  if (!realDir || !isPathInside(rootReal, realDir)) {
    return null
  }
  let stat
  try {
    stat = fs.statSync(realDir)
  } catch {
    return null
  }
  if (!stat.isDirectory()) return null

  const skillMdPath = path.join(realDir, 'SKILL.md')
  const skillMdReal = safeRealpath(skillMdPath)
  if (!skillMdReal || !isPathInside(realDir, skillMdReal)) {
    return null
  }

  let content
  let mdStat
  try {
    mdStat = fs.statSync(skillMdReal)
    if (!mdStat.isFile()) return null
    content = fs.readFileSync(skillMdReal, 'utf8')
  } catch {
    return null
  }

  const frontmatter = parseSkillFrontmatter(content)
  const sections = parseMarkdownSections(content)
  const name = frontmatter.name || skillId
  const description = frontmatter.description || ''
  const category = classifySkill(skillId, frontmatter, orcaDigestIds)
  const estimatedMetadataTokens = estimateMetadataTokens(name, description)
  const hasReferences = hasNonEmptySubdir(realDir, 'references')
  const hasScripts = hasNonEmptySubdir(realDir, 'scripts')

  return {
    skillId,
    name,
    description,
    source,
    category,
    path: skillDir,
    realPath: realDir,
    isSymlink: lstat.isSymbolicLink(),
    sha256: sha256Text(content),
    charCount: content.length,
    sectionCount: sections.length,
    hasReferences,
    hasScripts,
    estimatedMetadataTokens,
    upstreamVersion: frontmatter.upstreamVersion,
    upstreamCommit: frontmatter.upstreamCommit,
    updatedAt: Math.floor(mdStat.mtimeMs)
  }
}

function scanDirectorySkills(rootDir, source, orcaDigestIds) {
  if (!fs.existsSync(rootDir)) return []
  const rootReal = safeRealpath(rootDir)
  if (!rootReal) return []

  let entries
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return []
  }

  const records = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!SKILL_ID_RE.test(entry.name)) continue
    const skillDir = path.join(rootDir, entry.name)
    const rec = readSkillRecord(entry.name, skillDir, rootReal, source, orcaDigestIds)
    if (rec) records.push(rec)
  }

  records.sort((a, b) => a.skillId.localeCompare(b.skillId))
  return records
}

function findMatchingAliasLinks(skillId, globalSkillReal, aliasDirs) {
  const matches = []
  for (const aliasDir of aliasDirs) {
    const candidate = path.join(aliasDir, skillId)
    let lstat
    try {
      lstat = fs.lstatSync(candidate)
    } catch {
      continue
    }
    if (!lstat.isSymbolicLink()) continue
    const targetReal = safeRealpath(candidate)
    if (!targetReal) continue
    if (normalizeForCompare(targetReal) === normalizeForCompare(globalSkillReal)) {
      matches.push({
        aliasDir,
        linkPath: candidate,
        targetPath: targetReal
      })
    }
  }
  return matches
}

export function readVaultManifest(options = {}) {
  const { vaultManifestPath } = resolveSkillPaths(options)
  if (!fs.existsSync(vaultManifestPath)) {
    return { version: 1, archived: {} }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(vaultManifestPath, 'utf8'))
    if (isPlainObject(parsed) && isPlainObject(parsed.archived)) {
      return { version: 1, archived: { ...parsed.archived } }
    }
  } catch {
    // Fallback to empty manifest if corrupted
  }
  return { version: 1, archived: {} }
}

export function loadRoleProfiles(options = {}) {
  const { profilesPath } = resolveSkillPaths(options)
  const merged = {}
  for (const [k, v] of Object.entries(DEFAULT_ROLE_PROFILES)) {
    merged[k] = v.slice()
  }
  if (!fs.existsSync(profilesPath)) {
    return merged
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(profilesPath, 'utf8'))
    if (isPlainObject(parsed)) {
      for (const [profileName, list] of Object.entries(parsed)) {
        if (typeof profileName !== 'string' || !profileName.trim() || !Array.isArray(list)) continue
        const validIds = []
        for (const id of list) {
          if (typeof id === 'string' && SKILL_ID_RE.test(id.trim())) {
            validIds.push(id.trim())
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

export function readBotManagedManifest(botDir) {
  const manifestPath = path.join(botDir, 'skills', MANAGED_MANIFEST_FILENAME)
  if (!fs.existsSync(manifestPath)) {
    return { version: 1, profile: null, skills: {} }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (isPlainObject(parsed) && isPlainObject(parsed.skills)) {
      return {
        version: 1,
        profile: typeof parsed.profile === 'string' ? parsed.profile : null,
        skills: { ...parsed.skills }
      }
    }
  } catch {
    // Fallback
  }
  return { version: 1, profile: null, skills: {} }
}

function scanBotSkillsState(botDir) {
  const skillsDir = path.join(botDir, 'skills')
  const managedManifest = readBotManagedManifest(botDir)
  const managedIds = new Set(Object.keys(managedManifest.skills))

  const managedSkills = []
  const manualSkills = []

  if (fs.existsSync(skillsDir)) {
    let entries = []
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(skillsDir, entry.name)
      try {
        const stat = fs.statSync(fullPath)
        if (!stat.isDirectory()) continue
      } catch {
        continue
      }
      if (managedIds.has(entry.name)) {
        const meta = managedManifest.skills[entry.name]
        managedSkills.push({
          skillId: entry.name,
          source: meta?.source ?? 'unknown',
          sha256: meta?.sha256 ?? null,
          profile: meta?.profile ?? managedManifest.profile,
          projectedAt: meta?.projectedAt ?? 0
        })
      } else {
        manualSkills.push(entry.name)
      }
    }
  }

  managedSkills.sort((a, b) => a.skillId.localeCompare(b.skillId))
  manualSkills.sort()

  return {
    profile: managedManifest.profile,
    managedSkills,
    manualSkills
  }
}

/**
 * Read-only scan of global skills, vault skills, alias links, and bot projections.
 */
export function scanSkillInventory(options = {}) {
  const paths = resolveSkillPaths(options)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)
  const vaultManifest = readVaultManifest(options)
  const profiles = loadRoleProfiles(options)

  const globalRaw = scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds)
  const globalSkills = globalRaw.map((rec) => {
    const aliases = findMatchingAliasLinks(rec.skillId, rec.realPath, paths.aliasDirs)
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
      aliasLinks: aliases.map((a) => a.linkPath),
      upstreamVersion: rec.upstreamVersion,
      upstreamCommit: rec.upstreamCommit,
      updatedAt: rec.updatedAt
    }
  })

  const vaultRaw = scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds)
  const vaultSkills = vaultRaw.map((rec) => {
    const manifestEntry = vaultManifest.archived[rec.skillId]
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
      originalPath: manifestEntry?.originalPath ?? path.join(paths.globalSkillsDir, rec.skillId),
      recordedAliasLinks: Array.isArray(manifestEntry?.aliasLinks) ? manifestEntry.aliasLinks : [],
      archivedAt: manifestEntry?.archivedAt ?? rec.updatedAt,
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
  if (fs.existsSync(paths.botsDir)) {
    let entries = []
    try {
      entries = fs.readdirSync(paths.botsDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const botRoot = path.join(paths.botsDir, entry.name)
      const botJsonPath = path.join(botRoot, 'bot.json')
      if (!fs.existsSync(botJsonPath)) continue
      let botName = entry.name
      let botId = null
      try {
        const parsed = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'))
        if (isPlainObject(parsed)) {
          if (typeof parsed.name === 'string' && parsed.name.trim()) botName = parsed.name.trim()
          else if (typeof parsed.displayName === 'string' && parsed.displayName.trim()) {
            botName = parsed.displayName.trim()
          }
          if (typeof parsed.id === 'string' && parsed.id.trim()) botId = parsed.id.trim()
        }
      } catch {
        continue
      }
      const state = scanBotSkillsState(botRoot)
      bots.push({
        dirName: entry.name,
        botName,
        botId,
        profile: state.profile,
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
      globalSkillsDir: paths.globalSkillsDir,
      aliasDirs: paths.aliasDirs,
      vaultDir: paths.vaultDir,
      botsDir: paths.botsDir
    },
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

/**
 * Safely copy a directory tree, rejecting any symlink that escapes sourceRootReal.
 */
function copyDirectorySafe(srcDir, destDir, sourceRootReal) {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    const srcChild = path.join(srcDir, entry.name)
    const destChild = path.join(destDir, entry.name)
    const lstat = fs.lstatSync(srcChild)
    if (lstat.isSymbolicLink()) {
      const targetReal = safeRealpath(srcChild)
      if (!targetReal || !isPathInside(sourceRootReal, targetReal)) {
        throw createStoreError(
          'PATH_ESCAPE',
          `Refusing to copy escaping symlink inside skill package: ${srcChild}`
        )
      }
      const targetStat = fs.statSync(targetReal)
      if (targetStat.isDirectory()) {
        copyDirectorySafe(targetReal, destChild, sourceRootReal)
      } else if (targetStat.isFile()) {
        fs.copyFileSync(targetReal, destChild)
      }
      continue
    }
    if (lstat.isDirectory()) {
      copyDirectorySafe(srcChild, destChild, sourceRootReal)
    } else if (lstat.isFile()) {
      fs.copyFileSync(srcChild, destChild)
    }
  }
}

function removeSymlinkOrJunction(linkPath) {
  const lstat = fs.lstatSync(linkPath)
  if (!lstat.isSymbolicLink()) {
    throw createStoreError('CONFLICT', `Refusing to unlink non-symlink path: ${linkPath}`)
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

function copySkillPackageVerified(srcDir, destDir, sourceRootReal) {
  const srcSkillMd = path.join(srcDir, 'SKILL.md')
  if (!fs.existsSync(srcSkillMd)) {
    throw createStoreError('INVALID_SKILL', `Missing SKILL.md in ${srcDir}`)
  }
  const srcHash = sha256File(srcSkillMd)
  const destParent = path.dirname(destDir)
  fs.mkdirSync(destParent, { recursive: true })
  const stagingDir = path.join(
    destParent,
    `.staging-${path.basename(destDir)}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  )
  try {
    copyDirectorySafe(srcDir, stagingDir, sourceRootReal)
    const stagedSkillMd = path.join(stagingDir, 'SKILL.md')
    if (!fs.existsSync(stagedSkillMd)) {
      throw createStoreError('COPY_VERIFY_FAILED', `Staged SKILL.md missing for ${destDir}`)
    }
    const stagedHash = sha256File(stagedSkillMd)
    if (stagedHash !== srcHash) {
      throw createStoreError('COPY_VERIFY_FAILED', `SHA-256 mismatch after copying ${srcDir}`)
    }
    if (fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true })
    }
    fs.renameSync(stagingDir, destDir)
    return srcHash
  } catch (err) {
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // Ignore staging cleanup error
    }
    throw err
  }
}

export function previewArchiveSkills(skillIds, options = {}) {
  if (!Array.isArray(skillIds) || skillIds.length === 0) {
    throw createStoreError('INVALID_PARAMS', 'Field "skillIds" must be a non-empty array of skill IDs')
  }
  const uniqueIds = Array.from(new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]'))))
  const paths = resolveSkillPaths(options)
  const globalRootReal = safeRealpath(paths.globalSkillsDir)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  const toArchive = []
  const aliasLinksToRemove = []
  const conflicts = []
  let estimatedSavedTokens = 0

  for (const skillId of uniqueIds) {
    const srcDir = path.join(paths.globalSkillsDir, skillId)
    const destDir = path.join(paths.vaultSkillsDir, skillId)

    if (!globalRootReal || !fs.existsSync(srcDir)) {
      conflicts.push({ skillId, reason: 'not_found_in_global', path: srcDir })
      continue
    }

    let lstat
    try {
      lstat = fs.lstatSync(srcDir)
    } catch {
      conflicts.push({ skillId, reason: 'not_found_in_global', path: srcDir })
      continue
    }

    const srcReal = safeRealpath(srcDir)
    if (!srcReal || !isPathInside(globalRootReal, srcReal) || lstat.isSymbolicLink()) {
      conflicts.push({ skillId, reason: 'escaping_or_symlink_global_skill', path: srcDir })
      continue
    }

    if (fs.existsSync(destDir)) {
      conflicts.push({ skillId, reason: 'already_in_vault', path: destDir })
      continue
    }

    const rec = readSkillRecord(skillId, srcDir, globalRootReal, 'global', orcaDigestIds)
    if (!rec) {
      conflicts.push({ skillId, reason: 'invalid_skill_package', path: srcDir })
      continue
    }

    const aliases = findMatchingAliasLinks(skillId, srcReal, paths.aliasDirs)
    for (const a of aliases) {
      aliasLinksToRemove.push({ skillId, linkPath: a.linkPath, aliasDir: a.aliasDir })
    }
    estimatedSavedTokens += rec.estimatedMetadataTokens
    toArchive.push({
      skillId,
      name: rec.name,
      category: rec.category,
      sourcePath: srcDir,
      vaultPath: destDir,
      sha256: rec.sha256,
      estimatedMetadataTokens: rec.estimatedMetadataTokens,
      aliasLinks: aliases.map((a) => a.linkPath)
    })
  }

  return {
    dryRun: true,
    toArchive,
    aliasLinksToRemove,
    conflicts,
    estimatedSavedTokens
  }
}

export function archiveSkills(skillIds, options = {}) {
  const preview = previewArchiveSkills(skillIds, options)
  const paths = resolveSkillPaths(options)
  const globalRootReal = safeRealpath(paths.globalSkillsDir)
  const manifest = readVaultManifest(options)

  const archived = []
  const removedAliasLinks = []
  const conflicts = preview.conflicts.slice()

  if (preview.toArchive.length > 0) {
    fs.mkdirSync(paths.vaultSkillsDir, { recursive: true })
  }

  for (const item of preview.toArchive) {
    const srcReal = safeRealpath(item.sourcePath)
    if (!globalRootReal || !srcReal || !isPathInside(globalRootReal, srcReal)) {
      conflicts.push({ skillId: item.skillId, reason: 'path_escape', path: item.sourcePath })
      continue
    }

    const verifiedHash = copySkillPackageVerified(srcReal, item.vaultPath, srcReal)
    const archivedAt = Date.now()
    manifest.archived[item.skillId] = {
      skillId: item.skillId,
      originalPath: item.sourcePath,
      vaultPath: item.vaultPath,
      sha256: verifiedHash,
      aliasLinks: item.aliasLinks.slice(),
      archivedAt
    }
    // Persist manifest atomically BEFORE removing source so rollback metadata is never lost.
    atomicWriteJson(paths.vaultManifestPath, manifest)

    // Remove verified alias links first.
    for (const linkPath of item.aliasLinks) {
      try {
        const lstat = fs.lstatSync(linkPath)
        const targetReal = safeRealpath(linkPath)
        if (lstat.isSymbolicLink() && targetReal && normalizeForCompare(targetReal) === normalizeForCompare(srcReal)) {
          removeSymlinkOrJunction(linkPath)
          removedAliasLinks.push(linkPath)
        }
      } catch {
        // Best-effort if link already removed
      }
    }

    // Remove original global skill directory (verified inside globalSkillsDir).
    fs.rmSync(item.sourcePath, { recursive: true, force: false })
    archived.push({
      skillId: item.skillId,
      vaultPath: item.vaultPath,
      sha256: verifiedHash,
      archivedAt
    })
  }

  return {
    dryRun: false,
    archived,
    removedAliasLinks,
    conflicts,
    estimatedSavedTokens: preview.estimatedSavedTokens
  }
}

export function previewRestoreSkills(skillIdsOrAll, options = {}) {
  const paths = resolveSkillPaths(options)
  const vaultRootReal = safeRealpath(paths.vaultSkillsDir)
  const manifest = readVaultManifest(options)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  let targetIds
  if (skillIdsOrAll === 'all') {
    const fromDisk = scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds).map((r) => r.skillId)
    targetIds = Array.from(new Set(fromDisk))
  } else if (Array.isArray(skillIdsOrAll) && skillIdsOrAll.length > 0) {
    targetIds = Array.from(new Set(skillIdsOrAll.map((id) => validateSkillId(id, 'skillIds[]'))))
  } else {
    throw createStoreError('INVALID_PARAMS', 'Field "skillIds" must be "all" or a non-empty array of skill IDs')
  }

  const toRestore = []
  const aliasLinksToRestore = []
  const conflicts = []

  for (const skillId of targetIds) {
    const vaultPath = path.join(paths.vaultSkillsDir, skillId)
    const destGlobalPath = path.join(paths.globalSkillsDir, skillId)

    if (!vaultRootReal || !fs.existsSync(vaultPath)) {
      conflicts.push({ skillId, reason: 'not_found_in_vault', path: vaultPath })
      continue
    }

    const vaultSkillReal = safeRealpath(vaultPath)
    if (!vaultSkillReal || !isPathInside(vaultRootReal, vaultSkillReal)) {
      conflicts.push({ skillId, reason: 'path_escape', path: vaultPath })
      continue
    }

    if (fs.existsSync(destGlobalPath)) {
      conflicts.push({ skillId, reason: 'already_exists_in_global', path: destGlobalPath })
      continue
    }

    const manifestEntry = manifest.archived[skillId]
    const recordedLinks = Array.isArray(manifestEntry?.aliasLinks) ? manifestEntry.aliasLinks : []
    const validLinks = []
    for (const linkPath of recordedLinks) {
      if (typeof linkPath !== 'string' || !linkPath.trim()) continue
      let exists = false
      try {
        fs.lstatSync(linkPath)
        exists = true
      } catch {
        exists = false
      }
      if (exists) {
        conflicts.push({ skillId, reason: 'alias_target_exists', path: linkPath })
      } else {
        validLinks.push(linkPath)
        aliasLinksToRestore.push({ skillId, linkPath })
      }
    }

    toRestore.push({
      skillId,
      vaultPath,
      destGlobalPath,
      aliasLinks: validLinks
    })
  }

  return {
    dryRun: true,
    toRestore,
    aliasLinksToRestore,
    conflicts
  }
}

export function restoreSkills(skillIdsOrAll, options = {}) {
  const preview = previewRestoreSkills(skillIdsOrAll, options)
  const paths = resolveSkillPaths(options)
  const vaultRootReal = safeRealpath(paths.vaultSkillsDir)
  const manifest = readVaultManifest(options)

  const restored = []
  const restoredAliasLinks = []
  const conflicts = preview.conflicts.slice()

  if (preview.toRestore.length > 0) {
    fs.mkdirSync(paths.globalSkillsDir, { recursive: true })
  }

  for (const item of preview.toRestore) {
    const vaultSkillReal = safeRealpath(item.vaultPath)
    if (!vaultRootReal || !vaultSkillReal || !isPathInside(vaultRootReal, vaultSkillReal)) {
      conflicts.push({ skillId: item.skillId, reason: 'path_escape', path: item.vaultPath })
      continue
    }
    if (fs.existsSync(item.destGlobalPath)) {
      conflicts.push({ skillId: item.skillId, reason: 'already_exists_in_global', path: item.destGlobalPath })
      continue
    }

    const verifiedHash = copySkillPackageVerified(vaultSkillReal, item.destGlobalPath, vaultSkillReal)

    for (const linkPath of item.aliasLinks) {
      let alreadyExists = false
      try {
        fs.lstatSync(linkPath)
        alreadyExists = true
      } catch {
        alreadyExists = false
      }
      if (alreadyExists) {
        conflicts.push({ skillId: item.skillId, reason: 'alias_target_exists', path: linkPath })
        continue
      }
      try {
        fs.mkdirSync(path.dirname(linkPath), { recursive: true })
        fs.symlinkSync(item.destGlobalPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
        restoredAliasLinks.push(linkPath)
      } catch (err) {
        conflicts.push({
          skillId: item.skillId,
          reason: 'alias_restore_failed',
          path: linkPath,
          message: err instanceof Error ? err.message : String(err)
        })
      }
    }

    // Remove vault copy and update manifest atomically.
    fs.rmSync(item.vaultPath, { recursive: true, force: false })
    delete manifest.archived[item.skillId]
    atomicWriteJson(paths.vaultManifestPath, manifest)

    restored.push({
      skillId: item.skillId,
      destGlobalPath: item.destGlobalPath,
      sha256: verifiedHash
    })
  }

  return {
    dryRun: false,
    restored,
    restoredAliasLinks,
    conflicts
  }
}

function resolveSkillSourceForProjection(skillId, paths) {
  const vaultRootReal = safeRealpath(paths.vaultSkillsDir)
  if (vaultRootReal) {
    const vaultPath = path.join(paths.vaultSkillsDir, skillId)
    const vaultReal = safeRealpath(vaultPath)
    if (vaultReal && isPathInside(vaultRootReal, vaultReal) && fs.existsSync(path.join(vaultReal, 'SKILL.md'))) {
      return { source: 'vault', realPath: vaultReal, sha256: sha256File(path.join(vaultReal, 'SKILL.md')) }
    }
  }
  const globalRootReal = safeRealpath(paths.globalSkillsDir)
  if (globalRootReal) {
    const globalPath = path.join(paths.globalSkillsDir, skillId)
    const globalReal = safeRealpath(globalPath)
    if (globalReal && isPathInside(globalRootReal, globalReal) && fs.existsSync(path.join(globalReal, 'SKILL.md'))) {
      return { source: 'global', realPath: globalReal, sha256: sha256File(path.join(globalReal, 'SKILL.md')) }
    }
  }
  return null
}

function resolveBotDirSafe(botDirName, paths) {
  const validName = validateBotDirName(botDirName)
  const botsRootReal = safeRealpath(paths.botsDir)
  if (!botsRootReal) {
    throw createStoreError('NOT_FOUND', `Bots directory does not exist: ${paths.botsDir}`)
  }
  const botDir = path.join(paths.botsDir, validName)
  const botReal = safeRealpath(botDir)
  if (!botReal || !isPathInside(botsRootReal, botReal)) {
    throw createStoreError('NOT_FOUND', `Bot directory not found or outside botsDir: ${validName}`)
  }
  if (!fs.existsSync(path.join(botReal, 'bot.json'))) {
    throw createStoreError('NOT_FOUND', `Bot directory "${validName}" is missing bot.json`)
  }
  return { botDirName: validName, botDir: botReal }
}

export function previewBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  const paths = resolveSkillPaths(options)
  const { botDirName: validBotDir, botDir } = resolveBotDirSafe(botDirName, paths)

  let targetSkillIds
  if (Array.isArray(skillIds)) {
    targetSkillIds = Array.from(new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]'))))
  } else if (typeof profileName === 'string' && profileName.trim()) {
    const profiles = loadRoleProfiles(options)
    const tpl = profiles[profileName.trim()]
    if (!tpl) {
      throw createStoreError('INVALID_PARAMS', `Unknown profile "${profileName}"`)
    }
    targetSkillIds = tpl.slice()
  } else {
    throw createStoreError('INVALID_PARAMS', 'Either skillIds array or valid profileName must be provided')
  }

  const targetSet = new Set(targetSkillIds)
  const managedManifest = readBotManagedManifest(botDir)
  const botSkillsDir = path.join(botDir, 'skills')

  const toAdd = []
  const toUpdate = []
  const toKeep = []
  const toRemove = []
  const missing = []
  const manualConflicts = []

  for (const skillId of targetSkillIds) {
    const resolved = resolveSkillSourceForProjection(skillId, paths)
    if (!resolved) {
      missing.push(skillId)
      continue
    }

    const destSkillDir = path.join(botSkillsDir, skillId)
    const existsOnDisk = fs.existsSync(destSkillDir)
    const existingManaged = managedManifest.skills[skillId]

    if (existsOnDisk && !existingManaged) {
      manualConflicts.push({
        skillId,
        reason: 'manual_skill_conflict',
        path: destSkillDir
      })
      continue
    }

    if (!existsOnDisk) {
      toAdd.push({ skillId, source: resolved.source, sha256: resolved.sha256, destPath: destSkillDir })
    } else if (existingManaged.sha256 !== resolved.sha256 || existingManaged.source !== resolved.source) {
      toUpdate.push({ skillId, source: resolved.source, sha256: resolved.sha256, destPath: destSkillDir })
    } else {
      toKeep.push({ skillId, source: resolved.source, sha256: resolved.sha256, destPath: destSkillDir })
    }
  }

  // Only previously managed skills not in targetSet are candidates for removal.
  for (const managedId of Object.keys(managedManifest.skills)) {
    if (!targetSet.has(managedId)) {
      const destSkillDir = path.join(botSkillsDir, managedId)
      toRemove.push({ skillId: managedId, destPath: destSkillDir })
    }
  }

  return {
    dryRun: true,
    botDirName: validBotDir,
    profileName: profileName ?? null,
    toAdd,
    toUpdate,
    toKeep,
    toRemove,
    missing,
    manualConflicts
  }
}

export function applyBotProjection(botDirName, skillIds, profileName = null, options = {}) {
  const preview = previewBotProjection(botDirName, skillIds, profileName, options)
  const paths = resolveSkillPaths(options)
  const { botDir } = resolveBotDirSafe(botDirName, paths)
  const botSkillsDir = path.join(botDir, 'skills')
  fs.mkdirSync(botSkillsDir, { recursive: true })
  const botSkillsReal = safeRealpath(botSkillsDir)

  const managedManifest = readBotManagedManifest(botDir)
  const nextSkills = { ...managedManifest.skills }
  const projectedAt = Date.now()

  const added = []
  const updated = []
  const removed = []

  for (const item of [...preview.toAdd, ...preview.toUpdate]) {
    const resolved = resolveSkillSourceForProjection(item.skillId, paths)
    if (!resolved) continue
    const destDir = path.join(botSkillsReal, item.skillId)
    const verifiedHash = copySkillPackageVerified(resolved.realPath, destDir, resolved.realPath)
    nextSkills[item.skillId] = {
      skillId: item.skillId,
      source: resolved.source,
      sha256: verifiedHash,
      profile: preview.profileName,
      projectedAt
    }
    if (preview.toAdd.some((x) => x.skillId === item.skillId)) {
      added.push(item.skillId)
    } else {
      updated.push(item.skillId)
    }
  }

  for (const item of preview.toRemove) {
    if (!managedManifest.skills[item.skillId]) continue
    const destDir = path.join(botSkillsReal, item.skillId)
    const destReal = safeRealpath(destDir)
    if (destReal && isPathInside(botSkillsReal, destReal)) {
      fs.rmSync(destDir, { recursive: true, force: false })
    }
    delete nextSkills[item.skillId]
    removed.push(item.skillId)
  }

  const nextManifest = {
    version: 1,
    profile: preview.profileName,
    skills: nextSkills
  }
  atomicWriteJson(path.join(botSkillsReal, MANAGED_MANIFEST_FILENAME), nextManifest)

  return {
    dryRun: false,
    botDirName: preview.botDirName,
    profileName: preview.profileName,
    added,
    updated,
    removed,
    missing: preview.missing,
    manualConflicts: preview.manualConflicts
  }
}

export function previewClearBotProjection(botDirName, options = {}) {
  const paths = resolveSkillPaths(options)
  const { botDirName: validBotDir, botDir } = resolveBotDirSafe(botDirName, paths)
  const state = scanBotSkillsState(botDir)
  const botSkillsDir = path.join(botDir, 'skills')
  return {
    dryRun: true,
    botDirName: validBotDir,
    toRemove: state.managedSkills.map((s) => ({
      skillId: s.skillId,
      destPath: path.join(botSkillsDir, s.skillId)
    })),
    preservedManualSkills: state.manualSkills
  }
}

export function clearBotProjection(botDirName, options = {}) {
  const paths = resolveSkillPaths(options)
  const { botDirName: validBotDir, botDir } = resolveBotDirSafe(botDirName, paths)
  const botSkillsDir = path.join(botDir, 'skills')
  const managedManifest = readBotManagedManifest(botDir)
  const removed = []

  if (fs.existsSync(botSkillsDir)) {
    const botSkillsReal = safeRealpath(botSkillsDir)
    for (const skillId of Object.keys(managedManifest.skills)) {
      if (!SKILL_ID_RE.test(skillId)) continue
      const target = path.join(botSkillsReal, skillId)
      const targetReal = safeRealpath(target)
      if (targetReal && isPathInside(botSkillsReal, targetReal)) {
        fs.rmSync(target, { recursive: true, force: false })
        removed.push(skillId)
      }
    }
    const manifestPath = path.join(botSkillsReal, MANAGED_MANIFEST_FILENAME)
    if (fs.existsSync(manifestPath)) {
      atomicWriteJson(manifestPath, { version: 1, profile: null, skills: {} })
    }
  }

  const afterState = scanBotSkillsState(botDir)
  return {
    dryRun: false,
    botDirName: validBotDir,
    removed,
    preservedManualSkills: afterState.manualSkills
  }
}

/**
 * On-demand search across Vault and Global skills (metadata-only, never leaks full SKILL.md body).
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
    if (typeof params.category !== 'string' || !SKILL_CATEGORIES.has(params.category.trim())) {
      throw createStoreError(
        'INVALID_PARAMS',
        `Field "category" must be one of: ${Array.from(SKILL_CATEGORIES).join(', ')}`
      )
    }
    category = params.category.trim()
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
    const summaryDesc =
      rec.description.length > 320 ? `${safeTruncate(rec.description, 317)}...` : rec.description
    const hit = {
      skill_id: rec.skillId,
      name: rec.name,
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

function resolveReferenceFileSafe(skillRealDir, rawReferencePath) {
  if (typeof rawReferencePath !== 'string') {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a non-empty string')
  }
  const trimmed = rawReferencePath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a non-empty relative path')
  }
  const normalized = trimmed.replace(/\\/g, '/')
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Invalid reference_path "${rawReferencePath}": relative path inside references/ required (no "..", ".", or absolute path)`
    )
  }

  const relInsideRefs = normalized.startsWith('references/')
    ? normalized.slice('references/'.length)
    : normalized
  if (!relInsideRefs || !relInsideRefs.toLowerCase().endsWith('.md')) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Invalid reference_path "${rawReferencePath}": must point to a .md file inside references/`
    )
  }

  const refsRoot = path.join(skillRealDir, 'references')
  const refsRootReal = safeRealpath(refsRoot)
  if (!refsRootReal || !isPathInside(skillRealDir, refsRootReal)) {
    throw createStoreError('NOT_FOUND', `Skill has no references/ directory`)
  }

  const candidate = path.join(refsRootReal, relInsideRefs)
  const candidateReal = safeRealpath(candidate)
  if (!candidateReal) {
    throw createStoreError('NOT_FOUND', `Reference file not found: references/${relInsideRefs}`)
  }
  if (!isPathInside(refsRootReal, candidateReal)) {
    throw createStoreError(
      'PATH_ESCAPE',
      `Reference path escapes references/ directory: ${rawReferencePath}`
    )
  }
  const stat = fs.statSync(candidateReal)
  if (!stat.isFile()) {
    throw createStoreError('NOT_FOUND', `Reference path is not a file: references/${relInsideRefs}`)
  }

  return {
    filePath: candidateReal,
    displayPath: `references/${relInsideRefs}`
  }
}

/**
 * On-demand sectioned content fetch for Vault or Global skills.
 * Reuses store.mjs CommonMark section splitting and UTF-16 surrogate-safe truncation.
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
      const trimmed = params.section.trim()
      if (!trimmed) {
        throw createStoreError('INVALID_PARAMS', 'Field "section" string must be non-empty')
      }
      sectionQuery = { kind: 'heading', value: trimmed }
    } else {
      throw createStoreError('INVALID_PARAMS', 'Field "section" must be a positive integer or a non-empty string')
    }
  }

  const paths = resolveSkillPaths(options)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  const tryLocate = (srcName, rootDir) => {
    const rootReal = safeRealpath(rootDir)
    if (!rootReal) return null
    return readSkillRecord(skillId, path.join(rootDir, skillId), rootReal, srcName, orcaDigestIds)
  }

  let rec = null
  if (source === 'vault') {
    rec = tryLocate('vault', paths.vaultSkillsDir)
  } else if (source === 'global') {
    rec = tryLocate('global', paths.globalSkillsDir)
  } else {
    rec = tryLocate('vault', paths.vaultSkillsDir) ?? tryLocate('global', paths.globalSkillsDir)
  }

  if (!rec) {
    throw createStoreError('NOT_FOUND', `Skill not found: ${skillId} (source=${source})`, {
      error_code: 'NOT_FOUND',
      skill_id: skillId,
      source
    })
  }

  let targetFilePath = path.join(rec.realPath, 'SKILL.md')
  let displayPath = 'SKILL.md'
  if (params.reference_path !== undefined) {
    const resolvedRef = resolveReferenceFileSafe(rec.realPath, params.reference_path)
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
          `Section matching "${sectionQuery.value}" not found in ${skillId}/${displayPath}`,
          {
            error_code: 'SECTION_NOT_FOUND',
            skill_id: skillId,
            file_path: displayPath,
            section: sectionQuery.value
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
  const descPreview = truncateUtf8ToBytes(String(rec.description || ''), 1024)
  const selectedSectionPreview = selectedSection
    ? { ...selectedSection, heading: truncateHeadingPreview(selectedSection.heading) }
    : null
  const availableReferences = listRelativeReferenceFiles(rec.realPath)

  return {
    skill_id: rec.skillId,
    source: rec.source,
    category: rec.category,
    file_path: displayPath,
    name: rec.name,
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
    references: availableReferences.slice(0, 50),
    updated_at: rec.updatedAt
  }
}
