// Context Hub SQLite store tests (Markdown sections, hybrid search, SSOT budgeting, v0.4.0 regressions).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import {
  codePointLength,
  findCaseInsensitiveUtf16Index,
  HARD_MAX_CHARS,
  MAX_SNIPPET_CHARS,
  MAX_SSOT_GOAL_CHARS,
  MAX_SSOT_ITEM_CHARS,
  MAX_SSOT_LIST_ITEMS,
  openStore,
  parseMarkdownSections,
  safeSliceRange
} from './store.mjs'
import {
  createSessionState,
  handleJsonRpcMessage,
  MAX_RESPONSE_FRAME_BYTES
} from './server.mjs'
import {
  hasLoneSurrogate,
  makeTempDb,
  VALID_INIT_2025
} from './tests/helpers.mjs'

describe('store.mjs', () => {
  test('P1-08: CommonMark ATX (CRLF, pure CR, # C#, 0-3 indent, empty ATX), fences, HTML comments, and 4-space indented <!--', () => {
    const md = [
      '# C#',
      'Body of C#.',
      '  ## Indented Heading',
      'Body of indented.',
      '<!--',
      '# Heading Inside HTML Comment',
      '-->',
      '    <!-- 4-space indented code comment must NOT swallow following headings',
      '    ### Four Spaces Not Heading',
      '```md',
      '# Heading Inside Real Fence',
      '```not-a-closing-fence',
      '## Still Inside Fence',
      '```   ',
      '### 2026 plan ##  ',
      'Body 2026.',
      '##'
    ].join('\r\n')

    const sections = parseMarkdownSections(md)
    assert.deepEqual(
      sections.map((s) => ({ level: s.level, heading: s.heading })),
      [
        { level: 1, heading: 'C#' },
        { level: 2, heading: 'Indented Heading' },
        { level: 3, heading: '2026 plan' },
        { level: 2, heading: '(untitled)' }
      ]
    )

    const crSections = parseMarkdownSections('# First\rBody 1\r## Second\rBody 2')
    assert.deepEqual(
      crSections.map((s) => s.heading),
      ['First', 'Second']
    )
  })

  test('P1-09: safeSliceRange never splits surrogate pairs and max_chars=1 on emoji returns BUDGET_TOO_SMALL', () => {
    const text = 'A🚀B𠀀C🎉D'
    let offset = 0
    let rebuilt = ''
    while (offset < text.length) {
      const slice = safeSliceRange(text, offset, offset + 2)
      assert.equal(hasLoneSurrogate(slice.text), false)
      assert.ok(slice.end > offset)
      rebuilt += slice.text
      offset = slice.end
    }
    assert.equal(rebuilt, text)

    const dbPath = makeTempDb('emoji-budget.sqlite')
    const store = openStore({ dbPath })
    try {
      store.putEntry({ scope: 'em', key: 'e1', title: 'Emoji Doc', summary: 'Starts with emoji', content: '🚀hello' })
      assert.throws(
        () => store.getEntry({ handle: 'ctx://em/e1', offset: 0, max_chars: 1 }),
        (err) => err.code === 'BUDGET_TOO_SMALL' && err.details?.min_required_chars === 2
      )
      const page1 = store.getEntry({ handle: 'ctx://em/e1', offset: 0, max_chars: 2 })
      assert.equal(page1.text, '🚀')
      assert.equal(page1.next_offset, 2)
    } finally {
      store.close()
    }
  })

  test('P1-07: hybrid Han (incl. Ext-B 𠀀) + symbol search, İ offset mapping, and diacritic-insensitive Istanbul', () => {
    const dbPath = makeTempDb('search-p107.sqlite')
    const store = openStore({ dbPath })
    try {
      store.putEntry({ scope: 's', key: 'zh-exact', title: 'Doc 1', summary: 'S1', content: '中文' })
      store.putEntry({ scope: 's', key: 'zh-sub', title: 'Doc 2', summary: 'S2', content: '高级中文检索系统' })
      store.putEntry({ scope: 's', key: 'extb-exact', title: 'Doc 3', summary: 'S3', content: '𠀀' })
      store.putEntry({ scope: 's', key: 'extb-sub', title: 'Doc 4', summary: 'S4', content: '高𠀀级' })
      store.putEntry({ scope: 's', key: 'sym-space', title: 'Space Doc', summary: 'S5', content: 'path a separated' })
      store.putEntry({ scope: 's', key: 'sym-slash', title: 'Slash Doc', summary: 'S6', content: 'exact path/a literal' })
      store.putEntry({
        scope: 's',
        key: 'turkish',
        title: 'Turkish Case Fold',
        summary: 'S7',
        content: `# Sec 1\n${'İ'.repeat(16)}needle and İstanbul\n# Sec 2\nother text`
      })

      assert.equal(store.searchEntries({ scope: 's', query: '中文' }).count, 2)
      assert.equal(store.searchEntries({ scope: 's', query: '𠀀' }).count, 2)
      assert.equal(store.searchEntries({ scope: 's', query: 'path/a' }).hits[0].handle, 'ctx://s/sym-slash')
      assert.equal(store.searchEntries({ scope: 's', query: 'NEEDLE' }).hits[0].matched_section?.index, 1)
      const istHits = store.searchEntries({ scope: 's', query: 'istanbul' })
      assert.equal(istHits.count, 1)
      assert.equal(istHits.hits[0].matched_section?.index, 1)
      assert.ok(istHits.hits[0].snippet.length <= MAX_SNIPPET_CHARS)
    } finally {
      store.close()
    }
  })

  test('P1-02 & P1-04a: codePointLength matches JSON Schema, legacy 40K goal + 600-char decision SSOT shrinks with fixed small receipt', () => {
    const dbPath = makeTempDb('p102-p104.sqlite')
    const store = openStore({ dbPath })
    try {
      const emojiTitle = '🚀'.repeat(200)
      assert.equal(
        store.putEntry({ scope: 'u', key: 'emoji', title: emojiTitle, summary: 'ok', content: 'body' }).title,
        emojiTitle
      )
      assert.throws(
        () => store.putEntry({ scope: 'u', key: 'spaces', title: `${' '.repeat(300)}T`, summary: 'ok', content: 'body' }),
        (err) => err.code === 'INVALID_PARAMS'
      )

      // Seed legacy SSOT with 40,000-char goal and a 600-char decision
      const longDecision = 'D'.repeat(600)
      const longGoal = 'G'.repeat(40000)
      store.db
        .prepare(
          `INSERT INTO ssot (scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version)
           VALUES (?, ?, ?, '[]', '[]', ?, 1)`
        )
        .run('legacy', longGoal, JSON.stringify([longDecision, 'keep-me']), Date.now())

      const receipt = store.patchSsot({
        scope: 'legacy',
        expected_version: 1,
        remove_decisions: [longDecision]
      })
      assert.equal(receipt.version, 2)
      assert.equal(receipt.decision_count, 1)
      assert.equal(receipt.goal_chars, 40000)
      // Fixed small receipt does NOT echo the 40,000-char goal
      assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') < 300)

      assert.throws(
        () => store.getEntry({ handle: 'ctx://u/emoji', max_chars: HARD_MAX_CHARS + 1 }),
        (err) => err.code === 'INVALID_PARAMS'
      )
    } finally {
      store.close()
    }
  })

  test('buildSnippet: large non-matching body on title/summary hit stays bounded and fast while preserving diacritic & CJK matching', () => {
    const store = openStore({ dbPath: makeTempDb('snippet-perf.sqlite') })
    try {
      const fillerChunk = 'Café résumé naïve 文档常规段落内容 filler0 filler1 filler2.\n'
      const largeBody = `# Overview\n${fillerChunk.repeat(4500)}\n## Target Section\nNear the end sits İstanbul with café notes.\n`
      assert.ok(largeBody.length > 200_000)

      store.putEntry({
        scope: 'perf',
        key: 'title-hit-only',
        title: 'Quarterly Architecture Roadmap Migration Checklist Alpha Beta Gamma Delta Epsilon',
        summary: 'Summary anchor for title-only search hit without body matches.',
        content: largeBody
      })

      const t0 = performance.now()
      const res = store.searchEntries({
        scope: 'perf',
        query: 'Quarterly Architecture Roadmap Migration Checklist Alpha Beta Gamma Delta Epsilon'
      })
      const elapsedMs = performance.now() - t0

      assert.equal(res.count, 1)
      assert.equal(res.hits[0].matched_section, null)
      assert.ok(res.hits[0].snippet.startsWith('Summary anchor for title-only search hit'))
      assert.ok(res.hits[0].snippet.length <= MAX_SNIPPET_CHARS)
      assert.ok(elapsedMs < 500, `Expected title-only search on large body to stay fast (<500ms), took ${elapsedMs.toFixed(1)}ms`)

      const diacriticHit = store.searchEntries({ scope: 'perf', query: 'istanbul' })
      assert.equal(diacriticHit.count, 1)
      assert.equal(diacriticHit.hits[0].matched_section?.heading, 'Target Section')
      assert.match(diacriticHit.hits[0].snippet, /İstanbul/)

      // Greek final sigma folding consistency: "ΑΣ" matches "άσ" at offset 0 and works for section heading lookup
      assert.equal(findCaseInsensitiveUtf16Index('ΑΣ', 'άσ'), 0)
      assert.equal(findCaseInsensitiveUtf16Index('prefix ΌΔΟΣ suffix', 'οδός'), 7)
      store.putEntry({
        scope: 'perf',
        key: 'greek-sigma',
        title: 'Greek Headings',
        summary: 'Sigma summary',
        content: '# Intro\nStart.\n## ΑΣ\nGreek final sigma section body.\n'
      })
      const sigmaSec = store.getEntry({ handle: 'ctx://perf/greek-sigma', section: 'άσ' })
      assert.equal(sigmaSec.selected_section?.heading, 'ΑΣ')
      assert.match(sigmaSec.text, /Greek final sigma section body/)

      // Fallback snippet collapses long whitespace gaps and still includes words after 3000 spaces
      store.putEntry({
        scope: 'perf',
        key: 'spaced-fallback',
        title: 'SpacedTitleAnchor',
        summary: 'Summary',
        content: `intro${' '.repeat(3000)}more words`
      })
      const spacedRes = store.searchEntries({ scope: 'perf', query: 'SpacedTitleAnchor' })
      assert.equal(spacedRes.count, 1)
      assert.equal(spacedRes.hits[0].matched_section, null)
      assert.equal(spacedRes.hits[0].snippet, 'Summary intro more words')
    } finally {
      store.close()
    }
  })
})

