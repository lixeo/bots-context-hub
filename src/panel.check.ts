// `orca plugin check` renders the panel across normal, empty, and error states.
import { defineCheck, hostError } from 'orca/testing'
import type {
  ComplianceAudit,
  ContextGuardStatus,
  GroupsOverview,
  HubEntryDetail,
  HubOverview,
  SkillGovernanceInventory,
  UsageMetrics
} from './protocol'

const sampleOverview: HubOverview = {
  dbPath: 'C:/Users/demo/.orca/context-hub/hub.sqlite',
  dbExists: true,
  scopeFilter: null,
  scopes: ['group-orca'],
  ssots: [
    {
      scope: 'group-orca',
      exists: true,
      version: 3,
      goal: '落地 L3 Context Hub MCP Server 与 Orca 侧边栏插件',
      decisions: ['使用 Node.js 24 原生 node:sqlite + FTS5', '保持零第三方 npm 依赖'],
      constraints: ['插件仅只读访问，不修改本地 Bot 配置'],
      open_questions: ['后续是否增加跨 Scope 归档策略'],
      updated_at: 1796890000000
    }
  ],
  entries: [
    {
      handle: 'ctx://group-orca/item-26-arch',
      scope: 'group-orca',
      key: 'item-26-arch',
      title: 'Item 26 Phase 2 架构设计',
      summary: '描述 SQLite 存储层、6 个 MCP 工具与侧边栏插件设计',
      char_count: 5420,
      section_count: 3,
      author_bot: 'developer',
      item_ref: 'Item 26',
      created_at: 1796880000000,
      updated_at: 1796890000000,
      estimated_saved_chars: 5310
    }
  ],
  entriesOffset: 0,
  entriesLimit: 50,
  entriesHasMore: false,
  entriesNextOffset: null,
  totalEntries: 1,
  totalChars: 5420,
  estimatedSavedChars: 5310,
  phase1Files: [
    {
      scope: 'bots-group-context-opt',
      relativePath: 'bots-group-context-opt/ssot.md',
      fileName: 'ssot.md',
      title: 'SSOT',
      sizeBytes: 1788,
      updatedAt: 1796885000000,
      status: 'file-only'
    }
  ],
  refreshedAt: 1796890000000
}

const sampleDetail: HubEntryDetail = {
  handle: 'ctx://group-orca/item-26-arch',
  scope: 'group-orca',
  key: 'item-26-arch',
  title: 'Item 26 Phase 2 架构设计',
  summary: '描述 SQLite 存储层、6 个 MCP 工具与侧边栏插件设计',
  text: '# 架构总览\n\n使用 node:sqlite WAL 与 FTS5 提供共享上下文检索。',
  offset: 0,
  returned_chars: 46,
  total_chars: 5420,
  section_chars: 5420,
  selected_section: null,
  truncated: true,
  next_offset: 46,
  truncation_notice: 'Truncated output (46 of 5420 chars shown; max_chars=2400). Call ctx_get with offset=46 to continue.',
  sections: [
    { index: 1, level: 1, heading: '架构总览', start: 0, end: 1800, chars: 1800 },
    { index: 2, level: 2, heading: 'MCP 工具定义', start: 1800, end: 3600, chars: 1800 },
    { index: 3, level: 2, heading: '侧边栏插件', start: 3600, end: 5420, chars: 1820 }
  ],
  total_sections: 3,
  sections_truncated: false,
  author_bot: 'developer',
  item_ref: 'Item 26',
  updated_at: 1796890000000
}

