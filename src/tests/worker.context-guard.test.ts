// Worker v0.7.0 tests: agent.launch.before env guard, non-destructive Claude settings hook install/uninstall, and context health diagnostics.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import activate, {
  applyContextGuardToLaunchEvent,
  applyToolGuardHookAction,
  buildContextHealthSummary,
  detectLowCacheHitBots,
  inspectToolGuardHookState,
  previewToolGuardHookAction,
  readContextGuardPolicy,
  resetActiveGuardPlan,
  scanSessionInflation,
  setContextGuardPolicyAction,
  writeContextGuardPolicy,
  type AgentLaunchBeforeEvent
} from '../worker'
import type { BotTokenMetrics } from '../protocol'
import type { ResolvedNodeRuntime } from '../platform'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetActiveGuardPlan()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeLaunchEvent(overrides: Partial<AgentLaunchBeforeEvent> = {}): AgentLaunchBeforeEvent {
  return {
    agent: 'claude',
    workspaceId: 'ws-1',
    workspaceKind: 'worktree',
    terminalId: 'term-1',
    command: 'claude --model claude-sonnet-4-6',
    env: { ORCA_PANE_KEY: 'pane-keep', EXISTING_VAR: 'keep' },
    ...overrides
  }
}

const FAKE_NODE_RUNTIME: ResolvedNodeRuntime = {
  executablePath: '/opt/node24/bin/node',
  version: '24.10.0',
  meetsRequirement: true,
  runtimeKind: 'node',
  source: 'execPath',
  issueReason: null
}

test('agent.launch.before injects balanced/aggressive env for claude, protects 200k models, triggers auto-compact only on 1M/deepseek, and never touches ORCA_*', () => {
  const root = makeTempDir('bch-guard-launch-')
  const policyPath = path.join(root, 'context-guard-policy.json')
  const claudeSettingsPath = path.join(root, 'claude-settings.json')
  fs.writeFileSync(claudeSettingsPath, JSON.stringify({ model: 'claude-sonnet-4-6' }), 'utf8')

  const opts = { policyPath, claudeSettingsPath }

  // 1. Default balanced preset on 200k model: injects BASH & MCP limits, MUST NOT inject CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  const sonnetEv = applyContextGuardToLaunchEvent(makeLaunchEvent(), opts)
  assert.equal(sonnetEv.env.BASH_MAX_OUTPUT_LENGTH, '12000')
  assert.equal(sonnetEv.env.MAX_MCP_OUTPUT_TOKENS, '6000')
  assert.equal(sonnetEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)
  assert.equal(sonnetEv.env.ORCA_PANE_KEY, 'pane-keep')
  assert.equal(sonnetEv.env.EXISTING_VAR, 'keep')

  // 2. Large-window model in command (--model deepseek-v4.1-flash / 1m / 1000k): injects CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=35
  for (const cmd of [
    'claude --model deepseek-v4.1-flash',
    'claude --model=claude-opus-4-6[1m]',
    'claude --model custom-1000k-preview'
  ]) {
    const bigEv = applyContextGuardToLaunchEvent(makeLaunchEvent({ command: cmd }), opts)
    assert.equal(bigEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '35', cmd)
  }

  // 3. Large-window model in ~/.claude/settings.json when command omits --model
  fs.writeFileSync(claudeSettingsPath, JSON.stringify({ model: 'deepseek-v4.1-flash' }), 'utf8')
  const fromSettingsEv = applyContextGuardToLaunchEvent(makeLaunchEvent({ command: 'claude' }), opts)
  assert.equal(fromSettingsEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '35')

  // 4. Aggressive preset lowers thresholds to 8000 / 4000 / 28% and writes 0600 policy file
  writeContextGuardPolicy({ preset: 'aggressive' }, opts)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(policyPath).mode & 0o777, 0o600)
  }
  assert.equal(readContextGuardPolicy(opts).preset, 'aggressive')
  const aggEv = applyContextGuardToLaunchEvent(makeLaunchEvent({ command: 'claude' }), opts)
  assert.equal(aggEv.env.BASH_MAX_OUTPUT_LENGTH, '8000')
  assert.equal(aggEv.env.MAX_MCP_OUTPUT_TOKENS, '4000')
  assert.equal(aggEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '28')

  // 5. applyAutoCompactToAllModels=true applies to 200k models as well
  writeContextGuardPolicy({ preset: 'balanced', applyAutoCompactToAllModels: true }, opts)
  const forcedEv = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: 'claude --model claude-sonnet-4-6' }),
    opts
  )
  assert.equal(forcedEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '35')

  // 6. Off preset and non-claude agents inject zero env vars
  writeContextGuardPolicy({ preset: 'off' }, opts)
  const offEv = applyContextGuardToLaunchEvent(makeLaunchEvent({ command: 'claude --model deepseek' }), opts)
  assert.deepEqual(offEv.env, { ORCA_PANE_KEY: 'pane-keep', EXISTING_VAR: 'keep' })

  writeContextGuardPolicy({ preset: 'balanced' }, opts)
  const codexEv = applyContextGuardToLaunchEvent(makeLaunchEvent({ agent: 'codex', command: 'codex' }), opts)
  assert.deepEqual(codexEv.env, { ORCA_PANE_KEY: 'pane-keep', EXISTING_VAR: 'keep' })
})

