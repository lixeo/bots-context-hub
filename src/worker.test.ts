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
  'BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_ALIAS_DIRS',
  'BOTS_CONTEXT_HUB_SKILL_VAULT',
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
    assert.equal(inv.bots[0].activeInOrca, true)
    assert.equal(fs.existsSync(vaultDir), false)
    assert.equal(JSON.stringify(inv).includes(root), false)
    assert.equal(JSON.stringify(inv).includes('bot-builder-1'), false)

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
    assert.equal(JSON.stringify(projPreview).includes(root), false)
    assert.equal(JSON.stringify(projPreview).includes('bot-builder-1'), false)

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
    const { botHandle, displayName } = inventory.bots[0]
    assert.match(displayName, /^Bot \d+$/)
    const payload = JSON.stringify(inventory)
    for (const privateValue of [path.basename(root), privateId, botDirectoryName, 'Fixture Private Friendly Name']) {
      assert.ok(!payload.includes(privateValue))
    }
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
