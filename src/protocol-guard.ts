// Shared v0.10.0 Context Guard & Context Health protocol types.

export type ContextGuardPreset = 'balanced' | 'aggressive' | 'off'

export interface ContextGuardPolicy {
  preset: ContextGuardPreset
  bashMaxOutputChars: number
  maxMcpOutputTokens: number
  largeWindowAutoCompactPct: number
  applyAutoCompactToAllModels: boolean
  updatedAt: number | null
}

export interface ToolGuardHookState {
  installed: boolean
  scriptDeployed: boolean
  scriptUpToDate: boolean
  commandUpToDate?: boolean
  hookEntryCount: number
  settingsExists: boolean
  settingsLabel: string
  scriptLabel: string
  nodeMeetsRequirement: boolean
  issue: string | null
}

export interface ToolLogsSummary {
  fileCount: number
  totalBytes: number
}

export interface ContextGuardStatus {
  policy: ContextGuardPolicy
  hook: ToolGuardHookState
  toolLogs: ToolLogsSummary
  refreshedAt: number
}

export interface ToolGuardHookPreview {
  dryRun: true
  action: 'install' | 'uninstall'
  planToken: string | null
  expiresAt: number | null
  alreadyInTargetState: boolean
  settingsLabel: string
  scriptLabel: string
  willCreateBackup: boolean
  willDeployScript: boolean
  preservedHookEvents: string[]
  changes: string[]
  warning: string | null
}

export interface ToolGuardHookApplyResult {
  dryRun: false
  action: 'install' | 'uninstall'
  status: 'applied' | 'noop'
  backupCreated: boolean
  scriptDeployed: boolean
  hookInstalled: boolean
  message: string
}

export interface LowCacheHitBotAlert {
  botId: string
  botName: string
  runtime: string
  cacheReadRatio: number
  turnCount: number
  uncachedInputTokens: number
  totalTokens: number
}

export type InflationMetricBasis = 'turn_peak' | 'session_average' | 'mixed' | 'none'

export interface SessionInflationSummary {
  metricBasis: InflationMetricBasis
  scannedSessions: number
  over250kCount: number
  over500kCount: number
  maxPeakTokens: number
  truncated: boolean
}

export interface CacheCollapseDay {
  day: string
  turnCount: number
  zeroCacheReadTurnCount: number
  cacheReadRatio: number
  zeroCacheReadRatio: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface ContextHealthSummary {
  lowCacheThreshold: number
  lowCacheHitBots: LowCacheHitBotAlert[]
  inflation: SessionInflationSummary
  cacheCollapseDays: CacheCollapseDay[]
  guardStatus: ContextGuardStatus
  refreshedAt: number
}
