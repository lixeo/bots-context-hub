// Shared fixtures for panel component tests (non-.test. helper module).
import type {
  GroupsOverview,
  HubEntryDetail,
  SkillGovernanceInventory,
  UsageMetrics
} from '../protocol'

export const emptyGroupsFixture: GroupsOverview = {
  available: true,
  groups: [],
  ungroupedBots: [],
  warnings: [],
  hostBoundaryNote: 'Orca 1.4.311 宿主仅在 Bot/Worktree 侧边栏挂载插件面板。',
  snapshotAt: 1796890000000
}

export const usageFixture: UsageMetrics = {
  l3: { status: 'missing', days: [], totalChars: 0, savedChars: 0, missingAuthors: 0, authors: [], ssots: [] },
  claude: {
    checkedAtMs: 0, fileMtimeMs: null, scanEnabled: null, lastScanStartedAt: null,
    lastScanCompletedAt: null, lastScanError: null, overallFirstDate: null, overallLastDate: null,
    windowFirstDate: null, windowLastDate: null, windowDates: [],
    freshnessAgeMs: null, freshnessSource: null, freshnessStatus: 'missing',
    provider: 'claude',
    available: false,
    filePath: 'claude.json',
    daysWindow: 7,
    activeDays: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    cacheReadRatio: null,
    cacheReuseRatio: null,
    cacheRatioLabel: '缓存读取 / 总输入',
    turnOrEventCount: 0,
    note: '未检测到本地用量文件'
  },
  codex: {
    checkedAtMs: 0, fileMtimeMs: null, scanEnabled: null, lastScanStartedAt: null,
    lastScanCompletedAt: null, lastScanError: null, overallFirstDate: null, overallLastDate: null,
    windowFirstDate: null, windowLastDate: null, windowDates: [],
    freshnessAgeMs: null, freshnessSource: null, freshnessStatus: 'missing',
    provider: 'codex',
    available: false,
    filePath: 'codex.json',
    daysWindow: 7,
    activeDays: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    cacheReadRatio: null,
    cacheReuseRatio: null,
    cacheRatioLabel: '缓存输入 / 总输入',
    turnOrEventCount: 0,
    note: '未检测到本地用量文件'
  },
  globalSkillsCount: 10,
  globalSkillsThreshold: 30,
  globalSkillsWarning: false,
  skillsDir: 'C:/tmp/skills',
  refreshedAt: 1796890000000
}

export const emptySkillsFixture: SkillGovernanceInventory = {
  paths: {
    globalSkillsLabel: '~/.agents/skills',
    aliasDirLabels: [],
    vaultLabel: '~/.orca/skill-vault',
    botsLabel: '~/.orca/bots'
  },
  vaultManifestRevision: 0,
  pendingVaultOperations: [],
  retainedVaultSkills: [],
  tokenEstimateNote: '元数据库存估算口径：Math.round(nonCjk / 4 + cjk)',
  healthyLimit: 12,
  warnLimit: 30,
  healthStatus: 'healthy',
  globalCount: 0,
  vaultCount: 0,
  globalEstimatedTokens: 0,
  vaultEstimatedTokens: 0,
  savedEstimatedTokens: 0,
  categoryCounts: {
    'pstack-principle': 0,
    'pstack-workflow': 0,
    'orca-bundled': 0,
    'bot-discipline': 0,
    custom: 0
  },
  globalSkills: [],
  vaultSkills: [],
  profiles: {
    'group-common': ['bots-group-context-discipline'],
    builder: ['bots-group-context-discipline', 'typescript-best-practices', 'tdd']
  },
  activeBotCheckAvailable: false,
  bots: [],
  refreshedAt: 1796890000000
}

export function makeDetail(handle: string): HubEntryDetail {
  return {
    handle,
    scope: handle.split('/')[2] ?? 's',
    key: handle.split('/')[3] ?? 'k',
    title: `Title ${handle}`,
    summary: 'Summary',
    text: `Body of ${handle}`,
    offset: 0,
    returned_chars: 10,
    total_chars: 10,
    section_chars: 10,
    selected_section: null,
    truncated: false,
    next_offset: null,
    truncation_notice: null,
    sections: [{ index: 1, level: 1, heading: 'Full', start: 0, end: 10, chars: 10 }],
    total_sections: 1,
    sections_truncated: false,
    author_bot: null,
    item_ref: null,
    updated_at: 1796890000000
  }
}
