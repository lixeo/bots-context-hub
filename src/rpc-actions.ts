// Single source of truth for all 26 Panel <-> Worker RPC action wire names.
export const RPC_ACTIONS = Object.freeze({
  GROUPS_OVERVIEW: 'groups.overview',
  GROUPS_APPLY_PREVIEW: 'groups.applyPreview',
  GROUPS_APPLY_CONFIRM: 'groups.applyConfirm',
  HUB_OVERVIEW: 'hub.overview',
  HUB_ENTRY_DETAIL: 'hub.entryDetail',
  METRICS_USAGE: 'metrics.usage',
  COMPLIANCE_AUDIT: 'compliance.audit',
  COMPLIANCE_BUILD_COMMANDS: 'compliance.buildCommands',
  COMPLIANCE_PREVIEW_MIGRATE: 'compliance.previewMigrate',
  COMPLIANCE_APPLY_MIGRATE: 'compliance.applyMigrate',
  COMPLIANCE_ROLLBACK_MIGRATE: 'compliance.rollbackMigrate',
  COMPLIANCE_SET_AUTO_MIGRATE_POLICY: 'compliance.setAutoMigratePolicy',
  SKILLS_INVALIDATE_PREVIEW: 'skills.invalidatePreview',
  SKILLS_INVENTORY: 'skills.inventory',
  SKILLS_PREVIEW_REFRESH_DISCIPLINE: 'skills.previewRefreshDiscipline',
  SKILLS_APPLY_REFRESH_DISCIPLINE: 'skills.applyRefreshDiscipline',
  SKILLS_PREVIEW_ARCHIVE: 'skills.previewArchive',
  SKILLS_ARCHIVE: 'skills.archive',
  SKILLS_PREVIEW_RESTORE: 'skills.previewRestore',
  SKILLS_RESTORE: 'skills.restore',
  SKILLS_PREVIEW_PROJECTION: 'skills.previewProjection',
  SKILLS_APPLY_PROJECTION: 'skills.applyProjection',
  SKILLS_PREVIEW_CLEAR_PROJECTION: 'skills.previewClearProjection',
  SKILLS_CLEAR_PROJECTION: 'skills.clearProjection',
  SKILLS_PREVIEW_MAINTENANCE: 'skills.previewMaintenance',
  SKILLS_APPLY_MAINTENANCE: 'skills.applyMaintenance'
} as const)

export type RpcActionName = (typeof RPC_ACTIONS)[keyof typeof RPC_ACTIONS]
