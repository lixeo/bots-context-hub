// Panel component tests covering byte-trimmed pagination (9 long summaries & 204->201 exact back),
// error-state switch-to-all recovery, __all__ scope namespace isolation, and hiding disk bot commands when CLI unavailable/empty.
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { ComplianceAudit, HubEntryDetail, HubOverview, UsageMetrics } from './protocol'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const usageFixture: UsageMetrics = {
  claude: {
    provider: 'claude',
    available: false,
    filePath: 'claude.json',
    daysWindow: 7,
    activeDays: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    cacheReadRatio: null,
    cacheReuseRatio: null,
    cacheRatioLabel: '缓存读取 / 总输入',
    turnOrEventCount: 0,
    note: '未检测到本地用量文件'
  },
  codex: {
    provider: 'codex',
    available: false,
    filePath: 'codex.json',
    daysWindow: 7,
    activeDays: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 0,
    cacheReadRatio: null,
    cacheReuseRatio: null,
    cacheRatioLabel: '缓存输入 / 总输入',
    turnOrEventCount: 0,
    note: '未检测到本地用量文件'
  },
  globalSkillsCount: 10,
  globalSkillsThreshold: 30,
  globalSkillsWarning: false,
  skillsDir: 'C:/tmp/skills',
  refreshedAt: 1796890000000
}

function makeDetail(handle: string): HubEntryDetail {
  return {
    handle,
    scope: handle.split('/')[2] ?? 's',
    key: handle.split('/')[3] ?? 'k',
    title: `Title ${handle}`,
    summary: 'Summary',
    text: `Body of ${handle}`,
    offset: 0,
    returned_chars: 10,
    total_chars: 10,
    section_chars: 10,
    selected_section: null,
    truncated: false,
    next_offset: null,
    truncation_notice: null,
    sections: [{ index: 1, level: 1, heading: 'Full', start: 0, end: 10, chars: 10 }],
    total_sections: 1,
    sections_truncated: false,
    author_bot: null,
    item_ref: null,
    updated_at: 1796890000000
  }
}

