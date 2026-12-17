// Strict Vault manifest, role profile, and Bot managed manifest readers.
import fs from 'node:fs'
import path from 'node:path'
import { createStoreError } from '../store.mjs'
import {
  DEFAULT_ROLE_PROFILES,
  DISK_ID_RE,
  MANAGED_MANIFEST_FILENAME,
  PROFILE_NAME_RE,
  PROFILES_FILENAME,
  SHA256_RE,
  SKILL_ID_RE,
  TREE_FINGERPRINT_VERSION,
  VAULT_MANIFEST_FILENAME
} from './constants.mjs'
import { governanceReason, hasOwn, isPlainObject, normalizeForCompare, validateSkillId } from './args.mjs'
import {
  assertDirectory,
  diskEntry,
  ensureRegularDirectory,
  lstatSafe,
  readRegularFile,
  regularDirectory
} from './locks.mjs'
import { resolveSkillPaths } from './paths.mjs'
import { computePackageManifestAndHash, inspectPackageTree, packageFingerprint, validFingerprint } from './package.mjs'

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
export function verifyManagedSkillTarget(botSkillsReal, skillId, managedManifest) {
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
