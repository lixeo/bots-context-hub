// MCP server Round-3 regressions (lifecycle, fail-closed framing, dynamic wire fit, backpressure, cold-start concurrency).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { describe, test } from 'node:test'
import {
  codePointLength,
  openStore
} from './store.mjs'
import {
  LATEST_PROTOCOL_VERSION,
  MAX_RESPONSE_FRAME_BYTES,
  startStdioServer
} from './server.mjs'
import {
  createMcpClient,
  hasLoneSurrogate,
  makeTempDb,
  SERVER_PATH,
  VALID_INIT_2024,
  VALID_INIT_2025
} from './tests/helpers.mjs'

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