test('activate registers agent.launch.before hook and guard.* RPC handlers cleanly', async () => {
  const registeredRpc = new Set<string>()
  type LaunchHookFn = (
    event: AgentLaunchBeforeEvent,
    next: (e?: AgentLaunchBeforeEvent) => unknown
  ) => unknown
  const captured: { launchHandler: LaunchHookFn | null } = { launchHandler: null }

  const fakeOrca = {
    panels: {
      handle(name: string) {
        registeredRpc.add(name)
        return { dispose() {} }
      }
    },
    hooks: {
      on(event: string, handler: LaunchHookFn) {
        if (event === 'agent.launch.before') captured.launchHandler = handler
        return { dispose() {} }
      }
    }
  }

  activate(fakeOrca as unknown as Parameters<typeof activate>[0])
  assert.ok(registeredRpc.has('guard.status'))
  assert.ok(registeredRpc.has('guard.setPolicy'))
  assert.ok(registeredRpc.has('guard.previewHook'))
  assert.ok(registeredRpc.has('guard.applyHook'))
  assert.ok(captured.launchHandler)

  let forwarded: AgentLaunchBeforeEvent | undefined
  captured.launchHandler(makeLaunchEvent({ agent: 'codex' }), (ev) => {
    forwarded = ev
    return { ok: true }
  })
  assert.equal(forwarded?.agent, 'codex')
})

