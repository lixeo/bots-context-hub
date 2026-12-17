// Offline deterministic tests for v0.6.0 Groups read-only aggregation, chat_id Items/Tasks mapping,
// multi-group shared Bots, ungrouped Bots, graceful degradation, and whole-group Dry-Run + per-Bot atomic apply.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import { resolveShimPaths } from '../../mcp/shim-runtime.mjs'
import { DISCIPLINE_SKILL_ID, resolveSkillPaths } from '../../mcp/skills-store.mjs'
import type { ComplianceAudit, SkillGovernanceInventory } from '../protocol'
import * as worker from '../worker'
import { createTempRoot } from './helpers'

function seedOrcaFixtureDbs(appDataDir: string): void {
  fs.mkdirSync(appDataDir, { recursive: true })

  // 1. orchestration.db
  const orch = new DatabaseSync(path.join(appDataDir, 'orchestration.db'))
  orch.exec(`
    CREATE TABLE bot_groups (id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE bot_group_sidebar (group_id TEXT PRIMARY KEY, sidebar_order INTEGER, latest TEXT);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_title TEXT, spec TEXT NOT NULL, status TEXT NOT NULL, result TEXT);
    CREATE TABLE worker_dispatches (dispatch_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, origin_ref TEXT, brief_context TEXT);
  `)

  const groupAlpha = {
    id: 'grp-alpha',
    name: 'AlphaTeam',
    hostId: 'host-local',
    createdAt: 1796800000000,
    members: [
      { botId: 'bot-shared', sessionId: 'bgm-alpha-shared' },
      { botId: 'bot-dev', sessionId: 'bgm-alpha-dev' },
      { botId: 'bot-offline', sessionId: 'bgm-alpha-offline' }
    ],
    formerSessionIds: ['bgm-alpha-former'],
    threads: [{ id: 'th-1', members: [{ botId: 'bot-dev', sessionId: 'bgm-alpha-thread-dev' }], formerSessionIds: [] }],
    remoteMembers: [{ botId: 'bot-remote-1', name: 'RemotePeer', hostId: 'host-remote' }]
  }
  const groupBeta = {
    id: 'grp-beta',
    name: 'BetaTeam',
    hostId: 'host-local',
    createdAt: 1796810000000,
    members: [{ botId: 'bot-shared', sessionId: 'bgm-beta-shared' }],
    formerSessionIds: [],
    threads: [],
    remoteMembers: []
  }

  orch.prepare('INSERT INTO bot_groups (id, record) VALUES (?, ?)').run('grp-alpha', JSON.stringify(groupAlpha))
  orch.prepare('INSERT INTO bot_groups (id, record) VALUES (?, ?)').run('grp-beta', JSON.stringify(groupBeta))
  // Sidebar order puts Beta first (0) and Alpha second (1); `latest` holds sensitive text that MUST NEVER be read.
  orch.prepare('INSERT INTO bot_group_sidebar (group_id, sidebar_order, latest) VALUES (?, ?, ?)').run(
    'grp-beta',
    0,
    JSON.stringify({ text: 'SECRET_SIDEBAR_PREVIEW_TEXT_BETA' })
  )
  orch.prepare('INSERT INTO bot_group_sidebar (group_id, sidebar_order, latest) VALUES (?, ?, ?)').run(
    'grp-alpha',
    1,
    JSON.stringify({ text: 'SECRET_SIDEBAR_PREVIEW_TEXT_ALPHA' })
  )

  // Tasks: one linked via origin_ref='bot-item:item-1', one via item_links(kind='dispatch'), one completed (inactive)
  orch.prepare('INSERT INTO tasks (id, run_id, task_title, spec, status, result) VALUES (?, ?, ?, ?, ?, ?)').run(
    'task-1',
    'run-1',
    'Implement Group Console',
    'SECRET_TASK_SPEC_BODY',
    'dispatched',
    'SECRET_TASK_RESULT'
  )
  orch.prepare('INSERT INTO tasks (id, run_id, task_title, spec, status, result) VALUES (?, ?, ?, ?, ?, ?)').run(
    'task-2',
    'run-1',
    'Verify Link Dispatch',
    'SECRET_TASK_SPEC_2',
    'pending',
    null
  )
  orch.prepare('INSERT INTO tasks (id, run_id, task_title, spec, status, result) VALUES (?, ?, ?, ?, ?, ?)').run(
    'task-done',
    'run-1',
    'Already Finished',
    'SECRET_DONE',
    'completed',
    null
  )
  orch.prepare('INSERT INTO worker_dispatches (dispatch_id, state) VALUES (?, ?)').run('ctx-1', 'ready')
  orch.prepare('INSERT INTO worker_dispatches (dispatch_id, state) VALUES (?, ?)').run('ctx-2', 'starting')
  orch.prepare('INSERT INTO worker_dispatches (dispatch_id, state) VALUES (?, ?)').run('ctx-done', 'succeeded')
  orch.prepare('INSERT INTO dispatch_contexts (id, task_id, status, origin_ref, brief_context) VALUES (?, ?, ?, ?, ?)').run(
    'ctx-1',
    'task-1',
    'dispatched',
    'bot-item:item-1',
    'SECRET_BRIEF_CONTEXT'
  )
  orch.prepare('INSERT INTO dispatch_contexts (id, task_id, status, origin_ref, brief_context) VALUES (?, ?, ?, ?, ?)').run(
    'ctx-2',
    'task-2',
    'pending',
    null,
    'SECRET_BRIEF_2'
  )
  orch.prepare('INSERT INTO dispatch_contexts (id, task_id, status, origin_ref, brief_context) VALUES (?, ?, ?, ?, ?)').run(
    'ctx-done',
    'task-done',
    'completed',
    'bot-item:item-3',
    null
  )
  orch.close()

  // 2. bot-items.sqlite
  const bi = new DatabaseSync(path.join(appDataDir, 'bot-items.sqlite'))
  bi.exec(`
    CREATE TABLE items (uid TEXT PRIMARY KEY, number INTEGER, owner_bot_id TEXT, chat_id TEXT, source TEXT, status TEXT, title TEXT, description TEXT, updated_at INTEGER);
    CREATE TABLE item_links (item_uid TEXT, kind TEXT, ref TEXT, added_event INTEGER, PRIMARY KEY (item_uid, kind, ref));
  `)
  // item-1: matches Alpha member sessionId (working)
  bi.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'item-1', 101, 'bot-dev', 'bgm-alpha-dev', JSON.stringify({ title: 'WrongTitle' }), 'working', 'Alpha active item', 'SECRET_ITEM_DESC', 1796890000000
  )
  // item-2: matches Alpha thread sessionId (needs_you)
  bi.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'item-2', 102, 'bot-dev', 'bgm-alpha-thread-dev', JSON.stringify({ title: 'Other' }), 'needs_you', 'Alpha thread decision', 'SECRET_DESC_2', 1796891000000
  )
  // item-3: matches Alpha formerSessionId (done)
  bi.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'item-3', 103, 'bot-shared', 'bgm-alpha-former', JSON.stringify({ title: 'AlphaTeam' }), 'done', 'Historical done', 'SECRET_DESC_3', 1796880000000
  )
  // item-spoof: has source.title='AlphaTeam' but unrelated chat_id -> MUST NOT be matched to Alpha!
  bi.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'item-spoof', 104, 'bot-solo', 'direct-chat-unrelated', JSON.stringify({ title: 'AlphaTeam' }), 'working', 'Unrelated solo item', 'SECRET_SOLO', 1796892000000
  )
  bi.prepare('INSERT INTO item_links VALUES (?, ?, ?, ?)').run('item-2', 'dispatch', 'ctx-2', 1)
  bi.close()

  // 3. agent-session-domain.db
  const asd = new DatabaseSync(path.join(appDataDir, 'agent-session-domain.db'))
  asd.exec(`
    CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, last_activity_at INTEGER NOT NULL);
    CREATE TABLE journal_items (session_id TEXT NOT NULL, lifecycle_state TEXT, payload_json TEXT);
  `)
  asd.prepare('INSERT INTO journal_chat_state VALUES (?, ?)').run('bgm-alpha-dev', 1796895000000)
  asd.prepare('INSERT INTO journal_items VALUES (?, ?, ?)').run('bgm-alpha-dev', 'running', '{"text":"SECRET_TURN_PAYLOAD"}')
  asd.prepare('INSERT INTO journal_items VALUES (?, ?, ?)').run('bgm-alpha-dev', 'completed', '{"text":"SECRET_TURN_DONE"}')
  asd.close()
}

