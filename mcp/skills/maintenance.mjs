// Vault legacy migration and abandoned Vault/Bot transaction recovery.
import fs from 'node:fs'
import path from 'node:path'
import { moveDirectoryNoReplace } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import {
  BOT_MANAGED_LOCK_FILENAME,
  BOT_TRANSACTION_FILENAME,
  SHA256_RE,
  TREE_FINGERPRINT_VERSION,
  VAULT_MANIFEST_FILENAME
} from './constants.mjs'
import {
  governanceReason,
  hasOwn,
  normalizeForCompare,
  sha256Text,
  validateSkillId
} from './args.mjs'
import {
  assertDirectory,
  atomicWriteJson,
  checkPublishRoots,
  diskEntry,
  ensureRegularDirectory,
  regularDirectory,
  requireSameVolume,
  withExclusiveLock
} from './locks.mjs'
import { resolveSkillPaths } from './paths.mjs'
import {
  cleanWorkspace,
  computePackageManifestAndHash,
  retainOperation,
  verifyRecordedPackage,
  workspaceSnapshot
} from './package.mjs'
import { inspectSkillPackageStrict } from './catalog.mjs'
import { readBotManagedManifest, readVaultManifest } from './manifest.mjs'
import {
  cleanupRoot,
  describePackage,
  hasTrustedVaultTree,
  isVaultCleanup,
  validateVaultOperation
} from './vault-ops.mjs'
import {
  isBotCleanup,
  managedManifestHash,
  readBotPlanState,
  readBotTransaction,
  verifyBotSelection
} from './bot-projection.mjs'

export function migrationPreview(skillId, paths, entry) {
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

export function verifiedPrevious(pathname, previous, operation) {
  if (!pathname || !previous || diskEntry(pathname)?.id !== previous.id) return false
  try {
    verifyRecordedPackage(pathname, previous.id, previous.fingerprint,
      operation.version === undefined ? 0 : TREE_FINGERPRINT_VERSION)
    return true
  } catch {
    return false
  }
}

export function inspectAbandonment(skillId, operation, originalRoot, backupParent, reservation, mayRestore) {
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

export function recoverOriginal(plan, operation) {
  if (plan.mode !== 'restore_original') return plan.trustedOriginal
  assertDirectory(plan.originalRoot.dir, plan.originalRoot.id)
  assertDirectory(plan.workspace.dir, plan.workspace.id)
  const version = operation.version === undefined ? 0 : TREE_FINGERPRINT_VERSION
  verifyRecordedPackage(plan.backup, operation.previous.id, operation.previous.fingerprint, version)
  moveDirectoryNoReplace(plan.backup, plan.original)
  verifyRecordedPackage(plan.original, operation.previous.id, operation.previous.fingerprint, version)
  return true
}

export function cleanAbandonedWorkspace(parent, operation) {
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

export function retainAbandonedBackup(parent, reservation) {
  try { return cleanWorkspace(parent, reservation, []) } catch { return true }
}

export function maintenanceResult(skillId, subject, mode, observations, reason = null) {
  return {
    skillId, subject, mode, reason,
    planHash: sha256Text(JSON.stringify([skillId, subject, mode, observations, reason]))
  }
}

export function checkMaintenanceApproval(preview, expectedPlanHash) {
  if (!expectedPlanHash || preview.planHash !== expectedPlanHash) {
    throw createStoreError('PREVIEW_STALE', 'The maintenance plan changed or was not approved')
  }
  if (preview.reason) throw createStoreError(preview.reason, 'The maintenance plan cannot be executed')
}

export function buildVaultMaintenance(skillId, action, options) {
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

export function buildBotRecovery(botDirName, options) {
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
