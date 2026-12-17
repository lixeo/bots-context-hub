// Offline deterministic tests for v0.6.0 per-Bot & per-Group Token attribution:
// Claude + Codex + Pi exact session attribution, scoped_cwd fallback, honest Antigravity/OpenCode blind spots,
// per-Group non-double-counted aggregation, and zero content/path leaks.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import * as worker from '../worker'
import { createTempRoot } from './helpers'

test('v0.6.0 Bot & Group Token attribution: Claude/Codex/Pi exact attribution, Antigravity/OpenCode blind spots, no cross-Group double count, and zero content/path leaks', () => {
  const root = createTempRoot()
  const appDataDir = path.join(root, 'private-orca-appdata')
  const botsDir = path.join(root, 'private-bots')
  const piDir = path.join(root, 'private-pi-sessions')
  const agyDir = path.join(appDataDir, 'agy-sessions')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(botsDir, { recursive: true })
  fs.mkdirSync(path.join(piDir, 'proj-1'), { recursive: true })
  fs.mkdirSync(path.join(agyDir, 'hash-1'), { recursive: true })

  // Seed disk bots
  for (const [dir, id, name, agent] of [
    ['claude-bot', 'bot-claude', 'ClaudeRev', 'claude'],
    ['codex-bot', 'bot-codex', 'CodexDev', 'codex'],
    ['pi-bot', 'bot-pi', 'PiHelper', 'pi'],
    ['agy-bot', 'bot-agy', 'AgyLead', 'antigravity'],
    ['oc-bot', 'bot-oc', 'OpenCodeBot', 'opencode'],
    ['cwd-bot', 'bot-cwd', 'ClaudeCwdBot', 'claude']
  ]) {
    const d = path.join(botsDir, dir)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'bot.json'), JSON.stringify({ id, name, agent }), 'utf8')
  }

  // Seed orchestration.db with 2 groups sharing bot-claude
  const orch = new DatabaseSync(path.join(appDataDir, 'orchestration.db'))
  orch.exec('CREATE TABLE bot_groups (id TEXT PRIMARY KEY, record TEXT NOT NULL); CREATE TABLE bot_group_sidebar (group_id TEXT PRIMARY KEY, sidebar_order INTEGER, latest TEXT);')
  orch.prepare('INSERT INTO bot_groups VALUES (?, ?)').run(
    'grp-1',
    JSON.stringify({
      id: 'grp-1',
      name: 'CoreGroup',
      members: [
        { botId: 'bot-claude', sessionId: 'orca-sess-claude-g1' },
        { botId: 'bot-codex', sessionId: 'orca-sess-codex-g1' },
        { botId: 'bot-pi', sessionId: 'orca-sess-pi-g1' },
        { botId: 'bot-agy', sessionId: 'orca-sess-agy-g1' },
        { botId: 'bot-oc', sessionId: 'orca-sess-oc-g1' }
      ]
    })
  )
  orch.prepare('INSERT INTO bot_groups VALUES (?, ?)').run(
    'grp-2',
    JSON.stringify({
      id: 'grp-2',
      name: 'SecondGroup',
      members: [{ botId: 'bot-claude', sessionId: 'orca-sess-claude-g2' }]
    })
  )
  orch.close()

  // Seed Pi JSONL file (includes secret message text that MUST NEVER be read or leaked)
  const piFile = path.join(piDir, 'proj-1', '2026-12-16T01-00-00Z_pi-uuid-1.jsonl')
  fs.writeFileSync(
    piFile,
    [
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-16T01:05:00.000Z',
        message: {
          role: 'assistant',
          content: 'SECRET_PI_TRANSCRIPT_DO_NOT_LEAK',
          usage: {
            input: 1200,
            output: 300,
            cacheRead: 800,
            cacheWrite: 100,
            reasoning: 50,
            totalTokens: 2450,
            cost: { total: 0.0125 }
          }
        }
      }),
      JSON.stringify({
        type: 'message',
        timestamp: '2026-12-16T01:10:00.000Z',
        message: {
          role: 'assistant',
          content: 'SECRET_PI_TRANSCRIPT_2',
          usage: {
            input: 800,
            output: 200,
            cacheRead: 400,
            cacheWrite: 0,
            reasoning: 25,
            totalTokens: 1425,
            cost: { total: 0.0075 }
          }
        }
      })
    ].join('\n'),
    'utf8'
  )

  // Seed agent-session-domain.db mapping Orca sessions -> provider handles
  const asd = new DatabaseSync(path.join(appDataDir, 'agent-session-domain.db'))
  asd.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);')
  const insertAsd = asd.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
  insertAsd.run(
    'orca-sess-claude-g1',
    JSON.stringify({
      provider: 'claude',
      conversationName: 'SECRET_CONVO_TITLE',
      providerHandleChain: [{ handle: { provider: 'claude', sessionId: 'claude-sid-g1' } }]
    })
  )
  insertAsd.run(
    'orca-sess-claude-g2',
    JSON.stringify({
      provider: 'claude',
      providerHandleChain: [{ handle: { provider: 'claude', sessionId: 'claude-sid-g2' } }]
    })
  )
  insertAsd.run(
    'orca-sess-codex-g1',
    JSON.stringify({
      provider: 'codex',
      providerHandleChain: [{ handle: { provider: 'codex', threadId: 'codex-tid-g1' } }]
    })
  )
  insertAsd.run(
    'orca-sess-pi-g1',
    JSON.stringify({
      provider: 'pi',
      providerHandleChain: [{ handle: { agent: 'pi', nativeId: piFile } }]
    })
  )
  insertAsd.run(
    'orca-sess-agy-g1',
    JSON.stringify({
      provider: 'antigravity',
      providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: 'agy-conv-1' } }]
    })
  )
  asd.close()

  // Seed Antigravity conversation_summaries.db with step_count (and secret title/preview that MUST NEVER be read)
  const agyDb = new DatabaseSync(path.join(agyDir, 'hash-1', 'conversation_summaries.db'))
  agyDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER);')
  agyDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
    'agy-conv-1',
    'SECRET_AGY_TITLE',
    'SECRET_AGY_PREVIEW',
    42
  )
  agyDb.close()

  // Seed orca-claude-usage.json & orca-codex-usage.json
  fs.writeFileSync(
    path.join(appDataDir, 'orca-claude-usage.json'),
    JSON.stringify({
      sessions: [
        {
          sessionId: 'claude-sid-g1',
          lastTimestamp: '2026-12-16T02:00:00.000Z',
          turnCount: 10,
          totalInputTokens: 1000,
          totalOutputTokens: 200,
          totalCacheReadTokens: 3000,
          totalCacheWriteTokens: 500
        },
        {
          sessionId: 'claude-sid-g2',
          lastTimestamp: '2026-12-16T03:00:00.000Z',
          turnCount: 4,
          totalInputTokens: 400,
          totalOutputTokens: 100,
          totalCacheReadTokens: 1000,
          totalCacheWriteTokens: 100
        },
        {
          sessionId: 'claude-unmapped-cwd',
          lastCwd: path.join(botsDir, 'cwd-bot'),
          lastTimestamp: '2026-12-16T04:00:00.000Z',
          turnCount: 2,
          totalInputTokens: 200,
          totalOutputTokens: 50,
          totalCacheReadTokens: 100,
          totalCacheWriteTokens: 0
        }
      ]
    }),
    'utf8'
  )

  fs.writeFileSync(
    path.join(appDataDir, 'orca-codex-usage.json'),
    JSON.stringify({
      sessions: [
        {
          sessionId: 'codex-tid-g1',
          lastTimestamp: '2026-12-16T02:30:00.000Z',
          eventCount: 12,
          totalInputTokens: 5000,
          totalCachedInputTokens: 4200,
          totalOutputTokens: 600,
          totalReasoningOutputTokens: 250,
          totalTokens: 5600
        }
      ]
    }),
    'utf8'
  )

  const activeLookup = worker.queryActiveOrcaBots({
    env: {
      BOTS_CONTEXT_HUB_ACTIVE_BOTS: JSON.stringify([
        { id: 'bot-claude', name: 'ClaudeRev', agent: 'claude' },
        { id: 'bot-codex', name: 'CodexDev', agent: 'codex' },
        { id: 'bot-pi', name: 'PiHelper', agent: 'pi' },
        { id: 'bot-agy', name: 'AgyLead', agent: 'antigravity' },
        { id: 'bot-oc', name: 'OpenCodeBot', agent: 'opencode' },
        { id: 'bot-cwd', name: 'ClaudeCwdBot', agent: 'claude' }
      ])
    }
  })

  const bundle = worker.buildBotAndGroupMetrics({
    orcaAppDataDir: appDataDir,
    botsDir,
    piSessionsDir: piDir,
    agySessionsDir: agyDir,
    now: new Date('2026-12-16T05:00:00.000Z'),
    activeLookup
  })

  // 1. Claude exact_session across both groups (g1=4700, g2=1600 -> bot total=6300)
  const claudeBot = bundle.botMetrics.find((b) => b.botId === 'bot-claude')
  assert.ok(claudeBot)
  assert.equal(claudeBot.confidence, 'exact_session')
  assert.equal(claudeBot.tokenDataAvailable, true)
  assert.equal(claudeBot.breakdown.totalTokens, 6300)
  assert.equal(claudeBot.breakdown.cacheReadTokens, 4000)
  assert.equal(claudeBot.breakdown.cacheWriteTokens, 600)
  assert.equal(claudeBot.matchedSessions, 2)

  // 2. Claude scoped_cwd fallback
  const cwdBot = bundle.botMetrics.find((b) => b.botId === 'bot-cwd')
  assert.ok(cwdBot)
  assert.equal(cwdBot.confidence, 'scoped_cwd')
  assert.equal(cwdBot.tokenDataAvailable, true)
  assert.equal(cwdBot.breakdown.totalTokens, 350)

  // 3. Codex exact_session with reasoning & cacheRead
  const codexBot = bundle.botMetrics.find((b) => b.botId === 'bot-codex')
  assert.ok(codexBot)
  assert.equal(codexBot.confidence, 'exact_session')
  assert.equal(codexBot.breakdown.totalTokens, 5600)
  assert.equal(codexBot.breakdown.cacheReadTokens, 4200)
  assert.equal(codexBot.breakdown.reasoningTokens, 250)

  // 4. Pi exact_session from JSONL message.usage
  const piBot = bundle.botMetrics.find((b) => b.botId === 'bot-pi')
  assert.ok(piBot)
  assert.equal(piBot.confidence, 'exact_session')
  assert.equal(piBot.tokenDataAvailable, true)
  assert.equal(piBot.breakdown.inputTokens, 2000)
  assert.equal(piBot.breakdown.outputTokens, 500)
  assert.equal(piBot.breakdown.cacheReadTokens, 1200)
  assert.equal(piBot.breakdown.cacheWriteTokens, 100)
  assert.equal(piBot.breakdown.reasoningTokens, 75)
  assert.equal(piBot.breakdown.totalTokens, 3875)
  assert.ok(Math.abs((piBot.breakdown.costUsd ?? 0) - 0.02) < 1e-6)

  // 5. Antigravity honest blind spot + optional stepCount (ZERO fabricated tokens!)
  const agyBot = bundle.botMetrics.find((b) => b.botId === 'bot-agy')
  assert.ok(agyBot)
  assert.equal(agyBot.confidence, 'unattributed')
  assert.equal(agyBot.tokenDataAvailable, false)
  assert.equal(agyBot.blindSpotReason, '运行时未上报 Token 用量')
  assert.equal(agyBot.breakdown.totalTokens, 0)
  assert.equal(agyBot.stepCount, 42)

  // 6. OpenCode honest blind spot (missing file -> ZERO fabricated tokens!)
  const ocBot = bundle.botMetrics.find((b) => b.botId === 'bot-oc')
  assert.ok(ocBot)
  assert.equal(ocBot.confidence, 'unattributed')
  assert.equal(ocBot.tokenDataAvailable, false)
  assert.equal(ocBot.blindSpotReason, '本机未发现用量文件')
  assert.equal(ocBot.breakdown.totalTokens, 0)

  // 7. Group metrics: CoreGroup gets ONLY g1 sessions (4700 + 5600 + 3875 = 14175), NOT g2's 1600!
  const g1 = bundle.groupMetrics.find((g) => g.groupId === 'grp-1')
  const g2 = bundle.groupMetrics.find((g) => g.groupId === 'grp-2')
  assert.ok(g1 && g2)
  assert.equal(g1.totalMembers, 5)
  assert.equal(g1.attributedMembers, 3)
  assert.equal(g1.blindSpotMembers, 2)
  assert.deepEqual(g1.blindSpotBotNames.sort(), ['AgyLead', 'OpenCodeBot'])
  assert.equal(g1.breakdown.totalTokens, 4700 + 5600 + 3875)
  assert.equal(g2.breakdown.totalTokens, 1600)
  assert.equal(g2.attributedMembers, 1)
  assert.equal(g2.blindSpotMembers, 0)

  // 8. Strict privacy & path hygiene: zero secrets and zero private paths leaked!
  const serialized = JSON.stringify(bundle)
  assert.ok(!serialized.includes('SECRET_'))
  assert.ok(!serialized.includes('private-orca-appdata'))
  assert.ok(!serialized.includes('private-bots'))
  assert.ok(!serialized.includes('private-pi-sessions'))
  assert.ok(!serialized.includes(root))
})

