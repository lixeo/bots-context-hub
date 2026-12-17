// Panel v0.6.0 UI tests: default Groups first screen, legacy 'compliance' tab migration, Group switching,
// whole-group preview auto-expand & manual collapse without lock-in, folded ungrouped/advanced section,
// per-Bot & Group Token overview with honest blind spots, and HubTab group-scope quick filter.
import { afterEach, assert, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  GroupApplyConfirmResult,
  GroupApplyPreview,
  GroupsOverview,
  HubOverview,
  UsageMetrics
} from '../protocol'
import { emptySkillsFixture, makeDetail, usageFixture } from './panel-helpers'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const groupsFixture: GroupsOverview = {
  available: true,
  groups: [
    {
      id: 'grp-alpha',
      name: 'AlphaTeam',
      hostId: 'local',
      createdAt: 1796800000000,
      sidebarOrder: 0,
      threadCount: 1,
      members: [
        {
          botId: 'bot-dev',
          botName: 'DevBot',
          dirName: 'dev',
          runtime: 'codex',
          sessionId: 'bgm-alpha-dev',
          activeInOrca: true,
          mcpStatus: 'missing',
          attachmentMode: 'none',
          canMigrateToShim: true,
          l1Status: 'missing',
          disciplineOutdated: true,
          profile: null,
          profileStatus: 'unassigned',
          missingSources: [],
          sharedGroupCount: 2,
          sharedGroupNames: ['BetaTeam'],
          activity: {
            activitySource: 'inferred',
            lastActivityAt: 1796890000000,
            activeTurnCount: 1,
            snapshotAt: 1796895000000
          }
        }
      ],
      remoteMembers: [{ botId: 'bot-remote', displayName: 'RemotePeer', hostId: 'remote', readOnly: true }],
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
            uid: 'item-1',
            number: 88,
            ownerBotId: 'bot-dev',
            chatId: 'bgm-alpha-dev',
            status: 'needs_you',
            title: 'Review v0.6.0 release',
            updatedAt: 1796890000000
          }
        ],
        activeTasks: [
          {
            id: 'task-88',
            runId: 'run-1',
            title: 'Run v0.6.0 verification',
            status: 'dispatched',
            dispatchState: 'ready',
            itemUid: 'item-1'
          }
        ]
      },
      governance: {
        totalMembers: 2,
        localActiveMembers: 1,
        localInactiveMembers: 0,
        remoteReadOnlyMembers: 1,
        mcpReadyCount: 0,
        mcpNeedsActionCount: 1,
        l1MatchedCount: 0,
        disciplineOutdatedCount: 1,
        pendingFixCount: 1,
        sharedMemberBotIds: ['bot-dev'],
        allCompliant: false
      }
    },
    {
      id: 'grp-beta',
      name: 'BetaTeam',
      hostId: 'local',
      createdAt: 1796810000000,
      sidebarOrder: 1,
      threadCount: 0,
      members: [
        {
          botId: 'bot-dev',
          botName: 'DevBot',
          dirName: 'dev',
          runtime: 'codex',
          sessionId: 'bgm-beta-dev',
          activeInOrca: true,
          mcpStatus: 'attached_current',
          attachmentMode: 'shim',
          canMigrateToShim: false,
          l1Status: 'matched',
          disciplineOutdated: false,
          profile: 'builder',
          profileStatus: 'complete',
          missingSources: [],
          sharedGroupCount: 2,
          sharedGroupNames: ['AlphaTeam'],
          activity: {
            activitySource: 'inferred',
            lastActivityAt: null,
            activeTurnCount: 0,
            snapshotAt: 1796895000000
          }
        }
      ],
      remoteMembers: [],
      work: {
        totalItems: 1,
        workingItems: 0,
        needsYouItems: 0,
        waitingItems: 0,
        plannedItems: 0,
        doneItems: 1,
        activeTasksCount: 0,
        openItems: [],
        activeTasks: []
      },
      governance: {
        totalMembers: 1,
        localActiveMembers: 1,
        localInactiveMembers: 0,
        remoteReadOnlyMembers: 0,
        mcpReadyCount: 1,
        mcpNeedsActionCount: 0,
        l1MatchedCount: 1,
        disciplineOutdatedCount: 0,
        pendingFixCount: 0,
        sharedMemberBotIds: ['bot-dev'],
        allCompliant: true
      }
    }
  ],
  ungroupedBots: [
    {
      botId: 'bot-solo',
      botName: 'SoloBot',
      dirName: 'solo',
      runtime: 'claude',
      activeInOrca: true,
      diskOnly: false,
      mcpStatus: 'attached_current',
      attachmentMode: 'shim',
      l1Status: 'matched',
      profile: 'group-common'
    }
  ],
  warnings: [],
  hostBoundaryNote: 'Orca 1.4.311 宿主仅在 Bot/Worktree 侧边栏挂载插件面板。',
  snapshotAt: 1796895000000
}

