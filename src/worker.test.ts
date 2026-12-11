// Worker tests for Bots Context Hub (100% isolated in temp directories).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mountWorker, test } from 'orca/testing'
import { openStore } from '../mcp/store.mjs'
import * as main from './worker'

const ENV_KEYS = [
  'BOTS_CONTEXT_HUB_DB',
  'BOTS_CONTEXT_HUB_BOTS_DIR',
  'BOTS_CONTEXT_HUB_ORCA_APPDATA',
  'BOTS_CONTEXT_HUB_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_ACTIVE_BOTS',
  'BOTS_CONTEXT_HUB_NOW_ISO'
] as const

const savedEnv = new Map<string, string | undefined>()
const tempDirs: string[] = []

function createTempRoot(): string {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-worker-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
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

test('P1-01: PowerShell 5.1 parses command with U+2019 O’Neil, spaces, Chinese paths, and --environment local into exact 7 argv tokens', () => {
  if (process.platform !== 'win32') return
  const cmd = main.formatBotToolsAddCommand(
    'C:\\Users\\O\u2019Neil\\中文 path\\bots-context-hub\\mcp\\server.mjs',
    'O\u2019Neil-Bot',
    'C:\\Program Files\\nodejs\\node.exe'
  )
  assert.ok(cmd.startsWith('orca bot tools add '))
  const argsTail = cmd.slice('orca bot tools add '.length)
  const probeScript = `node -e "console.log(JSON.stringify(process.argv.slice(1)))" ${argsTail}`
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', probeScript], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true
  }).trim()
  const parsed = JSON.parse(out) as string[]
  assert.deepEqual(parsed, [
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\O\u2019Neil\\中文 path\\bots-context-hub\\mcp\\server.mjs"',
    '--name',
    'bots-context-hub',
    '--bot',
    'O\u2019Neil-Bot',
    '--environment',
    'local'
  ])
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
  store.close()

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
    assert.ok(live?.registerCommand?.includes("--bot 'id-codex-live' --environment local"))
    assert.equal(live?.registerCommand?.includes('Stale-Disk-Name'), false)

    assert.equal(fake?.activeInOrca, false)
    assert.equal(fake?.registerCommand, null)
    assert.equal(fake?.hasSoulDiscipline, false)

    // When active bot list is empty or unavailable -> NO disk bot gets activeInOrca or registerCommand!
    process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS = '[]'
    const emptyListAudit = await worker.request('compliance.audit')
    assert.equal(emptyListAudit.activeBotCheckAvailable, true)
    assert.equal(emptyListAudit.activeBots, 0)
    assert.ok(emptyListAudit.bots.every((b) => !b.activeInOrca && b.registerCommand === null))

    delete process.env.BOTS_CONTEXT_HUB_ACTIVE_BOTS
    const unavailAudit = await worker.request('compliance.audit')
    assert.equal(unavailAudit.activeBotCheckAvailable, false)
    assert.equal(unavailAudit.activeBots, 0)
    assert.ok(unavailAudit.bots.every((b) => !b.activeInOrca && b.registerCommand === null))

    assert.deepEqual(worker.refusals, [])
  } finally {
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
