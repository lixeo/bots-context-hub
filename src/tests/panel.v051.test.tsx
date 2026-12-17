// Panel v0.5.1 progressive disclosure & edge-triggered collapsible state machine tests across all 4 tabs:
// default-collapsed details, live healthy->alert/pending auto-expand, collapse without lock-in, and per-Bot isolation.
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  HubOverview,
  SkillGovernanceInventory,
  UsageMetrics
} from '../protocol'
import { emptyGroupsFixture, emptySkillsFixture, makeDetail, usageFixture } from './panel-helpers'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

test('v0.5.1 Panel: progressive disclosure, live healthy->alert/pending auto-expand, no lock-in on manual collapse, and per-Bot isolation', async () => {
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

  const complianceFixture: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 2,
    activeBots: 2,
    compliantBots: 1,
    mcpAttachedCurrent: 1,
    mcpStaleVersion: 1,
    l1Matched: 2,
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
      },
      {
        dirName: 'bot-stale',
        botName: 'StaleBot',
        botId: 'bot-stale-1',
        activeInOrca: true,
        hasSoulFile: true,
        hasSoulDiscipline: true,
        hasSkillFile: true,
        compliant: true,
        mcpStatus: 'attached_stale_version',
        attachmentMode: 'direct',
        serviceName: 'bots-context-hub',
        transport: 'stdio',
        matchesCurrent: false,
        staleHubInstall: true,
        issue: 'stale_version',
        l1Status: 'matched',
        canGenerateRegisterCommand: false,
        canGenerateReattachCommand: true,
        canMigrateToShim: true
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

  const baseSkills: SkillGovernanceInventory = {
    ...emptySkillsFixture,
    healthStatus: 'healthy',
    globalCount: 1,
    vaultCount: 1,
    globalEstimatedTokens: 40,
    vaultEstimatedTokens: 30,
    savedEstimatedTokens: 30,
    categoryCounts: { 'pstack-principle': 1, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 0, custom: 0 },
    profiles: {
      'group-common': ['bots-group-context-discipline'],
      lead: ['bots-group-context-discipline', 'plan']
    },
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
      },
      {
        botHandle: 'bh-broken',
        botName: 'BrokenBot',
        botId: 'bot-broken-1',
        dirName: 'bot-broken',
        displayName: 'BrokenBot (bot-broken · bot-broken-1)',
        activeInOrca: true,
        profile: 'lead',
        expectedSkills: ['bots-group-context-discipline', 'plan'],
        missingSources: ['plan'],
        profileStatus: 'partial_missing_sources',
        pendingAction: 'projection',
        canExitPending: true,
        retainedSkills: [],
        registeredManagedCount: 0,
        manifestRevision: 1,
        managedSkills: [],
        manualSkills: []
      }
    ]
  }

  let failUsage = false
  let alertProvider = false
  let hasPendingVault = false

  const host = mockHost({
    requests: {
      'groups.overview': () => emptyGroupsFixture,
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
      'compliance.audit': () => complianceFixture,
      'compliance.buildCommands': () => ({ command: "node '$HOME/.orca/context-hub/bin/cli-shim.mjs' index" }),
      'skills.inventory': () => ({
        ...baseSkills,
        pendingVaultOperations: hasPendingVault
          ? [{ skillId: 'fixture-pending', action: 'archive' as const, phase: 'retry' as const, canExit: true }]
          : []
      }),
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
      'skills.previewProjection': (input: { botHandle: string; profileName?: string | null }) => ({
        dryRun: true as const,
        previewToken: 'tok-proj-v051',
        expiresAt: Date.now() + 60_000,
        botHandle: input.botHandle,
        displayName: 'HealthyBot (bot-healthy · bot-healthy-1)',
        profileName: input.profileName ?? 'group-common',
        manifestRevision: 1,
        toAdd: [],
        toUpdate: [],
        toKeep: [{ skillId: 'bots-group-context-discipline', source: 'vault' as const, sha256: 'd1', packageSha256: 'pd1' }],
        toRemove: [],
        missing: [],
        manualConflicts: [],
        recovery: null
      }),
      'skills.invalidatePreview': () => ({ invalidated: true })
    }
  })

  // --- 1. HubTab: default collapsed + selecting Doc 7 inside 更多条目 allows manual collapse (B1) ---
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

  // B1 regression: open 更多条目, select Doc 7, then collapse 更多条目 -> must collapse without lock-in
  await view.toggle({ type: 'Collapsible', label: /更多条目 \(2\)/ })
  assert.ok(view.find({ type: 'ListItem', label: 'Doc 7' }))
  await view.press({ type: 'ListItem', label: 'Doc 7' })
  assert.ok(view.find({ text: /Body of ctx:\/\/demo\/doc-7/ }))
  await view.toggle({ type: 'Collapsible', label: /更多条目 \(2\)/ })
  assert.equal(view.find({ type: 'ListItem', label: 'Doc 7' }), null)
  assert.ok(view.find({ text: /Body of ctx:\/\/demo\/doc-7/ }))

  // --- 2. MetricsTab: live healthy -> manual open/close -> refresh to alert auto-expands -> manual collapse works (B2 + B1) ---
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.ok(view.find({ type: 'Text', text: /总 Token 12,000 · 缓存 75\.0%/ }))
  assert.ok(view.find({ type: 'Text', text: /总 Token 25,000 · 缓存 90\.0%/ }))
  assert.ok(view.find({ type: 'Button', text: '刷新本地快照' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: 'Codex 用量与缓存 统计' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: '近 7 天' }), null)
  assert.equal(view.find({ type: 'Text', text: /scope=orca/ }), null)

  // Manually open then manually close Claude while healthy (writes override for triggerKey='')
  await view.toggle({ type: 'Collapsible', label: 'Claude 用量与缓存' })
  assert.ok(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }))
  await view.toggle({ type: 'Collapsible', label: 'Claude 用量与缓存' })
  assert.equal(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }), null)

  // Live transition to stale_48h without unmount: MUST auto-expand Claude while keeping Codex folded
  alertProvider = true
  await view.press({ type: 'Button', text: '刷新本地快照' })
  assert.ok(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }))
  assert.equal(view.find({ type: 'KeyValue', label: 'Codex 用量与缓存 统计' }), null)

  // Manual collapse during alert MUST still collapse (no lock-in)
  await view.toggle({ type: 'Collapsible', label: 'Claude 用量与缓存' })
  assert.equal(view.find({ type: 'KeyValue', label: 'Claude 用量与缓存 统计' }), null)

  // Refresh error displays top-level error Callout
  failUsage = true
  await view.press({ type: 'Button', text: '刷新本地快照' })
  assert.ok(view.find({ type: 'Callout', text: /用量加载失败/ }))
  assert.ok(view.find({ type: 'Text', text: /Metrics read boom/ }))
  failUsage = false

  // --- 3. ComplianceTab (folded inside Groups): CLI command collapse without lock-in (B1) + first-screen clear selection (NB3) ---
  await view.select({ label: 'Context Hub 视图' }, 'groups')
  await view.toggle({ type: 'Collapsible', label: /未归组独立 Bot 与单 Bot 高级运维/ })
  assert.ok(view.find({ type: 'Text', text: /活跃 2 · 稳定入口 1 · 待迁移\/待修复 1/ }))
  assert.ok(view.find({ type: 'Text', text: 'HealthyBot' }))
  assert.ok(view.find({ type: 'Badge', text: /via=shim/ }))
  assert.equal(view.find({ type: 'Text', text: /标识与目录：HealthyBot/ }), null)
  assert.equal(view.find({ type: 'Button', text: /插件升级时自动迁移存量旧版挂载/ }), null)
  assert.equal(view.find({ type: 'Button', text: '查看 Worker 命令（仅用于本机复制）' }), null)

  // NB3: selecting stale migration target exposes 清空迁移选择 directly on first screen
  await view.press({ type: 'Button', text: '全选旧版待迁移' })
  assert.ok(view.find({ type: 'Button', text: '预览一键迁移 / 接入' }))
  assert.ok(view.find({ type: 'Button', text: '清空迁移选择' }))
  await view.press({ type: 'Button', text: '清空迁移选择' })
  assert.ok(view.find({ type: 'Button', text: '全选旧版待迁移' }))

  // B1 regression: open CLI, generate Worker command, then collapse CLI -> must collapse cleanly
  await view.toggle({ type: 'Collapsible', label: '子 Worker 只读 CLI' })
  await view.press({ type: 'Button', text: '查看 Worker 命令（仅用于本机复制）' })
  assert.ok(view.find({ label: 'Worker 只读调用' }))
  await view.toggle({ type: 'Collapsible', label: '子 Worker 只读 CLI' })
  assert.equal(view.find({ label: 'Worker 只读调用' }), null)

  // --- 4. SkillsTab: live pending Vault auto-expand (B2) + cross-Bot isolation (B2) + NB2 decoupling ---
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  assert.ok(view.find({ type: 'Text', text: /全局活跃：1 项 · Vault 归档：1 项 · 已省 ~30 tok/ }))
  assert.ok(view.find({ type: 'ListItem', label: 'principle-a' }))
  assert.equal(view.find({ type: 'KeyValue', label: '技能库存指标' }), null)
  assert.equal(view.find({ type: 'Text', text: '当前无待恢复的 Vault 事务。' }), null)
  assert.equal(view.find({ type: 'List', label: 'Vault 归档技能列表' }), null)
  assert.equal(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }), null)

  // Manually open then close 待恢复操作 (0), then live refresh introduces a pending op -> MUST auto-expand
  await view.toggle({ type: 'Collapsible', label: /待恢复操作 \(0\)/ })
  assert.ok(view.find({ type: 'Text', text: '当前无待恢复的 Vault 事务。' }))
  await view.toggle({ type: 'Collapsible', label: /待恢复操作 \(0\)/ })
  assert.equal(view.find({ type: 'Text', text: '当前无待恢复的 Vault 事务。' }), null)

  hasPendingVault = true
  await view.press({ type: 'Button', text: '刷新' })
  assert.ok(view.find({ type: 'Button', text: /预览续做归档 · fixture-pending/ }))
  await view.toggle({ type: 'Collapsible', label: /待恢复操作 \(1\)/ })
  assert.equal(view.find({ type: 'Button', text: /预览续做归档 · fixture-pending/ }), null)

  // NB2 & B2 per-Bot isolation: manually open/close projection details on HealthyBot, preview projection (details stay folded),
  // then switch to BrokenBot -> BrokenBot projection details MUST auto-expand!
  await view.toggle({ type: 'Collapsible', label: '投影状态明细' })
  assert.ok(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }))
  await view.toggle({ type: 'Collapsible', label: '投影状态明细' })
  assert.equal(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }), null)

  await view.press({ type: 'Button', text: '预览投影 Diff' })
  assert.ok(view.find({ type: 'Callout', text: /Dry-Run 投影预览/ }))
  assert.equal(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }), null)

  await view.select({ label: '目标活跃 Bot（实时注册表已校验）' }, 'bh-broken')
  assert.ok(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }))
  await view.toggle({ type: 'Collapsible', label: '投影状态明细' })
  assert.equal(view.find({ type: 'KeyValue', label: '当前 Bot 技能状态' }), null)

  // Vault restore preview still expands Vault section and allows manual collapse
  await view.toggle({ type: 'Collapsible', label: /Vault 已归档 \(1\)/ })
  assert.ok(view.find({ type: 'List', label: 'Vault 归档技能列表' }))
  await view.press({ type: 'Button', text: '预览还原' })
  assert.ok(view.find({ type: 'Callout', text: /Dry-Run 还原预览/ }))
  await view.toggle({ type: 'Collapsible', label: /Vault 已归档 \(1\)/ })
  assert.equal(view.find({ type: 'Callout', text: /Dry-Run 还原预览/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
