// Tab 4 Skill Governance dry-run preview and apply actions (archive, restore, projection, maintenance, discipline).
import { plugin, read, set } from 'orca'
import type {
  DisciplineRefreshApply,
  DisciplineRefreshPreview,
  SkillArchiveApply,
  SkillArchivePreview,
  SkillCategory,
  SkillClearProjectionApply,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillMaintenanceInput,
  SkillMaintenancePreview,
  SkillMaintenanceReceipt,
  SkillOperationItem,
  SkillProjectionApply,
  SkillProjectionPreview,
  SkillRestoreApply,
  SkillRestorePreview
} from '../protocol'
import { RPC_ACTIONS } from '../rpc-actions'
import {
  canConfirmClearProjection,
  canConfirmProjection,
  describeSkillBlocker,
  isPreviewExpired,
  toErrorMessage
} from './format'
import {
  archiveCategory,
  archivePrefix,
  LOW_FREQ_ORCA_SKILL_IDS,
  pendingArchivePreview,
  pendingClearPreview,
  pendingDisciplineRefresh,
  pendingMaintenance,
  pendingProjectionPreview,
  pendingRestorePreview,
  revokePreview,
  selectedArchiveIds,
  selectedProjectionBotHandle,
  selectedProjectionProfile,
  skillsActionError,
  skillsActionNotice,
  skillsError,
  skillsInventoryAtom,
  skillsLoading,
  skillsPreviewBusy,
  skillsWriting
} from './state'
import { loadComplianceAudit } from './compliance-actions'
import { loadUsageMetrics } from './usage-actions'

let skillsSeq = 0
let skillsPreviewSeq = 0

export function invalidatePendingSkillPreviews(): void {
  const pending = read(pendingArchivePreview) ?? read(pendingRestorePreview) ?? read(pendingProjectionPreview)
    ?? read(pendingClearPreview) ?? read(pendingMaintenance) ?? read(pendingDisciplineRefresh)
  revokePreview(pending?.previewToken)
  skillsPreviewSeq += 1
  set(skillsPreviewBusy, false)
  set(pendingArchivePreview, null)
  set(pendingRestorePreview, null)
  set(pendingProjectionPreview, null)
  set(pendingClearPreview, null)
  set(pendingMaintenance, null)
  set(pendingDisciplineRefresh, null)
}

export function skillActionsUnavailable(): boolean {
  return read(skillsWriting) || read(skillsLoading) || Boolean(read(skillsError)) || !read(skillsInventoryAtom)
}

export function showSkillReceipt(message: string, items: SkillOperationItem[], conflicts: number): void {
  const pending = items.filter((item) => item.status === 'recoverable_error')
  const skipped = items.filter((item) => item.status === 'skipped')
  const rejected = items.filter((item) => item.status === 'conflict')
  const cleanup = items.filter((item) => item.reason === 'CLEANUP_PENDING')
  const retained = items.filter((item) => item.reason === 'UNVERIFIED_SCRATCH_RETAINED')
  const details = [
    pending.length ? `待重试 ${pending.map((item) => item.skillId).join('、')}` : '',
    skipped.length ? `未执行 ${skipped.map((item) => item.skillId).join('、')}` : '',
    rejected.length ? `有冲突 ${rejected.map((item) => item.skillId).join('、')}` : '',
    cleanup.length ? `数据已提交，私有副本待清扫 ${cleanup.map((item) => item.skillId).join('、')}` : '',
    retained.length ? `已保留无法核验归属的暂存内容 ${retained.map((item) => item.skillId).join('、')}` : ''
  ].filter(Boolean)
  set(skillsActionNotice, {
    message: details.length ? `${message} ${details.join('。')}。` : message,
    warning: details.length > 0 || conflicts > 0
  })
}

