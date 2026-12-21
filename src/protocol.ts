// Shared panel <-> worker request contract for Bots Context Hub.
import type {
  BotTokenMetrics,
  GroupApplyConfirmResult,
  GroupApplyPreview,
  GroupsOverview,
  GroupTokenMetrics
} from './protocol-groups'

import type {
  ContextGuardPolicy,
  ContextGuardPreset,
  ContextGuardStatus,
  ContextHealthSummary,
  ToolGuardHookApplyResult,
  ToolGuardHookPreview
} from './protocol-guard'

export type {
  ContextGuardPolicy,
  ContextGuardPreset,
  ContextGuardStatus,
  ContextHealthSummary,
  LowCacheHitBotAlert,
  SessionInflationSummary,
  CacheCollapseDay,
  InflationMetricBasis,
  ToolGuardHookApplyResult,
  ToolGuardHookPreview,
  ToolGuardHookState,
  ToolLogsSummary
} from './protocol-guard'

export type {
  AttributionConfidence,
  BotTokenMetrics,
  GroupApplyBotResult,
  GroupApplyConfirmResult,
  GroupApplyMemberPlan,
  GroupApplyPreview,
  GroupGovernanceSummary,
  GroupItemBrief,
  GroupMemberActivity,
  GroupMemberInfo,
  GroupRemoteMemberInfo,
  GroupsOverview,
  GroupSummary,
  GroupTaskBrief,
  GroupTokenMetrics,
  GroupWorkSummary,
  TokenBreakdown,
  UngroupedBotInfo
} from './protocol-groups'

export interface HubSection {
  index: number
  level: number
  heading: string
  start: number
  end: number
  chars: number
}

export interface HubEntrySummary {
  handle: string
  scope: string
  key: string
  title: string
  summary: string
  char_count: number
  section_count: number
  author_bot: string | null
  item_ref: string | null
  created_at: number
  updated_at: number
  estimated_saved_chars: number
}

export interface HubSsot {
  scope: string
  exists: boolean
  version: number
  goal: string
  decisions: string[]
  constraints: string[]
  open_questions: string[]
  updated_at: number
}

export interface Phase1ContextFile {
  scope: string
  relativePath: string
  fileName: string
  title: string
  sizeBytes: number
  updatedAt: number
  status: 'file-only' | 'ingested'
}

export interface HubOverview {
  dbPath: string
  dbExists: boolean
  scopeFilter: string | null
  scopes: string[]
  ssots: HubSsot[]
  entries: HubEntrySummary[]
  entriesOffset: number
  entriesLimit: number
  entriesHasMore: boolean
  entriesNextOffset: number | null
  totalEntries: number
  missingAuthors?: number
  totalChars: number
  estimatedSavedChars: number
  phase1Files: Phase1ContextFile[]
  refreshedAt: number
}

export interface HubEntryDetail {
  handle: string
  scope: string
  key: string
  title: string
  summary: string
  text: string
  offset: number
  returned_chars: number
  total_chars: number
  section_chars: number
  selected_section: HubSection | null
  truncated: boolean
  next_offset: number | null
  truncation_notice: string | null
  byte_budget?: number
  truncated_by_bytes?: boolean
  sections: HubSection[]
  total_sections: number
  sections_truncated: boolean
  author_bot: string | null
  item_ref: string | null
  section_fallback?: boolean
  smart_toc_preview?: boolean
  updated_at: number
}

export interface HubSearchHit {
  handle: string
  scope: string
  key: string
  title: string
  matched_section: { index: number; heading: string } | null
  snippet: string
  char_count: number
  updated_at: number
}

export interface HubSearchResult {
  query: string
  scope: string | null
  mode: 'hybrid' | 'literal' | 'fts5' | 'empty'
  count: number
  total_count: number
  offset: number
  has_more: boolean
  next_offset: number | null
  truncated_by_budget: boolean
  hits: HubSearchHit[]
}

