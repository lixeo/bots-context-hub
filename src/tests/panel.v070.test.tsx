// Panel v0.7.0 tests: Context Guard preset switching, PostToolUse hook preview/install/uninstall,
// low cache hit (<80%) & >500k inflation alerts, and 280px narrow-sidebar zero-Card zero-prose contract.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  ContextGuardPreset,
  ContextGuardStatus,
  InflationMetricBasis,
  ToolGuardHookPreview,
  UsageMetrics
} from '../protocol'
import { emptyGroupsFixture, emptySkillsFixture, makeDetail, usageFixture } from './panel-helpers'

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
  if (visibleOnly && rec.type === 'Collapsible' && rec.props?.open !== true) return out
  const nextTab = rec.type === 'Tabs' && typeof rec.props?.value === 'string' ? rec.props.value : activeTabVal
  if (visibleOnly && rec.type === 'Tab' && nextTab && rec.props?.value !== nextTab) return out
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) collectNodes(child, out, visibleOnly, nextTab)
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

test('v0.7.0 MetricsTab: guard preset switch, PostToolUse hook preview/install/uninstall, low-cache & >500k alerts, and 280px discipline', async () => {
  let preset: ContextGuardPreset = 'balanced'
  let inflationBasis: InflationMetricBasis = 'turn_peak'
  let hookInstalled = false
  let showAnomalies = false

  const makeGuardStatus = (): ContextGuardStatus => ({
    policy: {
      preset,
      bashMaxOutputChars: preset === 'balanced' ? 12000 : preset === 'aggressive' ? 8000 : 0,
      maxMcpOutputTokens: preset === 'balanced' ? 6000 : preset === 'aggressive' ? 4000 : 0,
      largeWindowAutoCompactPct: preset === 'balanced' ? 35 : preset === 'aggressive' ? 28 : 0,
      applyAutoCompactToAllModels: false,
      updatedAt: 1_800_000_000_000
    },
    hook: {
      installed: hookInstalled,
      scriptDeployed: hookInstalled,
      scriptUpToDate: hookInstalled,
      hookEntryCount: hookInstalled ? 1 : 0,
      settingsExists: true,
      settingsLabel: '~/.claude/settings.json',
      scriptLabel: '~/.orca/context-hub/bin/tool-output-guard.mjs',
      nodeMeetsRequirement: true,
      issue: null
    },
    toolLogs: { fileCount: 2, totalBytes: 24576 },
    refreshedAt: 1_800_000_000_000
  })

  const buildUsage = (): UsageMetrics => ({
    ...usageFixture,
    claude: { ...usageFixture.claude, available: true, freshnessStatus: 'fresh', totalTokens: 500_000, cacheReadRatio: 0.9 },
    codex: { ...usageFixture.codex, available: true, freshnessStatus: 'fresh', totalTokens: 500_000, cacheReadRatio: 0.96 },
    l3: { status: 'ok', days: [], totalChars: 5000, savedChars: 4200, missingAuthors: 0, authors: [], ssots: [] },
    attributionWarnings: [],
    contextHealth: {
      lowCacheThreshold: 0.8,
      lowCacheHitBots: showAnomalies
        ? [
            {
              botId: 'bot-ds',
              botName: 'deepseek',
              runtime: 'claude',
              cacheReadRatio: 0.67,
              turnCount: 3171,
              uncachedInputTokens: 375_400_000,
              totalTokens: 1_100_000_000
            }
          ]
        : [],
      inflation: {
        metricBasis: inflationBasis,
        scannedSessions: 6,
        over250kCount: showAnomalies ? 5 : 0,
        over500kCount: showAnomalies ? 4 : 0,
        maxPeakTokens: showAnomalies ? 752_973 : 160_000,
        truncated: false
      },
      cacheCollapseDays: showAnomalies
        ? [{
            day: '2026-12-15',
            turnCount: 2555,
            zeroCacheReadTurnCount: 806,
            cacheReadRatio: 0.591,
            zeroCacheReadRatio: 0.315,
            cacheReadTokens: 3_000_000,
            cacheWriteTokens: 0
          }]
        : [],
      guardStatus: makeGuardStatus(),
      refreshedAt: 1_800_000_000_000
    }
  })

  const compliance: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 0,
    activeBots: 0,
    compliantBots: 0,
    bots: [],
    nodeVersion: '24.10.0',
    nodeMeetsRequirement: true,
    serverScriptReadable: true,
    workerCliReadable: true,
    canGenerateRegisterCommand: true,
    canGenerateWorkerCliCommand: true,
    commandShellKind: 'posix',
    refreshedAt: 1_800_000_000_000
  }

  let appliedTokens: string[] = []
  let failNextApply = false
  const host = mockHost({
    requests: {
      'groups.overview': () => emptyGroupsFixture,
      'hub.overview': () => ({
        dbPath: 'hub.sqlite',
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
        refreshedAt: 1_800_000_000_000
      }),
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => buildUsage(),
      'compliance.audit': () => compliance,
      'skills.inventory': () => emptySkillsFixture,
      'skills.invalidatePreview': () => ({ invalidated: true }),
      'guard.status': () => makeGuardStatus(),
      'guard.setPolicy': (input: { preset: ContextGuardPreset }) => {
        preset = input.preset
        return makeGuardStatus()
      },
      'guard.previewHook': (input: { action: 'install' | 'uninstall' }): ToolGuardHookPreview => ({
        dryRun: true,
        action: input.action,
        planToken: `tok-${input.action}`,
        expiresAt: 1_900_000_000_000,
        alreadyInTargetState: false,
        settingsLabel: '~/.claude/settings.json',
        scriptLabel: '~/.orca/context-hub/bin/tool-output-guard.mjs',
        willCreateBackup: true,
        willDeployScript: input.action === 'install',
        preservedHookEvents: ['PreToolUse', 'PostToolUse'],
        changes: [input.action === 'install' ? '合并 Bash PostToolUse 裁剪项' : '仅移除 tool-output-guard.mjs 项'],
        warning: null
      }),
      'guard.applyHook': (input: { planToken: string }) => {
        if (failNextApply) {
          failNextApply = false
          const err = new Error('PREVIEW_STALE: Claude settings.json 在预览后发生变化，已中止写入，请重新预览。') as Error & {
            code: string
          }
          err.code = 'conflict'
          throw err
        }
        appliedTokens.push(input.planToken)
        const action = input.planToken === 'tok-install' ? 'install' : 'uninstall'
        hookInstalled = action === 'install'
        return {
          dryRun: false,
          action,
          status: 'applied',
          backupCreated: true,
          scriptDeployed: action === 'install',
          hookInstalled,
          message: action === 'install' ? '已安装裁剪钩子' : '已移除裁剪钩子'
        }
      }
    }
  })

  view = await mount(panel, { host })
  await view.select({ label: 'Context Hub 视图' }, 'metrics')

  // 1. 280px narrow-sidebar visual contract on healthy first screen
  const visibleNodes = collectNodes(view.tree(), [], true)
  assert.equal(visibleNodes.filter((n) => n.type === 'Card').length, 0)
  assert.equal(visibleNodes.filter((n) => n.type === 'Collapsible' && n.props?.open === true).length, 0)
  for (const badge of visibleNodes.filter((n) => n.type === 'Badge')) {
    assert.ok(textContent(badge).length <= 6, `Badge too long: ${textContent(badge)}`)
  }
  for (const btn of visibleNodes.filter((n) => n.type === 'Button')) {
    assert.ok(textContent(btn).length <= 6, `Button too long: ${textContent(btn)}`)
  }
  for (const txt of visibleNodes.filter((n) => n.type === 'Text')) {
    assert.ok(textContent(txt).length <= 72, `First-screen text too long: ${textContent(txt)}`)
  }

  assert.ok(view.find({ type: 'Text', text: '上下文护栏' }))
  assert.ok(view.find({ type: 'Badge', text: '均衡' }))
  assert.ok(view.find({ type: 'Badge', text: '未装' }))

  // 2. Switch preset: 均衡 -> 强力 -> 关闭
  await view.press({ type: 'Button', text: '强力' })
  assert.ok(view.find({ type: 'Badge', text: '强力' }))
  await view.press({ type: 'Button', text: '关闭' })
  assert.ok(view.find({ type: 'Badge', text: '已关' }))

  // 3. Preview & install PostToolUse hook (controlled Collapsible + manual collapse + confirm)
  await view.press({ type: 'Button', text: '装钩子' })
  assert.ok(view.find({ type: 'Button', text: '确认' }))
  await view.toggle({ type: 'Collapsible', label: /安装预览/ })
  assert.equal(view.find({ type: 'Button', text: '确认' }), null)
  await view.press({ type: 'Button', text: '装钩子' })
  assert.ok(view.find({ type: 'Button', text: '确认' }))
  await view.press({ type: 'Button', text: '确认' })
  assert.ok(view.find({ type: 'Badge', text: '已装' }))
  assert.ok(view.find({ type: 'Button', text: '卸钩子' }))

  // 4. Preview & uninstall PostToolUse hook, plus NB4: PREVIEW_STALE failure immediately clears stale preview UI
  await view.press({ type: 'Button', text: '卸钩子' })
  assert.ok(view.find({ type: 'Button', text: '确认' }))
  failNextApply = true
  await view.press({ type: 'Button', text: '确认' })
  assert.equal(view.find({ type: 'Button', text: '确认' }), null, 'Stale preview confirm button must be cleared on failure')
  assert.ok(view.find({ type: 'Callout', text: /护栏操作失败/ }))

  await view.press({ type: 'Button', text: '卸钩子' })
  assert.ok(view.find({ type: 'Button', text: '确认' }))
  await view.press({ type: 'Button', text: '确认' })
  assert.ok(view.find({ type: 'Badge', text: '未装' }))
  assert.deepEqual(appliedTokens, ['tok-install', 'tok-uninstall'])

  // 5. Low cache hit (<80%), cache collapse day & >500k inflation alerts auto-expand 口径与告警 via alertsTriggerKey and allow manual collapse
  assert.equal(view.find({ type: 'Callout', text: /低缓存命中/ }), null)
  inflationBasis = 'session_average'
  showAnomalies = true
  await view.press({ type: 'Button', text: '刷新' })
  assert.ok(view.find({ type: 'Callout', text: /低缓存命中/ }))
  assert.ok(view.find({ type: 'Text', text: /deepseek/ }))
  assert.ok(view.find({ type: 'Callout', text: /缓存坍塌日/ }))
  assert.ok(view.find({ type: 'Text', text: /2026-12-15/ }))
  assert.ok(view.find({ type: 'Callout', text: /会话高膨胀/ }))
  assert.ok(view.find({ type: 'Text', text: /会话均值/ }))
  assert.equal(view.find({ type: 'Text', text: /峰值/ }), null)
  await view.toggle({ type: 'Collapsible', label: /口径与告警/ })
  assert.equal(view.find({ type: 'Callout', text: /低缓存命中/ }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