test('non-destructive PostToolUse install/uninstall backs up 0600, deploys 0755 script, and preserves all Orca hooks & settings', () => {
  const root = makeTempDir('bch-guard-install-')
  const policyPath = path.join(root, 'policy.json')
  const claudeSettingsPath = path.join(root, 'settings.json')
  const deployedScriptPath = path.join(root, 'bin', 'tool-output-guard.mjs')
  const backupDir = path.join(root, 'backups')
  const toolLogsDir = path.join(root, 'tool-logs')

  const originalSettings = {
    model: 'claude-sonnet-4-6',
    theme: 'dark',
    statusLine: { type: 'command', command: 'orca-statusline' },
    env: { ANTHROPIC_BASE_URL: 'https://example.invalid', CUSTOM_KEEP: '1' },
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/orca/pre-hook.sh' }] }],
      PermissionRequest: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/orca/perm-hook.sh' }] }],
      PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/opt/orca/post-hook.sh' }] }]
    }
  }
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(originalSettings, null, 2), 'utf8')

  const opts = {
    policyPath,
    claudeSettingsPath,
    deployedScriptPath,
    backupDir,
    toolLogsDir,
    nodeRuntime: FAKE_NODE_RUNTIME,
    now: () => 1_800_000_000_000
  }

  // Initial state: not installed
  const before = inspectToolGuardHookState(opts)
  assert.equal(before.installed, false)
  assert.equal(before.hookEntryCount, 0)
  assert.equal(before.settingsLabel, '~/.claude/settings.json')

  // Preview install -> valid planToken
  const installPreview = previewToolGuardHookAction({ action: 'install' }, opts)
  assert.equal(installPreview.dryRun, true)
  assert.equal(installPreview.alreadyInTargetState, false)
  assert.ok(installPreview.planToken)
  assert.deepEqual(installPreview.preservedHookEvents, ['PermissionRequest', 'PostToolUse', 'PreToolUse'])

  // Apply install -> 0600 backup created, 0755 script deployed, settings merged non-destructively
  const installRes = applyToolGuardHookAction({ planToken: installPreview.planToken! }, opts)
  assert.equal(installRes.status, 'applied')
  assert.equal(installRes.backupCreated, true)
  assert.equal(installRes.scriptDeployed, true)
  assert.equal(installRes.hookInstalled, true)

  const backupsAfterInstall = fs.readdirSync(backupDir)
  assert.equal(backupsAfterInstall.length, 1)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(backupDir, backupsAfterInstall[0])).mode & 0o777, 0o600)
    assert.equal(fs.statSync(deployedScriptPath).mode & 0o777, 0o755)
  }

  const afterInstallSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'))
  assert.equal(afterInstallSettings.model, originalSettings.model)
  assert.equal(afterInstallSettings.theme, originalSettings.theme)
  assert.deepEqual(afterInstallSettings.statusLine, originalSettings.statusLine)
  assert.deepEqual(afterInstallSettings.env, originalSettings.env)
  assert.deepEqual(afterInstallSettings.hooks.PreToolUse, originalSettings.hooks.PreToolUse)
  assert.deepEqual(afterInstallSettings.hooks.PermissionRequest, originalSettings.hooks.PermissionRequest)
  assert.equal(afterInstallSettings.hooks.PostToolUse.length, 2)
  assert.deepEqual(afterInstallSettings.hooks.PostToolUse[0], originalSettings.hooks.PostToolUse[0])
  assert.equal(afterInstallSettings.hooks.PostToolUse[1].matcher, 'Bash')
  assert.match(afterInstallSettings.hooks.PostToolUse[1].hooks[0].command, /tool-output-guard\.mjs/)

  // Re-preview install -> alreadyInTargetState=true
  const idempotentPreview = previewToolGuardHookAction({ action: 'install' }, opts)
  assert.equal(idempotentPreview.alreadyInTargetState, true)
  assert.equal(idempotentPreview.planToken, null)

  // Concurrent settings mutation between preview and apply is rejected with PREVIEW_STALE contract
  const conflictPreview = previewToolGuardHookAction({ action: 'uninstall' }, opts)
  assert.ok(conflictPreview.planToken)
  fs.writeFileSync(
    claudeSettingsPath,
    JSON.stringify({ ...afterInstallSettings, theme: 'light' }, null, 2),
    'utf8'
  )
  assert.throws(
    () => applyToolGuardHookAction({ planToken: conflictPreview.planToken! }, opts),
    (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return e?.code === 'conflict' && Boolean(e?.message?.startsWith('PREVIEW_STALE:'))
    }
  )

  // Clean uninstall removes ONLY tool-output-guard.mjs and keeps Orca PostToolUse hook & all settings intact
  const uninstallPreview = previewToolGuardHookAction({ action: 'uninstall' }, opts)
  assert.ok(uninstallPreview.planToken)
  const uninstallRes = applyToolGuardHookAction({ planToken: uninstallPreview.planToken! }, opts)
  assert.equal(uninstallRes.hookInstalled, false)
  const afterUninstallSettings = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'))
  assert.equal(afterUninstallSettings.theme, 'light')
  assert.deepEqual(afterUninstallSettings.env, originalSettings.env)
  assert.deepEqual(afterUninstallSettings.statusLine, originalSettings.statusLine)
  assert.deepEqual(afterUninstallSettings.hooks.PreToolUse, originalSettings.hooks.PreToolUse)
  assert.deepEqual(afterUninstallSettings.hooks.PostToolUse, originalSettings.hooks.PostToolUse)

  // setContextGuardPolicyAction updates status cleanly
  const status = setContextGuardPolicyAction({ preset: 'aggressive' }, opts)
  assert.equal(status.policy.preset, 'aggressive')
  assert.equal(status.policy.bashMaxOutputChars, 8000)
})

