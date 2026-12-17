// Whole-group Dry-Run preview and per-Bot atomic apply (MCP shim + Vault discipline refresh).
// Semantics: "单 Bot 原子，跨 Bot 逐项回报"; NEVER touches SOUL.md, remote members, or unselected bots.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveShimPaths, type ShimPathOptions } from '../../mcp/shim-runtime.mjs'
import {
  applyBotProjection,
  DISCIPLINE_SKILL_ID,
  inspectBundledDisciplineSync,
  refreshBotDisciplineSkill,
  refreshVaultDisciplineSkill,
  resolveSkillPaths,
  resolveUniqueBotDir,
  type SkillStoreOptions
} from '../../mcp/skills-store.mjs'
import {
  applyBotMigrationPlan,
  ensureShimsAndPointer,
  prepareBotMigrationPlan,
  type MigrationPlan
} from '../migration'
import {
  resolveBotsDir,
  resolveBundledDisciplineDir,
  resolveMcpServerPath,
  resolvePluginRootDir
} from '../plugin-paths'
import type {
  GroupApplyBotResult,
  GroupApplyConfirmResult,
  GroupApplyMemberPlan,
  GroupApplyPreview
} from '../protocol'
import { clearToolsCache, isRecord, localCommandSupport } from './compliance'
import { buildGroupsOverview, type GroupsReadOptions } from './groups'
import { toSanitizedSkillError } from './skill-preview'

const GROUP_PLAN_TTL_MS = 5 * 60 * 1000
export const GROUP_APPLY_TRANSACTION_NOTICE =
  '单 Bot 原子，跨 Bot 逐项回报；绝不修改 SOUL.md、远端成员或未归属本组的 Bot。'

interface PlannedBotExecution {
  botId: string
  botName: string
  dirName: string | null
  mcpPlan: MigrationPlan | null
  mcpAction: GroupApplyMemberPlan['mcpAction']
  disciplineAction: GroupApplyMemberPlan['disciplineAction']
  targetProfile: string | null
}

interface StoredGroupPlan {
  token: string
  groupId: string
  groupName: string
  expiresAt: number
  botsDir: string
  vaultDir?: string
  globalSkillsDir?: string
  bundleDir: string
  vaultNeedsUpdate: boolean
  vaultManifestRevision: number
  bundledPackageSha256: string | null
  executions: PlannedBotExecution[]
}

let activeGroupPlan: StoredGroupPlan | null = null

export function resetActiveGroupPlan(): void {
  activeGroupPlan = null
}

export function invalidateGroupPlanToken(token: string | null | undefined): boolean {
  if (!token || !activeGroupPlan || activeGroupPlan.token !== token) return false
  activeGroupPlan = null
  return true
}

export interface GroupApplyOptions extends GroupsReadOptions, ShimPathOptions {
  bundleDir?: string
  vaultDir?: string
  globalSkillsDir?: string
}

function buildSkillStoreOptions(options: GroupApplyOptions, botsDir: string): SkillStoreOptions {
  const skillOpts: SkillStoreOptions = { botsDir }
  if (options.vaultDir) skillOpts.vaultDir = options.vaultDir
  if (options.globalSkillsDir) skillOpts.globalSkillsDir = options.globalSkillsDir
  return skillOpts
}

