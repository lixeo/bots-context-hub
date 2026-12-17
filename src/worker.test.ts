// Worker tests for Bots Context Hub (100% isolated in temp directories).
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mountWorker, test } from 'orca/testing'
import { openStore } from '../mcp/store.mjs'
import * as main from './worker'
import { buildPlatformExecInvocation, defaultProbeNodeCapabilities } from './platform'
import { resolveShimPaths } from '../mcp/shim-runtime.mjs'

const ENV_KEYS = [
  'BOTS_CONTEXT_HUB_HOME',
  'BOTS_CONTEXT_HUB_DB',
  'BOTS_CONTEXT_HUB_BOTS_DIR',
  'BOTS_CONTEXT_HUB_ORCA_APPDATA',
  'BOTS_CONTEXT_HUB_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_ALIAS_DIRS',
  'BOTS_CONTEXT_HUB_SKILL_VAULT',
  'BOTS_CONTEXT_HUB_ACTIVE_BOTS',
  'BOTS_CONTEXT_HUB_NOW_ISO',
  'BOTS_CONTEXT_HUB_NODE_PATH',
  'ORCA_CLI_COMMAND',
  'ORCA_USER_DATA_PATH',
  'ORCA_DEV_USER_DATA_PATH',
  'ORCA_PROFILE',
  'XDG_CONFIG_HOME'
] as const

const savedEnv = new Map<string, string | undefined>()
const tempDirs: string[] = []

function createTempRoot(): string {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-worker-'))
  process.env.BOTS_CONTEXT_HUB_HOME = path.join(dir, 'hub-home-test')
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = path.join(dir, 'vault-test')
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_SKILLS_DIR = path.join(dir, 'skills-test')
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  main.resetMcpNodeRuntimeCache()
  main.resetOrcaCliCache()
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  savedEnv.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Mirrors Orca's `tokenizeCustomCommandTemplate(template, backslash)` rules for both
 * POSIX ('escape') and Windows ('literal') modes, verifying exact tokens and `divergesFromShell === false`.
 */
function tokenizeOrcaCommand(
  template: string,
  backslash: 'escape' | 'literal'
): { ok: boolean; tokens: string[]; divergesFromShell: boolean; unquotedShellSyntax: boolean } {
  const backslashEscapes = backslash === 'escape'
  const shellSyntaxRe = /[|&;<>(){}[\]*?!]/
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let divergesFromShell = false
  let unquotedShellSyntax = false
  let anyDiverges = false
  let anyUnquotedShell = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < template.length; ) {
    const ch = template[i]
    if (quote) {
      if (backslashEscapes && ch === '\\' && quote === '"' && i + 1 < template.length) {
        divergesFromShell ||= !'$`"\\'.includes(template[i + 1])
        current += template[i + 1]
        i += 2
        continue
      }
      divergesFromShell ||=
        quote === '"' && (ch === '`' || (ch === '$' && '({'.includes(template[i + 1] ?? '\0')))
      if (ch === quote) {
        quote = null
        inToken = true
        i += 1
        continue
      }
      current += ch
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      i += 1
      continue
    }
    if (backslashEscapes && ch === '\\' && i + 1 < template.length) {
      divergesFromShell ||= template[i + 1] === '\n'
      current += template[i + 1]
      inToken = true
      i += 2
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        anyDiverges ||= divergesFromShell
        anyUnquotedShell ||= unquotedShellSyntax
        current = ''
        inToken = false
        divergesFromShell = false
        unquotedShellSyntax = false
      }
      i += 1
      continue
    }
    divergesFromShell ||= backslashEscapes && ch === '\\' && i + 1 >= template.length
    divergesFromShell ||=
      ';&|<>`'.includes(ch) ||
      (ch === '#' && !inToken) ||
      (ch === '$' && '({\'"'.includes(template[i + 1] ?? '\0'))
    unquotedShellSyntax ||= shellSyntaxRe.test(ch)
    current += ch
    inToken = true
    i += 1
  }
  if (quote) {
    return { ok: false, tokens: [], divergesFromShell: true, unquotedShellSyntax: true }
  }
  if (inToken) {
    tokens.push(current)
    anyDiverges ||= divergesFromShell
    anyUnquotedShell ||= unquotedShellSyntax
  }
  return { ok: true, tokens, divergesFromShell: anyDiverges, unquotedShellSyntax: anyUnquotedShell }
}

/**
 * Mirrors Windows PowerShell 5.1 single-quoted argument passing to a native Win32 process (CommandLineToArgvW).
 */
function parsePs51BotToolsAddArgv(cmd: string): string[] {
  const prefix = 'orca bot tools add '
  assert.ok(cmd.startsWith(prefix))
  const rest = cmd.slice(prefix.length)
  const rawTokens: string[] = []

  for (let i = 0; i < rest.length; ) {
    while (i < rest.length && /\s/.test(rest[i])) i += 1
    if (i >= rest.length) break
    if (rest[i] === "'") {
      let val = ''
      i += 1
      let closed = false
      while (i < rest.length) {
        const ch = rest[i]
        if ("'\u2018\u2019\u201a\u201b".includes(ch)) {
          if (i + 1 < rest.length && rest[i + 1] === ch) {
            val += ch
            i += 2
            continue
          }
          if (ch === "'") {
            closed = true
            i += 1
            break
          }
          throw new Error(`Unescaped Unicode single quote in PS5.1 literal: ${ch}`)
        }
        val += ch
        i += 1
      }
      assert.equal(closed, true, 'Unclosed PS5.1 single-quoted argument')
      rawTokens.push(val)
    } else {
      let val = ''
      while (i < rest.length && !/\s/.test(rest[i])) val += rest[i++]
      rawTokens.push(val)
    }
  }

  // Decode each token as PowerShell 5.1 -> Win32 CommandLineToArgvW
  return rawTokens.map((psVal) => {
    const cmdLine = /\s/.test(psVal) ? `"${psVal}"` : psVal
    let out = ''
    for (let i = 0; i < cmdLine.length; ) {
      if (cmdLine[i] === '\\') {
        let bs = 0
        while (i < cmdLine.length && cmdLine[i] === '\\') {
          bs += 1
          i += 1
        }
        if (i < cmdLine.length && cmdLine[i] === '"') {
          out += '\\'.repeat(Math.floor(bs / 2))
          if (bs % 2 === 1) out += '"'
          i += 1
        } else {
          out += '\\'.repeat(bs)
        }
      } else if (cmdLine[i] === '"') {
        i += 1
      } else {
        out += cmdLine[i++]
      }
    }
    return out
  })
}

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

test('P1-01, P1-10, P1-11 & Hardening #5: live ID over stale disk name, CLI fail/empty blocks disk targets, exact Ünicode/topic matching, CommonMark SOUL', async () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'context-hub', 'hub.sqlite')
  const botsDir = path.join(root, 'bots')
  const appDataDir = path.join(root, 'orca-appdata')
  const skillsDir = path.join(root, 'skills')

  process.env.BOTS_CONTEXT_HUB_DB = dbPath
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = appDataDir
  process.env.BOTS_CONTEXT_HUB_SKILLS_DIR = skillsDir
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify([{ name: 'Live-Codex-Name', id: 'id-codex-live' }])
  process.env.BOTS_CONTEXT_HUB_NOW_ISO = new Date(2026, 2, 1, 12, 0, 0).toISOString()

  const store = openStore({ dbPath })
  store.putEntry({ scope: 'topic', key: 'Ünicode', title: 'Unicode', summary: 'S', content: 'Body' })
  store.putEntry({ scope: 'topic', key: 'topic/a/b', title: 'Nested', summary: 'S', content: 'Body' })
  store.putEntry({ scope: 'topic', key: 'memo.md', title: 'Double Ext', summary: 'S', content: 'Body' })

  // Seed Phase 1 files:
  // - topic/Ünicode.md -> canonical key "Ünicode" -> ingested
  // - topic/a/b.md -> canonical key "a/b" -> file-only
  // - topic/topic/a/b.md -> canonical key "topic/a/b" -> ingested
  // - topic/memo.md -> canonical key "memo" (must NOT match key "memo.md"!) -> file-only
  // - topic/memo.md.md -> canonical key "memo.md" -> ingested
  fs.mkdirSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'a'), { recursive: true })
  fs.mkdirSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'topic', 'a'), { recursive: true })
  fs.writeFileSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'Ünicode.md'), '# U', 'utf8')
  fs.writeFileSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'a', 'b.md'), '# A', 'utf8')
  fs.writeFileSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'topic', 'a', 'b.md'), '# TA', 'utf8')
  fs.writeFileSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'memo.md'), '# M1', 'utf8')
  fs.writeFileSync(path.join(botsDir, 'group-orca', 'context', 'topic', 'memo.md.md'), '# M2', 'utf8')

  // Seed bots:
  // 1. Disk bot has stale disk name "Stale-Disk-Name" but matches live ID "id-codex-live" -> must use live ID & live name!
  const aliasedBot = path.join(botsDir, 'codex')
  fs.mkdirSync(path.join(aliasedBot, 'skills', 'bots-group-context-discipline'), { recursive: true })
  fs.writeFileSync(path.join(aliasedBot, 'bot.json'), JSON.stringify({ name: 'Stale-Disk-Name', id: 'id-codex-live' }), 'utf8')
  fs.writeFileSync(path.join(aliasedBot, 'SOUL.md'), '## 群聊上下文与 Token 纪律\n内容', 'utf8')
  fs.writeFileSync(path.join(aliasedBot, 'skills', 'bots-group-context-discipline', 'SKILL.md'), '# Skill', 'utf8')

  // 2. Bot with comment-closing-line, 4-space indent, <pre> HTML block, and inline HTML comment fake headings -> must NOT be compliant!
  const fakeHeadingBot = path.join(botsDir, 'fake-heading')
  fs.mkdirSync(path.join(fakeHeadingBot, 'skills', 'bots-group-context-discipline'), { recursive: true })
  fs.writeFileSync(path.join(fakeHeadingBot, 'bot.json'), JSON.stringify({ name: 'Fake-Bot', id: 'id-fake' }), 'utf8')
  fs.writeFileSync(
    path.join(fakeHeadingBot, 'SOUL.md'),
    [
      '<!-- notice --> ## 群聊上下文与 Token 纪律',
      '    ## 群聊上下文与 Token 纪律',
      '<pre>',
      '## 群聊上下文与 Token 纪律',
      '</pre>',
      '## 概述 <!-- 群聊上下文与 Token 纪律 -->'
    ].join('\n'),
    'utf8'
  )
  fs.writeFileSync(path.join(fakeHeadingBot, 'skills', 'bots-group-context-discipline', 'SKILL.md'), '# Skill', 'utf8')

  const worker = await mountWorker(main)
  try {
    const overview = await worker.request('hub.overview', { scope: 'topic' })
    const uni = overview.phase1Files.find((f) => f.relativePath === 'topic/Ünicode.md')
    const ab = overview.phase1Files.find((f) => f.relativePath === 'topic/a/b.md')
    const tab = overview.phase1Files.find((f) => f.relativePath === 'topic/topic/a/b.md')
    const m1 = overview.phase1Files.find((f) => f.relativePath === 'topic/memo.md')
    const m2 = overview.phase1Files.find((f) => f.relativePath === 'topic/memo.md.md')
    assert.equal(uni?.status, 'ingested')
    assert.equal(ab?.status, 'file-only')
    assert.equal(tab?.status, 'ingested')
    assert.equal(m1?.status, 'file-only')
    assert.equal(m2?.status, 'ingested')

    const compliance = await worker.request('compliance.audit')
    const live = compliance.bots.find((b) => b.dirName === 'codex')
    const fake = compliance.bots.find((b) => b.dirName === 'fake-heading')
    assert.equal(live?.botName, 'Live-Codex-Name')
    assert.equal(live?.activeInOrca, true)
    assert.equal(live?.canGenerateRegisterCommand, false)
    assert.equal(live?.mcpStatus, 'unknown')
    assert.equal(live?.l1Status, 'manual_only')

    assert.equal(fake?.activeInOrca, false)
    assert.equal(fake?.canGenerateRegisterCommand, false)
    assert.equal(fake?.hasSoulDiscipline, false)

    // When active bot list is empty or unavailable -> NO disk bot gets activeInOrca or registerCommand!
    process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = '[]'
    const emptyListAudit = await worker.request('compliance.audit')
    assert.equal(emptyListAudit.activeBotCheckAvailable, true)
    assert.equal(emptyListAudit.activeBots, 0)
    assert.ok(emptyListAudit.bots.every((b) => !b.activeInOrca && b.canGenerateRegisterCommand === false))

    delete process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS
    const unavailAudit = await worker.request('compliance.audit')
    assert.equal(unavailAudit.activeBotCheckAvailable, false)
    assert.equal(unavailAudit.activeBots, 0)
    assert.ok(unavailAudit.bots.every((b) => !b.activeInOrca && b.canGenerateRegisterCommand === false))

    assert.deepEqual(worker.refusals, [])
  } finally {
    store.close()
    await worker.deactivate()
  }
})

test('Round-5: CommonMark 0.31.2 HTML Type-1/Type-6 blocks and code-span inline comments in SOUL headings', () => {
  // 1. <pre> closed by exact </style>, next line is real discipline heading -> TRUE
  assert.equal(
    main.hasRealDisciplineHeading('<pre>\nexample\n</style>\n## 群聊上下文与 Token 纪律\n'),
    true
  )

  // 2. <pre> with `</pre >` (space before >) does NOT close Type-1 block -> heading inside is ignored -> FALSE
  assert.equal(
    main.hasRealDisciplineHeading('<pre>\n</pre >\n## 群聊上下文与 Token 纪律\n</pre>\n'),
    false
  )

  // 3. Type-6 <div> containing literal `<pre>` ends at blank line -> following ATX heading IS recognized -> TRUE
  assert.equal(
    main.hasRealDisciplineHeading('<div>\n<pre>not type 1\n</div>\n\n## 群聊上下文与 Token 纪律\n'),
    true
  )

  // 4. Heading using code spans around `<!--` and `-->` preserves visible discipline text -> TRUE
  assert.equal(
    main.hasRealDisciplineHeading('## `<!--` 群聊上下文与 Token 纪律 `-->`\n'),
    true
  )
})

