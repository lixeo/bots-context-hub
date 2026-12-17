// Panel v0.6.1 280px narrow-sidebar layout & visual hierarchy contract tests:
// 2-char tabs, zero high-padding Card stacking, 2x2 KPI grids, zero first-screen prose walls,
// compact 1-line rows with on-demand expand, and zero loss of original interactive capabilities.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  GroupsOverview,
  HubOverview,
  SkillGovernanceInventory,
  UsageMetrics
} from '../protocol'
import { emptySkillsFixture, makeDetail, usageFixture } from './panel-helpers'

interface TreeNode {
  type?: string
  props?: Record<string, unknown>
  children?: unknown[]
}

function collectNodes(node: unknown, out: TreeNode[] = [], visibleOnly = false, activeTabVal?: string): TreeNode[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out, visibleOnly, activeTabVal)
    return out
  }
  const rec = node as TreeNode
  if (typeof rec.type === 'string') out.push(rec)
  if (visibleOnly && rec.type === 'Collapsible' && rec.props?.open !== true) {
    return out
  }
  const nextActiveTab = rec.type === 'Tabs' && typeof rec.props?.value === 'string' ? rec.props.value : activeTabVal
  if (visibleOnly && rec.type === 'Tab' && nextActiveTab && rec.props?.value !== nextActiveTab) {
    return out
  }
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) collectNodes(child, out, visibleOnly, nextActiveTab)
  }
  return out
}