test('context-health detects <80% low cache hit bots and >250k / >500k session inflation without leaking host paths', () => {
  const root = makeTempDir('bch-ctx-health-')
  const orcaDir = path.join(root, 'orca')
  const policyPath = path.join(root, 'policy.json')
  const claudeSettingsPath = path.join(root, 'settings.json')
  const toolLogsDir = path.join(root, 'tool-logs')
  fs.mkdirSync(orcaDir, { recursive: true })
  fs.mkdirSync(toolLogsDir, { recursive: true })
  fs.writeFileSync(path.join(toolLogsDir, '1.log'), 'x'.repeat(2048), 'utf8')

  const claudeUsage = {
    processedFiles: [
      {
        path: '/private/user/path/session.jsonl',
        mtimeMs: 1_800_000_000_000,
        parseResumeState: {
          projections: [
            { sessionId: 'sess-500k' },
            { sessionId: 'sess-300k' },
            { sessionId: 'sess-normal' }
          ],
          ownedTokenMaxima: [
            [200_000, 1_000, 350_000, 0, 0, 0], // 550k (>500k & >250k)
            [80_000, 500, 220_000, 0, 0, 1],    // 300k (>250k)
            [20_000, 400, 100_000, 0, 0, 2]     // 120k (normal)
          ]
        }
      }
    ],
    sessions: []
  }
  fs.writeFileSync(path.join(orcaDir, 'orca-claude-usage.json'), JSON.stringify(claudeUsage), 'utf8')

  const botMetrics: BotTokenMetrics[] = [
    {
      botId: 'bot-deepseek',
      botName: 'deepseek',
      runtime: 'claude',
      groupIds: ['g1'],
      groupNames: ['Core'],
      confidence: 'exact_session',
      tokenDataAvailable: true,
      blindSpotReason: null,
      sessionCount: 2,
      matchedSessions: 2,
      turnCount: 300,
      stepCount: null,
      breakdown: {
        inputTokens: 350_000_000,
        outputTokens: 4_000_000,
        cacheReadTokens: 700_000_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_054_000_000,
        costUsd: null
      },
      lastActivityAt: 1_800_000_000_000,
      snapshotAt: 1_800_000_000_000
    },
    {
      botId: 'bot-healthy',
      botName: 'builder',
      runtime: 'claude',
      groupIds: ['g1'],
      groupNames: ['Core'],
      confidence: 'exact_session',
      tokenDataAvailable: true,
      blindSpotReason: null,
      sessionCount: 1,
      matchedSessions: 1,
      turnCount: 120,
      stepCount: null,
      breakdown: {
        inputTokens: 10_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 390_000_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 401_000_000,
        costUsd: null
      },
      lastActivityAt: 1_800_000_000_000,
      snapshotAt: 1_800_000_000_000
    },
    {
      botId: 'bot-tiny',
      botName: 'tiny-warmup',
      runtime: 'claude',
      groupIds: [],
      groupNames: [],
      confidence: 'exact_session',
      tokenDataAvailable: true,
      blindSpotReason: null,
      sessionCount: 1,
      matchedSessions: 1,
      turnCount: 2,
      stepCount: null,
      breakdown: {
        inputTokens: 4_000,
        outputTokens: 500,
        cacheReadTokens: 1_000,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 5_500,
        costUsd: null
      },
      lastActivityAt: 1_800_000_000_000,
      snapshotAt: 1_800_000_000_000
    }
  ]

  const lowCache = detectLowCacheHitBots(botMetrics)
  assert.equal(lowCache.length, 1)
  assert.equal(lowCache[0].botName, 'deepseek')
  assert.ok(lowCache[0].cacheReadRatio < 0.8)

  const inflation = scanSessionInflation(orcaDir)
  assert.equal(inflation.scannedSessions, 3)
  assert.equal(inflation.over250kCount, 2)
  assert.equal(inflation.over500kCount, 1)
  assert.equal(inflation.maxPeakTokens, 550_000)

  const summary = buildContextHealthSummary({
    orcaAppDataDir: orcaDir,
    botMetrics,
    guardOptions: { policyPath, claudeSettingsPath, toolLogsDir, nodeRuntime: FAKE_NODE_RUNTIME }
  })
  assert.equal(summary.lowCacheHitBots.length, 1)
  assert.equal(summary.inflation.over500kCount, 1)
  assert.equal(summary.guardStatus.toolLogs.fileCount, 1)
  assert.equal(summary.guardStatus.toolLogs.totalBytes, 2048)
  assert.ok(!JSON.stringify(summary).includes('/private/user/path'))
  assert.ok(!JSON.stringify(summary).includes(root))
})

