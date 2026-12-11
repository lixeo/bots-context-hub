import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  HARD_MAX_CHARS,
  MAX_SNIPPET_CHARS,
  openStore,
  parseMarkdownSections,
  safeSliceRange
} from './store.mjs'
import {
  LATEST_PROTOCOL_VERSION,
  MAX_RESPONSE_FRAME_BYTES,
  startStdioServer
} from './server.mjs'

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
})

function createMcpClient(dbPath) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, BOTS_CONTEXT_HUB_DB: dbPath },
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
      assert.equal(readyList.msg.result.tools.length, 6)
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

  test('P1-05a: malformed first header, \\v in Content-Length, duplicate Content-Length, and non-ASCII header fail closed with stdout EOF (<750ms) and ZERO writes', async () => {
    const dbPath = makeTempDb('fail-closed.sqlite')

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