test('v0.6.0 Groups overview: sidebar ordering, strict chat_id mapping, tasks via origin_ref & item_links, inferred activity, shared/ungrouped Bots, and zero content leaks', async () => {
  const root = createTempRoot()
  const appDataDir = path.join(root, 'orca-appdata')
  const botsDir = path.join(root, 'bots')
  seedOrcaFixtureDbs(appDataDir)

  // Seed disk bots including SOUL.md with secrets that MUST NEVER be read
  for (const [dir, id, name, agent] of [
    ['shared', 'bot-shared', 'SharedBot', 'claude'],
    ['dev', 'bot-dev', 'DevBot', 'codex'],
    ['offline', 'bot-offline', 'OfflineBot', 'pi'],
    ['solo-active', 'bot-solo', 'SoloActiveBot', 'codex'],
    ['solo-disk', 'bot-disk-only', 'DiskOnlyBot', 'antigravity']
  ]) {
    const d = path.join(botsDir, dir)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'bot.json'), JSON.stringify({ id, name, agent }), 'utf8')
    fs.writeFileSync(path.join(d, 'SOUL.md'), `SECRET_SOUL_${id}`, 'utf8')
  }

  const activeBots = [
    { id: 'bot-shared', name: 'SharedBot', agent: 'claude' },
    { id: 'bot-dev', name: 'DevBot', agent: 'codex' },
    { id: 'bot-solo', name: 'SoloActiveBot', agent: 'codex' }
  ]
  const activeLookup = worker.queryActiveOrcaBots({
    env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify(activeBots) }
  })

  const complianceAudit: ComplianceAudit = {
    botsDirExists: true,
    activeBotCheckAvailable: true,
    totalBots: 5,
    activeBots: 3,
    compliantBots: 1,
    bots: [
      {
        dirName: 'shared', botName: 'SharedBot', botId: 'bot-shared', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: true, hasSkillFile: true, compliant: true,
        mcpStatus: 'attached_current', attachmentMode: 'shim', serviceName: 'bots-context-hub',
        transport: 'stdio', matchesCurrent: true, issue: null, l1Status: 'matched',
        canGenerateRegisterCommand: false, canMigrateToShim: false
      },
      {
        dirName: 'dev', botName: 'DevBot', botId: 'bot-dev', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: false, hasSkillFile: false, compliant: false,
        mcpStatus: 'missing', attachmentMode: 'none', serviceName: null,
        transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
        canGenerateRegisterCommand: true, canMigrateToShim: true
      },
      {
        dirName: 'offline', botName: 'OfflineBot', botId: 'bot-offline', activeInOrca: false,
        hasSoulFile: true, hasSoulDiscipline: false, hasSkillFile: false, compliant: false,
        mcpStatus: 'unknown', attachmentMode: 'none', serviceName: null,
        transport: null, matchesCurrent: null, issue: 'unavailable', l1Status: 'unknown',
        canGenerateRegisterCommand: false, canMigrateToShim: false
      },
      {
        dirName: 'solo-active', botName: 'SoloActiveBot', botId: 'bot-solo', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: true, hasSkillFile: true, compliant: true,
        mcpStatus: 'attached_current', attachmentMode: 'shim', serviceName: 'bots-context-hub',
        transport: 'stdio', matchesCurrent: true, issue: null, l1Status: 'matched',
        canGenerateRegisterCommand: false, canMigrateToShim: false
      }
    ],
    canGenerateRegisterCommand: true,
    canGenerateWorkerCliCommand: true,
    serverScriptReadable: true,
    workerCliReadable: true,
    nodeVersion: '24.21.0',
    nodeMeetsRequirement: true,
    commandShellKind: 'posix',
    refreshedAt: 1796896000000
  }

  const skillInventory: SkillGovernanceInventory = {
    paths: { globalSkillsLabel: '~/.agents/skills', aliasDirLabels: [], vaultLabel: '~/.orca/skill-vault', botsLabel: '~/.orca/bots' },
    vaultManifestRevision: 1,
    pendingVaultOperations: [],
    retainedVaultSkills: [],
    tokenEstimateNote: 'est',
    healthyLimit: 12,
    warnLimit: 30,
    healthStatus: 'healthy',
    globalCount: 0,
    vaultCount: 1,
    globalEstimatedTokens: 0,
    vaultEstimatedTokens: 20,
    savedEstimatedTokens: 20,
    categoryCounts: { 'pstack-principle': 0, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 1, custom: 0 },
    globalSkills: [],
    vaultSkills: [],
    profiles: { 'group-common': [DISCIPLINE_SKILL_ID], builder: [DISCIPLINE_SKILL_ID] },
    activeBotCheckAvailable: true,
    bots: [
      {
        botHandle: 'bh-shared', botName: 'SharedBot', botId: 'bot-shared', dirName: 'shared',
        displayName: 'SharedBot', activeInOrca: true, profile: 'lead', expectedSkills: [], missingSources: [],
        profileStatus: 'complete', pendingAction: null, canExitPending: false, retainedSkills: [],
        registeredManagedCount: 1, manifestRevision: 1, managedSkills: [], manualSkills: []
      },
      {
        botHandle: 'bh-dev', botName: 'DevBot', botId: 'bot-dev', dirName: 'dev',
        displayName: 'DevBot', activeInOrca: true, profile: null, expectedSkills: [], missingSources: [],
        profileStatus: 'unassigned', pendingAction: null, canExitPending: false, retainedSkills: [],
        registeredManagedCount: 0, manifestRevision: 0, managedSkills: [], manualSkills: []
      }
    ],
    refreshedAt: 1796896000000
  }

  const overview = await worker.buildGroupsOverview({
    orcaAppDataDir: appDataDir,
    botsDir,
    now: () => 1796896000000,
    activeLookup,
    complianceAudit,
    skillInventory
  })

  assert.equal(overview.available, true)
  // Sidebar order puts BetaTeam (0) before AlphaTeam (1)
  assert.deepEqual(overview.groups.map((g) => g.name), ['BetaTeam', 'AlphaTeam'])

  const beta = overview.groups[0]
  assert.equal(beta.governance.allCompliant, true)
  assert.deepEqual(beta.governance.sharedMemberBotIds, ['bot-shared'])

  const alpha = overview.groups[1]
  assert.equal(alpha.governance.totalMembers, 4) // 3 local + 1 remote
  assert.equal(alpha.governance.localActiveMembers, 2)
  assert.equal(alpha.governance.localInactiveMembers, 1)
  assert.equal(alpha.governance.remoteReadOnlyMembers, 1)
  assert.equal(alpha.governance.mcpReadyCount, 1)
  assert.equal(alpha.governance.pendingFixCount, 1)
  assert.equal(alpha.governance.allCompliant, false)
  assert.deepEqual(alpha.governance.sharedMemberBotIds, ['bot-shared'])
  assert.equal(alpha.remoteMembers[0].displayName, 'RemotePeer')
  assert.equal(alpha.remoteMembers[0].readOnly, true)

  // Strict chat_id mapping: 3 items matched (member + thread + former), spoofed source.title excluded!
  assert.equal(alpha.work.totalItems, 3)
  assert.equal(alpha.work.workingItems, 1)
  assert.equal(alpha.work.needsYouItems, 1)
  assert.equal(alpha.work.doneItems, 1)
  assert.equal(alpha.work.openItems.some((i) => i.uid === 'item-spoof'), false)

  // Active tasks matched via origin_ref AND item_links; completed task excluded
  assert.equal(alpha.work.activeTasksCount, 2)
  assert.deepEqual(alpha.work.activeTasks.map((t) => t.id).sort(), ['task-1', 'task-2'])

  // Inferred activity explicitly labeled activitySource='inferred'
  const devMember = alpha.members.find((m) => m.botId === 'bot-dev')
  assert.ok(devMember)
  assert.equal(devMember.activity.activitySource, 'inferred')
  assert.equal(devMember.activity.lastActivityAt, 1796895000000)
  assert.equal(devMember.activity.activeTurnCount, 1)
  assert.equal(devMember.activity.snapshotAt, 1796896000000)

  // Ungrouped bots include both active solo bot and disk-only bot
  assert.equal(overview.ungroupedBots.length, 2)
  assert.equal(overview.ungroupedBots.find((b) => b.botId === 'bot-solo')?.diskOnly, false)
  assert.equal(overview.ungroupedBots.find((b) => b.botId === 'bot-disk-only')?.diskOnly, true)

  // Strict privacy check: ZERO message text, sidebar preview, task spec, item desc, or SOUL content leaked!
  const serialized = JSON.stringify(overview)
  assert.ok(!serialized.includes('SECRET_'))
  assert.ok(!serialized.includes(root))
})

