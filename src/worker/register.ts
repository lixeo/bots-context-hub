// Worker RPC handler registration using shared RPC_ACTIONS wire constants.
import type { OrcaWorkerApi } from 'orca/worker'
import { RPC_ACTIONS } from '../rpc-actions'
import { buildHubOverview, readHubEntryDetail, searchHubEntries } from './hub-overview'
import { buildGroupsOverview } from './groups'
import { confirmGroupApplyAction, invalidateGroupPlanToken, previewGroupApplyAction } from './group-apply'
import { buildUsageMetrics } from './usage'
import { applyContextGuardToLaunchEvent } from './context-guard'
import {
  applyToolGuardHookAction,
  buildContextGuardStatus,
  invalidateGuardPlanToken,
  previewToolGuardHookAction,
  setContextGuardPolicyAction
} from './tool-guard-install'
import { buildComplianceAudit, buildLocalCommands } from './compliance'
import {
  applyMigrationAction,
  previewMigrationAction,
  rollbackMigrationAction,
  setAutoMigratePolicyAction
} from './migration-actions'
import { takePreview } from './skill-preview'
import {
  applyArchiveAction,
  applyClearProjectionAction,
  applyMaintenanceAction,
  applyProjectionAction,
  applyRefreshDisciplineAction,
  applyRestoreAction,
  buildSkillGovernanceInventory,
  previewArchiveAction,
  previewClearProjectionAction,
  previewMaintenanceAction,
  previewProjectionAction,
  previewRefreshDisciplineAction,
  previewRestoreAction
} from './skills'
import { runKeepWarmBootstrap, shouldRunKeepWarmOnActivate } from './keep-warm'

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle(RPC_ACTIONS.GROUPS_OVERVIEW, async (input) =>
    buildGroupsOverview({ refreshCompliance: input?.refresh === true })
  )
  orca.panels.handle(RPC_ACTIONS.GROUPS_APPLY_PREVIEW, async (input) => previewGroupApplyAction(input))
  orca.panels.handle(RPC_ACTIONS.GROUPS_APPLY_CONFIRM, async (input) => confirmGroupApplyAction(input))
  orca.panels.handle(RPC_ACTIONS.HUB_OVERVIEW, async (input) => buildHubOverview(input))
  orca.panels.handle(RPC_ACTIONS.HUB_ENTRY_DETAIL, async (input) => readHubEntryDetail(input))
  orca.panels.handle(RPC_ACTIONS.HUB_SEARCH, async (input) => searchHubEntries(input))
  orca.panels.handle(RPC_ACTIONS.METRICS_USAGE, async () => buildUsageMetrics())
  orca.panels.handle(RPC_ACTIONS.GUARD_STATUS, async () => buildContextGuardStatus())
  orca.panels.handle(RPC_ACTIONS.GUARD_SET_POLICY, async (input) => setContextGuardPolicyAction(input))
  orca.panels.handle(RPC_ACTIONS.GUARD_PREVIEW_HOOK, async (input) => previewToolGuardHookAction(input))
  orca.panels.handle(RPC_ACTIONS.GUARD_APPLY_HOOK, async (input) => applyToolGuardHookAction(input))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_AUDIT, async (input) => buildComplianceAudit(input?.refresh === true))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_BUILD_COMMANDS, async (input) => buildLocalCommands(input))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_PREVIEW_MIGRATE, async (input) => previewMigrationAction(input))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_APPLY_MIGRATE, async (input) => applyMigrationAction(input))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_ROLLBACK_MIGRATE, async (input) => rollbackMigrationAction(input))
  orca.panels.handle(RPC_ACTIONS.COMPLIANCE_SET_AUTO_MIGRATE_POLICY, async (input) => setAutoMigratePolicyAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_INVALIDATE_PREVIEW, async (input) => ({
    invalidated: Boolean(
      takePreview(input?.previewToken) ||
      invalidateGroupPlanToken(input?.previewToken) ||
      invalidateGuardPlanToken(input?.previewToken)
    )
  }))
  orca.panels.handle(RPC_ACTIONS.SKILLS_INVENTORY, async () => buildSkillGovernanceInventory())
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_REFRESH_DISCIPLINE, async () => previewRefreshDisciplineAction())
  orca.panels.handle(RPC_ACTIONS.SKILLS_APPLY_REFRESH_DISCIPLINE, async (input) => applyRefreshDisciplineAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_ARCHIVE, async (input) => previewArchiveAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_ARCHIVE, async (input) => applyArchiveAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_RESTORE, async (input) => previewRestoreAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_RESTORE, async (input) => applyRestoreAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_PROJECTION, async (input) => previewProjectionAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_APPLY_PROJECTION, async (input) => applyProjectionAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_CLEAR_PROJECTION, async (input) => previewClearProjectionAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_CLEAR_PROJECTION, async (input) => applyClearProjectionAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_PREVIEW_MAINTENANCE, async (input) => previewMaintenanceAction(input))
  orca.panels.handle(RPC_ACTIONS.SKILLS_APPLY_MAINTENANCE, async (input) => applyMaintenanceAction(input))

  orca.hooks?.on('agent.launch.before', (event, next) => {
    try {
      return next(applyContextGuardToLaunchEvent(event))
    } catch {
      return next(event)
    }
  })

  if (shouldRunKeepWarmOnActivate()) {
    // Idempotent, zero-polling keep-warm bootstrap on worker activation.
    void runKeepWarmBootstrap(orca).catch(() => {})
  }
}