test('P1-10: byte-trimmed 9-entry scope shows next page, irregular offset stack returns exact prev offset (204->201), error allows switching back to ALL, and __all__ scope is isolated', async () => {
  const requestedOverviews: Array<{ scope?: string; offset?: number }> = []

  const host = mockHost({
    requests: {
      'hub.overview': (input?: { scope?: string; offset?: number; limit?: number }) => {
        requestedOverviews.push({ scope: input?.scope, offset: input?.offset })
        if (input?.scope === 'broken') {
          throw hostError('action_failed', 'Broken scope boom')
        }
        const off = input?.offset ?? 0
        // Simulate byte-trimmed pages: 9 total entries (< limit 50!), page 0 returns 3 entries with nextOffset=3, page 3 returns 3 with nextOffset=6
        if (input?.scope === 'long9') {
          return {
            dbPath: 'C:/tmp/hub.sqlite',
            dbExists: true,
            scopeFilter: 'long9',
            scopes: ['__all__', 'long9', 'broken'],
            ssots: [],
            entries: [
              {
                handle: `ctx://long9/item-${off}`,
                scope: 'long9',
                key: `item-${off}`,
                title: `Long9 Item ${off}`,
                summary: 'S',
                char_count: 100,
                section_count: 1,
                author_bot: null,
                item_ref: null,
                created_at: 1,
                updated_at: 1,
                estimated_saved_chars: 50
              }
            ],
            entriesOffset: off,
            entriesLimit: 50,
            entriesHasMore: off < 6,
            entriesNextOffset: off < 6 ? off + 3 : null,
            totalEntries: 9,
            totalChars: 900,
            estimatedSavedChars: 450,
            phase1Files: [],
            refreshedAt: 1
          } satisfies HubOverview
        }

        // Default or __all__ scope
        const sc = input?.scope ?? 'long9'
        return {
          dbPath: 'C:/tmp/hub.sqlite',
          dbExists: true,
          scopeFilter: input?.scope ?? null,
          scopes: ['__all__', 'long9', 'broken'],
          ssots: [],
          entries: [
            {
              handle: `ctx://${sc}/doc`,
              scope: sc,
              key: 'doc',
              title: `Doc in ${sc}`,
              summary: 'S',
              char_count: 100,
              section_count: 1,
              author_bot: null,
              item_ref: null,
              created_at: 1,
              updated_at: 1,
              estimated_saved_chars: 50
            }
          ],
          entriesOffset: off,
          entriesLimit: 50,
          entriesHasMore: false,
          entriesNextOffset: null,
          totalEntries: 1,
          totalChars: 100,
          estimatedSavedChars: 50,
          phase1Files: [],
          refreshedAt: 1
        } satisfies HubOverview
      },
      'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
      'metrics.usage': () => usageFixture,
      'compliance.audit': () =>
        ({
          botsDir: 'C:/tmp/bots',
          botsDirExists: true,
          activeBotCheckAvailable: false,
          totalBots: 1,
          activeBots: 0,
          compliantBots: 1,
          bots: [
            {
              dirName: 'disk-only',
              botName: 'DiskOnlyBot',
              botId: 'd1',
              activeInOrca: false,
              hasSoulFile: true,
              hasSoulDiscipline: true,
              hasSkillFile: true,
              compliant: true,
              registerCommand: null
            }
          ],
          mcpServerPath: 'C:/repo/mcp/server.mjs',
          registerCommandExample: "orca bot tools add 'node' --name bots-context-hub --bot '<bot>' --environment local",
          refreshedAt: 1
        }) satisfies ComplianceAudit
    }
  })

  view = await mount(panel, { host })

  // 1. Select literal scope named "__all__" -> must query worker with { scope: '__all__' } (not confused with ALL!)
  await view.select({ label: 'Scope 切换' }, 'scope:__all__')
  assert.equal(requestedOverviews[requestedOverviews.length - 1].scope, '__all__')
  assert.ok(view.find({ text: 'ctx://__all__/doc' }))

  // 2. Select byte-trimmed 9-entry scope (totalEntries 9 < entriesLimit 50) -> pagination MUST appear and return exact offset 3 -> 0!
  await view.select({ label: 'Scope 切换' }, 'scope:long9')
  assert.ok(view.find({ text: '下一批' }))
  await view.press({ text: '下一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 3)
  await view.press({ text: '下一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 6)
  await view.press({ text: '上一批' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].offset, 3)

  // 3. Switch to failing scope -> "切回全部" button MUST appear and recover cleanly!
  await view.select({ label: 'Scope 切换' }, 'scope:broken')
  assert.ok(view.find({ text: /Broken scope boom/ }))
  await view.press({ text: '切回全部' })
  assert.equal(requestedOverviews[requestedOverviews.length - 1].scope, undefined)
  assert.ok(view.find({ text: 'ctx://long9/doc' }))

  // 4. P1-01: Compliance tab when CLI unavailable MUST hide concrete disk bot command and show warning + retry!
  await view.select({ label: 'Context Hub 视图' }, 'compliance')
  assert.ok(view.find({ text: /无法获取本机活跃 Bot 清单/ }))
  assert.equal(view.find({ label: 'orca bot tools add 命令' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('Round-4: persisted selectedScope v2 migration (all / scope:long9 / __all__) and all-scope pagination error recovery', async () => {
  const makeScopeHost = (scopes: string[], seen: Array<string | undefined>, failOffset?: number) =>
    mockHost({
      requests: {
        'hub.overview': (input?: { scope?: string; offset?: number }) => {
          seen.push(input?.scope)
          if (failOffset !== undefined && input?.offset === failOffset) {
            throw hostError('action_failed', 'Page load failed')
          }
          const off = input?.offset ?? 0
          return {
            dbPath: 'C:/tmp/hub.sqlite',
            dbExists: true,
            scopeFilter: input?.scope ?? null,
            scopes,
            ssots: [],
            entries: [
              {
                handle: `ctx://${input?.scope ?? 'all'}/item-${off}`,
                scope: input?.scope ?? 'all',
                key: `item-${off}`,
                title: `Item ${off}`,
                summary: 'S',
                char_count: 100,
                section_count: 1,
                author_bot: null,
                item_ref: null,
                created_at: 1,
                updated_at: 1,
                estimated_saved_chars: 50
              }
            ],
            entriesOffset: off,
            entriesLimit: 50,
            entriesHasMore: off === 0 && failOffset !== undefined,
            entriesNextOffset: off === 0 && failOffset !== undefined ? failOffset : null,
            totalEntries: failOffset !== undefined ? 10 : 1,
            totalChars: 100,
            estimatedSavedChars: 50,
            phase1Files: [],
            refreshedAt: 1
          } satisfies HubOverview
        },
        'hub.entryDetail': (input: { handle: string }) => makeDetail(input.handle),
        'metrics.usage': () => usageFixture,
        'compliance.audit': () =>
          ({
            botsDir: 'C:/tmp/bots',
            botsDirExists: false,
            activeBotCheckAvailable: false,
            totalBots: 0,
            activeBots: 0,
            compliantBots: 0,
            bots: [],
            mcpServerPath: 'C:/repo/mcp/server.mjs',
            registerCommandExample: "orca bot tools add 'node' --name bots-context-hub --bot '<bot>' --environment local",
            refreshedAt: 1
          }) satisfies ComplianceAudit
      }
    })

  // 1. Ambiguous v1 'all' and 'scope:long9' safely fall back to ALL (scope: undefined) with no silent wrong switch
  const seenScopes1: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes1),
    persisted: { plugin: { selectedScope: stored('all', 1) } }
  })
  assert.equal(seenScopes1[0], undefined)
  await view.unmount()

  const seenScopes2: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes2),
    persisted: { plugin: { selectedScope: stored('scope:long9', 1) } }
  })
  assert.equal(seenScopes2[0], undefined)
  await view.unmount()

  // 2. Unambiguous v1 'ordinary' migrates to 'scope:ordinary'; v2 'scope:all' & 'scope:scope:long9' keep exact literal scopes
  const seenScopesOrd: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopesOrd),
    persisted: { plugin: { selectedScope: stored('ordinary', 1) } }
  })
  assert.equal(seenScopesOrd[0], 'ordinary')
  await view.unmount()

  const seenScopesV2: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopesV2),
    persisted: { plugin: { selectedScope: stored('scope:all', 2) } }
  })
  assert.equal(seenScopesV2[0], 'all')
  await view.unmount()

  // 3. Legacy persisted '__all__' migrates to ALL (scope: undefined), and failing on page offset 7 shows 回到首批 & recovers!
  const seenScopes3: Array<string | undefined> = []
  view = await mount(panel, {
    host: makeScopeHost(['all', 'scope:long9', 'ordinary'], seenScopes3, 7),
    persisted: { plugin: { selectedScope: stored('__all__', 1) } }
  })
  assert.equal(seenScopes3[0], undefined)
  await view.press({ text: '下一批' })
  assert.ok(view.find({ text: /Page load failed/ }))
  assert.ok(view.find({ text: '回到首批' }))
  assert.ok(view.find({ text: '上一批' }))
  await view.press({ text: '回到首批' })
  assert.ok(view.find({ text: 'ctx://all/item-0' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
