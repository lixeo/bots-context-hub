// item:604 F1 Knowledge tab direct ctx:// handle open, search, narrow layout, and safe errors.
import { afterEach, assert, hostError, mockHost, mount, stored, test, type TestPanel } from 'orca/testing'
import * as panel from '../panel'
import type {
  ComplianceAudit,
  HubEntryDetail,
  HubOverview,
  HubSearchHit,
  HubSearchResult
} from '../protocol'
import { emptyGroupsFixture, emptySkillsFixture, usageFixture } from './panel-helpers'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const overviewFixture: HubOverview = {
  dbPath: 'hub.sqlite',
  dbExists: true,
  scopeFilter: null,
  scopes: ['docs.v1', 'docs-2'],
  ssots: [],
  entries: [
    {
      handle: 'ctx://docs.v1/alpha._-key',
      scope: 'docs.v1',
      key: 'alpha._-key',
      title: 'Alpha Doc',
      summary: 'Summary alpha',
      char_count: 5000,
      section_count: 2,
      author_bot: 'builder',
      item_ref: '604',
      created_at: 1,
      updated_at: 200,
      estimated_saved_chars: 4000
    }
  ],
  entriesOffset: 0,
  entriesLimit: 50,
  entriesHasMore: false,
  entriesNextOffset: null,
  totalEntries: 1,
  totalChars: 5000,
  estimatedSavedChars: 4000,
  phase1Files: [],
  refreshedAt: 1
}

const complianceFixture: ComplianceAudit = {
  botsDirExists: true,
  activeBotCheckAvailable: false,
  totalBots: 0,
  activeBots: 0,
  compliantBots: 0,
  bots: [],
  nodeVersion: '24.21.0',
  nodeMeetsRequirement: true,
  serverScriptReadable: true,
  workerCliReadable: true,
  canGenerateRegisterCommand: true,
  canGenerateWorkerCliCommand: true,
  commandShellKind: 'posix',
  refreshedAt: 1
}

function baseRequests(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    'groups.overview': () => emptyGroupsFixture,
    'hub.overview': (input?: { scope?: string; offset?: number; limit?: number }) => ({
      ...overviewFixture,
      scopeFilter: input?.scope ?? null,
      entries: overviewFixture.entries.filter((e) => !input?.scope || e.scope === input.scope),
      totalEntries: overviewFixture.entries.filter((e) => !input?.scope || e.scope === input.scope).length
    }),
    'hub.entryDetail': (input: { handle: string }) => makeSimpleDetail(input.handle),
    'metrics.usage': () => usageFixture,
    'compliance.audit': () => complianceFixture,
    'skills.inventory': () => emptySkillsFixture,
    ...extra
  }
}

function makeSimpleDetail(handle: string): HubEntryDetail {
  const scope = handle.split('/')[2] ?? 'docs.v1'
  const key = handle.split('/')[3] ?? 'doc'
  return {
    handle,
    scope,
    key,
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
    updated_at: 100
  }
}

function makeSearchResult(query: string, hits: HubSearchHit[], scope: string | null = null): HubSearchResult {
  return {
    query,
    scope,
    mode: hits.length > 0 ? 'hybrid' : 'empty',
    count: hits.length,
    total_count: hits.length,
    offset: 0,
    has_more: false,
    next_offset: null,
    truncated_by_budget: false,
    hits
  }
}