function textContent(node: TreeNode): string {
  if (!Array.isArray(node.children)) return ''
  return node.children
    .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : textContent(c as TreeNode)))
    .join('')
}

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('v0.6.1 280px narrow-sidebar layout: 2-char tabs, zero Cards, 2x2 KPI grids, short badges, compact rows, and zero lost interactions', async () => {
  const groupsOverview: GroupsOverview = {
    available: true,
    groups: [
      {
        id: 'grp-1',
        name: 'CoreTeam',
        hostId: 'local',
        createdAt: 1796800000000,
        sidebarOrder: 0,
        threadCount: 2,
        members: [
          {
            botId: 'bot-1',
            botName: 'Architect-Gemini-Long-Name',
            dirName: 'arch',
            runtime: 'antigravity',
            sessionId: 'bgm-1',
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
            activity: { activitySource: 'inferred', lastActivityAt: 1796890000000, activeTurnCount: 0, snapshotAt: 1796895000000 }
          },
          {
            botId: 'bot-2',
            botName: 'Builder-Codex',
            dirName: 'builder',
            runtime: 'codex',
            sessionId: 'bgm-2',
            activeInOrca: true,
            mcpStatus: 'missing',
            attachmentMode: 'none',
            canMigrateToShim: true,
            l1Status: 'missing',
            disciplineOutdated: true,
            profile: 'builder',
            profileStatus: 'complete',
            missingSources: [],
            sharedGroupCount: 1,
            sharedGroupNames: [],
            activity: { activitySource: 'inferred', lastActivityAt: 1796890000000, activeTurnCount: 1, snapshotAt: 1796895000000 }
          }
        ],
        remoteMembers: [{ botId: 'bot-r', displayName: 'Remote-Node', hostId: 'remote', readOnly: true }],
        work: {
          totalItems: 4,
          workingItems: 2,
          needsYouItems: 1,
          waitingItems: 0,
          plannedItems: 0,
          doneItems: 1,
          activeTasksCount: 3,
          openItems: [],
          activeTasks: []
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
    hostBoundaryNote: 'host boundary',
    snapshotAt: 1796895000000
  }

  let hasAttrWarning = false
  let hasGlobalSkillsWarning = false
  const buildUsage = (): UsageMetrics => ({
    ...usageFixture,
    globalSkillsCount: hasGlobalSkillsWarning ? 35 : 10,
    globalSkillsThreshold: 30,
    globalSkillsWarning: hasGlobalSkillsWarning,
    claude: { ...usageFixture.claude, available: true, freshnessStatus: 'fresh', totalTokens: 400_000_000, cacheReadRatio: 0.92 },
    codex: { ...usageFixture.codex, available: true, freshnessStatus: 'fresh', totalTokens: 1_000_000_000, cacheReadRatio: 0.99 },
    l3: { status: 'ok', days: [{ day: '2026-12-17', created: 1, updated: 2 }], totalChars: 12000, savedChars: 11200, missingAuthors: 0, authors: [], ssots: [] },
    groupMetrics: [
      {
        groupId: 'grp-1',
        groupName: 'CoreTeam',
        totalMembers: 2,
        attributedMembers: 1,
        blindSpotMembers: 1,
        coverageRatio: 0.5,
        blindSpotBotNames: ['Architect-Gemini-Long-Name'],
        blindSpotReasons: ['运行时未上报 Token'],
        breakdown: { inputTokens: 1_200_000_000, outputTokens: 200_000_000, cacheReadTokens: 1_100_000_000, cacheWriteTokens: 0, reasoningTokens: 50_000, totalTokens: 1_400_000_000, costUsd: null },
        snapshotAt: 1796895000000
      }
    ],
    botMetrics: [
      {
        botId: 'bot-2',
        botName: 'Builder-Codex',
        runtime: 'codex',
        groupIds: ['grp-1'],
        groupNames: ['CoreTeam'],
        confidence: 'exact_session',
        tokenDataAvailable: true,
        blindSpotReason: null,
        sessionCount: 3,
        matchedSessions: 3,
        turnCount: 42,
        stepCount: null,
        breakdown: { inputTokens: 120_000, outputTokens: 6_400, cacheReadTokens: 110_000, cacheWriteTokens: 0, reasoningTokens: 1_200, totalTokens: 126_400, costUsd: null },
        lastActivityAt: 1796890000000,
        snapshotAt: 1796895000000
      },
      {
        botId: 'bot-1',
        botName: 'Architect-Gemini-Long-Name',
        runtime: 'antigravity',
        groupIds: ['grp-1'],
        groupNames: ['CoreTeam'],
        confidence: 'unattributed',
        tokenDataAvailable: false,
        blindSpotReason: '运行时未上报 Token',
        sessionCount: 1,
        matchedSessions: 0,
        turnCount: 0,
        stepCount: 18,
        breakdown: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, costUsd: null },
        lastActivityAt: 1796890000000,
        snapshotAt: 1796895000000
      }
    ],
    attributionWarnings: hasAttrWarning ? ['跳过 1 行损坏记录'] : [],
    refreshedAt: Date.now()
  })

  const skillsInv: SkillGovernanceInventory = {
    ...emptySkillsFixture,
    healthStatus: 'warning',
    globalCount: 16,
    vaultCount: 4,
    savedEstimatedTokens: 320,
    globalSkills: [
      {
        skillId: 'principle-a',
        name: 'principle-a',
        description: 'Long description that must not clutter 280px rows',
        source: 'global',
        category: 'pstack-principle',
        sha256: 'a',
        charCount: 400,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 30,
        aliasCount: 0,
        aliasLabels: [],
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1
      }
    ],
    disciplineSync: {
      skillId: 'bots-group-context-discipline',
      bundledSha256: 'bbbbbbbbbbbb',
      currentSourceSha256: 'bbbbbbbbbbbb',
      vaultNeedsUpdate: false,
      outdatedBotCount: 0,
      outdatedBotNames: [],
      needsRefresh: false
    }
  }

  const hubOverview: HubOverview = {
    dbPath: 'hub.sqlite',
    dbExists: true,
    scopeFilter: null,
    scopes: ['CoreTeam'],
    ssots: [
      {
        scope: 'CoreTeam',
        exists: true,
        version: 4,
        goal: '完成 v0.6.1 窄侧栏重构并全部门禁通过',
        decisions: ['用 Box 替代高边距 Card'],
        constraints: ['严禁修改后端协议'],
        open_questions: [],
        updated_at: 1796895000000
      }
    ],
    entries: Array.from({ length: 7 }, (_, i) => ({
      handle: `ctx://CoreTeam/doc-${i + 1}`,
      scope: 'CoreTeam',
      key: `doc-${i + 1}`,
      title: `设计文档 ${i + 1}`,
      summary: `摘要 ${i + 1}`,
      char_count: 1500,
      section_count: 2,
      author_bot: 'builder',
      item_ref: null,
      created_at: 1,
      updated_at: 1,
      estimated_saved_chars: 1200
    })),
    entriesOffset: 0,
    entriesLimit: 50,
    entriesHasMore: false,
    entriesNextOffset: null,
    totalEntries: 7,
    totalChars: 10500,
    estimatedSavedChars: 8400,
    phase1Files: [],
    refreshedAt: Date.now()
  }

  const compliance: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 0,
    activeBots: 0,
    compliantBots: 0,
    bots: [],
    nodeVersion: '24.21.0',
    nodeMeetsRequirement: true,
    serverScriptReadable: true,
    workerCliReadable: true,
    canGenerateRegisterCommand: true,
    canGenerateWorkerCliCommand: true,
    commandShellKind: 'posix',
    refreshedAt: Date.now()
  }

  const host = mockHost({
    requests: {
      'groups.overview': () => groupsOverview,
      'hub.overview': () => hubOverview,
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => buildUsage(),
      'compliance.audit': () => compliance,
      'skills.inventory': () => skillsInv
    }
  })

  view = await mount(panel, { host })

  // 1. Header & 4 two-character Tab labels
  assert.ok(view.find({ type: 'Text', text: 'Context Hub' }))
  assert.ok(view.find({ type: 'IconButton', label: '刷新' }))
  const tabs = collectNodes(view.tree()).filter((n) => n.type === 'Tab')
  assert.deepEqual(
    tabs.map((t) => t.props?.label),
    ['群组', '用量', '技能', '知识']
  )

  // Helper to verify narrow-screen visual discipline on each default tab screen
  const assertNarrowBudget = (tabName: string) => {
    const nodes = collectNodes(view!.tree(), [], true)
    assert.equal(
      nodes.filter((n) => n.type === 'Card').length,
      0,
      `${tabName} should not use high-padding Card`
    )
    assert.equal(
      nodes.filter((n) => n.type === 'Collapsible' && n.props?.open === true).length,
      0,
      `${tabName} should have 0 default-expanded Collapsibles on first screen`
    )
    const grids = nodes.filter((n) => n.type === 'Grid' && n.props?.columns === 2)
    assert.ok(grids.length >= 1, `${tabName} should render a 2-column KPI Grid`)
    for (const badge of nodes.filter((n) => n.type === 'Badge')) {
      const label = textContent(badge)
      assert.ok(label.length <= 6, `${tabName} badge too long for 280px: "${label}"`)
    }
    for (const btn of nodes.filter((n) => n.type === 'Button')) {
      const label = textContent(btn)
      assert.ok(label.length <= 6, `${tabName} button too long for 280px: "${label}"`)
    }
    for (const textNode of nodes.filter((n) => n.type === 'Text')) {
      const content = textContent(textNode)
      assert.ok(content.length <= 72, `${tabName} first-screen text too long for 280px: "${content}"`)
    }
  }

  // Tab 1: 群组
  assertNarrowBudget('群组')
  assert.ok(view.find({ type: 'Text', text: '成员' }))
  assert.ok(view.find({ type: 'Text', text: '活跃任务' }))
  assert.ok(view.find({ type: 'Badge', text: 'MCP ✓' }))
  assert.ok(view.find({ type: 'Badge', text: 'L1 ✓' }))
  assert.ok(view.find({ type: 'Badge', text: '缺MCP' }))
  // N3: missing L1 takes priority over disciplineOutdated -> shows 缺L1
  assert.ok(view.find({ type: 'Badge', text: '缺L1' }))

  // Tab 2: 用量
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assertNarrowBudget('用量')
  assert.ok(view.find({ type: 'Text', text: '1.4B' }))
  assert.ok(view.find({ type: 'Text', text: '97%' }))
  assert.ok(view.find({ type: 'Text', text: '1/2' }))
  assert.ok(view.find({ type: 'Text', text: '11.2k字' }))
  // Compact Bot row shows 126k & 未上报 without 7-field breakdown wall on first screen
  assert.ok(view.find({ type: 'Text', text: '126k' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Builder-Codex 明细' }), null)
  // Expanding Builder-Codex shows breakdown without affecting Architect-Gemini
  await view.press({ type: 'IconButton', label: '明细 Builder-Codex' })
  assert.ok(view.find({ type: 'KeyValue', label: 'Builder-Codex 明细' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Architect-Gemini-Long-Name 明细' }), null)
  // 口径与告警 stays collapsed when warnings empty, auto-expands on live attributionWarnings OR globalSkillsWarning (N5), and allows manual collapse
  assert.equal(view.find({ type: 'Callout', text: /归因告警/ }), null)
  hasAttrWarning = true
  await view.press({ type: 'Button', text: '刷新' })
  assert.ok(view.find({ type: 'Callout', text: /归因告警/ }))
  await view.toggle({ type: 'Collapsible', label: /口径与告警/ })
  assert.equal(view.find({ type: 'Callout', text: /归因告警/ }), null)
  hasAttrWarning = false
  hasGlobalSkillsWarning = true
  await view.press({ type: 'Button', text: '刷新' })
  assert.ok(view.find({ type: 'Callout', text: /全局技能超阈值/ }))
  await view.toggle({ type: 'Collapsible', label: /口径与告警/ })
  assert.equal(view.find({ type: 'Callout', text: /全局技能超阈值/ }), null)

  // Tab 3: 技能
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  assertNarrowBudget('技能')
  assert.ok(view.find({ type: 'Text', text: '16' }))
  assert.ok(view.find({ type: 'Text', text: '4' }))
  assert.ok(view.find({ type: 'Text', text: '已最新' }))
  assert.ok(view.find({ type: 'Button', text: '预览归档' }))
  // The 7 filter buttons are folded inside 筛选与批量, not cluttering first screen
  assert.equal(view.find({ type: 'Button', text: '低频官方' }), null)
  await view.toggle({ type: 'Collapsible', label: /筛选与批量/ })
  assert.ok(view.find({ type: 'Button', text: '低频官方' }))

  // Tab 4: 知识 (N1: entry detail stays collapsed on initial load; expands only on explicit entry click!)
  await view.select({ label: 'Context Hub 视图' }, 'hub')
  assertNarrowBudget('知识')
  assert.ok(view.find({ type: 'Text', text: '8.4k字' }))
  assert.ok(view.find({ type: 'ListItem', label: '设计文档 6' }))
  assert.equal(view.find({ type: 'ListItem', label: '设计文档 7' }), null)
  assert.equal(view.find({ type: 'Button', text: '复制句柄' }), null)
  // Clicking an entry explicitly expands 条目详情 via triggerKey, and manual collapse never locks!
  await view.press({ type: 'ListItem', label: '设计文档 1' })
  assert.ok(view.find({ type: 'Button', text: '复制句柄' }))
  await view.press({ type: 'Button', text: '复制句柄' })
  assert.ok(view.find({ label: '可复制 Handle' }))
  await view.toggle({ type: 'Collapsible', label: /条目详情/ })
  assert.equal(view.find({ type: 'Button', text: '隐藏句柄' }), null)
  // Clicking the same entry again re-expands cleanly via entrySelectSeqAtom
  await view.press({ type: 'ListItem', label: '设计文档 1' })
  assert.ok(view.find({ type: 'Button', text: '复制句柄' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