const sampleUsage: UsageMetrics = {
  l3: { status: 'missing', days: [], totalChars: 0, savedChars: 0, missingAuthors: 0, authors: [], ssots: [] },
  claude: {
    checkedAtMs: 0, fileMtimeMs: null, scanEnabled: null, lastScanStartedAt: null,
    lastScanCompletedAt: null, lastScanError: null, overallFirstDate: null, overallLastDate: null,
    windowFirstDate: null, windowLastDate: null, windowDates: [],
    freshnessAgeMs: 1200000, scanAgeMinutes: 20, freshnessSource: 'lastScanCompletedAt', freshnessStatus: 'fresh',
    sourceLatestMtimeMs: null, sourceNewerThanSnapshot: false, sourceLagMinutes: null, sourceProbeTruncated: false,
    provider: 'claude',
    available: true,
    filePath: 'C:/Users/demo/AppData/Roaming/orca/orca-claude-usage.json',
    daysWindow: 7,
    activeDays: 3,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 300,
    cacheWriteTokens: 80,
    cacheWrite1hTokens: 60,
    totalTokens: 500,
    cacheReadRatio: 300 / 480,
    cacheReuseRatio: 300 / 400,
    cacheRatioLabel: '缓存读取 / 总输入',
    turnOrEventCount: 42,
    note: null
  },
  codex: {
    checkedAtMs: 0, fileMtimeMs: null, scanEnabled: null, lastScanStartedAt: null,
    lastScanCompletedAt: null, lastScanError: null, overallFirstDate: null, overallLastDate: null,
    windowFirstDate: null, windowLastDate: null, windowDates: [],
    freshnessAgeMs: 1200000, scanAgeMinutes: 20, freshnessSource: 'lastScanCompletedAt', freshnessStatus: 'fresh',
    sourceLatestMtimeMs: null, sourceNewerThanSnapshot: false, sourceLagMinutes: null, sourceProbeTruncated: false,
    provider: 'codex',
    available: true,
    filePath: 'C:/Users/demo/AppData/Roaming/orca/orca-codex-usage.json',
    daysWindow: 7,
    activeDays: 5,
    inputTokens: 58416338,
    outputTokens: 256414,
    cacheReadTokens: 57228672,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 58672752,
    cacheReadRatio: 57228672 / 58416338,
    cacheReuseRatio: 57228672 / 58416338,
    cacheRatioLabel: '缓存输入 / 总输入',
    turnOrEventCount: 333,
    note: null
  },
  globalSkillsCount: 42,
  globalSkillsThreshold: 30,
  globalSkillsWarning: true,
  providerCoverage: {
    available: true,
    totalActiveBots: 4,
    coveredBots: 2,
    uncoveredBots: 2,
    coveredByProvider: [{ provider: 'claude', count: 1 }, { provider: 'codex', count: 1 }],
    uncoveredByProvider: [{ provider: 'antigravity', count: 1 }, { provider: 'pi', count: 1 }]
  },
  botMetrics: [
    {
      botId: 'bot-codex-1',
      botName: 'Reviewer-Bot',
      runtime: 'codex',
      groupIds: ['grp-demo-1'],
      groupNames: ['group-orca'],
      confidence: 'exact_session',
      tokenDataAvailable: true,
      blindSpotReason: null,
      sessionCount: 2,
      matchedSessions: 2,
      turnCount: 48,
      stepCount: null,
      breakdown: {
        inputTokens: 120000,
        outputTokens: 6400,
        cacheReadTokens: 112000,
        cacheWriteTokens: 0,
        reasoningTokens: 2100,
        totalTokens: 126400,
        costUsd: null
      },
      lastActivityAt: 1796890000000,
      snapshotAt: 1796890000000
    },
    {
      botId: 'bot-agy-1',
      botName: 'Lead-Agy',
      runtime: 'antigravity',
      groupIds: ['grp-demo-1'],
      groupNames: ['group-orca'],
      confidence: 'unattributed',
      tokenDataAvailable: false,
      blindSpotReason: '运行时未上报 Token 用量',
      sessionCount: 1,
      matchedSessions: 0,
      turnCount: 0,
      stepCount: 34,
      breakdown: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: null
      },
      lastActivityAt: 1796889000000,
      snapshotAt: 1796890000000
    }
  ],
  groupMetrics: [
    {
      groupId: 'grp-demo-1',
      groupName: 'group-orca',
      totalMembers: 2,
      attributedMembers: 1,
      blindSpotMembers: 1,
      coverageRatio: 0.5,
      blindSpotBotNames: ['Lead-Agy'],
      blindSpotReasons: ['运行时未上报 Token 用量'],
      breakdown: {
        inputTokens: 120000,
        outputTokens: 6400,
        cacheReadTokens: 112000,
        cacheWriteTokens: 0,
        reasoningTokens: 2100,
        totalTokens: 126400,
        costUsd: null
      },
      snapshotAt: 1796890000000
    }
  ],
  attributionSnapshotAt: 1796890000000,
  attributionWarnings: [],
  contextHealth: {
    lowCacheThreshold: 0.8,
    lowCacheHitBots: [],
    inflation: {
      metricBasis: 'turn_peak',
      scannedSessions: 2,
      over250kCount: 0,
      over500kCount: 0,
      maxPeakTokens: 180000,
      truncated: false
    },
    cacheCollapseDays: [],
    guardStatus: {
      policy: {
        preset: 'balanced',
        bashMaxOutputChars: 12000,
        maxMcpOutputTokens: 6000,
        largeWindowAutoCompactPct: 35,
        applyAutoCompactToAllModels: false,
        updatedAt: 1796890000000
      },
      hook: {
        installed: false,
        scriptDeployed: false,
        scriptUpToDate: false,
        hookEntryCount: 0,
        settingsExists: true,
        settingsLabel: '~/.claude/settings.json',
        scriptLabel: '~/.orca/context-hub/bin/tool-output-guard.mjs',
        nodeMeetsRequirement: true,
        issue: null
      },
      toolLogs: { fileCount: 0, totalBytes: 0 },
      refreshedAt: 1796890000000
    },
    refreshedAt: 1796890000000
  },
  skillsDir: '全局技能目录',
  refreshedAt: 1796890000000
}

