// Skills Vault durable transaction, crash recovery, migration, and tree fingerprint tests.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import {
  applyBotProjection,
  applyBotRecovery,
  applyVaultMaintenance,
  archiveSkills,
  clearBotProjection,
  computePackageManifestAndHash,
  previewArchiveSkills,
  previewBotProjection,
  previewBotRecovery,
  previewClearBotProjection,
  previewRestoreSkills,
  previewVaultMaintenance,
  readVaultManifest,
  restoreSkills,
  scanSkillInventory
} from './skills-store.mjs'
import {
  abortSkillOperation,
  createIsolatedSkillEnv,
  interceptNativeMove,
  seedSkill
} from './tests/helpers.mjs'

describe('v0.2.0 skills-store.mjs durable Vault/Bot transactions & crash recovery', () => {
  test('Round 4: Vault resumes durable intent, workspace creation, partial copying and atomic publication', (t) => {
    const fx = createIsolatedSkillEnv()
    const id = 'restore-proof'
    const target = seedSkill(fx.globalSkillsDir, id, '# Original', { references: { 'note.md': 'reference bytes' } })
    const source = path.join(fx.vaultDir, 'skills', id)
    const manifestFile = path.join(fx.vaultDir, 'vault-manifest.json')
    assert.equal(archiveSkills([id], fx.opts).items[0].status, 'committed')
    const restore = ['restoreSkills', [[id]]]

    abortSkillOperation(fx, restore, 'intent-temp', manifestFile)
    const tempRecord = fs.readdirSync(fx.vaultDir).find((name) => name.startsWith('vault-manifest.json.tmp.'))
    assert.ok(tempRecord)
    const unrelatedRecord = path.join(fx.vaultDir, 'vault-manifest.json.tmp.manual')
    fs.writeFileSync(unrelatedRecord, 'unverified file')
    assert.equal(readVaultManifest(fx.opts).archived[id].operation, undefined)
    abortSkillOperation(fx, restore, 'intent', manifestFile)
    assert.equal(fs.existsSync(path.join(fx.vaultDir, tempRecord)), false)
    assert.equal(fs.readFileSync(unrelatedRecord, 'utf8'), 'unverified file')
    assert.equal(readVaultManifest(fx.opts).archived[id].operation.workspace.id, null)
    assert.deepEqual(fs.readdirSync(fx.globalSkillsDir), [])

    abortSkillOperation(fx, restore, 'workspace')
    const reserved = readVaultManifest(fx.opts).archived[id].operation.backupWorkspace
    assert.equal(reserved.id, null)
    const unproved = path.join(fx.vaultDir, 'skills', reserved.name)
    fs.writeFileSync(path.join(unproved, 'manual.txt'), 'retained scratch')

    abortSkillOperation(fx, restore, 'copy')
    assert.equal(fs.existsSync(target), false)
    assert.equal(readVaultManifest(fx.opts).archived[id].operation.targetId, null)

    const stopRace = interceptNativeMove(t, target, () => fs.mkdirSync(target))
    try {
      const result = restoreSkills([id], fx.opts)
      assert.equal(result.items[0].status, 'recoverable_error')
      assert.equal(result.errors[0].reason, 'DESTINATION_EXISTS')
      assert.deepEqual(fs.readdirSync(target), [])
    } finally {
      stopRace()
    }
    seedSkill(fx.globalSkillsDir, id, '# Original', { references: { 'note.md': 'reference bytes' } })
    assert.equal(previewRestoreSkills([id], fx.opts).conflicts[0].reason, 'already_exists_in_global')
    fs.rmSync(target, { recursive: true })

    abortSkillOperation(fx, restore, 'publish', target)
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Original')
    assert.equal(fs.readFileSync(path.join(target, 'references', 'note.md'), 'utf8'), 'reference bytes')
    assert.equal(fs.existsSync(source), true)
    const result = restoreSkills([id], fx.opts)
    assert.equal(result.items[0].status, 'committed')
    assert.equal(result.items[0].reason, 'UNVERIFIED_SCRATCH_RETAINED')
    assert.deepEqual(result.cleanupPending, [])
    assert.equal(fs.existsSync(source), false)
    assert.equal(fs.readFileSync(path.join(unproved, 'manual.txt'), 'utf8'), 'retained scratch')
    assert.deepEqual(fs.readdirSync(fx.globalSkillsDir), [id])
  })

  test('Round 4: Vault cleanup ignores committed package and alias edits and removes only owned private backups', (t) => {
    const fx = createIsolatedSkillEnv()
    const id = 'restore-clean'
    const target = seedSkill(fx.globalSkillsDir, id, '# Original')
    const alias = path.join(fx.aliasClaudeDir, id)
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(archiveSkills([id], fx.opts).items[0].status, 'committed')
    const remove = fs.rmSync
    const stopCleanup = t.mock.method(fs, 'rmSync', (file, options) => {
      if (path.basename(file) === 'old') throw Object.assign(new Error('synthetic cleanup failure'), { code: 'EPERM' })
      return remove(file, options)
    })
    try {
      const result = restoreSkills([id], fx.opts)
      assert.equal(result.restored[0].status, 'committed')
      assert.deepEqual(result.partial, [])
      assert.deepEqual(result.cleanupPending, [id])
    } finally {
      stopCleanup.mock.restore()
    }
    const { backupWorkspace } = readVaultManifest(fx.opts).archived[id].operation
    const backup = path.join(fx.vaultDir, 'skills', backupWorkspace.name, 'old')
    fs.writeFileSync(path.join(target, 'SKILL.md'), '# Manually edited after commit')
    assert.equal(fs.readFileSync(path.join(backup, 'SKILL.md'), 'utf8'), '# Original')
    fs.unlinkSync(alias)
    fs.writeFileSync(alias, 'manual alias content')
    const preview = previewRestoreSkills('all', fx.opts)
    assert.equal(preview.toRestore[0].cleanupOnly, true)
    assert.deepEqual(preview.aliasLinksToRestore, [])
    assert.deepEqual(preview.conflicts, [])

    const rename = fs.renameSync
    const manifestFile = path.join(fx.vaultDir, 'vault-manifest.json')
    const stopFinalize = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === manifestFile && !JSON.parse(fs.readFileSync(from, 'utf8')).archived[id]) {
        throw Object.assign(new Error('synthetic final record failure'), { code: 'EPERM' })
      }
      return rename(from, to)
    })
    try {
      assert.deepEqual(restoreSkills([id], fx.opts).cleanupPending, [id])
      assert.equal(fs.existsSync(backup), false)
    } finally {
      stopFinalize.mock.restore()
    }
    assert.deepEqual(restoreSkills([id], fx.opts).cleanupPending, [])
    assert.deepEqual(restoreSkills('all', fx.opts).restored, [])
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Manually edited after commit')
    assert.equal(fs.readFileSync(alias, 'utf8'), 'manual alias content')
  })

  test('Round 4: Bot resumes initial reservation, update and committed cleanup while preserving manual contents', (t) => {
    const fx = createIsolatedSkillEnv()
    const bot = path.join(fx.botsDir, 'fixture-bot')
    const skills = path.join(bot, 'skills')
    const source = seedSkill(fx.globalSkillsDir, 'managed', '# Old')
    seedSkill(fx.globalSkillsDir, 'extra', '# Extra')
    fs.mkdirSync(bot)
    const metadata = JSON.stringify({ id: 'synthetic-private-id', name: 'Fixture Bot' })
    fs.writeFileSync(path.join(bot, 'bot.json'), metadata)
    abortSkillOperation(fx, ['applyBotProjection', ['fixture-bot', ['managed'], null]], 'publish', skills)
    assert.deepEqual(fs.readdirSync(skills), [])
    assert.deepEqual(applyBotProjection('fixture-bot', ['managed'], null, fx.opts).added, ['managed'])

    const manual = seedSkill(skills, 'manual', '# Hand written')
    const entryPoint = path.join(skills, 'managed', 'SKILL.md')
    fs.writeFileSync(path.join(source, 'SKILL.md'), '# New')
    const stopPublication = interceptNativeMove(t, path.dirname(entryPoint), () => ({ status: 13 }))
    try {
      const result = applyBotProjection('fixture-bot', ['managed', 'extra'], null, fx.opts)
      assert.deepEqual(result.updated, [])
      assert.deepEqual(result.items.map(({ status }) => status), ['recoverable_error', 'skipped'])
      const workspace = fs.readdirSync(bot).find((name) => name.startsWith('.orca-skill-txn-'))
      assert.equal(fs.readFileSync(path.join(bot, workspace, 'old', 'SKILL.md'), 'utf8'), '# Old')
      assert.equal(fs.existsSync(path.join(skills, 'extra')), false)
    } finally {
      stopPublication()
    }

    const preview = previewBotProjection('fixture-bot', ['managed', 'extra'], null, fx.opts)
    assert.deepEqual(preview.recovery, { skillId: 'managed', kind: 'update' })
    assert.throws(() => previewClearBotProjection('fixture-bot', fx.opts), { code: 'RECOVERY_PENDING' })
    const journal = path.join(bot, '.orca-skill-transaction.json')
    const rename = fs.renameSync
    const stopCleanupRecord = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === journal && JSON.parse(fs.readFileSync(from, 'utf8')).phase === 'cleanup') {
        throw Object.assign(new Error('synthetic cleanup record failure'), { code: 'EPERM' })
      }
      return rename(from, to)
    })
    try {
      const result = applyBotProjection('fixture-bot', ['managed', 'extra'], null, {
        ...fx.opts, expectedPlanHash: preview.planHash
      })
      assert.deepEqual(result.updated, ['managed'])
      assert.deepEqual(result.cleanupPending, ['managed'])
      assert.equal(result.items[0].status, 'committed')
    } finally {
      stopCleanupRecord.mock.restore()
    }
    const pending = JSON.parse(fs.readFileSync(journal, 'utf8'))
    const backup = path.join(bot, pending.workspace.name, 'old', 'SKILL.md')
    fs.writeFileSync(entryPoint, '# Bot manual edit')
    assert.equal(fs.readFileSync(backup, 'utf8'), '# Old')
    assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), '# New')
    const resume = previewBotProjection('fixture-bot', ['managed'], null, fx.opts)
    assert.deepEqual(resume.recovery, { skillId: 'managed', kind: 'cleanup' })
    assert.deepEqual(resume.toUpdate, [])
    assert.deepEqual(applyBotProjection('fixture-bot', ['managed'], null, {
      ...fx.opts, expectedPlanHash: resume.planHash
    }).cleanupPending, [])
    assert.equal(fs.readFileSync(entryPoint, 'utf8'), '# Bot manual edit')
    assert.equal(fs.existsSync(journal), false)
    assert.equal(previewClearBotProjection('fixture-bot', fx.opts).manualConflicts[0].reason, 'MANUAL_MODIFICATION_CONFLICT')

    assert.deepEqual(applyBotProjection('fixture-bot', ['managed', 'extra'], null, fx.opts).added, ['extra'])
    const manifestFile = path.join(skills, '.orca-skill-managed.json')
    const stopClear = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === manifestFile) throw Object.assign(new Error('synthetic clear commit failure'), { code: 'EPERM' })
      return rename(from, to)
    })
    try {
      const clear = clearBotProjection('fixture-bot', fx.opts)
      assert.deepEqual(clear.removed, [])
      assert.equal(clear.items[0].status, 'recoverable_error')
      assert.equal(fs.existsSync(path.join(skills, 'extra')), false)
    } finally {
      stopClear.mock.restore()
    }
    const replacement = seedSkill(skills, 'extra', '# Manual replacement')
    const resumeClear = previewClearBotProjection('fixture-bot', fx.opts)
    assert.deepEqual(resumeClear.recovery, { skillId: 'extra', kind: 'remove' })
    assert.deepEqual(clearBotProjection('fixture-bot', fx.opts).removed, ['extra'])
    assert.equal(fs.readFileSync(path.join(replacement, 'SKILL.md'), 'utf8'), '# Manual replacement')

    fs.rmSync(path.dirname(entryPoint), { recursive: true })
    const clear = previewClearBotProjection('fixture-bot', fx.opts)
    assert.equal(clear.toRemove[0].registryOnly, true)
    assert.deepEqual(clearBotProjection('fixture-bot', { ...fx.opts, expectedPlanHash: clear.planHash }).removed, ['managed'])
    assert.equal(fs.readFileSync(path.join(manual, 'SKILL.md'), 'utf8'), '# Hand written')
    assert.equal(fs.readFileSync(path.join(bot, 'bot.json'), 'utf8'), metadata)
    assert.deepEqual(fs.readdirSync(bot), ['bot.json', 'skills'])
  })

  test('Round 4: committed Vault fingerprints cover empty directories and legacy records stay visible and untouched', () => {
    const fx = createIsolatedSkillEnv()
    const primary = seedSkill(fx.globalSkillsDir, 'tree-fixture', '# Tree bytes')
    fs.mkdirSync(path.join(primary, 'empty'))
    assert.equal(archiveSkills(['tree-fixture'], fx.opts).items[0].status, 'committed')
    const manifestFile = path.join(fx.vaultDir, 'vault-manifest.json')
    const committed = readVaultManifest(fx.opts).archived['tree-fixture']
    assert.equal(committed.fingerprintVersion, 1)
    assert.match(committed.treeFingerprint, /^[a-f0-9]{64}$/)
    assert.equal(committed.operation, undefined)

    const vaultSkills = path.join(fx.vaultDir, 'skills')
    const stored = path.join(vaultSkills, 'tree-fixture')
    fs.rmdirSync(path.join(stored, 'empty'))
    assert.equal(computePackageManifestAndHash(stored).packageSha256, committed.packageSha256)
    const edited = previewRestoreSkills(['tree-fixture'], fx.opts)
    assert.deepEqual(edited.toRestore, [])
    assert.equal(edited.conflicts[0].reason, 'RECOVERY_CONFLICT')
    assert.deepEqual(restoreSkills(['tree-fixture'], fx.opts).restored, [])
    assert.equal(fs.existsSync(primary), false)
    const bot = path.join(fx.botsDir, 'tree-bot')
    fs.mkdirSync(bot)
    fs.writeFileSync(path.join(bot, 'bot.json'), '{}')
    assert.equal(previewBotProjection('tree-bot', ['tree-fixture'], null, fx.opts).manualConflicts[0].reason, 'RECOVERY_CONFLICT')
    assert.equal(fs.existsSync(path.join(bot, 'skills')), false)
    fs.mkdirSync(path.join(stored, 'empty'))
    assert.equal(restoreSkills(['tree-fixture'], fx.opts).restored[0].status, 'committed')
    assert.deepEqual(fs.readdirSync(path.join(primary, 'empty')), [])

    const legacy = [
      ['legacy-v1', undefined, 'committed'],
      ['legacy-pending-archive', true, 'pending_cleanup'],
      ['legacy-pending-restore', true, 'pending_alias_restore']
    ]
    const archived = {}
    for (const [id, hasFileDigest, state] of legacy) {
      const pkg = seedSkill(vaultSkills, id, '# Historical package')
      const hashes = computePackageManifestAndHash(pkg)
      archived[id] = { skillId: id, state, sha256: hashes.skillMdSha256,
        packageSha256: hasFileDigest ? hashes.packageSha256 : undefined }
    }
    seedSkill(fx.globalSkillsDir, 'legacy-pending-restore', '# Manually kept historical copy')
    fs.writeFileSync(manifestFile, JSON.stringify({ version: 2, revision: 1, archived }))
    const originalManifest = fs.readFileSync(manifestFile)
    const inventory = scanSkillInventory(fx.opts)
    assert.deepEqual(inventory.pendingVaultOperations, [
      { skillId: 'legacy-pending-archive', action: 'archive', phase: 'legacy', canExit: false },
      { skillId: 'legacy-pending-restore', action: 'restore', phase: 'legacy', canExit: false }
    ])
    assert.equal(inventory.vaultSkills.find(({ skillId }) => skillId === 'legacy-v1').manifestState, 'legacy')
    assert.ok(previewRestoreSkills('all', fx.opts).conflicts.every(({ reason }) => reason === 'LEGACY_MANIFEST'))
    assert.deepEqual(restoreSkills('all', fx.opts).restored, [])
    assert.deepEqual(fs.readFileSync(manifestFile), originalManifest)
    assert.equal(fs.readFileSync(path.join(fx.globalSkillsDir, 'legacy-pending-restore', 'SKILL.md'), 'utf8'),
      '# Manually kept historical copy')
  })

  test('Round 4: an older finalizing archive with recorded ownership can finish cleanup and retain its recorded tree digest', (t) => {
    const fx = createIsolatedSkillEnv()
    const id = 'previous-finalizing'
    const original = seedSkill(fx.globalSkillsDir, id, '# Archived before upgrade')
    fs.mkdirSync(path.join(original, 'empty'))
    const remove = fs.rmdirSync
    const stopCleanup = t.mock.method(fs, 'rmdirSync', (file, options) => {
      if (path.basename(file).startsWith('.orca-skill-txn-')) throw Object.assign(new Error('synthetic old cleanup failure'), { code: 'EPERM' })
      return remove(file, options)
    })
    try {
      assert.deepEqual(archiveSkills([id], fx.opts).cleanupPending, [id])
    } finally {
      stopCleanup.mock.restore()
    }
    const vaultSkills = path.join(fx.vaultDir, 'skills')
    const manifest = readVaultManifest(fx.opts)
    const entry = manifest.archived[id]
    const { operation } = entry
    const pkg = computePackageManifestAndHash(path.join(vaultSkills, id))
    const digest = createHash('sha256').update(JSON.stringify([pkg.packageSha256, pkg.directories])).digest('hex')
    entry.state = 'pending_cleanup'
    delete entry.fingerprintVersion
    delete entry.treeFingerprint
    delete operation.version
    delete operation.staging
    operation.phase = 'finalizing'
    operation.fingerprint = digest
    const unknown = path.join(vaultSkills, operation.workspace.name, 'new')
    fs.mkdirSync(unknown)
    fs.writeFileSync(path.join(unknown, 'manual.txt'), 'unverified legacy scratch')
    const manifestFile = path.join(fx.vaultDir, 'vault-manifest.json')
    fs.writeFileSync(manifestFile, JSON.stringify(manifest))

    const plan = previewArchiveSkills([id], fx.opts)
    assert.equal(plan.toArchive[0].cleanupOnly, true)
    assert.equal(archiveSkills([id], fx.opts).items[0].reason, 'UNVERIFIED_SCRATCH_RETAINED')
    const upgraded = readVaultManifest(fx.opts).archived[id]
    assert.equal(upgraded.state, 'committed')
    assert.equal(upgraded.fingerprintVersion, 0)
    assert.equal(upgraded.treeFingerprint, digest)
    assert.equal(upgraded.operation, undefined)
    assert.equal(fs.readFileSync(path.join(unknown, 'manual.txt'), 'utf8'), 'unverified legacy scratch')
    assert.deepEqual(scanSkillInventory(fx.opts).retainedVaultSkills, [id])
    assert.equal(restoreSkills([id], fx.opts).restored[0].status, 'committed')
    assert.deepEqual(fs.readdirSync(path.join(original, 'empty')), [])
  })

  test('Round 5: publish preflight rejects unsupported storage and a cross-volume Bot before creating records', (t) => {
    const fx = createIsolatedSkillEnv()
    const source = seedSkill(fx.globalSkillsDir, 'fixture-volume', '# Original')
    const original = childProcess.spawnSync
    const unsupported = t.mock.method(childProcess, 'spawnSync', (...args) => {
      if (args[2]?.env?.BCH_MOVE_PROBE === '1') return { status: 12 }
      return original(...args)
    })
    syncBuiltinESMExports()
    const before = fs.readdirSync(fx.root).sort()
    try {
      const result = archiveSkills(['fixture-volume'], fx.opts)
      assert.equal(result.items[0].reason, 'PUBLISH_UNSUPPORTED')
      assert.deepEqual(result.archived, [])
      assert.deepEqual(fs.readdirSync(fx.root).sort(), before)
      assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), '# Original')
    } finally {
      unsupported.mock.restore()
      syncBuiltinESMExports()
    }

    const bot = path.join(fx.botsDir, 'volume-bot')
    const skills = path.join(bot, 'skills')
    fs.mkdirSync(skills, { recursive: true })
    fs.writeFileSync(path.join(bot, 'bot.json'), '{}')
    const manual = seedSkill(skills, 'manual', '# Hand written')
    const stat = fs.lstatSync
    const junctionVolume = t.mock.method(fs, 'lstatSync', (file, options) => {
      const entry = stat(file, options)
      if (file === skills && options?.bigint) entry.dev += 1n
      return entry
    })
    try {
      const preview = previewBotProjection('volume-bot', ['fixture-volume'], null, fx.opts)
      assert.deepEqual(preview.toAdd, [])
      assert.equal(preview.manualConflicts[0].reason, 'PUBLISH_CROSS_VOLUME')
      const applied = applyBotProjection('volume-bot', ['fixture-volume'], null, fx.opts)
      assert.equal(applied.items[0].reason, 'PUBLISH_CROSS_VOLUME')
    } finally {
      junctionVolume.mock.restore()
    }
    assert.deepEqual(fs.readdirSync(bot).sort(), ['bot.json', 'skills'])
    assert.deepEqual(fs.readdirSync(skills), ['manual'])
    assert.equal(fs.readFileSync(path.join(manual, 'SKILL.md'), 'utf8'), '# Hand written')

    const opts = { ...fx.opts, vaultDir: path.join(fx.root, 'absent-lock-parent', 'vault') }
    seedSkill(fx.globalSkillsDir, 'second-package', '# Approved')
    const approved = previewArchiveSkills(['fixture-volume', 'second-package'], opts)
    fs.writeFileSync(path.join(source, 'SKILL.md'), '# Edited after approval')
    assert.throws(() => archiveSkills(['fixture-volume', 'second-package'], {
      ...opts, expectedRevision: approved.manifestRevision, expectedVaultPlans: approved.planHashes
    }), { code: 'PREVIEW_STALE' })
    assert.equal(fs.existsSync(path.dirname(opts.vaultDir)), false)
  })

  test('Round 5: an unfinished Bot update can recover its proven prior copy without deleting a manual occupant', (t) => {
    const fx = createIsolatedSkillEnv()
    const bot = path.join(fx.botsDir, 'exit-bot')
    const source = seedSkill(fx.globalSkillsDir, 'managed-exit', '# Previous')
    fs.mkdirSync(bot)
    fs.writeFileSync(path.join(bot, 'bot.json'), '{}')
    assert.deepEqual(applyBotProjection('exit-bot', ['managed-exit'], null, fx.opts).added, ['managed-exit'])
    const skills = path.join(bot, 'skills')
    const target = path.join(skills, 'managed-exit')
    fs.writeFileSync(path.join(source, 'SKILL.md'), '# New')
    const stop = interceptNativeMove(t, target, () => ({ status: 12 }))
    try {
      const attempt = applyBotProjection('exit-bot', ['managed-exit'], null, fx.opts)
      assert.equal(attempt.items[0].status, 'recoverable_error')
      assert.equal(attempt.items[0].reason, 'PUBLISH_UNSUPPORTED')
    } finally {
      stop()
    }
    fs.writeFileSync(path.join(source, 'SKILL.md'), '# Later source edit')
    const blockedRetry = previewBotProjection('exit-bot', ['managed-exit'], null, fx.opts)
    assert.equal(blockedRetry.manualConflicts[0].reason, 'SOURCE_CHANGED')
    assert.deepEqual(blockedRetry.toUpdate, [])
    const oldPreview = previewBotRecovery('exit-bot', fx.opts)
    assert.equal(oldPreview.mode, 'restore_original')
    seedSkill(skills, 'managed-exit', '# Manual blocking recovery')
    assert.throws(() => applyBotRecovery('exit-bot', { ...fx.opts, expectedPlanHash: oldPreview.planHash }), { code: 'PREVIEW_STALE' })
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Manual blocking recovery')
    assert.equal(previewBotRecovery('exit-bot', fx.opts).mode, 'release')
    fs.rmSync(target, { recursive: true })

    const recovery = previewBotRecovery('exit-bot', fx.opts)
    const done = applyBotRecovery('exit-bot', { ...fx.opts, expectedPlanHash: recovery.planHash })
    assert.equal(done.mode, 'restore_original')
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Previous')
    assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), '# Later source edit')
    assert.equal(fs.existsSync(path.join(bot, '.orca-skill-transaction.json')), false)
    assert.throws(() => applyBotRecovery('exit-bot', { ...fx.opts, expectedPlanHash: recovery.planHash }), { code: 'PREVIEW_STALE' })
    assert.deepEqual(previewClearBotProjection('exit-bot', fx.opts).toRemove.map((row) => row.skillId), ['managed-exit'])
  })

  test('Round 5: published and committed packages survive explicit Vault transaction exit', (t) => {
    const fx = createIsolatedSkillEnv()
    const target = seedSkill(fx.globalSkillsDir, 'vault-exit', '# Original')
    const alias = path.join(fx.aliasClaudeDir, 'vault-exit')
    fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(archiveSkills(['vault-exit'], fx.opts).items[0].status, 'committed')

    const beforeRestore = previewVaultMaintenance('vault-exit', 'recover', fx.opts)
    assert.equal(beforeRestore.reason, 'NO_PENDING_OPERATION')
    assert.throws(() => applyVaultMaintenance('vault-exit', 'recover', { ...fx.opts, expectedPlanHash: beforeRestore.planHash }),
      { code: 'NO_PENDING_OPERATION' })

    const symlink = fs.symlinkSync
    const stopLink = t.mock.method(fs, 'symlinkSync', (from, to, type) => {
      if (to === alias) throw Object.assign(new Error('fixture link unavailable'), { code: 'EPERM' })
      return symlink(from, to, type)
    })
    try {
      assert.equal(restoreSkills(['vault-exit'], fx.opts).items[0].reason, 'ALIAS_PENDING')
    } finally {
      stopLink.mock.restore()
    }
    fs.writeFileSync(path.join(target, 'SKILL.md'), '# Public package manually edited')
    fs.writeFileSync(alias, 'manual alias')
    const recovery = previewVaultMaintenance('vault-exit', 'recover', fx.opts)
    assert.equal(recovery.mode, 'release')
    assert.equal(applyVaultMaintenance('vault-exit', 'recover', { ...fx.opts, expectedPlanHash: recovery.planHash }).retained, true)
    assert.equal(readVaultManifest(fx.opts).archived['vault-exit'].state, 'committed')
    assert.equal(readVaultManifest(fx.opts).archived['vault-exit'].operation, undefined)
    assert.equal(fs.readFileSync(path.join(fx.vaultDir, 'skills', 'vault-exit', 'SKILL.md'), 'utf8'), '# Original')
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), '# Public package manually edited')
    assert.equal(fs.readFileSync(alias, 'utf8'), 'manual alias')
    assert.deepEqual(scanSkillInventory(fx.opts).retainedVaultSkills, ['vault-exit'])
    assert.throws(() => applyVaultMaintenance('vault-exit', 'recover', { ...fx.opts, expectedPlanHash: recovery.planHash }),
      { code: 'PREVIEW_STALE' })
  })

  test('Round 5: Vault migration requires historically corroborated independent bytes and a matching directory tree', () => {
    const fx = createIsolatedSkillEnv()
    const id = 'legacy-move'
    const source = seedSkill(fx.globalSkillsDir, id, '# Legacy', { references: { 'é.md': 'history' } })
    fs.mkdirSync(path.join(source, 'empty'))
    assert.equal(archiveSkills([id], fx.opts).items[0].status, 'committed')
    const manifestFile = path.join(fx.vaultDir, 'vault-manifest.json')
    const manifest = readVaultManifest(fx.opts)
    const entry = manifest.archived[id]
    delete entry.treeFingerprint
    delete entry.fingerprintVersion
    fs.writeFileSync(manifestFile, JSON.stringify(manifest))

    const bot = path.join(fx.botsDir, 'migration-bot')
    fs.mkdirSync(bot)
    fs.writeFileSync(path.join(bot, 'bot.json'), '{}')
    const initialManifest = fs.readFileSync(manifestFile)
    assert.equal(previewRestoreSkills([id], fx.opts).conflicts[0].reason, 'LEGACY_MANIFEST')
    assert.equal(previewBotProjection('migration-bot', [id], null, fx.opts).manualConflicts[0].reason, 'LEGACY_MANIFEST')
    assert.deepEqual(applyBotProjection('migration-bot', [id], null, fx.opts).added, [])
    assert.deepEqual(fs.readFileSync(manifestFile), initialManifest)
    assert.equal(previewVaultMaintenance(id, 'migrate', fx.opts).reason, 'MIGRATION_SOURCE_UNVERIFIED')

    seedSkill(fx.globalSkillsDir, id, '# Legacy', { references: { 'é.md': 'history' } })
    assert.equal(previewArchiveSkills([id], fx.opts).conflicts[0].reason, 'LEGACY_MANIFEST')
    const archived = path.join(fx.vaultDir, 'skills', id)
    const absent = path.join(fx.vaultDir, 'fixture-relocated')
    fs.renameSync(archived, absent)
    assert.equal(previewBotProjection('migration-bot', [id], null, fx.opts).manualConflicts[0].reason, 'LEGACY_MANIFEST')
    fs.renameSync(absent, archived)
    assert.equal(previewVaultMaintenance(id, 'migrate', fx.opts).reason, 'MIGRATION_SOURCE_UNVERIFIED')
    fs.mkdirSync(path.join(source, 'empty'))
    const reference = path.join(source, 'references', 'é.md')
    fs.unlinkSync(reference)
    fs.linkSync(path.join(archived, 'references', 'é.md'), reference)
    assert.equal(previewVaultMaintenance(id, 'migrate', fx.opts).reason, 'MIGRATION_SOURCE_UNVERIFIED')
    fs.unlinkSync(reference)
    fs.writeFileSync(reference, 'history')
    const approved = previewVaultMaintenance(id, 'migrate', fx.opts)
    assert.equal(approved.reason, null)
    fs.writeFileSync(reference, 'edited')
    assert.throws(() => applyVaultMaintenance(id, 'migrate', { ...fx.opts, expectedPlanHash: approved.planHash }),
      { code: 'PREVIEW_STALE' })
    fs.writeFileSync(reference, 'history')
    const fresh = previewVaultMaintenance(id, 'migrate', fx.opts)
    assert.equal(applyVaultMaintenance(id, 'migrate', { ...fx.opts, expectedPlanHash: fresh.planHash }).mode, 'migrate')
    assert.equal(readVaultManifest(fx.opts).archived[id].fingerprintVersion, 1)
    assert.equal(previewBotProjection('migration-bot', [id], null, fx.opts).toAdd[0].source, 'vault')
    assert.equal(previewRestoreSkills([id], fx.opts).conflicts[0].reason, 'already_exists_in_global')
    assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), '# Legacy')
  })

  test('Round 5: a different locale file order does not invalidate a versioned tree fingerprint', (t) => {
    const fx = createIsolatedSkillEnv()
    const id = 'sort-proof'
    seedSkill(fx.globalSkillsDir, id, '# Same contents', { references: { 'a.md': 'a', 'ä.md': 'umlaut', 'z.md': 'z' } })
    assert.equal(archiveSkills([id], fx.opts).archived.length, 1)
    const bot = path.join(fx.botsDir, 'sort-bot')
    fs.mkdirSync(bot)
    fs.writeFileSync(path.join(bot, 'bot.json'), '{}')
    assert.deepEqual(applyBotProjection('sort-bot', [id], null, fx.opts).added, [id])
    const stored = path.join(fx.vaultDir, 'skills', id)
    const previousDigest = computePackageManifestAndHash(stored).packageSha256
    const compare = String.prototype.localeCompare
    const reordered = t.mock.method(String.prototype, 'localeCompare', function (other, ...args) {
      return -compare.call(this, other, ...args)
    })
    try {
      assert.notEqual(computePackageManifestAndHash(stored).packageSha256, previousDigest)
      assert.equal(previewRestoreSkills([id], fx.opts).toRestore.length, 1)
      const projection = previewBotProjection('sort-bot', [id], null, fx.opts)
      assert.equal(projection.toKeep.length, 1)
      assert.deepEqual(projection.manualConflicts, [])
    } finally {
      reordered.mock.restore()
    }
  })
})
