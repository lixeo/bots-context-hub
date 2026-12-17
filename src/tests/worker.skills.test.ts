// Worker Tab 4 skill governance inventory, archive/restore, and role projection handler tests.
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