const sampleCompliance: ComplianceAudit = {
  botsDirExists: true,
  activeBotCheckAvailable: true,
  totalBots: 2,
  activeBots: 1,
  compliantBots: 1,
  mcpAttachedCurrent: 0,
  mcpStaleVersion: 0,
  l1Matched: 0,
  bots: [
    {
      dirName: 'codex',
      botName: 'Reviewer-Bot',
      botId: 'bot-codex-1',
      activeInOrca: true,
      hasSoulFile: true,
      hasSoulDiscipline: true,
      hasSkillFile: true,
      compliant: true,
      mcpStatus: 'missing', serviceName: null, transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
      canGenerateRegisterCommand: true
    },
    {
      dirName: 'chat',
      botName: 'Assistant-Bot',
      botId: 'bot-chat-1',
      activeInOrca: false,
      hasSoulFile: true,
      hasSoulDiscipline: false,
      hasSkillFile: false,
      compliant: false,
      mcpStatus: 'unknown', serviceName: null, transport: null, matchesCurrent: null, issue: 'unavailable', l1Status: 'unknown',
      canGenerateRegisterCommand: false
    }
  ],
  nodeVersion: '24.21.0',
  nodeMeetsRequirement: true,
  serverScriptReadable: true, workerCliReadable: true,
  canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
  commandShellKind: 'powershell',
  refreshedAt: 1796890000000
}

const emptyOverview: HubOverview = {
  dbPath: 'C:/Users/demo/.orca/context-hub/hub.sqlite',
  dbExists: false,
  scopeFilter: null,
  scopes: [],
  ssots: [],
  entries: [],
  entriesOffset: 0,
  entriesLimit: 50,
  entriesHasMore: false,
  entriesNextOffset: null,
  totalEntries: 0,
  totalChars: 0,
  estimatedSavedChars: 0,
  phase1Files: [],
  refreshedAt: 1796890000000
}