export async function previewGroupApplyAction(
  input: { groupId: string },
  options: GroupApplyOptions = {}
): Promise<GroupApplyPreview> {
  const groupId = typeof input?.groupId === 'string' ? input.groupId.trim() : ''
  if (!groupId) {
    throw toSanitizedSkillError({ code: 'INVALID_PARAMS' })
  }

  const overview = await buildGroupsOverview(options)
  const group = overview.groups.find((g) => g.id === groupId)
  if (!group) {
    throw toSanitizedSkillError({ code: 'NOT_FOUND' })
  }

  const botsDir = options.botsDir ?? resolveBotsDir()
  const bundleDir = options.bundleDir ?? resolveBundledDisciplineDir()
  const skillOpts = buildSkillStoreOptions(options, botsDir)
  const skillPaths = resolveSkillPaths(skillOpts)
  const shimPaths = resolveShimPaths(options)
  const server = options.auditOptions?.serverPath ?? resolveMcpServerPath()
  const { runtime } = localCommandSupport(server)

  let vaultNeedsUpdate = false
  let vaultManifestRevision = 0
  let bundledPackageSha256: string | null = null
  const outdatedByBotId = new Set<string>()
  const bundleReadable = fs.existsSync(path.join(bundleDir, 'SKILL.md'))

  if (bundleReadable) {
    try {
      const sync = inspectBundledDisciplineSync(bundleDir, skillOpts)
      vaultNeedsUpdate = sync.vaultNeedsUpdate
      vaultManifestRevision = sync.vaultManifestRevision
      bundledPackageSha256 = sync.bundledPackageSha256
      for (const bot of sync.outdatedBots) {
        if (bot.botId) outdatedByBotId.add(bot.botId)
      }
    } catch {
      // Degrade gracefully when Vault is unreadable; still allow MCP planning.
    }
  }

  const groupIdByName = new Map(overview.groups.map((g) => [g.name, g.id]))
  const memberPlans: GroupApplyMemberPlan[] = []
  const executions: PlannedBotExecution[] = []
  const sharedMemberWarnings: GroupApplyPreview['sharedMemberWarnings'] = []
  const skippedInactiveMembers: GroupApplyPreview['skippedInactiveMembers'] = []

  let mcpActionCount = 0
  let disciplineActionCount = 0
  let profileHintCount = 0

  for (const member of group.members) {
    if (!member.activeInOrca) {
      skippedInactiveMembers.push({
        botId: member.botId,
        botName: member.botName,
        reason: '当前未在 Orca 实时注册表中处于活跃状态，已跳过本地写入。'
      })
      continue
    }

    const sharedWithGroups = member.sharedGroupNames.map((otherName) => ({
      groupId: groupIdByName.get(otherName) ?? otherName,
      groupName: otherName
    }))
    if (sharedWithGroups.length > 0) {
      sharedMemberWarnings.push({
        botId: member.botId,
        botName: member.botName,
        otherGroupNames: member.sharedGroupNames
      })
    }

    let diskDirName = member.dirName
    let diskBotRoot: string | null = null
    try {
      const disk = resolveUniqueBotDir(skillPaths, member.botId)
      diskDirName = disk.botDirName
      diskBotRoot = disk.botDir
    } catch {
      diskBotRoot = null
    }

    // 1. Plan MCP shim migration / initial attach (strictly read-only).
    let mcpPlan: MigrationPlan | null = null
    let mcpAction: GroupApplyMemberPlan['mcpAction'] = 'noop'
    let mcpBeforeMode: GroupApplyMemberPlan['mcpBeforeMode'] =
      member.mcpStatus === 'attached_current' && member.attachmentMode === 'shim'
        ? 'shim'
        : member.mcpStatus === 'attached_current'
          ? 'direct'
          : member.mcpStatus === 'attached_stale_version'
            ? 'stale'
            : member.mcpStatus === 'missing'
              ? 'missing'
              : 'unknown'
    let mcpAfterMode: GroupApplyMemberPlan['mcpAfterMode'] = 'unchanged'
    let note: string | null = null

    const wantsMcpChange =
      member.mcpStatus === 'missing' ||
      member.mcpStatus === 'attached_stale_version' ||
      member.canMigrateToShim

    if (wantsMcpChange) {
      if (!runtime.meetsRequirement) {
        mcpAction = 'blocked'
        note = '未检测到 Node 24+ 或内置 Electron 运行时，无法迁移 MCP。'
      } else if (!diskBotRoot || !diskDirName) {
        mcpAction = 'blocked'
        note = '未找到唯一本地 Bot 目录，已跳过 MCP 写入。'
      } else {
        try {
          const plan = prepareBotMigrationPlan(
            [
              {
                botId: member.botId,
                dirName: diskDirName,
                botName: member.botName,
                botRoot: diskBotRoot,
                mcpStatus: member.mcpStatus,
                attachmentMode: member.attachmentMode
              }
            ],
            runtime,
            shimPaths.mcpShimPath,
            true
          )
          const item = plan.items[0]
          if (item && (item.action === 'migrate' || item.action === 'attach')) {
            mcpPlan = plan
            mcpAction = item.action
            mcpBeforeMode = item.beforeMode
            mcpAfterMode = 'shim'
            mcpActionCount += 1
          }
        } catch (err) {
          mcpAction = 'blocked'
          const code = isRecord(err) && typeof err.code === 'string' ? err.code : 'UNSUPPORTED_MCP_STATE'
          note = `MCP 预检受阻（${code}），已保护现有配置。`
        }
      }
    }

    // 2. Plan L1 discipline skill refresh / initial projection (strictly read-only).
    let disciplineAction: GroupApplyMemberPlan['disciplineAction'] = 'noop'
    if (member.disciplineOutdated || outdatedByBotId.has(member.botId)) {
      if (bundleReadable && diskDirName) {
        disciplineAction = 'refresh'
        disciplineActionCount += 1
      } else {
        disciplineAction = 'blocked'
      }
    } else if (member.l1Status === 'missing') {
      if (bundleReadable && diskDirName) {
        disciplineAction = 'project'
        disciplineActionCount += 1
      } else {
        disciplineAction = 'blocked'
      }
    }

    // 3. Role profile hint (advisory, preserves existing profile if present).
    const suggestedProfile = member.profile ?? 'group-common'
    if (!member.profile) {
      profileHintCount += 1
    }

    memberPlans.push({
      botId: member.botId,
      botName: member.botName,
      dirName: diskDirName,
      mcpAction,
      mcpBeforeMode,
      mcpAfterMode,
      disciplineAction,
      currentProfile: member.profile,
      suggestedProfile,
      sharedWithGroups,
      note
    })

    executions.push({
      botId: member.botId,
      botName: member.botName,
      dirName: diskDirName,
      mcpPlan,
      mcpAction,
      disciplineAction,
      targetProfile: suggestedProfile
    })
  }

  const hasActionableChanges = vaultNeedsUpdate || mcpActionCount > 0 || disciplineActionCount > 0
  const now = (options.now ?? Date.now)()
  let planToken: string | null = null
  let expiresAt: number | null = null

  if (hasActionableChanges) {
    planToken = crypto.randomBytes(24).toString('base64url')
    expiresAt = now + GROUP_PLAN_TTL_MS
    activeGroupPlan = {
      token: planToken,
      groupId: group.id,
      groupName: group.name,
      expiresAt,
      botsDir,
      vaultDir: options.vaultDir,
      globalSkillsDir: options.globalSkillsDir,
      bundleDir,
      vaultNeedsUpdate,
      vaultManifestRevision,
      bundledPackageSha256,
      executions
    }
  } else {
    activeGroupPlan = null
  }

  return {
    dryRun: true,
    groupId: group.id,
    groupName: group.name,
    planToken,
    expiresAt,
    hasActionableChanges,
    vaultDisciplineNeedsUpdate: vaultNeedsUpdate,
    mcpActionCount,
    disciplineActionCount,
    profileHintCount,
    memberPlans,
    sharedMemberWarnings,
    remoteReadOnlyMembers: group.remoteMembers,
    skippedInactiveMembers,
    transactionNotice: GROUP_APPLY_TRANSACTION_NOTICE
  }
}