test('v0.6.0 Groups overview degrades gracefully when databases are missing or corrupt', async () => {
  const root = createTempRoot()
  const missingDir = path.join(root, 'empty-orca')
  const botsDir = path.join(root, 'empty-bots')
  fs.mkdirSync(missingDir, { recursive: true })
  fs.mkdirSync(botsDir, { recursive: true })

  // Corrupt orchestration.db
  fs.writeFileSync(path.join(missingDir, 'orchestration.db'), 'not a sqlite file', 'utf8')

  const overview = await worker.buildGroupsOverview({
    orcaAppDataDir: missingDir,
    botsDir,
    activeLookup: worker.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: '[]' } }),
    complianceAudit: {
      botsDirExists: true, activeBotCheckAvailable: true, totalBots: 0, activeBots: 0, compliantBots: 0,
      bots: [], canGenerateRegisterCommand: false, canGenerateWorkerCliCommand: false,
      serverScriptReadable: true, workerCliReadable: true, nodeVersion: '24.21.0',
      nodeMeetsRequirement: true, commandShellKind: 'posix', refreshedAt: 1
    },
    skillInventory: {
      paths: { globalSkillsLabel: 'g', aliasDirLabels: [], vaultLabel: 'v', botsLabel: 'b' },
      vaultManifestRevision: 0, pendingVaultOperations: [], retainedVaultSkills: [], tokenEstimateNote: '',
      healthyLimit: 12, warnLimit: 30, healthStatus: 'healthy', globalCount: 0, vaultCount: 0,
      globalEstimatedTokens: 0, vaultEstimatedTokens: 0, savedEstimatedTokens: 0,
      categoryCounts: { 'pstack-principle': 0, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 0, custom: 0 },
      globalSkills: [], vaultSkills: [], profiles: {}, activeBotCheckAvailable: true, bots: [], refreshedAt: 1
    }
  })

  assert.equal(overview.available, false)
  assert.equal(overview.groups.length, 0)
  assert.ok(overview.warnings.length > 0)
  assert.ok(!JSON.stringify(overview).includes(root))
})

