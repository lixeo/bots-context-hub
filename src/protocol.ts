// Shared panel <-> worker request contract for Bots Context Hub.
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
  sections: HubSection[]
  total_sections: number
  sections_truncated: boolean
  author_bot: string | null
  item_ref: string | null
  updated_at: number
}

export interface ProviderUsageSummary {
  provider: 'claude' | 'codex'
  available: boolean
  filePath: string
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

export interface UsageMetrics {
  claude: ProviderUsageSummary
  codex: ProviderUsageSummary
  globalSkillsCount: number
  globalSkillsThreshold: number
  globalSkillsWarning: boolean
  skillsDir: string
  refreshedAt: number
}

export interface BotComplianceItem {
  dirName: string
  botName: string
  botId: string | null
  activeInOrca: boolean
  hasSoulFile: boolean
  hasSoulDiscipline: boolean
  hasSkillFile: boolean
  compliant: boolean
  registerCommand: string | null
}

export interface ComplianceAudit {
  botsDir: string
  botsDirExists: boolean
  activeBotCheckAvailable: boolean
  totalBots: number
  activeBots: number
  compliantBots: number
  bots: BotComplianceItem[]
  mcpServerPath: string
  registerCommandExample: string
  refreshedAt: number
}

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
  botId: string
  botName: string
  activeInOrca: boolean
  profile: string | null
  manifestRevision: number
  managedSkills: ManagedBotSkillInfo[]
  manualSkills: string[]
}

export interface SkillGovernanceInventory {
  paths: {
    globalSkillsLabel: string
    aliasDirLabels: string[]
    vaultLabel: string
    botsLabel: string
  }
  vaultManifestRevision: number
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

export interface SkillArchivePreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  manifestRevision: number
  toArchive: Array<{
    skillId: string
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
  items: Array<{ skillId: string; status: SkillCommitStatus; reason?: string }>
  conflicts: SkillConflictDetail[]
  estimatedSavedTokens: number
}

export interface SkillRestorePreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  manifestRevision: number
  toRestore: Array<{
    skillId: string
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
    status: 'committed' | 'recoverable_error'
  }>
  restoredAliasLabels: string[]
  items: Array<{ skillId: string; status: SkillCommitStatus; reason?: string }>
  conflicts: SkillConflictDetail[]
}

export interface SkillProjectionPreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  botId: string
  botName: string
  profileName: string | null
  manifestRevision: number
  toAdd: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toUpdate: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toKeep: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; packageSha256: string }>
  toRemove: Array<{ skillId: string; displayPath: string }>
  missing: string[]
  manualConflicts: SkillConflictDetail[]
}

export interface SkillProjectionApply {
  dryRun: false
  botId: string
  botName: string
  profileName: string | null
  manifestRevision: number
  added: string[]
  updated: string[]
  removed: string[]
  missing: string[]
  manualConflicts: SkillConflictDetail[]
}

export interface SkillClearProjectionPreview {
  dryRun: true
  previewToken: string
  expiresAt: number
  botId: string
  botName: string
  manifestRevision: number
  toRemove: Array<{ skillId: string; displayPath: string }>
  manualConflicts: SkillConflictDetail[]
  preservedManualSkills: string[]
}

export interface SkillClearProjectionApply {
  dryRun: false
  botId: string
  botName: string
  manifestRevision: number
  removed: string[]
  manualConflicts: SkillConflictDetail[]
  preservedManualSkills: string[]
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
    'metrics.usage': { output: UsageMetrics }
    'compliance.audit': { output: ComplianceAudit }
    'skills.inventory': { output: SkillGovernanceInventory }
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
      input: { botId: string; profileName?: string | null; skillIds?: string[] | null }
      output: SkillProjectionPreview
    }
    'skills.applyProjection': {
      input: { previewToken: string }
      output: SkillProjectionApply
    }
    'skills.previewClearProjection': {
      input: { botId: string }
      output: SkillClearProjectionPreview
    }
    'skills.clearProjection': {
      input: { previewToken: string }
      output: SkillClearProjectionApply
    }
  }
}
