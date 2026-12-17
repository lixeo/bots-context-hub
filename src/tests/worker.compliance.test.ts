// Worker Tab 3 compliance audit, bot-tools concurrency, SOUL parsing, and stale hash detection tests.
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
