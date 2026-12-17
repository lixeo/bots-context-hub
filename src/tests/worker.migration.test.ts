// Worker Pillar 1 keep-warm, atomic migration/rollback, discipline refresh, and Stage 2 B2/B3/N1-N5 tests.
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

import { resolveBundledDisciplineDir } from '../plugin-paths'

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
  const realBundleDir = resolveBundledDisciplineDir()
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
