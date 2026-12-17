// Tab 4 Skill Governance handlers (inventory, archive/restore, role projection, maintenance, discipline refresh).
import fs from 'node:fs'
import path from 'node:path'
import {
  applyBotProjection,
  applyBotRecovery,
  applyVaultMaintenance,
  archiveSkills,
  clearBotProjection,
  DISCIPLINE_SKILL_ID,
  inspectBundledDisciplineSync,
  previewArchiveSkills,
  previewBotProjection,
  previewBotRecovery,
  previewClearBotProjection,
  previewRestoreSkills,
  previewVaultMaintenance,
  refreshBotDisciplineSkill,
  refreshVaultDisciplineSkill,
  resolveSkillPaths,
  resolveUniqueBotDir,
  restoreSkills,
  scanSkillInventory
} from '../../mcp/skills-store.mjs'
import { resolveBotsDir, resolveBundledDisciplineDir } from '../plugin-paths'
import type {
  DisciplineRefreshApply,
  DisciplineRefreshPreview,
  DisciplineSyncSummary,
  SkillArchiveApply,
  SkillArchivePreview,
  SkillClearProjectionApply,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillMaintenanceInput,
  SkillMaintenancePreview,
  SkillMaintenanceReceipt,
  SkillProjectionApply,
  SkillProjectionPreview,
  SkillRestoreApply,
  SkillRestorePreview
} from '../protocol'
import { isRecord } from './compliance'
import { queryActiveOrcaBots } from './orca-cli'
import {
  assertBotStillActive,
  consumePreviewToken,
  formatSkillBotDisplayName,
  getOrAssignBotHandle,
  issuePreviewToken,
  resetActivePreview,
  resolveActiveBotByHandle,
  runSanitizedSkillOp,
  type DisciplineRefreshIntent,
  type MaintenanceIntent
} from './skill-preview'

