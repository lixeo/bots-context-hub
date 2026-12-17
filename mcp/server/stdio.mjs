// Stdio MCP transport loop with backpressure control, strict framing, and batch handling.
import process from 'node:process'
import { openStore } from '../store.mjs'
import {
  MAX_BATCH_SIZE,
  MAX_BUFFER_BYTES,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  MUTATING_TOOLS,
  utf8FatalDecoder
} from './definitions.mjs'
import { isPlainObject, isValidMcpRequestId, safeFallbackId } from './errors.mjs'
import { createSessionState, encodeWireFrame } from './response-fit.mjs'
import { handleJsonRpcMessage } from './jsonrpc.mjs'
import {
  encodeTooLargeFallback,
  hasValidPendingHeaderBytes,
  parseStrictContentLengthHeaders,
  trimHorizontalWs
} from './framing.mjs'

export function startStdioServer(options = {}) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const maxResponseFrameBytes = options.maxResponseFrameBytes ?? MAX_RESPONSE_FRAME_BYTES
  const skillStoreOptions = options.skillStoreOptions
  const onFatalClose = typeof options.onFatalClose === 'function' ? options.onFatalClose : null
  const onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : null
  const store = options.store ?? openStore({ dbPath: options.dbPath })
  const ownsStore = !options.store
  const session = createSessionState()

  let buffer = Buffer.alloc(0)
  const writeQueue = []
  let waitingForDrain = false
  let eofSeen = false
  let failClosedMode = false
  let closed = false
  let fatalReported = false
  let transportFailed = false

  function diagnostic(message) {
    try { onDiagnostic?.(message) } catch { /* Diagnostics must not interrupt shutdown. */ }
  }

  function notifyFatal(code) {
    if (fatalReported) return
    fatalReported = true
    try { onFatalClose?.(code) } catch { diagnostic('Context Hub shutdown callback failed.') }
  }

  function transportFailure(message) {
    if (transportFailed) return
    transportFailed = true
    diagnostic(message)
    close()
    notifyFatal(1)
  }

  const onInputError = () => transportFailure('Context Hub input stream failed.')
  const onOutputError = () => transportFailure('Context Hub output stream failed.')

  function onDrain() {
    try {
      waitingForDrain = false
      flushWriteQueue()
      if (waitingForDrain || closed) return
      if (failClosedMode) {
        close(true)
        return
      }
      drainBuffer()
      if (!waitingForDrain && !closed) {
        if (eofSeen) finalizeEof()
        else if (typeof input.resume === 'function') input.resume()
      }
    } catch {
      onOutputError()
    }
  }

  function flushWriteQueue() {
    if (waitingForDrain || closed) return
    while (writeQueue.length > 0) {
      const wireBuf = writeQueue.shift()
      let ok
      try { ok = output.write(wireBuf) } catch { onOutputError(); return }
      if (closed) return
      if (!ok) {
        waitingForDrain = true
        if (typeof input.pause === 'function') {
          input.pause()
        }
        if (typeof output.once === 'function') {
          output.once('drain', onDrain)
        }
        break
      }
    }
  }

  function enqueuePayload(payload, framing) {
    let wireBuf = encodeWireFrame(payload, framing)
    if (wireBuf.length > maxResponseFrameBytes) {
      if (Array.isArray(payload)) {
        const shrunk = payload.slice()
        const indicesBySize = shrunk
          .map((item, idx) => ({ idx, size: Buffer.byteLength(JSON.stringify(item), 'utf8') }))
          .sort((a, b) => b.size - a.size)

        for (const { idx } of indicesBySize) {
          shrunk[idx] = {
            jsonrpc: '2.0',
            id: safeFallbackId(shrunk[idx]?.id),
            error: { code: -32603, message: 'RESPONSE_TOO_LARGE' }
          }
          wireBuf = encodeWireFrame(shrunk, framing)
          if (wireBuf.length <= maxResponseFrameBytes) break
        }
        if (wireBuf.length > maxResponseFrameBytes) {
          wireBuf = encodeTooLargeFallback(null, framing, maxResponseFrameBytes)
        }
      } else {
        const rawId = isPlainObject(payload) && Object.prototype.hasOwnProperty.call(payload, 'id') ? payload.id : null
        wireBuf = encodeTooLargeFallback(rawId, framing, maxResponseFrameBytes)
      }
    }
    writeQueue.push(wireBuf)
    flushWriteQueue()
  }

  function failClosedWithParseError(message, framing) {
    failClosedMode = true
    buffer = Buffer.alloc(0)
    eofSeen = true
    input.off('data', onData)
    if (typeof input.pause === 'function') {
      input.pause()
    }
    enqueuePayload(
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${message}` }
      },
      framing
    )
    if (!waitingForDrain && writeQueue.length === 0) {
      close(true)
    }
  }

  function processRawBytes(rawBuf, framing) {
    let rawText
    try {
      rawText = utf8FatalDecoder.decode(rawBuf)
    } catch {
      enqueuePayload(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid UTF-8 byte sequence' }
        },
        framing
      )
      return
    }

    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch {
      enqueuePayload(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' }
        },
        framing
      )
      return
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        enqueuePayload(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' }
          },
          framing
        )
        return
      }
      if (session.negotiatedProtocolVersion >= '2025-06-18') {
        enqueuePayload(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: 'Invalid Request: JSON-RPC batching is not supported in MCP 2025-06-18'
            }
          },
          framing
        )
        return
      }
      if (parsed.length > MAX_BATCH_SIZE) {
        enqueuePayload(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `Invalid Request: batch size ${parsed.length} exceeds limit of ${MAX_BATCH_SIZE}`
            }
          },
          framing
        )
        return
      }
      // Pre-check: reject any 2024-11-05 batch containing initialize or mutating tools BEFORE executing any item.
      for (const item of parsed) {
        if (!isPlainObject(item)) continue
        if (item.method === 'initialize') {
          enqueuePayload(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'Invalid Request: initialize is not permitted inside a JSON-RPC batch'
              }
            },
            framing
          )
          return
        }
        if (
          item.method === 'tools/call' &&
          isPlainObject(item.params) &&
          typeof item.params.name === 'string' &&
          MUTATING_TOOLS.has(item.params.name)
        ) {
          enqueuePayload(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: `Invalid Request: mutating tool "${item.params.name}" must be called as a single request, not inside a batch`
              }
            },
            framing
          )
          return
        }
      }

      const responses = []
      for (const item of parsed) {
        const res = handleJsonRpcMessage(store, item, session, { framing, maxResponseFrameBytes, skillStoreOptions })
        if (res !== null) responses.push(res)
      }
      if (responses.length > 0) {
        enqueuePayload(responses, framing)
      }
      return
    }

    const response = handleJsonRpcMessage(store, parsed, session, { framing, maxResponseFrameBytes, skillStoreOptions })
    if (response !== null) {
      enqueuePayload(response, framing)
    }
  }

  function drainBuffer() {
    while (buffer.length > 0 && !waitingForDrain && !closed && !failClosedMode) {
      let leading = 0
      while (leading < buffer.length && (buffer[leading] === 0x0d || buffer[leading] === 0x0a)) {
        leading += 1
      }
      if (leading > 0) {
        buffer = buffer.subarray(leading)
        if (buffer.length === 0) break
      }

      // Inspect first non-horizontal-whitespace byte (only 0x20 space or 0x09 tab allowed before JSON).
      let firstNonWs = 0
      while (firstNonWs < buffer.length && (buffer[firstNonWs] === 0x20 || buffer[firstNonWs] === 0x09)) {
        firstNonWs += 1
      }
      if (firstNonWs === buffer.length) {
        if (buffer.length > MAX_HEADER_BYTES) {
          failClosedWithParseError(`header exceeds ${MAX_HEADER_BYTES} bytes`, 'ndjson')
        }
        break
      }

      const firstByte = buffer[firstNonWs]
      // Only lines starting with JSON object '{' (0x7b) or array '[' (0x5b) enter NDJSON parsing.
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const newlineIdx = buffer.indexOf(0x0a)
        if (newlineIdx === -1) {
          if (buffer.length > MAX_FRAME_BYTES) {
            failClosedWithParseError(`line exceeds ${MAX_FRAME_BYTES} bytes`, 'ndjson')
          }
          break
        }

        if (newlineIdx > MAX_FRAME_BYTES) {
          buffer = buffer.subarray(newlineIdx + 1)
          enqueuePayload(
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: `Parse error: line exceeds ${MAX_FRAME_BYTES} bytes` }
            },
            'ndjson'
          )
          continue
        }

        const lineBuf = buffer.subarray(0, newlineIdx)
        buffer = buffer.subarray(newlineIdx + 1)
        const trimmedLen = trimHorizontalWs(lineBuf.toString('latin1').replace(/\r$/, '')).length
        if (trimmedLen > 0) {
          processRawBytes(lineBuf, 'ndjson')
        }
        continue
      }

      // All other non-JSON prefixes are treated strictly as Content-Length framed headers (fail-closed on any ambiguity).
      const headerEndCrlf = buffer.indexOf('\r\n\r\n')
      const headerEndLf = buffer.indexOf('\n\n')
      let headerEnd = -1
      let sepLen = 4
      if (headerEndCrlf !== -1 && (headerEndLf === -1 || headerEndCrlf < headerEndLf)) {
        headerEnd = headerEndCrlf
        sepLen = 4
      } else if (headerEndLf !== -1) {
        headerEnd = headerEndLf
        sepLen = 2
      }

      if (headerEnd === -1) {
        if (!hasValidPendingHeaderBytes(buffer)) {
          failClosedWithParseError('Invalid bare CR, control, or non-ASCII byte in header', 'content-length')
          break
        }
        // If we already have a full first line without a colon, fail closed immediately instead of waiting forever.
        const firstNl = buffer.indexOf(0x0a)
        if (firstNl !== -1) {
          const firstLine = buffer.subarray(0, firstNl).toString('ascii').replace(/\r$/, '')
          if (firstLine.indexOf(':') <= 0) {
            failClosedWithParseError('Malformed header line (missing colon)', 'content-length')
            break
          }
        }
        if (buffer.length > MAX_HEADER_BYTES) {
          failClosedWithParseError(`header exceeds ${MAX_HEADER_BYTES} bytes`, 'content-length')
        }
        break
      }

      if (headerEnd > MAX_HEADER_BYTES) {
        failClosedWithParseError(`header exceeds ${MAX_HEADER_BYTES} bytes`, 'content-length')
        break
      }

      const headerBuf = buffer.subarray(0, headerEnd)
      const headerParsed = parseStrictContentLengthHeaders(headerBuf)
      if (!headerParsed.ok) {
        failClosedWithParseError(headerParsed.error, 'content-length')
        break
      }

      const bodyStart = headerEnd + sepLen
      if (buffer.length < bodyStart + headerParsed.contentLength) break

      const bodyBuf = buffer.subarray(bodyStart, bodyStart + headerParsed.contentLength)
      buffer = buffer.subarray(bodyStart + headerParsed.contentLength)
      processRawBytes(bodyBuf, 'content-length')
    }
  }

  const onData = (chunk) => {
    try {
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      if (buffer.length + chunkBuf.length > MAX_BUFFER_BYTES) {
        failClosedWithParseError(`input buffer exceeds ${MAX_BUFFER_BYTES} bytes`, 'ndjson')
        return
      }
      buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf])
      drainBuffer()
    } catch {
      onInputError()
    }
  }

  const close = (endOutput = false) => {
    if (closed) return
    closed = true
    input.off('data', onData)
    input.off('end', onEnd)
    buffer = Buffer.alloc(0)
    writeQueue.length = 0
    if (typeof output.off === 'function') {
      output.off('drain', onDrain)
    }
    let exitCode = 0
    try {
      if (ownsStore) store.close()
    } catch {
      exitCode = 1
      diagnostic('Context Hub storage close failed.')
    }
    if (endOutput && typeof output.end === 'function') {
      try {
        output.end((err) => err ? onOutputError() : notifyFatal(exitCode))
      } catch {
        onOutputError()
      }
    } else if (endOutput || exitCode) {
      notifyFatal(exitCode)
    }
  }

  function finalizeEof() {
    const trailing = buffer.toString('latin1').trim()
    if (trailing.length > 0) {
      const framing = /^content-length\s*:/i.test(trailing) ? 'content-length' : 'ndjson'
      buffer = Buffer.alloc(0)
      enqueuePayload(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: unexpected EOF with incomplete frame' }
        },
        framing
      )
    }
    if (!waitingForDrain) {
      close()
    }
  }

  const onEnd = () => {
    try {
      eofSeen = true
      drainBuffer()
      if (!waitingForDrain && !closed) finalizeEof()
    } catch {
      onInputError()
    }
  }

  input.on('error', onInputError)
  output.on('error', onOutputError)
  input.on('data', onData)
  input.once('end', onEnd)

  return { store, session, close }
}