export interface ProviderUsageSummary {
  provider: 'claude' | 'codex' | 'opencode'
  available: boolean
  filePath: string
  checkedAtMs: number
  fileMtimeMs: number | null
  scanEnabled: boolean | null
  lastScanStartedAt: number | null
  lastScanCompletedAt: number | null
  lastScanError: 'scan_error' | null
  overallFirstDate: string | null
  overallLastDate: string | null
  windowFirstDate: string | null
  windowLastDate: string | null
  windowDates: string[]
  freshnessAgeMs: number | null
  scanAgeMinutes?: number | null
  freshnessSource: 'lastScanCompletedAt' | 'fileMtimeMs' | null
  freshnessStatus: 'fresh' | 'source_newer_than_snapshot' | 'stale_24h' | 'stale_48h' | 'scan_error' | 'scan_disabled'
    | 'missing' | 'read_error' | 'invalid_format' | 'future_timestamp' | 'no_recent_activity'
  sourceLatestMtimeMs?: number | null
  sourceNewerThanSnapshot?: boolean
  sourceLagMinutes?: number | null
  sourceProbeTruncated?: boolean
  daysWindow: number
  activeDays: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens: number
  totalTokens: number
  cacheReadRatio: number | null
  cacheReuseRatio: number | null
  cacheRatioLabel: string
  turnOrEventCount: number
  note: string | null
}

export interface L3Metrics {
  status: 'ok' | 'missing' | 'read_error' | 'wal_unavailable' | 'snapshot_unstable' | 'snapshot_unsupported' | 'budget_exceeded'
  days: Array<{ day: string; created: number; updated: number }>
  totalChars: number
  savedChars: number
  missingAuthors: number
  authors: Array<{ name: string; count: number }>
  ssots: Array<{ scope: string; version: number; updated_at: number; goalMissing: boolean }>
}

export interface ProviderCoverageSummary {
  available: boolean
  totalActiveBots: number
  coveredBots: number
  uncoveredBots: number
  coveredByProvider: Array<{ provider: string; count: number }>
  uncoveredByProvider: Array<{ provider: string; count: number }>
}

export interface UsageMetrics {
  l3: L3Metrics
  claude: ProviderUsageSummary
  codex: ProviderUsageSummary
  opencode?: ProviderUsageSummary
  providerCoverage?: ProviderCoverageSummary
  botMetrics?: BotTokenMetrics[]
  groupMetrics?: GroupTokenMetrics[]
  attributionSnapshotAt?: number
  attributionWarnings?: string[]
  contextHealth?: ContextHealthSummary
  globalSkillsCount: number
  globalSkillsThreshold: number
  globalSkillsWarning: boolean
  skillsDir: string
  refreshedAt: number
}

export interface McpAudit {
  mcpStatus: 'attached_current' | 'attached_stale_version' | 'attached_other_source' | 'misconfigured' | 'missing' | 'unknown'
  attachmentMode?: 'shim' | 'direct' | 'none'
  serviceName: 'bots-context-hub' | null
  transport: 'stdio' | 'remote' | null
  matchesCurrent: boolean | null
  staleHubInstall?: boolean
  issue: 'unknown_with_disk_config' | 'unavailable' | 'runtime_unavailable' | 'timeout' | 'invalid_response'
    | 'invalid_config' | 'other_source' | 'stale_version' | null
}

export interface BotComplianceItem extends McpAudit {
  l1Status: 'matched' | 'manual_only' | 'missing' | 'drifted' | 'unknown'
  dirName: string
  botName: string
  botId: string | null
  activeInOrca: boolean
  hasSoulFile: boolean | null
  hasSoulDiscipline: boolean | null
  hasSkillFile: boolean | null
  compliant: boolean | null
  canGenerateRegisterCommand: boolean
  canGenerateReattachCommand?: boolean
  canMigrateToShim?: boolean
}

export interface LatestMigrationInfo {
  txId: string
  createdAt: number
  botCount: number
  botNames: string[]
  canRollback: boolean
}

export interface ComplianceAudit {
  botsDirExists: boolean
  activeBotCheckAvailable: boolean
  totalBots: number
  activeBots: number
  compliantBots: number
  mcpAttachedCurrent?: number
  mcpStaleVersion?: number
  l1Matched?: number
  bots: BotComplianceItem[]
  canGenerateRegisterCommand: boolean
  canGenerateWorkerCliCommand: boolean
  serverScriptReadable: boolean
  workerCliReadable: boolean
  nodeVersion: string | null
  nodeMeetsRequirement: boolean
  runtimeKind?: 'node' | 'electron'
  shimReady?: boolean
  autoMigrateStaleOnActivate?: boolean
  latestMigration?: LatestMigrationInfo | null
  nodeIssueReason?: string | null
  commandShellKind: 'posix' | 'powershell'
  refreshedAt: number
}

