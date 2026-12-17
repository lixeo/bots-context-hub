// Panel component tests covering byte-trimmed pagination (9 long summaries & 204->201 exact back),
// error-state switch-to-all recovery, __all__ scope namespace isolation, and hiding disk bot commands when CLI unavailable/empty.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import { openStore } from '../mcp/store.mjs'
import * as panel from './panel'
import * as worker from './worker'
import type {
  ComplianceAudit,
  HubEntryDetail,
  HubOverview,
  SkillGovernanceInventory,
  UsageMetrics
} from './protocol'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const usageFixture: UsageMetrics = {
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

const emptySkillsFixture: SkillGovernanceInventory = {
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

function makeDetail(handle: string): HubEntryDetail {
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

test('P1-10: byte-trimmed 9-entry scope shows next page, irregular offset stack returns exact prev offset (204->201), error allows switching back to ALL, and __all__ scope is isolated', async () => {
  const requestedOverviews: Array<{ scope?: string; offset?: number }> = []

  const host = mockHost({
    requests: {
      'hub.overview': (input?: { scope?: string; offset?: number; limit?: number }) => {
        requestedOverviews.push({ scope: input?.scope, offset: input?.offset })
        if (input?.scope === 'broken') {
          throw hostError('action_failed', 'Broken scope boom')
        }
        const off = input?.offset ?? 0
        // Simulate byte-trimmed pages: 9 total entries (< limit 50!), page 0 returns 3 entries with nextOffset=3, page 3 returns 3 with nextOffset=6
        if (input?.scope === 'long9') {
          return {
            dbPath: 'C:/tmp/hub.sqlite',
            dbExists: true,
            scopeFilter: 'long9',
            scopes: ['__all__', 'long9', 'broken'],
            ssots: [],
            entries: [
              {
                handle: `ctx://long9/item-${off}`,
                scope: 'long9',
                key: `item-${off}`,
                title: `Long9 Item ${off}`,
                summary: 'S',
                char_count: 100,
                section_count: 1,
                author_bot: null,
                item_ref: null,
                created_at: 1,
                updated_at: 1,
                estimated_saved_chars: 50
              }
            ],
            entriesOffset: off,
            entriesLimit: 50,
            entriesHasMore: off < 6,
            entriesNextOffset: off < 6 ? off + 3 : null,
            totalEntries: 9,
            totalChars: 900,
            estimatedSavedChars: 450,
            phase1Files: [],
            refreshedAt: 1
          } satisfies HubOverview
        }

        // Default or __all__ scope
        const sc = input?.scope ?? 'long9'
        return {
          dbPath: 'C:/tmp/hub.sqlite',
          dbExists: true,
          scopeFilter: input?.scope ?? null,
          scopes: ['__all__', 'long9', 'broken'],
          ssots: [],
          entries: [
            {
              handle: `ctx://${sc}/doc`,
              scope: sc,
              key: 'doc',
              title: `Doc in ${sc}`,
              summary: 'S',
              char_count: 100,
              section_count: 1,
              author_bot: null,
              item_ref: null,
              created_at: 1,
              updated_at: 1,
              estimated_saved_chars: 50
            }
          ],
          entriesOffset: off,
          entriesLimit: 50,
          entriesHasMore: false,
          entriesNextOffset: null,
          totalEntries: 1,
          totalChars: 100,
          estimatedSavedChars: 50,
          phase1Files: [],
          refreshedAt: 1
        } satisfies HubOverview
      },
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => usageFixture,
      'compliance.audit': () =>
        ({
          botsDirExists: true,
          activeBotCheckAvailable: false,
          totalBots: 1,
          activeBots: 0,
          compliantBots: 1,
          bots: [
            {
              dirName: 'disk-only',
              botName: 'DiskOnlyBot',
              botId: 'd1',
              activeInOrca: false,
              hasSoulFile: true,
              hasSoulDiscipline: true,
              hasSkillFile: true,
              compliant: true,
              mcpStatus: 'unknown', serviceName: null, transport: null, matchesCurrent: null, issue: 'unavailable', l1Status: 'unknown',
              canGenerateRegisterCommand: false
            }
          ],
          nodeVersion: '24.21.0',
          nodeMeetsRequirement: true,
          serverScriptReadable: true, workerCliReadable: true,
          canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
          commandShellKind: 'posix' as const,
          refreshedAt: 1
        }) satisfies ComplianceAudit,
      'skills.inventory': () => emptySkillsFixture
    }
  })

  view = await mount(panel, { host })

  // 1. Select literal scope named "__all__" -> must query worker with { scope: '__all__' } (not confused with ALL!)
  await view.select({ label: 'Scope 切换' }, 'scope:__all__')
  assert.equal(requestedOverviews[requestedOverviews.length - 1].scope, '__all__')
  assert.ok(view.find({ text: 'ctx://__all__/doc' }))

  // 2. Select byte-trimmed 9-entry scope (totalEntries 9 < entriesLimit 50) -> pagination MUST appear and return exact offset 3 -> 0!
  await view.select({ label: 'Scope 切换' }, 'scope:long9')
  assert.ok(view.find({ text: '下一批' }))
  await view.press({ text: '下一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 3)
  await view.press({ text: '下一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 6)
  await view.press({ text: '上一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 3)

  // 3. Switch to failing scope -> "切回全部" button MUST appear and recover cleanly!
  await view.select({ label: 'Scope 切换' }, 'scope:broken')
  assert.ok(view.find({ text: /Broken scope boom/ }))
  await view.press({ text: '切回全部' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].scope, undefined)
  assert.ok(view.find({ text: 'ctx://long9/doc' }))

  // 4. P1-01: Compliance tab when CLI unavailable MUST hide concrete disk bot command and show warning + retry!
  await view.select({ label: 'Context Hub 视图' }, 'compliance')
  assert.ok(view.find({ text: /无法获取本机活跃 Bot 清单/ }))
  assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('Round-4: persisted selectedScope v2 migration (all / scope:long9 / __all__) and all-scope pagination error recovery', async () => {
  const makeScopeHost = (scopes: string[], seen: Array<string | undefined>, failOffset?: number) =>
    mockHost({
      requests: {
        'hub.overview': (input?: { scope?: string; offset?: number }) => {
          seen.push(input?.scope)
          if (failOffset !== undefined && input?.offset === failOffset) {
            throw hostError('action_failed', 'Page load failed')
          }
          const off = input?.offset ?? 0
          return {
            dbPath: 'C:/tmp/hub.sqlite',
            dbExists: true,
            scopeFilter: input?.scope ?? null,
            scopes,
            ssots: [],
            entries: [
              {
                handle: `ctx://${input?.scope ?? 'all'}/item-${off}`,
                scope: input?.scope ?? 'all',
                key: `item-${off}`,
                title: `Item ${off}`,
                summary: 'S',
                char_count: 100,
                section_count: 1,
                author_bot: null,
                item_ref: null,
                created_at: 1,
                updated_at: 1,
                estimated_saved_chars: 50
              }
            ],
            entriesOffset: off,
            entriesLimit: 50,
            entriesHasMore: off === 0 && failOffset !== undefined,
            entriesNextOffset: off === 0 && failOffset !== undefined ? failOffset : null,
            totalEntries: failOffset !== undefined ? 10 : 1,
            totalChars: 100,
            estimatedSavedChars: 50,
            phase1Files: [],
            refreshedAt: 1
          } satisfies HubOverview
        },
        'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
        'metrics.usage': () => usageFixture,
        'compliance.audit': () =>
          ({
            botsDirExists: false,
            activeBotCheckAvailable: false,
            totalBots: 0,
            activeBots: 0,
            compliantBots: 0,
            bots: [],
            nodeVersion: '24.21.0',
            nodeMeetsRequirement: true,
            serverScriptReadable: true, workerCliReadable: true,
            canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
            commandShellKind: 'posix' as const,
            refreshedAt: 1
          }) satisfies ComplianceAudit,
        'skills.inventory': () => emptySkillsFixture
      }
    })

  // 1. Ambiguous v1 'all' and 'scope:long9' safely fall back to ALL (scope: undefined) with no silent wrong switch
  const seenScopes1: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes1),
    persisted: { plugin: { selectedScope: stored('all', 1) } }
  })
  assert.equal(seenScopes1[0], undefined)
  await view.unmount()

  const seenScopes2: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes2),
    persisted: { plugin: { selectedScope: stored('scope:long9', 1) } }
  })
  assert.equal(seenScopes2[0], undefined)
  await view.unmount()

  // 2. Unambiguous v1 'ordinary' migrates to 'scope:ordinary'; v2 'scope:all' & 'scope:scope:long9' keep exact literal scopes
  const seenScopesOrd: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopesOrd),
    persisted: { plugin: { selectedScope: stored('ordinary', 1) } }
  })
  assert.equal(seenScopesOrd[0], 'ordinary')
  await view.unmount()

  const seenScopesV2: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopesV2),
    persisted: { plugin: { selectedScope: stored('scope:all', 2) } }
  })
  assert.equal(seenScopesV2[0], 'all')
  await view.unmount()

  // 3. Legacy persisted '__all__' migrates to ALL (scope: undefined), and failing on page offset 7 shows 回到首批 & recovers!
  const seenScopes3: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes3, 7),
    persisted: { plugin: { selectedScope: stored('__all__', 1) } }
  })
  assert.equal(seenScopes3[0], undefined)
  await view.press({ text: '下一批' })
  assert.ok(view.find({ text: /Page load failed/ }))
  assert.ok(view.find({ text: '回到首批' }))
  assert.ok(view.find({ text: '上一批' }))
  await view.press({ text: '回到首批' })
  assert.ok(view.find({ text: 'ctx://all/item-0' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('v0.2.0 Tab 4: dry-run previewToken before archive confirm, role projection confirm, and multi-tab fault isolation', async () => {
  const archiveTokens: string[] = []
  const projectionTokens: string[] = []
  const maintenanceTokens: string[] = []
  const targetHandles: string[] = []
  const cancellations: string[] = []
  let expiresAt = Date.now() + 300_000

  const skillsInv: SkillGovernanceInventory = {
    ...emptySkillsFixture,
    healthStatus: 'warning',
    globalCount: 14,
    globalEstimatedTokens: 420,
    categoryCounts: {
      'pstack-principle': 1,
      'pstack-workflow': 1,
      'orca-bundled': 0,
      'bot-discipline': 0,
      custom: 0
    },
    pendingVaultOperations: [{ skillId: 'fixture-pending', action: 'archive', phase: 'retry', canExit: true }],
    globalSkills: [
      {
        skillId: 'principle-fix-root-causes',
        name: 'principle-fix-root-causes',
        description: 'Fix root causes',
        source: 'global',
        category: 'pstack-principle',
        sha256: 'abc',
        charCount: 400,
        sectionCount: 2,
        hasReferences: false,
        hasScripts: false,
        estimatedMetadataTokens: 25,
        aliasCount: 1,
        aliasLabels: ['~/.claude/skills/principle-fix-root-causes'],
        upstreamVersion: '1.0.0',
        upstreamCommit: null,
        updatedAt: 1
      }
    ],
    activeBotCheckAvailable: true,
    bots: [
      {
        botHandle: 'bot-fixture-builder',
        botName: 'Builder-Bot',
        botId: 'bot-builder-1',
        dirName: 'builder',
        displayName: 'Builder-Bot (builder · bot-builder-1)',
        activeInOrca: true,
        profile: null,
        pendingAction: null,
        canExitPending: false,
        retainedSkills: [],
        registeredManagedCount: 0,
        manifestRevision: 0,
        managedSkills: [],
        manualSkills: ['typescript-best-practices']
      }
    ]
  }

  skillsInv.globalSkills.push({ ...skillsInv.globalSkills[0], skillId: 'workflow-test',
    name: 'Verify', category: 'pstack-workflow', estimatedMetadataTokens: 15 })
  const host = mockHost({
    requests: {
      'hub.overview': () =>
        ({
          dbPath: 'C:/tmp/hub.sqlite',
          dbExists: true,
          scopeFilter: null,
          scopes: ['demo'],
          ssots: [],
          entries: [
            {
              handle: 'ctx://demo/item-1',
              scope: 'demo',
              key: 'item-1',
              title: 'Demo Doc',
              summary: 'Summary',
              char_count: 100,
              section_count: 1,
              author_bot: null,
              item_ref: null,
              created_at: 1,
              updated_at: 1,
              estimated_saved_chars: 50
            }
          ],
          entriesOffset: 0,
          entriesLimit: 50,
          entriesHasMore: false,
          entriesNextOffset: null,
          totalEntries: 1,
          totalChars: 100,
          estimatedSavedChars: 50,
          phase1Files: [],
          refreshedAt: 1
        }) satisfies HubOverview,
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => usageFixture,
      'compliance.audit': () =>
        ({
          botsDirExists: true,
          activeBotCheckAvailable: true,
          totalBots: 1,
          activeBots: 1,
          compliantBots: 1,
          bots: [],
          nodeVersion: '24.21.0',
          nodeMeetsRequirement: true,
          serverScriptReadable: true, workerCliReadable: true,
          canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
          commandShellKind: 'posix' as const,
          refreshedAt: 1
        }) satisfies ComplianceAudit,
      'skills.inventory': () => skillsInv,
      'skills.invalidatePreview': input => {
        cancellations.push(input.previewToken)
        return { invalidated: true }
      },
      'skills.previewMaintenance': () => ({
        skillId: 'fixture-pending',
        displayName: null,
        mode: 'release' as const,
        reason: null,
        previewToken: 'tok-maintenance',
        expiresAt: Date.now() + 300_000
      }),
      'skills.applyMaintenance': (input: { previewToken: string }) => {
        maintenanceTokens.push(input.previewToken)
        return { skillId: 'fixture-pending', mode: 'release' as const, retained: true }
      },
      'skills.previewArchive': (input: { skillIds: string[] }) => ({
        dryRun: true as const,
        previewToken: 'tok-arch-1',
        expiresAt: Date.now() + 300_000,
        manifestRevision: 0,
        archivableCount: input.skillIds.length,
        toArchive: input.skillIds.map((skillId) => ({
          skillId,
          cleanupOnly: false,
          name: skillId,
          category: 'pstack-principle' as const,
          sha256: 'abc',
          packageSha256: 'pkg-abc',
          estimatedMetadataTokens: 25,
          aliasLabels: [`~/.claude/skills/${skillId}`]
        })),
        aliasLinksToRemove: [
          {
            skillId: 'principle-fix-root-causes',
            displayLabel: '~/.claude/skills/principle-fix-root-causes'
          }
        ],
        conflicts: [],
        estimatedSavedTokens: 25
      }),
      'skills.archive': (input: { previewToken: string }) => {
        archiveTokens.push(input.previewToken)
        return {
          dryRun: false as const,
          manifestRevision: 2,
          archived: [
            {
              skillId: 'principle-fix-root-causes',
              sha256: 'abc',
              packageSha256: 'pkg-abc',
              archivedAt: 2
            }
          ],
          removedAliasLabels: ['~/.claude/skills/principle-fix-root-causes'],
          items: [{ skillId: 'principle-fix-root-causes', status: 'committed' as const }],
          conflicts: [],
          errors: [],
          cleanupPending: [],
          estimatedSavedTokens: 25
        }
      },
      'skills.previewProjection': (input: { botHandle: string; profileName?: string | null }) => {
        targetHandles.push(input.botHandle)
        return {
          dryRun: true as const,
          previewToken: 'tok-proj-1',
          expiresAt,
          botHandle: input.botHandle,
          displayName: 'Builder-Bot (builder · bot-builder-1)',
          profileName: input.profileName ?? null,
          manifestRevision: 0,
          toAdd: [{ skillId: 'tdd', source: 'global' as const, sha256: 'tdd1', packageSha256: 'pkg-tdd1' }],
          toUpdate: [],
          toKeep: [],
          toRemove: [],
          missing: [],
          recovery: null,
          manualConflicts: [
            {
              skillId: 'typescript-best-practices',
              reason: 'manual_skill_conflict',
              displayPath: 'skills/typescript-best-practices'
            },
            {
              skillId: 'legacy-fixture',
              reason: 'LEGACY_MANIFEST',
              displayPath: 'skills/legacy-fixture'
            }
          ]
        }
      },
      'skills.applyProjection': (input: { previewToken: string }) => {
        projectionTokens.push(input.previewToken)
        return {
          dryRun: false as const,
          botHandle: 'bot-fixture-builder',
          displayName: 'Builder-Bot (builder · bot-builder-1)',
          profileName: 'builder',
          manifestRevision: 1,
          added: ['tdd'],
          updated: [],
          removed: [],
          missing: [],
          items: [{ skillId: 'tdd', status: 'committed' as const }],
          cleanupPending: [],
          manualConflicts: [
            {
              skillId: 'typescript-best-practices',
              reason: 'manual_skill_conflict',
              displayPath: 'skills/typescript-best-practices'
            }
          ]
        }
      }
    }
  })

  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('skills', 1) } } })

  // 1. Quick-select principles + Dry-Run preview: MUST NOT call skills.archive yet!
  await view.press({ text: '全选 pstack-principle' })
  await view.select({ label: '技能分类' }, 'pstack-workflow')
  await view.type({ label: 'ID 或名称前缀' }, 'VER')
  assert.ok(view.find({ text: /显示 1 项 · 筛选隐藏已选 1 项/ }))
  await view.press({ text: '全选当前筛选结果' })
  assert.ok(view.find({ text: /预计剩余 12.*40 tokens/ }))
  await view.press({ text: '预览归档 Diff' })
  assert.ok(view.find({ text: /Dry-Run 归档预览/ }))
  await view.press({ text: '取消 pstack-workflow' })
  assert.deepEqual(cancellations, ['tok-arch-1'])
  assert.ok(!view.find({ text: /Dry-Run 归档预览/ }))
  assert.ok(view.find({ text: /预计剩余 13.*25 tokens/ }))
  await view.press({ text: '预览归档 Diff' })
  await view.press({ text: '刷新' })
  assert.deepEqual(cancellations, ['tok-arch-1', 'tok-arch-1'])
  assert.ok(!view.find({ text: /Dry-Run 归档预览/ }))
  await view.press({ text: '预览归档 Diff' })
  assert.equal(archiveTokens.length, 0)
  assert.ok(view.find({ text: /Dry-Run 归档预览/ }))

  // 2. Confirm archive -> sends bound previewToken
  await view.press({ text: '确认归档到 Vault' })
  assert.deepEqual(archiveTokens, ['tok-arch-1'])
  assert.ok(view.find({ text: /已归档 1 项到 Vault/ }))

  // 3. Role projection Dry-Run preview: unassigned bot starts without profile selected, then selecting builder enables preview
  assert.equal((view.find({ text: '预览投影 Diff' })?.props as { disabled?: boolean } | undefined)?.disabled, true)
  await view.select({ label: '角色 Profile 模板' }, 'builder')
  await view.press({ text: '预览投影 Diff' })
  assert.equal(projectionTokens.length, 0)
  assert.ok(view.find({ text: /typescript-best-practices（存在同名手工技能）/ }))
  assert.ok(view.find({ text: /legacy-fixture（缺少可信的历史整树指纹/ }))
  assert.deepEqual(targetHandles, ['bot-fixture-builder'])
  assert.ok(JSON.stringify(view.tree()).includes('Builder-Bot (builder · bot-builder-1)'))
  await view.press({ text: '确认应用投影' })
  assert.deepEqual(projectionTokens, ['tok-proj-1'])

  expiresAt = 1
  await view.press({ text: '预览投影 Diff' })
  await view.press({ text: '确认应用投影' })
  assert.deepEqual(projectionTokens, ['tok-proj-1'])
  assert.ok(view.find({ text: /投影预览已过期/ }))

  // Maintenance confirm clears stale error banner and shows maintenance receipt
  await view.press({ text: '预览退出事务' })
  assert.deepEqual(maintenanceTokens, [])
  assert.ok(view.find({ text: /维护预览 · fixture-pending/ }))
  await view.press({ text: '确认维护' })
  assert.deepEqual(maintenanceTokens, ['tok-maintenance'])
  assert.ok(!cancellations.includes('tok-maintenance'))
  assert.equal(view.find({ text: /投影预览已过期/ }), null)
  assert.ok(view.find({ text: /已退出 fixture-pending 的未完成事务/ }))
  await view.unmount()

  // 4. Multi-tab fault isolation: skills.inventory failure MUST NOT break Tab 1!
  const faultHost = mockHost({
    requests: {
      'hub.overview': () =>
        ({
          dbPath: 'C:/tmp/hub.sqlite',
          dbExists: true,
          scopeFilter: null,
          scopes: ['demo'],
          ssots: [],
          entries: [
            {
              handle: 'ctx://demo/item-1',
              scope: 'demo',
              key: 'item-1',
              title: 'Healthy Tab 1 Entry',
              summary: 'Summary',
              char_count: 100,
              section_count: 1,
              author_bot: null,
              item_ref: null,
              created_at: 1,
              updated_at: 1,
              estimated_saved_chars: 50
            }
          ],
          entriesOffset: 0,
          entriesLimit: 50,
          entriesHasMore: false,
          entriesNextOffset: null,
          totalEntries: 1,
          totalChars: 100,
          estimatedSavedChars: 50,
          phase1Files: [],
          refreshedAt: 1
        }) satisfies HubOverview,
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => usageFixture,
      'compliance.audit': () =>
        ({
          botsDirExists: false,
          activeBotCheckAvailable: false,
          totalBots: 0,
          activeBots: 0,
          compliantBots: 0,
          bots: [],
          nodeVersion: '24.21.0',
          nodeMeetsRequirement: true,
          serverScriptReadable: true, workerCliReadable: true,
          canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
          commandShellKind: 'posix' as const,
          refreshedAt: 1
        }) satisfies ComplianceAudit,
      'skills.inventory': () => {
        throw hostError('action_failed', 'Tab 4 isolated boom')
      }
    }
  })

  view = await mount(panel, { host: faultHost, persisted: { plugin: { activeTab: stored('hub', 1) } } })
  assert.ok(view.find({ text: 'ctx://demo/item-1' }))
  await view.unmount()

  view = await mount(panel, { host: faultHost, persisted: { plugin: { activeTab: stored('skills', 1) } } })
  assert.ok(view.find({ text: /Skill 盘点加载失败/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('Panel UX hardening: real worker->panel stale section fallback, Tab 3 duplicate bot names keyed by botId, and Tab 4 legacy recovery confirm disabled', async () => {
  const prevDbEnv = process.env.BOTS_CONTEXT_HUB_DB
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-panel-'))
  const dbPath = path.join(tempRoot, 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_DB = dbPath

  const seedStore = openStore({ dbPath })
  seedStore.putEntry({
    scope: 'demo',
    key: 'doc',
    title: 'Multi-Section Doc',
    summary: 'Summary',
    content: '# Section One\nIntro body\n## Section Two\nBody 2\n'
  })

  let commandRequests = 0
  let nodeReady = true
  let serverReady = true
  const registry = ['bot-id-a', 'bot-id-b'].map(id => ({ name: 'Shared-Bot', id }))
  const lookup = { ...worker.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(registry) } }),
    cliPath: path.join(tempRoot, 'orca-ide') }
  let forceTransientSectionError = false
  let applyProjectionCalls = 0

  try {
    const host = mockHost({
      requests: {
        'hub.overview': () => worker.buildHubOverview(),
        'hub.entryDetail': (input: { handle: string; section?: number | string; offset?: number; max_chars?: number }) => {
          if (input.section === 2 && forceTransientSectionError) {
            throw hostError('action_failed', 'Transient section read error')
          }
          return worker.readHubEntryDetail(input)
        },
        'metrics.usage': () => ({
          ...usageFixture,
          claude: { ...usageFixture.claude, freshnessStatus: 'stale_48h' as const },
          codex: { ...usageFixture.codex, freshnessStatus: 'no_recent_activity' as const },
          l3: { ...usageFixture.l3, status: 'ok' as const, totalChars: 888,
            days: [{ day: '2026-03-01', created: 1, updated: 1 }] }
        }),
        'compliance.buildCommands': async input => {
          commandRequests++
          return worker.buildLocalCommands(input, {
            runTools: async () => JSON.stringify({ ok: true, result: { own: [], inherited: [] } })
          }, lookup)
        },
        'compliance.audit': () =>
          ({
            botsDirExists: true,
            activeBotCheckAvailable: true,
            totalBots: 3,
            activeBots: 3,
            compliantBots: 1,
            bots: [
              {
                dirName: 'codex-a',
                botName: 'Shared-Bot',
                botId: 'bot-id-a',
                activeInOrca: true,
                hasSoulFile: true,
                hasSoulDiscipline: true,
                hasSkillFile: true,
                compliant: true,
                mcpStatus: 'missing', serviceName: null, transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
                canGenerateRegisterCommand: true
              },
              {
                dirName: 'wrong-package', botId: 'other', botName: 'Other', activeInOrca: true,
                hasSoulFile: false, hasSoulDiscipline: false, hasSkillFile: true, compliant: false,
                mcpStatus: 'attached_other_source', serviceName: 'bots-context-hub', transport: 'stdio',
                matchesCurrent: false, issue: 'other_source', l1Status: 'matched', canGenerateRegisterCommand: false
              },
              {
                dirName: 'codex-b',
                botName: 'Shared-Bot',
                botId: 'bot-id-b',
                activeInOrca: true,
                hasSoulFile: true,
                hasSoulDiscipline: false,
                hasSkillFile: false,
                compliant: false,
                mcpStatus: 'missing', serviceName: null, transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
                canGenerateRegisterCommand: true
              }
            ],
            nodeVersion: '24.21.0',
            nodeMeetsRequirement: nodeReady,
            serverScriptReadable: serverReady, workerCliReadable: true,
            canGenerateRegisterCommand: nodeReady && serverReady, canGenerateWorkerCliCommand: nodeReady,
            nodeIssueReason: null,
            commandShellKind: 'posix',
            refreshedAt: 1
          }) satisfies ComplianceAudit,
        'skills.inventory': () => ({
          ...emptySkillsFixture,
          activeBotCheckAvailable: true,
          bots: [
            {
              botHandle: 'bot-handle-legacy',
              botName: 'Shared-Bot',
              botId: 'bot-id-a',
              dirName: 'codex-a',
              displayName: 'Shared-Bot (codex-a · bot-id-a)',
              activeInOrca: true,
              profile: null,
              pendingAction: 'projection' as const,
              canExitPending: false,
              retainedSkills: [],
              registeredManagedCount: 0,
              manifestRevision: 1,
              managedSkills: [],
              manualSkills: []
            }
          ]
        }),
        'skills.previewProjection': () => ({
          dryRun: true as const,
          previewToken: 'tok-legacy-blocked',
          expiresAt: Date.now() + 300_000,
          botHandle: 'bot-handle-legacy',
          displayName: 'Shared-Bot (codex-a · bot-id-a)',
          profileName: 'builder',
          manifestRevision: 1,
          toAdd: [{ skillId: 'tdd', source: 'global' as const, sha256: 'a', packageSha256: 'b' }],
          toUpdate: [],
          toKeep: [],
          toRemove: [],
          missing: [],
          manualConflicts: [{ skillId: 'tdd', reason: 'LEGACY_MANIFEST', displayPath: 'skills/tdd' }],
          recovery: { skillId: 'tdd', kind: 'legacy' as const }
        }),
        'skills.applyProjection': () => {
          applyProjectionCalls += 1
          throw hostError('action_failed', 'Should never be called for legacy recovery')
        }
      }
    })

    view = await mount(panel, { host })

    // 1. End-to-end store.mjs -> worker.ts -> panel.tsx: select section 2, shrink doc in SQLite so real
    // store.getEntry throws Section 2 not found (err.code = SECTION_NOT_FOUND), refresh -> auto-falls back to full doc!
    await view.select({ label: '按章节预览' }, '2')
    assert.ok(view.find({ text: /Body 2/ }))

    const shrinkStore = openStore({ dbPath })
    shrinkStore.putEntry({
      scope: 'demo',
      key: 'doc',
      title: 'Multi-Section Doc',
      summary: 'Summary',
      content: '# Full Doc\nAll sections collapsed into one.\n'
    })
    shrinkStore.close()

    await view.press({ text: '刷新' })
    assert.ok(view.find({ text: /All sections collapsed into one/ }))

    // Restore 2 sections, then verify transient error on section 2 still exposes manual "回退查看全文" button
    const restoreStore = openStore({ dbPath })
    restoreStore.putEntry({
      scope: 'demo',
      key: 'doc',
      title: 'Multi-Section Doc',
      summary: 'Summary',
      content: '# Section One\nAll sections restored.\n## Section Two\nBody 2\n'
    })
    restoreStore.close()
    await view.press({ text: '刷新' })

    forceTransientSectionError = true
    await view.select({ label: '按章节预览' }, '2')
    assert.ok(view.find({ text: /Transient section read error/ }))
    assert.ok(view.find({ text: '回退查看全文' }))
    forceTransientSectionError = false
    await view.press({ text: '回退查看全文' })
    assert.ok(view.find({ text: /All sections restored/ }))

    await view.select({ label: 'Context Hub 视图' }, 'metrics')
    assert.ok(view.find({ text: /扫描新鲜，未见近期活动/ }))
    assert.ok(view.find({ text: /快照已超过 48 小时/ }))
    assert.ok(view.find({ text: /正文 888/ }))

    // Only explicit missing selections can produce commands, even when names collide.
    await view.select({ label: 'Context Hub 视图' }, 'compliance')
    assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    assert.ok(view.find({ text: /其他来源，请人工检查/ }))
    assert.equal(view.find({ text: '选择接入 · other' }), null)
    await view.select({ label: '接入筛选' }, 'mcp')
    assert.equal(view.find({ text: /其他来源，请人工检查/ }), null)
    await view.press({ text: '选择接入 · bot-id-a' })
    assert.equal(commandRequests, 0)
    assert.equal(view.find({ label: 'Worker 只读调用' }), null)
    await view.press({ text: '查看 Worker 命令（仅用于本机复制）' })
    assert.ok(view.find({ label: 'Worker 只读调用' }))
    await view.press({ text: '查看接入命令（仅用于本机复制）' })
    const firstCode = view.find({ label: 'orca bot tools add 命令' })
    assert.ok(firstCode && JSON.stringify(firstCode).includes('bot-id-a'))
    assert.ok(!JSON.stringify(firstCode).includes('bot-id-b'))
    await view.press({ text: '选择接入 · bot-id-b' })
    assert.ok(view.find({ text: /增量接入命令 \(2\)/ }))
    assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    await view.press({ text: '查看接入命令（仅用于本机复制）' })
    const batch = view.find({ label: 'orca bot tools add 命令' })
    assert.ok(batch)
    const code = (batch.props as { code: string }).code
    assert.equal(code.split('\n').length, 2)
    if (process.platform === 'linux') {
      fs.writeFileSync(lookup.cliPath, '#!/bin/sh\nprintf "%s %s %s %s %s %s %s\\n" "$#" "$1" "$2" "$3" "$7" "$8" "${10}"\n', { mode: 0o755 })
      const calls = execFileSync('/bin/sh', ['-c', code], { env: { PATH: tempRoot }, encoding: 'utf8' })
      assert.deepEqual(calls.trim().split('\n'), [
        '10 bot tools add --bot bot-id-a local', '10 bot tools add --bot bot-id-b local'
      ])
    }
    await view.press({ text: '取消接入 · bot-id-a' })
    assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    await view.press({ text: '查看接入命令（仅用于本机复制）' })
    const secondCode = view.find({ label: 'orca bot tools add 命令' })
    assert.ok(secondCode && JSON.stringify(secondCode).includes('bot-id-b'))
    assert.ok(!JSON.stringify(secondCode).includes('bot-id-a'))
    for (const unavailable of ['node', 'server']) {
      nodeReady = unavailable !== 'node'
      serverReady = unavailable !== 'server'
      await view.press({ text: '刷新' })
      assert.equal(view.find({ text: '选择接入 · bot-id-a' }), null)
      assert.equal(view.find({ text: '查看接入命令（仅用于本机复制）' }), null)
      assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    }
    assert.equal(commandRequests, 4)
    await view.select({ label: '接入筛选' }, 'l1')
    await view.press({ text: '前往 L1 投影 · bot-id-a' })
    assert.ok(view.find({ label: '目标活跃 Bot（实时注册表已校验）' }))
    assert.equal(applyProjectionCalls, 0)

    // 3. Tab 4: legacy recovery disables "确认应用投影" button
    await view.select({ label: 'Context Hub 视图' }, 'skills')
    await view.press({ text: '预览续做投影' })
    const confirmBtn = view.find({ text: '确认应用投影' })
    assert.ok(confirmBtn)
    assert.equal((confirmBtn.props as { disabled?: boolean }).disabled, true)
    assert.equal(applyProjectionCalls, 0)

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    seedStore.close()
    if (prevDbEnv === undefined) delete process.env.BOTS_CONTEXT_HUB_DB
    else process.env.BOTS_CONTEXT_HUB_DB = prevDbEnv
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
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

  // Tab 2: stale usage auto-refreshes when switching to metrics, shows source_newer_than_snapshot & coverage blind-spot banner
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.equal(usageRequests, initialUsageCalls + 1)
  assert.ok(view.find({ text: /源会话有新活动，快照未刷新/ }))
  assert.ok(view.find({ text: /Provider 覆盖盲区/ }))
  assert.ok(view.find({ text: /antigravity 3、pi 1/ }))
  assert.ok(view.find({ text: /scope=orca/ }))

  // Tab 3: no "SOUL 缺纪律标题" noise, shows runtime_unavailable and stale reattach workflow
  await view.select({ label: 'Context Hub 视图' }, 'compliance')
  assert.equal(view.find({ text: /SOUL 缺纪律标题/ }), null)
  assert.ok(view.find({ text: /运行时\/CLI 暂不可用/ }))
  assert.ok(view.find({ text: /已挂载旧版插件，可升级重挂/ }))
  await view.press({ text: '选择升级重挂 · bot-lead-1' })
  await view.press({ text: '查看升级重挂命令（仅用于本机复制）' })
  assert.deepEqual(reattachCalls, [['bot-lead-1']])
  assert.ok(view.find({ label: 'orca bot tools rm + add 升级重挂命令' }))

  // Tab 4: auto-preselects saved profile ('lead'), shows missing source 'plan' before preview,
  // switching to unassigned bot clears profile instead of defaulting to 'builder',
  // and batch select excludes referenced skill 'architect' while showing '受引用保护'
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  assert.ok(view.find({ text: /缺失技能源：plan/ }))
  assert.ok(view.find({ text: '受引用保护' }))
  await view.press({ text: '全选当前筛选结果' })
  assert.ok(view.find({ text: /已选择 1 项待归档/ }))

  await view.select({ label: '目标活跃 Bot（实时注册表已校验）' }, 'bot-h-new')
  assert.ok(view.find({ text: /尚未预选角色 Profile/ }))
  assert.equal((view.find({ text: '预览投影 Diff' })?.props as { disabled?: boolean } | undefined)?.disabled, true)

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

  // Tab 2: Python-free non-WAL copy and OpenCode usage card
  await view.select({ label: 'Context Hub 视图' }, 'metrics')
  assert.ok(view.find({ text: /内置 node:sqlite 的 Node 24\+ 运行时/ }))
  assert.equal(view.find({ text: /Python/ }), null)
  assert.ok(view.find({ text: /OpenCode 用量与缓存/ }))

  // Tab 3: via=shim badge, one-click migrate preview -> confirm -> undo, plus opt-in policy toggle
  await view.select({ label: 'Context Hub 视图' }, 'compliance')
  assert.ok(view.find({ text: /via=shim/ }))
  assert.ok(view.find({ text: /稳定 Shim 就绪/ }))
  await view.press({ text: '全选旧版待迁移' })
  await view.press({ text: '预览一键迁移 / 接入' })
  assert.deepEqual(migratePreviewCalls, [['bot-a-1']])
  assert.ok(view.find({ text: /BotA: stale → shim/ }))
  await view.press({ text: '确认执行迁移' })
  assert.deepEqual(migrateApplyCalls, ['mig-tok-1'])
  await view.press({ text: '撤销本次迁移' })
  assert.deepEqual(rollbackCalls, ['mig-1797000000000-abcdef123456'])
  await view.press({ text: /插件升级时自动迁移存量旧版挂载/ })
  assert.deepEqual(policyCalls, [true])

  // Tab 4: discipline skill refresh preview -> confirm
  await view.select({ label: 'Context Hub 视图' }, 'skills')
  await view.press({ text: '预览刷新纪律技能' })
  assert.ok(view.find({ text: /绝不修改 SOUL\.md/ }))
  await view.press({ text: '确认刷新纪律技能' })
  assert.equal(disciplineApplyCalls, 1)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
