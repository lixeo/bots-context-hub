// Worker Tab 1 hub.entryDetail fallback and Tab 2 usage/freshness/L3/coverage tests.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, mountWorker, test } from 'orca/testing'
import { resolveShimPaths } from '../../mcp/shim-runtime.mjs'
import { openStore } from '../../mcp/store.mjs'
import { buildPlatformExecInvocation, defaultProbeNodeCapabilities } from '../platform'
import * as main from '../worker'
import { createTempRoot, parsePs51BotToolsAddArgv, tokenizeOrcaCommand } from './helpers'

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