test('metadata hints preserve authors and optimistic locking while allowing incomplete records', t => {
  const store = openStore({ dbPath: makeTempDb() })
  const old = process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR
  t.after(() => {
    store.close()
    if (old === undefined) delete process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR
    else process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR = old
  })
  const doc = { scope: 'test', key: 'one', title: 'title', summary: 'summary', content: 'body' }
  delete process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR
  assert.deepEqual(store.putEntry(doc).metadata_warnings, ['AUTHOR_BOT_MISSING'])
  process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR = 'parent'
  assert.equal(store.putEntry(doc).author_bot, 'parent')
  assert.equal(store.putEntry({ ...doc, key: 'new' }).author_bot, 'parent')
  assert.equal(store.putEntry({ ...doc, author_bot: 'explicit' }).author_bot, 'explicit')
  assert.equal(store.putEntry(doc).author_bot, 'explicit')
  process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR = 'a'.repeat(129)
  assert.deepEqual(store.putEntry({ ...doc, key: 'other' }).metadata_warnings, ['AUTHOR_BOT_MISSING'])
  const patch = { scope: 'test', expected_version: 0 }
  assert.deepEqual(store.patchSsot(patch).metadata_warnings, ['SSOT_GOAL_MISSING'])
  assert.throws(() => store.patchSsot(patch), { code: 'VERSION_CONFLICT' })
  assert.equal(store.patchSsot({ ...patch, expected_version: 1, goal: 'ship' }).metadata_warnings, undefined)
  assert.equal(store.patchSsot({ ...patch, expected_version: 2 }).metadata_warnings, undefined)
  assert.deepEqual(store.patchSsot({ ...patch, expected_version: 3, goal: '  ' }).metadata_warnings, ['SSOT_GOAL_MISSING'])
})

