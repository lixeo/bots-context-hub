// `orca plugin check` renders the panel across normal, empty, and error states.
import { defineCheck, hostError } from 'orca/testing'
import type { ComplianceAudit, HubEntryDetail, HubOverview, UsageMetrics } from './protocol'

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
  claude: {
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
  skillsDir: 'C:/Users/demo/.agents/skills',
  refreshedAt: 1796890000000
}

const sampleCompliance: ComplianceAudit = {
  botsDir: 'C:/Users/demo/.orca/bots',
  botsDirExists: true,
  activeBotCheckAvailable: true,
  totalBots: 2,
  activeBots: 1,
  compliantBots: 1,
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
      registerCommand:
        "orca bot tools add '\\\"C:\\Program Files\\nodejs\\node.exe\\\" \\\"C:\\repo\\mcp\\server.mjs\\\"' --name bots-context-hub --bot 'bot-codex-1' --environment local"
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
      registerCommand: null
    }
  ],
  mcpServerPath: 'C:/repo/bots-context-hub/mcp/server.mjs',
  registerCommandExample:
    "orca bot tools add '\\\"C:\\Program Files\\nodejs\\node.exe\\\" \\\"C:\\repo\\mcp\\server.mjs\\\"' --name bots-context-hub --bot 'bot-codex-1' --environment local",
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
  claude: {
    provider: 'claude',
    available: false,
    filePath: 'C:/Users/demo/AppData/Roaming/orca/orca-claude-usage.json',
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
    provider: 'codex',
    available: false,
    filePath: 'C:/Users/demo/AppData/Roaming/orca/orca-codex-usage.json',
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
  botsDir: 'C:/Users/demo/.orca/bots',
  botsDirExists: false,
  activeBotCheckAvailable: false,
  totalBots: 0,
  activeBots: 0,
  compliantBots: 0,
  bots: [],
  mcpServerPath: 'C:/repo/bots-context-hub/mcp/server.mjs',
  registerCommandExample:
    "orca bot tools add '\\\"C:\\Program Files\\nodejs\\node.exe\\\" \\\"C:\\repo\\mcp\\server.mjs\\\"' --name bots-context-hub --bot '<bot-name>'",
  refreshedAt: 1796890000000
}

export default defineCheck({
  loaded: {
    requests: {
      'hub.overview': () => sampleOverview,
      'hub.entryDetail': () => sampleDetail,
      'metrics.usage': () => sampleUsage,
      'compliance.audit': () => sampleCompliance
    }
  },
  empty: {
    requests: {
      'hub.overview': () => emptyOverview,
      'metrics.usage': () => emptyUsage,
      'compliance.audit': () => emptyCompliance
    }
  },
  error: {
    requests: {
      'hub.overview': () => {
        throw hostError('action_failed', 'Simulated SQLite read failure')
      },
      'metrics.usage': () => sampleUsage,
      'compliance.audit': () => sampleCompliance
    }
  }
})
