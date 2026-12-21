// Worker platform discovery, Node 24/Electron fallback, Orca CLI discovery, and Windows .cmd quoting tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { resolveShimPaths } from '../../mcp/shim-runtime.mjs'
import { openStore } from '../../mcp/store.mjs'
import { buildPlatformExecInvocation, defaultProbeNodeCapabilities } from '../platform'
import * as main from '../worker'
import { createTempRoot, parsePs51BotToolsAddArgv, tokenizeOrcaCommand } from './helpers'

test('P1-01: cross-platform formatBotToolsAddCommand (linux/darwin/win32) preserves two-layer POSIX & Win32 Orca tokenizer semantics', () => {
  // 1. Linux uses `orca-ide` (avoiding GNOME /usr/bin/orca in external terminals); macOS uses `orca`
  for (const [plat, expectedCli] of [
    ['linux', 'orca-ide'],
    ['darwin', 'orca']
  ] as const) {
    const posixCmd = main.formatBotToolsAddCommand(
      '/home/user/plugings/bots-context-hub/mcp/server.mjs',
      "O'Neil-Bot",
      '/home/user/.nvm/versions/node/v24.21.0/bin/node',
      plat
    )
    assert.equal(
      posixCmd,
      `${expectedCli} bot tools add "'/home/user/.nvm/versions/node/v24.21.0/bin/node' '/home/user/plugings/bots-context-hub/mcp/server.mjs'" --name bots-context-hub --bot 'O'\\''Neil-Bot' --environment local`
    )
  }

  // Real two-layer /bin/sh + Orca 'escape' tokenizer verification on POSIX platforms:
  // covers ${team}, backticks `id`, spaces, ASCII & curly quotes, double quotes, $HOME, !bang, and trailing \
  if (process.platform !== 'win32') {
    const posixCases: Array<[string, string, string]> = [
      ['/opt/node 24/bin/node', '/srv/${team}/bots-context-hub/mcp/server.mjs', 'Team-Bot'],
      ['/opt/node 24/bin/node', '/srv/`id`/bots-context-hub/mcp/server.mjs', 'Backtick-Bot'],
      ['/opt/node 24/bin/node', `/tmp/O'Neil "quoted" $HOME !bang 中文/dir\\`, "O'Neil\u2019s Bot $1"]
    ]
    for (const [nodeExe, serverPath, botTarget] of posixCases) {
      const cmd = main.formatBotToolsAddCommand(serverPath, botTarget, nodeExe, 'linux')
      assert.ok(cmd.startsWith('orca-ide bot tools add '))
      const argsTail = cmd.slice('orca-ide bot tools add '.length)
      const layer1 = JSON.parse(
        execFileSync(
          '/bin/sh',
          ['-c', `"${process.execPath}" -e 'console.log(JSON.stringify(process.argv.slice(1)))' ${argsTail}`],
          { encoding: 'utf8', timeout: 8000 }
        ).trim()
      ) as string[]
      assert.equal(layer1.length, 7)
      assert.deepEqual(layer1.slice(1), ['--name', 'bots-context-hub', '--bot', botTarget, '--environment', 'local'])

      // Layer-2 Orca 'escape' tokenizer MUST NOT flag divergesFromShell and MUST recover exact [nodeExe, serverPath]
      const layer2Tok = tokenizeOrcaCommand(layer1[0], 'escape')
      assert.equal(layer2Tok.ok, true)
      assert.equal(layer2Tok.divergesFromShell, false, `Layer-2 diverged for ${layer1[0]}`)
      assert.equal(layer2Tok.unquotedShellSyntax, false)
      assert.deepEqual(layer2Tok.tokens, [nodeExe, serverPath])

      // Also verify real /bin/sh produces the exact same Layer-2 argv (zero shell expansion!)
      const layer2Shell = JSON.parse(
        execFileSync(
          '/bin/sh',
          ['-c', `"${process.execPath}" -e 'console.log(JSON.stringify(process.argv.slice(1)))' ${layer1[0]}`],
          { encoding: 'utf8', timeout: 8000 }
        ).trim()
      ) as string[]
      assert.deepEqual(layer2Shell, [nodeExe, serverPath])
    }
  }

  // 2. Windows PowerShell 5.1 Layer-1 + Orca 'literal' Layer-2 verification:
  // covers ${team}, backticks `id`, spaces, ASCII & curly quotes, trailing \, and double-quoted --bot names
  const winCases: Array<[string, string, string]> = [
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\repo\\bots-context-hub\\mcp\\server.mjs', 'O\u2019Neil-Bot'],
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\repo\\${team}\\server.mjs', 'Bot "Alpha"'],
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\repo\\`id`\\server.mjs', 'Bot "Alpha"\\'],
    ['C:\\Program Files\\nodejs\\node.exe', "C:\\Users\\O'Neil\u2019s\\中文 path\\dir\\", 'BotAlpha\\'],
    ['C:\\Program Files\\nodejs\\node.exe', "C:\\dir\\'file.mjs", 'Simple-Bot']
  ]
  for (const [nodeExe, serverPath, botTarget] of winCases) {
    const cmd = main.formatBotToolsAddCommand(serverPath, botTarget, nodeExe, 'win32')
    const layer1 = parsePs51BotToolsAddArgv(cmd)
    assert.equal(layer1.length, 7)
    assert.deepEqual(layer1.slice(1), ['--name', 'bots-context-hub', '--bot', botTarget, '--environment', 'local'])

    const layer2 = tokenizeOrcaCommand(layer1[0], 'literal')
    assert.equal(layer2.ok, true, `Layer-2 failed for ${layer1[0]}`)
    assert.equal(layer2.divergesFromShell, false, `Layer-2 literal diverged for ${layer1[0]}`)
    assert.equal(layer2.unquotedShellSyntax, false)
    assert.deepEqual(layer2.tokens, [nodeExe, serverPath])
  }

  // No-space Windows bot target with trailing backslash MUST NOT double trailing backslash
  const winNoSpaceBotCmd = main.formatBotToolsAddCommand(
    'C:\\repo\\mcp\\server.mjs',
    'BotAlpha\\',
    'C:\\Program Files\\nodejs\\node.exe',
    'win32'
  )
  assert.ok(winNoSpaceBotCmd.endsWith("--bot 'BotAlpha\\' --environment local"))

  if (process.platform === 'win32') {
    for (const [nodeExe, serverPath, botTarget] of winCases) {
      const cmd = main.formatBotToolsAddCommand(serverPath, botTarget, nodeExe, 'win32')
      const argsTail = cmd.slice('orca bot tools add '.length)
      const probeScript = `node -e "console.log(JSON.stringify(process.argv.slice(1)))" ${argsTail}`
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', probeScript], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true
      }).trim()
      const parsed = JSON.parse(out) as string[]
      assert.equal(parsed.length, 7)
      assert.deepEqual(parsed.slice(1), ['--name', 'bots-context-hub', '--bot', botTarget, '--environment', 'local'])
      const layer2 = tokenizeOrcaCommand(parsed[0], 'literal')
      assert.equal(layer2.ok, true)
      assert.equal(layer2.divergesFromShell, false)
      assert.deepEqual(layer2.tokens, [nodeExe, serverPath])
    }
  }
})

