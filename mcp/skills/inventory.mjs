// Read-only Global, Vault, Alias, and per-Bot skill governance inventory.
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_ROLE_PROFILES,
  GLOBAL_SKILLS_HEALTHY_LIMIT,
  GLOBAL_SKILLS_WARN_LIMIT,
  PROFILE_NAME_RE,
  SKILL_ID_RE
} from './constants.mjs'
import { governanceReason, hasOwn, isPlainObject, normalizeForCompare } from './args.mjs'
import { diskEntry, lstatSafe, readRegularFile, regularDirectory } from './locks.mjs'
import { formatAliasEntryLabel, formatAliasRootLabel, resolveSkillPaths } from './paths.mjs'
import { readOrcaDigestSkillIds } from './metadata.mjs'
import { computePackageManifestAndHash, readRetainedOperations, retainedSkillIds, validFingerprint } from './package.mjs'
import { findMatchingAliasRecords, scanDirectorySkills } from './catalog.mjs'
import { loadRoleProfiles, readBotManagedManifest, readVaultManifest, verifyManagedSkillTarget } from './manifest.mjs'
import { isVaultCleanup, validateVaultOperation } from './vault-ops.mjs'
import { isBotCleanup, readBotPlanState, readBotTransaction } from './bot-projection.mjs'

export function scanBotSkillsState(botRealDir) {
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