test('Stage 2 B1 & NB3: respects event.env model/CLAUDE_CONFIG_DIR, last --model before -p/--, preserves user env, and penetrates proxy alias', () => {
  const root = makeTempDir('bch-stage2-b1-')
  const policyPath = path.join(root, 'policy.json')
  const globalSettingsPath = path.join(root, 'global-settings.json')
  const isolatedConfigDir = path.join(root, 'isolated-claude')
  fs.mkdirSync(isolatedConfigDir, { recursive: true })

  // Global settings defaults to deepseek (1M window), isolated config defaults to 200k sonnet
  fs.writeFileSync(globalSettingsPath, JSON.stringify({ model: 'deepseek-v4.1-flash' }), 'utf8')
  fs.writeFileSync(path.join(isolatedConfigDir, 'settings.json'), JSON.stringify({ model: 'claude-sonnet-4-6' }), 'utf8')
  const opts = { policyPath, claudeSettingsPath: globalSettingsPath }

  // 1. event.env.ANTHROPIC_MODEL=claude-sonnet-4-6 overrides global settings deepseek -> 200k protected
  const envOverride = applyContextGuardToLaunchEvent(
    makeLaunchEvent({
      command: 'claude',
      env: { ORCA_PANE_KEY: 'pane-1', ANTHROPIC_MODEL: 'claude-sonnet-4-6' }
    }),
    opts
  )
  assert.equal(envOverride.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)

  // 2. event.env.CLAUDE_CONFIG_DIR points to 200k isolated settings -> 200k protected
  const configDirEv = applyContextGuardToLaunchEvent(
    makeLaunchEvent({
      command: 'claude',
      env: { ORCA_PANE_KEY: 'pane-1', CLAUDE_CONFIG_DIR: isolatedConfigDir }
    }),
    opts
  )
  assert.equal(configDirEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)

  // 3. Prompt text containing `-m 'fix deepseek'` or `-- --model deepseek` MUST NOT trigger 1M auto-compact
  const sonnetSettingsPath = path.join(isolatedConfigDir, 'settings.json')
  const promptWithM = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: `claude -p "git commit -m 'fix deepseek crash'"` }),
    { policyPath, claudeSettingsPath: sonnetSettingsPath }
  )
  assert.equal(promptWithM.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)

  const afterDoubleDash = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: 'claude -- --model deepseek-v4.1-flash' }),
    { policyPath, claudeSettingsPath: sonnetSettingsPath }
  )
  assert.equal(afterDoubleDash.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)

  // 4. Repeated --model takes the LAST occurrence before -p/--
  const lastWinsSonnet = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: 'claude --model deepseek-v4.1-flash --model claude-sonnet-4-6' }),
    opts
  )
  assert.equal(lastWinsSonnet.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, undefined)

  const lastWinsDeepseek = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: 'claude --model claude-sonnet-4-6 --model deepseek-v4.1-flash' }),
    { policyPath, claudeSettingsPath: sonnetSettingsPath }
  )
  assert.equal(lastWinsDeepseek.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '35')

  // 5. NB3: Never overwrite explicit user/upstream BASH_MAX_OUTPUT_LENGTH / MAX_MCP_OUTPUT_TOKENS / CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  const preservedUserEnv = applyContextGuardToLaunchEvent(
    makeLaunchEvent({
      command: 'claude --model deepseek-v4.1-flash',
      env: {
        ORCA_PANE_KEY: 'pane-1',
        BASH_MAX_OUTPUT_LENGTH: '50000',
        MAX_MCP_OUTPUT_TOKENS: '16000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80'
      }
    }),
    opts
  )
  assert.equal(preservedUserEnv.env.BASH_MAX_OUTPUT_LENGTH, '50000')
  assert.equal(preservedUserEnv.env.MAX_MCP_OUTPUT_TOKENS, '16000')
  assert.equal(preservedUserEnv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '80')

  // 6. NB3: Proxy alias penetration (model: "sonnet" + env.ANTHROPIC_DEFAULT_SONNET_MODEL: "deepseek-v4.1-flash")
  const proxySettingsPath = path.join(root, 'proxy-settings.json')
  fs.writeFileSync(
    proxySettingsPath,
    JSON.stringify({
      model: 'sonnet',
      env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4.1-flash' }
    }),
    'utf8'
  )
  const proxyEv = applyContextGuardToLaunchEvent(
    makeLaunchEvent({ command: 'claude' }),
    { policyPath, claudeSettingsPath: proxySettingsPath }
  )
  assert.equal(proxyEv.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, '35')
})