test('v0.2.0 Tab 4 worker handlers: read-only inventory, dry-run archive/restore, role projection & manual conflict protection (100% isolated)', async () => {
  const root = createTempRoot()
  const globalSkillsDir = path.join(root, 'global-skills')
  const aliasDir = path.join(root, 'alias-claude')
  const vaultDir = path.join(root, 'skill-vault')
  const botsDir = path.join(root, 'bots')
  const dbPath = path.join(root, 'context-hub', 'hub.sqlite')

  process.env.BOTS_CONTEXT_HUB_DB = dbPath
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = globalSkillsDir
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = JSON.stringify([aliasDir])
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = vaultDir
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify([{ name: 'Builder-Bot', id: 'bot-builder-1' }])

  fs.mkdirSync(path.join(globalSkillsDir, 'principle-fix-root-causes'), { recursive: true })
  fs.writeFileSync(
    path.join(globalSkillsDir, 'principle-fix-root-causes', 'SKILL.md'),
    '---\nname: principle-fix-root-causes\ndescription: Debug root causes\n---\n# Fix Root Causes\nBody',
    'utf8'
  )
  fs.mkdirSync(path.join(globalSkillsDir, 'tdd'), { recursive: true })
  fs.writeFileSync(
    path.join(globalSkillsDir, 'tdd', 'SKILL.md'),
    '---\nname: tdd\ndescription: Test driven workflow\nupstream-version: 1.0.0\n---\n# TDD\nBody',
    'utf8'
  )
  fs.mkdirSync(path.join(globalSkillsDir, 'typescript-best-practices'), { recursive: true })
  fs.writeFileSync(
    path.join(globalSkillsDir, 'typescript-best-practices', 'SKILL.md'),
    '---\nname: typescript-best-practices\ndescription: TS rules\nupstream-version: 1.0.0\n---\n# TS\nGlobal Body',
    'utf8'
  )
  fs.mkdirSync(aliasDir, { recursive: true })
  fs.symlinkSync(
    path.join(globalSkillsDir, 'principle-fix-root-causes'),
    path.join(aliasDir, 'principle-fix-root-causes'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )

  const botRoot = path.join(botsDir, 'builder')
  fs.mkdirSync(path.join(botRoot, 'skills', 'typescript-best-practices'), { recursive: true })
  fs.writeFileSync(path.join(botRoot, 'bot.json'), JSON.stringify({ id: 'bot-builder-1', name: 'Builder-Bot' }), 'utf8')
  fs.writeFileSync(
    path.join(botRoot, 'skills', 'typescript-best-practices', 'SKILL.md'),
    '# Manual TS Skill',
    'utf8'
  )

  const worker = await mountWorker(main)
  try {
    // 1. Read-only inventory must NOT create vaultDir or mutate any files, and DTO has ZERO host absolute paths (B7)
    const inv = await worker.request('skills.inventory')
    assert.equal(inv.globalCount, 3)
    assert.equal(inv.vaultCount, 0)
    assert.equal(inv.activeBotCheckAvailable, true)
    assert.equal(inv.bots.length, 1)
    const { botHandle } = inv.bots[0]
    assert.match(botHandle, /^bot-[A-Za-z0-9_-]{22}$/)
    assert.equal(inv.bots[0].botName, 'Builder-Bot')
    assert.equal(inv.bots[0].botId, 'bot-builder-1')
    assert.equal(inv.bots[0].dirName, 'builder')
    assert.equal(inv.bots[0].displayName, 'Builder-Bot (builder · bot-builder-1)')
    assert.equal(inv.bots[0].activeInOrca, true)
    assert.equal(fs.existsSync(vaultDir), false)
    assert.equal(JSON.stringify(inv).includes(root), false)

    // 2. Dry-run archive preview issues one-time previewToken and does not touch disk
    const archPreview = await worker.request('skills.previewArchive', {
      skillIds: ['principle-fix-root-causes']
    })
    assert.equal(archPreview.dryRun, true)
    assert.ok(archPreview.previewToken.length >= 16)
    assert.equal(archPreview.toArchive.length, 1)
    assert.equal(archPreview.aliasLinksToRemove.length, 1)
    assert.equal(fs.existsSync(vaultDir), false)
    assert.equal(JSON.stringify(archPreview).includes(root), false)

    const nextPreview = () => worker.request('skills.previewArchive', { skillIds: ['principle-fix-root-causes'] })
    const confirm = (previewToken: string) => worker.request('skills.archive', { previewToken })
    const cancelled = await nextPreview()
    await assert.rejects(() => confirm(archPreview.previewToken), /PREVIEW_STALE/)
    const revoked = await worker.request('skills.invalidatePreview', { previewToken: cancelled.previewToken })
    assert.equal(revoked.invalidated, true)
    await assert.rejects(() => confirm(cancelled.previewToken), /PREVIEW_STALE/)
    const beforeRefresh = await nextPreview()
    await worker.request('skills.inventory')
    await assert.rejects(() => confirm(beforeRefresh.previewToken), /PREVIEW_STALE/)
    assert.equal(fs.existsSync(vaultDir), false)

    // 3. B5: Mutating package on disk between preview and confirm -> PREVIEW_STALE!
    const stalePreview = await worker.request('skills.previewArchive', {
      skillIds: ['principle-fix-root-causes']
    })
    fs.writeFileSync(
      path.join(globalSkillsDir, 'principle-fix-root-causes', 'SKILL.md'),
      '---\nname: principle-fix-root-causes\ndescription: Modified!\n---\n# Changed\nBody',
      'utf8'
    )
    await assert.rejects(
      () => worker.request('skills.archive', { previewToken: stalePreview.previewToken }),
      /PREVIEW_STALE/
    )

    // 4. Fresh preview + confirm archive -> succeeds, and replaying the same one-time token fails with PREVIEW_STALE
    const freshArchPreview = await worker.request('skills.previewArchive', {
      skillIds: ['principle-fix-root-causes']
    })
    const lateCancel = await worker.request('skills.invalidatePreview', { previewToken: beforeRefresh.previewToken })
    assert.equal(lateCancel.invalidated, false)
    const archApply = await worker.request('skills.archive', {
      previewToken: freshArchPreview.previewToken
    })
    assert.equal(archApply.archived.length, 1)
    assert.equal(archApply.removedAliasLabels.length, 1)
    assert.equal(JSON.stringify(archApply).includes(root), false)
    assert.equal(fs.existsSync(path.join(globalSkillsDir, 'principle-fix-root-causes')), false)
    assert.equal(fs.existsSync(path.join(vaultDir, 'skills', 'principle-fix-root-causes', 'SKILL.md')), true)

    await assert.rejects(
      () => worker.request('skills.archive', { previewToken: freshArchPreview.previewToken }),
      /PREVIEW_STALE/
    )

    // 5. B1: Inactive botId rejected with BOT_NOT_ACTIVE (and zero host path leakage)
    await assert.rejects(
      () => worker.request('skills.previewProjection', { botHandle: 'bot-not-active', profileName: 'builder' }),
      (err) => err instanceof Error && /BOT_NOT_ACTIVE/.test(err.message) && !err.message.includes(root)
    )

    // 6. Preview & apply role projection by live botId ('builder' includes tdd & typescript-best-practices)
    const projPreview = await worker.request('skills.previewProjection', {
      botHandle,
      profileName: 'builder'
    })
    assert.equal(projPreview.dryRun, true)
    assert.deepEqual(projPreview.toAdd.map((x) => x.skillId), ['tdd'])
    assert.equal(projPreview.manualConflicts.length, 1)
    assert.equal(projPreview.manualConflicts[0].skillId, 'typescript-best-practices')
    assert.equal(projPreview.displayName, 'Builder-Bot (builder · bot-builder-1)')
    assert.equal(JSON.stringify(projPreview).includes(root), false)

    const projApply = await worker.request('skills.applyProjection', {
      previewToken: projPreview.previewToken
    })
    assert.deepEqual(projApply.added, ['tdd'])
    assert.equal(projApply.manualConflicts.length, 1)
    assert.equal(JSON.stringify(projApply).includes(root), false)
    assert.equal(
      fs.readFileSync(path.join(botRoot, 'skills', 'typescript-best-practices', 'SKILL.md'), 'utf8'),
      '# Manual TS Skill'
    )

    // 7. Preview & clear projection preserves manual skill
    const clearPrev = await worker.request('skills.previewClearProjection', { botHandle })
    assert.deepEqual(clearPrev.toRemove.map((x) => x.skillId), ['tdd'])
    assert.deepEqual(clearPrev.preservedManualSkills, ['typescript-best-practices'])

    const clearApply = await worker.request('skills.clearProjection', { previewToken: clearPrev.previewToken })
    assert.deepEqual(clearApply.removed, ['tdd'])
    assert.deepEqual(clearApply.preservedManualSkills, ['typescript-best-practices'])

    const legacyId = 'principle-fix-root-causes'
    const manifestFile = path.join(vaultDir, 'vault-manifest.json')
    const legacyManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    delete legacyManifest.archived[legacyId].treeFingerprint
    delete legacyManifest.archived[legacyId].fingerprintVersion
    fs.writeFileSync(manifestFile, JSON.stringify(legacyManifest), 'utf8')
    const blockedRestore = await worker.request('skills.previewRestore', { skillIds: [legacyId] })
    const blockedProjection = await worker.request('skills.previewProjection', { botHandle, skillIds: [legacyId] })
    assert.equal(blockedRestore.conflicts[0].reason, 'LEGACY_MANIFEST')
    assert.equal(blockedProjection.manualConflicts[0].reason, 'LEGACY_MANIFEST')
    const missingReference = await worker.request('skills.previewMaintenance', { kind: 'migration', skillId: legacyId })
    assert.equal(missingReference.reason, 'MIGRATION_SOURCE_UNVERIFIED')
    assert.equal(missingReference.previewToken, null)

    const referenceDir = path.join(globalSkillsDir, legacyId)
    fs.mkdirSync(referenceDir)
    fs.copyFileSync(path.join(vaultDir, 'skills', legacyId, 'SKILL.md'), path.join(referenceDir, 'SKILL.md'))
    const migration = await worker.request('skills.previewMaintenance', { kind: 'migration', skillId: legacyId })
    assert.equal(migration.mode, 'migrate')
    assert.ok(migration.previewToken)
    const migrationInput = { previewToken: migration.previewToken }
    assert.equal(JSON.stringify(migration).includes(root), false)
    assert.equal((await worker.request('skills.applyMaintenance', migrationInput)).mode, 'migrate')
    await assert.rejects(() => worker.request('skills.applyMaintenance', migrationInput), /PREVIEW_STALE/)
    fs.unlinkSync(path.join(referenceDir, 'SKILL.md'))
    fs.rmdirSync(referenceDir)

    // 8. Preview & restore all from vault (expanded to concrete skillIds in previewToken) -> lossless rollback including alias junction
    const restoreBeforeOccupation = await worker.request('skills.previewRestore', { skillIds: 'all' })
    const aliasDestination = path.join(aliasDir, 'principle-fix-root-causes')
    fs.writeFileSync(aliasDestination, 'unmanaged alias content')
    await assert.rejects(() => worker.request('skills.restore', { previewToken: restoreBeforeOccupation.previewToken }), /PREVIEW_STALE/)
    assert.equal(fs.readFileSync(aliasDestination, 'utf8'), 'unmanaged alias content')
    assert.equal(fs.existsSync(path.join(globalSkillsDir, 'principle-fix-root-causes')), false)
    const blocked = await worker.request('skills.previewRestore', { skillIds: 'all' })
    assert.deepEqual(blocked.toRestore, [])
    assert.equal(blocked.conflicts[0].reason, 'alias_target_exists')
    fs.unlinkSync(aliasDestination)

    const restorePrev = await worker.request('skills.previewRestore', { skillIds: 'all' })
    assert.equal(restorePrev.toRestore.length, 1)
    const restoreApply = await worker.request('skills.restore', { previewToken: restorePrev.previewToken })
    assert.equal(restoreApply.restored.length, 1)
    assert.equal(restoreApply.restoredAliasLabels.length, 1)
    assert.equal(fs.existsSync(path.join(globalSkillsDir, 'principle-fix-root-causes', 'SKILL.md')), true)
    assert.equal(fs.lstatSync(path.join(aliasDir, 'principle-fix-root-causes')).isSymbolicLink(), true)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('Round 3: projection and clear revalidate the full approved plan and directory identities', async () => {
  const root = createTempRoot()
  const globalSkills = path.join(root, 'global')
  const vault = path.join(root, 'vault')
  const bots = path.join(root, 'bots')
  const botDirectoryName = 'fixture-private-directory'
  const botRoot = path.join(bots, botDirectoryName)
  const botSkills = path.join(botRoot, 'skills')
  const privateId = 'fixture-private-bot-id'
  const active = JSON.stringify([{ id: privateId, name: 'Fixture Private Friendly Name' }])
  process.env.BOTS_CONTEXT_HUB_DB = path.join(root, 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = globalSkills
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = vault
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = bots
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = active

  for (const dir of [path.join(globalSkills, 'one'), path.join(globalSkills, 'two'), vault, botRoot]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(path.join(globalSkills, 'one', 'SKILL.md'), '# One')
  fs.writeFileSync(path.join(globalSkills, 'two', 'SKILL.md'), '# Two')
  const botJson = JSON.stringify({ id: privateId, name: 'Fixture disk name' })
  fs.writeFileSync(path.join(botRoot, 'bot.json'), botJson)
  const profileFile = path.join(vault, 'profiles.json')
  fs.writeFileSync(profileFile, JSON.stringify({ builder: ['one', 'two', 'old-missing'] }))
  const worker = await mountWorker(main)
  try {
    const inventory = await worker.request('skills.inventory')
    const { botHandle, displayName, botName, botId, dirName } = inventory.bots[0]
    assert.equal(botName, 'Fixture Private Friendly Name')
    assert.equal(botId, privateId)
    assert.equal(dirName, botDirectoryName)
    assert.equal(displayName, `Fixture Private Friendly Name (${botDirectoryName} · ${privateId})`)
    const payload = JSON.stringify(inventory)
    assert.ok(!payload.includes(root))
    assert.ok(!payload.includes(path.basename(root)))
    const preview = () => worker.request('skills.previewProjection', { botHandle, profileName: 'builder' })
    const apply = (previewToken: string) => worker.request('skills.applyProjection', { previewToken })
    const clearPreview = () => worker.request('skills.previewClearProjection', { botHandle })
    const clear = (previewToken: string) => worker.request('skills.clearProjection', { previewToken })

    const beforeProfile = await preview()
    fs.writeFileSync(profileFile, JSON.stringify({ builder: ['one', 'two', 'new-missing'] }))
    await assert.rejects(() => apply(beforeProfile.previewToken), /PREVIEW_STALE/)
    assert.deepEqual(fs.readdirSync(botRoot), ['bot.json'])

    const beforeRegistryChange = await preview()
    process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = '[]'
    await assert.rejects(() => apply(beforeRegistryChange.previewToken), /PREVIEW_STALE/)
    assert.deepEqual(fs.readdirSync(botRoot), ['bot.json'])
    process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = active

    const beforeDuplicate = await preview()
    const duplicate = path.join(bots, 'fixture-duplicate')
    fs.mkdirSync(duplicate)
    fs.writeFileSync(path.join(duplicate, 'bot.json'), botJson)
    await assert.rejects(() => apply(beforeDuplicate.previewToken), /PREVIEW_STALE/)
    const ambiguous = await worker.request('skills.inventory')
    assert.ok(ambiguous.bots.every(({ activeInOrca }) => !activeInOrca))
    assert.equal(new Set(ambiguous.bots.map(({ botHandle }) => botHandle)).size, 2)
    assert.deepEqual(fs.readdirSync(botRoot), ['bot.json'])
    assert.deepEqual(fs.readdirSync(duplicate), ['bot.json'])
    fs.renameSync(duplicate, path.join(root, 'parked-duplicate'))

    const fresh = await preview()
    assert.deepEqual((await apply(fresh.previewToken)).added, ['one', 'two'])
    const beforeManual = await clearPreview()
    const manual = path.join(botSkills, 'manual')
    fs.mkdirSync(manual)
    fs.writeFileSync(path.join(manual, 'SKILL.md'), '# Manual')
    await assert.rejects(() => clear(beforeManual.previewToken), /PREVIEW_STALE/)
    assert.equal(fs.readFileSync(path.join(botSkills, 'one', 'SKILL.md'), 'utf8'), '# One')

    const beforeRemoval = await clearPreview()
    const parked = path.join(botRoot, '.parked-skills')
    fs.renameSync(botSkills, parked)
    await assert.rejects(() => clear(beforeRemoval.previewToken), /PREVIEW_STALE/)
    assert.equal(fs.existsSync(botSkills), false)
    fs.renameSync(parked, botSkills)
    const approved = await clearPreview()
    assert.deepEqual((await clear(approved.previewToken)).removed, ['one', 'two'])
    assert.equal(fs.readFileSync(path.join(manual, 'SKILL.md'), 'utf8'), '# Manual')
    assert.equal(fs.readFileSync(path.join(botRoot, 'bot.json'), 'utf8'), botJson)
  } finally {
    await worker.deactivate()
  }
})

test('Compliance audit: legacy diskId, duplicate live diskIds + no-id dir, and legitimate no-id dir matching', async () => {
  const root = createTempRoot()
  const botsDir = path.join(root, 'bots')
  process.env.BOTS_CONTEXT_HUB_DB = path.join(root, 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify([
    { id: 'live-codex-2', name: 'Shared-Codex' },
    { id: 'live-only-noid', name: 'Unique-NoId-Bot' },
    { id: 'dup-live-id', name: 'Dup-Bot' }
  ])

  const seedBot = (dirName: string, botJson: Record<string, unknown>) => {
    const dir = path.join(botsDir, dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify(botJson), 'utf8')
  }

  // 1. Legacy directory with stale diskId and SAME name as active bot -> MUST stay inactive!
  seedBot('codex-legacy', { id: 'stale-codex-1', name: 'Shared-Codex' })
  // 2. Real active directory matching live-codex-2 -> active!
  seedBot('codex-live', { id: 'live-codex-2', name: 'Shared-Codex' })
  // 3. No-id legacy dir sharing name with already-claimed live-codex-2 -> MUST stay inactive!
  seedBot('codex-noid-shadow', { name: 'Shared-Codex' })
  // 4. Legitimate no-id dir matching an unclaimed unique live bot -> active!
  seedBot('unique-noid', { name: 'Unique-NoId-Bot' })
  // 5. Same live ID present in TWO disk directories + a third same-name no-id dir -> ALL THREE MUST stay inactive!
  seedBot('dup-a', { id: 'dup-live-id', name: 'Dup-Bot' })
  seedBot('dup-b', { id: 'dup-live-id', name: 'Dup-Bot' })
  seedBot('dup-noid', { name: 'Dup-Bot' })

  const worker = await mountWorker(main)
  try {
    const audit = await worker.request('compliance.audit')
    const byDir = new Map(audit.bots.map((b) => [b.dirName, b]))

    assert.equal(byDir.get('codex-live')?.activeInOrca, true)
    assert.equal(byDir.get('codex-live')?.botId, 'live-codex-2')
    assert.equal(byDir.get('codex-live')?.canGenerateRegisterCommand, false)

    assert.equal(byDir.get('codex-legacy')?.activeInOrca, false)
    assert.equal(byDir.get('codex-legacy')?.botId, 'stale-codex-1')
    assert.equal(byDir.get('codex-legacy')?.canGenerateRegisterCommand, false)

    assert.equal(byDir.get('codex-noid-shadow')?.activeInOrca, false)
    assert.equal(byDir.get('codex-noid-shadow')?.canGenerateRegisterCommand, false)

    assert.equal(byDir.get('unique-noid')?.activeInOrca, true)
    assert.equal(byDir.get('unique-noid')?.botId, 'live-only-noid')
    assert.equal(byDir.get('unique-noid')?.canGenerateRegisterCommand, false)

    for (const dir of ['dup-a', 'dup-b', 'dup-noid']) {
      assert.equal(byDir.get(dir)?.activeInOrca, false, `${dir} must NOT be marked active`)
      assert.equal(byDir.get(dir)?.canGenerateRegisterCommand, false, `${dir} must NOT have registerCommand`)
    }

    assert.equal(audit.activeBots, 3)
    assert.equal(audit.totalBots, 8)
    assert.equal(audit.bots.find(b => b.activeInOrca && b.botId === 'dup-live-id')?.hasSoulFile, null)

    // Even when the active dir is absent on disk, a legacy dir with a mismatched diskId MUST NOT fall back to diskName!
    fs.rmSync(path.join(botsDir, 'codex-live'), { recursive: true, force: true })
    fs.rmSync(path.join(botsDir, 'codex-noid-shadow'), { recursive: true, force: true })
    const auditWithoutLiveDir = await worker.request('compliance.audit')
    const legacyOnly = auditWithoutLiveDir.bots.find((b) => b.dirName === 'codex-legacy')
    assert.equal(legacyOnly?.activeInOrca, false)
    assert.equal(legacyOnly?.canGenerateRegisterCommand, false)
  } finally {
    await worker.deactivate()
  }
})

test('hub.entryDetail: real SECTION_NOT_FOUND from store triggers structured section_fallback to full document', async () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_DB = dbPath

  const store = openStore({ dbPath })
  store.putEntry({
    scope: 'demo',
    key: 'doc',
    title: 'Multi Section',
    summary: 'Summary',
    content: '# Section One\nFirst body.\n## Section Two\nSecond body.\n'
  })

  const worker = await mountWorker(main)
  try {
    const sec2 = await worker.request('hub.entryDetail', { handle: 'ctx://demo/doc', section: 2 })
    assert.equal(sec2.section_fallback, undefined)
    assert.equal(sec2.selected_section?.index, 2)
    assert.match(sec2.text, /Second body/)

    // Overwrite document so section 2 no longer exists (real store.getEntry throws err.code = 'SECTION_NOT_FOUND')
    const rw = openStore({ dbPath })
    rw.putEntry({
      scope: 'demo',
      key: 'doc',
      title: 'Multi Section',
      summary: 'Summary',
      content: '# Full Doc\nOnly one section now.\n'
    })
    rw.close()

    const fallback = await worker.request('hub.entryDetail', { handle: 'ctx://demo/doc', section: 2 })
    assert.equal(fallback.section_fallback, true)
    assert.equal(fallback.selected_section, null)
    assert.equal(fallback.offset, 0)
    assert.match(fallback.text, /Only one section now/)
  } finally {
    store.close()
    await worker.deactivate()
  }
})

test('metrics.usage: local 7-day calendar boundary, non-existent date rejection, Claude 1h cache subset, Codex ratios, and global skills threshold', async () => {
  // Calendar validation checks (leap year vs non-leap year)
  assert.equal(main.isValidCalendarDay('2024-02-29'), true)
  assert.equal(main.isValidCalendarDay('2026-02-29'), false)
  assert.equal(main.isValidCalendarDay('2026-02-30'), false)
  assert.equal(main.isValidCalendarDay('2026-04-31'), false)
  assert.equal(main.isValidCalendarDay('2026-13-01'), false)
  assert.equal(main.isValidCalendarDay('2026-02-23'), true)

  const root = createTempRoot()
  const appDataDir = path.join(root, 'orca-appdata')
  const skillsDir = path.join(root, 'global-skills')
  process.env.BOTS_CONTEXT_HUB_DB = path.join(root, 'hub.sqlite')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(skillsDir, { recursive: true })

  // Anchor "today" to local 2026-03-01 00:15 -> 7-day local window is [2026-02-23 .. 2026-03-01]
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = appDataDir
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = skillsDir
  process.env.BOTS_CONTEXT_HUB_NOW_ISO = new Date(2026, 2, 1, 0, 15, 0).toISOString()

  fs.writeFileSync(
    path.join(appDataDir, 'orca-claude-usage.json'),
    JSON.stringify({
      dailyAggregates: [
        // Outside window (day -7) -> excluded
        { day: '2026-02-22', inputTokens: 9999, outputTokens: 9999, cacheReadTokens: 9999, cacheWriteTokens: 9999 },
        // Invalid calendar date inside string range -> excluded
        { day: '2026-02-30', inputTokens: 8888, outputTokens: 8888, cacheReadTokens: 8888, cacheWriteTokens: 8888 },
        // Future date -> excluded
        { day: '2026-03-02', inputTokens: 7777, outputTokens: 7777 },
        // Lower boundary day (2026-02-23) -> included
        {
          day: '2026-02-23',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 300,
          cacheWriteTokens: 80,
          cacheWrite1hTokens: 60,
          turnCount: 4
        },
        // Today (2026-03-01) -> included
        {
          day: '2026-03-01',
          inputTokens: 50,
          outputTokens: 10,
          cacheReadTokens: 150,
          cacheWriteTokens: 20,
          cacheWrite1hTokens: 10,
          turnCount: 2
        }
      ]
    }),
    'utf8'
  )

  fs.writeFileSync(
    path.join(appDataDir, 'orca-codex-usage.json'),
    JSON.stringify({
      dailyAggregates: [
        { day: '2026-02-22', inputTokens: 5000, outputTokens: 500, cachedInputTokens: 4000 },
        { day: '2026-02-28', inputTokens: 1000, outputTokens: 200, cachedInputTokens: 750, eventCount: 9 }
      ]
    }),
    'utf8'
  )

  // Seed 31 valid skill dirs + 1 hidden dir + 1 stray file -> count must be 31 (> 30 warning!)
  for (let i = 1; i <= 31; i += 1) {
    fs.mkdirSync(path.join(skillsDir, `skill-${i}`))
  }
  fs.mkdirSync(path.join(skillsDir, '.hidden-dir'))
  fs.writeFileSync(path.join(skillsDir, 'README.md'), 'not a dir', 'utf8')

  const worker = await mountWorker(main)
  try {
    const metrics = await worker.request('metrics.usage')

    // Claude: inp=150, out=30, cRead=450, cWrite=100 (1h subset=70 NOT double-counted -> total=730)
    assert.equal(metrics.claude.available, true)
    assert.equal(metrics.claude.activeDays, 2)
    assert.equal(metrics.claude.inputTokens, 150)
    assert.equal(metrics.claude.outputTokens, 30)
    assert.equal(metrics.claude.cacheReadTokens, 450)
    assert.equal(metrics.claude.cacheWriteTokens, 100)
    assert.equal(metrics.claude.cacheWrite1hTokens, 70)
    assert.equal(metrics.claude.totalTokens, 730)
    assert.equal(metrics.claude.cacheReadRatio, 450 / (150 + 450 + 100))
    assert.equal(metrics.claude.cacheReuseRatio, 450 / (150 + 450))
    assert.equal(metrics.claude.turnOrEventCount, 6)
    assert.equal(metrics.claude.note, null)

    // Codex: inp=1000, out=200, cRead=750, total=1200, ratio=0.75
    assert.equal(metrics.codex.available, true)
    assert.equal(metrics.codex.activeDays, 1)
    assert.equal(metrics.codex.inputTokens, 1000)
    assert.equal(metrics.codex.outputTokens, 200)
    assert.equal(metrics.codex.cacheReadTokens, 750)
    assert.equal(metrics.codex.totalTokens, 1200)
    assert.equal(metrics.codex.cacheReadRatio, 0.75)
    assert.equal(metrics.codex.cacheReuseRatio, 0.75)
    assert.equal(metrics.codex.turnOrEventCount, 9)

    assert.equal(metrics.globalSkillsCount, 31)
    assert.equal(metrics.globalSkillsWarning, true)

    // Corrupt JSON and missing dailyAggregates degrade safely
    fs.writeFileSync(path.join(appDataDir, 'orca-claude-usage.json'), '{not-json', 'utf8')
    fs.writeFileSync(path.join(appDataDir, 'orca-codex-usage.json'), JSON.stringify({ other: true }), 'utf8')
    const degraded = await worker.request('metrics.usage')
    assert.equal(degraded.claude.available, false)
    assert.match(degraded.claude.note ?? '', /无法解析/)
    assert.equal(degraded.codex.available, true)
    assert.match(degraded.codex.note ?? '', /dailyAggregates/)
  } finally {
    await worker.deactivate()
  }
})

test('scanState diagnostics preserve gaps, stale data and sanitized errors with labelled mtime fallback', () => {
  const file = path.join(createTempRoot(), 'usage.json')
  const now = new Date(2026, 3, 14, 12)
  const read = () => main.readProviderUsage('codex', file, now)
  assert.equal(read().freshnessStatus, 'missing')
  const rows = ['2026-04-14', '2026-03-01', '2026-04-11'].map(day => ({ day, inputTokens: 5 }))
  const scan = (hours: number, extra = {}, dailyAggregates = rows) => {
    fs.writeFileSync(file, JSON.stringify({ dailyAggregates,
      scanState: { enabled: true, lastScanCompletedAt: now.getTime() - hours * 3600000, ...extra } }))
    return read()
  }
  assert.equal(scan(24).freshnessStatus, 'fresh')
  assert.equal(scan(25).freshnessStatus, 'stale_24h')
  const stale = scan(49)
  assert.equal(stale.freshnessStatus, 'stale_48h')
  assert.equal(stale.inputTokens, 10)
  assert.equal(stale.overallFirstDate, '2026-03-01')
  assert.equal(stale.windowDates.join(','), '2026-04-11,2026-04-14')
  assert.equal(scan(1, { lastScanStartedAt: 'bad timestamp' }).freshnessStatus, 'invalid_format')
  assert.equal(read().note, '扫描开始时间格式异常')
  assert.equal(scan(1, { lastScanStartedAt: null }).freshnessStatus, 'fresh')
  assert.equal(scan(-1).freshnessStatus, 'future_timestamp')
  assert.equal(scan(1, {}, []).freshnessStatus, 'no_recent_activity')
  assert.equal(scan(1, { enabled: false }).freshnessStatus, 'scan_disabled')
  assert.equal(scan(1, { lastScanError: 'secret' }).freshnessStatus, 'scan_error')
  assert.ok(!JSON.stringify(read()).includes('secret'))
  scan(1, { lastScanCompletedAt: null })
  fs.utimesSync(file, now, now)
  assert.equal(read().freshnessSource, 'fileMtimeMs')
  assert.equal(read().freshnessStatus, 'fresh')
  fs.writeFileSync(file, '{')
  assert.equal(read().freshnessStatus, 'invalid_format')
  assert.equal(main.readProviderUsage('claude', path.dirname(file), now).freshnessStatus, 'read_error')
})

test('L3 UTC snapshot uses UTF-16 pointer net savings and separate create/update days', () => {
  const dbPath = path.join(createTempRoot(), 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_DB = dbPath
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = path.join(path.dirname(dbPath), 'bots')
  const store = openStore({ dbPath })
  const now = new Date('2026-05-01T00:01:00Z')
  try {
    const entry = { scope: 'scope', key: '😀', summary: '📚', title: 'a', content: '😀'.repeat(100) }
    const receipt = store.putEntry({ ...entry, author_bot: 'writer' })
    store.putEntry({ ...entry, key: 'second', content: 'x' })
    store.patchSsot({ scope: 'scope', expected_version: 0 })
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE entries SET created_at = ?, updated_at = ?').run(now.getTime() - 90000, now.getTime())
    } finally { db.close() }
    const before = fs.readdirSync(path.dirname(dbPath)).sort()
    const metrics = main.readL3Metrics(now)
    assert.equal(metrics.status, 'ok')
    assert.equal(metrics.days[5].created, 2)
    assert.equal(metrics.days[6].updated, 2)
    assert.equal(metrics.totalChars, 201)
    assert.equal(metrics.savedChars, 200 - receipt.handle.length - 2 - 32)
    assert.equal(metrics.missingAuthors, 1)
    assert.equal(metrics.authors[0].name, 'writer')
    assert.equal(metrics.ssots[0].goalMissing, true)
    assert.equal(main.buildHubOverview().missingAuthors, 1)
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)).sort(), before)
  } finally { store.close() }
  const closed = fs.readdirSync(path.dirname(dbPath))
  assert.deepEqual(closed, ['hub.sqlite'])
  const closedMetrics = main.readL3Metrics(now)
  assert.equal(closedMetrics.status, 'ok')
  assert.equal(closedMetrics.totalChars, 201)
  assert.equal(main.buildHubOverview().totalEntries, 2)
  assert.equal(main.readHubEntryDetail({ handle: 'ctx://scope/second' }).text, 'x')
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), closed)
  fs.writeFileSync(dbPath + '-journal', Buffer.alloc(28, 1))
  assert.equal(main.readL3Metrics(now).status, 'snapshot_unstable')
  assert.throws(() => main.buildHubOverview(), error =>
    error instanceof Error && 'code' in error && error.code === 'ROLLBACK_JOURNAL_ACTIVE')
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)).sort(), ['hub.sqlite', 'hub.sqlite-journal'])
})

