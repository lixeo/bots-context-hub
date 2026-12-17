// Durable two-phase Vault archive and restore transactions.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { moveDirectoryNoReplace } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import {
  DISK_ID_RE,
  SHA256_RE,
  SKILL_ID_RE,
  TRANSACTION_VERSION,
  TREE_FINGERPRINT_VERSION,
  VAULT_MANIFEST_FILENAME
} from './constants.mjs'
import {
  governanceReason,
  hasOwn,
  isPathInside,
  isPlainObject,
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
  lstatSafe,
  realpathOrNullOnEnoent,
  regularDirectory,
  requireSameVolume,
  withExclusiveLock,
  writableDirectory
} from './locks.mjs'
import { formatAliasEntryLabel, resolveSkillPaths } from './paths.mjs'
import { readOrcaDigestSkillIds } from './metadata.mjs'
import {
  cleanWorkspace,
  directoryReservation,
  movePackageToBackup,
  preparePackage,
  publishPreparedPackage,
  reservePrivateDirectory,
  retainOperation,
  validFingerprint,
  validReservation,
  verifyRecordedPackage,
  workspaceSnapshot
} from './package.mjs'
import {
  aliasLinkType,
  findMatchingAliasRecords,
  inspectSkillPackageStrict,
  scanDirectorySkills
} from './catalog.mjs'
import { readVaultManifest } from './manifest.mjs'

export function assertExpectedPreconditions(currentRevision, expectedRevision, actualHashes, expectedPackageHashes) {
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

export function skillDisplayPath(source, skillId) {
  return (source === 'vault' ? '~/.orca/skill-vault/skills/' : '~/.agents/skills/') + skillId
}

export function validateRecordedAlias(skillId, rec, paths, globalRoot, targetId = null) {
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

export function describePackage(rec) {
  return { id: rec.directoryId, fingerprint: rec.fingerprint }
}

export function isVaultCleanup(operation) {
  return ['cleanup', 'finalizing'].includes(operation?.phase)
}

export function validateVaultOperation(operation) {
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

export function checkArchiveAlias(skillId, alias, paths, globalRoot, previousId) {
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

export function checkVaultAliases(action, skillId, records, paths, globalRoot, previousId, publishedId) {
  return records.map((alias) => action === 'archive'
    ? checkArchiveAlias(skillId, alias, paths, globalRoot, previousId)
    : validateRecordedAlias(skillId, alias, paths, globalRoot, publishedId))
}

export function cleanupRoot(dir) {
  try {
    const entry = diskEntry(dir)
    return entry?.stat.isDirectory() ? regularDirectory(dir) : null
  } catch {
    return null
  }
}

export function matchesVaultTree(entry, rec) {
  const fingerprint = entry.fingerprintVersion === 0 ? rec.legacyFingerprint : rec.fingerprint
  return entry.sha256 === rec.sha256 && entry.treeFingerprint === fingerprint
}

export function hasTrustedVaultTree(entry) {
  return Boolean(entry && (entry.state ?? 'committed') === 'committed' &&
    (!entry.operation || (entry.operation.action === 'archive' && isVaultCleanup(entry.operation))) &&
    validFingerprint(entry.fingerprintVersion, entry.treeFingerprint))
}

export function requireVaultTree(entry, rec) {
  if (!hasTrustedVaultTree(entry)) {
    throw createStoreError('LEGACY_MANIFEST', 'Vault package lacks a verified historical directory tree')
  }
  if (!rec || !matchesVaultTree(entry, rec)) {
    throw createStoreError('RECOVERY_CONFLICT', 'Archived skill tree differs from the registered package')
  }
}

export function buildVaultPreview(action, selection, options, checkedVolumes = null) {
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

export function archivePreview(plan) {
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

export function startVaultOperation(action, plan, globalRoot, vaultSkills, manifest, save) {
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

export function commitVaultData(entry, paths, globalRoot, vaultSkills, save, aliasLabels) {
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

export function cleanVaultOperation(entry, manifest, globalRoot, vaultRoot, vaultSkills, save) {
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

export function applyVaultOperation(action, selection, options) {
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
