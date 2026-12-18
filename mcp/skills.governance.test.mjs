// Skills governance, projection, hardlink protection, pagination, v0.5.0 multi-runtime, and B4/B6 tests.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { openStore } from './store.mjs'
import {
  createSessionState,
  handleJsonRpcMessage,
  MAX_RESPONSE_FRAME_BYTES
} from './server.mjs'
import {
  applyBotProjection,
  archiveSkills,
  clearBotProjection,
  computePackageManifestAndHash,
  getSkillContent,
  previewArchiveSkills,
  previewBotProjection,
  previewClearBotProjection,
  previewRestoreSkills,
  readVaultManifest,
  refreshVaultDisciplineSkill,
  resolveSkillPaths,
  resolveWindowsPowerShellPath,
  restoreSkills,
  scanSkillInventory,
  searchSkills,
  validateBotDirName,
  validateSkillId,
  withExclusiveLock
} from './skills-store.mjs'
import {
  createIsolatedSkillEnv,
  createMcpClient,
  hasLoneSurrogate,
  seedSkill,
  VALID_INIT_2025
} from './tests/helpers.mjs'

describe('skills governance, projection, multi-runtime roots & B4/B6 regressions', () => {
  test('archive -> MCP vault search/get -> lossless restore with alias junction preservation and non-matching real alias dir protection', async () => {
    const fx = createIsolatedSkillEnv()
    const skillDir = seedSkill(
      fx.globalSkillsDir,
      'orca-emulator',
      '---\nname: orca-emulator\ndescription: iOS Simulator control from inside Orca.\n---\n# iOS Simulator\nFull instructions.',
      { references: { 'sim.md': '# Sim\nRef content.' } }
    )

    // Create a valid alias link in aliasClaudeDir pointing to global skill
    const claudeLink = path.join(fx.aliasClaudeDir, 'orca-emulator')
    fs.symlinkSync(skillDir, claudeLink, process.platform === 'win32' ? 'junction' : 'dir')

    // Create an UNRELATED real directory with the same name in aliasGeminiDir -> MUST NEVER be deleted!
    const geminiRealDir = path.join(fx.aliasGeminiDir, 'orca-emulator')
    fs.mkdirSync(geminiRealDir, { recursive: true })
    fs.writeFileSync(path.join(geminiRealDir, 'MANUAL.txt'), 'keep me', 'utf8')

    // Dry-run preview must not modify disk
    const preview = previewArchiveSkills(['orca-emulator'], fx.opts)
    assert.equal(preview.dryRun, true)
    assert.equal(preview.toArchive.length, 1)
    assert.equal(preview.aliasLinksToRemove.length, 1)
    assert.ok(!JSON.stringify(preview).includes(fx.root))
    assert.equal(fs.existsSync(skillDir), true)
    assert.equal(fs.existsSync(claudeLink), true)

    // Execute archive
    const archived = archiveSkills(['orca-emulator'], fx.opts)
    assert.equal(archived.archived.length, 1)
    assert.equal(archived.removedAliasLabels.length, 1)
    assert.equal(archived.items[0].status, 'committed')
    assert.equal(fs.existsSync(skillDir), false)
    assert.equal(fs.existsSync(claudeLink), false)
    // Unrelated real directory in aliasGeminiDir MUST survive untouched!
    assert.equal(fs.readFileSync(path.join(geminiRealDir, 'MANUAL.txt'), 'utf8'), 'keep me')

    // Verify MCP skill_search & skill_get read directly from vault
    const client = createMcpClient(fx.dbPath, fx.env)
    try {
      await client.request('initialize', VALID_INIT_2025)
      client.notify('notifications/initialized', {})

      const sRes = await client.request('tools/call', {
        name: 'skill_search',
        arguments: { query: 'Simulator', source: 'vault' }
      })
      assert.equal(sRes.msg.result.structuredContent.count, 1)
      assert.equal(sRes.msg.result.structuredContent.hits[0].source, 'vault')

      const gRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'orca-emulator', source: 'auto' }
      })
      assert.equal(gRes.msg.result.structuredContent.source, 'vault')
      assert.match(gRes.msg.result.structuredContent.text, /Full instructions/)
    } finally {
      await client.close()
    }

    // Dry-run restore preview -> apply restore
    const restorePrev = previewRestoreSkills('all', fx.opts)
    assert.equal(restorePrev.toRestore.length, 1)
    assert.equal(restorePrev.aliasLinksToRestore.length, 1)

    const restored = restoreSkills('all', fx.opts)
    assert.equal(restored.restored.length, 1)
    assert.equal(restored.restoredAliasLabels.length, 1)
    assert.equal(restored.items[0].status, 'committed')
    assert.equal(fs.existsSync(path.join(skillDir, 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(skillDir, 'references', 'sim.md')), true)
    assert.equal(fs.lstatSync(claudeLink).isSymbolicLink(), true)
    assert.equal(fs.existsSync(path.join(fx.vaultDir, 'skills', 'orca-emulator')), false)
  })

  test('role profile projection writes managed real copies, reports missing skills without crashing, and strictly protects unmanaged manual skills', () => {
    const fx = createIsolatedSkillEnv()
    seedSkill(
      fx.globalSkillsDir,
      'bots-group-context-discipline',
      '---\nname: bots-group-context-discipline\ndescription: Discipline\n---\n# Discipline\nV1'
    )
    seedSkill(
      fx.globalSkillsDir,
      'tdd',
      '---\nname: tdd\ndescription: Test Driven Development\n---\n# TDD\nBody'
    )
    seedSkill(
      fx.globalSkillsDir,
      'typescript-best-practices',
      '---\nname: typescript-best-practices\ndescription: TS Best Practices\n---\n# TS\nGlobal version'
    )
    // Archive tdd to vault so projection resolves across both global and vault!
    archiveSkills(['tdd'], fx.opts)

    // Seed a bot with bot.json + a manual skill named typescript-best-practices
    const botDir = path.join(fx.botsDir, 'builder-bot')
    fs.mkdirSync(path.join(botDir, 'skills', 'typescript-best-practices'), { recursive: true })
    const origBotJson = JSON.stringify({ id: 'bot-1', name: 'Builder' })
    fs.writeFileSync(path.join(botDir, 'bot.json'), origBotJson, 'utf8')
    fs.writeFileSync(
      path.join(botDir, 'skills', 'typescript-best-practices', 'SKILL.md'),
      '# My Manual TS Skill',
      'utf8'
    )

    // Preview builder profile (bots-group-context-discipline, typescript-best-practices, tdd) + non-existent skill
    const prev = previewBotProjection(
      'builder-bot',
      ['bots-group-context-discipline', 'typescript-best-practices', 'tdd', 'nonexistent-skill'],
      'builder',
      fx.opts
    )
    assert.deepEqual(prev.toAdd.map((x) => x.skillId).sort(), ['bots-group-context-discipline', 'tdd'])
    assert.deepEqual(prev.missing, ['nonexistent-skill'])
    assert.equal(prev.manualConflicts.length, 1)
    assert.equal(prev.manualConflicts[0].skillId, 'typescript-best-practices')
    assert.equal(prev.manualConflicts[0].reason, 'manual_skill_conflict')

    // Apply projection
    const applied = applyBotProjection(
      'builder-bot',
      ['bots-group-context-discipline', 'typescript-best-practices', 'tdd', 'nonexistent-skill'],
      'builder',
      fx.opts
    )
    assert.deepEqual(applied.added.sort(), ['bots-group-context-discipline', 'tdd'])
    assert.equal(applied.manualConflicts.length, 1)

    // Verify projected skills are real directory copies (NOT symlinks)
    const tddDest = path.join(botDir, 'skills', 'tdd')
    assert.equal(fs.lstatSync(tddDest).isSymbolicLink(), false)
    assert.equal(fs.lstatSync(tddDest).isDirectory(), true)

    // Verify manual skill and bot.json are completely untouched
    assert.equal(
      fs.readFileSync(path.join(botDir, 'skills', 'typescript-best-practices', 'SKILL.md'), 'utf8'),
      '# My Manual TS Skill'
    )
    assert.equal(fs.readFileSync(path.join(botDir, 'bot.json'), 'utf8'), origBotJson)
    assert.equal(fs.existsSync(path.join(botDir, '.agents')), false)

    // Inventory distinguishes managed vs manual
    const inv = scanSkillInventory(fx.opts)
    const botInv = inv.bots.find((b) => b.dirName === 'builder-bot')
    assert.ok(botInv)
    assert.deepEqual(botInv.managedSkills.map((s) => s.skillId), ['bots-group-context-discipline', 'tdd'])
    assert.deepEqual(botInv.manualSkills, ['typescript-best-practices'])

    // Clear projection removes ONLY managed skills and preserves manual skill
    const cleared = clearBotProjection('builder-bot', fx.opts)
    assert.deepEqual(cleared.removed.sort(), ['bots-group-context-discipline', 'tdd'])
    assert.deepEqual(cleared.preservedManualSkills, ['typescript-best-practices'])
    assert.equal(fs.existsSync(tddDest), false)
    assert.equal(
      fs.readFileSync(path.join(botDir, 'skills', 'typescript-best-practices', 'SKILL.md'), 'utf8'),
      '# My Manual TS Skill'
    )
  })

  test('Round-2 B1/B2/B3/B4/B6/B7: manual modification conflict, corrupt manifest fail-closed, restore alias recovery, bad vault no global fallback, pre-disk -32602, and 64KiB cursor forward-progress', async (t) => {
    const fx = createIsolatedSkillEnv()

    // Seed global skills
    const s1Dir = seedSkill(fx.globalSkillsDir, 'tdd', '---\nname: tdd\ndescription: TDD\n---\n# TDD\nOriginal body')
    seedSkill(fx.globalSkillsDir, 'dual-skill', '---\nname: dual-skill\ndescription: Global healthy\n---\n# Global\nGood body')

    // 1. B1: Manual modification of a managed projected skill -> MANUAL_MODIFICATION_CONFLICT on both update and clear!
    const botDir = path.join(fx.botsDir, 'dev-bot')
    fs.mkdirSync(botDir, { recursive: true })
    fs.writeFileSync(path.join(botDir, 'bot.json'), JSON.stringify({ id: 'bot-dev', name: 'Dev' }), 'utf8')
    applyBotProjection('dev-bot', ['tdd'], 'builder', { ...fx.opts, expectedBotId: 'bot-dev' })

    // User manually edits projected tdd/SKILL.md on disk
    fs.writeFileSync(path.join(botDir, 'skills', 'tdd', 'SKILL.md'), '# User hand-edited TDD', 'utf8')
    const clearPrev = previewClearBotProjection('dev-bot', { ...fx.opts, expectedBotId: 'bot-dev' })
    assert.equal(clearPrev.toRemove.length, 0)
    assert.equal(clearPrev.manualConflicts.length, 1)
    assert.equal(clearPrev.manualConflicts[0].reason, 'MANUAL_MODIFICATION_CONFLICT')

    const clearRes = clearBotProjection('dev-bot', { ...fx.opts, expectedBotId: 'bot-dev' })
    assert.equal(clearRes.removed.length, 0)
    assert.equal(clearRes.manualConflicts[0].reason, 'MANUAL_MODIFICATION_CONFLICT')
    assert.equal(
      fs.readFileSync(path.join(botDir, 'skills', 'tdd', 'SKILL.md'), 'utf8'),
      '# User hand-edited TDD'
    )

    // 2. B2 + B3: Restore conflict does NOT overwrite existing global dir; alias conflict preserves Vault copy for retry!
    const aliasLink = path.join(fx.aliasClaudeDir, 'tdd')
    fs.symlinkSync(s1Dir, aliasLink, process.platform === 'win32' ? 'junction' : 'dir')
    archiveSkills(['tdd'], fx.opts)

    // Simulate someone recreating global tdd -> restore must report conflict and NOT overwrite
    fs.mkdirSync(s1Dir, { recursive: true })
    fs.writeFileSync(path.join(s1Dir, 'KEEP.txt'), 'do not overwrite', 'utf8')
    const conflictRestore = restoreSkills(['tdd'], fx.opts)
    assert.equal(conflictRestore.restored.length, 0)
    assert.equal(conflictRestore.conflicts[0].reason, 'already_exists_in_global')
    assert.equal(fs.readFileSync(path.join(s1Dir, 'KEEP.txt'), 'utf8'), 'do not overwrite')
    assert.equal(fs.existsSync(path.join(fx.vaultDir, 'skills', 'tdd', 'SKILL.md')), true)

    // The known alias blocker excludes the entire restore and leaves the original bytes intact.
    fs.rmSync(s1Dir, { recursive: true, force: true })
    fs.writeFileSync(aliasLink, 'blocking file', 'utf8')
    const blocked = previewRestoreSkills(['tdd'], fx.opts)
    assert.deepEqual(blocked.toRestore, [])
    assert.equal(blocked.conflicts[0].reason, 'alias_target_exists')
    assert.equal(restoreSkills(['tdd'], fx.opts).items[0].status, 'conflict')
    assert.equal(fs.existsSync(s1Dir), false)
    assert.equal(fs.readFileSync(aliasLink, 'utf8'), 'blocking file')
    assert.equal(fs.existsSync(path.join(fx.vaultDir, 'skills', 'tdd', 'SKILL.md')), true)

    // A link error during an otherwise permitted restore keeps a retryable copy.
    fs.unlinkSync(aliasLink)
    const symlink = fs.symlinkSync
    const failAlias = t.mock.method(fs, 'symlinkSync', (target, dest, kind) => {
      if (dest === aliasLink) throw Object.assign(new Error('synthetic alias failure'), { code: 'EPERM' })
      return symlink(target, dest, kind)
    })
    try {
      const partial = restoreSkills(['tdd'], fx.opts)
      assert.equal(partial.items[0].status, 'recoverable_error')
      assert.equal(partial.partial[0].pendingAliasCount, 1)
      assert.equal(fs.existsSync(path.join(s1Dir, 'SKILL.md')), true)
      assert.equal(fs.existsSync(path.join(fx.vaultDir, 'skills', 'tdd', 'SKILL.md')), true)
    } finally {
      failAlias.mock.restore()
    }
    const retryRestore = restoreSkills(['tdd'], fx.opts)
    assert.equal(retryRestore.items[0].status, 'committed')
    assert.equal(fs.lstatSync(aliasLink).isSymbolicLink(), true)
    assert.equal(fs.existsSync(path.join(fx.vaultDir, 'skills', 'tdd')), false)

    // 3. B4: Corrupt Vault entry in source='auto' MUST fail closed (NEVER silently fall back to Global!)
    const corruptVaultSkill = path.join(fx.vaultDir, 'skills', 'dual-skill')
    fs.mkdirSync(corruptVaultSkill, { recursive: true }) // Missing SKILL.md!

    const store = openStore({ dbPath: fx.dbPath })
    try {
      const session = { state: 'ready', negotiatedProtocolVersion: '2025-06-18' }
      const badVaultRes = handleJsonRpcMessage(
        store,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'skill_get', arguments: { skill_id: 'dual-skill', source: 'auto' } }
        },
        session,
        { skillStoreOptions: fx.opts }
      )
      assert.equal(badVaultRes.result.isError, true)
      assert.equal(badVaultRes.result.structuredContent.error_code, 'INVALID_SKILL_PACKAGE')
      assert.ok(!JSON.stringify(badVaultRes).includes(fx.root))

      // 4. B6: Pre-disk validation (-32602) for padded skill_id & overlong/wrong-type reference_path (even on nonexistent skill)
      const paddedIdRes = handleJsonRpcMessage(
        store,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'skill_get', arguments: { skill_id: ' dual-skill ' } }
        },
        session,
        { skillStoreOptions: fx.opts }
      )
      assert.equal(paddedIdRes.error?.code, -32602)

      const overlongRef = `references/${'a'.repeat(300)}.md`
      const overlongRefRes = handleJsonRpcMessage(
        store,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'skill_get', arguments: { skill_id: 'nonexistent-skill', reference_path: overlongRef } }
        },
        session,
        { skillStoreOptions: fx.opts }
      )
      assert.equal(overlongRefRes.error?.code, -32602)
      assert.ok(!overlongRefRes.error.message.includes('aaaaaaaaaa'))

      const wrongTypeRefRes = handleJsonRpcMessage(
        store,
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'skill_get', arguments: { skill_id: 'nonexistent-skill', reference_path: 12345 } }
        },
        session,
        { skillStoreOptions: fx.opts }
      )
      assert.equal(wrongTypeRefRes.error?.code, -32602)

      // 5. B6: Extreme wire frame budget MUST return BUDGET_TOO_SMALL instead of stalled cursor (next_offset === offset)
      const tinyFrameRes = handleJsonRpcMessage(
        store,
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'skill_get', arguments: { skill_id: 'tdd', source: 'global' } }
        },
        session,
        { skillStoreOptions: fx.opts, maxResponseFrameBytes: 120 }
      )
      assert.equal(tinyFrameRes.result.isError, true)
      assert.equal(tinyFrameRes.result.structuredContent.error_code, 'BUDGET_TOO_SMALL')
    } finally {
      store.close()
    }

    // 6. B3: Corrupt vault-manifest.json MUST throw MANIFEST_CORRUPT (never silently treated as {})
    fs.writeFileSync(path.join(fx.vaultDir, 'vault-manifest.json'), '{corrupt json', 'utf8')
    assert.throws(() => scanSkillInventory(fx.opts), (err) => err?.code === 'MANIFEST_CORRUPT')
    assert.throws(() => previewArchiveSkills(['tdd'], fx.opts), (err) => err?.code === 'MANIFEST_CORRUPT')
  })

  test('Hardlink rejection (nlink !== 1n -> PATH_ESCAPE) and SystemRoot PowerShell path resolution', () => {
    const fx = createIsolatedSkillEnv()
    const outsideSecret = path.join(fx.root, 'outside-hardlink-secret.md')
    fs.writeFileSync(outsideSecret, '# Secret Outside', 'utf8')

    // 1. Hardlink inside a skill package is rejected by computePackageManifestAndHash and getSkillContent
    const skillDir = seedSkill(
      fx.globalSkillsDir,
      'hardlink-pkg',
      '---\nname: hardlink-pkg\ndescription: Package with hardlink\n---\n# Hardlink Pkg\nBody',
      { references: { 'ok.md': '# OK' } }
    )
    fs.linkSync(outsideSecret, path.join(skillDir, 'references', 'linked.md'))

    assert.throws(
      () => computePackageManifestAndHash(skillDir),
      (err) => err?.code === 'PATH_ESCAPE'
    )
    assert.throws(
      () => getSkillContent({ skill_id: 'hardlink-pkg', source: 'global', reference_path: 'references/linked.md' }, fx.opts),
      (err) => err?.code === 'PATH_ESCAPE'
    )

    // 2. Hardlinked SKILL.md itself is rejected by getSkillContent
    const linkedSkillDir = path.join(fx.globalSkillsDir, 'hardlink-skillmd')
    fs.mkdirSync(linkedSkillDir, { recursive: true })
    fs.linkSync(outsideSecret, path.join(linkedSkillDir, 'SKILL.md'))
    assert.throws(
      () => getSkillContent({ skill_id: 'hardlink-skillmd', source: 'global' }, fx.opts),
      (err) => err?.code === 'PATH_ESCAPE'
    )

    // 3. resolveWindowsPowerShellPath uses SystemRoot / SYSTEMROOT with fallback to C:\Windows
    assert.equal(
      resolveWindowsPowerShellPath({ SystemRoot: 'D:\\WinNT' }),
      'D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
    assert.equal(
      resolveWindowsPowerShellPath({ SYSTEMROOT: 'E:\\Windows' }),
      'E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
    assert.equal(
      resolveWindowsPowerShellPath({ SystemRoot: '   ' }),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
    assert.equal(
      resolveWindowsPowerShellPath({}),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
  })

  test('Item 7: skill_search paginates cleanly across 21 Vault skills', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-vault-page-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const globalSkillsDir = path.join(root, 'global')
    const vaultDir = path.join(root, 'vault')
    fs.mkdirSync(globalSkillsDir, { recursive: true })
    const opts = { globalSkillsDir, vaultDir, aliasDirs: [] }

    const ids = []
    for (let i = 1; i <= 21; i += 1) {
      const id = `vault-skill-${String(i).padStart(2, '0')}`
      ids.push(id)
      const dir = path.join(globalSkillsDir, id)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: Vault item ${i}\n---\n# ${id}\nBody`, 'utf8')
    }
    archiveSkills(ids, opts)

    const p1 = searchSkills({ query: '*', source: 'vault', limit: 10, offset: 0 }, opts)
    assert.equal(p1.total, 21)
    assert.equal(p1.count, 10)
    assert.equal(p1.offset, 0)
    assert.equal(p1.has_more, true)
    assert.equal(p1.next_offset, 10)
    assert.equal(p1.truncated, true)

    const p2 = searchSkills({ query: '*', source: 'vault', limit: 10, offset: p1.next_offset }, opts)
    assert.equal(p2.count, 10)
    assert.equal(p2.has_more, true)
    assert.equal(p2.next_offset, 20)
    assert.equal(p2.truncated, true)

    const p3 = searchSkills({ query: '*', source: 'vault', limit: 10, offset: p2.next_offset }, opts)
    assert.equal(p3.count, 1)
    assert.equal(p3.has_more, false)
    assert.equal(p3.next_offset, null)
    assert.equal(p3.truncated, false)

    const allIds = new Set([...p1.hits, ...p2.hits, ...p3.hits].map((h) => h.skill_id))
    assert.equal(allIds.size, 21)
  })

  test('v0.5.0 skills-store: expanded multi-runtime aliasDirs, Windows reserved names, mkdir lock, and read-only cleanup', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-v05-skills-'))
    const savedEnv = { ...process.env }
    try {
      delete process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS
      process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'custom-claude')
      process.env.GROK_HOME = path.join(tmp, 'custom-grok')
      process.env.KIRO_HOME = path.join(tmp, 'custom-kiro')
      process.env.OPENCLAUDE_CONFIG_DIR = path.join(tmp, 'custom-openclaude')
      process.env.HERMES_HOME = path.join(tmp, 'custom-hermes')
      process.env.DSH_HOME = path.join(tmp, 'custom-dsh')
      process.env.QWEN_CONFIG_DIR = path.join(tmp, 'custom-qwen')
      process.env.XDG_CONFIG_HOME = path.join(tmp, 'custom-xdg')

      const paths = resolveSkillPaths({ globalSkillsDir: path.join(tmp, 'agents', 'skills') })
      const normAliases = paths.aliasDirs.map((p) => p.replace(/\\/g, '/'))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-claude/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-grok/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-kiro/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-openclaude/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-hermes/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-dsh/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-qwen/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-xdg/opencode/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/custom-xdg/muse/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/.pi/agent/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/.codex/skills')))
      assert.ok(normAliases.some((p) => p.endsWith('/.cursor/skills')))
      assert.ok(!normAliases.some((p) => p.endsWith('/.agents/skills')))

      for (const badId of ['con', 'nul', 'com1', 'lpt9', 'aux.txt', 'foo.']) {
        assert.throws(() => validateSkillId(badId), { code: 'INVALID_PARAMS' })
      }
      for (const badBot of ['CON', 'PRN', 'COM1', 'LPT2', 'bot.', 'bot ']) {
        assert.throws(() => validateBotDirName(badBot), { code: 'INVALID_PARAMS' })
      }

      // Portable mkdir lock works and reclaims stale dead-PID lock directory.
      const lockDir = path.join(tmp, 'test.lock')
      fs.mkdirSync(lockDir, { mode: 0o700 })
      fs.writeFileSync(
        path.join(lockDir, 'owner.json'),
        JSON.stringify({ pid: 999999, ownerToken: 'dead-token', parentId: 'old', lockName: 'test.lock' })
      )
      let ran = false
      withExclusiveLock(lockDir, () => {
        ran = true
        assert.equal(fs.statSync(lockDir).isDirectory(), true)
      })
      assert.equal(ran, true)
      assert.equal(fs.existsSync(lockDir), false)

      // Archiving a skill containing a read-only (0444) file completes cleanup cleanly without CLEANUP_PENDING.
      const globalSkillsDir = path.join(tmp, 'ro-global')
      const vaultDir = path.join(tmp, 'ro-vault')
      const roSkillDir = path.join(globalSkillsDir, 'readonly-skill')
      fs.mkdirSync(roSkillDir, { recursive: true })
      const roMd = path.join(roSkillDir, 'SKILL.md')
      fs.writeFileSync(roMd, '---\nname: readonly-skill\ndescription: Read-only test\n---\n# RO\nBody')
      if (process.platform !== 'win32') fs.chmodSync(roMd, 0o444)
      const archived = archiveSkills(['readonly-skill'], { globalSkillsDir, vaultDir, aliasDirs: [] })
      assert.equal(archived.items[0].status, 'committed')
      assert.deepEqual(archived.cleanupPending, [])
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k]
      }
      Object.assign(process.env, savedEnv)
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('B4 & B6: refreshVaultDisciplineSkill blocks RECOVERY_PENDING and rolls back manifest failures; withExclusiveLock reclaims aged corrupt owner.json and guards lockDirId', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-v05-b4-b6-'))
    const vaultDir = path.join(tmp, 'vault')
    const globalSkillsDir = path.join(tmp, 'global')
    const bundleV1 = path.join(tmp, 'bundle-v1')
    const bundleV2 = path.join(tmp, 'bundle-v2')
    fs.mkdirSync(globalSkillsDir, { recursive: true })
    fs.mkdirSync(bundleV1, { recursive: true })
    fs.mkdirSync(bundleV2, { recursive: true })
    const v1Md = '---\nname: bots-group-context-discipline\ndescription: v1\n---\n# v1\nBody v1\n'
    const v2Md = '---\nname: bots-group-context-discipline\ndescription: v2\n---\n# v2\nBody v2\n'
    fs.writeFileSync(path.join(bundleV1, 'SKILL.md'), v1Md)
    fs.writeFileSync(path.join(bundleV2, 'SKILL.md'), v2Md)

    try {
      const storeOpts = { vaultDir, globalSkillsDir, aliasDirs: [] }
      const seed = refreshVaultDisciplineSkill(bundleV1, storeOpts)
      assert.equal(seed.updated, true)
      const manifestPath = path.join(vaultDir, 'vault-manifest.json')
      const vaultSkillMd = path.join(vaultDir, 'skills', 'bots-group-context-discipline', 'SKILL.md')
      assert.equal(fs.readFileSync(vaultSkillMd, 'utf8'), v1Md)

      // B4-1: Manifest write failure (read-only vaultDir while vault/skills remains writable) rolls back destDir and cleans all scratch dirs.
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        fs.chmodSync(vaultDir, 0o555)
        try {
          assert.throws(() => refreshVaultDisciplineSkill(bundleV2, storeOpts))
        } finally {
          fs.chmodSync(vaultDir, 0o755)
        }
        assert.equal(fs.readFileSync(vaultSkillMd, 'utf8'), v1Md)
        const manifestAfterFail = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        assert.equal(manifestAfterFail.revision, seed.manifestRevision)
        const leftovers = fs.readdirSync(path.join(vaultDir, 'skills')).filter((n) => n.startsWith('.orca-skill-'))
        assert.deepEqual(leftovers, [])
      }

      // B4-2: Pending operation on discipline record in vault-manifest.json is rejected with RECOVERY_PENDING.
      const manifestObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      manifestObj.archived['bots-group-context-discipline'].operation = {
        action: 'archive',
        phase: 'working',
        transactionId: 'a'.repeat(32)
      }
      fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2))
      assert.throws(
        () => refreshVaultDisciplineSkill(bundleV2, storeOpts),
        (err) => err && err.code === 'RECOVERY_PENDING'
      )
      assert.equal(fs.readFileSync(vaultSkillMd, 'utf8'), v1Md)

      // B6-1: Aged 0-byte / truncated owner.json is reclaimed instead of causing permanent LOCK_TIMEOUT.
      const corruptLock = path.join(tmp, 'corrupt.lock')
      fs.mkdirSync(corruptLock, { mode: 0o700 })
      const corruptOwner = path.join(corruptLock, 'owner.json')
      fs.writeFileSync(corruptOwner, '{truncated', 'utf8')
      const oldDate = new Date(Date.now() - 10_000)
      fs.utimesSync(corruptOwner, oldDate, oldDate)
      fs.utimesSync(corruptLock, oldDate, oldDate)
      let reclaimed = false
      withExclusiveLock(corruptLock, () => {
        reclaimed = true
      })
      assert.equal(reclaimed, true)
      assert.equal(fs.existsSync(corruptLock), false)

      // B6-2: Lock release checks lockDirId so a stale holder never removes a replacement holder's uninitialized lock directory.
      const raceLock = path.join(tmp, 'race.lock')
      let replacementIno = null
      withExclusiveLock(raceLock, () => {
        // Simulate: holder A's lock was reclaimed and holder C created a brand-new lock dir (no owner.json yet).
        fs.rmSync(raceLock, { recursive: true, force: true })
        fs.mkdirSync(raceLock, { mode: 0o700 })
        replacementIno = fs.lstatSync(raceLock, { bigint: true }).ino
      })
      // Holder A's finally MUST NOT delete holder C's lock dir!
      assert.equal(fs.existsSync(raceLock), true)
      assert.equal(fs.lstatSync(raceLock, { bigint: true }).ino, replacementIno)
      fs.rmSync(raceLock, { recursive: true, force: true })
    } finally {
      try { fs.chmodSync(vaultDir, 0o755) } catch {}
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('v0.5.1 bundled discipline SKILL.md enforces low-noise public-screen gates and preserves sections 2-5', () => {
    const bundleDir = path.resolve(import.meta.dirname, '..', 'skills', 'bots-group-context-discipline')
    const skillMd = fs.readFileSync(path.join(bundleDir, 'SKILL.md'), 'utf8')
    assert.match(skillMd, /name:\s*bots-group-context-discipline/)
    assert.match(skillMd, /## 1\.\s*群内面向用户低噪硬闸门/)
    assert.match(skillMd, /orca orchestration reply/)
    assert.match(skillMd, /≤ 200/)
    assert.match(skillMd, /≤ 150/)
    assert.match(skillMd, /≤ 80/)
    assert.match(skillMd, /NO_REPLY/)
    assert.match(skillMd, /file:line/)
    assert.match(skillMd, /report\.md/)
    assert.match(skillMd, /明确豁免/)
    assert.match(skillMd, /## 2\.\s*真理单/)
    assert.match(skillMd, /## 3\.\s*证据落盘与按需拉取规则/)
    assert.match(skillMd, /## 4\.\s*里程碑定向压缩命令模板/)
    assert.match(skillMd, /## 5\.\s*任务执行上下文纪律（保质降本）/)
    assert.match(skillMd, /## 6\.\s*父 Bot 写，子 Worker 只读/)
    assert.ok(skillMd.trim().split('\n').length <= 95)
  })
})