export function buildSkillGovernanceInventory(options?: {
  botsDir?: string
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
  preservePreview?: boolean
}): SkillGovernanceInventory {
  if (!options?.preservePreview) resetActivePreview()
  return runSanitizedSkillOp(() => {
    const botsDir = options?.botsDir ?? resolveBotsDir()
    const inv = scanSkillInventory({ botsDir })
    const activeLookup = options?.activeLookup ?? queryActiveOrcaBots()

    // Detect duplicate bot.json ids across disk directories so ambiguous bots are never marked active/selectable
    const idCounts = new Map<string, number>()
    for (const bot of inv.bots) {
      if (bot.botId) {
        idCounts.set(bot.botId, (idCounts.get(bot.botId) ?? 0) + 1)
      }
    }

    const bots = inv.bots
      .map((bot) => {
        const matchedLive =
          activeLookup.available && bot.botId ? activeLookup.byId.get(bot.botId) : undefined
        const resolvedId = matchedLive?.id ?? bot.botId
        if (!resolvedId) return null
        const resolvedName = matchedLive?.name ?? bot.botName
        const isUnique = (idCounts.get(resolvedId) ?? 0) === 1
        const handleRec = getOrAssignBotHandle(resolvedId, bot.dirName)
        return {
          botHandle: handleRec.botHandle,
          botName: resolvedName,
          botId: resolvedId,
          dirName: bot.dirName,
          displayName: formatSkillBotDisplayName(resolvedName, resolvedId, bot.dirName),
          activeInOrca: Boolean(matchedLive) && isUnique,
          profile: bot.profile,
          expectedSkills: bot.expectedSkills,
          missingSources: bot.missingSources,
          profileStatus: bot.profileStatus,
          pendingAction: bot.pendingAction,
          canExitPending: bot.canExitPending,
          retainedSkills: bot.retainedSkills,
          registeredManagedCount: bot.registeredManagedCount,
          manifestRevision: bot.manifestRevision,
          managedSkills: bot.managedSkills,
          manualSkills: bot.manualSkills
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)

    bots.sort((a, b) => {
      if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
      return (
        a.botName.localeCompare(b.botName) ||
        a.dirName.localeCompare(b.dirName) ||
        a.botId.localeCompare(b.botId)
      )
    })

    const activeBotRefsBySkill = new Map<string, string[]>()
    for (const bot of bots) {
      if (!bot.activeInOrca) continue
      for (const managed of bot.managedSkills) {
        const list = activeBotRefsBySkill.get(managed.skillId) ?? []
        if (!list.includes(bot.botName)) list.push(bot.botName)
        activeBotRefsBySkill.set(managed.skillId, list)
      }
    }
    const profileRefsBySkill = new Map<string, string[]>()
    for (const [profileName, skillIds] of Object.entries(inv.profiles)) {
      for (const skillId of skillIds) {
        const list = profileRefsBySkill.get(skillId) ?? []
        if (!list.includes(profileName)) list.push(profileName)
        profileRefsBySkill.set(skillId, list)
      }
    }
    const globalSkills = inv.globalSkills.map((skill) => ({
      ...skill,
      referencedByBots: activeBotRefsBySkill.get(skill.skillId) ?? [],
      referencedByProfiles: profileRefsBySkill.get(skill.skillId) ?? []
    }))

    let disciplineSync: DisciplineSyncSummary | null = null
    try {
      const bundleDir = resolveBundledDisciplineDir()
      if (fs.existsSync(path.join(bundleDir, 'SKILL.md'))) {
        const sync = inspectBundledDisciplineSync(bundleDir, { botsDir })
        const activeIds = new Set(bots.filter((b) => b.activeInOrca).map((b) => b.botId))
        const activeOutdated = activeLookup.available
          ? sync.outdatedBots.filter((b) => b.botId && activeIds.has(b.botId))
          : sync.outdatedBots
        disciplineSync = {
          skillId: sync.skillId,
          bundledSha256: sync.bundledSha256,
          currentSourceSha256: sync.currentSourceSha256,
          vaultNeedsUpdate: sync.vaultNeedsUpdate,
          outdatedBotCount: activeOutdated.length,
          outdatedBotNames: activeOutdated.map((b) => b.botName),
          needsRefresh: sync.vaultNeedsUpdate || activeOutdated.length > 0
        }
      }
    } catch {
      disciplineSync = null
    }

    return {
      paths: inv.paths,
      unsupportedRoots: inv.unsupportedRoots ?? [],
      disciplineSync,
      vaultManifestRevision: inv.vaultManifestRevision,
      pendingVaultOperations: inv.pendingVaultOperations,
      retainedVaultSkills: inv.retainedVaultSkills,
      tokenEstimateNote: inv.tokenEstimateNote,
      healthyLimit: inv.healthyLimit,
      warnLimit: inv.warnLimit,
      healthStatus: inv.healthStatus,
      globalCount: inv.globalCount,
      vaultCount: inv.vaultCount,
      globalEstimatedTokens: inv.globalEstimatedTokens,
      vaultEstimatedTokens: inv.vaultEstimatedTokens,
      savedEstimatedTokens: inv.savedEstimatedTokens,
      categoryCounts: inv.categoryCounts,
      globalSkills,
      vaultSkills: inv.vaultSkills,
      profiles: inv.profiles,
      activeBotCheckAvailable: activeLookup.available,
      bots,
      refreshedAt: inv.refreshedAt
    }
  })
}

export function previewArchiveAction(input: { skillIds: string[] }): SkillArchivePreview {
  return runSanitizedSkillOp(() => {
    const prev = previewArchiveSkills(input.skillIds)
    const { token, expiresAt } = issuePreviewToken('archive', {
      skillIds: prev.toArchive.map((i) => i.skillId),
      manifestRevision: prev.manifestRevision,
      packageHashes: prev.packageHashes,
      planHashes: prev.planHashes
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      manifestRevision: prev.manifestRevision,
      archivableCount: prev.toArchive.filter(item => !item.cleanupOnly).length,
      toArchive: prev.toArchive,
      aliasLinksToRemove: prev.aliasLinksToRemove,
      conflicts: prev.conflicts,
      estimatedSavedTokens: prev.estimatedSavedTokens
    }
  })
}

export function applyArchiveAction(input: { previewToken: string }): SkillArchiveApply {
  return runSanitizedSkillOp(() => {
    const rec = consumePreviewToken(input?.previewToken, 'archive')
    if (rec.skillIds.length === 0) {
      return {
        dryRun: false,
        manifestRevision: rec.manifestRevision,
        archived: [],
        removedAliasLabels: [],
        items: [],
        conflicts: [],
        errors: [],
        cleanupPending: [],
        estimatedSavedTokens: 0
      }
    }
    return archiveSkills(rec.skillIds, {
      expectedRevision: rec.manifestRevision,
      expectedPackageHashes: rec.packageHashes,
      expectedVaultPlans: rec.planHashes
    })
  })
}

export function previewRestoreAction(input: { skillIds: string[] | 'all' }): SkillRestorePreview {
  return runSanitizedSkillOp(() => {
    const prev = previewRestoreSkills(input.skillIds)
    const { token, expiresAt } = issuePreviewToken('restore', {
      skillIds: prev.toRestore.map((i) => i.skillId),
      manifestRevision: prev.manifestRevision,
      packageHashes: prev.packageHashes,
      planHashes: prev.planHashes
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      manifestRevision: prev.manifestRevision,
      toRestore: prev.toRestore,
      aliasLinksToRestore: prev.aliasLinksToRestore,
      conflicts: prev.conflicts
    }
  })
}

export function applyRestoreAction(input: { previewToken: string }): SkillRestoreApply {
  return runSanitizedSkillOp(() => {
    const rec = consumePreviewToken(input?.previewToken, 'restore')
    if (rec.skillIds.length === 0) {
      return {
        dryRun: false,
        manifestRevision: rec.manifestRevision,
        restored: [],
        partial: [],
        conflicts: [],
        errors: [],
        cleanupPending: [],
        restoredAliasLabels: [],
        items: []
      }
    }
    return restoreSkills(rec.skillIds, {
      expectedRevision: rec.manifestRevision,
      expectedPackageHashes: rec.packageHashes,
      expectedVaultPlans: rec.planHashes
    })
  })
}

export function previewProjectionAction(input: {
  botHandle: string
  profileName?: string | null
  skillIds?: string[] | null
}): SkillProjectionPreview {
  return runSanitizedSkillOp(() => {
    const target = resolveActiveBotByHandle(input.botHandle)
    const skillIds = input.skillIds?.slice() ?? null
    const profileName = input.profileName ?? null
    const prev = previewBotProjection(target.dirName, skillIds, profileName, { expectedBotId: target.botId })
    const { token, expiresAt } = issuePreviewToken('projection', { target, skillIds, profileName, planHash: prev.planHash })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      botHandle: target.botHandle,
      displayName: target.displayName,
      profileName: prev.profileName,
      manifestRevision: prev.manifestRevision,
      toAdd: prev.toAdd,
      toUpdate: prev.toUpdate,
      toKeep: prev.toKeep,
      toRemove: prev.toRemove,
      missing: prev.missing,
      manualConflicts: prev.manualConflicts,
      recovery: prev.recovery
    }
  })
}

export function applyProjectionAction(input: { previewToken: string }): SkillProjectionApply {
  return runSanitizedSkillOp(() => {
    const { target, skillIds, profileName, planHash } = consumePreviewToken(input?.previewToken, 'projection')
    const res = applyBotProjection(target.dirName, skillIds, profileName, {
      expectedBotId: target.botId,
      expectedPlanHash: planHash,
      verifyBotActive: () => assertBotStillActive(target)
    })
    return {
      dryRun: false,
      botHandle: target.botHandle,
      displayName: target.displayName,
      profileName: res.profileName,
      manifestRevision: res.manifestRevision,
      added: res.added,
      updated: res.updated,
      removed: res.removed,
      missing: res.missing,
      manualConflicts: res.manualConflicts,
      items: res.items,
      cleanupPending: res.cleanupPending
    }
  })
}

export function previewClearProjectionAction(input: { botHandle: string }): SkillClearProjectionPreview {
  return runSanitizedSkillOp(() => {
    const target = resolveActiveBotByHandle(input.botHandle)
    const prev = previewClearBotProjection(target.dirName, { expectedBotId: target.botId })
    const { token, expiresAt } = issuePreviewToken('clear_projection', {
      target,
      skillIds: null,
      profileName: null,
      planHash: prev.planHash
    })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      botHandle: target.botHandle,
      displayName: target.displayName,
      manifestRevision: prev.manifestRevision,
      toRemove: prev.toRemove,
      manualConflicts: prev.manualConflicts,
      preservedManualSkills: prev.preservedManualSkills,
      recovery: prev.recovery
    }
  })
}

export function applyClearProjectionAction(input: { previewToken: string }): SkillClearProjectionApply {
  return runSanitizedSkillOp(() => {
    const { target, planHash } = consumePreviewToken(input?.previewToken, 'clear_projection')
    const res = clearBotProjection(target.dirName, {
      expectedBotId: target.botId,
      expectedPlanHash: planHash,
      verifyBotActive: () => assertBotStillActive(target)
    })
    return {
      dryRun: false,
      botHandle: target.botHandle,
      displayName: target.displayName,
      manifestRevision: res.manifestRevision,
      removed: res.removed,
      manualConflicts: res.manualConflicts,
      preservedManualSkills: res.preservedManualSkills,
      items: res.items,
      cleanupPending: res.cleanupPending
    }
  })
}

export function previewMaintenanceAction(input: SkillMaintenanceInput): SkillMaintenancePreview {
  return runSanitizedSkillOp(() => {
    let displayName: string | null = null
    let intent: MaintenanceIntent
    let preview
    if (input?.kind === 'bot_recovery') {
      const target = resolveActiveBotByHandle(input.botHandle)
      preview = previewBotRecovery(target.dirName, { expectedBotId: target.botId })
      displayName = target.displayName
      intent = { kind: input.kind, target, planHash: preview.planHash }
    } else if (input?.kind === 'vault_recovery' || input?.kind === 'migration') {
      preview = previewVaultMaintenance(input.skillId, input.kind === 'migration' ? 'migrate' : 'recover')
      intent = { kind: input.kind, skillId: input.skillId, planHash: preview.planHash }
    } else {
      throw Object.assign(new Error('Unknown maintenance action'), { code: 'INVALID_PARAMS' })
    }
    const issued = preview.reason ? null : issuePreviewToken('maintenance', intent)
    return {
      skillId: preview.skillId, displayName, mode: preview.mode, reason: preview.reason,
      previewToken: issued?.token ?? null, expiresAt: issued?.expiresAt ?? null
    }
  })
}

export function applyMaintenanceAction(input: { previewToken: string }): SkillMaintenanceReceipt {
  return runSanitizedSkillOp(() => {
    const approved = consumePreviewToken(input?.previewToken, 'maintenance')
    if (approved.kind === 'bot_recovery') {
      const { target, planHash } = approved
      return applyBotRecovery(target.dirName, {
        expectedBotId: target.botId, expectedPlanHash: planHash,
        verifyBotActive: () => assertBotStillActive(target)
      })
    }
    return applyVaultMaintenance(approved.skillId, approved.kind === 'migration' ? 'migrate' : 'recover', {
      expectedPlanHash: approved.planHash
    })
  })
}

export function previewRefreshDisciplineAction(
  options: { bundleDir?: string } = {}
): DisciplineRefreshPreview {
  return runSanitizedSkillOp(() => {
    const bundleDir = options.bundleDir ?? resolveBundledDisciplineDir()
    const sync = inspectBundledDisciplineSync(bundleDir, { botsDir: resolveBotsDir() })
    const activeLookup = queryActiveOrcaBots()
    const affectedBots: DisciplineRefreshIntent['affectedBots'] = []
    const previewBots: DisciplineRefreshPreview['affectedBots'] = []

    for (const bot of sync.outdatedBots) {
      if (!bot.botId) continue
      const live = activeLookup.available ? activeLookup.byId.get(bot.botId) : undefined
      if (activeLookup.available && !live) continue
      const botName = live?.name ?? bot.botName
      const handleRec = getOrAssignBotHandle(bot.botId, bot.dirName)
      const displayName = formatSkillBotDisplayName(botName, bot.botId, bot.dirName)
      affectedBots.push({
        botHandle: handleRec.botHandle,
        botId: bot.botId,
        dirName: bot.dirName,
        botName,
        profile: bot.profile
      })
      previewBots.push({
        botHandle: handleRec.botHandle,
        botName,
        displayName,
        profile: bot.profile,
        currentSha256: bot.currentSha256
      })
    }

    const needsRefresh = sync.vaultNeedsUpdate || affectedBots.length > 0
    const issued = needsRefresh
      ? issuePreviewToken('refresh_discipline', {
          bundleDir,
          bundledPackageSha256: sync.bundledPackageSha256,
          vaultManifestRevision: sync.vaultManifestRevision,
          vaultNeedsUpdate: sync.vaultNeedsUpdate,
          affectedBots
        })
      : null

    return {
      dryRun: true,
      previewToken: issued?.token ?? null,
      expiresAt: issued?.expiresAt ?? null,
      skillId: sync.skillId,
      oldSha256: sync.currentSourceSha256,
      newSha256: sync.bundledSha256,
      vaultNeedsUpdate: sync.vaultNeedsUpdate,
      affectedBots: previewBots,
      needsRefresh
    }
  })
}

export function applyRefreshDisciplineAction(input: { previewToken: string }): DisciplineRefreshApply {
  return runSanitizedSkillOp(() => {
    const intent = consumePreviewToken(input?.previewToken, 'refresh_discipline')
    const botsDir = resolveBotsDir()
    const skillOpts = { botsDir }
    const vaultResult = refreshVaultDisciplineSkill(intent.bundleDir, {
      ...skillOpts,
      expectedRevision: intent.vaultManifestRevision,
      expectedBundledPackageSha256: intent.bundledPackageSha256
    })

    const updatedBots: string[] = []
    const failedBots: Array<{ botName: string; reason: string }> = []
    const skillPaths = resolveSkillPaths(skillOpts)

    for (const bot of intent.affectedBots) {
      try {
        const disk = resolveUniqueBotDir(skillPaths, bot.botId)
        if (disk.botDirName !== bot.dirName) {
          failedBots.push({ botName: bot.botName, reason: 'BOT_IDENTITY_MISMATCH' })
          continue
        }
        refreshBotDisciplineSkill(disk.botDirName, {
          ...skillOpts,
          expectedBotId: bot.botId
        })
        updatedBots.push(bot.botName)
      } catch (err) {
        const code = isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR'
        failedBots.push({ botName: bot.botName, reason: code })
      }
    }

    return {
      dryRun: false,
      skillId: DISCIPLINE_SKILL_ID,
      vaultUpdated: vaultResult.updated,
      manifestRevision: vaultResult.manifestRevision,
      previousSha256: vaultResult.previousSha256,
      newSha256: vaultResult.newSha256,
      updatedBots,
      failedBots
    }
  })
}
