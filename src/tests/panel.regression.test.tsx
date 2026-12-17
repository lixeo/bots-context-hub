// Panel v0.4.0 & v0.5.0 end-to-end UI regressions (OpenCode card, shim migration/rollback, auto-migrate toggle, discipline refresh).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import { openStore } from '../../mcp/store.mjs'
import * as panel from '../panel'
import * as worker from '../worker'
import type {
  ComplianceAudit,
  HubEntryDetail,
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

test('v0.4.0 Panel: Tab 2 stale source/coverage/auto-refresh, Tab 3 denoised L1 & stale reattach, Tab 4 profile sync/gap & reference protection', async () => {
  let usageRequests = 0
  const reattachCalls: string[][] = []
  let usageRefreshedAt = Date.now() - 120_000

  const skillsInvV04: SkillGovernanceInventory = {
    ...emptySkillsFixture,
    healthStatus: 'warning',
    globalCount: 14,
    globalEstimatedTokens: 200,
    categoryCounts: { 'pstack-principle': 1, 'pstack-workflow': 1, 'orca-bundled': 0, 'bot-discipline': 1, custom: 0 },
    profiles: {
      'group-common': ['bots-group-context-discipline'],
      lead: ['bots-group-context-discipline', 'architect', 'plan'],
      reviewer: ['bots-group-context-discipline', 'interrogate', 'blast-radius']
    },
    globalSkills: [
      {
        skillId: 'bots-group-context-discipline',
        name: 'bots-group-context-discipline',
        description: 'Group discipline',
        source: 'global',
        category: 'bot-discipline',
        sha256: 'd1',
        charCount: 300,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 20,
        aliasCount: 0,
        aliasLabels: [],
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1,
        referencedByBots: [],
        referencedByProfiles: ['group-common', 'lead', 'reviewer']
      },
      {
        skillId: 'architect',
        name: 'architect',
        description: 'Architecture workflow',
        source: 'global',
        category: 'pstack-workflow',
        sha256: 'a1',
        charCount: 300,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 20,
        aliasCount: 0,
        aliasLabels: [],
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1,
        referencedByBots: ['Lead-Bot'],
        referencedByProfiles: ['lead']
      },
      {
        skillId: 'principle-unused',
        name: 'principle-unused',
        description: 'Unreferenced principle',
        source: 'global',
        category: 'pstack-principle',
        sha256: 'p1',
        charCount: 300,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 15,
        aliasCount: 0,
        aliasLabels: [],
        upstreamVersion: null,
        upstreamCommit: null,
        updatedAt: 1,
        referencedByBots: [],
        referencedByProfiles: []
      }
    ],
    activeBotCheckAvailable: true,
    bots: [
      {
        botHandle: 'bot-h-lead',
        botName: 'Lead-Bot',
        botId: 'bot-lead-1',
        dirName: 'lead',
        displayName: 'Lead-Bot (lead · bot-lead-1)',
        activeInOrca: true,
        profile: 'lead',
        expectedSkills: ['bots-group-context-discipline', 'architect', 'plan'],
        missingSources: ['plan'],
        profileStatus: 'partial_missing_sources',
        pendingAction: null,
        canExitPending: false,
        retainedSkills: [],
        registeredManagedCount: 1,
        manifestRevision: 1,
        managedSkills: [{ skillId: 'architect', source: 'global', sha256: 'a1', packageSha256: 'pa1', profile: 'lead', projectedAt: 1 }],
        manualSkills: []
      },
      {
        botHandle: 'bot-h-new',
        botName: 'Fresh-Bot',
        botId: 'bot-new-2',
        dirName: 'fresh',
        displayName: 'Fresh-Bot (fresh · bot-new-2)',
        activeInOrca: true,
        profile: null,
        expectedSkills: [],
        missingSources: [],
        profileStatus: 'unassigned',
        pendingAction: null,
        canExitPending: false,
        retainedSkills: [],
        registeredManagedCount: 0,
        manifestRevision: 0,
        managedSkills: [],
        manualSkills: []
      }
    ]
  }

  const host = mockHost({
    requests: {
      'groups.overview': () => emptyGroupsFixture,
      'hub.overview': () => ({
        dbPath: 'hub.sqlite', dbExists: true, scopeFilter: null, scopes: [], ssots: [],
        entries: [], entriesOffset: 0, entriesLimit: 50, entriesHasMore: false, entriesNextOffset: null,
        totalEntries: 0, totalChars: 0, estimatedSavedChars: 0, phase1Files: [], refreshedAt: 1
      }) satisfies HubOverview,
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => {
        usageRequests += 1
        return {
          ...usageFixture,
          codex: {
            ...usageFixture.codex,
            available: true,
            freshnessStatus: 'source_newer_than_snapshot' as const,
            scanAgeMinutes: 1146,
            sourceLatestMtimeMs: Date.now() - 300_000,
            sourceNewerThanSnapshot: true,
            sourceLagMinutes: 1140,
            note: '源会话有新活动但 Orca 快照未刷新，请从 Orca 原生用量入口触发采集。'
          },
          providerCoverage: {
            available: true,
            totalActiveBots: 9,
            coveredBots: 5,
            uncoveredBots: 4,
            coveredByProvider: [{ provider: 'claude', count: 3 }, { provider: 'codex', count: 2 }],
            uncoveredByProvider: [{ provider: 'antigravity', count: 3 }, { provider: 'pi', count: 1 }]
          },
          refreshedAt: usageRefreshedAt
        } satisfies UsageMetrics
      },
      'compliance.audit': () => ({
        botsDirExists: true,
        activeBotCheckAvailable: true,
        totalBots: 2,
        activeBots: 2,
        compliantBots: 0,
        mcpAttachedCurrent: 0,
        mcpStaleVersion: 1,
        l1Matched: 1,
        bots: [
          {
            dirName: 'lead',
            botName: 'Lead-Bot',
            botId: 'bot-lead-1',
            activeInOrca: true,
            hasSoulFile: true,
            hasSoulDiscipline: false,
            hasSkillFile: true,
            compliant: false,
            mcpStatus: 'attached_stale_version',
            serviceName: 'bots-context-hub',
            transport: 'stdio',
            matchesCurrent: false,
            staleHubInstall: true,
            issue: 'stale_version',
            l1Status: 'matched',
            canGenerateRegisterCommand: false,
            canGenerateReattachCommand: true
          },
          {
            dirName: 'fresh',
            botName: 'Fresh-Bot',
            botId: 'bot-new-2',
            activeInOrca: true,
            hasSoulFile: false,
            hasSoulDiscipline: false,
            hasSkillFile: false,
            compliant: false,
            mcpStatus: 'unknown',
            serviceName: null,
            transport: null,
            matchesCurrent: null,
            issue: 'runtime_unavailable',
            l1Status: 'missing',
            canGenerateRegisterCommand: false,
            canGenerateReattachCommand: false
          }
        ],
        nodeVersion: '24.21.0',
        nodeMeetsRequirement: true,
        serverScriptReadable: true,
        workerCliReadable: true,
        canGenerateRegisterCommand: true,
        canGenerateWorkerCliCommand: true,
        commandShellKind: 'posix',
        refreshedAt: 1
      }) satisfies ComplianceAudit,
      'compliance.buildCommands': (input) => {
        if (input.kind === 'reattach') {
          reattachCalls.push(input.botIds)
          return { command: `orca-ide bot tools rm bots-context-hub --bot '${input.botIds[0]}' --environment local && orca-ide bot tools add '...'` }
        }
        return { command: 'worker-cmd' }
      },
      'skills.inventory': () => skillsInvV04
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 1) } } })
  const initialUsageCalls = usageRequests

  // Tab 2: stale usage auto-refreshes when switching to metrics, shows source_newer_than_snapshot & folded coverage details
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.equal(usageRequests, initialUsageCalls + 1)
  assert.ok(view.find({ text: /源会话有新活动，快照未刷新/ }))
  assert.equal(view.find({ type: 'Text', text: /scope=orca/ }), null)
  await view.toggle({ type: 'Collapsible', label: /口径与告警/ })
  assert.ok(view.find({ text: /Provider 覆盖 5\/9/ }))
  assert.ok(view.find({ text: /antigravity 3、pi 1/ }))
  assert.ok(view.find({ type: 'Text', text: /scope=orca/ }))

  // Tab 3 (folded inside Groups): no "SOUL 缺纪律标题" noise, shows runtime_unavailable and stale reattach workflow
  await view.select({ label: 'Context Hub 视图' }, 'groups')
  await view.toggle({ type: 'Collapsible', label: /未归组与高级运维/ })
  assert.equal(view.find({ text: /SOUL 缺纪律标题/ }), null)
  assert.ok(view.find({ text: /运行时\/CLI 暂不可用/ }))
  assert.ok(view.find({ type: 'Badge', text: '旧版MCP' }))
  await view.toggle({ type: 'Collapsible', label: '详情 · bot-lead-1' })
  assert.ok(view.find({ text: /已挂载旧版插件，可升级重挂/ }))
  await view.press({ text: '选择升级重挂 · bot-lead-1' })
  await view.press({ text: '查看重挂命令' })
  assert.deepEqual(reattachCalls, [['bot-lead-1']])
  assert.ok(view.find({ label: 'orca bot tools rm + add 升级重挂命令' }))

  // Tab 4: auto-preselects saved profile ('lead'), shows missing source 'plan' before preview,
  // switching to unassigned bot clears profile instead of defaulting to 'builder',
  // and batch select excludes referenced skill 'architect' while showing '受引用'
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  assert.ok(view.find({ text: '受引用' }))
  await view.toggle({ type: 'Collapsible', label: /筛选与批量/ })
  await view.press({ text: '全选当前' })
  assert.ok(view.find({ text: /已选 1/ }))

  await view.toggle({ type: 'Collapsible', label: /Bot 投影管理/ })
  assert.ok(view.find({ text: /缺失技能源：plan/ }))
  await view.select({ label: '目标活跃 Bot' }, 'bot-h-new')
  assert.ok(view.find({ text: /尚未预选角色 Profile/ }))
  assert.equal((view.find({ text: '预览投影' })?.props as { disabled?: boolean } | undefined)?.disabled, true)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('v0.5.0 Panel: Tab 2 OpenCode card, Tab 3 one-click shim migration/rollback & auto-migrate toggle, Tab 4 discipline refresh', async () => {
  const migratePreviewCalls: string[][] = []
  const migrateApplyCalls: string[] = []
  const rollbackCalls: string[] = []
  const policyCalls: boolean[] = []
  let disciplineApplyCalls = 0

  const auditState: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 2,
    activeBots: 2,
    compliantBots: 2,
    mcpAttachedCurrent: 1,
    mcpStaleVersion: 1,
    l1Matched: 2,
    bots: [
      {
        dirName: 'bot-a',
        botName: 'BotA',
        botId: 'bot-a-1',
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
      },
      {
        dirName: 'bot-b',
        botName: 'BotB',
        botId: 'bot-b-1',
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
    canGenerateRegisterCommand: true,
    canGenerateWorkerCliCommand: true,
    serverScriptReadable: true,
    workerCliReadable: true,
    nodeVersion: '24.21.0',
    nodeMeetsRequirement: true,
    runtimeKind: 'node',
    shimReady: true,
    autoMigrateStaleOnActivate: false,
    latestMigration: null,
    nodeIssueReason: null,
    commandShellKind: 'posix',
    refreshedAt: Date.now()
  }

  const baseUsage: UsageMetrics = {
    ...usageFixture,
    l3: { status: 'snapshot_unsupported', days: [], totalChars: 0, savedChars: 0, missingAuthors: 0, authors: [], ssots: [] },
    opencode: {
      provider: 'opencode', available: true, filePath: 'orca-opencode-usage.json', checkedAtMs: Date.now(),
      fileMtimeMs: Date.now(), scanEnabled: true, lastScanStartedAt: Date.now() - 1000, lastScanCompletedAt: Date.now() - 500, lastScanError: null,
      overallFirstDate: '2026-12-16', overallLastDate: '2026-12-16', windowFirstDate: '2026-12-16', windowLastDate: '2026-12-16', windowDates: ['2026-12-16'],
      freshnessAgeMs: 500, scanAgeMinutes: 0, freshnessSource: 'lastScanCompletedAt', freshnessStatus: 'fresh',
      daysWindow: 7, activeDays: 1, inputTokens: 500, outputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 0,
      cacheWrite1hTokens: 0, totalTokens: 600, cacheReadRatio: 0.6, cacheReuseRatio: 0.6, cacheRatioLabel: '缓存输入 / 总输入',
      turnOrEventCount: 3, note: null
    }
  }

  const skillInv: SkillGovernanceInventory = {
    paths: { globalSkillsLabel: '~/.agents/skills', aliasDirLabels: ['~/.claude/skills'], vaultLabel: '~/.orca/skill-vault', botsLabel: '~/.orca/bots' },
    unsupportedRoots: [],
    disciplineSync: {
      skillId: 'bots-group-context-discipline',
      bundledSha256: 'bbbbbbbbbbbbbbbb',
      currentSourceSha256: 'aaaaaaaaaaaaaaaa',
      vaultNeedsUpdate: true,
      outdatedBotCount: 1,
      outdatedBotNames: ['BotA'],
      needsRefresh: true
    },
    vaultManifestRevision: 1,
    pendingVaultOperations: [],
    retainedVaultSkills: [],
    tokenEstimateNote: 'estimate',
    healthyLimit: 12,
    warnLimit: 30,
    healthStatus: 'healthy',
    globalCount: 0,
    vaultCount: 0,
    globalEstimatedTokens: 0,
    vaultEstimatedTokens: 0,
    savedEstimatedTokens: 0,
    categoryCounts: { 'pstack-principle': 0, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 0, custom: 0 },
    globalSkills: [],
    vaultSkills: [],
    profiles: { 'group-common': ['bots-group-context-discipline'] },
    activeBotCheckAvailable: true,
    bots: [],
    refreshedAt: Date.now()
  }

  const host = mockHost({
    requests: {
      'groups.overview': () => emptyGroupsFixture,
      'hub.overview': () => ({
        dbPath: 'hub.sqlite', dbExists: true, scopeFilter: null, scopes: [], ssots: [],
        entries: [], entriesOffset: 0, entriesLimit: 50, entriesHasMore: false, entriesNextOffset: null,
        totalEntries: 0, totalChars: 0, estimatedSavedChars: 0, phase1Files: [], refreshedAt: Date.now()
      }),
      'metrics.usage': () => baseUsage,
      'compliance.audit': () => auditState,
      'compliance.previewMigrate': (input) => {
        migratePreviewCalls.push(input.botIds)
        return {
          dryRun: true,
          previewToken: 'mig-tok-1',
          expiresAt: Date.now() + 60_000,
          usesShim: true,
          usesElectronFallback: false,
          restartHint: true,
          items: [{ botId: 'bot-a-1', botName: 'BotA', beforeMode: 'stale', afterMode: 'shim', action: 'migrate' }]
        }
      },
      'compliance.applyMigrate': (input) => {
        migrateApplyCalls.push(input.previewToken)
        return {
          dryRun: false,
          txId: 'mig-1797000000000-abcdef123456',
          status: 'committed',
          migratedCount: 1,
          attachedCount: 0,
          usesElectronFallback: false,
          restartHint: true,
          canRollback: true,
          bots: [{ botId: 'bot-a-1', botName: 'BotA', action: 'migrate', status: 'migrated' }]
        }
      },
      'compliance.rollbackMigrate': (input) => {
        rollbackCalls.push(input.txId)
        return {
          txId: input.txId,
          restoredCount: 1,
          skippedModifiedCount: 0,
          bots: [{ botId: 'bot-a-1', botName: 'BotA', status: 'restored' }]
        }
      },
      'compliance.setAutoMigratePolicy': (input) => {
        policyCalls.push(input.autoMigrateStaleOnActivate)
        return { autoMigrateStaleOnActivate: input.autoMigrateStaleOnActivate, updatedAt: Date.now() }
      },
      'skills.inventory': () => skillInv,
      'skills.invalidatePreview': () => ({ invalidated: true }),
      'skills.previewRefreshDiscipline': () => ({
        dryRun: true,
        previewToken: 'disc-tok-1',
        expiresAt: Date.now() + 60_000,
        skillId: 'bots-group-context-discipline',
        oldSha256: 'aaaaaaaaaaaaaaaa',
        newSha256: 'bbbbbbbbbbbbbbbb',
        vaultNeedsUpdate: true,
        affectedBots: [{ botHandle: 'bh-1', botName: 'BotA', displayName: 'BotA (bot-a)', profile: 'group-common', currentSha256: 'aaaaaaaaaaaaaaaa' }],
        needsRefresh: true
      }),
      'skills.applyRefreshDiscipline': () => {
        disciplineApplyCalls += 1
        return {
          dryRun: false,
          skillId: 'bots-group-context-discipline',
          vaultUpdated: true,
          manifestRevision: 2,
          previousSha256: 'aaaaaaaaaaaaaaaa',
          newSha256: 'bbbbbbbbbbbbbbbb',
          updatedBots: ['BotA'],
          failedBots: []
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 1) } } })

  // Tab 2: Python-free non-WAL copy and OpenCode usage collapsible
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.ok(view.find({ text: /内置 node:sqlite 的 Node 24\+ 运行时/ }))
  assert.equal(view.find({ text: /Python/ }), null)
  assert.ok(view.find({ type: 'Collapsible', label: /^OpenCode/ }))

  // Tab 3 (folded inside Groups): Shim badge, one-click migrate preview -> confirm -> undo, plus opt-in policy toggle
  await view.select({ label: 'Context Hub 视图' }, 'groups')
  await view.toggle({ type: 'Collapsible', label: /未归组与高级运维/ })
  assert.ok(view.find({ type: 'Badge', text: 'Shim就绪' }))
  assert.ok(view.find({ type: 'Badge', text: 'MCP ✓' }))
  await view.press({ text: '选旧版迁移' })
  await view.press({ text: '预览迁移' })
  assert.deepEqual(migratePreviewCalls, [['bot-a-1']])
  assert.ok(view.find({ text: /BotA: stale → shim/ }))
  await view.press({ text: '确认迁移' })
  assert.deepEqual(migrateApplyCalls, ['mig-tok-1'])
  await view.press({ text: '撤销迁移' })
  assert.deepEqual(rollbackCalls, ['mig-1797000000000-abcdef123456'])
  assert.equal(view.find({ type: 'Button', text: /自动迁移：/ }), null)
  await view.toggle({ type: 'Collapsible', label: /迁移策略与回滚/ })
  await view.press({ type: 'Button', text: /自动迁移：/ })
  assert.deepEqual(policyCalls, [true])

  // Tab 4: discipline skill refresh preview -> confirm (primary CTA '同步纪律' auto-expands 维护与待恢复)
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  await view.press({ type: 'Button', text: '同步纪律' })
  assert.ok(view.find({ text: /绝不修改 SOUL\.md/ }))
  await view.press({ text: '确认同步' })
  assert.equal(disciplineApplyCalls, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