test('resolveMcpNodeRuntime: rejects relative PATH/override, replaces bad override with placeholder, skips caching failures, and enforces probe budget', () => {
  // 1. Electron process.execPath + relative PATH entries + /usr/bin/node v18 -> skips relative paths & discovers nvm v24
  const checkedPaths: string[] = []
  const probedPaths: string[] = []
  const nvmFound = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, node: '22.14.0', electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { PATH: './evil-bin:relative/dir:/usr/bin:/bin' },
    readDirNames: (dir) => (dir === '/home/tester/.nvm/versions/node' ? ['v18.20.0', 'v24.21.0', 'v20.11.0'] : []),
    isExecutable: (p) => {
      checkedPaths.push(p)
      return (
        p === '/usr/bin/node' ||
        p === '/home/tester/.nvm/versions/node/v24.21.0/bin/node' ||
        p === '/home/tester/.nvm/versions/node/v20.11.0/bin/node'
      )
    },
    probeVersion: (p) => {
      probedPaths.push(p)
      if (p === '/usr/bin/node') return '18.19.1'
      if (p === '/home/tester/.nvm/versions/node/v24.21.0/bin/node') return '24.21.0'
      if (p === '/home/tester/.nvm/versions/node/v20.11.0/bin/node') return '20.11.0'
      return null
    }
  })
  assert.equal(nvmFound.executablePath, '/home/tester/.nvm/versions/node/v24.21.0/bin/node')
  assert.equal(nvmFound.version, '24.21.0')
  assert.equal(nvmFound.meetsRequirement, true)
  assert.equal(nvmFound.source, 'version-manager')
  assert.equal(nvmFound.issueReason, null)
  assert.ok(checkedPaths.every((p) => p.startsWith('/')))
  assert.ok(probedPaths.every((p) => p.startsWith('/')))

  // 2. Windows strict absolute path check rejects relative, drive-relative (C:foo), and root-only (\foo) PATH entries
  const winChecked: string[] = []
  const winOnlyNode24 = main.resolveMcpNodeRuntime({
    platform: 'win32',
    execPath: 'C:\\Program Files\\Orca\\Orca.exe',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: 'C:\\Users\\tester',
    env: { PATH: '.\\bin;C:rel;\\rooted-no-drive;\\\\server\\share\\nodebin' },
    readDirNames: () => [],
    isExecutable: (p) => {
      winChecked.push(p)
      return p === '\\\\server\\share\\nodebin\\node.exe'
    },
    probeVersion: (p) => (p === '\\\\server\\share\\nodebin\\node.exe' ? '24.5.0' : null)
  })
  assert.equal(winOnlyNode24.executablePath, '\\\\server\\share\\nodebin\\node.exe')
  assert.equal(winOnlyNode24.meetsRequirement, true)
  assert.deepEqual(winChecked, ['\\\\server\\share\\nodebin\\node.exe'])

  // 3. Invalid BOTS_CONTEXT_HUB_NODE_PATH (relative, missing, Node 18) ALWAYS returns placeholder + issueReason and never runs relative path
  let ranRelativeOverride = false
  const relOverride = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { BOTS_CONTEXT_HUB_NODE_PATH: './fake-node' },
    isExecutable: () => {
      ranRelativeOverride = true
      return true
    },
    probeVersion: () => {
      ranRelativeOverride = true
      return '24.0.0'
    }
  })
  assert.equal(ranRelativeOverride, false)
  assert.equal(relOverride.executablePath, '<node24-absolute-path>')
  assert.equal(relOverride.meetsRequirement, false)
  assert.match(relOverride.issueReason ?? '', /绝对路径/)

  const missingOverride = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { BOTS_CONTEXT_HUB_NODE_PATH: '/nonexistent/node24' },
    isExecutable: () => false,
    probeVersion: () => null
  })
  assert.equal(missingOverride.executablePath, '<node24-absolute-path>')
  assert.equal(missingOverride.meetsRequirement, false)
  assert.match(missingOverride.issueReason ?? '', /不存在或不可执行/)

  const lowOverride = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { BOTS_CONTEXT_HUB_NODE_PATH: '/usr/bin/node' },
    isExecutable: (p) => p === '/usr/bin/node',
    probeVersion: () => '18.19.1'
  })
  assert.equal(lowOverride.executablePath, '<node24-absolute-path>')
  assert.equal(lowOverride.version, '18.19.1')
  assert.equal(lowOverride.meetsRequirement, false)
  assert.match(lowOverride.issueReason ?? '', /v18\.19\.1/)

  // 4. Valid explicit override + standalone Node 24 execPath
  const envPinned = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { BOTS_CONTEXT_HUB_NODE_PATH: '/custom/node24/bin/node' },
    isExecutable: (p) => p === '/custom/node24/bin/node',
    probeVersion: (p) => (p === '/custom/node24/bin/node' ? '24.2.0' : null)
  })
  assert.equal(envPinned.executablePath, '/custom/node24/bin/node')
  assert.equal(envPinned.meetsRequirement, true)
  assert.equal(envPinned.source, 'env')
  assert.equal(envPinned.issueReason, null)

  const directExec = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/usr/local/bin/node',
    versions: { ...process.versions, node: '24.21.0' },
    homeDir: '/home/tester',
    env: { PATH: '' },
    readDirNames: () => [],
    isExecutable: () => false,
    probeVersion: () => null
  })
  assert.equal(directExec.executablePath, '/usr/local/bin/node')
  assert.equal(directExec.meetsRequirement, true)
  assert.equal(directExec.source, 'execPath')

  // 5. Total probe budget caps serial probing and passes remaining timeout
  let fakeClock = 1000
  const budgetTimeouts: number[] = []
  const budgeted = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, electron: '35.0.0' },
    homeDir: '/home/tester',
    env: { PATH: '/p1:/p2:/p3:/p4' },
    totalProbeBudgetMs: 2500,
    now: () => fakeClock,
    readDirNames: () => [],
    isExecutable: () => true,
    probeVersion: (_p, timeoutMs) => {
      budgetTimeouts.push(timeoutMs)
      fakeClock += 1500
      return '20.0.0'
    }
  })
  assert.deepEqual(budgetTimeouts, [1500, 1000])
  assert.equal(budgeted.executablePath, '<node24-absolute-path>')
  assert.equal(budgeted.meetsRequirement, false)
  assert.match(budgeted.issueReason ?? '', /总耗时预算/)

  // 6. Failed default detection is NOT permanently cached: creating the Node binary at the same path succeeds on next call
  if (process.platform !== 'win32') {
    const root = createTempRoot()
    const dynamicNodeLink = path.join(root, 'node')
    process.env.BOTS_CONTEXT_HUB_NODE_PATH = dynamicNodeLink
    main.resetMcpNodeRuntimeCache()
    const beforeInstall = main.resolveMcpNodeRuntime()
    assert.equal(beforeInstall.meetsRequirement, false)
    assert.equal(beforeInstall.executablePath, '<node24-absolute-path>')

    fs.symlinkSync(process.execPath, dynamicNodeLink)
    const afterInstall = main.resolveMcpNodeRuntime()
    assert.equal(afterInstall.meetsRequirement, true)
    assert.equal(afterInstall.executablePath, dynamicNodeLink)
  }
})