test('v0.6.0 Whole-group Dry-Run preview is strictly read-only and confirm applies per-Bot atomically without touching SOUL.md or unselected Bots', async () => {
  const root = createTempRoot()
  const appDataDir = path.join(root, 'orca-appdata')
  const botsDir = path.join(root, 'bots')
  const vaultDir = path.join(root, 'vault')
  const globalSkillsDir = path.join(root, 'global-skills')
  const hubHomeDir = path.join(root, 'context-hub-home')
  fs.mkdirSync(vaultDir, { recursive: true })
  fs.mkdirSync(globalSkillsDir, { recursive: true })
  seedOrcaFixtureDbs(appDataDir)

  // Seed bots: bot-shared (already shim + matched), bot-dev (needs MCP attach + L1 discipline project), bot-solo (unselected!)
  const devDir = path.join(botsDir, 'dev')
  const sharedDir = path.join(botsDir, 'shared')
  const soloDir = path.join(botsDir, 'solo')
  for (const [dir, id, name] of [
    [sharedDir, 'bot-shared', 'SharedBot'],
    [devDir, 'bot-dev', 'DevBot'],
    [soloDir, 'bot-solo', 'SoloBot']
  ]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify({ id, name, agent: 'codex' }), 'utf8')
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `# Immutable SOUL ${id}\n`, 'utf8')
  }

  const activeLookup = worker.queryActiveOrcaBots({
    env: {
      BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify([
        { id: 'bot-shared', name: 'SharedBot', agent: 'claude' },
        { id: 'bot-dev', name: 'DevBot', agent: 'codex' },
        { id: 'bot-solo', name: 'SoloBot', agent: 'codex' }
      ])
    }
  })

  const complianceAudit: ComplianceAudit = {
    botsDirExists: true, activeBotCheckAvailable: true, totalBots: 3, activeBots: 3, compliantBots: 1,
    bots: [
      {
        dirName: 'shared', botName: 'SharedBot', botId: 'bot-shared', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: true, hasSkillFile: true, compliant: true,
        mcpStatus: 'attached_current', attachmentMode: 'shim', serviceName: 'bots-context-hub',
        transport: 'stdio', matchesCurrent: true, issue: null, l1Status: 'matched',
        canGenerateRegisterCommand: false, canMigrateToShim: false
      },
      {
        dirName: 'dev', botName: 'DevBot', botId: 'bot-dev', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: false, hasSkillFile: false, compliant: false,
        mcpStatus: 'missing', attachmentMode: 'none', serviceName: null,
        transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
        canGenerateRegisterCommand: true, canMigrateToShim: true
      },
      {
        dirName: 'solo', botName: 'SoloBot', botId: 'bot-solo', activeInOrca: true,
        hasSoulFile: true, hasSoulDiscipline: false, hasSkillFile: false, compliant: false,
        mcpStatus: 'missing', attachmentMode: 'none', serviceName: null,
        transport: null, matchesCurrent: null, issue: null, l1Status: 'missing',
        canGenerateRegisterCommand: true, canMigrateToShim: true
      }
    ],
    canGenerateRegisterCommand: true, canGenerateWorkerCliCommand: true,
    serverScriptReadable: true, workerCliReadable: true, nodeVersion: '24.21.0',
    nodeMeetsRequirement: true, commandShellKind: 'posix', refreshedAt: Date.now()
  }

  const skillInventory: SkillGovernanceInventory = {
    paths: { globalSkillsLabel: 'g', aliasDirLabels: [], vaultLabel: 'v', botsLabel: 'b' },
    vaultManifestRevision: 0, pendingVaultOperations: [], retainedVaultSkills: [], tokenEstimateNote: '',
    healthyLimit: 12, warnLimit: 30, healthStatus: 'healthy', globalCount: 0, vaultCount: 0,
    globalEstimatedTokens: 0, vaultEstimatedTokens: 0, savedEstimatedTokens: 0,
    categoryCounts: { 'pstack-principle': 0, 'pstack-workflow': 0, 'orca-bundled': 0, 'bot-discipline': 0, custom: 0 },
    globalSkills: [], vaultSkills: [], profiles: { 'group-common': [DISCIPLINE_SKILL_ID] },
    activeBotCheckAvailable: true,
    bots: [
      {
        botHandle: 'bh-shared', botName: 'SharedBot', botId: 'bot-shared', dirName: 'shared',
        displayName: 'SharedBot', activeInOrca: true, profile: 'lead', expectedSkills: [], missingSources: [],
        profileStatus: 'complete', pendingAction: null, canExitPending: false, retainedSkills: [],
        registeredManagedCount: 1, manifestRevision: 1, managedSkills: [], manualSkills: []
      },
      {
        botHandle: 'bh-dev', botName: 'DevBot', botId: 'bot-dev', dirName: 'dev',
        displayName: 'DevBot', activeInOrca: true, profile: null, expectedSkills: [], missingSources: [],
        profileStatus: 'unassigned', pendingAction: null, canExitPending: false, retainedSkills: [],
        registeredManagedCount: 0, manifestRevision: 0, managedSkills: [], manualSkills: []
      }
    ],
    refreshedAt: Date.now()
  }

  const shimOpts = { hubHomeDir, orcaUserDataDir: appDataDir }

  // 1. Dry-run preview MUST write NOTHING to botsDir, vaultDir, or hubHomeDir
  const preview = await worker.previewGroupApplyAction(
    { groupId: 'grp-alpha' },
    {
      ...shimOpts,
      orcaAppDataDir: appDataDir,
      botsDir,
      vaultDir,
      globalSkillsDir,
      activeLookup,
      complianceAudit,
      skillInventory
    }
  )

  assert.equal(preview.dryRun, true)
  assert.equal(preview.hasActionableChanges, true)
  assert.ok(preview.planToken)
  assert.equal(preview.mcpActionCount, 1)
  assert.equal(preview.disciplineActionCount, 1)
  assert.equal(preview.sharedMemberWarnings.length, 1)
  assert.equal(preview.sharedMemberWarnings[0].botId, 'bot-shared')
  assert.deepEqual(preview.sharedMemberWarnings[0].otherGroupNames, ['BetaTeam'])
  assert.equal(preview.remoteReadOnlyMembers.length, 1)
  assert.equal(preview.skippedInactiveMembers.length, 1)
  assert.match(preview.transactionNotice, /单 Bot 原子/)

  // Verify zero writes during dry-run preview
  assert.equal(fs.existsSync(path.join(devDir, '.orca', 'bot-tools.json')), false)
  assert.equal(fs.existsSync(path.join(devDir, 'skills', DISCIPLINE_SKILL_ID, 'SKILL.md')), false)
  assert.equal(fs.existsSync(resolveShimPaths(shimOpts).mcpShimPath), false)

  // Wrong groupId rejects with PREVIEW_STALE (and consumes/invalidates token -> re-preview for confirm)
  assert.throws(
    () => worker.confirmGroupApplyAction({ groupId: 'grp-beta', planToken: preview.planToken! }, shimOpts),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'PREVIEW_STALE'
  )

  // Re-preview and confirm for grp-alpha
  const preview2 = await worker.previewGroupApplyAction(
    { groupId: 'grp-alpha' },
    {
      ...shimOpts,
      orcaAppDataDir: appDataDir,
      botsDir,
      vaultDir,
      globalSkillsDir,
      activeLookup,
      complianceAudit,
      skillInventory
    }
  )
  const confirmed = worker.confirmGroupApplyAction(
    { groupId: 'grp-alpha', planToken: preview2.planToken! },
    shimOpts
  )

  assert.equal(confirmed.dryRun, false)
  assert.equal(confirmed.vaultDisciplineUpdated, true)
  assert.equal(confirmed.succeededCount, 1)
  assert.equal(confirmed.unchangedCount, 1)
  assert.equal(confirmed.failedCount, 0)

  const devRes = confirmed.results.find((r) => r.botId === 'bot-dev')
  assert.ok(devRes)
  assert.equal(devRes.mcpStatus, 'attached')
  assert.equal(devRes.disciplineStatus, 'projected')
  assert.equal(devRes.overallStatus, 'updated')

  // Verify real disk artifacts for DevBot
  assert.equal(fs.existsSync(path.join(devDir, '.orca', 'bot-tools.json')), true)
  assert.equal(fs.existsSync(path.join(devDir, 'skills', DISCIPLINE_SKILL_ID, 'SKILL.md')), true)
  assert.equal(fs.existsSync(resolveShimPaths(shimOpts).mcpShimPath), true)
  assert.equal(fs.existsSync(path.join(resolveSkillPaths({ vaultDir }).vaultSkillsDir, DISCIPLINE_SKILL_ID, 'SKILL.md')), true)

  // Verify SOUL.md and unselected SoloBot are 100% untouched!
  assert.equal(fs.readFileSync(path.join(devDir, 'SOUL.md'), 'utf8'), '# Immutable SOUL bot-dev\n')
  assert.equal(fs.readFileSync(path.join(sharedDir, 'SOUL.md'), 'utf8'), '# Immutable SOUL bot-shared\n')
  assert.equal(fs.existsSync(path.join(soloDir, '.orca', 'bot-tools.json')), false)
  assert.equal(fs.existsSync(path.join(soloDir, 'skills', DISCIPLINE_SKILL_ID)), false)
})