test('bot tools gives slow Codex probes 8s each and shares 20s across batches of three', async () => {
  const root = createTempRoot()
  const server = path.join(root, 'server.mjs')
  const ids = Array.from({ length: 18 }, (_, i) => 'codex-' + i)
  const timeouts: number[] = []
  const now = Date.now
  let clock = now()
  try {
    Date.now = () => clock
    const probes = await main.probeBotTools(ids, path.join(root, 'orca-ide'), server, true,
      async (_cli, _args, timeout) => {
        timeouts.push(timeout)
        if (timeouts.length % 3 === 0) clock += 2917
        if (timeout < 2917) throw new Error('deadline exceeded')
        return JSON.stringify({ ok: true, result: { inherited: [], own: [
          { name: 'bots-context-hub', remote: false, detail: 'node ' + server }
        ] } })
      })
    assert.deepEqual(timeouts, [...Array(15).fill(8000), ...Array(3).fill(20000 - 5 * 2917)])
    assert.ok(ids.every(id => probes.get(id)?.mcpStatus === 'attached_current'))
  } finally { Date.now = now }
})

test('bot tools uses three concurrent reads, sanitized DTOs, isolated cache, forced refresh and total timeout', async () => {
  const root = createTempRoot()
  const cli = path.join(root, 'orca-ide')
  const server = path.join(root, 'plugin dir', 'mcp', 'server.mjs')
  const name = 'bots-context-hub'
  const hub = { name, remote: false, detail: process.execPath + ' ' + server, env: { key: 'SECRET' } }
  const response = (own: unknown[], inherited: unknown[] = []) =>
    JSON.stringify({ ok: true, result: { own, inherited, problems: {} } })
  const check = (row: unknown) => main.classifyTools(response([row]), server)
  assert.equal(check(hub).mcpStatus, 'attached_current')
  assert.equal(check({ ...hub, detail: 'node ' + path.join(root, 'old', 'server.mjs') }).mcpStatus, 'attached_other_source')
  assert.equal(check({ ...hub, remote: true, detail: 'https://SECRET' }).mcpStatus, 'misconfigured')
  assert.equal(main.classifyTools(response([], [{ name }]), server).mcpStatus, 'attached_other_source')
  assert.equal(main.classifyTools('{}', server).mcpStatus, 'unknown')
  assert.equal(main.classifyTools(response([{}]), server).mcpStatus, 'unknown')
  assert.equal(main.classifyTools(response([]), server).mcpStatus, 'missing')
  let calls = 0
  let running = 0
  let peak = 0
  const run = async (_cli: string, args: string[], _timeout: number, env: NodeJS.ProcessEnv) => {
    assert.equal(env.ORCA_CLI_COMMAND, undefined)
    assert.equal(env.ORCA_CLI_HANDOFF, undefined)
    assert.equal(args.join(' '), 'bot tools --environment local --bot ' + args[5] + ' --json')
    calls++
    peak = Math.max(peak, ++running)
    await new Promise(resolve => setTimeout(resolve, 5))
    running--
    if (args[5] === 'error') throw new Error('SECRET')
    return response([hub])
  }
  const results = await main.probeBotTools(['a', 'b', 'c', 'd', 'error', '../bad'], cli, server, false, run)
  assert.equal(peak, 3)
  assert.equal(calls, 5)
  assert.equal(results.get('error')?.mcpStatus, 'unknown')
  assert.equal(results.get('a')?.mcpStatus, 'attached_current')
  const dto = JSON.stringify([...results.values()])
  assert.ok(!dto.includes(root) && !dto.includes('SECRET') && !dto.includes('detail'))
  await main.probeBotTools(['a'], cli, server, false, run)
  assert.equal(calls, 5)
  await main.probeBotTools(['a'], cli, server, true, run)
  assert.equal(calls, 6)
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = path.join(root, 'other-profile')
  await main.probeBotTools(['a'], cli, server, false, run)
  assert.equal(calls, 7)
  const timeouts = await main.probeBotTools(['a', 'b', 'c', 'd'], cli, server, true,
    () => new Promise<string>(resolve => setTimeout(() => resolve(response([])), 50)), 20)
  assert.ok([...timeouts.values()].every(item => item.issue === 'timeout'))
})