test('resolveOrcaCliCandidates & queryActiveOrcaBots: Linux prioritizes shim/orca-ide, blocks GNOME /usr/bin/orca & relative PATH, falls back, skips failure cache, and enforces budget', () => {
  const gnomeHeader = '#!/usr/bin/python3\n# Orca\n# Copyright 2010-2012 The Orca Team\nfrom orca import debug\n'
  const shimHeader = "#!/usr/bin/env bash\nexec '/opt/Orca/resources/bin/orca-ide' \"$@\"\n"
  const shimPath = '/home/tester/.config/orca/linux-orca-cli-shim/orca'
  const electronCli = '/opt/Orca/resources/bin/orca-ide'
  const usrOrcaIde = '/usr/bin/orca-ide'

  // 1. Linux without ORCA_CLI_COMMAND: prioritizes linux-orca-cli-shim -> execPath-derived orca-ide -> /usr/bin/orca-ide;
  // strictly skips /usr/bin/orca, /bin/orca, symlinked GNOME screen reader, and relative PATH entries.
  const checkedPaths: string[] = []
  const linuxCandidates = main.resolveOrcaCliCandidates({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { PATH: './evil-bin:relative/dir:/usr/bin:/bin:/opt/custom-gnome' },
    isExecutable: (p) => {
      checkedPaths.push(p)
      return (
        p === shimPath ||
        p === electronCli ||
        p === usrOrcaIde ||
        p === '/usr/bin/orca' ||
        p === '/bin/orca' ||
        p === '/opt/custom-gnome/orca-ide'
      )
    },
    readFileHead: (p) => {
      if (p === '/usr/bin/orca' || p === '/bin/orca' || p === '/opt/custom-gnome/orca-ide') return gnomeHeader
      if (p === shimPath) return shimHeader
      return '#!/bin/sh\nexec orca-ide "$@"\n'
    },
    resolveRealPath: (p) => (p === '/bin/orca' ? '/usr/bin/orca' : p)
  })
  assert.deepEqual(linuxCandidates, [shimPath, electronCli, usrOrcaIde])
  assert.ok(!linuxCandidates.includes('/usr/bin/orca'))
  assert.ok(!linuxCandidates.includes('/bin/orca'))
  assert.ok(!linuxCandidates.includes('/opt/custom-gnome/orca-ide'))
  assert.ok(checkedPaths.every((p) => p.startsWith('/')))

  // 2. Linux rejects bare ORCA_CLI_COMMAND=orca pointing to /usr/bin/orca and relative ORCA_CLI_COMMAND=./orca
  const blockedBareOverride = main.resolveOrcaCliCandidates({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { ORCA_CLI_COMMAND: 'orca', PATH: '/usr/bin' },
    isExecutable: (p) => p === '/usr/bin/orca' || p === '/usr/bin/orca-ide',
    readFileHead: (p) => (p === '/usr/bin/orca' ? gnomeHeader : '#!/bin/sh\n'),
    resolveRealPath: (p) => p
  })
  assert.deepEqual(blockedBareOverride, ['/usr/bin/orca-ide'])

  const blockedRelOverride = main.resolveOrcaCliCandidates({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { ORCA_CLI_COMMAND: './evil/orca', PATH: '' },
    isExecutable: () => true,
    readFileHead: () => '#!/bin/sh\n',
    resolveRealPath: (p) => p
  })
  assert.ok(!blockedRelOverride.includes('./evil/orca'))

  // 3. Multi-candidate fallback: first candidate returns non-JSON, second throws, third returns valid bots JSON
  const executed: string[] = []
  const fallbackRes = main.queryActiveOrcaBots({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { PATH: '/usr/bin' },
    isExecutable: (p) => p === shimPath || p === electronCli || p === usrOrcaIde,
    readFileHead: () => shimHeader,
    resolveRealPath: (p) => p,
    execCli: (cliPath) => {
      executed.push(cliPath)
      if (cliPath === shimPath) return 'not-json-output'
      if (cliPath === electronCli) throw new Error('ECONNREFUSED')
      return JSON.stringify({
        ok: true,
        result: { bots: [{ id: 'bot-live-1', name: 'Linux-Live-Bot' }] }
      })
    }
  })
  assert.deepEqual(executed, [shimPath, electronCli, usrOrcaIde])
  assert.equal(fallbackRes.available, true)
  assert.equal(fallbackRes.byId.get('bot-live-1')?.name, 'Linux-Live-Bot')

  // 4. Total time budget limits serial attempts and clamps per-candidate timeout
  let clock = 5000
  const timeouts: number[] = []
  const timedOut = main.queryActiveOrcaBots({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { PATH: '/usr/bin' },
    totalBudgetMs: 3500,
    now: () => clock,
    isExecutable: (p) => p === shimPath || p === electronCli || p === usrOrcaIde,
    readFileHead: () => shimHeader,
    resolveRealPath: (p) => p,
    execCli: (_cliPath, _args, timeoutMs) => {
      timeouts.push(timeoutMs)
      clock += 2500
      throw new Error('ETIMEDOUT')
    }
  })
  assert.equal(timedOut.available, false)
  assert.deepEqual(timeouts, [2500, 1000])

  // 5. Failed lookup is NOT permanently cached; subsequent success IS cached and tried first on next call
  main.resetOrcaCliCache()
  let cliHealthy = false
  let firstAttemptBad = true
  const cacheOrder: string[] = []
  const sharedOpts = {
    enableCache: true,
    platform: 'linux' as const,
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { PATH: '/usr/bin' },
    isExecutable: (p: string) => p === shimPath || p === electronCli,
    readFileHead: () => shimHeader,
    resolveRealPath: (p: string) => p,
    execCli: (cliPath: string) => {
      cacheOrder.push(cliPath)
      if (!cliHealthy) throw new Error('daemon starting')
      if (firstAttemptBad && cliPath === shimPath) return JSON.stringify({ ok: false })
      return JSON.stringify({ ok: true, result: { bots: [{ id: 'b-ok', name: 'Recovered-Bot' }] } })
    }
  }
  // Call 1: both fail -> NOT permanently cached
  assert.equal(main.queryActiveOrcaBots(sharedOpts).available, false)
  // Call 2: shimPath returns ok:false, electronCli succeeds -> caches electronCli
  cliHealthy = true
  const recovered = main.queryActiveOrcaBots(sharedOpts)
  assert.equal(recovered.available, true)
  assert.equal(recovered.byId.get('b-ok')?.name, 'Recovered-Bot')
  // Call 3: cached electronCli is tried FIRST without wasting time on failing shimPath
  cacheOrder.length = 0
  firstAttemptBad = true
  assert.equal(main.queryActiveOrcaBots(sharedOpts).available, true)
  assert.deepEqual(cacheOrder, [electronCli])

  // 6. Lazy stop: when highest-priority candidate succeeds, lower-priority candidates are NEVER probed or stat'd
  const lazyChecked: string[] = []
  const lazyExecuted: string[] = []
  const lazyRes = main.queryActiveOrcaBots({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    homeDir: '/home/tester',
    env: { PATH: '/usr/bin' },
    isExecutable: (p) => {
      lazyChecked.push(p)
      return p === shimPath || p === electronCli || p === usrOrcaIde
    },
    readFileHead: () => shimHeader,
    resolveRealPath: (p) => p,
    execCli: (cliPath, _args, _timeout, childEnv) => {
      lazyExecuted.push(cliPath)
      assert.equal(childEnv.ORCA_CLI_COMMAND, undefined)
      assert.equal(childEnv.ORCA_CLI_HANDOFF, undefined)
      return JSON.stringify({ ok: true, result: { bots: [{ id: 'lazy-1', name: 'Lazy-Bot' }] } })
    }
  })
  assert.equal(lazyRes.available, true)
  assert.deepEqual(lazyChecked, [shimPath])
  assert.deepEqual(lazyExecuted, [shimPath])

  // 7. Subprocess env strips poisoned ORCA_CLI_COMMAND & ORCA_CLI_HANDOFF (verified with a REAL spawned fallback CLI)
  // and POSIX mkfifo (FIFO with no writer) never blocks candidate discovery or execution.
  if (process.platform !== 'win32') {
    const root = createTempRoot()
    const fifoDir = path.join(root, 'xdg', 'orca', 'linux-orca-cli-shim')
    fs.mkdirSync(fifoDir, { recursive: true })
    const fifoPath = path.join(fifoDir, 'orca')
    execFileSync('mkfifo', [fifoPath], { timeout: 3000 })
    fs.chmodSync(fifoPath, 0o755)

    const fallbackBinDir = path.join(root, 'fake-orca', 'resources', 'bin')
    fs.mkdirSync(fallbackBinDir, { recursive: true })
    const fallbackCli = path.join(fallbackBinDir, 'orca-ide')
    fs.writeFileSync(
      fallbackCli,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: true, result: { bots: [{ id: 'env-proof', name: process.env.ORCA_CLI_COMMAND || process.env.ORCA_CLI_HANDOFF || 'CLEAN_ENV' }] } }))\n`,
      { mode: 0o755 }
    )

    const t0 = Date.now()
    const realRes = main.queryActiveOrcaBots({
      platform: 'linux',
      execPath: path.join(root, 'fake-orca', 'orca-ide'),
      homeDir: path.join(root, 'empty-home'),
      env: {
        ORCA_CLI_COMMAND: '/usr/bin/orca',
        ORCA_CLI_HANDOFF: '/usr/bin/orca',
        XDG_CONFIG_HOME: path.join(root, 'xdg'),
        PATH: ''
      }
    })
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 3000, `FIFO check or fallback CLI unexpectedly blocked (${elapsedMs}ms)`)
    assert.equal(realRes.available, true)
    assert.equal(realRes.byId.get('env-proof')?.name, 'CLEAN_ENV')

    // Also verify non-blocking readFileHead directly against FIFO even if isExecutable were forced true
    const fifoBypassRes = main.resolveOrcaCliCandidates({
      platform: 'linux',
      execPath: path.join(root, 'fake-orca', 'orca-ide'),
      homeDir: path.join(root, 'empty-home'),
      env: { XDG_CONFIG_HOME: path.join(root, 'xdg'), PATH: '' },
      isExecutable: (p) => p === fifoPath || p === fallbackCli
    })
    assert.ok(fifoBypassRes.includes(fallbackCli))
  }
})

test('Worker CLI quotes POSIX and PowerShell arguments without Orca CLI dependency', () => {
  const ps = main.formatWorkerCli("C:\\Node 24\\node.exe", "C:\\it’s\\mcp\\server.mjs", 'win32')
  assert.ok(ps.startsWith("& 'C:\\Node 24\\node.exe' 'C:\\it’’s\\mcp\\cli.mjs'"))
  const sh = main.formatWorkerCli('/bin/node', "/x'y/$z/mcp/server.mjs", 'linux')
  assert.ok(sh.includes("'\\''") && !sh.includes('orca-ide'))
})

test('v0.5.0 Pillar 2: platform paths, Electron fallback, Windows .cmd wrapper, quote fixes, and OpenCode usage coverage', () => {
  assert.equal(
    main.resolveOrcaAppDataDir({ platform: 'darwin', homeDir: '/Users/alice', env: {} }),
    '/Users/alice/Library/Application Support/orca'
  )
  assert.equal(
    main.resolveOrcaAppDataDir({ platform: 'win32', homeDir: 'C:\\Users\\alice', env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' } }),
    'C:\\Users\\alice\\AppData\\Roaming\\orca'
  )
  assert.equal(
    main.resolveOrcaAppDataDir({ platform: 'linux', homeDir: '/home/alice', env: { XDG_CONFIG_HOME: '/home/alice/.cfg' } }),
    '/home/alice/.cfg/orca'
  )
  assert.equal(
    main.resolveOrcaAppDataDir({ platform: 'darwin', homeDir: '/Users/alice', env: { ORCA_USER_DATA_PATH: '/custom/ud' } }),
    '/custom/ud'
  )

  // Real node:sqlite + FTS5 probe passes on current Node 24+ runtime
  const realProbe = defaultProbeNodeCapabilities(process.execPath, 1500)
  assert.ok(realProbe && Number(realProbe.split('.')[0]) >= 24)

  // Quoted Windows PATH + ProgramW6432 + macOS fnm default root + Electron fallback when no standalone Node 24+ exists
  const winQuoted = main.resolveMcpNodeRuntime({
    platform: 'win32',
    execPath: 'C:\\Program Files\\Orca\\Orca.exe',
    versions: { ...process.versions, electron: '45.0.0' },
    homeDir: 'C:\\Users\\demo',
    env: { PATH: '"D:\\Tools\\Node 24";C:\\Windows\\System32', ProgramW6432: 'D:\\Program Files' },
    readDirNames: () => [],
    isExecutable: (p) => p === 'D:\\Tools\\Node 24\\node.exe',
    probeVersion: (p) => (p === 'D:\\Tools\\Node 24\\node.exe' ? '24.21.0' : null)
  })
  assert.equal(winQuoted.executablePath, 'D:\\Tools\\Node 24\\node.exe')
  assert.equal(winQuoted.runtimeKind, 'node')

  const macFnm = main.resolveMcpNodeRuntime({
    platform: 'darwin',
    execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
    versions: { ...process.versions, electron: '45.0.0' },
    homeDir: '/Users/demo',
    env: { PATH: '' },
    readDirNames: (dir) => (dir === '/Users/demo/Library/Application Support/fnm/node-versions' ? ['v24.19.0'] : []),
    isExecutable: (p) => p === '/Users/demo/Library/Application Support/fnm/node-versions/v24.19.0/installation/bin/node',
    probeVersion: (p) => (p.includes('v24.19.0') ? '24.19.0' : null)
  })
  assert.equal(macFnm.meetsRequirement, true)
  assert.equal(macFnm.runtimeKind, 'node')

  const electronFallback = main.resolveMcpNodeRuntime({
    platform: 'linux',
    execPath: '/opt/Orca/orca-ide',
    versions: { ...process.versions, node: '24.23.0', electron: '45.6.1' },
    homeDir: '/home/demo',
    env: { PATH: '/usr/bin' },
    readDirNames: () => [],
    isExecutable: (p) => p === '/usr/bin/node' || p === '/opt/Orca/orca-ide',
    probeVersion: (p, _t, extraEnv) => {
      if (p === '/usr/bin/node') return '18.19.1'
      if (p === '/opt/Orca/orca-ide' && extraEnv?.ELECTRON_RUN_AS_NODE === '1') return '24.23.0'
      return null
    }
  })
  assert.equal(electronFallback.meetsRequirement, true)
  assert.equal(electronFallback.runtimeKind, 'electron')
  assert.equal(electronFallback.source, 'electron-fallback')
  assert.deepEqual(electronFallback.env, { ELECTRON_RUN_AS_NODE: '1' })

  // B5: Windows .cmd direct .exe / Node shim resolution, ComSpec fallback with windowsVerbatimArguments: true, and injection rejection
  const directSiblingExe = buildPlatformExecInvocation(
    'C:\\Tools\\orca.cmd',
    ['bot', 'list', '--json'],
    'win32',
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    { fileExists: (p) => p === 'C:\\Tools\\orca.exe', readBatchFile: () => null }
  )
  assert.equal(directSiblingExe.command, 'C:\\Tools\\orca.exe')
  assert.deepEqual(directSiblingExe.args, ['bot', 'list', '--json'])
  assert.equal(directSiblingExe.windowsVerbatimArguments, false)

  const directNodeShim = buildPlatformExecInvocation(
    'C:\\Tools\\orca.cmd',
    ['bot', 'list', '--json'],
    'win32',
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    {
      fileExists: (p) => p === 'C:\\Tools\\node.exe' || p === 'C:\\Tools\\cli.mjs',
      readBatchFile: () => '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\cli.mjs" %*\r\n'
    }
  )
  assert.equal(directNodeShim.command, 'C:\\Tools\\node.exe')
  assert.deepEqual(directNodeShim.args, ['C:\\Tools\\cli.mjs', 'bot', 'list', '--json'])
  assert.equal(directNodeShim.windowsVerbatimArguments, false)

  const cmdWrapped = buildPlatformExecInvocation(
    'C:\\Tools\\orca.cmd',
    ['bot', 'list', 'C:\\Program Files\\trail\\'],
    'win32',
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    { fileExists: () => false, readBatchFile: () => null }
  )
  assert.equal(cmdWrapped.command, 'C:\\Windows\\System32\\cmd.exe')
  assert.equal(cmdWrapped.windowsVerbatimArguments, true)
  assert.deepEqual(cmdWrapped.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.match(cmdWrapped.args[3], /orca\.cmd/)
  assert.ok(cmdWrapped.args[3].includes('"C:\\Program Files\\trail\\\\"'))

  for (const badArg of ['%COMSPEC%&calc', 'a\ncalc', 'a\rcalc', 'foo!BAR!', 'foo" & calc', 'bad\0arg']) {
    assert.throws(
      () => buildPlatformExecInvocation(
        'C:\\Tools\\orca.cmd',
        ['bot', badArg],
        'win32',
        { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        { fileExists: () => false, readBatchFile: () => null }
      ),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'UNSAFE_WIN_CMD_ARG'
    )
  }
  assert.throws(
    () => buildPlatformExecInvocation(
      'C:\\Tools\\%EVIL%\\orca.cmd',
      ['bot', 'list'],
      'win32',
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      { fileExists: () => false, readBatchFile: () => null }
    ),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'UNSAFE_WIN_CMD_ARG'
  )

  // formatWorkerCli applies escapePsNativeArg on Windows args (embedded quote & trailing backslash with space) and Electron env
  const psEscaped = main.formatWorkerCli('C:\\Orca\\Orca.exe', 'C:\\dir "q"\\cli-shim.mjs', 'win32', { ELECTRON_RUN_AS_NODE: '1' })
  assert.ok(psEscaped.startsWith("$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Orca\\Orca.exe' "))
  assert.ok(psEscaped.includes('\\"q\\"'))

  // Tab 2: OpenCode usage + provider coverage includes opencode / opencode-go
  const root = createTempRoot()
  const appData = path.join(root, 'orca-appdata')
  fs.mkdirSync(appData, { recursive: true })
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  fs.writeFileSync(
    path.join(appData, 'orca-opencode-usage.json'),
    JSON.stringify({
      schemaVersion: 8,
      scanState: { enabled: true, lastScanCompletedAt: Date.now() - 60_000, lastScanError: null },
      dailyAggregates: [{ day: today, inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200, totalTokens: 1200, eventCount: 5 }]
    })
  )
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = appData
  process.env.BOTS_CONTEXT_HUB_DB = path.join(root, 'hub.sqlite')
  const lookup = main.queryActiveOrcaBots({
    env: {
      BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify([
        { id: 'b1', name: 'OC', agent: 'opencode-go' },
        { id: 'b2', name: 'CL', agent: 'claude' },
        { id: 'b3', name: 'PI', agent: 'pi' }
      ])
    }
  })
  const metrics = main.buildUsageMetrics(lookup)
  assert.equal(metrics.opencode?.available, true)
  assert.equal(metrics.opencode?.totalTokens, 1200)
  assert.equal(metrics.providerCoverage?.coveredBots, 2)
  assert.equal(metrics.providerCoverage?.uncoveredBots, 1)
})
