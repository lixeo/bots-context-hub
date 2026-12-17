// Panel UX hardening: worker->panel section fallback, Tab 3 duplicate botId keying, Tab 4 legacy recovery confirm guard.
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
        'groups.overview': () => emptyGroupsFixture,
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

    view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 2) } } })

    // 1. End-to-end store.mjs -> worker.ts -> panel.tsx: click entry to expand detail, select section 2, shrink doc in SQLite so real
    // store.getEntry throws Section 2 not found (err.code = SECTION_NOT_FOUND), refresh -> auto-falls back to full doc!
    await view.press({ type: 'ListItem', label: 'Multi-Section Doc' })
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

    await view.press({ type: 'IconButton', label: '刷新' })
    assert.ok(view.find({ text: /All sections collapsed into one/ }))

    // Restore 2 sections, then verify transient error on section 2 still exposes manual "查看全文" button
    const restoreStore = openStore({ dbPath })
    restoreStore.putEntry({
      scope: 'demo',
      key: 'doc',
      title: 'Multi-Section Doc',
      summary: 'Summary',
      content: '# Section One\nAll sections restored.\n## Section Two\nBody 2\n'
    })
    restoreStore.close()
    await view.press({ type: 'IconButton', label: '刷新' })

    forceTransientSectionError = true
    await view.select({ label: '按章节预览' }, '2')
    assert.ok(view.find({ text: /Transient section read error/ }))
    assert.ok(view.find({ text: '查看全文' }))
    forceTransientSectionError = false
    await view.press({ text: '查看全文' })
    assert.ok(view.find({ text: /All sections restored/ }))

    await view.select({ label: 'Context Hub 视图' }, 'metrics')
    assert.ok(view.find({ text: /快照已超过 48 小时/ }))
    await view.toggle({ type: 'Collapsible', label: /^Codex/ })
    assert.ok(view.find({ text: /扫描新鲜，未见近期活动/ }))
    await view.toggle({ type: 'Collapsible', label: 'L3 省流趋势' })
    assert.ok(view.find({ text: /正文 888/ }))

    // Only explicit missing selections can produce commands, even when names collide.
    await view.select({ label: 'Context Hub 视图' }, 'groups')
    await view.toggle({ type: 'Collapsible', label: /未归组与高级运维/ })
    assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    assert.ok(view.find({ text: /其他来源，请人工检查/ }))
    assert.equal(view.find({ text: '选择接入 · other' }), null)
    await view.select({ label: '接入筛选' }, 'mcp')
    assert.equal(view.find({ text: /其他来源，请人工检查/ }), null)
    await view.press({ text: '选择接入 · bot-id-a' })
    assert.equal(commandRequests, 0)
    assert.equal(view.find({ label: 'Worker 只读调用' }), null)
    assert.equal(view.find({ type: 'Button', text: '查看 Worker 命令' }), null)
    await view.toggle({ type: 'Collapsible', label: '子 Worker CLI' })
    await view.press({ text: '查看 Worker 命令' })
    assert.ok(view.find({ label: 'Worker 只读调用' }))
    await view.press({ text: '查看接入命令' })
    const firstCode = view.find({ label: 'orca bot tools add 命令' })
    assert.ok(firstCode && JSON.stringify(firstCode).includes('bot-id-a'))
    assert.ok(!JSON.stringify(firstCode).includes('bot-id-b'))
    await view.press({ text: '选择接入 · bot-id-b' })
    assert.ok(view.find({ text: /增量接入命令 \(2\)/ }))
    assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    await view.press({ text: '查看接入命令' })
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
    await view.press({ text: '查看接入命令' })
    const secondCode = view.find({ label: 'orca bot tools add 命令' })
    assert.ok(secondCode && JSON.stringify(secondCode).includes('bot-id-b'))
    assert.ok(!JSON.stringify(secondCode).includes('bot-id-a'))
    for (const unavailable of ['node', 'server']) {
      nodeReady = unavailable !== 'node'
      serverReady = unavailable !== 'server'
      await view.press({ type: 'IconButton', label: '刷新' })
      assert.equal(view.find({ text: '选择接入 · bot-id-a' }), null)
      assert.equal(view.find({ text: '查看接入命令' }), null)
      assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)
    }
    assert.equal(commandRequests, 4)
    await view.select({ label: '接入筛选' }, 'l1')
    await view.press({ text: '前往 L1 投影 · bot-id-a' })
    assert.ok(view.find({ label: '目标活跃 Bot' }))
    assert.equal(applyProjectionCalls, 0)

    // 3. Tab 4: legacy recovery disables "确认投影" button
    await view.select({ label: 'Context Hub 视图' }, 'skills')
    await view.press({ text: '续做投影' })
    const confirmBtn = view.find({ text: '确认投影' })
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
