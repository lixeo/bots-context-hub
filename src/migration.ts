// Thin public facade for stable shim sync, migration policy, and atomic bot-tools migration/rollback.
export {
  atomicWriteFileWithFsync,
  ensureShimsAndPointer,
  maybeMigrateLegacyPanelState,
  readMigrationPolicy,
  writeMigrationPolicy,
  type MigrationPolicy
} from './migration/shim-sync'

export {
  applyBotMigrationPlan,
  getLatestMigrationSummary,
  prepareBotMigrationPlan,
  rollbackBotMigration,
  type LatestMigrationSummary,
  type MigrationApplyResult,
  type MigrationJournal,
  type MigrationJournalBotRecord,
  type MigrationPlan,
  type MigrationRollbackResult,
  type MigrationTargetBot
} from './migration/bot-tools'