const emptyUsage: UsageMetrics = {
  l3: { status: 'missing', days: [], totalChars: 0, savedChars: 0, missingAuthors: 0, authors: [], ssots: [] },
  claude: {
    checkedAtMs: 0, fileMtimeMs: null, scanEnabled: null, lastScanStartedAt: null,
    lastScanCompletedAt: null, lastScanError: null, overallFirstDate: null, overallLastDate: null,
    windowFirstDate: null, windowLastDate: null, windowDates: [],
    freshnessAgeMs: null, scanAgeMinutes: null, freshnessSource: null, freshnessStatus: 'missing',
    sourceLatestMtimeMs: null, sourceNewerThanSnapshot: false, sourceLagMinutes: null, sourceProbeTruncated: false,
    provider: 'claude',
    available: false,
    filePath: 'orca-claude-usage.json',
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
    freshnessAgeMs: null, scanAgeMinutes: null, freshnessSource: null, freshnessStatus: 'missing',
    sourceLatestMtimeMs: null, sourceNewerThanSnapshot: false, sourceLagMinutes: null, sourceProbeTruncated: false,
    provider: 'codex',
    available: false,
    filePath: 'orca-codex-usage.json',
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
  globalSkillsCount: 12,
  globalSkillsThreshold: 30,
  globalSkillsWarning: false,
  skillsDir: 'C:/Users/demo/.agents/skills',
  refreshedAt: 1796890000000
}

const emptyCompliance: ComplianceAudit = {
  botsDirExists: false,
  activeBotCheckAvailable: false,
  totalBots: 0,
  activeBots: 0,
  compliantBots: 0,
  bots: [],
  nodeVersion: null,
  nodeMeetsRequirement: false,
  serverScriptReadable: true, workerCliReadable: true,
  canGenerateRegisterCommand: false, canGenerateWorkerCliCommand: false,
  nodeIssueReason: null,
  commandShellKind: 'posix',
  refreshedAt: 1796890000000
}

const sampleSkillInventory: SkillGovernanceInventory = {
  paths: {
    globalSkillsLabel: '~/.agents/skills',
    aliasDirLabels: ['~/.claude/skills', '~/.gemini/config/skills'],
    vaultLabel: '~/.orca/skill-vault',
    botsLabel: '~/.orca/bots'
  },
  vaultManifestRevision: 2,
  pendingVaultOperations: [],
  retainedVaultSkills: [],
  tokenEstimateNote: '元数据库存估算口径：Math.round(nonCjk / 4 + cjk)（基于 name + description）',
  healthyLimit: 12,
  warnLimit: 30,
  healthStatus: 'warning',
  globalCount: 15,
  vaultCount: 1,
  globalEstimatedTokens: 640,
  vaultEstimatedTokens: 48,
  savedEstimatedTokens: 48,
  categoryCounts: {
    'pstack-principle': 8,
    'pstack-workflow': 3,
    'orca-bundled': 2,
    'bot-discipline': 1,
    custom: 1
  },
  globalSkills: [
    {
      skillId: 'principle-fix-root-causes',
      name: 'principle-fix-root-causes',
      description: 'Apply when debugging. Trace each symptom back to the first place the system went wrong.',
      source: 'global',
      category: 'pstack-principle',
      sha256: 'abc123',
      charCount: 1200,
      sectionCount: 3,
      hasReferences: false,
      hasScripts: false,
      estimatedMetadataTokens: 32,
      aliasCount: 1,
      aliasLabels: ['~/.claude/skills/principle-fix-root-causes'],
      upstreamVersion: '1.0.0',
      upstreamCommit: null,
      updatedAt: 1796890000000
    },
    {
      skillId: 'bots-group-context-discipline',
      name: 'bots-group-context-discipline',
      description: '群聊上下文与 Token 纪律规范',
      source: 'global',
      category: 'bot-discipline',
      sha256: 'def456',
      charCount: 1800,
      sectionCount: 4,
      hasReferences: true,
      hasScripts: false,
      estimatedMetadataTokens: 28,
      aliasCount: 0,
      aliasLabels: [],
      upstreamVersion: null,
      upstreamCommit: null,
      updatedAt: 1796890000000
    }
  ],
  vaultSkills: [
    {
      skillId: 'orca-emulator',
      name: 'orca-emulator',
      description: 'iOS Simulator control from inside Orca.',
      source: 'vault',
      category: 'orca-bundled',
      sha256: 'ghi789',
      charCount: 2400,
      sectionCount: 3,
      hasReferences: false,
      hasScripts: false,
      estimatedMetadataTokens: 48,
      recordedAliasCount: 1,
      recordedAliasLabels: ['~/.claude/skills/orca-emulator'],
      manifestState: 'committed',
      archivedAt: 1796885000000,
      upstreamVersion: null,
      upstreamCommit: null,
      updatedAt: 1796885000000
    }
  ],
  profiles: {
    'group-common': ['bots-group-context-discipline'],
    lead: ['bots-group-context-discipline', 'architect', 'plan'],
    researcher: ['bots-group-context-discipline', 'how', 'why'],
    builder: ['bots-group-context-discipline', 'typescript-best-practices', 'tdd'],
    reviewer: ['bots-group-context-discipline', 'interrogate', 'blast-radius'],
    verifier: ['bots-group-context-discipline', 'tdd', 'benchmark-checklist']
  },
  activeBotCheckAvailable: true,
  bots: [
    {
      botHandle: 'bot-fixture-reviewer',
      botName: 'Reviewer-Bot',
      botId: 'bot-codex-1',
      dirName: 'codex',
      displayName: 'Reviewer-Bot (codex · bot-codex-1)',
      activeInOrca: true,
      profile: 'reviewer',
      expectedSkills: ['bots-group-context-discipline', 'interrogate', 'blast-radius'],
      missingSources: ['interrogate', 'blast-radius'],
      profileStatus: 'partial_missing_sources',
      pendingAction: null,
      canExitPending: false,
      retainedSkills: [],
      registeredManagedCount: 1,
      manifestRevision: 1,
      managedSkills: [
        {
          skillId: 'bots-group-context-discipline',
          source: 'global',
          sha256: 'def456',
          packageSha256: 'pkg456',
          profile: 'reviewer',
          projectedAt: 1796889000000
        }
      ],
      manualSkills: ['custom-manual-skill']
    }
  ],
  refreshedAt: 1796890000000
}

const emptySkillInventory: SkillGovernanceInventory = {
  paths: {
    globalSkillsLabel: '~/.agents/skills',
    aliasDirLabels: [],
    vaultLabel: '~/.orca/skill-vault',
    botsLabel: '~/.orca/bots'
  },
  vaultManifestRevision: 0,
  pendingVaultOperations: [],
  retainedVaultSkills: [],
  tokenEstimateNote: '元数据库存估算口径：Math.round(nonCjk / 4 + cjk)（基于 name + description）',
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

const sampleGroups: GroupsOverview = {
  available: true,
  groups: [
    {
      id: 'grp-demo-1',
      name: 'group-orca',
      hostId: 'local',
      createdAt: 1796800000000,
      sidebarOrder: 0,
      threadCount: 1,
      members: [
        {
          botId: 'bot-codex-1',
          botName: 'Reviewer-Bot',
          dirName: 'codex',
          runtime: 'codex',
          sessionId: 'bot-group-member-demo-1',
          activeInOrca: true,
          mcpStatus: 'missing',
          attachmentMode: 'none',
          canMigrateToShim: true,
          l1Status: 'missing',
          disciplineOutdated: false,
          profile: 'reviewer',
          profileStatus: 'partial_missing_sources',
          missingSources: ['interrogate'],
          sharedGroupCount: 1,
          sharedGroupNames: [],
          activity: {
            activitySource: 'inferred',
            lastActivityAt: 1796890000000,
            activeTurnCount: 1,
            snapshotAt: 1796890000000
          }
        },
        {
          botId: 'bot-agy-1',
          botName: 'Lead-Agy',
          dirName: 'lead',
          runtime: 'antigravity',
          sessionId: 'bot-group-member-demo-2',
          activeInOrca: true,
          mcpStatus: 'attached_current',
          attachmentMode: 'shim',
          canMigrateToShim: false,
          l1Status: 'matched',
          disciplineOutdated: false,
          profile: 'lead',
          profileStatus: 'complete',
          missingSources: [],
          sharedGroupCount: 1,
          sharedGroupNames: [],
          activity: {
            activitySource: 'inferred',
            lastActivityAt: 1796889000000,
            activeTurnCount: 0,
            snapshotAt: 1796890000000
          }
        }
      ],
      remoteMembers: [{ botId: 'bot-remote-1', displayName: 'Remote-Helper', hostId: 'remote', readOnly: true }],
      work: {
        totalItems: 3,
        workingItems: 1,
        needsYouItems: 1,
        waitingItems: 0,
        plannedItems: 0,
        doneItems: 1,
        activeTasksCount: 1,
        openItems: [
          {
            uid: 'item-uid-1',
            number: 42,
            ownerBotId: 'bot-codex-1',
            chatId: 'bot-group-member-demo-1',
            status: 'needs_you',
            title: '确认 v0.6.1 窄侧栏布局方案',
            updatedAt: 1796890000000
          }
        ],
        activeTasks: [
          {
            id: 'task-demo-1',
            runId: 'run-demo',
            title: '执行 v0.6.1 门禁校验',
            status: 'dispatched',
            dispatchState: 'ready',
            itemUid: 'item-uid-1'
          }
        ]
      },
      governance: {
        totalMembers: 3,
        localActiveMembers: 2,
        localInactiveMembers: 0,
        remoteReadOnlyMembers: 1,
        mcpReadyCount: 1,
        mcpNeedsActionCount: 1,
        l1MatchedCount: 1,
        disciplineOutdatedCount: 1,
        pendingFixCount: 1,
        sharedMemberBotIds: [],
        allCompliant: false
      }
    }
  ],
  ungroupedBots: [],
  warnings: [],
  hostBoundaryNote: 'Orca 1.4.311 宿主仅在 Bot/Worktree 侧边栏挂载插件面板。',
  snapshotAt: 1796890000000
}

const emptyGroups: GroupsOverview = {
  available: false,
  groups: [],
  ungroupedBots: [],
  warnings: ['未检测到本地 orchestration.db 群组数据。'],
  hostBoundaryNote: 'Orca 1.4.311 宿主仅在 Bot/Worktree 侧边栏挂载插件面板。',
  snapshotAt: 1796890000000
}

const sampleGuardStatus: ContextGuardStatus = sampleUsage.contextHealth!.guardStatus

export default defineCheck({
  loaded: {
    requests: {
      'groups.overview': () => sampleGroups,
      'hub.overview': () => sampleOverview,
      'hub.entryDetail': () => sampleDetail,
      'metrics.usage': () => sampleUsage,
      'guard.status': () => sampleGuardStatus,
      'guard.setPolicy': () => sampleGuardStatus,
      'compliance.audit': () => sampleCompliance,
      'skills.inventory': () => sampleSkillInventory
    }
  },
  empty: {
    requests: {
      'groups.overview': () => emptyGroups,
      'hub.overview': () => emptyOverview,
      'metrics.usage': () => emptyUsage,
      'guard.status': () => sampleGuardStatus,
      'compliance.audit': () => emptyCompliance,
      'skills.inventory': () => emptySkillInventory
    }
  },
  error: {
    requests: {
      'groups.overview': () => {
        throw hostError('action_failed', 'Simulated Groups SQLite read failure')
      },
      'hub.overview': () => {
        throw hostError('action_failed', 'Simulated SQLite read failure')
      },
      'metrics.usage': () => sampleUsage,
      'guard.status': () => sampleGuardStatus,
      'compliance.audit': () => sampleCompliance,
      'skills.inventory': () => {
        throw hostError('action_failed', 'Simulated skill inventory read failure')
      }
    }
  }
})