export async function loadSkillInventory(): Promise<void> {
  const seq = ++skillsSeq
  invalidatePendingSkillPreviews()
  set(skillsLoading, true)
  set(skillsError, null)
  try {
    const inv = await plugin.request(RPC_ACTIONS.SKILLS_INVENTORY)
    if (seq !== skillsSeq) return
    set(skillsInventoryAtom, inv)

    const globalIdSet = new Set(inv.globalSkills.map((s) => s.skillId))
    const filteredSelected = read(selectedArchiveIds).filter((id) => globalIdSet.has(id))
    set(selectedArchiveIds, filteredSelected)

    const activeBots = inv.activeBotCheckAvailable ? inv.bots.filter((b) => b.activeInOrca) : []
    const profileKeys = Object.keys(inv.profiles)
    const savedProfileFor = (bot: SkillGovernanceInventory['bots'][number] | undefined): string =>
      bot?.profile && profileKeys.includes(bot.profile) ? bot.profile : ''

    const curBotHandle = read(selectedProjectionBotHandle)
    const curProfile = read(selectedProjectionProfile)
    if (activeBots.length > 0) {
      const existingBot = activeBots.find((b) => b.botHandle === curBotHandle)
      if (!existingBot) {
        set(selectedProjectionBotHandle, activeBots[0].botHandle)
        set(selectedProjectionProfile, savedProfileFor(activeBots[0]))
      } else if (curProfile && !profileKeys.includes(curProfile)) {
        set(selectedProjectionProfile, savedProfileFor(existingBot))
      }
    } else {
      set(selectedProjectionBotHandle, '')
      set(selectedProjectionProfile, '')
    }
  } catch (err) {
    if (seq !== skillsSeq) return
    invalidatePendingSkillPreviews()
    set(skillsError, toErrorMessage(err))
  } finally {
    if (seq === skillsSeq) {
      set(skillsLoading, false)
    }
  }
}

export function selectArchiveGroup(ids: string[], selected: boolean): void {
  if (skillActionsUnavailable() || read(skillsPreviewBusy)) return
  invalidatePendingSkillPreviews()
  set(skillsActionError, null)
  const next = new Set(read(selectedArchiveIds))
  for (const id of ids) {
    if (selected) next.add(id)
    else next.delete(id)
  }
  set(selectedArchiveIds, [...next])
}

export function getGlobalSkillReferences(
  inv: SkillGovernanceInventory,
  skill: SkillGovernanceInventory['globalSkills'][number]
): { bots: string[]; profiles: string[]; referenced: boolean } {
  const bots =
    Array.isArray(skill.referencedByBots)
      ? skill.referencedByBots
      : inv.bots
          .filter((b) => b.activeInOrca && b.managedSkills.some((m) => m.skillId === skill.skillId))
          .map((b) => b.botName)
  const profiles =
    Array.isArray(skill.referencedByProfiles)
      ? skill.referencedByProfiles
      : Object.entries(inv.profiles)
          .filter(([, ids]) => ids.includes(skill.skillId))
          .map(([name]) => name)
  return { bots, profiles, referenced: bots.length > 0 || profiles.length > 0 }
}

export function applyArchiveQuickFilter(inv: SkillGovernanceInventory, mode: 'low-freq-orca' | 'excess'): void {
  if (mode === 'low-freq-orca') {
    selectArchiveGroup(
      inv.globalSkills
        .filter((s) => LOW_FREQ_ORCA_SKILL_IDS.has(s.skillId) && !getGlobalSkillReferences(inv, s).referenced)
        .map((s) => s.skillId),
      true
    )
    return
  }
  const excessCount = Math.max(0, inv.globalCount - inv.healthyLimit)
  const priority = (cat: SkillCategory, id: string): number => {
    if (cat === 'pstack-principle') return 1
    if (LOW_FREQ_ORCA_SKILL_IDS.has(id)) return 2
    if (cat === 'pstack-workflow') return 3
    if (cat === 'custom') return 4
    if (cat === 'orca-bundled') return 5
    return 99
  }
  const candidates = inv.globalSkills
    .filter((s) => s.category !== 'bot-discipline' && !getGlobalSkillReferences(inv, s).referenced)
    .slice()
    .sort((a, b) => {
      const diff = priority(a.category, a.skillId) - priority(b.category, b.skillId)
      return diff !== 0 ? diff : a.skillId.localeCompare(b.skillId)
    })
  selectArchiveGroup(candidates.slice(0, excessCount).map(s => s.skillId), true)
}

