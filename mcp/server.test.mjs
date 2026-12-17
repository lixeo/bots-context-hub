import assert from 'node:assert/strict'
import childProcess, { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough, Writable } from 'node:stream'
import { after, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  findCaseInsensitiveUtf16Index,
  HARD_MAX_CHARS,
  MAX_SNIPPET_CHARS,
  openStore,
  parseMarkdownSections,
  safeSliceRange
} from './store.mjs'
import {
  createSessionState,
  handleJsonRpcMessage,
  LATEST_PROTOCOL_VERSION,
  MAX_RESPONSE_FRAME_BYTES,
  startStdioServer
} from './server.mjs'
import {
  applyBotProjection,
  applyBotRecovery,
  applyVaultMaintenance,
  archiveSkills,
  clearBotProjection,
  computePackageManifestAndHash,
  getSkillContent,
  previewArchiveSkills,
  previewBotProjection,
  previewBotRecovery,
  previewClearBotProjection,
  previewRestoreSkills,
  previewVaultMaintenance,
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

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = path.join(__dirname, 'server.mjs')

const tempDirs = []
function makeTempDb(name = 'hub.sqlite') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-test-'))
  tempDirs.push(dir)
  return path.join(dir, 'nested', name)
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

const VALID_INIT_2025 = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' }
}

const VALID_INIT_2024 = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' }
}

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