export function confirmGroupApplyAction(
  input: { groupId: string; planToken: string },
  options: ShimPathOptions & { now?: () => number } = {}
): GroupApplyConfirmResult {
  const groupId = typeof input?.groupId === 'string' ? input.groupId.trim() : ''
  const planToken = typeof input?.planToken === 'string' ? input.planToken.trim() : ''
  const now = (options.now ?? Date.now)()

  const stored = activeGroupPlan
  if (!stored || !planToken || stored.token !== planToken || stored.groupId !== groupId || stored.expiresAt <= now) {
    activeGroupPlan = null
    throw toSanitizedSkillError({ code: 'PREVIEW_STALE' })
  }
  activeGroupPlan = null

  const skillOpts: SkillStoreOptions = { botsDir: stored.botsDir }
  if (stored.vaultDir) skillOpts.vaultDir = stored.vaultDir
  if (stored.globalSkillsDir) skillOpts.globalSkillsDir = stored.globalSkillsDir
  const skillPaths = resolveSkillPaths(skillOpts)

  // Step 1: If Vault discipline source needs update, refresh it first via two-phase atomic Vault op.
  let vaultDisciplineUpdated = false
  let vaultErrorCode: string | null = null
  const needsAnyDiscipline =
    stored.vaultNeedsUpdate || stored.executions.some((ex) => ex.disciplineAction === 'refresh' || ex.disciplineAction === 'project')

  if (needsAnyDiscipline && stored.bundledPackageSha256) {
    try {
      const vaultRes = refreshVaultDisciplineSkill(stored.bundleDir, {
        ...skillOpts,
        expectedRevision: stored.vaultManifestRevision,
        expectedBundledPackageSha256: stored.bundledPackageSha256
      })
      vaultDisciplineUpdated = vaultRes.updated
    } catch (err) {
      vaultErrorCode = isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR'
    }
  }

  // Step 2: Materialize shims/pointer once before per-Bot MCP migration if needed.
  const anyMcpWrites = stored.executions.some((ex) => ex.mcpPlan !== null)
  let shimErrorCode: string | null = null
  if (anyMcpWrites) {
    try {
      ensureShimsAndPointer({
        ...options,
        pluginRootDir: resolvePluginRootDir()
      })
    } catch (err) {
      shimErrorCode = isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR'
    }
  }

  // Step 3: Execute per-Bot atomically and record independent results ledger.
  const results: GroupApplyBotResult[] = []
  let succeededCount = 0
  let unchangedCount = 0
  let failedCount = 0
  let anyMcpCommitted = false

  for (const exec of stored.executions) {
    let mcpStatus: GroupApplyBotResult['mcpStatus'] = 'unchanged'
    let mcpTxId: string | null = null
    let disciplineStatus: GroupApplyBotResult['disciplineStatus'] = 'unchanged'
    let errorCode: string | null = null

    if (exec.mcpPlan) {
      if (shimErrorCode) {
        mcpStatus = 'failed'
        errorCode = shimErrorCode
      } else {
        try {
          const applied = applyBotMigrationPlan(exec.mcpPlan, {
            ...options,
            botsDir: stored.botsDir
          })
          mcpTxId = applied.txId || null
          const botRes = applied.bots[0]
          if (botRes?.status === 'migrated') {
            mcpStatus = 'migrated'
            anyMcpCommitted = true
          } else if (botRes?.status === 'attached') {
            mcpStatus = 'attached'
            anyMcpCommitted = true
          } else {
            mcpStatus = 'unchanged'
          }
        } catch (err) {
          mcpStatus = 'failed'
          errorCode = isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR'
        }
      }
    } else if (exec.mcpAction === 'blocked') {
      mcpStatus = 'skipped'
    }

    if (exec.disciplineAction === 'refresh' || exec.disciplineAction === 'project') {
      if (vaultErrorCode) {
        disciplineStatus = 'failed'
        errorCode = errorCode ?? vaultErrorCode
      } else {
        try {
          const disk = resolveUniqueBotDir(skillPaths, exec.botId)
          if (exec.dirName && disk.botDirName !== exec.dirName) {
            disciplineStatus = 'failed'
            errorCode = errorCode ?? 'BOT_IDENTITY_MISMATCH'
          } else if (exec.disciplineAction === 'refresh') {
            refreshBotDisciplineSkill(disk.botDirName, {
              ...skillOpts,
              expectedBotId: exec.botId
            })
            disciplineStatus = 'refreshed'
          } else {
            applyBotProjection(disk.botDirName, [DISCIPLINE_SKILL_ID], exec.targetProfile ?? 'group-common', {
              ...skillOpts,
              expectedBotId: exec.botId
            })
            disciplineStatus = 'projected'
          }
        } catch (err) {
          disciplineStatus = 'failed'
          errorCode = errorCode ?? (isRecord(err) && typeof err.code === 'string' ? err.code : 'IO_ERROR')
        }
      }
    } else if (exec.disciplineAction === 'blocked') {
      disciplineStatus = 'skipped'
    }

    const didChange =
      mcpStatus === 'migrated' ||
      mcpStatus === 'attached' ||
      disciplineStatus === 'refreshed' ||
      disciplineStatus === 'projected'
    const didFail = mcpStatus === 'failed' || disciplineStatus === 'failed'

    const overallStatus: GroupApplyBotResult['overallStatus'] =
      didFail && didChange ? 'partial' : didFail ? 'failed' : didChange ? 'updated' : 'unchanged'

    if (overallStatus === 'updated') succeededCount += 1
    else if (overallStatus === 'unchanged') unchangedCount += 1
    else failedCount += 1

    results.push({
      botId: exec.botId,
      botName: exec.botName,
      mcpStatus,
      mcpTxId,
      disciplineStatus,
      overallStatus,
      errorCode
    })
  }

  if (anyMcpCommitted) {
    clearToolsCache()
  }

  return {
    dryRun: false,
    groupId: stored.groupId,
    groupName: stored.groupName,
    transactionNotice: GROUP_APPLY_TRANSACTION_NOTICE,
    vaultDisciplineUpdated,
    succeededCount,
    unchangedCount,
    failedCount,
    results
  }
}