test('overlapping audits share three slots and a late old response cannot overwrite a forced refresh', async () => {
  const root = createTempRoot()
  const botsDir = path.join(root, 'bots')
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  const bots = ['a', 'b', 'c', 'd'].map(id => ({ id, name: id }))
  for (const bot of bots) {
    fs.mkdirSync(path.join(botsDir, bot.id), { recursive: true })
    fs.writeFileSync(path.join(botsDir, bot.id, 'bot.json'), JSON.stringify(bot))
  }
  const lookup = { ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(bots) } }),
    cliPath: path.join(root, 'orca-ide') }
  let running = 0
  let peak = 0
  let calls = 0
  let unblock!: () => void
  const slow = new Promise<void>(resolve => { unblock = resolve })
  const runner = (old: boolean) => async (_cli: string, args: string[]) => {
    calls++
    peak = Math.max(peak, ++running)
    if (old && args[5] === 'a') await slow
    else await new Promise(resolve => setTimeout(resolve, 5))
    running--
    const inherited = old ? [] : [{ name: 'bots-context-hub' }]
    return JSON.stringify({ ok: true, result: { own: [], inherited, problems: {} } })
  }
  const first = main.buildComplianceAudit(false, lookup, { runTools: runner(true) })
  const fresh = await main.buildComplianceAudit(true, lookup, { runTools: runner(false) })
  unblock()
  const old = await first
  assert.equal(peak, 3)
  assert.equal(calls, 8)
  assert.equal(old.bots.find(b => b.botId === 'a')?.mcpStatus, 'missing')
  assert.equal(fresh.bots.find(b => b.botId === 'a')?.mcpStatus, 'attached_other_source')
  const cached = await main.buildComplianceAudit(false, lookup, { runTools: runner(true) })
  assert.equal(calls, 8)
  assert.ok(cached.bots.every(b => b.mcpStatus === 'attached_other_source'))
})

test('dual-axis audit combines bot list and tools, disk hint and managed L1 fingerprint independently of SOUL', async () => {
  if (process.platform === 'win32') return
  const root = createTempRoot()
  const bots = path.join(root, 'bots')
  const global = path.join(root, 'global')
  const skillId = 'bots-group-context-discipline'
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = bots
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = global
  const registry = ['missing', 'other', 'failed', 'diskless'].map(id => ({ name: id, id }))
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify(registry)
  for (const bot of registry.slice(0, 3)) {
    fs.mkdirSync(path.join(bots, bot.id, '.orca'), { recursive: true })
    fs.writeFileSync(path.join(bots, bot.id, 'bot.json'), JSON.stringify(bot))
  }
  fs.writeFileSync(path.join(bots, 'failed', '.orca', 'bot-tools.json'), '{"mcpServers":{"bots-context-hub":{"env":"SECRET"}}}')
  fs.mkdirSync(path.join(global, skillId), { recursive: true })
  fs.writeFileSync(path.join(global, skillId, 'SKILL.md'), '---\nname: ' + skillId + '\ndescription: Test\n---\n# Discipline')
  const cli = path.join(root, 'orca-ide')
  fs.writeFileSync(cli, `#!/bin/sh
if [ "$2" = list ]; then
  echo '${JSON.stringify({ ok: true, result: { bots: registry } })}'
elif [ "$6" = failed ]; then
  echo SECRET >&2
  exit 1
elif [ "$6" = other ]; then
  echo '{"ok":true,"result":{"own":[{"name":"bots-context-hub","detail":"node /SECRET/server.mjs","remote":false}],"inherited":[]}}'
else
  echo '{"ok":true,"result":{"own":[],"inherited":[]}}'
fi
`, { mode: 0o755 })
  const lookup = main.queryActiveOrcaBots({ env: { ORCA_CLI_COMMAND: cli, PATH: '' } })
  assert.equal(lookup.cliPath, cli)
  const audit = await main.buildComplianceAudit(true, lookup)
  const byId = new Map(audit.bots.map(bot => [bot.botId, bot]))
  assert.ok(!JSON.stringify(audit).includes('SECRET'))
  assert.ok(!JSON.stringify(audit).includes(root))
  assert.equal(byId.get('missing')?.l1Status, 'missing')
  assert.equal(byId.get('missing')?.hasSoulDiscipline, false)
  assert.equal(byId.get('other')?.mcpStatus, 'attached_other_source')
  assert.equal(byId.get('failed')?.issue, 'unknown_with_disk_config')
  assert.equal(byId.get('diskless')?.mcpStatus, 'missing')
  assert.equal(byId.get('diskless')?.l1Status, 'unknown')
  assert.equal(byId.get('diskless')?.hasSoulDiscipline, null)
  assert.deepEqual(audit.bots.filter(bot => bot.canGenerateRegisterCommand).map(bot => bot.botId), ['missing', 'diskless'])
  assert.ok(audit.canGenerateWorkerCliCommand)
  assert.match((await main.buildLocalCommands({ kind: 'worker' })).command, /mcp\/cli\.mjs/)
  const target = main.buildSkillGovernanceInventory().bots.find(bot => bot.botId === 'missing')!
  const plan = main.previewProjectionAction({ botHandle: target.botHandle, profileName: 'group-common' })
  main.applyProjectionAction({ previewToken: plan.previewToken })
  const status = async () => (await main.buildComplianceAudit(false, lookup)).bots.find(b => b.botId === 'missing')?.l1Status
  assert.equal(await status(), 'matched')
  fs.appendFileSync(path.join(bots, 'missing', 'skills', skillId, 'SKILL.md'), 'edit')
  assert.equal(await status(), 'drifted')
})

