// Panel v0.5.1 progressive disclosure tests across all 4 tabs:
// first-screen conclusion bars, default-collapsed details, toggle expansion, and auto-expand on alerts/previews.
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  HubOverview,
  SkillGovernanceInventory,
  UsageMetrics
} from '../protocol'
import { emptySkillsFixture, makeDetail, usageFixture } from './panel-helpers'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('v0.5.1 Panel: HubTab, MetricsTab, ComplianceTab & SkillsTab default-collapsed details and controlled auto-expand on alerts/previews', async () => {
  const manyEntries = Array.from({ length: 8 }, (_, idx) => ({
    handle: `ctx://demo/doc-${idx + 1}`,
    scope: 'demo',
    key: `doc-${idx + 1}`,
    title: `Doc ${idx + 1}`,
    summary: `Summary ${idx + 1}`,
    char_count: 500 + idx,
    section_count: 2,
    author_bot: 'builder',
    item_ref: `item:${idx + 1}`,
    created_at: 1000 + idx,
    updated_at: 2000 + idx,
    estimated_saved_chars: 400
  }))

  const healthyUsage: UsageMetrics = {
    ...usageFixture,
    l3: {
      status: 'ok',
      days: [{ day: '2026-12-16', created: 2, updated: 3 }],
      totalChars: 4200,
      savedChars: 3900,
      missingAuthors: 0,
      authors: [{ name: 'builder', count: 2 }],
      ssots: [{ scope: 'demo', version: 2, updated_at: 1796890000000, goalMissing: false }]
    },
    claude: {
      ...usageFixture.claude,
      available: true,
      freshnessStatus: 'fresh',
      totalTokens: 12000,
      inputTokens: 8000,
      outputTokens: 1000,
      cacheReadTokens: 6000,
      cacheReadRatio: 0.75,
      cacheReuseRatio: 0.75,
      turnOrEventCount: 18
    },
    codex: {
      ...usageFixture.codex,
      available: true,
      freshnessStatus: 'fresh',
      totalTokens: 25000,
      inputTokens: 20000,
      outputTokens: 2000,
      cacheReadTokens: 18000,
      cacheReadRatio: 0.9,
      cacheReuseRatio: 0.9,
      turnOrEventCount: 24
    },
    globalSkillsCount: 10,
    globalSkillsThreshold: 30,
    globalSkillsWarning: false,
    providerCoverage: {
      available: true,
      totalActiveBots: 2,
      coveredBots: 2,
      uncoveredBots: 0,
      coveredByProvider: [{ provider: 'claude', count: 1 }, { provider: 'codex', count: 1 }],
      uncoveredByProvider: []
    },
    refreshedAt: Date.now()
  }

  const healthyCompliance: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 1,
    activeBots: 1,
    compliantBots: 1,
    mcpAttachedCurrent: 1,
    mcpStaleVersion: 0,
    l1Matched: 1,
    bots: [
      {
        dirName: 'bot-healthy',
        botName: 'HealthyBot',
        botId: 'bot-healthy-1',
        activeInOrca: true,
        hasSoulFile: true,
        hasSoulDiscipline: true,
        hasSkillFile: true,
        compliant: true,
        mcpStatus: 'attached_current',
        attachmentMode: 'shim',
        serviceName: 'bots-context-hub',
        transport: 'stdio',
        matchesCurrent: true,
        staleHubInstall: false,
        issue: null,
        l1Status: 'matched',
        canGenerateRegisterCommand: false,
        canGenerateReattachCommand: false,
        canMigrateToShim: false
      }
    ],
    nodeVersion: '24.21.0',
    nodeMeetsRequirement: true,
    runtimeKind: 'node',
    shimReady: true,
    autoMigrateStaleOnActivate: false,
    latestMigration: null,
    serverScriptReadable: true,
    workerCliReadable: true,
    canGenerateRegisterCommand: true,
    canGenerateWorkerCliCommand: true,
    commandShellKind: 'posix',
    refreshedAt: Date.now()
  }

  const healthySkills: SkillGovernanceInventory = {
    ...emptySkillsFixture,
    healthStatus: 'healthy',
    globalCount: 1,
    vaultCount: 1,
    globalEstimatedTokens: 40,
    vaultEstimatedTokens: 30,
    savedEstimatedTokens: 30,
    categoryCounts: { 'pstack-principle': 1, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 0, custom: 0 },
    globalSkills: [
      {
        skillId: 'principle-a',
        name: 'principle-a',
        description: 'Principle A',
        source: 'global',
        category: 'pstack-principle',
        sha256: 'aaa',
        charCount: 300,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 40,
        aliasCount: 0,
        aliasLabels: [],
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1
      }
    ],
    vaultSkills: [
      {
        skillId: 'archived-skill-1',
        name: 'archived-skill-1',
        description: 'Archived skill',
        source: 'vault',
        category: 'orca-bundled',
        sha256: 'vvv',
        charCount: 500,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 30,
        recordedAliasCount: 0,
        recordedAliasLabels: [],
        manifestState: 'committed',
        archivedAt: 1,
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1
      }
    ],
    activeBotCheckAvailable: true,
    bots: [
      {
        botHandle: 'bh-healthy',
        botName: 'HealthyBot',
        botId: 'bot-healthy-1',
        dirName: 'bot-healthy',
        displayName: 'HealthyBot (bot-healthy · bot-healthy-1)',
        activeInOrca: true,
        profile: 'group-common',
        expectedSkills: ['bots-group-context-discipline'],
        missingSources: [],
        profileStatus: 'complete',
        pendingAction: null,
        canExitPending: false,
        retainedSkills: [],
        registeredManagedCount: 1,
        manifestRevision: 1,
        managedSkills: [
          {
            skillId: 'bots-group-context-discipline',
            source: 'vault',
            sha256: 'd1',
            packageSha256: 'pd1',
            profile: 'group-common',
            projectedAt: 1
          }
        ],
        manualSkills: []
      }
    ]
  }

  let failUsage = false
  let alertProvider = false

  const host = mockHost({
    requests: {
      'hub.overview': () =>
        ({
          dbPath: 'hub.sqlite',
          dbExists: true,
          scopeFilter: null,
          scopes: ['demo'],
          ssots: [
            {
              scope: 'demo',
              exists: true,
              version: 2,
              goal: 'Deliver v0.5.1',
              decisions: ['Use Collapsible'],
              constraints: ['Keep <= 800 lines'],
              open_questions: [],
              updated_at: 1796890000000
            }
          ],
          entries: manyEntries,
          entriesOffset: 0,
          entriesLimit: 50,
          entriesHasMore: false,
          entriesNextOffset: null,
          totalEntries: 8,
          totalChars: 4028,
          estimatedSavedChars: 3200,
          phase1Files: [
            {
              scope: 'demo',
              relativePath: 'demo/notes.md',
              fileName: 'notes.md',
              title: 'Phase 1 Notes',
              sizeBytes: 256,
              updatedAt: 1796890000000,
              status: 'file-only'
            }
          ],
          refreshedAt: Date.now()
        }) satisfies HubOverview,
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => {
        if (failUsage) throw hostError('action_failed', 'Metrics read boom')
        if (alertProvider) {
          return {
            ...healthyUsage,
            claude: {
              ...healthyUsage.claude,
              freshnessStatus: 'stale_48h',
              note: 'Claude snapshot stale > 48h'
            }
          }
        }
        return healthyUsage
      },
      'compliance.audit': () => healthyCompliance,
      'skills.inventory': () => healthySkills,
      'skills.previewRestore': () => ({
        dryRun: true as const,
        previewToken: 'tok-restore-1',
        expiresAt: Date.now() + 60_000,
        manifestRevision: 1,
        toRestore: [
          {
            skillId: 'archived-skill-1',
            cleanupOnly: false,
            sha256: 'vvv',
            packageSha256: 'pvvv',
            aliasLabels: []
          }
        ],
        aliasLinksToRestore: [],
        conflicts: []
      }),
      'skills.invalidatePreview': () => ({ invalidated: true })
    }
  })

  // --- Tab 1: HubTab ---
  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 1) } } })
  assert.ok(view.find({ type: 'Text', text: /条目 8 · Scope 1 · 净省 3,200 chars/ }))
  assert.ok(view.find({ type: 'Button', text: '刷新上下文' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Context Hub 指标' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: '条目元信息' }), null)
  assert.equal(view.find({ type: 'List', label: 'Phase 1 文件列表' }), null)
  assert.equal(view.find({ type: 'List', label: '更多 ctx 条目列表' }), null)
  assert.ok(view.find({ type: 'ListItem', label: 'Doc 1' }))
  assert.equal(view.find({ type: 'ListItem', label: 'Doc 7' }), null)

  await view.toggle({ type: 'Collapsible', label: '存储诊断指标' })
  assert.ok(view.find({ type: 'KeyValue', label: 'Context Hub 指标' }))
  await view.toggle({ type: 'Collapsible', label: '条目元信息' })
  assert.ok(view.find({ type: 'KeyValue', label: '条目元信息' }))
  await view.toggle({ type: 'Collapsible', label: /Phase 1 本地上下文文件/ })
  assert.ok(view.find({ type: 'List', label: 'Phase 1 文件列表' }))
  await view.toggle({ type: 'Collapsible', label: /更多条目 \(2\)/ })
  assert.ok(view.find({ type: 'ListItem', label: 'Doc 7' }))

  // --- Tab 2: MetricsTab (healthy default-folded -> toggle -> alert auto-expand -> error banner) ---
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.ok(view.find({ type: 'Text', text: /总 Token 12,000 · 缓存 75\.0%/ }))
  assert.ok(view.find({ type: 'Text', text: /总 Token 25,000 · 缓存 90\.0%/ }))
  assert.ok(view.find({ type: 'Button', text: '刷新本地快照' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: 'Codex 用量与缓存 统计' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: '近 7 天' }), null)
  assert.equal(view.find({ type: 'Text', text: /scope=orca/ }), null)

  await view.toggle({ type: 'Collapsible', label: 'Claude 用量与缓存' })
  assert.ok(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }))
  await view.toggle({ type: 'Collapsible', label: 'L3 趋势、作者贡献与 SSOT 明细' })
  assert.ok(view.find({ type: 'KeyValue', label: '近 7 天' }))
  await view.toggle({ type: 'Collapsible', label: '统计口径与覆盖说明' })
  assert.ok(view.find({ type: 'Text', text: /scope=orca/ }))

  // --- Tab 3: ComplianceTab (healthy default-folded -> toggle) ---
  await view.select({ label: 'Context Hub 视图' }, 'compliance')
  assert.ok(view.find({ type: 'Text', text: /活跃 1 · 稳定入口 1 · 待迁移\/待修复 0/ }))
  assert.ok(view.find({ type: 'Text', text: 'HealthyBot' }))
  assert.ok(view.find({ type: 'Badge', text: /via=shim/ }))
  assert.equal(view.find({ type: 'Text', text: /标识与目录：HealthyBot/ }), null)
  assert.equal(view.find({ type: 'Button', text: /插件升级时自动迁移存量旧版挂载/ }), null)
  assert.equal(view.find({ type: 'Button', text: '查看 Worker 命令（仅用于本机复制）' }), null)
  assert.equal(view.find({ type: 'Text', text: '尚未选择接入目标' }), null)

  await view.toggle({ type: 'Collapsible', label: '详情与诊断 · bot-healthy-1' })
  assert.ok(view.find({ type: 'Text', text: /标识与目录：HealthyBot/ }))

  // --- Tab 4: SkillsTab (default-folded overview KeyValue, pending ops, Vault list, projection KeyValue -> restorePreview auto-expands) ---
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  assert.ok(view.find({ type: 'Text', text: /全局活跃：1 项 · Vault 归档：1 项 · 已省 ~30 tok/ }))
  assert.ok(view.find({ type: 'ListItem', label: 'principle-a' }))
  assert.equal(view.find({ type: 'KeyValue', label: '技能库存指标' }), null)
  assert.equal(view.find({ type: 'Text', text: '当前无待恢复的 Vault 事务。' }), null)
  assert.equal(view.find({ type: 'List', label: 'Vault 归档技能列表' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }), null)

  await view.toggle({ type: 'Collapsible', label: '详细库存指标与估算口径' })
  assert.ok(view.find({ type: 'KeyValue', label: '技能库存指标' }))
  await view.toggle({ type: 'Collapsible', label: '投影状态明细' })
  assert.ok(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }))
  await view.toggle({ type: 'Collapsible', label: /Vault 已归档 \(1\)/ })
  assert.ok(view.find({ type: 'List', label: 'Vault 归档技能列表' }))
  await view.press({ type: 'Button', text: '预览还原' })
  assert.ok(view.find({ type: 'Callout', text: /Dry-Run 还原预览/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // --- Controlled auto-expand verification on fresh mount with provider alert & metrics error ---
  alertProvider = true
  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('metrics', 1) } } })
  // Alerted provider (stale_48h) auto-expands; healthy provider (Codex) stays folded.
  assert.ok(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Codex 用量与缓存 统计' }), null)
  failUsage = true
  await view.press({ type: 'Button', text: '刷新本地快照' })
  assert.ok(view.find({ type: 'Callout', text: /用量加载失败/ }))
  assert.ok(view.find({ type: 'Text', text: /Metrics read boom/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
