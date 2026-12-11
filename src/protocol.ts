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
  aliasLinks: string[]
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
  originalPath: string
  recordedAliasLinks: string[]
  archivedAt: number
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
}

export interface ManagedBotSkillInfo {
  skillId: string
  source: string
  sha256: string | null
  profile: string | null
  projectedAt: number
}

export interface SkillGovernanceBotItem {
  dirName: string
  botName: string
  botId: string | null
  activeInOrca: boolean
  profile: string | null
  managedSkills: ManagedBotSkillInfo[]
  manualSkills: string[]
}

export interface SkillGovernanceInventory {
  paths: {
    globalSkillsDir: string
    aliasDirs: string[]
    vaultDir: string
    botsDir: string
  }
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
  path: string
  message?: string
}

export interface SkillArchivePreview {
  dryRun: true
  toArchive: Array<{
    skillId: string
    name: string
    category: SkillCategory
    sourcePath: string
    vaultPath: string
    sha256: string
    estimatedMetadataTokens: number
    aliasLinks: string[]
  }>
  aliasLinksToRemove: Array<{ skillId: string; linkPath: string; aliasDir: string }>
  conflicts: SkillConflictDetail[]
  estimatedSavedTokens: number
}

export interface SkillArchiveApply {
  dryRun: false
  archived: Array<{ skillId: string; vaultPath: string; sha256: string; archivedAt: number }>
  removedAliasLinks: string[]
  conflicts: SkillConflictDetail[]
  estimatedSavedTokens: number
}

export interface SkillRestorePreview {
  dryRun: true
  toRestore: Array<{
    skillId: string
    vaultPath: string
    destGlobalPath: string
    aliasLinks: string[]
  }>
  aliasLinksToRestore: Array<{ skillId: string; linkPath: string }>
  conflicts: SkillConflictDetail[]
}

export interface SkillRestoreApply {
  dryRun: false
  restored: Array<{ skillId: string; destGlobalPath: string; sha256: string }>
  restoredAliasLinks: string[]
  conflicts: SkillConflictDetail[]
}

export interface SkillProjectionPreview {
  dryRun: true
  botDirName: string
  profileName: string | null
  toAdd: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; destPath: string }>
  toUpdate: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; destPath: string }>
  toKeep: Array<{ skillId: string; source: 'vault' | 'global'; sha256: string; destPath: string }>
  toRemove: Array<{ skillId: string; destPath: string }>
  missing: string[]
  manualConflicts: SkillConflictDetail[]
}

export interface SkillProjectionApply {
  dryRun: false
  botDirName: string
  profileName: string | null
  added: string[]
  updated: string[]
  removed: string[]
  missing: string[]
  manualConflicts: SkillConflictDetail[]
}

export interface SkillClearProjectionPreview {
  dryRun: true
  botDirName: string
  toRemove: Array<{ skillId: string; destPath: string }>
  preservedManualSkills: string[]
}

export interface SkillClearProjectionApply {
  dryRun: false
  botDirName: string
  removed: string[]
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
      input: { skillIds: string[] }
      output: SkillArchiveApply
    }
    'skills.previewRestore': {
      input: { skillIds: string[] | 'all' }
      output: SkillRestorePreview
    }
    'skills.restore': {
      input: { skillIds: string[] | 'all' }
      output: SkillRestoreApply
    }
    'skills.previewProjection': {
      input: { botDirName: string; profileName?: string | null; skillIds?: string[] | null }
      output: SkillProjectionPreview
    }
    'skills.applyProjection': {
      input: { botDirName: string; profileName?: string | null; skillIds?: string[] | null }
      output: SkillProjectionApply
    }
    'skills.previewClearProjection': {
      input: { botDirName: string }
      output: SkillClearProjectionPreview
    }
    'skills.clearProjection': {
      input: { botDirName: string }
      output: SkillClearProjectionApply
    }
  }
}