export async function requestArchivePreview(ids = read(selectedArchiveIds)): Promise<void> {
  if (skillActionsUnavailable()) return
  if (ids.length === 0) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_ARCHIVE, { skillIds: ids })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingArchivePreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览归档失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmArchive(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingArchivePreview)
  if (!preview || preview.toArchive.length === 0) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '归档预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingArchivePreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.SKILLS_ARCHIVE, { previewToken })
    set(selectedArchiveIds, [])
    showSkillReceipt(
      `已归档 ${result.archived.length} 项到 Vault，移除 ${result.removedAliasLabels.length} 个别名链接。`,
      result.items, result.conflicts.length
    )
    void loadUsageMetrics()
  } catch (err) {
    set(skillsActionError, `执行归档失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

export async function requestRestorePreview(skillIds: string[] | 'all'): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_RESTORE, { skillIds })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingRestorePreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览还原失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmRestore(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingRestorePreview)
  if (!preview || preview.toRestore.length === 0) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '还原预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingRestorePreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.SKILLS_RESTORE, { previewToken })
    showSkillReceipt(
      `已完全还原 ${result.restored.length} 项到全局目录，重建 ${result.restoredAliasLabels.length} 个别名链接。`,
      result.items, result.conflicts.length
    )
    void loadUsageMetrics()
  } catch (err) {
    set(skillsActionError, `执行还原失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

export async function requestProjectionPreview(botHandle: string, profileName: string): Promise<void> {
  if (skillActionsUnavailable() || !botHandle || !profileName) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_PROJECTION, { botHandle, profileName })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingProjectionPreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览角色投影失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmProjection(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingProjectionPreview)
  if (!preview || !canConfirmProjection(preview)) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '投影预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingProjectionPreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.SKILLS_APPLY_PROJECTION, { previewToken })
    showSkillReceipt(
      `${result.displayName} 的投影已新增 ${result.added.length} 项，更新 ${result.updated.length} 项，移除 ${result.removed.length} 项。手工冲突 ${result.manualConflicts.length} 项。`,
      result.items, result.manualConflicts.length
    )
    void loadComplianceAudit()
  } catch (err) {
    set(skillsActionError, `执行投影失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

export async function requestClearProjectionPreview(botHandle: string): Promise<void> {
  if (skillActionsUnavailable() || !botHandle) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_CLEAR_PROJECTION, { botHandle })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingClearPreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览清理投影失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmClearProjection(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingClearPreview)
  if (!preview || !canConfirmClearProjection(preview)) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '清理预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingClearPreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.SKILLS_CLEAR_PROJECTION, { previewToken })
    showSkillReceipt(
      `已清理 ${result.displayName} 的 ${result.removed.length} 项受管投影，保留 ${result.preservedManualSkills.length} 项手工技能。`,
      result.items, result.manualConflicts.length
    )
    void loadComplianceAudit()
  } catch (err) {
    set(skillsActionError, `清理投影失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

export async function requestMaintenancePreview(input: SkillMaintenanceInput): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_MAINTENANCE, input)
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingMaintenance, preview)
  } catch (err) {
    if (seq === skillsPreviewSeq) set(skillsActionError, toErrorMessage(err))
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmMaintenance(): Promise<void> {
  const preview = read(pendingMaintenance)
  if (skillActionsUnavailable() || !preview?.previewToken || preview.expiresAt === null) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '维护预览已过期，请重新预览后再确认。')
    return
  }
  set(pendingMaintenance, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.SKILLS_APPLY_MAINTENANCE, { previewToken: preview.previewToken })
    const message = result.mode === 'migrate' ? `已为 ${result.skillId} 登记整树指纹。`
      : result.mode === 'restore_original' ? `已恢复 ${result.skillId} 的可信原副本并退出事务。`
        : `已退出 ${result.skillId} 的未完成事务。`
    set(skillsActionNotice, { message: result.retained ? `${message} 已登记保留的副本或公开内容。` : message, warning: result.retained })
  } catch (err) {
    set(skillsActionError, toErrorMessage(err))
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

export async function requestDisciplineRefreshPreview(): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.SKILLS_PREVIEW_REFRESH_DISCIPLINE)
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingDisciplineRefresh, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览纪律技能刷新失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

export async function confirmDisciplineRefresh(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingDisciplineRefresh)
  if (!preview || !preview.previewToken || preview.expiresAt === null) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '纪律技能刷新预览已过期，请重新预览。')
    return
  }
  const token = preview.previewToken
  set(pendingDisciplineRefresh, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const res = await plugin.request(RPC_ACTIONS.SKILLS_APPLY_REFRESH_DISCIPLINE, { previewToken: token })
    set(skillsActionNotice, {
      message: `已刷新纪律技能（${res.vaultUpdated ? 'Vault 已更新' : 'Vault 已是最新'}，同步 ${res.updatedBots.length} 个 Bot 投影${res.failedBots.length > 0 ? `，失败 ${res.failedBots.length} 个` : ''}，全程未改 SOUL.md）。`,
      warning: res.failedBots.length > 0
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(skillsActionError, `刷新纪律技能失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}
