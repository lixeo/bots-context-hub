// Bundled bots-group-context-discipline sync inspection and atomic Vault/Bot refresh.
import fs from 'node:fs'
import path from 'node:path'
import { moveDirectoryNoReplace } from '../skill-publish.mjs'
import { createStoreError } from '../store.mjs'
import {
  BOT_MANAGED_LOCK_FILENAME,
  BOT_TRANSACTION_FILENAME,
  DISCIPLINE_SKILL_ID,
  TREE_FINGERPRINT_VERSION,
  VAULT_MANIFEST_FILENAME
} from './constants.mjs'
import { hasOwn, isPlainObject, normalizeForCompare } from './args.mjs'
import {
  assertDirectory,
  atomicWriteJson,
  checkPublishRoots,
  diskEntry,
  ensureRegularDirectory,
  lstatSafe,
  regularDirectory,
  withExclusiveLock
} from './locks.mjs'
import { resolveSkillPaths } from './paths.mjs'
import {
  computePackageManifestAndHash,
  copyPackageContents,
  directoryReservation,
  makeWritableTree,
  packageFingerprint
} from './package.mjs'
import { inspectSkillPackageStrict } from './catalog.mjs'
import { readBotManagedManifest, readVaultManifest, verifyManagedSkillTarget } from './manifest.mjs'
import {
  checkBotStep,
  cleanBotOperation,
  commitBotData,
  isBotCleanup,
  readBotPlanState,
  readBotTransaction,
  resolveApprovedBotSource,
  resolveSkillSourceForProjection,
  startBotOperation,
  verifyBotSelection
} from './bot-projection.mjs'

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
 * Atomically refresh (or incrementally add when `allowInitialAdd: true`) ONLY
 * `bots-group-context-discipline` on a single Bot.
 * Uses the Bot exclusive lock, transaction journal, and commitBotData so that the Bot's existing
 * profile, ALL other managed/manual skills, and SOUL.md remain byte-for-byte untouched.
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

    if (options.expectedRevision !== undefined && manifest.revision !== options.expectedRevision) {
      throw createStoreError('PREVIEW_STALE', 'Bot managed skill manifest revision changed since preview')
    }

    const alreadyManaged = hasOwn(manifest.skills, DISCIPLINE_SKILL_ID)
    if (!alreadyManaged && !options.allowInitialAdd) {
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
      alreadyManaged &&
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

    const preservedProfile =
      manifest.profile !== null
        ? manifest.profile
        : typeof options.fallbackProfile === 'string' && options.fallbackProfile.trim()
          ? options.fallbackProfile.trim()
          : null

    const kind = target.previous ? 'update' : 'add'
    assertDirectory(bot.dir, bot.id)
    checkBotStep(bot, skills, DISCIPLINE_SKILL_ID, kind, target.previous, new Set())
    const plan = { bot, skills, botInfo, paths, preview: { profileName: preservedProfile } }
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

/**
 * Incrementally add or update ONLY `bots-group-context-discipline` on a single Bot,
 * guaranteeing 100% preservation of all other managed/manual skills, existing profile, and SOUL.md.
 */
export function ensureBotDisciplineSkill(botDirName, options = {}) {
  return refreshBotDisciplineSkill(botDirName, { ...options, allowInitialAdd: true })
}