test('Worker CLI quotes POSIX and PowerShell arguments without Orca CLI dependency', () => {
  const ps = main.formatWorkerCli("C:\\Node 24\\node.exe", "C:\\it’s\\mcp\\server.mjs", 'win32')
  assert.ok(ps.startsWith("& 'C:\\Node 24\\node.exe' 'C:\\it’’s\\mcp\\cli.mjs'"))
  const sh = main.formatWorkerCli('/bin/node', "/x'y/$z/mcp/server.mjs", 'linux')
  assert.ok(sh.includes("'\\''") && !sh.includes('orca-ide'))
})

test('verified node24 alias survives registration, Orca tokenization and MCP audit round trip', async () => {
  if (process.platform === 'win32') return
  const root = createTempRoot()
  const mcp = path.join(root, 'plugin folder', 'mcp')
  fs.mkdirSync(mcp, { recursive: true })
  const serverPath = path.join(mcp, 'server.mjs')
  fs.writeFileSync(serverPath, '')
  const alias = path.join(root, 'Node runtime', 'node24')
  fs.mkdirSync(path.dirname(alias))
  fs.symlinkSync(process.execPath, alias)
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = alias
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = path.join(root, 'empty-bots')
  const runtime = main.resolveMcpNodeRuntime()
  assert.equal(runtime.meetsRequirement, true)
  assert.equal(runtime.executablePath, alias)
  const lookup = { ...main.queryActiveOrcaBots({ env: {
    BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify([{ id: 'test-bot', name: 'Test' }])
  } }), cliPath: path.join(root, 'orca-ide') }
  const response = (detail?: string) => JSON.stringify({ ok: true, result: {
    own: detail ? [{ name: 'bots-context-hub', remote: false, detail }] : [], inherited: []
  } })
  const { command } = await main.buildLocalCommands({ kind: 'register', botIds: ['test-bot'] },
    { serverPath, runTools: async () => response() }, lookup)
  const tail = command.slice(command.indexOf(' bot tools add ') + ' bot tools add '.length)
  const template = execFileSync('/bin/sh', ['-c', 'set -- ' + tail + '; printf %s "$1"'], { encoding: 'utf8' })
  const parsed = tokenizeOrcaCommand(template, 'escape')
  assert.ok(parsed.ok)
  assert.deepEqual(parsed.tokens, [alias, serverPath])
  const detail = parsed.tokens.join(' ')
  assert.equal(main.classifyTools(response(detail), serverPath).mcpStatus, 'attached_current')
  assert.equal(main.classifyTools(response(fs.realpathSync(alias) + ' ' + serverPath), serverPath).mcpStatus, 'attached_current')
  assert.equal(main.classifyTools(response(alias + '-unknown ' + serverPath), serverPath).mcpStatus, 'misconfigured')
  assert.equal(main.classifyTools(response(alias + ' ' + path.join(root, 'old', 'server.mjs')), serverPath).mcpStatus,
    'attached_other_source')
  const audit = await main.buildComplianceAudit(true, lookup, { serverPath, runTools: async () => response(detail) })
  assert.equal(audit.bots[0].mcpStatus, 'attached_current')
  assert.equal(audit.bots[0].canGenerateRegisterCommand, false)
  assert.ok(!JSON.stringify(audit).includes(root))
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = process.execPath
  const changed = await main.buildComplianceAudit(false, lookup, { serverPath, runTools: async () => response(detail) })
  assert.equal(changed.bots[0].mcpStatus, 'misconfigured')
})

test('audit keeps private paths out, preserves diskless MCP results and rechecks dependencies on explicit generation', async () => {
  if (process.platform === 'win32') return
  const root = createTempRoot()
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = path.join(root, 'empty-bots')
  const home = path.join(root, 'private-username')
  const mcp = path.join(home, 'plugin folder', 'mcp')
  fs.mkdirSync(mcp, { recursive: true })
  const serverPath = path.join(mcp, 'server.mjs')
  const cliPath = path.join(mcp, 'cli.mjs')
  const node = path.join(home, 'node')
  fs.symlinkSync(process.execPath, node)
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = node
  for (const file of [serverPath, cliPath]) fs.writeFileSync(file, '')
  const registry = ['current', 'other', 'bad', 'missing'].map(id => ({ id, name: id }))
  const lookup = { ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(registry) } }),
    cliPath: path.join(home, 'orca-ide') }
  let mounted = false
  const runTools = async (_cli: string, args: string[]) => {
    const id = args[5]
    const detail = node + ' ' + (id === 'other' ? path.join(home, 'alt', 'server.mjs') : serverPath)
    const own = id === 'missing' && !mounted ? [] : [{ name: 'bots-context-hub', detail, remote: id === 'bad' }]
    return JSON.stringify({ ok: true, result: { own, inherited: [] } })
  }
  const options = { serverPath, runTools }
  const audit = () => main.buildComplianceAudit(true, lookup, options)
  const command = (botIds = ['missing']) => main.buildLocalCommands({ kind: 'register', botIds }, options, lookup)
  const workerCli = () => main.buildLocalCommands({ kind: 'worker' }, options)
  const snapshot = await audit()
  const json = JSON.stringify(snapshot)
  for (const raw of [node, home, serverPath, cliPath, 'private-username', 'bot tools add', 'ctx://', 'registerCommand']) {
    assert.ok(!json.includes(raw))
  }
  assert.deepEqual(snapshot.bots.map(b => b.mcpStatus), ['attached_current', 'attached_other_source', 'misconfigured', 'missing'])
  assert.ok(snapshot.bots.every(b => b.hasSoulFile === null && b.l1Status === 'unknown'))
  assert.deepEqual(snapshot.bots.filter(b => b.canGenerateRegisterCommand).map(b => b.botId), ['missing'])
  assert.ok((await command()).command.includes(serverPath))
  assert.ok((await workerCli()).command.includes(cliPath))
  for (const id of ['current', 'other', 'bad', 'inactive', '../invalid']) {
    await assert.rejects(() => command(['missing', id]), /本机命令不可用/)
  }
  mounted = true
  await assert.rejects(() => command(), /本机命令不可用/)
  mounted = false
  const oldNode = path.join(home, 'node18')
  fs.writeFileSync(oldNode, '#!/bin/sh\necho 18.19.1\n', { mode: 0o755 })
  for (const invalid of [oldNode, path.join(home, 'absent')]) {
    process.env.BOTS_CONTEXT_HUB_NODE_PATH = invalid
    const disabled = await audit()
    assert.equal(disabled.nodeMeetsRequirement, false)
    assert.equal(disabled.canGenerateWorkerCliCommand, false)
    assert.ok(disabled.bots.every(b => !b.canGenerateRegisterCommand))
    await assert.rejects(() => command(), /本机命令不可用/)
    await assert.rejects(workerCli, /本机命令不可用/)
  }
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = node
  if (process.getuid?.() !== 0) {
    fs.chmodSync(serverPath, 0)
    assert.equal((await audit()).canGenerateRegisterCommand, false)
    await assert.rejects(() => command(), /本机命令不可用/)
  }
  fs.unlinkSync(serverPath)
  assert.equal((await audit()).serverScriptReadable, false)
  await assert.rejects(() => command(), /本机命令不可用/)
  fs.mkdirSync(serverPath)
  assert.equal((await audit()).canGenerateRegisterCommand, false)
  fs.unlinkSync(cliPath)
  assert.equal((await audit()).canGenerateWorkerCliCommand, false)
  await assert.rejects(workerCli, /本机命令不可用/)
})

test('v0.4.0 Tab 2: source_newer_than_snapshot detection, relative scan age, and Provider coverage blind-spot counts without path leaks', () => {
  const root = createTempRoot()
  const appData = path.join(root, 'orca-appdata')
  const codexSessions = path.join(root, 'private-user-codex', 'sessions', '2026', '04', '14')
  const claudeProjects = path.join(root, 'private-user-claude', 'projects', 'proj-1')
  fs.mkdirSync(appData, { recursive: true })
  fs.mkdirSync(codexSessions, { recursive: true })
  fs.mkdirSync(claudeProjects, { recursive: true })

  const now = new Date('2026-04-14T20:00:00Z')
  const staleScanMs = now.getTime() - 19.1 * 3600000
  const freshSourceMs = now.getTime() - 10 * 60000
  const codexFile = path.join(appData, 'orca-codex-usage.json')
  const claudeFile = path.join(appData, 'orca-claude-usage.json')
  fs.writeFileSync(codexFile, JSON.stringify({
    scanState: { enabled: true, lastScanCompletedAt: staleScanMs },
    dailyAggregates: [{ day: '2026-04-14', inputTokens: 1000, outputTokens: 200, cachedInputTokens: 900 }]
  }))
  fs.writeFileSync(claudeFile, JSON.stringify({
    scanState: { enabled: true, lastScanCompletedAt: now.getTime() - 15 * 60000 },
    dailyAggregates: [{ day: '2026-04-14', inputTokens: 500, outputTokens: 100, cacheReadTokens: 400 }]
  }))

  const rollout = path.join(codexSessions, 'rollout-1.jsonl')
  fs.writeFileSync(rollout, '{"secret":"never-read"}')
  fs.utimesSync(rollout, new Date(freshSourceMs), new Date(freshSourceMs))

  const codexSummary = main.readProviderUsage('codex', codexFile, now, { sourceDir: path.join(root, 'private-user-codex', 'sessions') })
  assert.equal(codexSummary.freshnessStatus, 'source_newer_than_snapshot')
  assert.equal(codexSummary.sourceNewerThanSnapshot, true)
  assert.ok((codexSummary.scanAgeMinutes ?? 0) >= 1140)
  assert.ok((codexSummary.sourceLagMinutes ?? 0) >= 1100)
  assert.match(codexSummary.note ?? '', /源会话有新活动/)
  assert.ok(!JSON.stringify(codexSummary).includes('private-user-codex'))
  assert.ok(!JSON.stringify(codexSummary).includes('never-read'))

  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = appData
  process.env.BOTS_CONTEXT_HUB_NOW_ISO = now.toISOString()
  process.env.BOTS_CONTEXT_HUB_CODEX_SESSIONS_DIR = path.join(root, 'private-user-codex', 'sessions')
  process.env.BOTS_CONTEXT_HUB_CLAUDE_PROJECTS_DIR = path.join(root, 'private-user-claude', 'projects')
  process.env.BOTS_CONTEXT_HUB_DB = path.join(root, 'missing.sqlite')
  process.env.BOTS_CONTEXT_HUB_SKILLS_DIR = path.join(root, 'skills')

  const activeBots = [
    { id: 'b1', name: 'Lead', agent: 'antigravity' },
    { id: 'b2', name: 'Dev1', agent: 'codex' },
    { id: 'b3', name: 'Dev2', agent: 'codex' },
    { id: 'b4', name: 'Rev1', agent: 'claude' },
    { id: 'b5', name: 'Rev2', agent: 'claude' },
    { id: 'b6', name: 'Rev3', agent: 'claude' },
    { id: 'b7', name: 'Res1', agent: 'antigravity' },
    { id: 'b8', name: 'Ver1', agent: 'antigravity' },
    { id: 'b9', name: 'Pi1', agent: 'pi' }
  ]
  const lookup = main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(activeBots) } })
  const usage = main.buildUsageMetrics(lookup)
  assert.equal(usage.codex.freshnessStatus, 'source_newer_than_snapshot')
  assert.equal(usage.claude.freshnessStatus, 'fresh')
  assert.equal(usage.providerCoverage?.available, true)
  assert.equal(usage.providerCoverage?.totalActiveBots, 9)
  assert.equal(usage.providerCoverage?.coveredBots, 5)
  assert.equal(usage.providerCoverage?.uncoveredBots, 4)
  assert.deepEqual(usage.providerCoverage?.uncoveredByProvider, [
    { provider: 'antigravity', count: 3 },
    { provider: 'pi', count: 1 }
  ])
  const serialized = JSON.stringify(usage)
  assert.ok(!serialized.includes(root) && !serialized.includes('private-user-codex'))
})