const complianceFixture: ComplianceAudit = {
  botsDirExists: true,
  activeBotCheckAvailable: true,
  totalBots: 2,
  activeBots: 2,
  compliantBots: 1,
  bots: [
    {
      dirName: 'solo',
      botName: 'SoloBot',
      botId: 'bot-solo',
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
      issue: null,
      l1Status: 'matched',
      canGenerateRegisterCommand: false,
      canMigrateToShim: false
    }
  ],
  canGenerateRegisterCommand: true,
  canGenerateWorkerCliCommand: true,
  serverScriptReadable: true,
  workerCliReadable: true,
  nodeVersion: '24.21.0',
  nodeMeetsRequirement: true,
  shimReady: true,
  commandShellKind: 'posix',
  refreshedAt: 1796895000000
}

const usageV060: UsageMetrics = {
  ...usageFixture,
  botMetrics: [
    {
      botId: 'bot-dev',
      botName: 'DevBot',
      runtime: 'codex',
      groupIds: ['grp-alpha', 'grp-beta'],
      groupNames: ['AlphaTeam', 'BetaTeam'],
      confidence: 'exact_session',
      tokenDataAvailable: true,
      blindSpotReason: null,
      sessionCount: 2,
      matchedSessions: 2,
      turnCount: 15,
      stepCount: null,
      breakdown: {
        inputTokens: 50000,
        outputTokens: 3200,
        cacheReadTokens: 45000,
        cacheWriteTokens: 0,
        reasoningTokens: 800,
        totalTokens: 53200,
        costUsd: null
      },
      lastActivityAt: 1796890000000,
      snapshotAt: 1796895000000
    },
    {
      botId: 'bot-agy',
      botName: 'AgyLead',
      runtime: 'antigravity',
      groupIds: ['grp-alpha'],
      groupNames: ['AlphaTeam'],
      confidence: 'unattributed',
      tokenDataAvailable: false,
      blindSpotReason: '运行时未上报 Token 用量',
      sessionCount: 1,
      matchedSessions: 0,
      turnCount: 0,
      stepCount: 29,
      breakdown: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: null
      },
      lastActivityAt: null,
      snapshotAt: 1796895000000
    }
  ],
  groupMetrics: [
    {
      groupId: 'grp-alpha',
      groupName: 'AlphaTeam',
      totalMembers: 2,
      attributedMembers: 1,
      blindSpotMembers: 1,
      coverageRatio: 0.5,
      blindSpotBotNames: ['AgyLead'],
      blindSpotReasons: ['运行时未上报 Token 用量'],
      breakdown: {
        inputTokens: 50000,
        outputTokens: 3200,
        cacheReadTokens: 45000,
        cacheWriteTokens: 0,
        reasoningTokens: 800,
        totalTokens: 53200,
        costUsd: null
      },
      snapshotAt: 1796895000000
    }
  ],
  attributionSnapshotAt: 1796895000000,
  attributionWarnings: ['Pi 会话日志中检测到损坏 JSONL 行（跳过 1 行），其余记录已正常统计。'],
  refreshedAt: Date.now()
}