test('Stage 2 B3, NB5 & NB6: rejects symlink backupDir/parent dirs, detects Node path change for refresh, and enforces claudeDoc.sessions deadline', () => {
  const root = makeTempDir('bch-stage2-b3-')
  const policyPath = path.join(root, 'policy.json')
  const claudeSettingsPath = path.join(root, 'settings.json')
  const deployedScriptPath = path.join(root, 'bin', 'tool-output-guard.mjs')
  const outsideTarget = path.join(root, 'outside-target')
  const symlinkBackupDir = path.join(root, 'backup-symlink')
  fs.mkdirSync(outsideTarget, { recursive: true })
  fs.symlinkSync(outsideTarget, symlinkBackupDir)
  fs.writeFileSync(claudeSettingsPath, JSON.stringify({ theme: 'dark' }), 'utf8')

  const baseOpts = {
    policyPath,
    claudeSettingsPath,
    deployedScriptPath,
    backupDir: symlinkBackupDir,
    nodeRuntime: FAKE_NODE_RUNTIME,
    now: () => 1_800_000_000_000
  }

  // 1. B3: Symlink backupDir MUST be rejected with ZERO files written into outsideTarget
  const symPrev = previewToolGuardHookAction({ action: 'install' }, baseOpts)
  assert.ok(symPrev.planToken)
  assert.throws(() => applyToolGuardHookAction({ planToken: symPrev.planToken! }, baseOpts))
  assert.deepEqual(fs.readdirSync(outsideTarget), [])

  // 2. B3: Replayed / expired token throws PREVIEW_STALE contract
  assert.throws(
    () => applyToolGuardHookAction({ planToken: symPrev.planToken! }, baseOpts),
    (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return e?.code === 'conflict' && Boolean(e?.message?.startsWith('PREVIEW_STALE:'))
    }
  )

  // 3. NB6: Changing Node runtime path causes commandUpToDate=false & alreadyInTargetState=false so user can refresh
  const realBackupDir = path.join(root, 'real-backups')
  const installOpts = { ...baseOpts, backupDir: realBackupDir }
  const p1 = previewToolGuardHookAction({ action: 'install' }, installOpts)
  assert.ok(p1.planToken)
  applyToolGuardHookAction({ planToken: p1.planToken! }, installOpts)
  assert.equal(inspectToolGuardHookState(installOpts).commandUpToDate, true)

  const upgradedNodeRuntime: ResolvedNodeRuntime = {
    ...FAKE_NODE_RUNTIME,
    executablePath: '/opt/node24-upgraded/bin/node'
  }
  const upgradedOpts = { ...installOpts, nodeRuntime: upgradedNodeRuntime }
  assert.equal(inspectToolGuardHookState(upgradedOpts).commandUpToDate, false)
  const refreshPrev = previewToolGuardHookAction({ action: 'install' }, upgradedOpts)
  assert.equal(refreshPrev.alreadyInTargetState, false)
  assert.ok(refreshPrev.planToken)
  applyToolGuardHookAction({ planToken: refreshPrev.planToken! }, upgradedOpts)
  assert.equal(inspectToolGuardHookState(upgradedOpts).commandUpToDate, true)

  // 4. NB5: claudeDoc.sessions loop honors deadline budget
  const orcaDir = path.join(root, 'orca-budget')
  fs.mkdirSync(orcaDir, { recursive: true })
  fs.writeFileSync(
    path.join(orcaDir, 'orca-claude-usage.json'),
    JSON.stringify({
      processedFiles: [],
      sessions: Array.from({ length: 50 }, (_, i) => ({
        sessionId: `s-${i}`,
        turnCount: 1,
        totalInputTokens: 300_000,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0
      }))
    }),
    'utf8'
  )
  const budgeted = scanSessionInflation(orcaDir, { budgetMs: -1 })
  assert.equal(budgeted.truncated, true)
  assert.equal(budgeted.scannedSessions, 0)
})
