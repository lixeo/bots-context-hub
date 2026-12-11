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
  }
}