export interface ComplianceMigrationPreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  usesShim: boolean
  usesElectronFallback: boolean
  restartHint: boolean
  items: Array<{
    botId: string
    botName: string
    beforeMode: 'stale' | 'direct' | 'missing' | 'shim'
    afterMode: 'shim' | 'direct'
    action: 'migrate' | 'attach' | 'noop'
  }>
}

export interface ComplianceMigrationApply {
  dryRun: false
  txId: string
  status: 'committed' | 'noop'
  migratedCount: number
  attachedCount: number
  usesElectronFallback: boolean
  restartHint: boolean
  canRollback: boolean
  bots: Array<{
    botId: string
    botName: string
    action: 'migrate' | 'attach' | 'noop'
    status: 'migrated' | 'attached' | 'unchanged'
  }>
}

export interface ComplianceMigrationRollback {
  txId: string
  restoredCount: number
  skippedModifiedCount: number
  bots: Array<{
    botId: string
    botName: string
    status: 'restored' | 'removed_new' | 'skipped_modified'
  }>
}

export interface ComplianceAutoMigratePolicy {
  autoMigrateStaleOnActivate: boolean
  updatedAt: number | null
}

export type LocalCommandRequest =
  | { kind: 'worker' }
  | { kind: 'register'; botIds: string[] }
  | { kind: 'reattach'; botIds: string[] }

export type SkillCategory =
  | 'pstack-principle'
  | 'pstack-workflow'
  | 'orca-bundled'
  | 'bot-discipline'
  | 'custom'

export type SkillHealthStatus = 'healthy' | 'warning' | 'over_limit'
export type SkillCommitStatus = 'committed' | 'conflict' | 'recoverable_error' | 'skipped'

export interface GlobalSkillSummary {
  skillId: string
  name: string
  description: string
  source: 'global'
  category: SkillCategory
  sha256: string
  charCount: number
  sectionCount: number
  hasReferences: boolean
  hasScripts: boolean
  estimatedMetadataTokens: number
  aliasCount: number
  aliasLabels: string[]
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
  referencedByBots?: string[]
  referencedByProfiles?: string[]
}

export interface VaultSkillSummary {
  skillId: string
  name: string
  description: string
  source: 'vault'
  category: SkillCategory
  sha256: string
  charCount: number
  sectionCount: number
  hasReferences: boolean
  hasScripts: boolean
  estimatedMetadataTokens: number
  recordedAliasCount: number
  recordedAliasLabels: string[]
  manifestState: string
  archivedAt: number
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
  referencedByBots?: string[]
  referencedByProfiles?: string[]
}

export interface ManagedBotSkillInfo {
  skillId: string
  source: string
  sha256: string | null
  packageSha256: string | null
  profile: string | null
  projectedAt: number
}

export interface SkillGovernanceBotItem {
  botHandle: string
  botName: string
  botId: string
  dirName: string
  displayName: string
  activeInOrca: boolean
  profile: string | null
  expectedSkills?: string[]
  missingSources?: string[]
  profileStatus?: 'complete' | 'partial_missing_sources' | 'unassigned'
  pendingAction: 'projection' | 'clear_projection' | 'refresh_discipline' | null
  canExitPending: boolean
  retainedSkills: string[]
  registeredManagedCount: number
  manifestRevision: number
  managedSkills: ManagedBotSkillInfo[]
  manualSkills: string[]
}

export interface DisciplineSyncSummary {
  skillId: string
  bundledSha256: string
  currentSourceSha256: string | null
  vaultNeedsUpdate: boolean
  outdatedBotCount: number
  outdatedBotNames: string[]
  needsRefresh: boolean
}

export interface DisciplineRefreshPreview {
  dryRun: true
  previewToken: string | null
  expiresAt: number | null
  skillId: string
  oldSha256: string | null
  newSha256: string
  vaultNeedsUpdate: boolean
  affectedBots: Array<{
    botHandle: string
    botName: string
    displayName: string
    profile: string | null
    currentSha256: string | null
  }>
  needsRefresh: boolean
}

export interface DisciplineRefreshApply {
  dryRun: false
  skillId: string
  vaultUpdated: boolean
  manifestRevision: number
  previousSha256: string | null
  newSha256: string
  updatedBots: string[]
  failedBots: Array<{ botName: string; reason: string }>
}