test('v0.4.0 Tab 3: stale contentHash detection, rm+add reattach command formatting, and runtime_unavailable classification', async () => {
  const root = createTempRoot()
  const currentServer = path.join(root, 'plugins', 'local.bots-context-hub', 'newhash999', 'mcp', 'server.mjs')
  const staleServer = path.join(root, 'plugins', 'local.bots-context-hub', 'oldhash111', 'mcp', 'server.mjs')
  const otherServer = path.join(root, 'custom-mcp', 'server.mjs')
  fs.mkdirSync(path.dirname(currentServer), { recursive: true })
  fs.writeFileSync(currentServer, '')
  fs.writeFileSync(path.join(path.dirname(currentServer), 'cli.mjs'), '')

  const response = (own: unknown[]) => JSON.stringify({ ok: true, result: { own, inherited: [], problems: {} } })
  const staleRes = main.classifyTools(
    response([{ name: 'bots-context-hub', remote: false, detail: `${process.execPath} ${staleServer}` }]),
    currentServer
  )
  assert.equal(staleRes.mcpStatus, 'attached_stale_version')
  assert.equal(staleRes.staleHubInstall, true)
  assert.equal(staleRes.issue, 'stale_version')

  const otherRes = main.classifyTools(
    response([{ name: 'bots-context-hub', remote: false, detail: `${process.execPath} ${otherServer}` }]),
    currentServer
  )
  assert.equal(otherRes.mcpStatus, 'attached_other_source')
  assert.equal(otherRes.staleHubInstall, false)

  // Transient runtime errors must NOT be classified as missing
  assert.equal(
    main.classifyTools(JSON.stringify({ ok: false, error: 'daemon offline' }), currentServer).issue,
    'runtime_unavailable'
  )
  assert.equal(
    main.classifyTools(JSON.stringify({ ok: true, result: { runtimeId: null, own: [], inherited: [] } }), currentServer).issue,
    'runtime_unavailable'
  )
  const cliFailProbe = await main.probeBotTools(
    ['bot-err'],
    '/fake/orca-ide',
    currentServer,
    true,
    async () => { throw Object.assign(new Error('exit 1'), { code: 1 }) }
  )
  assert.equal(cliFailProbe.get('bot-err')?.mcpStatus, 'unknown')
  assert.equal(cliFailProbe.get('bot-err')?.issue, 'runtime_unavailable')

  // Cross-platform rm + add formatting
  const posixReattach = main.formatBotToolsReattachCommand(currentServer, 'bot-1', '/opt/node24/bin/node', 'linux')
  assert.match(posixReattach, /^orca-ide bot tools rm bots-context-hub --bot 'bot-1' --environment local && orca-ide bot tools add /)
  const winReattach = main.formatBotToolsReattachCommand('C:\\hub\\mcp\\server.mjs', "bot'1", 'C:\\node\\node.exe', 'win32')
  assert.match(winReattach, /^orca bot tools rm bots-context-hub --bot 'bot''1' --environment local; if \(\$\?\) \{ orca bot tools add /)

  // End-to-end audit + on-demand reattach command with zero path leak in audit DTO
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = process.execPath
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = path.join(root, 'empty-bots')
  const registry = [{ id: 'stale-bot', name: 'StaleBot' }, { id: 'cur-bot', name: 'CurBot' }]
  const lookup = {
    ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(registry) } }),
    cliPath: path.join(root, 'orca-ide')
  }
  const runTools = async (_cli: string, args: string[]) => {
    const id = args[5]
    const srv = id === 'stale-bot' ? staleServer : currentServer
    return response([{ name: 'bots-context-hub', remote: false, detail: `${process.execPath} ${srv}` }])
  }
  const audit = await main.buildComplianceAudit(true, lookup, { serverPath: currentServer, runTools })
  assert.equal(audit.mcpAttachedCurrent, 1)
  assert.equal(audit.mcpStaleVersion, 1)
  assert.equal(audit.bots.find((b) => b.botId === 'stale-bot')?.canGenerateReattachCommand, true)
  assert.equal(audit.bots.find((b) => b.botId === 'cur-bot')?.canGenerateReattachCommand, false)
  assert.ok(!JSON.stringify(audit).includes(root))
  assert.ok(!JSON.stringify(audit).includes('oldhash111'))

  const { command } = await main.buildLocalCommands({ kind: 'reattach', botIds: ['stale-bot'] }, { serverPath: currentServer, runTools }, lookup)
  assert.ok(command.includes('bot tools rm bots-context-hub') && command.includes(currentServer))
  await assert.rejects(
    () => main.buildLocalCommands({ kind: 'reattach', botIds: ['cur-bot'] }, { serverPath: currentServer, runTools }, lookup),
    /本机命令不可用/
  )
})

test('v0.4.0 Tab 4: SkillGovernanceInventory reports per-bot expectedSkills/missingSources/profileStatus and global reference protection metadata', () => {
  const root = createTempRoot()
  const globalDir = path.join(root, 'global')
  const vaultDir = path.join(root, 'vault')
  const botsDir = path.join(root, 'bots')
  fs.mkdirSync(globalDir, { recursive: true })
  fs.mkdirSync(vaultDir, { recursive: true })
  fs.mkdirSync(botsDir, { recursive: true })

  for (const id of ['bots-group-context-discipline', 'architect', 'unreferenced-skill']) {
    const dir = path.join(globalDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: Desc ${id}\n---\n# ${id}\nBody`, 'utf8')
  }

  const botDir = path.join(botsDir, 'lead-bot')
  fs.mkdirSync(botDir, { recursive: true })
  fs.writeFileSync(path.join(botDir, 'bot.json'), JSON.stringify({ id: 'lead-1', name: 'LeadBot' }))

  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = globalDir
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = vaultDir
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify([{ id: 'lead-1', name: 'LeadBot', agent: 'antigravity' }])

  const before = main.buildSkillGovernanceInventory()
  const leadBefore = before.bots.find((b) => b.botId === 'lead-1')!
  assert.equal(leadBefore.profileStatus, 'unassigned')
  assert.deepEqual(leadBefore.expectedSkills, [])
  assert.deepEqual(leadBefore.missingSources, [])

  const preview = main.previewProjectionAction({ botHandle: leadBefore.botHandle, profileName: 'lead' })
  main.applyProjectionAction({ previewToken: preview.previewToken })

  const after = main.buildSkillGovernanceInventory()
  const leadAfter = after.bots.find((b) => b.botId === 'lead-1')!
  assert.equal(leadAfter.profile, 'lead')
  assert.equal(leadAfter.profileStatus, 'partial_missing_sources')
  assert.deepEqual(leadAfter.expectedSkills, ['bots-group-context-discipline', 'architect', 'plan'])
  assert.deepEqual(leadAfter.missingSources, ['plan'])

  const archGlobal = after.globalSkills.find((s) => s.skillId === 'architect')!
  const unrefGlobal = after.globalSkills.find((s) => s.skillId === 'unreferenced-skill')!
  assert.ok(archGlobal.referencedByBots?.includes('LeadBot'))
  assert.ok(archGlobal.referencedByProfiles?.includes('lead'))
  assert.deepEqual(unrefGlobal.referencedByBots, [])
  assert.deepEqual(unrefGlobal.referencedByProfiles, [])
})

test('Review B4 & NB2: isStaleHubServerPath rejects third-party forks/traversal, accepts real old plugin hash, and source probe prioritizes active project by mtime', async () => {
  const root = createTempRoot()
  const currentServer = path.join(root, 'opt', 'orca', 'plugins', 'local.bots-context-hub', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'mcp', 'server.mjs')
  const old64Hash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  const realOldInstall = path.join(root, 'alt-home', '.config', 'orca', 'plugins', 'local.bots-context-hub', old64Hash, 'mcp', 'server.mjs')
  const thirdPartyFork = '/tmp/third-party/bots-context-hub/fork/mcp/server.mjs'
  const traversalSpoof = path.join(root, 'opt', 'orca', 'plugins', 'local.bots-context-hub', old64Hash, '..', '..', 'evil', 'mcp', 'server.mjs')

  fs.mkdirSync(path.dirname(currentServer), { recursive: true })
  fs.writeFileSync(currentServer, '')
  fs.writeFileSync(path.join(path.dirname(currentServer), 'cli.mjs'), '')

  const response = (detail: string) =>
    JSON.stringify({ ok: true, result: { own: [{ name: 'bots-context-hub', remote: false, detail }], inherited: [], problems: {} } })

  // Third-party fork and path traversal must stay attached_other_source (never attached_stale_version)
  const forkAudit = main.classifyTools(response(`${process.execPath} ${thirdPartyFork}`), currentServer)
  assert.equal(forkAudit.mcpStatus, 'attached_other_source')
  assert.equal(forkAudit.staleHubInstall, false)

  const spoofAudit = main.classifyTools(response(`${process.execPath} ${traversalSpoof}`), currentServer)
  assert.equal(spoofAudit.mcpStatus, 'attached_other_source')
  assert.equal(spoofAudit.staleHubInstall, false)

  // Real old 64-hex hash under plugins/local.bots-context-hub/<hash>/mcp/server.mjs -> attached_stale_version
  const oldHashAudit = main.classifyTools(response(`${process.execPath} ${realOldInstall}`), currentServer)
  assert.equal(oldHashAudit.mcpStatus, 'attached_stale_version')
  assert.equal(oldHashAudit.staleHubInstall, true)
  assert.equal(oldHashAudit.issue, 'stale_version')

  // Verify buildComplianceAudit & buildLocalCommands refuse reattach for third-party fork and allow real old hash
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = process.execPath
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = path.join(root, 'empty-bots')
  const registry = [{ id: 'fork-bot', name: 'ForkBot' }, { id: 'old-hash-bot', name: 'OldHashBot' }]
  const lookup = {
    ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(registry) } }),
    cliPath: path.join(root, 'orca-ide')
  }
  const runTools = async (_cli: string, args: string[]) =>
    response(`${process.execPath} ${args[5] === 'fork-bot' ? thirdPartyFork : realOldInstall}`)
  const audit = await main.buildComplianceAudit(true, lookup, { serverPath: currentServer, runTools })
  assert.equal(audit.bots.find((b) => b.botId === 'fork-bot')?.mcpStatus, 'attached_other_source')
  assert.equal(audit.bots.find((b) => b.botId === 'fork-bot')?.canGenerateReattachCommand, false)
  assert.equal(audit.bots.find((b) => b.botId === 'old-hash-bot')?.mcpStatus, 'attached_stale_version')
  assert.equal(audit.bots.find((b) => b.botId === 'old-hash-bot')?.canGenerateReattachCommand, true)
  await assert.rejects(
    () => main.buildLocalCommands({ kind: 'reattach', botIds: ['fork-bot'] }, { serverPath: currentServer, runTools }, lookup),
    /本机命令不可用/
  )
  const reattach = await main.buildLocalCommands({ kind: 'reattach', botIds: ['old-hash-bot'] }, { serverPath: currentServer, runTools }, lookup)
  assert.ok(reattach.command.includes('bot tools rm bots-context-hub') && reattach.command.includes(currentServer))

  // NB2: probeLatestSourceActivityMtime sorts subdirectories by mtimeMs desc so active project beats old project with many files
  const projectsRoot = path.join(root, 'claude-projects')
  const oldProj = path.join(projectsRoot, 'zzz-old-project')
  const activeProj = path.join(projectsRoot, 'aaa-active-project')
  fs.mkdirSync(oldProj, { recursive: true })
  fs.mkdirSync(activeProj, { recursive: true })
  const oldMs = Date.UTC(2026, 0, 1, 0, 0, 0)
  const activeMs = Date.UTC(2026, 3, 14, 18, 0, 0)
  for (let i = 0; i < 60; i += 1) {
    const f = path.join(oldProj, `session-${String(i).padStart(3, '0')}.jsonl`)
    fs.writeFileSync(f, '{}')
    fs.utimesSync(f, new Date(oldMs), new Date(oldMs))
  }
  fs.utimesSync(oldProj, new Date(oldMs), new Date(oldMs))
  const activeFile = path.join(activeProj, 'latest.jsonl')
  fs.writeFileSync(activeFile, '{}')
  fs.utimesSync(activeFile, new Date(activeMs), new Date(activeMs))
  fs.utimesSync(activeProj, new Date(activeMs), new Date(activeMs))

  const probe = main.probeLatestSourceActivityMtime(projectsRoot, { maxEntries: 25 })
  assert.equal(probe.latestMtimeMs, activeMs)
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
  const today = new Date().toISOString().slice(0, 10)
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

