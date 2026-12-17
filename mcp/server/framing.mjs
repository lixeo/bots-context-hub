// Strict LSP Content-Length header parser and oversized-response fallback encoder.
import { MAX_FRAME_BYTES, MAX_REQUEST_ID_BYTES } from './definitions.mjs'
import { safeFallbackId } from './errors.mjs'
import { encodeWireFrame } from './response-fit.mjs'

export function isAllowedHeaderLineByte(byte) {
  // Printable ASCII (0x21..0x7e), SP (0x20), or HTAB (0x09). No bare CR (0x0d) or other control chars.
  return (byte >= 0x21 && byte <= 0x7e) || byte === 0x20 || byte === 0x09
}

export function hasValidPendingHeaderBytes(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]
    if (b === 0x0a) continue
    if (b === 0x0d) {
      // Allow CR only when immediately followed by LF (or at the very end of buffer waiting for LF).
      if (i + 1 < buf.length && buf[i + 1] !== 0x0a) return false
      continue
    }
    if (!isAllowedHeaderLineByte(b)) return false
  }
  return true
}

export function trimHorizontalWs(str) {
  return str.replace(/^[ \t]+|[ \t]+$/g, '')
}

export function parseStrictContentLengthHeaders(headerBuf) {
  // Split strictly on LF (0x0a); strip at most one trailing CR (0x0d) immediately before LF,
  // then validate every remaining byte on each line (rejecting any bare CR, control char, or non-ASCII).
  let contentLength = null
  let sawContentLength = false

  let pos = 0
  while (pos <= headerBuf.length) {
    let nl = headerBuf.indexOf(0x0a, pos)
    if (nl === -1) nl = headerBuf.length

    let lineEnd = nl
    if (lineEnd > pos && headerBuf[lineEnd - 1] === 0x0d) {
      lineEnd -= 1
    }
    const lineBuf = headerBuf.subarray(pos, lineEnd)
    pos = nl + 1

    for (let i = 0; i < lineBuf.length; i += 1) {
      if (!isAllowedHeaderLineByte(lineBuf[i])) {
        return { ok: false, error: 'Invalid bare CR, control, or non-ASCII byte in header' }
      }
    }

    const line = trimHorizontalWs(lineBuf.toString('ascii'))
    if (!line) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) {
      return { ok: false, error: 'Malformed header line (missing colon)' }
    }
    const rawName = line.slice(0, colonIdx)
    const name = trimHorizontalWs(rawName).toLowerCase()
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name)) {
      return { ok: false, error: 'Invalid header field name' }
    }
    const value = trimHorizontalWs(line.slice(colonIdx + 1))
    if (name === 'content-length') {
      if (sawContentLength) {
        return { ok: false, error: 'Duplicate Content-Length header' }
      }
      sawContentLength = true
      if (!/^\d+$/.test(value)) {
        return { ok: false, error: 'Invalid Content-Length header value' }
      }
      const num = Number(value)
      if (!Number.isSafeInteger(num) || num < 0) {
        return { ok: false, error: 'Out-of-range Content-Length' }
      }
      if (num > MAX_FRAME_BYTES) {
        return {
          ok: false,
          error: `Frame size exceeds hard limit of ${MAX_FRAME_BYTES} bytes`
        }
      }
      contentLength = num
    }
  }
  if (contentLength === null) {
    return { ok: false, error: 'Missing Content-Length header' }
  }
  return { ok: true, contentLength }
}

export function encodeTooLargeFallback(id, framing, maxResponseFrameBytes) {
  const full = encodeWireFrame(
    {
      jsonrpc: '2.0',
      id: safeFallbackId(id),
      error: {
        code: -32603,
        message: `Response frame exceeds wire budget of ${maxResponseFrameBytes} UTF-8 bytes`,
        data: {
          error_code: 'RESPONSE_TOO_LARGE',
          max_response_frame_bytes: maxResponseFrameBytes
        }
      }
    },
    framing
  )
  if (full.length <= maxResponseFrameBytes) return full

  const minimal = encodeWireFrame(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: 'Too large' }
    },
    framing
  )
  if (minimal.length <= maxResponseFrameBytes) return minimal
  return minimal.subarray(0, Math.max(0, maxResponseFrameBytes))
}