function createMcpClient(dbPath, extraEnv = {}, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, SERVER_PATH], {
    env: { ...process.env, BOTS_CONTEXT_HUB_DB: dbPath, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let stdoutBuf = Buffer.alloc(0)
  const pending = new Map()
  const nullIdQueue = []
  const nullIdWaiters = []
  const wireFrameByteSizes = []

  function dispatchMessage(msg, frameBytes) {
    wireFrameByteSizes.push(frameBytes)
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve({ msg, frameBytes })
      return
    }
    if (nullIdWaiters.length > 0) {
      const waiter = nullIdWaiters.shift()
      waiter({ msg, frameBytes })
    } else {
      nullIdQueue.push({ msg, frameBytes })
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk])
    while (stdoutBuf.length > 0) {
      const prefix = stdoutBuf.subarray(0, Math.min(stdoutBuf.length, 32)).toString('ascii')
      if (/^content-length\s*:/i.test(prefix)) {
        const sep = stdoutBuf.indexOf('\r\n\r\n')
        if (sep === -1) break
        const header = stdoutBuf.subarray(0, sep).toString('ascii')
        const m = header.match(/content-length\s*:\s*(\d+)/i)
        const len = Number(m[1])
        const totalFrameBytes = sep + 4 + len
        if (stdoutBuf.length < totalFrameBytes) break
        const body = stdoutBuf.subarray(sep + 4, totalFrameBytes).toString('utf8')
        stdoutBuf = stdoutBuf.subarray(totalFrameBytes)
        dispatchMessage(JSON.parse(body), totalFrameBytes)
      } else {
        const nl = stdoutBuf.indexOf(0x0a)
        if (nl === -1) break
        const totalFrameBytes = nl + 1
        const line = stdoutBuf.subarray(0, nl).toString('utf8').trim()
        stdoutBuf = stdoutBuf.subarray(totalFrameBytes)
        if (line) dispatchMessage(JSON.parse(line), totalFrameBytes)
      }
    }
  })

  const exitPromise = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode)
      return
    }
    child.once('exit', (code) => resolve(code))
  })

  let nextId = 1
  let closed = false
  return {
    wireFrameByteSizes,
    request(method, params = {}, framing = 'ndjson') {
      const id = nextId++
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Timeout waiting for ${method} (stderr: ${stderr})`))
        }, 8000)
        pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer)
            resolve(res)
          }
        })
        if (framing === 'content-length') {
          const bytes = Buffer.byteLength(payload, 'utf8')
          child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${payload}`)
        } else {
          child.stdin.write(`${payload}\n`)
        }
      })
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    writeRaw(data) {
      child.stdin.write(data)
    },
    nextNullIdMessage() {
      if (nullIdQueue.length > 0) return Promise.resolve(nullIdQueue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for null-id response (stderr: ${stderr})`)), 5000)
        nullIdWaiters.push((res) => {
          clearTimeout(timer)
          resolve(res)
        })
      })
    },
    async close() {
      if (!closed) {
        closed = true
        child.stdin.end()
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill()
      }, 3000)
      const code = await exitPromise
      clearTimeout(timer)
      return { stderr, code }
    }
  }
}

describe('server.mjs Round-3 regressions (lifecycle, fail-closed, dynamic wire fit, batch pre-check)', () => {
  test('P1-05b: rejects pre-handshake tools/call (-32002), missing clientInfo.version (-32602), and duplicate initialize downgrade (-32600)', async () => {
    const dbPath = makeTempDb('lifecycle.sqlite')
    const client = createMcpClient(dbPath)
    try {
      // Pre-handshake write MUST be rejected with -32002 (zero DB writes)
      const preWrite = await client.request('tools/call', {
        name: 'ctx_put',
        arguments: { scope: 'pre', key: 'k', title: 'T', summary: 'S', content: 'Body' }
      })
      assert.equal(preWrite.msg.error?.code, -32002)

      // Missing clientInfo.version MUST be rejected with -32602
      const badInit = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'no-version' }
      })
      assert.equal(badInit.msg.error?.code, -32602)

      // Valid initialize -> 2025-06-18 (state is now 'initializing', NOT yet 'ready')
      const initOk = await client.request('initialize', VALID_INIT_2025)
      assert.equal(initOk.msg.result.protocolVersion, LATEST_PROTOCOL_VERSION)

      // Round-4: while in 'initializing' (before notifications/initialized), tools/list & tools/call MUST return -32002!
      const preReadyList = await client.request('tools/list', {})
      assert.equal(preReadyList.msg.error?.code, -32002)
      const preReadyIdx = await client.request('tools/call', { name: 'ctx_index', arguments: {} })
      assert.equal(preReadyIdx.msg.error?.code, -32002)

      // Now send notifications/initialized -> transitions to 'ready'
      client.notify('notifications/initialized', {})

      // Duplicate initialize attempting downgrade to 2024-11-05 MUST be rejected with -32600
      const downgrade = await client.request('initialize', VALID_INIT_2024)
      assert.equal(downgrade.msg.error?.code, -32600)

      // Verify tools/list & ctx_index succeed now and pre-handshake write never landed in DB
      const readyList = await client.request('tools/list', {})
      assert.equal(readyList.msg.result.tools.length, 8)
      const idx = await client.request('tools/call', { name: 'ctx_index', arguments: {} })
      assert.equal(idx.msg.result.structuredContent.total_count, 0)
    } finally {
      await client.close()
    }
  })

  test('P1-04a & P1-04b: 40K ATX heading, 16K tabs escape expansion, 9x1800 quotes index, and 2024-11-05 write batch pre-rejection', async () => {
    const dbPath = makeTempDb('wire-dynamic.sqlite')
    const client2025 = createMcpClient(dbPath)
    try {
      await client2025.request('initialize', VALID_INIT_2025)
      client2025.notify('notifications/initialized', {})

      // 1. 40,000-char ATX heading -> ctx_get(section:1, max_chars:1) and ctx_search(limit:1) BOTH succeed <= 65536
      const hugeHeadingDoc = `# ${'H'.repeat(40000)}\nneedle body`
      const putH = await client2025.request('tools/call', {
        name: 'ctx_put',
        arguments: { scope: 'h', key: 'huge-h', title: 'Huge Heading', summary: 'S', content: hugeHeadingDoc }
      })
      assert.equal(putH.msg.error, undefined)
      assert.ok(putH.frameBytes <= MAX_RESPONSE_FRAME_BYTES)

      const getH = await client2025.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://h/huge-h', section: 1, max_chars: 1 }
      })
      assert.equal(getH.msg.error, undefined)
      assert.equal(getH.msg.result.structuredContent.returned_chars, 1)
      assert.ok(getH.frameBytes <= MAX_RESPONSE_FRAME_BYTES)

      const searchH = await client2025.request('tools/call', {
        name: 'ctx_search',
        arguments: { scope: 'h', query: 'needle', limit: 1 }
      })
      assert.equal(searchH.msg.error, undefined)
      assert.equal(searchH.msg.result.structuredContent.count, 1)
      assert.ok(searchH.frameBytes <= MAX_RESPONSE_FRAME_BYTES)

      // 2. 16,000 tabs escape expansion -> ctx_get(max_chars:16000) dynamically shrinks and returns advancing next_offset!
      const tabsDoc = '\t'.repeat(16000)
      await client2025.request('tools/call', {
        name: 'ctx_put',
        arguments: { scope: 'esc', key: 'tabs', title: 'Tabs', summary: 'S', content: tabsDoc }
      })
      const getTabs = await client2025.request('tools/call', {
        name: 'ctx_get',
        arguments: { handle: 'ctx://esc/tabs', max_chars: 16000 }
      })
      assert.equal(getTabs.msg.error, undefined)
      assert.ok(getTabs.msg.result.structuredContent.returned_chars > 0)
      assert.ok(getTabs.msg.result.structuredContent.next_offset > 0)
      assert.ok(getTabs.frameBytes <= MAX_RESPONSE_FRAME_BYTES)

      // 3. 9 entries with 1,800 double-quotes each -> ctx_index(limit:9) dynamically fits <= 65536 with has_more: true!
      const quoteSummary = '"'.repeat(1800)
      for (let i = 0; i < 9; i += 1) {
        await client2025.request('tools/call', {
          name: 'ctx_put',
          arguments: { scope: 'quotes', key: `q-${i}`, title: `Q ${i}`, summary: quoteSummary, content: 'body' }
        })
      }
      const idxQuotes = await client2025.request('tools/call', {
        name: 'ctx_index',
        arguments: { scope: 'quotes', limit: 9 }
      })
      assert.equal(idxQuotes.msg.error, undefined)
      assert.equal(idxQuotes.msg.result.structuredContent.has_more, true)
      assert.ok(idxQuotes.msg.result.structuredContent.count >= 1)
      assert.ok(idxQuotes.frameBytes <= MAX_RESPONSE_FRAME_BYTES)
    } finally {
      await client2025.close()
    }

    // 4. 2024-11-05 batch containing ctx_put MUST be pre-rejected with -32600 and ZERO DB writes!
    const client2024 = createMcpClient(dbPath)
    try {
      await client2024.request('initialize', VALID_INIT_2024)
      client2024.notify('notifications/initialized', {})

      const writeBatch = JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'ctx_put',
            arguments: { scope: 'batch-nope', key: 'k1', title: 'T', summary: 'S', content: 'Should never write' }
          }
        },
        { jsonrpc: '2.0', id: 11, method: 'ping', params: {} }
      ])
      client2024.writeRaw(`${writeBatch}\n`)
      const batchErr = await client2024.nextNullIdMessage()
      assert.equal(batchErr.msg.error?.code, -32600)

      // Verify zero writes occurred from rejected batch
      const verifyIdx = await client2024.request('tools/call', {
        name: 'ctx_index',
        arguments: { scope: 'batch-nope' }
      })
      assert.equal(JSON.parse(verifyIdx.msg.result.content[0].text).total_count, 0)
    } finally {
      await client2024.close()
    }
  })

  test('P1-05a: malformed first header, \\v in Content-Length, duplicate Content-Length, and non-ASCII header fail closed with stdout EOF (<750ms) and ZERO writes', async t => {
    const dbPath = makeTempDb('fail-closed.sqlite')
    const writer = openStore({ dbPath })
    t.after(() => writer.close())

    async function assertFailClosedEof(payloadBuf) {
      const child = spawn(process.execPath, [SERVER_PATH], {
        env: { ...process.env, BOTS_CONTEXT_HUB_DB: dbPath },
        stdio: ['pipe', 'pipe', 'pipe']
      })
      let outBuf = Buffer.alloc(0)
      const stdoutEnded = new Promise((resolve) => {
        child.stdout.on('data', (c) => {
          outBuf = Buffer.concat([outBuf, c])
        })
        child.stdout.once('end', () => resolve('eof'))
      })
      const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))

      // Keep stdin OPEN to verify server actively closes stdout & exits on fail-closed!
      child.stdin.write(payloadBuf)
      const race = await Promise.race([
        Promise.all([stdoutEnded, exited]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Server did not close stdout / exit within 750ms')), 750))
      ])
      assert.equal(race[0], 'eof')
      assert.equal(race[1], 0)
      assert.match(outBuf.toString('utf8'), /"-32700"|-32700/)
    }

    // 1. Duplicate Content-Length with newline-terminated ctx_put body
    const evilBody =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'ctx_put',
          arguments: { scope: 'evil', key: 'smuggled', title: 'T', summary: 'S', content: 'Must not execute' }
        }
      }) + '\n'
    const len = Buffer.byteLength(evilBody, 'utf8')
    await assertFailClosedEof(Buffer.from(`Content-Length: ${len}\r\nContent-Length: ${len}\r\n\r\n${evilBody}`))

    // 2. Vertical tab (\v / 0x0b) inside Content-Length header value
    await assertFailClosedEof(Buffer.from('Content-Length: 2\x0b\r\n\r\n{}'))

    // 3. Malformed first header line missing colon
    await assertFailClosedEof(Buffer.from('BadHeaderNoColon\r\n\r\n{}'))

    // 4. Non-ASCII byte in first header field name
    await assertFailClosedEof(Buffer.concat([Buffer.from([0xff]), Buffer.from('Content-Length: 2\r\n\r\n{}')]))

    // 5. Bare CR (0x0d) inside an additional header field value
    await assertFailClosedEof(Buffer.from('Content-Length: 2\r\nX-Extra: foo\rbar\r\n\r\n{}'))

    // Confirm smuggled write NEVER touched SQLite
    const ro = openStore({ dbPath, readonly: true })
    try {
      assert.equal(ro.listIndex({ scope: 'evil' }).total_count, 0)
    } finally {
      ro.close()
    }
  })

  test('P1-05: slow stdout backpressure attaches at most 1 drain listener for 14 pings in one chunk', async () => {
    const dbPath = makeTempDb('backpressure.sqlite')
    const input = new PassThrough()
    const chunks = []
    let maxDrainListeners = 0
    let resolveAllWritten
    const allWritten = new Promise((resolve) => {
      resolveAllWritten = resolve
    })

    const slowOutput = new Writable({
      highWaterMark: 1,
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk))
        maxDrainListeners = Math.max(maxDrainListeners, slowOutput.listenerCount('drain'))
        setTimeout(() => {
          cb()
          if (chunks.length >= 14) resolveAllWritten()
        }, 2)
      }
    })
    slowOutput.on('newListener', (ev) => {
      if (ev === 'drain') {
        maxDrainListeners = Math.max(maxDrainListeners, slowOutput.listenerCount('drain') + 1)
      }
    })

    const srv = startStdioServer({ input, output: slowOutput, dbPath })
    try {
      const fourteenPings =
        Array.from({ length: 14 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' })).join('\n') +
        '\n'
      input.write(fourteenPings)
      input.end()

      await Promise.race([
        allWritten,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout waiting for 14 drained pings')), 3000))
      ])
      const lines = Buffer.concat(chunks).toString('utf8').trim().split('\n').filter(Boolean)
      assert.equal(lines.length, 14)
      assert.ok(maxDrainListeners <= 1, `Expected <= 1 drain listener, observed ${maxDrainListeners}`)
    } finally {
      srv.close()
    }
  })

  test('P1-06: 4 parallel MCP processes cold-starting simultaneously on a brand-new DB all succeed', async () => {
    const dbPath = makeTempDb('parallel-cold-start.sqlite')
    const clients = Array.from({ length: 4 }, () => createMcpClient(dbPath))
    try {
      const results = await Promise.all(
        clients.map(async (c, idx) => {
          const init = await c.request('initialize', VALID_INIT_2024)
          c.notify('notifications/initialized', {})
          const ping = await c.request('ping', {}, idx % 2 === 0 ? 'ndjson' : 'content-length')
          const put = await c.request('tools/call', {
            name: 'ctx_put',
            arguments: {
              scope: 'cold',
              key: `worker-${idx}`,
              title: `Worker ${idx}`,
              summary: 'Cold start write',
              content: `Content from worker ${idx}`
            }
          })
          return { init, ping, put }
        })
      )
      for (let i = 0; i < results.length; i += 1) {
        assert.equal(results[i].init.msg.result.serverInfo.name, 'bots-context-hub')
        assert.deepEqual(results[i].ping.msg.result, {})
        assert.equal(JSON.parse(results[i].put.msg.result.content[0].text).handle, `ctx://cold/worker-${i}`)
      }
    } finally {
      const closes = await Promise.all(clients.map((c) => c.close()))
      for (const { code, stderr } of closes) {
        assert.equal(code, 0)
        assert.equal(stderr, '')
      }
    }
  })
})

