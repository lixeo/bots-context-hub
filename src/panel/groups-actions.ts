// Groups command center actions: overview refresh, group selection, dry-run preview, and per-Bot atomic apply.
import { plugin, read, set } from 'orca'
import { RPC_ACTIONS } from '../rpc-actions'
import { loadComplianceAudit } from './compliance-actions'
import { isPreviewExpired, toErrorMessage } from './format'
import { loadSkillInventory } from './skills-actions'
import {
  groupApplyBusy,
  groupApplyError,
  groupApplyNotice,
  groupsError,
  groupsLoading,
  groupsOverviewAtom,
  pendingGroupApplyPreview,
  selectedGroupIdAtom
} from './state'

let groupsSeq = 0

export function cancelGroupApplyPreview(): void {
  set(pendingGroupApplyPreview, null)
  set(groupApplyError, null)
}

export function selectGroup(groupId: string): void {
  set(selectedGroupIdAtom, groupId)
  set(pendingGroupApplyPreview, null)
  set(groupApplyError, null)
  set(groupApplyNotice, null)
}

export async function loadGroupsOverview(refresh = false): Promise<void> {
  const seq = ++groupsSeq
  set(groupsLoading, true)
  set(groupsError, null)
  try {
    const overview = await plugin.request(RPC_ACTIONS.GROUPS_OVERVIEW, { refresh })
    if (seq !== groupsSeq) return
    set(groupsOverviewAtom, overview)
    const curSelected = read(selectedGroupIdAtom)
    if (overview.groups.length === 0) {
      set(selectedGroupIdAtom, '')
    } else if (!overview.groups.some((g) => g.id === curSelected)) {
      set(selectedGroupIdAtom, overview.groups[0].id)
    }
  } catch (err) {
    if (seq !== groupsSeq) return
    set(groupsError, toErrorMessage(err))
  } finally {
    if (seq === groupsSeq) {
      set(groupsLoading, false)
    }
  }
}

export async function requestGroupApplyPreview(groupId: string): Promise<void> {
  if (!groupId || read(groupApplyBusy)) return
  set(pendingGroupApplyPreview, null)
  set(groupApplyError, null)
  set(groupApplyNotice, null)
  set(groupApplyBusy, true)
  try {
    const preview = await plugin.request(RPC_ACTIONS.GROUPS_APPLY_PREVIEW, { groupId })
    set(pendingGroupApplyPreview, preview)
  } catch (err) {
    set(groupApplyError, `生成整组预览失败：${toErrorMessage(err)}`)
  } finally {
    set(groupApplyBusy, false)
  }
}

export async function confirmGroupApply(): Promise<void> {
  const preview = read(pendingGroupApplyPreview)
  if (!preview || !preview.planToken || read(groupApplyBusy)) return
  if (preview.expiresAt && isPreviewExpired(preview.expiresAt)) {
    set(pendingGroupApplyPreview, null)
    set(groupApplyError, '整组对齐预览已过期，请重新生成预览。')
    return
  }

  const { groupId, planToken } = preview
  set(pendingGroupApplyPreview, null)
  set(groupApplyBusy, true)
  set(groupApplyError, null)
  try {
    const res = await plugin.request(RPC_ACTIONS.GROUPS_APPLY_CONFIRM, { groupId, planToken })
    const details = res.results.map((r) => {
      const parts = [`MCP:${r.mcpStatus}`, `L1:${r.disciplineStatus}`]
      if (r.errorCode) parts.push(`错误:${r.errorCode}`)
      return `${r.botName}（${parts.join(' · ')}）`
    })
    set(groupApplyNotice, {
      message: `群组「${res.groupName}」执行完成：成功 ${res.succeededCount} · 无变更 ${res.unchangedCount} · 失败/部分 ${res.failedCount}${res.vaultDisciplineUpdated ? ' · Vault 纪律技能已更新' : ''}。`,
      warning: res.failedCount > 0,
      details
    })
    void loadGroupsOverview(true)
    void loadComplianceAudit(true)
    void loadSkillInventory()
  } catch (err) {
    set(groupApplyError, `执行整组规则对齐失败：${toErrorMessage(err)}`)
  } finally {
    set(groupApplyBusy, false)
  }
}
