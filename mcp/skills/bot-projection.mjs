// Durable per-Bot role/skill projection and clear-projection transactions.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { moveDirectoryNoReplace } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import {
  BOT_MANAGED_LOCK_FILENAME,
  BOT_TRANSACTION_FILENAME,
  DISK_ID_RE,
  MANAGED_MANIFEST_FILENAME,
  PROFILE_NAME_RE,
  SHA256_RE,
  SKILL_ID_RE,
  TRANSACTION_VERSION,
  TREE_FINGERPRINT_VERSION
} from './constants.mjs'
import {
  governanceReason,
  hasOwn,
  isPathInside,
  isPlainObject,
  normalizeForCompare,
  sha256Text,
  validateBotDirName,
  validateSkillId
} from './args.mjs'
import {
  assertDirectory,
  atomicWriteJson,
  checkPublishRoots,
  diskEntry,
  lstatSafe,
  readRegularFile,
  regularDirectory,
  requireSameVolume,
  withExclusiveLock,
  writableDirectory
} from './locks.mjs'
import { resolveSkillPaths } from './paths.mjs'
import { readOrcaDigestSkillIds } from './metadata.mjs'
import {
  cleanWorkspace,
  directoryReservation,
  inspectPackageTree,
  movePackageToBackup,
  packageFingerprint,
  preparePackage,
  publishPreparedPackage,
  reservationPath,
  reservePrivateDirectory,
  retainOperation,
  validFingerprint,
  validReservation,
  workspaceSnapshot
} from './package.mjs'
import { inspectSkillPackageStrict } from './catalog.mjs'
import { loadRoleProfiles, readBotManagedManifest, readVaultManifest, resolveVerifiedBotSkillsDir, verifyManagedSkillTarget } from './manifest.mjs'
import { assertExpectedPreconditions, describePackage, requireVaultTree } from './vault-ops.mjs'

export function resolveSkillSourceForProjection(skillId, paths) {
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

export function verifyBotSelection(botDirName, paths, expectedBotId) {
  if (!expectedBotId) return resolveBotDirSafe(botDirName, paths)
  const selected = resolveUniqueBotDir(paths, expectedBotId)
  if (selected.botDirName !== botDirName) {
    throw createStoreError('BOT_IDENTITY_MISMATCH', 'Bot directory changed')
  }
  return selected
}

export function readBotTransaction(botDir) {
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

export function managedManifestHash(manifest) {
  return sha256Text(JSON.stringify(manifest))
}

export function isBotCleanup(operation, manifest) {
  return Boolean(operation && (operation.phase === 'cleanup' ||
    (operation.commitHash && operation.commitHash === managedManifestHash(manifest)) ||
    (operation.transactionId && operation.transactionId === manifest.lastTransaction)))
}

export function readBotPlanState(botDir, pending) {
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

export function projectionChange(source) {
  const { skillId, sha256, packageSha256 } = source
  return { skillId, source: source.source, sha256, packageSha256 }
}

export function selectedProjectionIds(skillIds, profileName, options) {
  if (Array.isArray(skillIds)) return [...new Set(skillIds.map((id) => validateSkillId(id, 'skillIds[]')))]
  const profiles = loadRoleProfiles(options)
  if (!profileName || !hasOwn(profiles, profileName)) {
    throw createStoreError('INVALID_PARAMS', 'Either skillIds or a valid profileName is required')
  }
  return profiles[profileName]
}

export function inspectProjectionSource(skillId, paths) {
  try {
    return { resolved: resolveSkillSourceForProjection(skillId, paths), reason: null }
  } catch (err) {
    return { resolved: null, reason: governanceReason(err, 'invalid_skill_package') }
  }
}

export function observeOperationDirectory(dir, expectedId) {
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

export function checkBotStep(bot, skills, skillId, kind, previous, checkedVolumes) {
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

export function resolveApprovedBotSource(operation, paths) {
  const source = resolveSkillSourceForProjection(operation.skillId, paths)
  if (source?.source !== operation.source || source?.rootId !== operation.sourceRootId ||
      source?.directoryId !== operation.sourceId || source?.fingerprint !== operation.fingerprint) {
    throw createStoreError('SOURCE_CHANGED', 'Approved projection source changed')
  }
  return source
}

export function buildBotPlan(action, botInfo, paths, skillIds, profileName, options) {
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

export function buildProjectionPlan(action, botDirName, skillIds, profileName, options) {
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

export function startBotOperation(plan, step, manifest, action, save) {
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

export function ensureBotSkills(bot, workspace, operation, save) {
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

export function commitBotData(plan, operation, manifest, save) {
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

export function cleanBotOperation(bot, operation, manifest, journalPath, save) {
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

export function applyBotPlan(action, botDirName, skillIds, profileName, options) {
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
