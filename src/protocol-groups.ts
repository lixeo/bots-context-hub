// Shared v0.6.0 protocol types for Groups command center, whole-group apply, and per-Bot/Group token attribution.

export type AttributionConfidence = 'exact_session' | 'scoped_cwd' | 'unattributed'

export interface TokenBreakdown {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number | null
}

export interface BotTokenMetrics {
  botId: string
  botName: string
  runtime: string
  groupIds: string[]
  groupNames: string[]
  confidence: AttributionConfidence
  tokenDataAvailable: boolean
  blindSpotReason: string | null
  sessionCount: number
  matchedSessions: number
  turnCount: number
  stepCount: number | null
  breakdown: TokenBreakdown
  lastActivityAt: number | null
  snapshotAt: number
}

export interface GroupTokenMetrics {
  groupId: string
  groupName: string
  totalMembers: number
  attributedMembers: number
  blindSpotMembers: number
  coverageRatio: number | null
  blindSpotBotNames: string[]
  blindSpotReasons: string[]
  breakdown: TokenBreakdown
  snapshotAt: number
}

export interface GroupMemberActivity {
  activitySource: 'inferred'
  lastActivityAt: number | null
  activeTurnCount: number
  snapshotAt: number
}

export interface GroupMemberInfo {
  botId: string
  botName: string
  dirName: string | null
  runtime: string | null
  sessionId: string
  activeInOrca: boolean
  mcpStatus: 'attached_current' | 'attached_stale_version' | 'attached_other_source' | 'misconfigured' | 'missing' | 'unknown'
  attachmentMode: 'shim' | 'direct' | 'none'
  canMigrateToShim: boolean
  l1Status: 'matched' | 'manual_only' | 'missing' | 'drifted' | 'unknown'
  disciplineOutdated: boolean
  profile: string | null
  profileStatus: 'complete' | 'partial_missing_sources' | 'unassigned'
  missingSources: string[]
  sharedGroupCount: number
  sharedGroupNames: string[]
  sharedGroups?: Array<{ groupId: string; groupName: string }>
  activity: GroupMemberActivity
}

export interface GroupRemoteMemberInfo {
  botId: string
  displayName: string
  hostId: string | null
  readOnly: true
}

export interface GroupItemBrief {
  uid: string
  number: number
  ownerBotId: string
  chatId: string
  status: 'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled'
  title: string
  updatedAt: number
}

export interface GroupTaskBrief {
  id: string
  runId: string
  title: string
  status: string
  dispatchState: string | null
  itemUid: string | null
}

export interface GroupWorkSummary {
  totalItems: number
  workingItems: number
  needsYouItems: number
  waitingItems: number
  plannedItems: number
  doneItems: number
  activeTasksCount: number
  openItems: GroupItemBrief[]
  activeTasks: GroupTaskBrief[]
}

export interface GroupGovernanceSummary {
  totalMembers: number
  localActiveMembers: number
  localInactiveMembers: number
  remoteReadOnlyMembers: number
  mcpReadyCount: number
  mcpNeedsActionCount: number
  l1MatchedCount: number
  disciplineOutdatedCount: number
  pendingFixCount: number
  sharedMemberBotIds: string[]
  allCompliant: boolean
}

export interface GroupSummary {
  id: string
  name: string
  hostId: string | null
  createdAt: number | null
  sidebarOrder: number | null
  threadCount: number
  members: GroupMemberInfo[]
  remoteMembers: GroupRemoteMemberInfo[]
  work: GroupWorkSummary
  governance: GroupGovernanceSummary
}

export interface UngroupedBotInfo {
  botId: string | null
  botName: string
  dirName: string | null
  runtime: string | null
  activeInOrca: boolean
  diskOnly: boolean
  mcpStatus: GroupMemberInfo['mcpStatus']
  attachmentMode: GroupMemberInfo['attachmentMode']
  l1Status: GroupMemberInfo['l1Status']
  profile: string | null
}

export interface GroupsOverview {
  available: boolean
  groups: GroupSummary[]
  ungroupedBots: UngroupedBotInfo[]
  warnings: string[]
  hostBoundaryNote: string
  snapshotAt: number
}

export interface GroupApplyMemberPlan {
  botId: string
  botName: string
  dirName: string | null
  mcpAction: 'migrate' | 'attach' | 'noop' | 'blocked'
  mcpBeforeMode: 'stale' | 'direct' | 'missing' | 'shim' | 'unknown'
  mcpAfterMode: 'shim' | 'direct' | 'unchanged'
  disciplineAction: 'refresh' | 'project' | 'noop' | 'blocked'
  currentProfile: string | null
  suggestedProfile: string | null
  sharedWithGroups: Array<{ groupId: string; groupName: string }>
  note: string | null
}

export interface GroupApplyPreview {
  dryRun: true
  groupId: string
  groupName: string
  planToken: string | null
  expiresAt: number | null
  hasActionableChanges: boolean
  vaultDisciplineNeedsUpdate: boolean
  mcpActionCount: number
  disciplineActionCount: number
  profileHintCount: number
  memberPlans: GroupApplyMemberPlan[]
  sharedMemberWarnings: Array<{ botId: string; botName: string; otherGroupNames: string[] }>
  remoteReadOnlyMembers: GroupRemoteMemberInfo[]
  skippedInactiveMembers: Array<{ botId: string; botName: string; reason: string }>
  transactionNotice: string
}

export interface GroupApplyBotResult {
  botId: string
  botName: string
  mcpStatus: 'migrated' | 'attached' | 'unchanged' | 'failed' | 'skipped'
  mcpTxId: string | null
  disciplineStatus: 'refreshed' | 'projected' | 'unchanged' | 'failed' | 'skipped'
  overallStatus: 'updated' | 'unchanged' | 'partial' | 'failed'
  errorCode: string | null
}

export interface GroupApplyConfirmResult {
  dryRun: false
  groupId: string
  groupName: string
  transactionNotice: string
  vaultDisciplineUpdated: boolean
  vaultErrorCode: string | null
  succeededCount: number
  unchangedCount: number
  failedCount: number
  results: GroupApplyBotResult[]
}