describe('v0.4.0 store regressions (SSOT tail-first, CJK/substring/handle search, listIndex perf, actionable errors)', () => {
  test('Item 1: ctx_ssot_get keeps latest decisions and open_questions by default, paginates forward, and flags out-of-bounds offset as truncated', () => {
    const store = openStore({ dbPath: makeTempDb('ssot-v04.sqlite') })
    try {
      const decisions = Array.from({ length: 73 }, (_, i) => `D${String(i + 1).padStart(2, '0')}: ${'决策说明内容细节'.repeat(24)}`)
      const constraints = Array.from({ length: 4 }, (_, i) => `C${i + 1}: 约束条款 ${'红线'.repeat(20)}`)
      const openQuestions = Array.from({ length: 6 }, (_, i) => `Q${i + 1}: 待决问题 ${'验收确认'.repeat(16)}`)
      store.patchSsot({
        scope: 'watermark-v5',
        expected_version: 0,
        goal: 'Watermark v5 release target',
        add_decisions: decisions,
        add_constraints: constraints,
        add_open_questions: openQuestions
      })

      const latestView = store.getSsot({ scope: 'watermark-v5' })
      assert.equal(latestView.decision_count, 73)
      assert.equal(latestView.constraint_count, 4)
      assert.equal(latestView.open_question_count, 6)
      assert.equal(latestView.truncated_by_budget, true)
      assert.equal(latestView.decisions.at(-1), decisions[72])
      assert.ok(latestView.decisions.length < 73 && latestView.decisions.length > 10)
      assert.deepEqual(latestView.open_questions, openQuestions)
      assert.deepEqual(latestView.constraints, constraints)
      assert.equal(latestView.lists.decisions.total, 73)
      assert.equal(latestView.lists.decisions.returned, latestView.decisions.length)
      assert.equal(latestView.lists.decisions.offset, 73 - latestView.decisions.length)
      assert.equal(latestView.lists.decisions.omitted_before, 73 - latestView.decisions.length)
      assert.equal(latestView.lists.decisions.omitted_after, 0)
      assert.equal(latestView.lists.decisions.truncated, true)
      assert.equal(latestView.lists.open_questions.truncated, false)

      const page1 = store.getSsot({ scope: 'watermark-v5', list_offset: 0, list_limit: 5 })
      assert.equal(page1.decisions[0], decisions[0])
      assert.equal(page1.decisions.length, 5)
      assert.equal(page1.lists.decisions.next_offset, 5)
      assert.equal(page1.lists.decisions.omitted_after, 68)
      assert.equal(page1.lists.open_questions.returned, 5)
      assert.equal(page1.lists.open_questions.next_offset, 5)
      assert.equal(page1.truncated_by_budget, true)

      const page2 = store.getSsot({ scope: 'watermark-v5', list_offset: 5, list_limit: 5 })
      assert.equal(page2.decisions[0], decisions[5])
      assert.equal(page2.open_questions.length, 1)
      assert.equal(page2.open_questions[0], openQuestions[5])
      assert.equal(page2.lists.open_questions.next_offset, null)
      assert.equal(page2.lists.open_questions.omitted_before, 5)
      assert.equal(page2.lists.open_questions.truncated, true)

      const oob = store.getSsot({ scope: 'watermark-v5', list_offset: 500, list_limit: 10 })
      assert.deepEqual(oob.decisions, [])
      assert.deepEqual(oob.open_questions, [])
      assert.equal(oob.lists.decisions.truncated, true)
      assert.equal(oob.lists.decisions.omitted_before, 73)
      assert.equal(oob.lists.decisions.next_offset, null)
      assert.equal(oob.lists.open_questions.truncated, true)
      assert.equal(oob.truncated_by_budget, true)
    } finally {
      store.close()
    }
  })

  test('Item 2: multi-word CJK, English substring, exact handle priority, ctx_search pagination, and listIndex sections_json fast path', () => {
    const store = openStore({ dbPath: makeTempDb('search-v04.sqlite') })
    try {
      store.putEntry({
        scope: 'wm',
        key: 'target-spec',
        title: 'WaterMarkV5 盲水印方案',
        summary: '核心设计与验收清单',
        content: '# 方案\n本文描述盲水印算法与最终验收标准。'
      })
      store.putEntry({
        scope: 'wm',
        key: 'citing-review',
        title: '评审引用 ctx://wm/target-spec',
        summary: '评审记录',
        content: '参见 ctx://wm/target-spec 的 WaterMarkV5 实现，包含水印和验收记录。'
      })
      store.putEntry({
        scope: 'wm',
        key: 'other-wm',
        title: '水印压测报告',
        summary: '仅压测数据',
        content: '盲水印耗时统计，不含其他关键词。'
      })
      store.db.prepare('UPDATE entries SET updated_at = updated_at + 10000 WHERE key = ?').run('citing-review')

      const cjkMulti = store.searchEntries({ query: '水印 验收', scope: 'wm' })
      assert.equal(cjkMulti.hits.length, 2)
      assert.ok(cjkMulti.hits.some((h) => h.handle === 'ctx://wm/target-spec'))
      assert.ok(cjkMulti.hits.some((h) => h.handle === 'ctx://wm/citing-review'))
      assert.ok(!cjkMulti.hits.some((h) => h.handle === 'ctx://wm/other-wm'))

      const cjkSingle = store.searchEntries({ query: '水印', scope: 'wm' })
      assert.equal(cjkSingle.total_count, 3)

      const engSub = store.searchEntries({ query: 'watermark', scope: 'wm' })
      assert.equal(engSub.total_count, 2)

      const handleRes = store.searchEntries({ query: 'ctx://wm/target-spec' })
      assert.equal(handleRes.hits[0].handle, 'ctx://wm/target-spec')
      assert.equal(handleRes.hits[1].handle, 'ctx://wm/citing-review')

      const p1 = store.searchEntries({ query: '水印', scope: 'wm', limit: 2, offset: 0 })
      assert.equal(p1.count, 2)
      assert.equal(p1.total_count, 3)
      assert.equal(p1.offset, 0)
      assert.equal(p1.has_more, true)
      assert.equal(p1.next_offset, 2)
      const p2 = store.searchEntries({ query: '水印', scope: 'wm', limit: 2, offset: p1.next_offset })
      assert.equal(p2.count, 1)
      assert.equal(p2.has_more, false)
      assert.equal(p2.next_offset, null)
      assert.equal(new Set([...p1.hits, ...p2.hits].map((h) => h.handle)).size, 3)

      const fakeSections = Array.from({ length: 7 }, (_, i) => ({ index: i + 1, level: 1, heading: `S${i + 1}`, start: 0, end: 1, chars: 1 }))
      store.db.prepare('UPDATE entries SET sections_json = ? WHERE key = ?').run(JSON.stringify(fakeSections), 'target-spec')
      store.db.prepare('UPDATE entries SET sections_json = ? WHERE key = ?').run('[]', 'other-wm')
      const idx = store.listIndex({ scope: 'wm' })
      assert.equal(idx.entries.find((e) => e.key === 'target-spec')?.section_count, 7)
      assert.equal(idx.entries.find((e) => e.key === 'other-wm')?.section_count, 1)
    } finally {
      store.close()
    }
  })

  test('Item 3: actionable NOT_FOUND/SECTION_NOT_FOUND/INVALID_PARAMS diagnostics and 16 KiB UTF-8 byte budget fields', () => {
    const store = openStore({ dbPath: makeTempDb('errors-v04.sqlite') })
    const session = createSessionState()
    handleJsonRpcMessage(store, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    }, session)
    handleJsonRpcMessage(store, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)

    try {
      store.putEntry({
        scope: 'docs',
        key: 'alpha-spec',
        title: 'Alpha',
        summary: 'Summary',
        content: '# Intro\n' + '汉'.repeat(8000) + '\n## Details\nSecond section.'
      })
      store.putEntry({ scope: 'docs', key: 'alpha-notes', title: 'Notes', summary: 'S', content: 'Body' })

      const notFound = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'ctx_get', arguments: { handle: 'ctx://docs/alpha-missing' } }
      }, session)
      const nf = notFound.result.structuredContent
      assert.equal(nf.error_code, 'NOT_FOUND')
      assert.equal(nf.scope_total_entries, 2)
      assert.ok(nf.available_handles.includes('ctx://docs/alpha-spec'))
      assert.ok(nf.available_handles.length <= 5)

      const badSec = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'ctx_get', arguments: { handle: 'ctx://docs/alpha-spec', section: 99 } }
      }, session)
      const sf = badSec.result.structuredContent
      assert.equal(sf.error_code, 'SECTION_NOT_FOUND')
      assert.equal(sf.total_sections, 2)
      assert.equal(sf.valid_section_range, '1..2')
      assert.equal(sf.available_sections.length, 2)
      assert.equal(sf.available_sections[0].heading, 'Intro')

      const badLimit = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'ctx_index', arguments: { limit: 999 } }
      }, session)
      assert.equal(badLimit.error.code, -32602)
      assert.match(badLimit.error.message, /limit.*1.*200/)

      const bigCjk = store.getEntry({ handle: 'ctx://docs/alpha-spec', max_chars: 16000 })
      assert.equal(bigCjk.byte_budget, 16384)
      assert.equal(bigCjk.truncated_by_bytes, true)
      assert.match(bigCjk.truncation_notice, /16 KiB UTF-8/)
      assert.ok(Buffer.byteLength(bigCjk.text, 'utf8') <= 16384)
    } finally {
      store.close()
    }
  })

  test('Review B1/B2/B3: no SSOT pagination loop on zero returned, explicit list_offset wire-trim pops tail, and skill_get/store INVALID_PARAMS preserve field names', () => {
    const store = openStore({ dbPath: makeTempDb('review-b123.sqlite') })
    const session = createSessionState()
    handleJsonRpcMessage(store, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    }, session)
    handleJsonRpcMessage(store, { jsonrpc: '2.0', method: 'notifications/initialized' }, session)

    try {
      // B1: oversized goal saturating 18 KiB budget so explicit list_offset=0 returns 0 decisions while omitted_after > 0
      store.patchSsot({
        scope: 'tight-ssot',
        expected_version: 0,
        goal: 'g',
        add_decisions: ['dec-a', 'dec-b']
      })
      store.db.prepare('UPDATE ssot SET goal = ? WHERE scope = ?').run('G'.repeat(18500), 'tight-ssot')
      const tightRes = store.getSsot({ scope: 'tight-ssot', list_offset: 0, list_limit: 10 })
      assert.deepEqual(tightRes.decisions, [])
      assert.equal(tightRes.lists.decisions.returned, 0)
      assert.equal(tightRes.lists.decisions.omitted_after, 2)
      assert.equal(tightRes.lists.decisions.next_offset, null)
      assert.equal(tightRes.lists.decisions.truncated, true)
      assert.equal(tightRes.truncated_by_budget, true)

      // B2: explicit list_offset=0 fits inside 18 KiB store budget, then triggers wire-frame trim
      const twenty = Array.from({ length: 20 }, (_, i) => `dec-${String(i + 1).padStart(2, '0')}: ${'x'.repeat(80)}`)
      store.patchSsot({
        scope: 'wire-trim',
        expected_version: 0,
        goal: 'Wire trim pagination test',
        add_decisions: twenty
      })
      const explicitTrim = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'ctx_ssot_get', arguments: { scope: 'wire-trim', list_offset: 0, list_limit: 20 } }
      }, session, { maxResponseFrameBytes: 3000 })
      const expBody = explicitTrim.result.structuredContent
      assert.equal(expBody.list_offset, 0)
      assert.equal(expBody.lists.decisions.offset, 0)
      assert.equal(expBody.lists.decisions.omitted_before, 0)
      assert.ok(expBody.lists.decisions.omitted_after > 0)
      assert.ok(expBody.decisions.length > 0 && expBody.decisions.length < 20)
      assert.equal(expBody.decisions[0], twenty[0])
      assert.equal(expBody.lists.decisions.next_offset, expBody.decisions.length)
      assert.equal(expBody.truncated_by_budget, true)

      // B1 in server.mjs wire-frame trim: when wire budget trims decisions all the way to 0, next_offset must be null
      const zeroTrim = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'ctx_ssot_get', arguments: { scope: 'wire-trim', list_offset: 0, list_limit: 20 } }
      }, session, { maxResponseFrameBytes: 1200 })
      if (zeroTrim.result?.structuredContent) {
        const zMeta = zeroTrim.result.structuredContent.lists.decisions
        assert.equal(zMeta.returned, 0)
        assert.equal(zMeta.next_offset, null)
        assert.equal(zMeta.truncated, true)
      }

      // Contrast: default view (no list_offset) under wire-frame trim keeps the newest tail item
      const tailTrim = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'ctx_ssot_get', arguments: { scope: 'wire-trim' } }
      }, session, { maxResponseFrameBytes: 3000 })
      const tailBody = tailTrim.result.structuredContent
      assert.ok(tailBody.decisions.length > 0 && tailBody.decisions.length < 20)
      assert.equal(tailBody.decisions.at(-1), twenty[19])
      assert.equal(tailBody.lists.decisions.omitted_after, 0)
      assert.equal(tailBody.lists.decisions.next_offset, null)

      // B3: MCP skill_get invalid skill_id preserves field name without being redacted by path guard
      const badSkill = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'skill_get', arguments: { skill_id: 'BAD_UPPER!' } }
      }, session)
      assert.equal(badSkill.error.code, -32602)
      assert.match(badSkill.error.message, /skill_id/)
      assert.ok(!badSkill.error.message.includes('BAD_UPPER!'))

      // B3: store.mjs putEntry/patchSsot/getEntry INVALID_PARAMS preserve field names via safeMessage
      const badContent = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: { name: 'ctx_put', arguments: { scope: 's', key: 'k', title: 't', summary: 's', content: 123 } }
      }, session)
      assert.match(badContent.error.message, /content/)

      const missingVer = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 7, method: 'tools/call',
        params: { name: 'ctx_ssot_patch', arguments: { scope: 's' } }
      }, session)
      assert.match(missingVer.error.message, /expected_version/)

      const badGoal = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: { name: 'ctx_ssot_patch', arguments: { scope: 's', expected_version: 0, goal: 999 } }
      }, session)
      assert.match(badGoal.error.message, /goal/)

      const longSection = handleJsonRpcMessage(store, {
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: { name: 'ctx_get', arguments: { handle: 'ctx://s/k', section: 'a'.repeat(501) } }
      }, session)
      assert.equal(longSection.error.code, -32602)
      assert.match(longSection.error.message, /section.*500/)
    } finally {
      store.close()
    }
  })
})