export interface SkillGovernanceInventory {
  paths: {
    globalSkillsLabel: string
    aliasDirLabels: string[]
    vaultLabel: string
    botsLabel: string
  }
  unsupportedRoots?: Array<{ label: string; reason: 'UNSUPPORTED_FILESYSTEM' }>
  disciplineSync?: DisciplineSyncSummary | null
  vaultManifestRevision: number
  pendingVaultOperations: Array<{ skillId: string; action: 'archive' | 'restore'; phase: 'retry' | 'cleanup' | 'legacy'; canExit: boolean }>
  retainedVaultSkills: string[]
  tokenEstimateNote: string
  healthyLimit: number
  warnLimit: number
  healthStatus: SkillHealthStatus
  globalCount: number
  vaultCount: number
  globalEstimatedTokens: number
  vaultEstimatedTokens: number
  savedEstimatedTokens: number
  categoryCounts: Record<SkillCategory, number>
  globalSkills: GlobalSkillSummary[]
  vaultSkills: VaultSkillSummary[]
  profiles: Record<string, string[]>
  activeBotCheckAvailable: boolean
  bots: SkillGovernanceBotItem[]
  refreshedAt: number
}

export interface SkillConflictDetail {
  skillId: string
  reason: string
  displayPath: string
}

export interface SkillOperationItem {
  skillId: string
  status: SkillCommitStatus
  reason?: string
}

export interface SkillProjectionRecovery {
  skillId: string
  kind: 'add' | 'update' | 'remove' | 'cleanup' | 'legacy'
}

export interface SkillArchivePreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  manifestRevision: number
  archivableCount: number
  toArchive: Array<{
    skillId: string
    cleanupOnly: boolean
    name: string
    category: SkillCategory
    sha256: string
    packageSha256: string
    estimatedMetadataTokens: number
    aliasLabels: string[]
  }>
  aliasLinksToRemove: Array<{ skillId: string; displayLabel: string }>
  conflicts: SkillConflictDetail[]
  estimatedSavedTokens: number
}

export interface SkillArchiveApply {
  dryRun: false
  manifestRevision: number
  archived: Array<{ skillId: string; sha256: string; packageSha256: string; archivedAt: number }>
  removedAliasLabels: string[]
  items: SkillOperationItem[]
  conflicts: SkillConflictDetail[]
  errors: SkillConflictDetail[]
  cleanupPending: string[]
  estimatedSavedTokens: number
}

export interface SkillRestorePreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  manifestRevision: number
  toRestore: Array<{
    skillId: string
    cleanupOnly: boolean
    packageSha256: string
    aliasLabels: string[]
  }>
  aliasLinksToRestore: Array<{ skillId: string; displayLabel: string }>
  conflicts: SkillConflictDetail[]
}

export interface SkillRestoreApply {
  dryRun: false
  manifestRevision: number
  restored: Array<{
    skillId: string
    sha256: string
    packageSha256: string
    status: 'committed'
  }>
  cleanupPending: string[]
  partial: Array<{
    skillId: string
    sha256: string
    packageSha256: string
    pendingAliasCount: number
  }>
  conflicts: SkillConflictDetail[]
  errors: SkillConflictDetail[]
  restoredAliasLabels: string[]
  items: SkillOperationItem[]
}

export interface SkillProjectionPreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  botHandle: string
  displayName: string
  profileName: string | null
  manifestRevision: number
  toAdd: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toUpdate: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toKeep: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toRemove: Array<{ skillId: string; displayPath: string; registryOnly: boolean }>
  missing: string[]
  manualConflicts: SkillConflictDetail[]
  recovery: SkillProjectionRecovery | null
}

export interface SkillProjectionApply {
  dryRun: false
  botHandle: string
  displayName: string
  profileName: string | null
  manifestRevision: number
  added: string[]
  updated: string[]
  removed: string[]
  missing: string[]
  manualConflicts: SkillConflictDetail[]
  items: SkillOperationItem[]
  cleanupPending: string[]
}

export interface SkillClearProjectionPreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  botHandle: string
  displayName: string
  manifestRevision: number
  toRemove: Array<{ skillId: string; displayPath: string; registryOnly: boolean }>
  manualConflicts: SkillConflictDetail[]
  preservedManualSkills: string[]
  recovery: SkillProjectionRecovery | null
}

