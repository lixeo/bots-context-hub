// item:604 F1 worker tests: reused store parseHandle/getEntry/searchEntries, bounded search, sanitized errors, read-only.
import fs from 'node:fs'
import path from 'node:path'
import { assert, mountWorker, test } from 'orca/testing'
import { openStore } from '../../mcp/store.mjs'
import { validateHubHandleInput } from '../hub-input'
import * as main from '../worker'
import { createTempRoot } from './helpers'

test('item604 F1 worker: handle validation, bounded search, detail pages/sections, safe errors, and zero writes', async () => {
  const root = createTempRoot()
  const dbPath = path.join(root, 'hub.sqlite')
  process.env.BOTS_CONTEXT_HUB_DB = dbPath

  const store = openStore({ dbPath })
  const longBody = `# Intro\n水印 验收 alpha\n${'A'.repeat(3000)}\n## Details\n第二章节 beta 内容\n${'B'.repeat(2000)}`
  try {
    store.putEntry({
      scope: 'docs.v1',
      key: 'alpha._-key',
      title: 'Alpha 文档',
      summary: '水印验收摘要',
      content: longBody,
      author_bot: 'builder'
    })
    store.putEntry({
      scope: 'docs.v1',
      key: 'beta-key',
      title: 'Beta English',
      summary: 'beta summary',
      content: '# Beta\nbeta body'
    })
    for (let i = 1; i <= 24; i += 1) {
      store.putEntry({
        scope: 'bulk',
        key: `item-${i}`,
        title: `Bulk ${i}`,
        summary: 'bulk hit',
        content: `# Bulk ${i}\nbulk shared keyword`
      })
    }
  } finally {
    store.close()
  }

  const beforeFiles = fs.readdirSync(root).sort()
  const beforeBytes = fs.readFileSync(dbPath)
  const beforeMtime = fs.statSync(dbPath).mtimeMs

  // Detail reads reuse store pagination (2400 chars), sections, and canonicalize outer whitespace.
  const page1 = main.readHubEntryDetail({ handle: '  ctx://docs.v1/alpha._-key  ', max_chars: 2400 })
  assert.equal(page1.handle, 'ctx://docs.v1/alpha._-key')
  assert.equal(page1.scope, 'docs.v1')
  assert.equal(page1.key, 'alpha._-key')
  assert.equal(page1.truncated, true)
  assert.equal(page1.next_offset, 2400)
  assert.ok(page1.sections.length >= 2)
  assert.match(page1.text, /水印 验收 alpha/)

  const page2 = main.readHubEntryDetail({ handle: 'ctx://docs.v1/alpha._-key', offset: 2400, max_chars: 2400 })
  assert.equal(page2.offset, 2400)
  assert.ok(page2.text.length > 0)

  const section2 = main.readHubEntryDetail({ handle: 'ctx://docs.v1/alpha._-key', section: 2 })
  assert.equal(section2.selected_section?.index, 2)
  assert.match(section2.text, /第二章节 beta 内容/)

  // Search reuses store hybrid search for CJK, English, and exact handles.
  const cjk = main.searchHubEntries({ query: '水印 验收' })
  assert.equal(cjk.hits[0].handle, 'ctx://docs.v1/alpha._-key')
  const english = main.searchHubEntries({ query: 'beta' })
  assert.ok(english.hits.some((h) => h.handle === 'ctx://docs.v1/beta-key'))
  const byHandle = main.searchHubEntries({ query: 'ctx://docs.v1/beta-key' })
  assert.equal(byHandle.hits[0].handle, 'ctx://docs.v1/beta-key')

  const bounded = main.searchHubEntries({ query: 'keyword', scope: 'bulk', limit: 100 })
  assert.equal(bounded.hits.length, 20)
  assert.equal(bounded.total_count, 24)
  assert.equal(bounded.has_more, true)
  assert.ok(bounded.hits.every((h) => h.scope === 'bulk'))
  const one = main.searchHubEntries({ query: 'keyword', scope: 'bulk', limit: 1 })
  assert.equal(one.hits.length, 1)

  // Invalid handles and missing entries fail safely without echoing paths or stacks.
  const invalidHandles = [
    '',
    '   ',
    'ctx://',
    'ctx://only-scope',
    'ctx:///key',
    'ctx://scope/',
    'ctx://scope/key/extra',
    'ctx://scope/../key',
    'ctx://scope/..',
    'ctx://../key',
    'ctx://scope/key\\evil',
    'ctx://scope/ba\u0001d',
    `ctx://${'a'.repeat(129)}/key`,
    `ctx://scope/${'k'.repeat(257)}`,
    'ctx://scope/C:/key',
    'ctx://C:/key',
    'http://scope/key',
    'ctx://scope /key',
    'ctx://scope/key x'
  ]
  for (const handle of invalidHandles) {
    assert.throws(
      () => main.readHubEntryDetail({ handle }),
      (err: unknown) =>
        err instanceof Error &&
        !err.message.includes(root) &&
        !err.message.includes('/home/') &&
        !err.message.includes('\\')
    )
    const validation = validateHubHandleInput(handle)
    assert.equal(validation.ok, false)
  }
  assert.equal(validateHubHandleInput('ctx://docs.v1/alpha._-key').ok, true)

  assert.throws(
    () => main.readHubEntryDetail({ handle: 'ctx://docs.v1/missing' }),
    (err: unknown) =>
      err instanceof Error &&
      /未找到该条目/.test(err.message) &&
      !err.message.includes(root) &&
      !err.message.includes('/home/')
  )
  assert.throws(() => main.searchHubEntries({ query: '   ' }), /请输入搜索关键词/)
  assert.throws(() => main.searchHubEntries({ query: 'x'.repeat(501) }), /搜索词过长/)
  assert.throws(
    () => main.searchHubEntries({ query: 'x', scope: 'bad/scope' }),
    (err: unknown) =>
      err instanceof Error && /搜索参数无效/.test(err.message) && !err.message.includes(root)
  )

  // Worker RPC wire path: hub.search and hub.entryDetail register and sanitize errors.
  const worker = await mountWorker(main)
  try {
    const rpcSearch = await worker.request('hub.search', { query: '水印 验收', limit: 5 })
    assert.equal(rpcSearch.hits[0].handle, 'ctx://docs.v1/alpha._-key')
    const rpcDetail = await worker.request('hub.entryDetail', { handle: 'ctx://docs.v1/beta-key' })
    assert.equal(rpcDetail.handle, 'ctx://docs.v1/beta-key')
    await assert.rejects(
      () => worker.request('hub.entryDetail', { handle: 'ctx://docs.v1/missing' }),
      (err: unknown) =>
        err instanceof Error && /未找到该条目/.test(err.message) && !err.message.includes(root)
    )
    await assert.rejects(
      () => worker.request('hub.entryDetail', { handle: 'ctx://docs.v1/key/extra' }),
      (err: unknown) =>
        err instanceof Error && /斜杠/.test(err.message) && !err.message.includes(root)
    )
  } finally {
    await worker.deactivate()
  }

  // All reads stay read-only: source bytes/mtime unchanged and no new files in the DB directory.
  assert.deepEqual(fs.readdirSync(root).sort(), beforeFiles)
  assert.deepEqual(fs.readFileSync(dbPath), beforeBytes)
  assert.equal(fs.statSync(dbPath).mtimeMs, beforeMtime)
})
