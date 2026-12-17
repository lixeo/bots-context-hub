// Panel Tab 4 dry-run archive, role projection, and multi-tab fault isolation tests.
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
      'groups.overview': () => emptyGroupsFixture,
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
  await view.toggle({ type: 'Collapsible', label: /筛选与批量/ })
  await view.press({ text: '全选原则' })
  await view.select({ label: '技能分类' }, 'pstack-workflow')
  await view.type({ label: 'ID 或名称前缀' }, 'VER')
  assert.ok(view.find({ text: /隐藏已选 1/ }))
  await view.press({ text: '全选当前' })
  assert.ok(view.find({ text: /预计剩余 12.*40 tok/ }))
  await view.press({ text: '预览归档' })
  assert.ok(view.find({ text: /归档预览/ }))
  await view.press({ text: '取消工作流' })
  assert.deepEqual(cancellations, ['tok-arch-1'])
  assert.ok(!view.find({ text: /归档预览/ }))
  assert.ok(view.find({ text: /预计剩余 13.*25 tok/ }))
  await view.press({ text: '预览归档' })
  await view.press({ type: 'IconButton', label: '刷新' })
  assert.deepEqual(cancellations, ['tok-arch-1', 'tok-arch-1'])
  assert.ok(!view.find({ text: /归档预览/ }))
  await view.press({ text: '预览归档' })
  assert.equal(archiveTokens.length, 0)
  assert.ok(view.find({ text: /归档预览/ }))

  // 2. Confirm archive -> sends bound previewToken
  await view.press({ text: '确认归档' })
  assert.deepEqual(archiveTokens, ['tok-arch-1'])
  assert.ok(view.find({ text: /已归档 1 项到 Vault/ }))

  // 3. Role projection Dry-Run preview: unassigned bot starts without profile selected, then selecting builder enables preview
  await view.toggle({ type: 'Collapsible', label: /Bot 投影管理/ })
  assert.equal((view.find({ text: '预览投影' })?.props as { disabled?: boolean } | undefined)?.disabled, true)
  await view.select({ label: '角色 Profile 模板' }, 'builder')
  await view.press({ text: '预览投影' })
  assert.equal(projectionTokens.length, 0)
  assert.ok(view.find({ text: /typescript-best-practices（存在同名手工技能）/ }))
  assert.ok(view.find({ text: /legacy-fixture（缺少可信的历史整树指纹/ }))
  assert.deepEqual(targetHandles, ['bot-fixture-builder'])
  assert.ok(JSON.stringify(view.tree()).includes('Builder-Bot (builder · bot-builder-1)'))
  await view.press({ text: '确认投影' })
  assert.deepEqual(projectionTokens, ['tok-proj-1'])

  expiresAt = 1
  await view.press({ text: '预览投影' })
  await view.press({ text: '确认投影' })
  assert.deepEqual(projectionTokens, ['tok-proj-1'])
  assert.ok(view.find({ text: /投影预览已过期/ }))

  // Maintenance confirm clears stale error banner and shows maintenance receipt (auto-expanded via pendingVaultOperations)
  await view.press({ text: '退出事务' })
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
      'groups.overview': () => emptyGroupsFixture,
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
  assert.ok(view.find({ type: 'ListItem', label: 'Healthy Tab 1 Entry' }))
  await view.press({ type: 'ListItem', label: 'Healthy Tab 1 Entry' })
  assert.ok(view.find({ text: 'ctx://demo/item-1' }))
  await view.unmount()

  view = await mount(panel, { host: faultHost, persisted: { plugin: { activeTab: stored('skills', 1) } } })
  assert.ok(view.find({ text: /Skill 盘点加载失败/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