describe('v0.2.0 skills-store.mjs & MCP skill_search/skill_get', () => {
  function createIsolatedSkillEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-skills-'))
    tempDirs.push(root)
    const globalSkillsDir = path.join(root, 'global-skills')
    const aliasClaudeDir = path.join(root, 'alias-claude')
    const aliasGeminiDir = path.join(root, 'alias-gemini')
    const vaultDir = path.join(root, 'skill-vault')
    const botsDir = path.join(root, 'bots')
    const dbPath = path.join(root, 'context-hub', 'hub.sqlite')
    fs.mkdirSync(globalSkillsDir, { recursive: true })
    fs.mkdirSync(aliasClaudeDir, { recursive: true })
    fs.mkdirSync(aliasGeminiDir, { recursive: true })
    fs.mkdirSync(botsDir, { recursive: true })
    const opts = {
      globalSkillsDir,
      aliasDirs: [aliasClaudeDir, aliasGeminiDir],
      vaultDir,
      botsDir
    }
    const env = {
      BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR: globalSkillsDir,
      BOTS_CONTEXT_HUB_ALIAS_DIRS: JSON.stringify([aliasClaudeDir, aliasGeminiDir]),
      BOTS_CONTEXT_HUB_SKILL_VAULT: vaultDir,
      BOTS_CONTEXT_HUB_BOTS_DIR: botsDir
    }
    return { root, dbPath, globalSkillsDir, aliasClaudeDir, aliasGeminiDir, vaultDir, botsDir, opts, env }
  }

  function seedSkill(rootDir, skillId, content, extras = {}) {
    const dir = path.join(rootDir, skillId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8')
    if (extras.references) {
      for (const [rel, text] of Object.entries(extras.references)) {
        const refFile = path.join(dir, 'references', rel)
        fs.mkdirSync(path.dirname(refFile), { recursive: true })
        fs.writeFileSync(refFile, text, 'utf8')
      }
    }
    if (extras.scripts) {
      for (const [rel, text] of Object.entries(extras.scripts)) {
        const scriptFile = path.join(dir, 'scripts', rel)
        fs.mkdirSync(path.dirname(scriptFile), { recursive: true })
        fs.writeFileSync(scriptFile, text, 'utf8')
      }
    }
    return dir
  }

  function abortSkillOperation(fx, operation, kind, target) {
    async function childMain() {
      const { default: fs } = await import('node:fs')
      const { default: path } = await import('node:path')
      const { default: childProcess } = await import('node:child_process')
      const { syncBuiltinESMExports } = await import('node:module')
      const [moduleUrl, opts, kind, target, action, selection] = JSON.parse(process.argv[1])
      const skills = await import(moduleUrl)
      const mkdir = fs.mkdirSync
      const write = fs.writeFileSync
      const rename = fs.renameSync
      const move = childProcess.spawnSync
      fs.mkdirSync = (dir, ...args) => {
        const result = mkdir(dir, ...args)
        if (kind === 'workspace' && path.basename(dir).startsWith('.orca-skill-txn-')) process.exit(41)
        return result
      }
      fs.writeFileSync = (file, ...args) => {
        const result = write(file, ...args)
        if (kind === 'copy' && typeof file === 'string' && path.basename(file) === 'SKILL.md') process.exit(41)
        return result
      }
      fs.renameSync = (from, to) => {
        if (kind === 'intent-temp' && to === target) process.exit(41)
        const result = rename(from, to)
        if (kind === 'intent' && to === target &&
            JSON.parse(fs.readFileSync(to, 'utf8')).archived[selection[0][0]]?.operation) process.exit(41)
        return result
      }
      childProcess.spawnSync = (...args) => {
        const result = move(...args)
        if (kind === 'publish' && result.status === 0 && args[2]?.env?.BCH_MOVE_DESTINATION === target) process.exit(41)
        return result
      }
      syncBuiltinESMExports()
      skills[action](...selection, opts)
    }
    const moduleUrl = new URL('./skills-store.mjs', import.meta.url).href
    const crash = spawnSync(process.execPath, ['--input-type=module', '--eval', '(' + childMain.toString() + ')()',
      JSON.stringify([moduleUrl, fx.opts, kind, target, ...operation])], { timeout: 15000, windowsHide: true })
    assert.equal(crash.status, 41)
  }

  function interceptNativeMove(t, target, beforeMove) {
    const original = childProcess.spawnSync
    const mock = t.mock.method(childProcess, 'spawnSync', (...args) => {
      if (args[2]?.env?.BCH_MOVE_DESTINATION === target) {
        const result = beforeMove()
        if (result) return result
      }
      return original(...args)
    })
    syncBuiltinESMExports()
    return () => {
      mock.mock.restore()
      syncBuiltinESMExports()
    }
  }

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

  test('Round 3: real Stdio preserves all eight tools, error privacy, and cursor progress across both protocols and framings', async () => {
    const fx = createIsolatedSkillEnv()
    const body = '# Synthetic section\n🚀治理\n' + '\t'.repeat(32000)
    const reference = `sub/${'x'.repeat(132)}.md`
    seedSkill(fx.globalSkillsDir, 'wire-skill', body, { references: { [reference]: '🚀more' } })
    seedSkill(fx.globalSkillsDir, 'blocked-skill', '# Inaccessible fixture')
    const preload = path.join(fx.root, 'synthetic-native-failure.mjs')
    const privateMarker = 'fixture-private-bot-id'
    fs.writeFileSync(preload, `
      import fs from 'node:fs'
      const open = fs.openSync
      fs.openSync = (file, ...args) => {
        if (typeof file === 'string' && /blocked-skill[/\\\\]SKILL\\.md$/.test(file)) {
          throw Object.assign(new Error('native error ${privateMarker} ' + file), {
            code: 'EACCES', path: file, details: { file_path: file, section: '${privateMarker}' }
          })
        }
        return open(file, ...args)
      }
    `)

    let definitions
    for (const protocolVersion of ['2024-11-05', '2025-06-18']) {
      for (const framing of ['ndjson', 'content-length']) {
        const client = createMcpClient(path.join(fx.root, `${protocolVersion}-${framing}.sqlite`), fx.env, ['--import', pathToFileURL(preload).href])
        const request = (method, params) => client.request(method, params, framing)
        const tool = async (name, args) => {
          const { msg, frameBytes } = await request('tools/call', { name, arguments: args })
          assert.ok(frameBytes <= MAX_RESPONSE_FRAME_BYTES)
          if (msg.error) return msg
          const text = JSON.parse(msg.result.content[0].text)
          if (protocolVersion === '2025-06-18') assert.deepEqual(msg.result.structuredContent, text)
          else assert.equal('structuredContent' in msg.result, false)
          return { ...msg, text }
        }

        try {
          const init = await request('initialize', { ...VALID_INIT_2025, protocolVersion })
          assert.equal(init.msg.result.protocolVersion, protocolVersion)
          const notice = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
          client.writeRaw(framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(notice)}\r\n\r\n${notice}` : `${notice}\n`)
          const { msg } = await request('tools/list', {})
          const tools = msg.result.tools
          definitions ??= tools
          assert.deepEqual(tools, definitions)
          assert.deepEqual(tools.map(({ name }) => name), [
            'ctx_put', 'ctx_index', 'ctx_get', 'ctx_search', 'ctx_ssot_get', 'ctx_ssot_patch', 'skill_search', 'skill_get'
          ])
          const skillSchema = tools[7].inputSchema.properties
          assert.equal(skillSchema.offset.maximum, Number.MAX_SAFE_INTEGER)
          assert.equal(skillSchema.section.oneOf[0].maximum, Number.MAX_SAFE_INTEGER)
          assert.equal(skillSchema.section.oneOf[1].maxLength, 500)
          assert.equal(skillSchema.reference_path.maxLength, 256)

          const scope = 'wire:sample'
          const key = 'guide/document:notes'
          const handle = `ctx://${scope}/${key}`
          const put = await tool('ctx_put', { scope, key, title: 'Synthetic', summary: 'Example', content: '# Context fixture' })
          assert.equal(put.text.handle, handle)
          assert.equal((await tool('ctx_index', { scope })).text.entries[0].handle, handle)
          assert.equal((await tool('ctx_get', { handle })).text.text, '# Context fixture')
          assert.equal((await tool('ctx_search', { query: 'fixture', scope })).text.hits[0].handle, handle)
          assert.equal((await tool('ctx_ssot_patch', { scope, expected_version: 0, goal: 'Wire fixture' })).text.version, 1)
          assert.equal((await tool('ctx_ssot_get', { scope })).text.goal, 'Wire fixture')
          const conflict = (await tool('ctx_ssot_patch', { scope, expected_version: 0, goal: 'Must not replace' })).text
          assert.equal(conflict.error_code, 'VERSION_CONFLICT')
          assert.deepEqual([conflict.scope, conflict.expected_version, conflict.current_version], [scope, 0, 1])
          assert.equal((await tool('ctx_get', { handle: 'ctx://wire:sample/missing' })).text.handle, 'ctx://wire:sample/missing')
          const noSection = await tool('ctx_get', { handle, section: 'Heading: 示例' })
          assert.equal(noSection.text.section, 'Heading: 示例')
          const contextError = await tool('ctx_get', { handle, section: 'Heading (C:/secret/' + privateMarker + ')' })
          assert.equal(contextError.text.error_code, 'SECTION_NOT_FOUND')
          assert.equal(contextError.text.handle, handle)
          const pathLikeHandle = await tool('ctx_get', { handle: 'ctx://wire:sample/nested/C:/secret/' + privateMarker })
          assert.equal(pathLikeHandle.text.error_code, 'NOT_FOUND')
          const invalidHandle = await tool('ctx_get', { handle: 'C:/secret/' + privateMarker })
          const invalidKey = await tool('ctx_index', { [privateMarker]: 'caller bytes' })
          for (const reply of [contextError, pathLikeHandle, invalidHandle, invalidKey]) {
            assert.ok(!JSON.stringify(reply).includes(privateMarker))
          }
          assert.equal(invalidHandle.error.code, -32602)
          assert.equal(invalidKey.error.code, -32602)
          assert.equal((await tool('skill_search', { query: 'wire-skill', limit: 10 })).text.hits[0].skill_id, 'wire-skill')
          assert.equal((await tool('skill_search', { query: 'wire-skill', limit: 11 })).error.code, -32602)

          const get = (args) => tool('skill_get', { skill_id: 'wire-skill', ...args })
          for (const args of [{ section: '𠀀'.repeat(501) }, { section: Number.MAX_SAFE_INTEGER + 1 },
            { offset: Number.MAX_SAFE_INTEGER + 1 }, { reference_path: 'x'.repeat(254) + '.md' }]) {
            assert.equal((await get(args)).error.code, -32602)
          }
          const referencePath = `references/${reference}`
          const tiny = await get({ reference_path: referencePath, max_chars: 1 })
          assert.equal(tiny.text.error_code, 'BUDGET_TOO_SMALL')
          assert.equal(tiny.text.min_required_chars, 2)
          const emoji = await get({ reference_path: referencePath, max_chars: 2 })
          assert.equal(emoji.text.text, '🚀')
          assert.equal(emoji.text.next_offset, 2)

          let offset = 0
          let reassembled = ''
          for (let page = 0; page < 12; page += 1) {
            const { text } = await get({ offset, max_chars: 16000 })
            assert.equal(text.offset, offset)
            assert.ok(!hasLoneSurrogate(text.text))
            reassembled += text.text
            if (!text.truncated) {
              assert.equal(text.next_offset, null)
              break
            }
            assert.ok(text.next_offset > offset)
            offset = text.next_offset
          }
          assert.equal(reassembled, body)
          assert.ok((await get({ max_chars: 25 })).text.references.includes(referencePath))

          const denied = await tool('skill_get', { skill_id: 'blocked-skill' })
          assert.equal(denied.result.isError, true)
          assert.deepEqual(denied.text, { error_code: 'IO_ERROR', message: 'Skill storage read failed.' })
          assert.ok(!JSON.stringify(denied).includes(privateMarker))
        } finally {
          const { code, stderr } = await client.close()
          assert.equal(code, 0, stderr.replaceAll(fx.root, '<fixture>'))
          assert.ok(!stderr.includes(privateMarker))
        }
      }
    }
  })

  test('Round 4: real Stdio redacts malformed frames and input, output and storage shutdown faults', () => {
    const fx = createIsolatedSkillEnv()
    const privateMarker = 'synthetic-private-path-and-request'
    const env = { ...process.env, ...fx.env, BOTS_CONTEXT_HUB_DB: fx.dbPath, BCH_DIAGNOSTIC_MARKER: privateMarker }
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n'
    for (const frame of [
      'Bad Name ' + privateMarker + ': ignored\r\nContent-Length: 0\r\n\r\n',
      'Content-Length: ' + privateMarker + '\r\n\r\n',
      '{"invalid" ' + privateMarker + '\n'
    ]) {
      const result = spawnSync(process.execPath, [SERVER_PATH], { env, input: frame, encoding: 'utf8', timeout: 5000 })
      assert.equal(result.status, 0)
      assert.match(result.stdout, /-32700/)
      assert.ok(!result.stdout.includes(privateMarker))
      assert.equal(result.stderr, '')
    }

    const preload = path.join(fx.root, 'diagnostic-fixture.mjs')
    const storeModule = new URL('./store.mjs', import.meta.url).href
    fs.writeFileSync(preload, `
      import { ContextHubStore } from ${JSON.stringify(storeModule)}
      const mode = process.env.BCH_DIAGNOSTIC_MODE
      const fault = () => new Error('C:/secret/' + process.env.BCH_DIAGNOSTIC_MARKER)
      if (mode === 'input') {
        const on = process.stdin.on
        process.stdin.on = function (event, ...args) {
          const result = on.call(this, event, ...args)
          if (event === 'data') queueMicrotask(() => this.emit('error', fault()))
          return result
        }
      }
      if (mode === 'output') process.stdout.write = () => { throw fault() }
      if (mode === 'output-end') process.stdout.end = () => { throw fault() }
      if (mode === 'store-close') ContextHubStore.prototype.close = () => { throw fault() }
    `)
    for (const [mode, input, line] of [
      ['input', ping, 'Context Hub input stream failed.'],
      ['output', ping, 'Context Hub output stream failed.'],
      ['output-end', 'Content-Length: abc\r\n\r\n', 'Context Hub output stream failed.'],
      ['store-close', ping, 'Context Hub storage close failed.']
    ]) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, SERVER_PATH], {
        env: { ...env, BCH_DIAGNOSTIC_MODE: mode }, input, encoding: 'utf8', timeout: 5000
      })
      assert.equal(result.status, 1, mode)
      assert.equal(result.stderr.trim(), line, mode)
      assert.ok(!result.stdout.includes(privateMarker), mode)
    }
  })

  test('tools/list preserves 6 ctx_* tools + appends skill_search/skill_get in fixed order, and supports CJK search, sectioned get, surrogate BUDGET_TOO_SMALL, reference path traversal guard, and 64KiB wire budget', async () => {
    const fx = createIsolatedSkillEnv()
    seedSkill(
      fx.globalSkillsDir,
      'principle-fix-root-causes',
      [
        '---',
        'name: principle-fix-root-causes',
        'description: Apply when debugging root causes. 根因排查原则。',
        'upstream-version: 1.2.0',
        '---',
        '# 根因排查',
        'SECRET_BODY_SHOULD_NOT_LEAK_IN_SEARCH',
        '## Emoji Section',
        '🚀Rocket and details.',
        '## Wire Budget Section',
        '\t'.repeat(16000)
      ].join('\n'),
      {
        references: {
          'guide.md': '# Reference Guide\n\nDetailed reference notes for root cause analysis.'
        },
        scripts: {
          'check.mjs': 'console.log("ok")'
        }
      }
    )

    // Create an external secret file + escaping symlinks + hardlink inside references/ to test security guards.
    const outsideSecret = path.join(fx.root, 'outside-secret.md')
    fs.writeFileSync(outsideSecret, '# TOP SECRET', 'utf8')
    const refsDir = path.join(fx.globalSkillsDir, 'principle-fix-root-causes', 'references')
    const escapeLink = path.join(refsDir, 'escape.md')
    let fileSymlinkCreated = false
    try {
      fs.symlinkSync(outsideSecret, escapeLink, 'file')
      fileSymlinkCreated = true
    } catch (err) {
      if (process.platform !== 'win32') throw err
      // On Windows without Developer Mode, file symlinks may fail with EPERM; directory junction covers symlink escape too.
    }
    const escapeDirLink = path.join(refsDir, 'escape-dir')
    fs.symlinkSync(fx.root, escapeDirLink, process.platform === 'win32' ? 'junction' : 'dir')

    const hardlinkEscape = path.join(refsDir, 'hardlink.md')
    fs.linkSync(outsideSecret, hardlinkEscape)

    // Seed a skill whose `references` entry is a regular file (not a directory) to verify non-symlink PATH_ESCAPE.
    seedSkill(
      fx.globalSkillsDir,
      'non-dir-refs',
      '---\nname: non-dir-refs\ndescription: Skill with non-directory references file\n---\n# Non Dir Refs\nBody'
    )
    fs.writeFileSync(path.join(fx.globalSkillsDir, 'non-dir-refs', 'references'), 'not a dir', 'utf8')

    const client = createMcpClient(fx.dbPath, fx.env)
    try {
      const init = await client.request('initialize', VALID_INIT_2025)
      assert.equal(init.msg.result.serverInfo.version, '0.5.0')
      client.notify('notifications/initialized', {})

      const listRes = await client.request('tools/list', {})
      const toolNames = listRes.msg.result.tools.map((t) => t.name)
      assert.deepEqual(toolNames, [
        'ctx_put',
        'ctx_index',
        'ctx_get',
        'ctx_search',
        'ctx_ssot_get',
        'ctx_ssot_patch',
        'skill_search',
        'skill_get'
      ])

      // CJK literal search + category filter + no body leakage
      const searchRes = await client.request('tools/call', {
        name: 'skill_search',
        arguments: { query: '根因排查', category: 'pstack-principle', limit: 5 }
      })
      const searchBody = searchRes.msg.result.structuredContent
      assert.equal(searchBody.count, 1)
      assert.equal(searchBody.hits[0].skill_id, 'principle-fix-root-causes')
      assert.equal(searchBody.hits[0].has_references, true)
      assert.equal(searchBody.hits[0].has_scripts, true)
      assert.ok(!JSON.stringify(searchBody).includes('SECRET_BODY_SHOULD_NOT_LEAK_IN_SEARCH'))

      // Sectioned get by heading keyword
      const secRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', section: 'Emoji Section' }
      })
      assert.match(secRes.msg.result.structuredContent.text, /🚀Rocket/)

      // Surrogate pair BUDGET_TOO_SMALL when max_chars=1 lands on 🚀
      const emojiText = secRes.msg.result.structuredContent.text
      const rocketOffset = emojiText.indexOf('🚀')
      const budgetErr = await client.request('tools/call', {
        name: 'skill_get',
        arguments: {
          skill_id: 'principle-fix-root-causes',
          section: 'Emoji Section',
          offset: rocketOffset,
          max_chars: 1
        }
      })
      assert.equal(budgetErr.msg.result.isError, true)
      assert.equal(budgetErr.msg.result.structuredContent.error_code, 'BUDGET_TOO_SMALL')
      assert.equal(budgetErr.msg.result.structuredContent.min_required_chars, 2)

      // Read valid references/guide.md
      const refRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/guide.md' }
      })
      assert.equal(refRes.msg.result.structuredContent.file_path, 'references/guide.md')
      assert.match(refRes.msg.result.structuredContent.text, /Detailed reference notes/)

      // Block path traversal ../, nested ../.., and absolute paths (-32602 INVALID_PARAMS)
      const travRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: '../SKILL.md' }
      })
      assert.equal(travRes.msg.error?.code, -32602)

      const nestedTravRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/../../outside-secret.md' }
      })
      assert.equal(nestedTravRes.msg.error?.code, -32602)

      const absRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: outsideSecret }
      })
      assert.equal(absRes.msg.error?.code, -32602)

      // Symlink escape (file symlink on POSIX / Developer Mode, and directory symlink/junction on all platforms) -> SYMLINK_NOT_ALLOWED
      if (process.platform !== 'win32') {
        assert.equal(fileSymlinkCreated, true)
      }
      if (fileSymlinkCreated) {
        const escRes = await client.request('tools/call', {
          name: 'skill_get',
          arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/escape.md' }
        })
        assert.equal(escRes.msg.result.isError, true)
        assert.equal(escRes.msg.result.structuredContent.error_code, 'SYMLINK_NOT_ALLOWED')
      }

      const escDirRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/escape-dir/outside-secret.md' }
      })
      assert.equal(escDirRes.msg.result.isError, true)
      assert.equal(escDirRes.msg.result.structuredContent.error_code, 'SYMLINK_NOT_ALLOWED')

      // Non-symlink boundary escape (same-volume hardlink & non-directory references entry) -> PATH_ESCAPE
      const hardlinkRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', reference_path: 'references/hardlink.md' }
      })
      assert.equal(hardlinkRes.msg.result.isError, true)
      assert.equal(hardlinkRes.msg.result.structuredContent.error_code, 'PATH_ESCAPE')

      const nonDirRefRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'non-dir-refs', reference_path: 'references/guide.md' }
      })
      assert.equal(nonDirRefRes.msg.result.isError, true)
      assert.equal(nonDirRefRes.msg.result.structuredContent.error_code, 'PATH_ESCAPE')

      // 64 KiB wire frame budget on 16K tabs inside skill_get
      const wireRes = await client.request('tools/call', {
        name: 'skill_get',
        arguments: { skill_id: 'principle-fix-root-causes', section: 'Wire Budget Section', max_chars: 16000 }
      })
      assert.equal(wireRes.msg.error, undefined)
      assert.ok(wireRes.frameBytes <= MAX_RESPONSE_FRAME_BYTES)
      assert.equal(wireRes.msg.result.structuredContent.truncated, true)
      assert.match(wireRes.msg.result.structuredContent.truncation_notice, /skill_get/)
    } finally {
      await client.close()
    }
  })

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

describe('v0.4.0 regressions (SSOT tail-first, CJK/substring/handle search, listIndex perf, actionable errors, skill_search pagination)', () => {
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
})