test('item604 F1-S1: direct handle open validates input, sanitizes errors, and preserves pagination/sections/copy', async () => {
  const detailCalls: Array<{ handle: string; section?: number | string; offset?: number; max_chars?: number }> = []
  const handle = 'ctx://docs.v1/alpha._-key'

  const detailFor = (input: { handle: string; section?: number | string; offset?: number; max_chars?: number }): HubEntryDetail => {
    if (input.handle === 'ctx://docs.v1/missing') {
      throw hostError(
        'action_failed',
        'Entry not found: ctx://docs.v1/missing at /home/private/hub.sqlite\n    at SecretStack (/home/private/stack.mjs:1:1)'
      )
    }
    if (input.handle !== handle) throw hostError('action_failed', 'Unexpected handle')
    if (input.section === 2) {
      return {
        ...makeSimpleDetail(handle),
        text: 'Section two body',
        selected_section: { index: 2, level: 1, heading: 'Details', start: 2400, end: 5000, chars: 2600 },
        sections: [
          { index: 1, level: 1, heading: 'Intro', start: 0, end: 2400, chars: 2400 },
          { index: 2, level: 1, heading: 'Details', start: 2400, end: 5000, chars: 2600 }
        ],
        total_sections: 2,
        section_chars: 2600,
        total_chars: 5000
      }
    }
    if ((input.offset ?? 0) >= 2400) {
      return {
        ...makeSimpleDetail(handle),
        text: 'Second page content',
        offset: 2400,
        returned_chars: 18,
        total_chars: 5000,
        section_chars: 5000,
        sections: [
          { index: 1, level: 1, heading: 'Intro', start: 0, end: 2400, chars: 2400 },
          { index: 2, level: 1, heading: 'Details', start: 2400, end: 5000, chars: 2600 }
        ],
        total_sections: 2,
        author_bot: 'builder',
        item_ref: '604'
      }
    }
    return {
      ...makeSimpleDetail(handle),
      text: 'First page content',
      offset: 0,
      returned_chars: 18,
      total_chars: 5000,
      section_chars: 5000,
      truncated: true,
      next_offset: 2400,
      truncation_notice: 'Truncated output (2400 of 5000 chars shown; max_chars=2400).',
      sections: [
        { index: 1, level: 1, heading: 'Intro', start: 0, end: 2400, chars: 2400 },
        { index: 2, level: 1, heading: 'Details', start: 2400, end: 5000, chars: 2600 }
      ],
      total_sections: 2,
      author_bot: 'builder',
      item_ref: '604'
    }
  }

  const host = mockHost({
    requests: baseRequests({
      'hub.entryDetail': (input: { handle: string; section?: number | string; offset?: number; max_chars?: number }) => {
        detailCalls.push(input)
        return detailFor(input)
      }
    }) as never
  })
  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 2) } } })
  detailCalls.length = 0

  // First screen keeps CompactUi narrow discipline: inputs/buttons only, no Card/open Collapsible.
  const tree = JSON.stringify(view.tree())
  assert.ok(view.find({ type: 'Input', label: 'ctx:// handle' }))
  assert.ok(view.find({ type: 'Input', label: '搜索知识' }))
  assert.ok(view.find({ type: 'Button', text: '打开' }))
  assert.ok(view.find({ type: 'Button', text: '搜索' }))
  assert.equal(view.find({ type: 'Card' }), null)
  assert.equal((view.find({ type: 'Button', text: '打开' })?.props as { disabled?: boolean }).disabled, true)
  assert.equal((view.find({ type: 'Button', text: '搜索' })?.props as { disabled?: boolean }).disabled, true)
  assert.ok(!tree.includes('ENOENT'))

  // Empty handle submit shows a safe error without calling the worker.
  await view.submit({ label: 'ctx:// handle' })
  assert.ok(view.find({ type: 'Callout', text: /句柄无法打开/ }))
  assert.ok(view.find({ text: /请输入 ctx:\/\/<scope>\/<key> 句柄/ }))
  assert.equal(detailCalls.length, 0)

  // Valid handle with outer whitespace + Enter opens detail with canonical handle and page 1.
  await view.type({ label: 'ctx:// handle' }, `  ${handle}  `, { replace: true, submit: true })
  assert.equal(detailCalls.length, 1)
  assert.equal(detailCalls[0].handle, handle)
  assert.equal(detailCalls[0].offset, 0)
  assert.equal(detailCalls[0].max_chars, 2400)
  assert.ok(view.find({ text: handle }))
  assert.ok(view.find({ text: /First page content/ }))
  assert.ok(view.find({ text: /Alpha Doc/ }))
  assert.equal(view.valueOf({ label: 'ctx:// handle' }), handle)

  // 2400-char pagination, section switch, copy handle, and metadata remain functional.
  await view.press({ type: 'Button', text: '下一页' })
  assert.equal(detailCalls[detailCalls.length - 1].offset, 2400)
  assert.ok(view.find({ text: /Second page content/ }))
  await view.press({ type: 'Button', text: '上一页' })
  assert.equal(detailCalls[detailCalls.length - 1].offset, 0)
  await view.select({ label: '按章节预览' }, '2')
  assert.equal(detailCalls[detailCalls.length - 1].section, 2)
  assert.ok(view.find({ text: /Section two body/ }))
  await view.select({ label: '按章节预览' }, 'all')
  await view.press({ type: 'Button', text: '复制句柄' })
  assert.ok(view.find({ label: '可复制 Handle' }))
  await view.toggle({ type: 'Collapsible', label: '条目元信息' })
  const meta = view.find({ type: 'KeyValue', label: '条目元信息' })
  assert.ok(meta)
  const metaProps = JSON.stringify(meta.props)
  assert.ok(metaProps.includes('builder'))
  assert.ok(metaProps.includes('604'))

  // Invalid formats never call the worker and never echo raw/path fragments.
  const invalidInputs = [
    'not-a-handle',
    'ctx://only-scope',
    'ctx://docs.v1/key/extra',
    'ctx://docs.v1/../secret',
    'ctx://docs.v1/key\\evil',
    'ctx://docs.v1/ba\u0001d',
    `ctx://${'a'.repeat(129)}/key`
  ]
  for (const invalid of invalidInputs) {
    const before: number = detailCalls.length
    await view.type({ label: 'ctx:// handle' }, invalid, { replace: true, submit: true })
    assert.equal(detailCalls.length, before, `invalid handle must not reach RPC: ${invalid}`)
    assert.ok(view.find({ type: 'Callout', text: /句柄无法打开/ }), `expected safe error for ${invalid}`)
    const rendered = JSON.stringify(view.tree())
    assert.ok(!rendered.includes('/home/private'), 'path must not be rendered')
    assert.ok(!rendered.includes('SecretStack'), 'stack must not be rendered')
  }
  assert.ok(view.find({ text: /句柄过长/ }))

  // Nonexistent valid-format handle calls worker and renders sanitized not-found error.
  await view.type({ label: 'ctx:// handle' }, 'ctx://docs.v1/missing', { replace: true, submit: true })
  assert.equal(detailCalls[detailCalls.length - 1].handle, 'ctx://docs.v1/missing')
  assert.ok(view.find({ type: 'Callout', text: /详情加载失败/ }))
  assert.ok(view.find({ text: /未找到该条目，请检查 handle 是否正确/ }))
  const afterError = JSON.stringify(view.tree())
  assert.ok(!afterError.includes('/home/private'))
  assert.ok(!afterError.includes('Entry not found'))
  assert.ok(!afterError.includes('SecretStack'))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('item604 F1-S2/S3: search is debounced, bounded, clickable, scope-aware, and degrades safely', async () => {
  const searchInputs: Array<{ query: string; scope?: string; limit?: number; offset?: number }> = []
  const detailCalls: Array<{ handle: string }> = []
  const hits: HubSearchHit[] = [
    {
      handle: 'ctx://docs.v1/alpha._-key',
      scope: 'docs.v1',
      key: 'alpha._-key',
      title: 'Alpha CJK 文档',
      matched_section: { index: 1, heading: 'Intro' },
      snippet: '水印 验收 alpha body',
      char_count: 5000,
      updated_at: 200
    },
    {
      handle: 'ctx://docs.v1/beta-key',
      scope: 'docs.v1',
      key: 'beta-key',
      title: 'Beta English Doc',
      matched_section: null,
      snippet: 'beta snippet',
      char_count: 120,
      updated_at: 100
    }
  ]

  const host = mockHost({
    requests: baseRequests({
      'hub.search': (input: { query: string; scope?: string; limit?: number; offset?: number }) => {
        searchInputs.push(input)
        const query = input.query
        if (query === 'boom') {
          throw hostError('action_failed', 'ENOENT: /home/private/hub.sqlite\n    at SecretStack (/home/private/stack.mjs:1:1)')
        }
        if (query === 'none') return makeSearchResult(query, [], input.scope ?? null)
        if (query === 'all') {
          const many = Array.from({ length: 25 }, (_, i) => ({
            ...hits[0],
            handle: `ctx://docs.v1/hit-${i + 1}`,
            key: `hit-${i + 1}`,
            title: `Hit ${i + 1}`
          }))
          return { ...makeSearchResult(query, many, input.scope ?? null), count: 25, total_count: 25, has_more: true, next_offset: 25 }
        }
        const matched = hits.filter(
          (hit) =>
            hit.title.toLowerCase().includes(query.toLowerCase()) ||
            hit.snippet.toLowerCase().includes(query.toLowerCase()) ||
            hit.handle.toLowerCase().includes(query.toLowerCase()) ||
            query === '水印 验收' ||
            query === 'scoped'
        )
        return makeSearchResult(query, matched, input.scope ?? null)
      },
      'hub.entryDetail': (input: { handle: string }) => {
        detailCalls.push(input)
        return { ...makeSimpleDetail(input.handle), title: `Detail ${input.handle}`, text: `Opened ${input.handle}` }
      }
    }) as never
  })
  view = await mount(panel, { host, persisted: { plugin: { activeTab: stored('hub', 2) } } })
  detailCalls.length = 0
  searchInputs.length = 0

  const searchInput = { label: '搜索知识' }
  // Empty query: button disabled, submit sends no request.
  assert.equal((view.find({ type: 'Button', text: '搜索' })?.props as { disabled?: boolean }).disabled, true)
  await view.submit(searchInput)
  assert.equal(searchInputs.length, 0)

  // Typing is debounced: no request before the timer, exactly one after.
  await view.type(searchInput, '水印 验收', { replace: true })
  assert.equal(searchInputs.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 360))
  await view.settled()
  assert.equal(searchInputs.length, 1)
  assert.deepEqual(searchInputs[0], { query: '水印 验收', limit: 20 })
  assert.ok(view.find({ type: 'ListItem', label: 'Alpha CJK 文档' }))
  await view.press({ type: 'ListItem', label: 'Alpha CJK 文档' })
  assert.equal(detailCalls[detailCalls.length - 1].handle, 'ctx://docs.v1/alpha._-key')
  assert.ok(view.find({ text: /Opened ctx:\/\/docs\.v1\/alpha\._-key/ }))

  // English and exact handle searches submit immediately and open their detail.
  await view.type(searchInput, 'beta', { replace: true, submit: true })
  assert.equal(searchInputs[searchInputs.length - 1].query, 'beta')
  assert.ok(view.find({ type: 'ListItem', label: 'Beta English Doc' }))
  await view.press({ type: 'ListItem', label: 'Beta English Doc' })
  assert.equal(detailCalls[detailCalls.length - 1].handle, 'ctx://docs.v1/beta-key')

  await view.type(searchInput, 'ctx://docs.v1/beta-key', { replace: true, submit: true })
  assert.equal(searchInputs[searchInputs.length - 1].query, 'ctx://docs.v1/beta-key')
  assert.ok(view.find({ type: 'ListItem', label: 'Beta English Doc' }))

  // No results degrade to a friendly message.
  await view.type(searchInput, 'none', { replace: true, submit: true })
  assert.ok(view.find({ text: '未找到匹配条目' }))
  assert.equal(view.find({ type: 'Callout', text: /搜索不可用/ }), null)

  // Snapshot/search failure degrades safely with no path/stack echo.
  await view.type(searchInput, 'boom', { replace: true, submit: true })
  assert.ok(view.find({ type: 'Callout', text: /搜索不可用/ }))
  assert.ok(view.find({ text: /搜索不可用：读取只读快照失败，请稍后重试/ }))
  const failureTree = JSON.stringify(view.tree())
  assert.ok(!failureTree.includes('/home/private'))
  assert.ok(!failureTree.includes('ENOENT'))
  assert.ok(!failureTree.includes('SecretStack'))

  // Bounded rendering: 25 hits show at most 20.
  await view.type(searchInput, 'all', { replace: true, submit: true })
  assert.ok(view.find({ type: 'ListItem', label: 'Hit 20' }))
  assert.equal(view.find({ type: 'ListItem', label: 'Hit 21' }), null)
  assert.ok(view.find({ text: /命中 20\/25/ }))

  // Scope filter is forwarded to search.
  await view.select({ label: 'Scope 切换' }, 'scope:docs.v1')
  await view.type(searchInput, 'scoped', { replace: true, submit: true })
  assert.equal(searchInputs[searchInputs.length - 1].scope, 'docs.v1')
  assert.ok(view.find({ type: 'ListItem', label: 'Alpha CJK 文档' }))

  // Clearing the query disables the button and removes stale results without requests.
  const beforeClear = searchInputs.length
  await view.type(searchInput, '', { replace: true })
  assert.equal(searchInputs.length, beforeClear)
  assert.equal((view.find({ type: 'Button', text: '搜索' })?.props as { disabled?: boolean }).disabled, true)
  assert.equal(view.find({ type: 'ListItem', label: 'Alpha CJK 文档' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