test('v0.5.0 Pillar 1: generalized publisher stale detection, shim classification, keep-warm, atomic migration/rollback, and discipline refresh', async () => {
  const root = createTempRoot()
  const hubHome = path.join(root, 'hub-home')
  const orcaUserData = path.join(root, 'orca-userdata')
  const botsDir = path.join(root, 'bots')
  const vaultDir = path.join(root, 'vault')
  const globalSkillsDir = path.join(root, 'global-skills')
  fs.mkdirSync(botsDir, { recursive: true })
  fs.mkdirSync(globalSkillsDir, { recursive: true })

  process.env.BOTS_CONTEXT_HUB_HOME = hubHome
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = orcaUserData
  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = vaultDir
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = globalSkillsDir
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = process.execPath

  const hashOld = '1'.repeat(64)
  const hashNew = '2'.repeat(64)
  const lixeoPluginRoot = path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', hashNew)
  const lixeoCurrentServer = path.join(lixeoPluginRoot, 'mcp', 'server.mjs')
  const lixeoOldServer = path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', hashOld, 'mcp', 'server.mjs')
  const localOldServer = path.join(orcaUserData, 'plugins', 'local.bots-context-hub', hashOld, 'mcp', 'server.mjs')
  fs.mkdirSync(path.dirname(lixeoCurrentServer), { recursive: true })
  fs.writeFileSync(lixeoCurrentServer, '')
  fs.writeFileSync(path.join(path.dirname(lixeoCurrentServer), 'cli.mjs'), '')
  fs.writeFileSync(path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', 'current'), `${hashNew}\n`)

  // Legacy panel-state.json exists under local.bots-context-hub
  const legacyPanelStateDir = path.join(orcaUserData, 'plugins-data', 'local.bots-context-hub')
  fs.mkdirSync(legacyPanelStateDir, { recursive: true })
  const legacyStateJson = JSON.stringify({ 'plugin/activeTab': { version: 1, value: 'metrics' } })
  fs.writeFileSync(path.join(legacyPanelStateDir, 'panel-state.json'), legacyStateJson)

  // Create 3 bots: stale-bot (on lixeo old hash + extra server + SOUL.md), missing-bot, other-bot
  const mkBot = (dirName: string, id: string, name: string, tools: unknown | null, soul: string) => {
    const dir = path.join(botsDir, dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id, name }))
    fs.writeFileSync(path.join(dir, 'SOUL.md'), soul)
    if (tools !== null) {
      fs.mkdirSync(path.join(dir, '.orca'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.orca', 'bot-tools.json'), JSON.stringify(tools, null, 2))
    }
  }
  mkBot('bot-stale', 'bot-stale-1', 'StaleBot', {
    servers: [
      { name: 'keep-me', url: 'https://example.com/mcp', id: 'other-id' },
      { name: 'bots-context-hub', command: process.execPath, args: [lixeoOldServer], id: 'hub-orig-id', agentsOff: ['codex'] }
    ]
  }, '# StaleBot\n## 群聊上下文与 Token 纪律\nOriginal SOUL')
  mkBot('bot-missing', 'bot-missing-1', 'MissingBot', null, '# MissingBot\nOriginal SOUL')
  mkBot('bot-other', 'bot-other-1', 'OtherBot', {
    servers: [{ name: 'bots-context-hub', command: process.execPath, args: ['/tmp/custom-fork/mcp/server.mjs'], id: 'fork-id' }]
  }, '# OtherBot\nOriginal SOUL')

  const registry = [
    { id: 'bot-stale-1', name: 'StaleBot', agent: 'claude' },
    { id: 'bot-missing-1', name: 'MissingBot', agent: 'codex' },
    { id: 'bot-other-1', name: 'OtherBot', agent: 'pi' }
  ]
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify(registry)
  const lookup = {
    ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(registry) } }),
    cliPath: path.join(root, 'orca-ide')
  }

  const readBotToolsForRunTools = async (_cli: string, args: string[]) => {
    const id = args[5]
    const map: Record<string, string> = { 'bot-stale-1': 'bot-stale', 'bot-missing-1': 'bot-missing', 'bot-other-1': 'bot-other' }
    const file = path.join(botsDir, map[id], '.orca', 'bot-tools.json')
    if (!fs.existsSync(file)) return JSON.stringify({ ok: true, result: { own: [], inherited: [], problems: {} } })
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { servers: Array<{ name: string; command?: string; args?: string[]; url?: string }> }
    const own = doc.servers.map((s) => ({
      name: s.name,
      remote: Boolean(s.url),
      detail: s.url ?? [s.command, ...(s.args ?? [])].join(' ')
    }))
    return JSON.stringify({ ok: true, result: { own, inherited: [], problems: {} } })
  }

  // 1. Generalized stale detection works for BOTH lixeo.bots-context-hub and local.bots-context-hub old hashes
  assert.equal(main.isStaleHubServerPath(lixeoOldServer, lixeoCurrentServer), true)
  assert.equal(main.isStaleHubServerPath(localOldServer, lixeoCurrentServer), true)

  // 2. Keep-warm bootstrap: writes shims + pointer idempotently, migrates panel-state, updates status bar via official host.call, does NOT auto-migrate by default
  const statusUpdates: Array<{ method: string; params: Record<string, unknown> }> = []
  const fakeOrca = {
    host: {
      has: (method: string) => method === 'statusBar.update',
      call: async (method: string, params: Record<string, unknown>) => {
        statusUpdates.push({ method, params })
        return { ok: true as const }
      }
    }
  }
  const kw1 = await main.runKeepWarmBootstrap(fakeOrca as never, {
    hubHome,
    orcaUserDataDir: orcaUserData,
    pluginRootDir: lixeoPluginRoot,
    serverPath: lixeoCurrentServer,
    runTools: readBotToolsForRunTools,
    activeLookup: lookup
  })
  assert.equal(kw1.shimsUpdated, true)
  assert.equal(kw1.pointerUpdated, true)
  assert.equal(kw1.panelStateMigrated, true)
  assert.equal(kw1.autoMigratedCount, 0)
  assert.match(kw1.statusBarText ?? '', /待迁移 \(1\)/)
  assert.equal(statusUpdates.at(-1)?.method, 'statusBar.update')
  assert.equal(statusUpdates.at(-1)?.params.id, 'hub-status')
  assert.equal(statusUpdates.at(-1)?.params.tone, 'warning')
  assert.match(String(statusUpdates.at(-1)?.params.text ?? ''), /待迁移 \(1\)/)

  // When host.has('statusBar.update') returns false, host.call must not be invoked
  let suppressedCalls = 0
  await main.runKeepWarmBootstrap({
    host: {
      has: () => false,
      call: async () => { suppressedCalls += 1; return { ok: true as const } }
    }
  } as never, {
    hubHome,
    orcaUserDataDir: orcaUserData,
    pluginRootDir: lixeoPluginRoot,
    serverPath: lixeoCurrentServer,
    runTools: readBotToolsForRunTools,
    activeLookup: lookup
  })
  assert.equal(suppressedCalls, 0)
  assert.equal(
    fs.readFileSync(path.join(orcaUserData, 'plugins-data', 'lixeo.bots-context-hub', 'panel-state.json'), 'utf8'),
    legacyStateJson
  )
  assert.equal(fs.existsSync(path.join(legacyPanelStateDir, 'panel-state.json')), true)

  // Second keep-warm call is idempotent (zero rewrites)
  const kw2 = await main.runKeepWarmBootstrap(fakeOrca as never, {
    hubHome,
    orcaUserDataDir: orcaUserData,
    pluginRootDir: lixeoPluginRoot,
    serverPath: lixeoCurrentServer,
    runTools: readBotToolsForRunTools,
    activeLookup: lookup
  })
  assert.equal(kw2.shimsUpdated, false)
  assert.equal(kw2.pointerUpdated, false)
  assert.equal(kw2.panelStateMigrated, false)

  // 3. One-click atomic migration preview + apply + verify shim classification + zero path leak + rollback
  const shimPaths = resolveShimPaths({ hubHome })
  const preview = await main.previewMigrationAction(
    { botIds: ['bot-stale-1', 'bot-missing-1'] },
    { hubHome, orcaUserDataDir: orcaUserData, serverPath: lixeoCurrentServer, runTools: readBotToolsForRunTools },
    lookup
  )
  assert.equal(preview.usesShim, true)
  assert.ok(!JSON.stringify(preview).includes(root))
  assert.equal(preview.items.find((i) => i.botId === 'bot-stale-1')?.beforeMode, 'stale')
  assert.equal(preview.items.find((i) => i.botId === 'bot-missing-1')?.beforeMode, 'missing')

  const applied = main.applyMigrationAction({ previewToken: preview.previewToken }, { hubHome })
  assert.equal(applied.status, 'committed')
  assert.equal(applied.migratedCount, 1)
  assert.equal(applied.attachedCount, 1)
  assert.equal(applied.canRollback, true)

  // Verify StaleBot preserved id, agentsOff, keep-me server, and SOUL.md untouched
  const staleToolsAfter = JSON.parse(fs.readFileSync(path.join(botsDir, 'bot-stale', '.orca', 'bot-tools.json'), 'utf8'))
  assert.equal(staleToolsAfter.servers.length, 2)
  const hubEntry = staleToolsAfter.servers.find((s: { name: string }) => s.name === 'bots-context-hub')
  assert.equal(hubEntry.id, 'hub-orig-id')
  assert.deepEqual(hubEntry.agentsOff, ['codex'])
  assert.equal(hubEntry.args[0], shimPaths.mcpShimPath)
  assert.equal(fs.readFileSync(path.join(botsDir, 'bot-stale', 'SOUL.md'), 'utf8'), '# StaleBot\n## 群聊上下文与 Token 纪律\nOriginal SOUL')

  // Verify OtherBot was NOT touched
  const otherTools = JSON.parse(fs.readFileSync(path.join(botsDir, 'bot-other', '.orca', 'bot-tools.json'), 'utf8'))
  assert.equal(otherTools.servers[0].args[0], '/tmp/custom-fork/mcp/server.mjs')

  // Audit now classifies both migrated bots as attached_current with attachmentMode: 'shim'
  const auditAfter = await main.buildComplianceAudit(true, lookup, { serverPath: lixeoCurrentServer, runTools: readBotToolsForRunTools })
  assert.equal(auditAfter.bots.find((b) => b.botId === 'bot-stale-1')?.mcpStatus, 'attached_current')
  assert.equal(auditAfter.bots.find((b) => b.botId === 'bot-stale-1')?.attachmentMode, 'shim')
  assert.equal(auditAfter.bots.find((b) => b.botId === 'bot-missing-1')?.attachmentMode, 'shim')

  // Rollback restores StaleBot to old hash and removes newly created MissingBot bot-tools.json
  const rolledBack = main.rollbackMigrationAction({ txId: applied.txId }, { hubHome })
  assert.equal(rolledBack.restoredCount, 2)
  assert.equal(rolledBack.skippedModifiedCount, 0)
  assert.equal(fs.existsSync(path.join(botsDir, 'bot-missing', '.orca', 'bot-tools.json')), false)
  const staleRestored = JSON.parse(fs.readFileSync(path.join(botsDir, 'bot-stale', '.orca', 'bot-tools.json'), 'utf8'))
  assert.equal(staleRestored.servers[1].args[0], lixeoOldServer)

  // 4. Opt-in autoMigrateStaleOnActivate: true -> auto-migrates ONLY stale bot, leaves missing & other untouched
  const policySaved = main.setAutoMigratePolicyAction({ autoMigrateStaleOnActivate: true }, { hubHome })
  assert.equal(policySaved.autoMigrateStaleOnActivate, true)
  const kwAuto = await main.runKeepWarmBootstrap(fakeOrca as never, {
    hubHome,
    orcaUserDataDir: orcaUserData,
    pluginRootDir: lixeoPluginRoot,
    serverPath: lixeoCurrentServer,
    runTools: readBotToolsForRunTools,
    activeLookup: lookup
  })
  assert.equal(kwAuto.autoMigratedCount, 1)
  assert.equal(fs.existsSync(path.join(botsDir, 'bot-missing', '.orca', 'bot-tools.json')), false)
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(botsDir, 'bot-stale', '.orca', 'bot-tools.json'), 'utf8')).servers[1].args[0],
    shimPaths.mcpShimPath
  )

  // 5. Discipline skill refresh: detects stale Vault + projected bot, updates both while preserving SOUL.md
  const bundleV1 = path.join(root, 'bundle-v1')
  const bundleV2 = path.join(root, 'bundle-v2')
  fs.mkdirSync(bundleV1, { recursive: true })
  fs.mkdirSync(bundleV2, { recursive: true })
  fs.writeFileSync(path.join(bundleV1, 'SKILL.md'), '---\nname: bots-group-context-discipline\ndescription: v1\n---\n# v1\nOld body\n')
  fs.writeFileSync(path.join(bundleV2, 'SKILL.md'), '---\nname: bots-group-context-discipline\ndescription: v2\n---\n# v2\nNew body\n')

  // Seed v1 into Vault and project onto StaleBot
  const prevV1 = main.previewRefreshDisciplineAction({ bundleDir: bundleV1 })
  assert.equal(prevV1.needsRefresh, true)
  assert.ok(prevV1.previewToken)
  main.applyRefreshDisciplineAction({ previewToken: prevV1.previewToken! })
  const invAfterV1 = main.buildSkillGovernanceInventory()
  const staleSkillBot = invAfterV1.bots.find((b) => b.botId === 'bot-stale-1')!
  const projPrev = main.previewProjectionAction({ botHandle: staleSkillBot.botHandle, profileName: 'group-common' })
  main.applyProjectionAction({ previewToken: projPrev.previewToken })

  // Now preview refresh to v2 -> detects both Vault update and StaleBot outdated projection
  const prevV2 = main.previewRefreshDisciplineAction({ bundleDir: bundleV2 })
  assert.equal(prevV2.vaultNeedsUpdate, true)
  assert.equal(prevV2.affectedBots.length, 1)
  assert.equal(prevV2.affectedBots[0].botName, 'StaleBot')
  const applyV2 = main.applyRefreshDisciplineAction({ previewToken: prevV2.previewToken! })
  assert.equal(applyV2.vaultUpdated, true)
  assert.deepEqual(applyV2.updatedBots, ['StaleBot'])
  assert.deepEqual(applyV2.failedBots, [])
  assert.match(
    fs.readFileSync(path.join(botsDir, 'bot-stale', 'skills', 'bots-group-context-discipline', 'SKILL.md'), 'utf8'),
    /New body/
  )
  assert.equal(fs.readFileSync(path.join(botsDir, 'bot-stale', 'SOUL.md'), 'utf8'), '# StaleBot\n## 群聊上下文与 Token 纪律\nOriginal SOUL')
})

