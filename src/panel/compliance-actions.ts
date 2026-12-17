// Tab 3 Bot MCP compliance audit, local command, and one-click atomic migration actions.
import { plugin, read, set } from 'orca'
import type {
  ComplianceAudit,
  ComplianceAutoMigratePolicy,
  ComplianceMigrationApply,
  ComplianceMigrationPreview,
  ComplianceMigrationRollback,
  LocalCommandRequest
} from '../protocol'
import { RPC_ACTIONS } from '../rpc-actions'
import { isPreviewExpired, toErrorMessage } from './format'
import {
  commandError,
  commandLoading,
  complianceAtom,
  complianceError,
  complianceLoading,
  localCommand,
  migrationBusy,
  migrationError,
  migrationNotice,
  pendingMigrationPreview,
  policyBusy,
  revokePreview,
  selectedMigrateIds,
  selectedMountIds,
  selectedReattachIds
} from './state'

let complianceSeq = 0
let commandSeq = 0

export function clearLocalCommand(): void {
  commandSeq++
  set(localCommand, null)
  set(commandError, null)
  set(commandLoading, false)
}

export function selectMountIds(ids: string[]): void {
  clearLocalCommand()
  set(selectedMountIds, ids)
}

export function selectReattachIds(ids: string[]): void {
  clearLocalCommand()
  set(selectedReattachIds, ids)
}

export function selectMigrateIds(ids: string[]): void {
  const prev = read(pendingMigrationPreview)
  if (prev?.previewToken) revokePreview(prev.previewToken)
  set(pendingMigrationPreview, null)
  set(migrationError, null)
  set(selectedMigrateIds, ids)
}

export async function requestMigrationPreview(ids = read(selectedMigrateIds)): Promise<void> {
  if (read(migrationBusy) || ids.length === 0) return
  const prev = read(pendingMigrationPreview)
  if (prev?.previewToken) revokePreview(prev.previewToken)
  set(pendingMigrationPreview, null)
  set(migrationError, null)
  set(migrationNotice, null)
  set(migrationBusy, true)
  try {
    const preview = await plugin.request(RPC_ACTIONS.COMPLIANCE_PREVIEW_MIGRATE, { botIds: ids })
    set(pendingMigrationPreview, preview)
  } catch (err) {
    set(migrationError, `预览一键迁移失败: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

export async function confirmMigration(): Promise<void> {
  const preview = read(pendingMigrationPreview)
  if (!preview || read(migrationBusy)) return
  if (isPreviewExpired(preview.expiresAt)) {
    set(pendingMigrationPreview, null)
    set(migrationError, '迁移预览已过期，请重新预览后再执行。')
    return
  }
  const token = preview.previewToken
  set(pendingMigrationPreview, null)
  set(migrationBusy, true)
  set(migrationError, null)
  try {
    const res = await plugin.request(RPC_ACTIONS.COMPLIANCE_APPLY_MIGRATE, { previewToken: token })
    set(selectedMigrateIds, [])
    set(migrationNotice, {
      message: res.status === 'noop'
        ? '所选 Bot 均已处于最新稳定 Shim 挂载状态，无需写入。'
        : `已完成原子迁移 ${res.migratedCount} 项、新接入 ${res.attachedCount} 项（新会话生效，运行中会话请重开或重启空闲会话）。`,
      txId: res.txId || null,
      canRollback: res.canRollback
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(migrationError, `执行一键迁移失败（已自动回滚未完成更改）: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

export async function rollbackMigrationByTxId(txId: string): Promise<void> {
  if (!txId || read(migrationBusy)) return
  set(migrationBusy, true)
  set(migrationError, null)
  try {
    const res = await plugin.request(RPC_ACTIONS.COMPLIANCE_ROLLBACK_MIGRATE, { txId })
    set(migrationNotice, {
      message: `已撤销迁移事务 ${res.txId}：还原 ${res.restoredCount} 项${res.skippedModifiedCount > 0 ? `，跳过外部已改写 ${res.skippedModifiedCount} 项` : ''}（新会话生效）。`,
      txId: null,
      canRollback: false
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(migrationError, `撤销迁移失败: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

export async function toggleAutoMigratePolicy(nextEnabled: boolean): Promise<void> {
  if (read(policyBusy)) return
  set(policyBusy, true)
  set(migrationError, null)
  try {
    const updated = await plugin.request(RPC_ACTIONS.COMPLIANCE_SET_AUTO_MIGRATE_POLICY, { autoMigrateStaleOnActivate: nextEnabled })
    const cur = read(complianceAtom)
    if (cur) set(complianceAtom, { ...cur, autoMigrateStaleOnActivate: updated.autoMigrateStaleOnActivate })
    set(migrationNotice, {
      message: updated.autoMigrateStaleOnActivate
        ? '已开启「插件升级时自动迁移存量旧版挂载」（仅作用于旧版 hash 存量 Bot，不触碰未接入 Bot 与 SOUL.md）。'
        : '已关闭「插件升级时自动迁移存量旧版挂载」（恢复默认手动一键预览/确认模式）。'
    })
  } catch (err) {
    set(migrationError, `更新自动迁移策略失败: ${toErrorMessage(err)}`)
  } finally {
    set(policyBusy, false)
  }
}

export async function showLocalCommand(input: LocalCommandRequest): Promise<void> {
  clearLocalCommand()
  const seq = commandSeq
  set(commandLoading, true)
  try {
    const { command } = await plugin.request(RPC_ACTIONS.COMPLIANCE_BUILD_COMMANDS, input)
    if (seq === commandSeq) set(localCommand, { kind: input.kind, code: command })
  } catch {
    if (seq === commandSeq) set(commandError, '本机命令生成失败，请刷新并检查运行时、插件脚本与挂载状态。')
  } finally {
    if (seq === commandSeq) set(commandLoading, false)
  }
}

export async function loadComplianceAudit(refresh = true): Promise<void> {
  selectMountIds([])
  selectReattachIds([])
  selectMigrateIds([])
  set(complianceAtom, null)
  const seq = ++complianceSeq
  set(complianceLoading, true)
  set(complianceError, null)
  try {
    const compliance = await plugin.request(RPC_ACTIONS.COMPLIANCE_AUDIT, { refresh })
    if (seq !== complianceSeq) return
    set(complianceAtom, compliance)
  } catch (err) {
    if (seq !== complianceSeq) return
    set(complianceError, toErrorMessage(err))
  } finally {
    if (seq === complianceSeq) {
      set(complianceLoading, false)
    }
  }
}
