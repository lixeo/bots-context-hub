// Thin public compatibility facade for Bots Context Hub worker (preserves default activate & all exports).
export {
  MIN_MCP_NODE_MAJOR,
  NODE24_PLACEHOLDER,
  resolveOrcaAppDataDir,
  type NodeRuntimeDiscoveryOptions,
  type ResolvedNodeRuntime
} from './platform'

export {
  ensureShimsAndPointer,
  maybeMigrateLegacyPanelState,
  readMigrationPolicy,
  writeMigrationPolicy
} from './migration'

export {
  resetMcpNodeRuntimeCache,
  resolveMcpNodeRuntime
} from './worker/runtime'

export {
  buildOrcaCliSubprocessEnv,
  queryActiveOrcaBots,
  resolveOrcaCliCandidates,
  type ActiveBotEntry,
  type OrcaCliDiscoveryOptions,
  type QueryActiveOrcaBotsOptions
} from './worker/orca-cli'

export {
  formatBotToolsAddCommand,
  formatBotToolsReattachCommand,
  formatWorkerCli
} from './worker/commands'

export {
  buildHubOverview,
  readHubEntryDetail,
  searchHubEntries
} from './worker/hub-overview'

export {
  buildUsageMetrics,
  isValidCalendarDay,
  probeLatestSourceActivityMtime,
  readL3Metrics,
  readProviderUsage,
  type ReadProviderUsageOptions
} from './worker/usage'

export { hasRealDisciplineHeading } from './worker/soul'

export {
  buildComplianceAudit,
  buildLocalCommands,
  classifyTools,
  clearToolsCache,
  isStaleHubServerPath,
  probeBotTools,
  resetOrcaCliCache,
  type AuditOptions,
  type ToolsRunner
} from './worker/compliance'

export { formatSkillBotDisplayName } from './worker/skill-preview'

export {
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
} from './worker/skills'

export {
  applyMigrationAction,
  previewMigrationAction,
  rollbackMigrationAction,
  setAutoMigratePolicyAction
} from './worker/migration-actions'

export {
  buildGroupsOverview,
  readOrcaGroupsRaw,
  type GroupsReadOptions
} from './worker/groups'

export {
  confirmGroupApplyAction,
  invalidateGroupPlanToken,
  previewGroupApplyAction,
  resetActiveGroupPlan,
  type GroupApplyOptions
} from './worker/group-apply'

export {
  buildBotAndGroupMetrics,
  parsePiSessionUsageFile,
  type BotMetricsBundle,
  type BotMetricsOptions
} from './worker/bot-metrics'

export {
  runKeepWarmBootstrap,
  type KeepWarmBootstrapOptions
} from './worker/keep-warm'

export {
  applyContextGuardToLaunchEvent,
  computeLaunchGuardEnv,
  CONTEXT_GUARD_PRESETS,
  getPresetDefaults,
  isLargeWindowClaudeModel,
  readContextGuardPolicy,
  summarizeToolLogs,
  writeContextGuardPolicy,
  type AgentLaunchBeforeEvent,
  type ContextGuardPathOptions
} from './worker/context-guard'

export {
  applyToolGuardHookAction,
  buildContextGuardStatus,
  buildToolGuardCommand,
  inspectToolGuardHookState,
  invalidateGuardPlanToken,
  mergeToolGuardIntoSettings,
  previewToolGuardHookAction,
  resetActiveGuardPlan,
  setContextGuardPolicyAction,
  TOOL_GUARD_SCRIPT_MARKER,
  type ToolGuardInstallOptions
} from './worker/tool-guard-install'

export {
  buildContextHealthSummary,
  CACHE_COLLAPSE_MAX_READ_RATIO,
  CACHE_COLLAPSE_MIN_TURNS,
  CACHE_COLLAPSE_ZERO_READ_MIN_RATIO,
  detectCacheCollapseDays,
  detectLowCacheHitBots,
  INFLATION_250K_THRESHOLD,
  INFLATION_500K_THRESHOLD,
  LOW_CACHE_HIT_THRESHOLD,
  scanSessionInflation,
  type CacheCollapseDay,
  type ContextHealthOptions,
  type InflationMetricBasis
} from './worker/context-health'

export { default } from './worker/register'