test('Stage 2 B4 & N3 regressions: Pi same-basename zero double-count, oversized/corrupt/truncated sanitized warnings, symmetric Group coverage, and provider runtime backfill', () => {
  const root = createTempRoot()
  const appDataDir = path.join(root, 'secret-appdata')
  const botsDir = path.join(root, 'secret-bots')
  const piDir = path.join(root, 'secret-pi')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(path.join(botsDir, 'pi-only'), { recursive: true })
  fs.mkdirSync(path.join(piDir, 'dir-a'), { recursive: true })
  fs.mkdirSync(path.join(piDir, 'dir-b'), { recursive: true })

  // Bot missing `agent` field in bot.json -> runtime must backfill from agent_session_records.provider ('pi')!
  fs.writeFileSync(path.join(botsDir, 'pi-only', 'bot.json'), JSON.stringify({ id: 'bot-pi-1', name: 'PiNoAgent' }), 'utf8')

  const orch = new DatabaseSync(path.join(appDataDir, 'orchestration.db'))
  orch.exec('CREATE TABLE bot_groups (id TEXT PRIMARY KEY, record TEXT NOT NULL); CREATE TABLE bot_group_sidebar (group_id TEXT PRIMARY KEY, sidebar_order INTEGER, latest TEXT);')
  orch.prepare('INSERT INTO bot_groups VALUES (?, ?)').run(
    'grp-a',
    JSON.stringify({ id: 'grp-a', name: 'GroupA', members: [{ botId: 'bot-pi-1', sessionId: 'orca-pi-a' }] })
  )
  // Shared bot in GroupB has ZERO sessions in GroupB -> N3 requires GroupB attributedMembers === 0!
  orch.prepare('INSERT INTO bot_groups VALUES (?, ?)').run(
    'grp-b',
    JSON.stringify({ id: 'grp-b', name: 'GroupB', members: [{ botId: 'bot-pi-1', sessionId: 'orca-pi-b-idle' }] })
  )
  orch.close()

  // Two Pi files with the EXACT same basename in different subdirectories!
  const realPiFile = path.join(piDir, 'dir-a', 'same-name.jsonl')
  const duplicateBaseFile = path.join(piDir, 'dir-b', 'same-name.jsonl')
  const usageLine = JSON.stringify({
    type: 'message',
    timestamp: '2026-12-16T02:00:00.000Z',
    message: { content: 'SECRET_PI_BODY', usage: { input: 100, output: 50, totalTokens: 150 } }
  })
  // Include 1 corrupt line in realPiFile to verify corrupt-line warning!
  fs.writeFileSync(realPiFile, `${usageLine}\n{"message":{"usage":BROKEN\n`, 'utf8')
  fs.writeFileSync(duplicateBaseFile, `${usageLine}\n`, 'utf8')

  // Corrupt orca-claude-usage.json -> must produce sanitized warning
  fs.writeFileSync(path.join(appDataDir, 'orca-claude-usage.json'), '{not-valid-json', 'utf8')

  const asd = new DatabaseSync(path.join(appDataDir, 'agent-session-domain.db'))
  asd.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL);')
  asd.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(
    'orca-pi-a',
    JSON.stringify({ provider: 'pi', providerHandleChain: [{ handle: { agent: 'pi', nativeId: realPiFile } }] })
  )
  asd.close()

  const emptyActive = worker.queryActiveOrcaBots({ env: { BOTS_CONTEXT_HUB_ACTIVE_BOTS: '[]' } })
  const bundle = worker.buildBotAndGroupMetrics({
    orcaAppDataDir: appDataDir,
    botsDir,
    piSessionsDir: piDir,
    agySessionsDir: null,
    now: new Date('2026-12-16T05:00:00.000Z'),
    activeLookup: emptyActive
  })

  // B4: Exact path match ONLY -> 150 tokens (NOT 300!), matchedSessions === 1!
  const piBot = bundle.botMetrics.find((b) => b.botId === 'bot-pi-1')
  assert.ok(piBot)
  assert.equal(piBot.runtime, 'pi') // N3 runtime backfilled from agent_session_records.provider!
  assert.equal(piBot.matchedSessions, 1)
  assert.equal(piBot.breakdown.totalTokens, 150)

  // N3: GroupA has 1/1 attributed; GroupB has 0/1 attributed (symmetric!)
  const grpA = bundle.groupMetrics.find((g) => g.groupId === 'grp-a')
  const grpB = bundle.groupMetrics.find((g) => g.groupId === 'grp-b')
  assert.equal(grpA?.attributedMembers, 1)
  assert.equal(grpA?.breakdown.totalTokens, 150)
  assert.equal(grpB?.attributedMembers, 0)
  assert.equal(grpB?.coverageRatio, 0)
  assert.equal(grpB?.breakdown.totalTokens, 0)

  // B4 warnings: corrupt JSONL line + corrupt usage JSON reported with ZERO private path leaks!
  assert.ok(bundle.attributionWarnings.some((w) => /损坏 JSONL/.test(w)))
  assert.ok(bundle.attributionWarnings.some((w) => /orca-claude-usage\.json/.test(w)))
  assert.ok(!JSON.stringify(bundle).includes(root))
  assert.ok(!JSON.stringify(bundle).includes('SECRET_'))

  // B4 oversized Pi file & maxPiFiles truncation produce explicit sanitized warnings
  const bundleLimited = worker.buildBotAndGroupMetrics({
    orcaAppDataDir: appDataDir,
    botsDir,
    piSessionsDir: piDir,
    agySessionsDir: null,
    now: new Date('2026-12-16T05:00:00.000Z'),
    activeLookup: emptyActive,
    maxPiFiles: 1,
    maxPiFileBytes: 10
  })
  assert.ok(bundleLimited.attributionWarnings.some((w) => /扫描上限/.test(w)))
  assert.ok(bundleLimited.attributionWarnings.some((w) => /上限/.test(w)))
  assert.ok(!JSON.stringify(bundleLimited).includes(root))
})