test('Stage 2 regressions (B2, B3, N1-N5): activate resilience, single-skill discipline refresh, preview purity, custom env, dangling symlink, and rollback identity', async () => {
  const root = createTempRoot()
  const botsDir = path.join(root, 'bots')
  const vaultDir = path.join(root, 'vault')
  const globalSkillsDir = path.join(root, 'global-skills')
  const orcaUserData = path.join(root, 'orca-userdata')
  fs.mkdirSync(botsDir, { recursive: true })
  fs.mkdirSync(globalSkillsDir, { recursive: true })
  fs.mkdirSync(orcaUserData, { recursive: true })

  process.env.BOTS_CONTEXT_HUB_BOTS_DIR = botsDir
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = vaultDir
  process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR = globalSkillsDir
  process.env.BOTS_CONTEXT_HUB_ORCA_APPDATA = orcaUserData
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_NODE_PATH = process.execPath

  // B2: Unwritable / file-occupied hubHome never rejects runKeepWarmBootstrap or activate()
  const blockedHubHome = path.join(root, 'occupied-file')
  fs.writeFileSync(blockedHubHome, 'not-a-directory')
  const kwBlocked = await main.runKeepWarmBootstrap(null, {
    hubHome: blockedHubHome,
    orcaUserDataDir: orcaUserData,
    activeLookup: { available: false, byId: new Map(), cliPath: null, bots: [], error: 'disabled' } as never
  })
  assert.equal(kwBlocked.shimsUpdated, false)
  assert.equal(kwBlocked.pointerUpdated, false)
  assert.equal(kwBlocked.panelStateMigrated, false)

  // Verify activate() itself attaches .catch() and causes zero unhandled rejections under forced keep-warm with blocked hubHome
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  process.env.BOTS_CONTEXT_HUB_HOME = blockedHubHome
  process.env.BOTS_CONTEXT_HUB_FORCE_KEEP_WARM = '1'
  try {
    await mountWorker(main)
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    delete process.env.BOTS_CONTEXT_HUB_FORCE_KEEP_WARM
    process.off('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(unhandled, [])

  // Reset hubHome to a clean isolated directory (do NOT create it yet so we can test N5 read-only preview)
  const freshHubHome = path.join(root, 'fresh-hub-home')
  process.env.BOTS_CONTEXT_HUB_HOME = freshHubHome

  // B3: Single-skill discipline refresh preserves profile: null custom projections AND never mutates unrelated role skills (tdd)
  const mkSkill = (dir: string, name: string, body: string) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n${body}\n`)
  }
  const bundleV1 = path.join(root, 'disc-v1')
  const bundleV2 = path.join(root, 'disc-v2')
  mkSkill(bundleV1, 'bots-group-context-discipline', 'Discipline V1')
  mkSkill(bundleV2, 'bots-group-context-discipline', 'Discipline V2')
  mkSkill(path.join(globalSkillsDir, 'tdd'), 'tdd', 'TDD ORIGINAL')
  mkSkill(path.join(globalSkillsDir, 'my-custom-skill'), 'my-custom-skill', 'CUSTOM ORIGINAL')

  const mkBot = (dirName: string, id: string, name: string, tools: unknown | null, soul: string) => {
    const dir = path.join(botsDir, dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id, name }))
    fs.writeFileSync(path.join(dir, 'SOUL.md'), soul)
    if (tools !== null) {
      fs.mkdirSync(path.join(dir, '.orca'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.orca', 'bot-tools.json'), JSON.stringify(tools, null, 2))
    }
  }
  const oldHash = 'a'.repeat(64)
  const newHash = 'b'.repeat(64)
  const oldServer = path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', oldHash, 'mcp', 'server.mjs')
  const curServer = path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', newHash, 'mcp', 'server.mjs')
  fs.mkdirSync(path.dirname(curServer), { recursive: true })
  fs.writeFileSync(curServer, '')

  mkBot('builder-bot', 'bot-builder-1', 'BuilderBot', {
    servers: [{
      name: 'bots-context-hub',
      command: process.execPath,
      args: [oldServer],
      id: 'builder-hub-id',
      env: { BOTS_CONTEXT_HUB_DB: '/custom/db.sqlite', ELECTRON_RUN_AS_NODE: '1', CUSTOM_FLAG: 'keep' }
    }]
  }, '# Builder SOUL')
  mkBot('custom-bot', 'bot-custom-1', 'CustomBot', null, '# Custom SOUL')
  // Inactive residual bot on disk (NOT in active registry) for N4 verification
  mkBot('inactive-bot', 'bot-inactive-1', 'InactiveBot', null, '# Inactive SOUL')

  const activeRegistry = [
    { id: 'bot-builder-1', name: 'BuilderBot', agent: 'claude' },
    { id: 'bot-custom-1', name: 'CustomBot', agent: 'codex' }
  ]
  process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = JSON.stringify(activeRegistry)

  // Seed v1 discipline into Vault
  const seedPrev = main.previewRefreshDisciplineAction({ bundleDir: bundleV1 })
  main.applyRefreshDisciplineAction({ previewToken: seedPrev.previewToken! })

  // Project builder profile onto BuilderBot (includes discipline + tdd) and custom skillIds (profile: null) onto CustomBot
  const inv1 = main.buildSkillGovernanceInventory()
  const builderBot = inv1.bots.find((b) => b.botId === 'bot-builder-1')!
  const customBot = inv1.bots.find((b) => b.botId === 'bot-custom-1')!
  const pBuilder = main.previewProjectionAction({ botHandle: builderBot.botHandle, profileName: 'builder' })
  main.applyProjectionAction({ previewToken: pBuilder.previewToken })
  const pCustom = main.previewProjectionAction({
    botHandle: customBot.botHandle,
    skillIds: ['bots-group-context-discipline', 'my-custom-skill']
  })
  main.applyProjectionAction({ previewToken: pCustom.previewToken })

  // Mutate global tdd/SKILL.md AFTER projection! Refreshing discipline MUST NOT touch BuilderBot's tdd/SKILL.md!
  mkSkill(path.join(globalSkillsDir, 'tdd'), 'tdd', 'TDD MUTATED IN GLOBAL')

  const refreshPrev = main.previewRefreshDisciplineAction({ bundleDir: bundleV2 })
  assert.equal(refreshPrev.affectedBots.length, 2)
  const refreshApply = main.applyRefreshDisciplineAction({ previewToken: refreshPrev.previewToken! })
  assert.deepEqual(refreshApply.failedBots, [])
  assert.deepEqual(refreshApply.updatedBots.sort(), ['BuilderBot', 'CustomBot'])

  // Verify BuilderBot: discipline updated to V2, tdd untouched (still TDD ORIGINAL), profile still 'builder', SOUL untouched
  assert.match(fs.readFileSync(path.join(botsDir, 'builder-bot', 'skills', 'bots-group-context-discipline', 'SKILL.md'), 'utf8'), /Discipline V2/)
  assert.match(fs.readFileSync(path.join(botsDir, 'builder-bot', 'skills', 'tdd', 'SKILL.md'), 'utf8'), /TDD ORIGINAL/)
  const builderManifest = JSON.parse(fs.readFileSync(path.join(botsDir, 'builder-bot', 'skills', '.orca-skill-managed.json'), 'utf8'))
  assert.equal(builderManifest.profile, 'builder')
  assert.equal(fs.readFileSync(path.join(botsDir, 'builder-bot', 'SOUL.md'), 'utf8'), '# Builder SOUL')

  // Verify CustomBot: discipline updated to V2, my-custom-skill untouched, profile stays null, SOUL untouched
  assert.match(fs.readFileSync(path.join(botsDir, 'custom-bot', 'skills', 'bots-group-context-discipline', 'SKILL.md'), 'utf8'), /Discipline V2/)
  assert.match(fs.readFileSync(path.join(botsDir, 'custom-bot', 'skills', 'my-custom-skill', 'SKILL.md'), 'utf8'), /CUSTOM ORIGINAL/)
  const customManifest = JSON.parse(fs.readFileSync(path.join(botsDir, 'custom-bot', 'skills', '.orca-skill-managed.json'), 'utf8'))
  assert.equal(customManifest.profile, null)
  assert.equal(fs.readFileSync(path.join(botsDir, 'custom-bot', 'SOUL.md'), 'utf8'), '# Custom SOUL')

  // N1: previewMigrationAction rejects missing active.cliPath and rejects missing probe result (defaults to 'unknown', not 'missing')
  const lookupNoCli = {
    ...main.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(activeRegistry) } }),
    cliPath: undefined
  }
  await assert.rejects(
    () => main.previewMigrationAction({ botIds: ['bot-builder-1'] }, { hubHome: freshHubHome, serverPath: curServer }, lookupNoCli),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'ORCA_CLI_UNAVAILABLE'
  )

  const lookupWithCli = {
    ...lookupNoCli,
    cliPath: path.join(root, 'orca-ide')
  }
  // N5: previewMigrationAction MUST NOT create freshHubHome / shims / pointer on disk!
  const migPreview = await main.previewMigrationAction(
    { botIds: ['bot-builder-1'] },
    {
      hubHome: freshHubHome,
      orcaUserDataDir: orcaUserData,
      serverPath: curServer,
      runTools: async () => JSON.stringify({
        ok: true,
        result: { own: [{ name: 'bots-context-hub', remote: false, detail: `${process.execPath} ${oldServer}` }], inherited: [], problems: {} }
      })
    },
    lookupWithCli
  )
  assert.equal(migPreview.usesShim, true)
  assert.equal(fs.existsSync(freshHubHome), false)

  // N1b: When runTools returns malformed JSON (audit unknown), preview rejects with UNSUPPORTED_MCP_STATE
  await assert.rejects(
    () => main.previewMigrationAction(
      { botIds: ['bot-builder-1'] },
      { hubHome: freshHubHome, serverPath: curServer, runTools: async () => '{}' },
      lookupWithCli
    ),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'UNSUPPORTED_MCP_STATE'
  )

  // N2 & N5: applyMigrationAction materializes shims, preserves custom env (BOTS_CONTEXT_HUB_DB, CUSTOM_FLAG), and strips stale ELECTRON_RUN_AS_NODE on standalone Node 24
  const migApplied = main.applyMigrationAction({ previewToken: migPreview.previewToken }, { hubHome: freshHubHome, orcaUserDataDir: orcaUserData })
  assert.equal(migApplied.status, 'committed')
  assert.equal(fs.existsSync(resolveShimPaths({ hubHome: freshHubHome }).mcpShimPath), true)
  const migratedTools = JSON.parse(fs.readFileSync(path.join(botsDir, 'builder-bot', '.orca', 'bot-tools.json'), 'utf8'))
  const migratedHub = migratedTools.servers.find((s: { name: string }) => s.name === 'bots-context-hub')
  assert.deepEqual(migratedHub.env, { BOTS_CONTEXT_HUB_DB: '/custom/db.sqlite', CUSTOM_FLAG: 'keep' })

  // N3: rollback verifies bot.json identity before touching bot-tools.json; dangling symlink in plugins-data is not overwritten
  fs.writeFileSync(path.join(botsDir, 'builder-bot', 'bot.json'), JSON.stringify({ id: 'different-bot-id', name: 'Swapped' }))
  assert.throws(
    () => main.rollbackMigrationAction({ txId: migApplied.txId }, { hubHome: freshHubHome }),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'BOT_IDENTITY_MISMATCH'
  )
  // Restore bot.json and verify rollback succeeds cleanly
  fs.writeFileSync(path.join(botsDir, 'builder-bot', 'bot.json'), JSON.stringify({ id: 'bot-builder-1', name: 'BuilderBot' }))
  const rb = main.rollbackMigrationAction({ txId: migApplied.txId }, { hubHome: freshHubHome })
  assert.equal(rb.restoredCount, 1)

  if (process.platform !== 'win32') {
    const legacyDir = path.join(orcaUserData, 'plugins-data', 'local.bots-context-hub')
    const targetDir = path.join(orcaUserData, 'plugins-data', 'lixeo.bots-context-hub')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.mkdirSync(targetDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'panel-state.json'), '{"ok":true}')
    const danglingTarget = path.join(targetDir, 'panel-state.json')
    fs.symlinkSync(path.join(root, 'does-not-exist.json'), danglingTarget)
    const kwDangling = await main.runKeepWarmBootstrap(null, {
      hubHome: freshHubHome,
      orcaUserDataDir: orcaUserData,
      pluginRootDir: path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', newHash),
      activeLookup: lookupWithCli,
      runTools: async () => JSON.stringify({ ok: true, result: { own: [], inherited: [], problems: {} } })
    })
    assert.equal(kwDangling.panelStateMigrated, false)
    assert.equal(fs.lstatSync(danglingTarget).isSymbolicLink(), true)
  }

  // N4: Inactive residual bot with stale discipline skill does NOT trigger status bar 'Hub · 纪律待刷新'
  const realBundleDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'skills', 'bots-group-context-discipline')
  const syncRealPrev = main.previewRefreshDisciplineAction({ bundleDir: realBundleDir })
  if (syncRealPrev.previewToken) {
    main.applyRefreshDisciplineAction({ previewToken: syncRealPrev.previewToken })
  }
  // Give inactive-bot a stale managed discipline record
  const inactiveSkillsDir = path.join(botsDir, 'inactive-bot', 'skills')
  mkSkill(path.join(inactiveSkillsDir, 'bots-group-context-discipline'), 'bots-group-context-discipline', 'STALE INACTIVE')
  fs.writeFileSync(path.join(inactiveSkillsDir, '.orca-skill-managed.json'), JSON.stringify({
    version: 2,
    revision: 1,
    profile: 'group-common',
    skills: {
      'bots-group-context-discipline': {
        skillId: 'bots-group-context-discipline',
        source: 'vault',
        sha256: '0'.repeat(64),
        packageSha256: '0'.repeat(64),
        fingerprint: '0'.repeat(64),
        fingerprintVersion: 2,
        directoryId: 'dummy',
        profile: 'group-common',
        projectedAt: Date.now()
      }
    }
  }))
  const lookupN4 = { ...lookupWithCli, cliPath: path.join(root, 'orca-ide-n4') }
  const kwN4 = await main.runKeepWarmBootstrap(null, {
    hubHome: freshHubHome,
    orcaUserDataDir: orcaUserData,
    pluginRootDir: path.join(orcaUserData, 'plugins', 'lixeo.bots-context-hub', newHash),
    activeLookup: lookupN4,
    runTools: async () => JSON.stringify({
      ok: true,
      result: { own: [{ name: 'bots-context-hub', remote: false, detail: `${process.execPath} ${resolveShimPaths({ hubHome: freshHubHome }).mcpShimPath}` }], inherited: [], problems: {} }
    })
  })
  assert.equal(kwN4.statusBarText, 'Hub · 2/2')
})