test('v0.6.0 Panel: Groups default first screen, group switching, preview auto-expand + manual collapse, advanced fold, per-Bot Token overview, Hub scope shortcut, and legacy compliance tab migration', async () => {
  const previewCalls: string[] = []
  const confirmCalls: Array<{ groupId: string; planToken: string }> = []
  const invalidatedTokens: string[] = []
  const hubScopesRequested: Array<string | undefined> = []
  let returnNoopPreview = false

  const host = mockHost({
    requests: {
      'groups.overview': () => groupsFixture,
      'groups.applyPreview': (input: { groupId: string }) => {
        previewCalls.push(input.groupId)
        if (returnNoopPreview) {
          return {
            dryRun: true,
            groupId: input.groupId,
            groupName: 'AlphaTeam',
            planToken: null,
            expiresAt: null,
            hasActionableChanges: false,
            vaultDisciplineNeedsUpdate: false,
            mcpActionCount: 0,
            disciplineActionCount: 0,
            profileHintCount: 1,
            memberPlans: [],
            sharedMemberWarnings: [],
            remoteReadOnlyMembers: [],
            skippedInactiveMembers: [],
            transactionNotice: '单 Bot 原子，跨 Bot 逐项回报；绝不修改 SOUL.md。'
          } satisfies GroupApplyPreview
        }
        return {
          dryRun: true,
          groupId: input.groupId,
          groupName: 'AlphaTeam',
          planToken: 'grp-plan-tok-1',
          expiresAt: Date.now() + 60_000,
          hasActionableChanges: true,
          vaultDisciplineNeedsUpdate: true,
          mcpActionCount: 1,
          disciplineActionCount: 1,
          profileHintCount: 1,
          memberPlans: [
            {
              botId: 'bot-dev',
              botName: 'DevBot',
              dirName: 'dev',
              mcpAction: 'attach',
              mcpBeforeMode: 'missing',
              mcpAfterMode: 'shim',
              disciplineAction: 'refresh',
              currentProfile: null,
              suggestedProfile: 'group-common',
              sharedWithGroups: [{ groupId: 'grp-beta', groupName: 'BetaTeam' }],
              note: null
            }
          ],
          sharedMemberWarnings: [{ botId: 'bot-dev', botName: 'DevBot', otherGroupNames: ['BetaTeam'] }],
          remoteReadOnlyMembers: [{ botId: 'bot-remote', displayName: 'RemotePeer', hostId: 'remote', readOnly: true }],
          skippedInactiveMembers: [],
          transactionNotice: '单 Bot 原子，跨 Bot 逐项回报；绝不修改 SOUL.md。'
        } satisfies GroupApplyPreview
      },
      'groups.applyConfirm': (input: { groupId: string; planToken: string }) => {
        confirmCalls.push(input)
        return {
          dryRun: false,
          groupId: input.groupId,
          groupName: 'AlphaTeam',
          transactionNotice: '单 Bot 原子，跨 Bot 逐项回报；绝不修改 SOUL.md。',
          vaultDisciplineUpdated: true,
          vaultErrorCode: null,
          succeededCount: 1,
          unchangedCount: 0,
          failedCount: 0,
          results: [
            {
              botId: 'bot-dev',
              botName: 'DevBot',
              mcpStatus: 'attached',
              mcpTxId: 'mig-1797000000000-abcdef123456',
              disciplineStatus: 'refreshed',
              overallStatus: 'updated',
              errorCode: null
            }
          ]
        } satisfies GroupApplyConfirmResult
      },
      'hub.overview': (input?: { scope?: string }) => {
        hubScopesRequested.push(input?.scope)
        return {
          dbPath: 'hub.sqlite',
          dbExists: true,
          scopeFilter: input?.scope ?? null,
          scopes: ['AlphaTeam', 'other-scope'],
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
          refreshedAt: Date.now()
        } satisfies HubOverview
      },
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => usageV060,
      'compliance.audit': () => complianceFixture,
      'skills.inventory': () => emptySkillsFixture,
      'skills.invalidatePreview': (input: { previewToken: string }) => {
        invalidatedTokens.push(input.previewToken)
        return { invalidated: true }
      }
    }
  })

  // 1. Default mount opens on 'groups' (群组总控), showing AlphaTeam summary, members, inferred activity, remote badge
  view = await mount(panel, { host })
  assert.ok(view.find({ type: 'List', label: '群组总览列表' }))
  assert.ok(view.find({ type: 'Text', text: /共 1\/1 个本地成员待规则对齐/ }))
  assert.ok(view.find({ type: 'Badge', text: '共用 2 组' }))
  assert.ok(view.find({ type: 'Badge', text: '远端只读' }))
  assert.ok(view.find({ type: 'Text', text: /推断活动.*（推断）/ }))
  // Detailed open items & active tasks folded by default
  assert.equal(view.find({ type: 'List', label: '群组未关闭 Items 列表' }), null)
  // Bottom ungrouped & single-Bot advanced section folded by default
  assert.equal(view.find({ type: 'Text', text: 'SoloBot' }), null)

  // Expand work details -> shows open item & active task
  await view.toggle({ type: 'Collapsible', label: /展开未关闭 Items/ })
  assert.ok(view.find({ type: 'ListItem', label: /#88 Review v0\.6\.0 release/ }))
  assert.ok(view.find({ type: 'ListItem', label: /Run v0\.6\.0 verification/ }))

  // 2. Whole-group preview auto-expands on planToken and allows manual collapse without lock-in!
  await view.press({ type: 'Button', text: '整组规则对齐预览' })
  assert.deepEqual(previewCalls, ['grp-alpha'])
  assert.ok(view.find({ type: 'Callout', text: /跨群共享成员提醒/ }))
  assert.ok(view.find({ type: 'Button', text: '确认整组执行' }))
  // Manual collapse must collapse cleanly
  await view.toggle({ type: 'Collapsible', label: /Dry-Run 整组对齐预览/ })
  assert.equal(view.find({ type: 'Button', text: '确认整组执行' }), null)
  // Re-open and confirm
  await view.toggle({ type: 'Collapsible', label: /Dry-Run 整组对齐预览/ })
  await view.press({ type: 'Button', text: '确认整组执行' })
  assert.deepEqual(confirmCalls, [{ groupId: 'grp-alpha', planToken: 'grp-plan-tok-1' }])
  assert.ok(view.find({ type: 'Callout', text: /整组执行回执/ }))

  // 2b. N2 noop preview collapse -> cancel -> re-preview MUST auto-expand via monotonic sequence!
  returnNoopPreview = true
  await view.press({ type: 'Button', text: '整组规则对齐预览' })
  assert.ok(view.find({ type: 'Button', text: '取消预览' }))
  await view.toggle({ type: 'Collapsible', label: /Dry-Run 整组对齐预览/ })
  assert.equal(view.find({ type: 'Button', text: '取消预览' }), null)
  await view.toggle({ type: 'Collapsible', label: /Dry-Run 整组对齐预览/ })
  await view.press({ type: 'Button', text: '取消预览' })
  await view.press({ type: 'Button', text: '整组规则对齐预览' })
  assert.ok(view.find({ type: 'Button', text: '取消预览' }))
  await view.press({ type: 'Button', text: '取消预览' })
  returnNoopPreview = false

  // 2c. N5 cancel revokes active planToken via skills.invalidatePreview
  await view.press({ type: 'Button', text: '整组规则对齐预览' })
  await view.press({ type: 'Button', text: '取消预览' })
  assert.ok(invalidatedTokens.includes('grp-plan-tok-1'))

  // 3. Switch to BetaTeam (all compliant) -> CTA switches to "已合规 · 刷新"
  await view.press({ type: 'ListItem', label: 'BetaTeam' })
  assert.ok(view.find({ type: 'Button', text: '已合规 · 刷新' }))
  // Switch back to AlphaTeam for Hub scope shortcut check later
  await view.press({ type: 'ListItem', label: 'AlphaTeam' })

  // 4. Expand bottom ungrouped & single-Bot advanced section -> shows ungrouped SoloBot + ComplianceTab
  await view.toggle({ type: 'Collapsible', label: /未归组独立 Bot 与单 Bot 高级运维/ })
  assert.ok(view.find({ type: 'Text', text: 'SoloBot' }))
  assert.ok(view.find({ type: 'Card', text: /规范与接入总览/ }))

  // 5. Switch to MetricsTab -> first screen leads with Group & Bot Token overview + attributionWarnings (N1) + honest blind spot
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.ok(view.find({ type: 'Callout', text: /归因降级提示/ }))
  assert.ok(view.find({ type: 'Text', text: /按 Group 汇总/ }))
  assert.ok(view.find({ type: 'Badge', text: '覆盖 1/2' }))
  assert.ok(view.find({ type: 'Badge', text: '盲区 1' }))
  assert.ok(view.find({ type: 'Badge', text: '会话精确' }))
  assert.ok(view.find({ type: 'Badge', text: '未上报 Token' }))
  assert.ok(view.find({ type: 'Text', text: /运行时未上报 Token 用量 · 步数 29/ }))
  assert.ok(view.find({ type: 'Text', text: /总 53,200 · 输入 50,000 · 输出 3,200 · 缓存读 45,000 · 推理 800/ }))

  // 6. Switch to HubTab -> shows quick group-scope filter button for AlphaTeam and filters on click
  await view.select({ label: 'Context Hub 视图' }, 'hub')
  assert.ok(view.find({ type: 'Button', text: '按当前群组筛选：AlphaTeam' }))
  await view.press({ type: 'Button', text: '按当前群组筛选：AlphaTeam' })
  assert.equal(hubScopesRequested.at(-1), 'AlphaTeam')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()

  // 7. Legacy persisted activeTab = 'compliance' (v1) MUST seamlessly migrate to 'groups'!
  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('compliance', 1) } } })
  assert.ok(view.find({ type: 'List', label: '群组总览列表' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