export interface SkillClearProjectionApply {
  dryRun: false
  botHandle: string
  displayName: string
  manifestRevision: number
  removed: string[]
  manualConflicts: SkillConflictDetail[]
  preservedManualSkills: string[]
  items: SkillOperationItem[]
  cleanupPending: string[]
}

export type SkillMaintenanceInput =
  | { kind: 'bot_recovery'; botHandle: string }
  | { kind: 'vault_recovery' | 'migration'; skillId: string }

export interface SkillMaintenancePreview {
  skillId: string
  displayName: string | null
  mode: 'migrate' | 'release' | 'restore_original'
  reason: string | null
  previewToken: string | null
  expiresAt: number | null
}

export interface SkillMaintenanceReceipt {
  skillId: string
  mode: SkillMaintenancePreview['mode']
  retained: boolean
}

declare module 'orca' {
  interface PluginRequests {
    'hub.overview': {
      input: { scope?: string; offset?: number; limit?: number } | undefined
      output: HubOverview
    }
    'hub.entryDetail': {
      input: { handle: string; section?: number | string; offset?: number; max_chars?: number }
      output: HubEntryDetail
    }
    'hub.search': {
      input: { query: string; scope?: string; limit?: number; offset?: number }
      output: HubSearchResult
    }
    'metrics.usage': { output: UsageMetrics }
    'compliance.audit': { input: { refresh?: boolean } | undefined; output: ComplianceAudit }
    'compliance.buildCommands': { input: LocalCommandRequest; output: { command: string } }
    'compliance.previewMigrate': { input: { botIds: string[] }; output: ComplianceMigrationPreview }
    'compliance.applyMigrate': { input: { previewToken: string }; output: ComplianceMigrationApply }
    'compliance.rollbackMigrate': { input: { txId: string }; output: ComplianceMigrationRollback }
    'compliance.setAutoMigratePolicy': { input: { autoMigrateStaleOnActivate: boolean }; output: ComplianceAutoMigratePolicy }
    'skills.inventory': { output: SkillGovernanceInventory }
    'skills.previewRefreshDiscipline': { output: DisciplineRefreshPreview }
    'skills.applyRefreshDiscipline': { input: { previewToken: string }; output: DisciplineRefreshApply }
    'skills.invalidatePreview': { input: { previewToken: string }; output: { invalidated: boolean } }
    'skills.previewArchive': {
      input: { skillIds: string[] }
      output: SkillArchivePreview
    }
    'skills.archive': {
      input: { previewToken: string }
      output: SkillArchiveApply
    }
    'skills.previewRestore': {
      input: { skillIds: string[] | 'all' }
      output: SkillRestorePreview
    }
    'skills.restore': {
      input: { previewToken: string }
      output: SkillRestoreApply
    }
    'skills.previewProjection': {
      input: { botHandle: string; profileName?: string | null; skillIds?: string[] | null }
      output: SkillProjectionPreview
    }
    'skills.applyProjection': {
      input: { previewToken: string }
      output: SkillProjectionApply
    }
    'skills.previewClearProjection': {
      input: { botHandle: string }
      output: SkillClearProjectionPreview
    }
    'skills.clearProjection': {
      input: { previewToken: string }
      output: SkillClearProjectionApply
    }
    'skills.previewMaintenance': {
      input: SkillMaintenanceInput
      output: SkillMaintenancePreview
    }
    'skills.applyMaintenance': {
      input: { previewToken: string }
      output: SkillMaintenanceReceipt
    }
    'groups.overview': {
      input: { refresh?: boolean } | undefined
      output: GroupsOverview
    }
    'groups.applyPreview': {
      input: { groupId: string }
      output: GroupApplyPreview
    }
    'groups.applyConfirm': {
      input: { groupId: string; planToken: string }
      output: GroupApplyConfirmResult
    }
    'guard.status': {
      output: ContextGuardStatus
    }
    'guard.setPolicy': {
      input: { preset: ContextGuardPreset; applyAutoCompactToAllModels?: boolean }
      output: ContextGuardStatus
    }
    'guard.previewHook': {
      input: { action: 'install' | 'uninstall' }
      output: ToolGuardHookPreview
    }
    'guard.applyHook': {
      input: { planToken: string }
      output: ToolGuardHookApplyResult
    }
  }
}
