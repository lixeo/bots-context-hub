import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DEFAULT_MAX_CHARS = 4000
export const HARD_MAX_CHARS = 16000
export const MAX_SNIPPET_CHARS = 400

export const MAX_SCOPE_CHARS = 128
export const MAX_KEY_CHARS = 256
export const MAX_TITLE_CHARS = 256
export const MAX_SUMMARY_CHARS = 2000
export const MAX_AUTHOR_CHARS = 128
export const MAX_ITEM_REF_CHARS = 128
export const MAX_CONTENT_CHARS = 1_000_000
export const MAX_SECTIONS_IN_RESPONSE = 100
export const MAX_SECTIONS_RESPONSE_BYTES = 4096
export const MAX_SECTION_HEADING_PREVIEW_CHARS = 160
export const MAX_QUERY_CHARS = 500
export const MAX_SSOT_GOAL_CHARS = 2000
export const MAX_SSOT_ITEM_CHARS = 500
export const MAX_SSOT_LIST_ITEMS = 100

// Per-tool payload UTF-8 byte budget (kept <= 26 KiB so even 2025-06-18 dual content+structuredContent stays < 64 KiB).
export const MAX_TOOL_PAYLOAD_BYTES = 24 * 1024

const BUSY_RETRY_MAX_ATTEMPTS = 14
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, Math.floor(ms)))
}

function isRetryableBusyError(err) {
  const msg = String(err?.message || err || '').toLowerCase()
  const code = String(err?.code || '').toUpperCase()
  return (
    code === 'SQLITE_BUSY' ||
    (code === 'ERR_SQLITE_ERROR' && (msg.includes('locked') || msg.includes('busy'))) ||
    msg.includes('database is locked') ||
    msg.includes('database schema is locked') ||
    msg.includes('sqlite_busy')
  )
}

function runWithBusyRetry(fn) {
  let lastErr
  for (let attempt = 0; attempt < BUSY_RETRY_MAX_ATTEMPTS; attempt += 1) {
    try {
      return fn()
    } catch (err) {
      if (!isRetryableBusyError(err) || attempt === BUSY_RETRY_MAX_ATTEMPTS - 1) {
        throw err
      }
      lastErr = err
      const jitter = Math.floor(Math.random() * 40)
      sleepSync(15 + attempt * 20 + jitter)
    }
  }
  throw lastErr
}

export function createStoreError(code, message, details = undefined) {
  const err = new Error(message)
  err.code = code
  if (details !== undefined) {
    err.details = details
  }
  return err
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertPlainObject(value, label = 'arguments') {
  if (!isPlainObject(value)) {
    throw createStoreError('INVALID_PARAMS', `${label} must be a JSON object`, { safeMessage: `${label} must be a JSON object.` })
  }
}

function assertAllowedKeys(obj, allowedKeys, contextName) {
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const msg = `Unknown property in ${contextName}. Allowed fields: ${allowedKeys.join(', ')}.`
      throw createStoreError('INVALID_PARAMS', msg, { safeMessage: msg, allowed: allowedKeys })
    }
  }
}

/**
 * Count Unicode code points (matches JSON Schema `maxLength` semantics).
 */
export function codePointLength(str) {
  let count = 0
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

/**
 * Validate raw string length in Unicode code points BEFORE trimming (matches JSON Schema `maxLength`),
 * then require non-empty trimmed content.
 */
function assertNonEmptyString(value, fieldName, maxCodePoints) {
  if (typeof value !== 'string') {
    const msg = `Field "${fieldName}" must be a string.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  if (maxCodePoints !== undefined && codePointLength(value) > maxCodePoints) {
    const msg = `Field "${fieldName}" exceeds max length of ${maxCodePoints} characters.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    const msg = `Field "${fieldName}" must be a non-empty string.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return trimmed
}

function assertOptionalNonEmptyString(value, fieldName, maxCodePoints) {
  if (value === undefined) return null
  return assertNonEmptyString(value, fieldName, maxCodePoints)
}

function assertSafeIntegerRange(value, fieldName, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    const msg = `Field "${fieldName}" must be an integer between ${min} and ${max}.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return value
}

function assertStringArray(value, fieldName, maxItemChars, maxItems) {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    const msg = `Field "${fieldName}" must be an array of strings.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  if (value.length > maxItems) {
    const msg = `Field "${fieldName}" exceeds max item count of ${maxItems}.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  const out = []
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i]
    if (typeof item !== 'string') {
      const msg = `Field "${fieldName}[${i}]" must be a non-empty string.`
      throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
    }
    if (codePointLength(item) > maxItemChars) {
      const msg = `Field "${fieldName}[${i}]" exceeds max length of ${maxItemChars} characters.`
      throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
    }
    const trimmed = item.trim()
    if (trimmed.length === 0) {
      const msg = `Field "${fieldName}[${i}]" must be a non-empty string.`
      throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
    }
    out.push(trimmed)
  }
  return out
}

function validateScope(scope) {
  const s = assertNonEmptyString(scope, 'scope', MAX_SCOPE_CHARS)
  if (s.includes('/')) {
    const msg = 'Field "scope" must not contain "/".'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'scope', safeMessage: msg })
  }
  return s
}

/**
 * Resolve the SQLite database path.
 * Priority: explicit override > BOTS_CONTEXT_HUB_DB env > ~/.orca/context-hub/hub.sqlite
 */
export function resolveDbPath(overridePath) {
  if (typeof overridePath === 'string' && overridePath.trim().length > 0) {
    return path.resolve(overridePath.trim())
  }
  if (typeof process.env.BOTS_CONTEXT_HUB_DB === 'string' && process.env.BOTS_CONTEXT_HUB_DB.trim().length > 0) {
    return path.resolve(process.env.BOTS_CONTEXT_HUB_DB.trim())
  }
  return path.join(os.homedir(), '.orca', 'context-hub', 'hub.sqlite')
}

export function formatHandle(scope, key) {
  return `ctx://${scope}/${key}`
}

export function parseHandle(handle) {
  if (typeof handle !== 'string') {
    const msg = 'Field "handle" must be a string in format ctx://<scope>/<key>.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'handle', safeMessage: msg })
  }
  const trimmed = handle.trim()
  if (!trimmed.startsWith('ctx://')) {
    const msg = 'Field "handle" must start with "ctx://" (expected ctx://<scope>/<key>).'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'handle', safeMessage: msg })
  }
  const rest = trimmed.slice('ctx://'.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0 || slashIdx === rest.length - 1) {
    const msg = 'Field "handle" must match ctx://<scope>/<key> with non-empty scope and key.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'handle', safeMessage: msg })
  }
  const scope = rest.slice(0, slashIdx).trim()
  const key = rest.slice(slashIdx + 1).trim()
  if (!scope || !key) {
    const msg = 'Field "handle" must have non-empty scope and key (ctx://<scope>/<key>).'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'handle', safeMessage: msg })
  }
  return { scope, key }
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * Clamp slice boundaries so UTF-16 surrogate pairs are never split.
 */
export function safeSliceRange(text, rawStart, rawEnd) {
  const len = text.length
  let start = Math.max(0, Math.min(len, Number.isFinite(rawStart) ? Math.floor(rawStart) : 0))
  let end = Math.max(start, Math.min(len, Number.isFinite(rawEnd) ? Math.floor(rawEnd) : len))

  if (start > 0 && start < len && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1
  }
  if (end < start) {
    end = start
  }
  if (end > start && end < len && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return { start, end, text: text.slice(start, end) }
}

export function safeTruncate(text, maxChars) {
  const limit = Math.max(0, Math.floor(maxChars))
  if (text.length <= limit) return text
  return safeSliceRange(text, 0, limit).text
}

function truncateUtf8ToBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = safeSliceRange(text, 0, mid).text
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return safeSliceRange(text, 0, lo).text
}

export function clampMaxChars(value) {
  if (value === undefined) return DEFAULT_MAX_CHARS
  return assertSafeIntegerRange(value, 'max_chars', 1, HARD_MAX_CHARS)
}

/**
 * Split Markdown content by CommonMark ATX headings (#, ##, ###) while respecting:
 * - CRLF, LF, and standalone CR line endings (preserving exact UTF-16 offsets)
 * - 0-3 space indentation and closing # whitespace rules
 * - CommonMark fenced code blocks (backtick/tilde, 0-3 indent, valid closing fence)
 * - HTML comments (<!-- ... -->, including multi-line and unclosed comments)
 * - Empty ATX headings preserved as "(untitled)"
 * Always returns at least 1 section.
 */
const HTML_TYPE1_OPEN_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i
// CommonMark 0.31.2 §4.6 HTML block type 1: any of the 4 exact closing tags (no whitespace before '>').
const HTML_TYPE1_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i
// CommonMark 0.31.2 §4.6 HTML block type 6: block-level HTML tags terminated by a blank line.
const HTML_TYPE6_OPEN_RE =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i

export function parseMarkdownSections(content) {
  const text = typeof content === 'string' ? content : ''
  if (text.length === 0) {
    return [{ index: 1, level: 0, heading: '(empty)', start: 0, end: 0, chars: 0 }]
  }

  const headings = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inHtmlType1 = false
  let inHtmlComment = false
  let inHtmlType6 = false

  let pos = 0
  const len = text.length
  while (pos < len) {
    const lineStart = pos
    let lineEnd = pos
    while (lineEnd < len && text.charCodeAt(lineEnd) !== 0x0a && text.charCodeAt(lineEnd) !== 0x0d) {
      lineEnd += 1
    }
    let nextPos = lineEnd
    if (lineEnd < len) {
      if (text.charCodeAt(lineEnd) === 0x0d && lineEnd + 1 < len && text.charCodeAt(lineEnd + 1) === 0x0a) {
        nextPos = lineEnd + 2
      } else {
        nextPos = lineEnd + 1
      }
    }

    const line = text.slice(lineStart, lineEnd)
    pos = nextPos

    if (inFence) {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    if (inHtmlType1) {
      if (HTML_TYPE1_CLOSE_RE.test(line)) {
        inHtmlType1 = false
      }
      continue
    }

    if (inHtmlComment) {
      if (line.includes('-->')) {
        inHtmlComment = false
      }
      continue
    }

    if (inHtmlType6) {
      if (/^[ \t]*$/.test(line)) {
        inHtmlType6 = false
      }
      continue
    }

    // CommonMark HTML block type 1: <pre>, <script>, <style>, <textarea> at 0-3 leading spaces.
    if (HTML_TYPE1_OPEN_RE.test(line)) {
      if (!HTML_TYPE1_CLOSE_RE.test(line)) {
        inHtmlType1 = true
      }
      continue
    }

    // CommonMark HTML block type 2: <!-- ... --> at 0-3 leading spaces.
    if (/^ {0,3}<!--/.test(line)) {
      if (!line.includes('-->')) {
        inHtmlComment = true
      }
      continue
    }

    // CommonMark HTML block type 6: block-level HTML tags (e.g. <div>) ending on a blank line.
    if (HTML_TYPE6_OPEN_RE.test(line)) {
      inHtmlType6 = true
      continue
    }

    // CommonMark opening fence: 0-3 leading spaces (4+ is indented code, NOT a fence).
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (openMatch) {
      const marker = openMatch[1]
      const info = openMatch[2]
      if (marker[0] === '~' || !info.includes('`')) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
        continue
      }
    }

    // CommonMark ATX heading levels 1..3: 0-3 leading spaces, 1-3 #, followed by space/tab or EOL.
    const headingMatch = line.match(/^ {0,3}(#{1,3})(?:[ \t]+(.*))?$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      let headingText = (headingMatch[2] ?? '').replace(/[ \t]+$/, '')
      headingText = headingText.replace(/(?:^|[ \t]+)#+$/, '').trim()
      headings.push({
        level,
        heading: headingText.length > 0 ? headingText : '(untitled)',
        start: lineStart
      })
    }
  }

  if (headings.length === 0) {
    return [
      {
        index: 1,
        level: 0,
        heading: '(full)',
        start: 0,
        end: text.length,
        chars: text.length
      }
    ]
  }

  const sections = []
  if (headings[0].start > 0 && text.slice(0, headings[0].start).trim().length > 0) {
    sections.push({
      index: 1,
      level: 0,
      heading: '(preamble)',
      start: 0,
      end: headings[0].start,
      chars: headings[0].start
    })
  }

  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i]
    const nextStart = i + 1 < headings.length ? headings[i + 1].start : text.length
    sections.push({
      index: sections.length + 1,
      level: cur.level,
      heading: cur.heading,
      start: cur.start,
      end: nextStart,
      chars: nextStart - cur.start
    })
  }

  return sections
}

function escapeFtsQuery(rawQuery) {
  const cleaned = String(rawQuery || '').trim()
  if (!cleaned) return ''
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length === 0) return ''
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ')
}

function escapeLikePattern(raw) {
  return String(raw).replace(/[\\%_]/g, '\\$&')
}

function escapeRegExp(raw) {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripCombiningMarks(str) {
  // Fold Greek final sigma (ς, U+03C2) to medial sigma (σ, U+03C3) so whole-string and per-code-point
  // normalization match identically (e.g. "ΑΣ" matches "άσ").
  return str.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\u03c2/g, '\u03c3')
}

// ASCII (0x00..0x7F) and BMP CJK Unified Ideographs (0x4E00..0x9FFF) are invariant in length under NFKD + strip \p{M} + lower.
const NEEDS_NFKD_SCAN_RE = /[^\x00-\x7f\u4e00-\u9fff]/

function mapNormalizedIndexToUtf16(haystack, targetNormIdx) {
  let normPos = 0
  for (let i = 0; i < haystack.length; ) {
    const cp = haystack.codePointAt(i)
    if (cp < 0x80 || (cp >= 0x4e00 && cp <= 0x9fff)) {
      if (normPos === targetNormIdx) return i
      normPos += 1
      i += 1
      continue
    }
    const chLen = cp > 0xffff ? 2 : 1
    const folded = stripCombiningMarks(haystack.slice(i, i + chLen))
    if (folded.length > 0 && targetNormIdx < normPos + folded.length) {
      return i
    }
    normPos += folded.length
    i += chLen
  }
  return -1
}

function createContentMatcher(haystack) {
  let contentNeedsNfkd = null
  let normHaystack = null

  const find = (needle) => {
    if (!needle) return -1
    const exactIdx = haystack.indexOf(needle)
    if (exactIdx >= 0) return exactIdx
    try {
      const re = new RegExp(escapeRegExp(needle), 'i')
      const match = re.exec(haystack)
      if (match) return match.index
    } catch {
      // Continue to diacritic-insensitive scan
    }

    if (contentNeedsNfkd === null) {
      contentNeedsNfkd = NEEDS_NFKD_SCAN_RE.test(haystack)
    }
    if (!contentNeedsNfkd && !NEEDS_NFKD_SCAN_RE.test(needle)) {
      return -1
    }

    const normNeedle = stripCombiningMarks(needle)
    if (!normNeedle) return -1

    if (normHaystack === null) {
      normHaystack = stripCombiningMarks(haystack)
    }
    const normIdx = normHaystack.indexOf(normNeedle)
    if (normIdx < 0) return -1
    return mapNormalizedIndexToUtf16(haystack, normIdx)
  }

  return { find }
}

/**
 * Find the original UTF-16 offset of `needle` inside `haystack` (case-insensitive)
 * without suffering from case-folding length drift (e.g. Turkish İ -> i + combining dot),
 * and with diacritic-insensitive fallback (e.g. `istanbul` matching `İstanbul`).
 */
export function findCaseInsensitiveUtf16Index(haystack, needle) {
  if (!needle) return -1
  return createContentMatcher(haystack).find(needle)
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function truncateHeadingPreview(heading, maxChars = MAX_SECTION_HEADING_PREVIEW_CHARS) {
  const str = String(heading ?? '')
  if (str.length <= maxChars) return str
  return `${safeTruncate(str, maxChars - 3)}...`
}

function buildCollapsedFallbackSnippet(summaryText, content, maxChars) {
  let out = String(summaryText || '').replace(/\s+/g, ' ').trim()
  if (out.length > maxChars) return out
  const wordRe = /\S+/g
  let match
  while ((match = wordRe.exec(content)) !== null) {
    const word = match[0]
    if (out.length > 0) out += ' '
    const remaining = maxChars + 1 - out.length
    if (remaining <= 0) break
    if (word.length >= remaining) {
      out += safeTruncate(word, remaining)
      break
    }
    out += word
  }
  return out
}

function buildSnippet(row, query) {
  const needle = String(query || '').trim()
  const content = String(row.content || '')
  const matcher = createContentMatcher(content)

  let matchIdx = matcher.find(needle)
  if (matchIdx < 0 && needle) {
    const seenTokens = new Set()
    const tokens = needle.split(/\s+/).filter(Boolean)
    for (const token of tokens) {
      if (token === needle || seenTokens.has(token)) continue
      seenTokens.add(token)
      const idx = matcher.find(token)
      if (idx >= 0) {
        matchIdx = idx
        break
      }
    }
  }

  let matchedSection = null
  let snippetSource = ''

  if (matchIdx >= 0) {
    const sections = parseMarkdownSections(content)
    for (const sec of sections) {
      if (matchIdx >= sec.start && matchIdx < sec.end) {
        matchedSection = { index: sec.index, heading: truncateHeadingPreview(sec.heading) }
        break
      }
    }
    const windowRadius = 150
    const sliceStart = Math.max(0, matchIdx - windowRadius)
    const sliceEnd = Math.min(content.length, matchIdx + Math.max(needle.length, 40) + windowRadius)
    const sliced = safeSliceRange(content, sliceStart, sliceEnd)
    const prefix = sliced.start > 0 ? '...' : ''
    const suffix = sliced.end < content.length ? '...' : ''
    snippetSource = `${prefix}${sliced.text.replace(/\s+/g, ' ').trim()}${suffix}`
  } else {
    snippetSource = buildCollapsedFallbackSnippet(row.summary, content, MAX_SNIPPET_CHARS)
  }

  const snippet =
    snippetSource.length > MAX_SNIPPET_CHARS
      ? `${safeTruncate(snippetSource, MAX_SNIPPET_CHARS - 3)}...`
      : snippetSource

  return { matchedSection, snippet }
}

function capSectionsForResponse(sections, maxBytes = MAX_SECTIONS_RESPONSE_BYTES) {
  const capped = []
  let bytesUsed = 2 // []
  let truncated = false

  for (let i = 0; i < sections.length; i += 1) {
    if (capped.length >= MAX_SECTIONS_IN_RESPONSE) {
      truncated = true
      break
    }
    const sec = sections[i]
    const heading =
      sec.heading.length > MAX_SECTION_HEADING_PREVIEW_CHARS
        ? `${safeTruncate(sec.heading, MAX_SECTION_HEADING_PREVIEW_CHARS - 3)}...`
        : sec.heading
    const item = {
      index: sec.index,
      level: sec.level,
      heading,
      start: sec.start,
      end: sec.end,
      chars: sec.chars
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (capped.length > 0 ? 1 : 0)
    if (capped.length > 0 && bytesUsed + itemBytes > maxBytes) {
      truncated = true
      break
    }
    capped.push(item)
    bytesUsed += itemBytes
  }

  if (capped.length < sections.length) {
    truncated = true
  }

  return {
    sections: capped,
    total_sections: sections.length,
    sections_truncated: truncated
  }
}

function ssotItemBytes(item) {
  return Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
}

function capSsotForResponse(
  record,
  listOffset = 0,
  listLimit = MAX_SSOT_LIST_ITEMS,
  maxBytes = 18 * 1024,
  explicitOffset = false
) {
  const sources = {
    decisions: Array.isArray(record.decisions) ? record.decisions : [],
    constraints: Array.isArray(record.constraints) ? record.constraints : [],
    open_questions: Array.isArray(record.open_questions) ? record.open_questions : []
  }

  const baseSkeleton = {
    scope: record.scope,
    exists: record.exists,
    version: record.version,
    goal: record.goal,
    decision_count: sources.decisions.length,
    constraint_count: sources.constraints.length,
    open_question_count: sources.open_questions.length,
    list_offset: listOffset,
    truncated_by_budget: false,
    updated_at: record.updated_at
  }

  // Reserve space for JSON field names and per-list pagination metadata.
  const baseBytes = Buffer.byteLength(JSON.stringify(baseSkeleton), 'utf8') + 512
  let remainingBudget = Math.max(0, maxBytes - baseBytes)

  const taken = {
    decisions: [],
    constraints: [],
    open_questions: []
  }

  if (!explicitOffset) {
    // Default view: keep newest items (tail window) in chronological order, fairly reserving budget
    // so open_questions and constraints are never starved by a long decisions list.
    const cursors = {
      open_questions: { idx: sources.open_questions.length - 1, minIdx: Math.max(0, sources.open_questions.length - listLimit) },
      constraints: { idx: sources.constraints.length - 1, minIdx: Math.max(0, sources.constraints.length - listLimit) },
      decisions: { idx: sources.decisions.length - 1, minIdx: Math.max(0, sources.decisions.length - listLimit) }
    }
    const takeFromTail = (key, budgetCap) => {
      const src = sources[key]
      const cur = cursors[key]
      let used = 0
      while (cur.idx >= cur.minIdx) {
        const cost = ssotItemBytes(src[cur.idx])
        if (cost > remainingBudget) break
        if (used > 0 && used + cost > budgetCap) break
        taken[key].push(src[cur.idx])
        used += cost
        remainingBudget -= cost
        cur.idx -= 1
      }
    }

    const hasConstraints = cursors.constraints.idx >= cursors.constraints.minIdx
    const hasDecisions = cursors.decisions.idx >= cursors.decisions.minIdx
    const oqQuota = (hasConstraints || hasDecisions) ? Math.floor(remainingBudget * 0.25) : remainingBudget
    takeFromTail('open_questions', oqQuota)

    const conQuota = hasDecisions ? Math.floor(remainingBudget * 0.30) : remainingBudget
    takeFromTail('constraints', conQuota)

    takeFromTail('decisions', remainingBudget)
    // Redistribute any unused budget back to constraints and open_questions.
    takeFromTail('constraints', remainingBudget)
    takeFromTail('open_questions', remainingBudget)

    taken.decisions.reverse()
    taken.constraints.reverse()
    taken.open_questions.reverse()
  } else {
    // Explicit cursor pagination: slice forward from listOffset up to listLimit with fair share.
    const cursors = {
      open_questions: {
        idx: Math.min(sources.open_questions.length, listOffset),
        endIdx: Math.min(sources.open_questions.length, Math.min(sources.open_questions.length, listOffset) + listLimit)
      },
      constraints: {
        idx: Math.min(sources.constraints.length, listOffset),
        endIdx: Math.min(sources.constraints.length, Math.min(sources.constraints.length, listOffset) + listLimit)
      },
      decisions: {
        idx: Math.min(sources.decisions.length, listOffset),
        endIdx: Math.min(sources.decisions.length, Math.min(sources.decisions.length, listOffset) + listLimit)
      }
    }
    const takeForward = (key, budgetCap) => {
      const src = sources[key]
      const cur = cursors[key]
      let used = 0
      while (cur.idx < cur.endIdx) {
        const cost = ssotItemBytes(src[cur.idx])
        if (cost > remainingBudget) break
        if (used > 0 && used + cost > budgetCap) break
        taken[key].push(src[cur.idx])
        used += cost
        remainingBudget -= cost
        cur.idx += 1
      }
    }

    const hasConstraints = cursors.constraints.idx < cursors.constraints.endIdx
    const hasDecisions = cursors.decisions.idx < cursors.decisions.endIdx
    const oqQuota = (hasConstraints || hasDecisions) ? Math.floor(remainingBudget * 0.25) : remainingBudget
    takeForward('open_questions', oqQuota)

    const conQuota = hasDecisions ? Math.floor(remainingBudget * 0.30) : remainingBudget
    takeForward('constraints', conQuota)

    takeForward('decisions', remainingBudget)
    takeForward('constraints', remainingBudget)
    takeForward('open_questions', remainingBudget)
  }

  const buildListMeta = (key) => {
    const total = sources[key].length
    const returned = taken[key].length
    if (!explicitOffset) {
      const offset = total - returned
      return {
        total,
        returned,
        offset,
        next_offset: null,
        truncated: returned < total,
        omitted_before: offset,
        omitted_after: 0
      }
    }
    const clampedStart = Math.min(total, listOffset)
    const omittedAfter = Math.max(0, total - (clampedStart + returned))
    return {
      total,
      returned,
      offset: listOffset,
      next_offset: omittedAfter > 0 && returned > 0 ? listOffset + returned : null,
      truncated: returned < total,
      omitted_before: clampedStart,
      omitted_after: omittedAfter
    }
  }

  const lists = {
    decisions: buildListMeta('decisions'),
    constraints: buildListMeta('constraints'),
    open_questions: buildListMeta('open_questions')
  }
  const truncated = lists.decisions.truncated || lists.constraints.truncated || lists.open_questions.truncated

  return {
    scope: record.scope,
    exists: record.exists,
    version: record.version,
    goal: record.goal,
    decisions: taken.decisions,
    constraints: taken.constraints,
    open_questions: taken.open_questions,
    decision_count: sources.decisions.length,
    constraint_count: sources.constraints.length,
    open_question_count: sources.open_questions.length,
    list_offset: listOffset,
    truncated_by_budget: truncated,
    lists,
    updated_at: record.updated_at
  }
}

export function estimatePointerSavings(handle, summary, charCount) {
  const pointerCost = handle.length + String(summary || '').length + 32
  return Math.max(0, charCount - pointerCost)
}

const SNAPSHOT_MAX_BYTES = 256n * 1024n * 1024n
const SNAPSHOT_ATTEMPTS = 3
const SOURCE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)

function sourceStat(file, wal = false) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (stat && !stat.isFile()) {
    throw createStoreError(wal ? 'DB_SIDECAR' : 'DB_INVALID', 'Expected a regular SQLite file.')
  }
  return stat
}

function sameFile(a, b) {
  if (!a || !b) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function journalBusy() {
  return createStoreError('ROLLBACK_JOURNAL_ACTIVE', 'SQLite rollback journal is active or changed. Retry later.')
}

function idleJournalStat(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile()) throw journalBusy()
  if (stat.size === 0n) return stat // TRUNCATE
  // PERSIST invalidates the full 28-byte header. The magic alone can be
  // zero while SQLite is still preparing a journal for an active transaction.
  const header = Buffer.alloc(28)
  const fd = fs.openSync(file, SOURCE_READ_FLAGS)
  try {
    if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.some(byte => byte !== 0) || !sameFile(stat, fs.fstatSync(fd, { bigint: true }))) {
      throw journalBusy()
    }
  } finally {
    fs.closeSync(fd)
  }
  return stat
}

function buildNodeHelperEnv() {
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT
    if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC
    if (process.env.TEMP) env.TEMP = process.env.TEMP
    if (process.env.TMP) env.TMP = process.env.TMP
  }
  return env
}

// Execute rollback-mode SQLite snapshot in a separate Node 24+ process so SQLite
// enforces real shared-lock & hot-journal checks without touching parent POSIX locks.
const nodeRollbackSnapshotHelper = String.raw`
const fs = require('node:fs');
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  process.stderr.write('UNSUPPORTED');
  process.exit(2);
}
const [source, dest, limitRaw] = process.argv.slice(1);
const limit = BigInt(limitRaw);
const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
try {
  const stat = fs.lstatSync(source, { bigint: true });
  if (!stat.isFile() || stat.size > limit || stat.size < 100n) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const header = Buffer.alloc(20);
  const fd = fs.openSync(source, readFlags);
  let bytesRead = 0;
  try { bytesRead = fs.readSync(fd, header, 0, 20, 0); } finally { fs.closeSync(fd); }
  if (bytesRead < 20) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const mode = header.readUInt16BE(18);
  if (mode === 0x0202) {
    process.stderr.write('IS_WAL');
    process.exit(2);
  }
  if (mode !== 0x0101) {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  const jStat = fs.lstatSync(source + '-journal', { bigint: true, throwIfNoEntry: false });
  if (jStat) {
    if (!jStat.isFile()) {
      process.stderr.write('ACTIVE');
      process.exit(2);
    }
    if (jStat.size > 0n) {
      const jBuf = Buffer.alloc(28);
      const jfd = fs.openSync(source + '-journal', readFlags);
      let jRead = 0;
      try { jRead = fs.readSync(jfd, jBuf, 0, 28, 0); } finally { fs.closeSync(jfd); }
      if (jRead !== 28 || jBuf.some((b) => b !== 0)) {
        process.stderr.write('ACTIVE');
        process.exit(2);
      }
    }
  }
} catch (err) {
  if (err && err.code === 'ENOENT') {
    process.stderr.write('CHANGED');
    process.exit(2);
  }
  if (err && err.code === 'EBUSY') {
    process.stderr.write('BUSY');
    process.exit(2);
  }
  process.stderr.write('IO_ERROR:' + (err && err.code ? err.code : 'IO'));
  process.exit(2);
}
let db;
try {
  db = new DatabaseSync(source, { readOnly: true, timeout: 250 });
  db.exec('PRAGMA temp_store = MEMORY');
  const escapedDest = dest.replaceAll("'", "''");
  db.exec("VACUUM INTO '" + escapedDest + "'");
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dest, 0o600); } catch {}
  }
} catch (err) {
  const msg = String((err && err.message) || err || '');
  const code = String((err && err.code) || '');
  if (/database is locked|SQLITE_BUSY/i.test(msg)) {
    process.stderr.write('BUSY');
  } else if (/attempt to write a readonly database|SQLITE_READONLY/i.test(msg)) {
    process.stderr.write('ACTIVE');
  } else if (code === 'ERR_UNKNOWN_BUILTIN_MODULE' || /Cannot find module ['"]node:sqlite['"]/i.test(msg)) {
    process.stderr.write('UNSUPPORTED');
  } else {
    const fsMatch = /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(msg) || /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(code);
    process.stderr.write('IO_ERROR:' + (fsMatch ? fsMatch[1] : 'SQLITE'));
  }
  process.exit(2);
} finally {
  try { db?.close(); } catch {}
}
`

function sanitizeFsErrorCode(err) {
  const code = typeof err?.code === 'string' && /^[A-Z0-9_]{2,24}$/.test(err.code) ? err.code : 'IO'
  return code
}

function snapshotIoError(reason) {
  return createStoreError('SNAPSHOT_IO_ERROR', `Snapshot I/O failed (${reason}). Check temp directory permissions and disk space.`)
}

function copyRollbackSnapshot(source, dest) {
  const unsupported = () => createStoreError('SNAPSHOT_UNSUPPORTED',
    'Non-WAL reads require a Node 24+ runtime with built-in node:sqlite support.')
  const result = spawnSync(
    process.execPath,
    ['-e', nodeRollbackSnapshotHelper, source, dest, String(SNAPSHOT_MAX_BYTES)],
    { env: buildNodeHelperEnv(), encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true }
  )
  if (result.status === 0) return true
  if (result.error?.code === 'ETIMEDOUT') throw createStoreError('SNAPSHOT_BUSY', 'Snapshot timed out. Retry later.')
  if (result.error?.code === 'ENOENT') throw unsupported()
  if (result.error) throw snapshotIoError(sanitizeFsErrorCode(result.error))
  const stderr = (result.stderr || '').trim()
  if (stderr === 'BUSY') throw createStoreError('SNAPSHOT_BUSY', 'SQLite database is busy. Retry later.')
  if (stderr === 'IS_WAL' || stderr === 'CHANGED') return false
  if (stderr === 'ACTIVE') throw journalBusy()
  if (stderr === 'UNSUPPORTED' || /ERR_UNKNOWN_BUILTIN_MODULE|Cannot find module ['"]node:sqlite['"]/i.test(stderr)) {
    throw unsupported()
  }
  const ioMatch = /^IO_ERROR(?::([A-Za-z0-9_]+))?$/.exec(stderr)
  if (ioMatch) throw snapshotIoError(ioMatch[1] ?? 'copy I/O')
  const knownCode = /\b(EACCES|EPERM|ENOSPC|EROFS|ENOENT|ENOTDIR|EIO)\b/.exec(stderr)?.[1]
  throw snapshotIoError(knownCode ?? `helper exit ${result.status ?? 'error'}`)
}

// Closing any descriptor for the same inode drops this process's POSIX
// record locks. Keep both header and main-file reads in a separate process.
function readSourcePrefix(file, bytes, output = 'pipe') {
  const options = { env: {}, timeout: output === 'pipe' ? 500 : 5000, maxBuffer: 1024,
    stdio: ['ignore', output, 'ignore'], windowsHide: true }
  let result = process.platform !== 'win32'
    ? spawnSync('/usr/bin/head', ['-c', String(bytes), file], options)
    : { error: { code: 'ENOENT' }, status: null, stdout: Buffer.alloc(0) }
  if (result.error?.code === 'ENOENT') {
    result = spawnSync(process.execPath, ['-e',
      'require("node:fs").createReadStream(process.argv[1], {end: Number(process.argv[2])-1}).pipe(process.stdout)',
      file, String(bytes)], { ...options, env: buildNodeHelperEnv() })
  }
  if (result.status !== 0) throw createStoreError('DB_HEADER', 'Unable to read SQLite source safely.')
  return result.stdout
}

function openSnapshotDest(dest) {
  try {
    return fs.openSync(dest, 'wx', 0o600)
  } catch (err) {
    throw snapshotIoError(sanitizeFsErrorCode(err))
  }
}

// Copy exactly the sampled length. A growing WAL must never extend the byte budget.
function copySnapshotFile(source, dest, stat, buffer, main = false) {
  if (main && process.platform !== 'win32') {
    const output = openSnapshotDest(dest)
    try {
      readSourcePrefix(source, stat.size, output)
      return fs.fstatSync(output, { bigint: true }).size === stat.size
    } finally { fs.closeSync(output) }
  }
  const input = fs.openSync(source, SOURCE_READ_FLAGS)
  try {
    if (!sameFile(stat, fs.fstatSync(input, { bigint: true }))) return false
    const output = openSnapshotDest(dest)
    try {
      let remaining = Number(stat.size)
      while (remaining > 0) {
        const n = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), null)
        if (!n) return false
        try {
          fs.writeFileSync(output, buffer.subarray(0, n))
        } catch (err) {
          throw snapshotIoError(sanitizeFsErrorCode(err))
        }
        remaining -= n
      }
    } finally {
      fs.closeSync(output)
    }
  } finally {
    fs.closeSync(input)
  }
  return true
}

function journalMode(file, source = false) {
  if (source && process.platform !== 'win32') {
    const header = readSourcePrefix(file, 20)
    return header.length === 20 ? header.readUInt16BE(18) : null
  }
  const fd = fs.openSync(file, SOURCE_READ_FLAGS)
  try {
    const header = Buffer.alloc(2)
    if (fs.readSync(fd, header, 0, 2, 18) !== 2) return null
    return header.readUInt16BE(0)
  } finally {
    fs.closeSync(fd)
  }
}

function removeSnapshot(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
}

class ReadonlySnapshot extends DatabaseSync {
  #dir

  constructor(tempDir) {
    super(path.join(tempDir, 'hub.sqlite'), { readOnly: true, timeout: 250 })
    this.#dir = tempDir
  }

  close() {
    if (!this.isOpen) return
    try {
      if (this.isTransaction) this.exec('ROLLBACK')
    } finally {
      try { super.close() } finally {
        removeSnapshot(this.#dir)
      }
    }
  }

  [Symbol.dispose]() {
    this.close()
  }
}

export function resolveSnapshotTempParent(source, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const hubHome = typeof env?.BOTS_CONTEXT_HUB_HOME === 'string' && env.BOTS_CONTEXT_HUB_HOME.trim()
      ? path.resolve(env.BOTS_CONTEXT_HUB_HOME.trim())
      : null
    const baseDir = hubHome ?? path.dirname(source)
    return path.join(baseDir, '.tmp-snapshots')
  }
  return os.tmpdir()
}

function openSnapshotAttempt(source) {
  const wal = source + '-wal'
  const journal = source + '-journal'
  const mainBefore = sourceStat(source)
  const walBefore = sourceStat(wal, true)
  const journalBefore = idleJournalStat(journal)
  if (!mainBefore) return null
  if (mainBefore.size + (walBefore?.size ?? 0n) > SNAPSHOT_MAX_BYTES) {
    throw createStoreError('DB_TOO_LARGE', 'Hub database and WAL exceed the 256 MiB snapshot budget.')
  }
  if (mainBefore.size < 100n) throw createStoreError('DB_INVALID', 'Incomplete SQLite database.')
  const mode = journalMode(source, true)
  if (!sameFile(mainBefore, sourceStat(source)) || !sameFile(walBefore, sourceStat(wal, true))) return null
  if (mode !== 0x0101 && mode !== 0x0202) throw createStoreError('DB_INVALID', 'Invalid SQLite journal mode.')
  if (walBefore && walBefore.size > 0n && walBefore.size < 32n) {
    throw createStoreError('DB_SIDECAR', 'Incomplete WAL header.')
  }

  let dir
  try {
    const tempParent = resolveSnapshotTempParent(source)
    if (process.platform === 'win32') {
      fs.mkdirSync(tempParent, { recursive: true, mode: 0o700 })
    }
    dir = fs.mkdtempSync(path.join(tempParent, 'context-hub-read-'))
    fs.chmodSync(dir, 0o700)
  } catch (err) {
    if (dir) removeSnapshot(dir)
    throw snapshotIoError(sanitizeFsErrorCode(err))
  }
  const file = path.join(dir, 'hub.sqlite')
  let db
  let ready = false
  try {
    if (mode === 0x0202) {
      if (journalBefore) throw journalBusy()
      const buffer = Buffer.allocUnsafe(256 * 1024)
      if (!copySnapshotFile(source, file, mainBefore, buffer, true)) return null
      if (walBefore && !copySnapshotFile(wal, file + '-wal', walBefore, buffer)) return null
      if (!sameFile(walBefore, sourceStat(wal, true))) return null
    } else if (!copyRollbackSnapshot(source, file)) {
      return null
    }
    if (journalMode(file) !== mode || !sameFile(mainBefore, sourceStat(source))) return null
    db = new ReadonlySnapshot(dir)
    db.exec('PRAGMA query_only = ON; BEGIN DEFERRED')
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
    if (!sameFile(journalBefore, idleJournalStat(journal))) throw journalBusy()
    if (!sameFile(mainBefore, sourceStat(source)) || !sameFile(walBefore, sourceStat(wal, true))) return null
    ready = true
    return db
  } finally {
    if (!ready) {
      if (db) db.close()
      else removeSnapshot(dir)
    }
  }
}

export function openReadonlyDatabase(dbPath) {
  if (!fs.statSync(dbPath, { throwIfNoEntry: false })) return null
  const source = fs.realpathSync(dbPath)
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    if (attempt) sleepSync(attempt * 10)
    try {
      const db = openSnapshotAttempt(source)
      if (db) return db
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      if ((err?.code === 'ROLLBACK_JOURNAL_ACTIVE' || err?.code === 'SNAPSHOT_BUSY') &&
          attempt + 1 < SNAPSHOT_ATTEMPTS) continue
      if (isRetryableBusyError(err)) throw createStoreError('SNAPSHOT_BUSY', 'SQLite database is busy. Retry later.')
      throw err
    }
  }
  throw createStoreError('DB_UNSTABLE', 'Hub database or WAL changed during all snapshot attempts. Retry later.')
}

export class ContextHubStore {
  constructor(options = {}) {
    this.dbPath = resolveDbPath(options.dbPath)
    this.readonly = Boolean(options.readonly)
    this.db = null
    this.missingReadonlyDb = false

    if (this.readonly) {
      this.db = openReadonlyDatabase(this.dbPath)
      if (!this.db) {
        this.missingReadonlyDb = true
        return
      }
      return
    }

    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    // Set busy_timeout BEFORE switching journal_mode or creating tables to prevent cold-start SQLITE_BUSY.
    this.db.exec('PRAGMA busy_timeout = 5000;')
    runWithBusyRetry(() => {
      this.db.exec('PRAGMA journal_mode = WAL;')
    })
    runWithBusyRetry(() => {
      this.#initSchema()
    })
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        author_bot TEXT,
        item_ref TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope, key)
      );

      CREATE INDEX IF NOT EXISTS idx_entries_scope_updated
        ON entries(scope, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        entry_id UNINDEXED,
        scope,
        key,
        title,
        summary,
        content
      );

      CREATE TABLE IF NOT EXISTS ssot (
        scope TEXT PRIMARY KEY,
        goal TEXT NOT NULL DEFAULT '',
        decisions_json TEXT NOT NULL DEFAULT '[]',
        constraints_json TEXT NOT NULL DEFAULT '[]',
        open_questions_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
    `)
  }

  #assertWritable() {
    if (this.readonly || !this.db) {
      throw createStoreError('READONLY_STORE', 'ContextHubStore is opened in read-only mode')
    }
  }

  #safeRollback() {
    if (!this.db) return
    try {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
    } catch {
      // Never mask the original SQLite error when a transaction was already auto-rolled back.
    }
  }

  #hasTable(tableName) {
    if (!this.db) return false
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
      .get(tableName)
    return Boolean(row)
  }

  close() {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  putEntry(params) {
    this.#assertWritable()
    assertPlainObject(params, 'ctx_put arguments')
    assertAllowedKeys(
      params,
      ['scope', 'key', 'title', 'summary', 'content', 'author_bot', 'item_ref'],
      'ctx_put'
    )

    const scope = validateScope(params.scope)
    const key = assertNonEmptyString(params.key, 'key', MAX_KEY_CHARS)
    const title = assertNonEmptyString(params.title, 'title', MAX_TITLE_CHARS)
    const summary = assertNonEmptyString(params.summary, 'summary', MAX_SUMMARY_CHARS)
    if (typeof params.content !== 'string') {
      const msg = 'Field "content" must be a string.'
      throw createStoreError('INVALID_PARAMS', msg, { field: 'content', safeMessage: msg })
    }
    const content = params.content
    if (codePointLength(content) > MAX_CONTENT_CHARS) {
      const msg = `Field "content" exceeds max length of ${MAX_CONTENT_CHARS} characters.`
      throw createStoreError('INVALID_PARAMS', msg, { field: 'content', safeMessage: msg })
    }
    const explicitAuthor = assertOptionalNonEmptyString(params.author_bot, 'author_bot', MAX_AUTHOR_CHARS)
    const itemRef = assertOptionalNonEmptyString(params.item_ref, 'item_ref', MAX_ITEM_REF_CHARS)

    const sections = parseMarkdownSections(content)
    const sectionsJson = JSON.stringify(sections)
    const charCount = content.length
    const now = Date.now()
    const handle = formatHandle(scope, key)

    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const existing = this.db
          .prepare('SELECT id, created_at, author_bot FROM entries WHERE scope = ? AND key = ?')
          .get(scope, key)

        let authorBot = explicitAuthor ?? (existing?.author_bot?.trim() || null)
        if (!authorBot) {
          const fallback = process.env.BOTS_CONTEXT_HUB_DEFAULT_AUTHOR
          if (fallback?.trim() && codePointLength(fallback) <= MAX_AUTHOR_CHARS && !/[\x00-\x1f\x7f]/.test(fallback)) {
            authorBot = fallback.trim()
          }
        }

        const id = existing ? existing.id : crypto.randomUUID()
        const createdAt = existing ? existing.created_at : now

        if (existing) {
          this.db
            .prepare(
              `UPDATE entries
               SET title = ?, summary = ?, content = ?, sections_json = ?, char_count = ?,
                   author_bot = ?, item_ref = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(title, summary, content, sectionsJson, charCount, authorBot, itemRef, now, id)
          this.db.prepare('DELETE FROM entries_fts WHERE entry_id = ?').run(id)
        } else {
          this.db
            .prepare(
              `INSERT INTO entries (
                 id, scope, key, title, summary, content, sections_json, char_count,
                 author_bot, item_ref, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(id, scope, key, title, summary, content, sectionsJson, charCount, authorBot, itemRef, createdAt, now)
        }

        this.db
          .prepare(
            `INSERT INTO entries_fts (entry_id, scope, key, title, summary, content)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(id, scope, key, title, summary, content)

        this.db.exec('COMMIT')

        // Stable, byte-bounded write receipt so a committed write NEVER exceeds the 64 KiB wire frame.
        const sectionView = capSectionsForResponse(sections, MAX_SECTIONS_RESPONSE_BYTES)
        const summaryPreview = truncateUtf8ToBytes(summary, 2048)
        return {
          handle,
          id,
          scope,
          key,
          title,
          summary: summaryPreview,
          char_count: charCount,
          sections: sectionView.sections,
          total_sections: sectionView.total_sections,
          sections_truncated: sectionView.sections_truncated,
          estimated_saved_chars: estimatePointerSavings(handle, summary, charCount),
          author_bot: authorBot,
          ...(!authorBot && { metadata_warnings: ['AUTHOR_BOT_MISSING'] }),
          item_ref: itemRef,
          created_at: createdAt,
          updated_at: now
        }
      } catch (err) {
        this.#safeRollback()
        throw err
      }
    })
  }

  deleteEntry(handle) {
    this.#assertWritable()
    const { scope, key } = parseHandle(handle)
    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const existing = this.db.prepare('SELECT id FROM entries WHERE scope = ? AND key = ?').get(scope, key)
        if (!existing) {
          this.db.exec('COMMIT')
          return { deleted: false, handle: formatHandle(scope, key) }
        }
        this.db.prepare('DELETE FROM entries WHERE id = ?').run(existing.id)
        this.db.prepare('DELETE FROM entries_fts WHERE entry_id = ?').run(existing.id)
        this.db.exec('COMMIT')
        return { deleted: true, handle: formatHandle(scope, key) }
      } catch (err) {
        this.#safeRollback()
        throw err
      }
    })
  }

  /**
   * Exact full-DB (or per-scope) aggregates using consistent JS UTF-16 length units.
   */
  getAggregates(scope = null) {
    if (this.missingReadonlyDb || !this.#hasTable('entries')) {
      return { total_entries: 0, missing_authors: 0, total_chars: 0, total_estimated_saved_chars: 0 }
    }
    const rows = scope
      ? this.db.prepare('SELECT scope, key, summary, char_count, author_bot FROM entries WHERE scope = ?').all(scope)
      : this.db.prepare('SELECT scope, key, summary, char_count, author_bot FROM entries').all()

    let totalChars = 0
    let totalSaved = 0
    for (const row of rows) {
      const cc = Number(row.char_count ?? 0)
      totalChars += cc
      totalSaved += estimatePointerSavings(formatHandle(row.scope, row.key), row.summary, cc)
    }

    return {
      total_entries: rows.length,
      missing_authors: rows.filter(row => !row.author_bot?.trim()).length,
      total_chars: totalChars,
      total_estimated_saved_chars: totalSaved
    }
  }

  hasEntryInScope(scope, exactKeys) {
    if (this.missingReadonlyDb || !this.#hasTable('entries')) return false
    if (!scope || !Array.isArray(exactKeys) || exactKeys.length === 0) return false
    const cleaned = exactKeys.map((c) => String(c)).filter(Boolean)
    if (cleaned.length === 0) return false
    const placeholders = cleaned.map(() => '?').join(', ')
    const row = this.db
      .prepare(
        `SELECT 1 AS found
         FROM entries
         WHERE scope = ? AND key IN (${placeholders})
         LIMIT 1`
      )
      .get(scope, ...cleaned)
    return Boolean(row?.found)
  }

  #countStoredSections(row) {
    const raw = typeof row.sections_json === 'string' ? row.sections_json.trim() : ''
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length > 0) return parsed.length
      } catch {
        // Fall through to safe legacy recompute.
      }
    }
    if (Number(row.char_count ?? 0) === 0) return 1
    const contentRow = this.db
      .prepare('SELECT content FROM entries WHERE scope = ? AND key = ?')
      .get(row.scope, row.key)
    return parseMarkdownSections(String(contentRow?.content || '')).length
  }

  #notFoundHints(scope, key) {
    if (this.missingReadonlyDb || !this.#hasTable('entries')) {
      return { scope_total_entries: 0, available_handles: [], available_scopes: [] }
    }
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS n FROM entries WHERE scope = ?')
      .get(scope)
    const scopeTotal = Number(countRow?.n ?? 0)
    if (scopeTotal === 0) {
      const scopes = this.db
        .prepare('SELECT DISTINCT scope FROM entries ORDER BY scope ASC LIMIT 5')
        .all()
        .map((r) => String(r.scope))
      return { scope_total_entries: 0, available_handles: [], available_scopes: scopes }
    }
    const rows = this.db
      .prepare(
        `SELECT scope, key, updated_at
         FROM entries
         WHERE scope = ?
         ORDER BY updated_at DESC
         LIMIT 50`
      )
      .all(scope)
    const keyLower = key.toLowerCase()
    const keyTokens = keyLower.split(/[-_./:\s]+/).filter(Boolean)
    const ranked = rows
      .map((r) => {
        const candLower = String(r.key).toLowerCase()
        let score = 0
        if (candLower.startsWith(keyLower) || keyLower.startsWith(candLower)) score += 30
        else if (candLower.includes(keyLower) || keyLower.includes(candLower)) score += 20
        for (const tok of keyTokens) {
          if (tok.length >= 2 && candLower.includes(tok)) score += 5
        }
        return { handle: formatHandle(r.scope, r.key), score, updated_at: Number(r.updated_at ?? 0) }
      })
      .sort((a, b) => (b.score - a.score) || (b.updated_at - a.updated_at))
    return {
      scope_total_entries: scopeTotal,
      available_handles: ranked.slice(0, 5).map((r) => r.handle),
      available_scopes: []
    }
  }

  listIndex(params = {}) {
    assertPlainObject(params, 'ctx_index arguments')
    assertAllowedKeys(params, ['scope', 'limit', 'offset'], 'ctx_index')

    const scope = params.scope === undefined ? null : validateScope(params.scope)
    const limit = params.limit === undefined ? 50 : assertSafeIntegerRange(params.limit, 'limit', 1, 200)
    const offset =
      params.offset === undefined
        ? 0
        : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

    if (this.missingReadonlyDb || !this.#hasTable('entries')) {
      return {
        scope,
        count: 0,
        total_count: 0,
        offset,
        has_more: false,
        next_offset: null,
        truncated_by_budget: false,
        entries: []
      }
    }

    const agg = this.getAggregates(scope)

    const rows = scope
      ? this.db
          .prepare(
            `SELECT scope, key, title, summary, sections_json, char_count, author_bot, item_ref, created_at, updated_at
             FROM entries
             WHERE scope = ?
             ORDER BY updated_at DESC, key ASC
             LIMIT ? OFFSET ?`
          )
          .all(scope, limit, offset)
      : this.db
          .prepare(
            `SELECT scope, key, title, summary, sections_json, char_count, author_bot, item_ref, created_at, updated_at
             FROM entries
             ORDER BY updated_at DESC, scope ASC, key ASC
             LIMIT ? OFFSET ?`
          )
          .all(limit, offset)

    const entries = []
    let bytesUsed = 256
    let truncatedByBudget = false

    for (const row of rows) {
      const sectionCount = this.#countStoredSections(row)
      const handle = formatHandle(row.scope, row.key)
      const item = {
        handle,
        scope: row.scope,
        key: row.key,
        title: row.title,
        summary: row.summary,
        char_count: row.char_count,
        section_count: sectionCount,
        author_bot: row.author_bot ?? null,
        item_ref: row.item_ref ?? null,
        created_at: row.created_at,
        updated_at: row.updated_at,
        estimated_saved_chars: estimatePointerSavings(handle, row.summary, row.char_count)
      }
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
      if (entries.length > 0 && bytesUsed + itemBytes > MAX_TOOL_PAYLOAD_BYTES) {
        truncatedByBudget = true
        break
      }
      if (entries.length === 0 && bytesUsed + itemBytes > MAX_TOOL_PAYLOAD_BYTES) {
        item.summary = `${truncateUtf8ToBytes(item.summary, 4096)}...`
        truncatedByBudget = true
      }
      entries.push(item)
      bytesUsed += Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
    }

    const hasMore = offset + entries.length < agg.total_entries
    return {
      scope,
      count: entries.length,
      total_count: agg.total_entries,
      offset,
      has_more: hasMore,
      next_offset: hasMore ? offset + entries.length : null,
      truncated_by_budget: truncatedByBudget,
      entries
    }
  }

  getEntry(params) {
    assertPlainObject(params, 'ctx_get arguments')
    assertAllowedKeys(params, ['handle', 'section', 'offset', 'max_chars'], 'ctx_get')

    const { scope, key } = parseHandle(params.handle)
    const maxChars = clampMaxChars(params.max_chars)
    const relOffset =
      params.offset === undefined
        ? 0
        : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

    let sectionQuery = null
    if (params.section !== undefined) {
      if (typeof params.section === 'number') {
        if (!Number.isSafeInteger(params.section) || params.section < 1) {
          const msg = 'Field "section" number must be a positive integer >= 1.'
          throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
        }
        sectionQuery = { kind: 'index', value: params.section }
      } else if (typeof params.section === 'string') {
        if (codePointLength(params.section) > MAX_QUERY_CHARS) {
          const msg = `Field "section" exceeds max length of ${MAX_QUERY_CHARS} characters.`
          throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
        }
        const trimmed = params.section.trim()
        if (!trimmed) {
          const msg = 'Field "section" string must be non-empty.'
          throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
        }
        sectionQuery = { kind: 'heading', value: trimmed }
      } else {
        const msg = 'Field "section" must be a positive integer (>= 1) or a non-empty heading string.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
    }

    if (this.missingReadonlyDb || !this.#hasTable('entries')) {
      throw createStoreError('NOT_FOUND', `Entry not found: ${formatHandle(scope, key)}`, {
        error_code: 'NOT_FOUND',
        handle: formatHandle(scope, key),
        scope,
        scope_total_entries: 0,
        available_handles: [],
        available_scopes: []
      })
    }

    const row = this.db
      .prepare(
        `SELECT id, scope, key, title, summary, content, sections_json, char_count,
                author_bot, item_ref, created_at, updated_at
         FROM entries
         WHERE scope = ? AND key = ?`
      )
      .get(scope, key)

    if (!row) {
      const hints = this.#notFoundHints(scope, key)
      const hintText = hints.available_handles.length > 0
        ? ` Scope "${scope}" has ${hints.scope_total_entries} entries; try: ${hints.available_handles.join(', ')}`
        : hints.available_scopes.length > 0
          ? ` Scope "${scope}" has no entries; available scopes: ${hints.available_scopes.join(', ')}`
          : ''
      throw createStoreError('NOT_FOUND', `Entry not found: ${formatHandle(scope, key)}.${hintText}`, {
        error_code: 'NOT_FOUND',
        handle: formatHandle(scope, key),
        scope,
        ...hints
      })
    }

    const content = String(row.content || '')
    const sections = parseMarkdownSections(content)
    const handle = formatHandle(row.scope, row.key)
    const boundedSectionsToc = sections.slice(0, 20).map((s) => ({
      index: s.index,
      heading: truncateHeadingPreview(s.heading, 120)
    }))

    let targetStart = 0
    let targetEnd = content.length
    let selectedSection = null

    if (sectionQuery) {
      if (sectionQuery.kind === 'index') {
        const found = sections.find((s) => s.index === sectionQuery.value)
        if (!found) {
          throw createStoreError(
            'SECTION_NOT_FOUND',
            `Section ${sectionQuery.value} not found in ${handle} (valid range: 1..${sections.length}).`,
            {
              error_code: 'SECTION_NOT_FOUND',
              handle,
              section: sectionQuery.value,
              total_sections: sections.length,
              valid_section_range: `1..${sections.length}`,
              available_sections: boundedSectionsToc
            }
          )
        }
        selectedSection = found
      } else {
        const found = sections.find((s) => findCaseInsensitiveUtf16Index(String(s.heading || ''), sectionQuery.value) >= 0)
        if (!found) {
          throw createStoreError(
            'SECTION_NOT_FOUND',
            `Section matching "${sectionQuery.value}" not found in ${handle} (valid range: 1..${sections.length}).`,
            {
              error_code: 'SECTION_NOT_FOUND',
              handle,
              section: sectionQuery.value,
              total_sections: sections.length,
              valid_section_range: `1..${sections.length}`,
              available_sections: boundedSectionsToc
            }
          )
        }
        selectedSection = found
      }
      targetStart = selectedSection.start
      targetEnd = selectedSection.end
    }

    const sectionLength = targetEnd - targetStart
    let sliceStart = Math.min(targetEnd, targetStart + relOffset)
    if (
      sliceStart > targetStart &&
      sliceStart < targetEnd &&
      isLowSurrogate(content.charCodeAt(sliceStart)) &&
      isHighSurrogate(content.charCodeAt(sliceStart - 1))
    ) {
      sliceStart += 1
    }

    if (sliceStart < targetEnd) {
      const nextCodePoint = content.codePointAt(sliceStart)
      const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
      if (maxChars < minRequired) {
        throw createStoreError(
          'BUDGET_TOO_SMALL',
          `max_chars=${maxChars} is too small for the next Unicode code point at offset ${sliceStart - targetStart} (requires at least ${minRequired} UTF-16 code units)`,
          {
            error_code: 'BUDGET_TOO_SMALL',
            handle,
            offset: sliceStart - targetStart,
            requested_max_chars: maxChars,
            min_required_chars: minRequired
          }
        )
      }
    }

    const sliceEnd = Math.min(targetEnd, sliceStart + maxChars)
    let sliced = safeSliceRange(content, sliceStart, sliceEnd)

    // Ensure returned text + metadata fits safely inside MAX_TOOL_PAYLOAD_BYTES UTF-8.
    const maxTextBytes = 16 * 1024
    let truncatedByBytes = false
    if (Buffer.byteLength(sliced.text, 'utf8') > maxTextBytes) {
      const fitted = truncateUtf8ToBytes(sliced.text, maxTextBytes)
      sliced = { start: sliced.start, end: sliced.start + fitted.length, text: fitted }
      truncatedByBytes = true
    }

    const hasMore = sliced.end < targetEnd
    const nextOffset = hasMore ? sliced.end - targetStart : null
    const truncationNotice = hasMore
      ? truncatedByBytes
        ? `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; 16 KiB UTF-8 byte budget reached, max_chars=${maxChars}). Call ctx_get with offset=${nextOffset} to continue.`
        : `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; max_chars=${maxChars}). Call ctx_get with offset=${nextOffset} to continue.`
      : null

    const sectionView = capSectionsForResponse(sections, MAX_SECTIONS_RESPONSE_BYTES)
    const summaryPreview = truncateUtf8ToBytes(String(row.summary || ''), 2048)
    const selectedSectionPreview = selectedSection
      ? { ...selectedSection, heading: truncateHeadingPreview(selectedSection.heading) }
      : null

    return {
      handle,
      scope: row.scope,
      key: row.key,
      title: row.title,
      summary: summaryPreview,
      text: sliced.text,
      offset: sliced.start - targetStart,
      returned_chars: sliced.text.length,
      total_chars: row.char_count,
      section_chars: sectionLength,
      selected_section: selectedSectionPreview,
      truncated: hasMore,
      next_offset: nextOffset,
      truncation_notice: truncationNotice,
      byte_budget: maxTextBytes,
      truncated_by_bytes: truncatedByBytes,
      sections: sectionView.sections,
      total_sections: sectionView.total_sections,
      sections_truncated: sectionView.sections_truncated,
      author_bot: row.author_bot ?? null,
      item_ref: row.item_ref ?? null,
      updated_at: row.updated_at
    }
  }

  searchEntries(params) {
    assertPlainObject(params, 'ctx_search arguments')
    assertAllowedKeys(params, ['scope', 'query', 'limit', 'offset'], 'ctx_search')

    const query = assertNonEmptyString(params.query, 'query', MAX_QUERY_CHARS)
    const scope = params.scope === undefined ? null : validateScope(params.scope)
    const limit = params.limit === undefined ? 10 : assertSafeIntegerRange(params.limit, 'limit', 1, 50)
    const offset =
      params.offset === undefined
        ? 0
        : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

    if (this.missingReadonlyDb || !this.#hasTable('entries')) {
      return {
        query,
        scope,
        mode: 'empty',
        count: 0,
        total_count: 0,
        offset,
        has_more: false,
        next_offset: null,
        truncated_by_budget: false,
        hits: []
      }
    }

    const SCAN_CAP = 500
    const rawTokens = query.split(/\s+/).filter(Boolean)
    const uniqueTokens = []
    const seenTokLower = new Set()
    for (const tok of rawTokens) {
      const lower = tok.toLowerCase()
      if (seenTokLower.has(lower)) continue
      seenTokLower.add(lower)
      uniqueTokens.push(tok)
      if (uniqueTokens.length >= 12) break
    }

    // Extract exact ctx://scope/key handles present as full query or embedded tokens.
    const exactHandles = []
    const exactHandleSet = new Set()
    const recordHandleCandidate = (raw) => {
      const cleaned = raw.replace(/[),.;:!?\]}>"'`。，；：！？]+$/g, '')
      if (!cleaned.startsWith('ctx://')) return
      try {
        const parsed = parseHandle(cleaned)
        if (scope && parsed.scope !== scope) return
        const idKey = `${parsed.scope}\0${parsed.key}`
        if (!exactHandleSet.has(idKey)) {
          exactHandleSet.add(idKey)
          exactHandles.push(parsed)
        }
      } catch {
        // Ignore malformed ctx:// fragments.
      }
    }
    recordHandleCandidate(query)
    for (const tok of uniqueTokens) {
      if (tok.includes('ctx://')) {
        const matches = tok.match(/ctx:\/\/[^\s"'`<>()[\]{}]+/g) ?? []
        for (const m of matches) recordHandleCandidate(m)
      }
    }

    const exactHandleRows = []
    if (exactHandles.length > 0) {
      const stmt = this.db.prepare(
        `SELECT scope, key, title, summary, content, char_count, updated_at
         FROM entries
         WHERE scope = ? AND key = ?`
      )
      for (const h of exactHandles) {
        const found = stmt.get(h.scope, h.key)
        if (found) exactHandleRows.push(found)
      }
    }

    let ftsRows = []
    const ftsQuery = escapeFtsQuery(query)
    if (ftsQuery && this.#hasTable('entries_fts')) {
      try {
        ftsRows = scope
          ? this.db
              .prepare(
                `SELECT e.scope, e.key, e.title, e.summary, e.content, e.char_count, e.updated_at
                 FROM entries_fts f
                 JOIN entries e ON e.id = f.entry_id
                 WHERE entries_fts MATCH ? AND e.scope = ?
                 ORDER BY bm25(entries_fts), e.updated_at DESC
                 LIMIT ?`
              )
              .all(ftsQuery, scope, SCAN_CAP)
          : this.db
              .prepare(
                `SELECT e.scope, e.key, e.title, e.summary, e.content, e.char_count, e.updated_at
                 FROM entries_fts f
                 JOIN entries e ON e.id = f.entry_id
                 WHERE entries_fts MATCH ?
                 ORDER BY bm25(entries_fts), e.updated_at DESC
                 LIMIT ?`
              )
              .all(ftsQuery, SCAN_CAP)
      } catch {
        ftsRows = []
      }
    }

    // Bounded multi-word AND literal fallback: covers CJK multi-word, English substrings,
    // hyphenated/plural tokens, and ctx:// handle references without any SQLite schema migration.
    const whereClauses = []
    const sqlParams = []
    if (scope) {
      whereClauses.push('scope = ?')
      sqlParams.push(scope)
    }
    for (const tok of uniqueTokens) {
      const likeArg = `%${escapeLikePattern(tok)}%`
      let parsedTokHandle = null
      if (tok.startsWith('ctx://')) {
        try {
          parsedTokHandle = parseHandle(tok.replace(/[),.;:!?\]}>"'`。，；：！？]+$/g, ''))
        } catch {
          parsedTokHandle = null
        }
      }
      if (parsedTokHandle) {
        whereClauses.push(
          `( (scope = ? AND key = ?) OR title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' )`
        )
        sqlParams.push(parsedTokHandle.scope, parsedTokHandle.key, likeArg, likeArg, likeArg)
      } else if (scope) {
        whereClauses.push(
          `( title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\' )`
        )
        sqlParams.push(likeArg, likeArg, likeArg, likeArg)
      } else {
        whereClauses.push(
          `( title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR key LIKE ? ESCAPE '\\' OR scope LIKE ? ESCAPE '\\' )`
        )
        sqlParams.push(likeArg, likeArg, likeArg, likeArg, likeArg)
      }
    }

    const firstTokenLike = `%${escapeLikePattern(uniqueTokens[0] ?? query)}%`
    const literalRows = this.db
      .prepare(
        `SELECT scope, key, title, summary, content, char_count, updated_at
         FROM entries
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY
           CASE
             WHEN title LIKE ? ESCAPE '\\' THEN 2
             WHEN summary LIKE ? ESCAPE '\\' THEN 1
             ELSE 0
           END DESC,
           updated_at DESC
         LIMIT ?`
      )
      .all(...sqlParams, firstTokenLike, firstTokenLike, SCAN_CAP)

    const mergedMap = new Map()
    const addCandidate = (row, sourceKind, ftsIdx = -1) => {
      const idKey = `${row.scope}\0${row.key}`
      const existing = mergedMap.get(idKey)
      if (!existing) {
        mergedMap.set(idKey, {
          row,
          fromExactHandle: sourceKind === 'exact',
          fromLiteral: sourceKind === 'literal',
          fromFts: sourceKind === 'fts5',
          ftsIdx
        })
      } else {
        if (sourceKind === 'exact') existing.fromExactHandle = true
        if (sourceKind === 'literal') existing.fromLiteral = true
        if (sourceKind === 'fts5') {
          existing.fromFts = true
          if (existing.ftsIdx < 0 || ftsIdx < existing.ftsIdx) existing.ftsIdx = ftsIdx
        }
      }
    }

    for (const row of exactHandleRows) addCandidate(row, 'exact')
    for (const row of literalRows) addCandidate(row, 'literal')
    for (let i = 0; i < ftsRows.length; i += 1) addCandidate(ftsRows[i], 'fts5', i)

    const queryLower = query.toLowerCase()
    const tokenLowers = uniqueTokens.map((t) => t.toLowerCase())

    const ranked = Array.from(mergedMap.values()).map((cand) => {
      const { row } = cand
      const handle = formatHandle(row.scope, row.key)
      const handleLower = handle.toLowerCase()
      const titleLower = String(row.title || '').toLowerCase()
      const keyLower = String(row.key || '').toLowerCase()
      const summaryLower = String(row.summary || '').toLowerCase()
      const idKey = `${row.scope}\0${row.key}`

      let score = 0
      if (handleLower === queryLower) {
        score += 10000
      } else if (exactHandleSet.has(idKey)) {
        score += 9000
      }

      if (titleLower.includes(queryLower)) {
        score += 2000
      } else {
        let titleHits = 0
        for (const t of tokenLowers) {
          if (titleLower.includes(t)) titleHits += 1
        }
        if (titleHits === tokenLowers.length && tokenLowers.length > 0) score += 1500
        else if (titleHits > 0) score += Math.round((titleHits / tokenLowers.length) * 400)
      }

      if (keyLower.includes(queryLower)) {
        score += 1200
      }

      if (summaryLower.includes(queryLower)) {
        score += 800
      } else {
        let summaryHits = 0
        for (const t of tokenLowers) {
          if (summaryLower.includes(t)) summaryHits += 1
        }
        if (summaryHits === tokenLowers.length && tokenLowers.length > 0) score += 600
        else if (summaryHits > 0) score += Math.round((summaryHits / tokenLowers.length) * 200)
      }

      if (cand.fromLiteral) {
        score += 250
      }
      if (cand.fromFts) {
        score += 100 + Math.max(0, 100 - cand.ftsIdx)
      }

      return { ...cand, score }
    })

    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (b.row.updated_at !== a.row.updated_at) return b.row.updated_at - a.row.updated_at
      return a.row.scope.localeCompare(b.row.scope) || a.row.key.localeCompare(b.row.key)
    })

    const hasLiteralAny = literalRows.length > 0 || exactHandleRows.length > 0
    const mode =
      hasLiteralAny && ftsRows.length > 0
        ? 'hybrid'
        : hasLiteralAny
          ? 'literal'
          : ftsRows.length > 0
            ? 'fts5'
            : 'empty'

    const pageCandidates = ranked.slice(offset, offset + limit)
    const hits = []
    let bytesUsed = 256
    let truncatedByBudget = false

    for (const { row } of pageCandidates) {
      const { matchedSection, snippet } = buildSnippet(row, query)
      const hit = {
        handle: formatHandle(row.scope, row.key),
        scope: row.scope,
        key: row.key,
        title: row.title,
        matched_section: matchedSection,
        snippet,
        char_count: row.char_count,
        updated_at: row.updated_at
      }
      const hitBytes = Buffer.byteLength(JSON.stringify(hit), 'utf8') + 1
      if (hits.length > 0 && bytesUsed + hitBytes > MAX_TOOL_PAYLOAD_BYTES) {
        truncatedByBudget = true
        break
      }
      hits.push(hit)
      bytesUsed += hitBytes
    }

    const totalCount = ranked.length
    const hasMore = offset + hits.length < totalCount
    return {
      query,
      scope,
      mode,
      count: hits.length,
      total_count: totalCount,
      offset,
      has_more: hasMore,
      next_offset: hasMore ? offset + hits.length : null,
      truncated_by_budget: truncatedByBudget,
      hits
    }
  }

  getSsot(scopeOrParams) {
    let scopeParam
    let listOffset = 0
    let listLimit = MAX_SSOT_LIST_ITEMS
    let explicitOffset = false

    if (isPlainObject(scopeOrParams)) {
      assertAllowedKeys(scopeOrParams, ['scope', 'list_offset', 'list_limit'], 'ctx_ssot_get')
      scopeParam = scopeOrParams.scope
      if (scopeOrParams.list_offset !== undefined) {
        listOffset = assertSafeIntegerRange(scopeOrParams.list_offset, 'list_offset', 0, Number.MAX_SAFE_INTEGER)
        explicitOffset = true
      }
      if (scopeOrParams.list_limit !== undefined) {
        listLimit = assertSafeIntegerRange(scopeOrParams.list_limit, 'list_limit', 1, MAX_SSOT_LIST_ITEMS)
      }
    } else {
      scopeParam = scopeOrParams
    }
    const scope = validateScope(scopeParam)

    if (this.missingReadonlyDb || !this.#hasTable('ssot')) {
      return capSsotForResponse(
        {
          scope,
          exists: false,
          version: 0,
          goal: '',
          decisions: [],
          constraints: [],
          open_questions: [],
          updated_at: 0
        },
        listOffset,
        listLimit,
        18 * 1024,
        explicitOffset
      )
    }
    const row = this.db
      .prepare(
        `SELECT scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version
         FROM ssot
         WHERE scope = ?`
      )
      .get(scope)

    if (!row) {
      return capSsotForResponse(
        {
          scope,
          exists: false,
          version: 0,
          goal: '',
          decisions: [],
          constraints: [],
          open_questions: [],
          updated_at: 0
        },
        listOffset,
        listLimit,
        18 * 1024,
        explicitOffset
      )
    }

    return capSsotForResponse(
      {
        scope: row.scope,
        exists: true,
        version: row.version,
        goal: row.goal,
        decisions: parseJsonArray(row.decisions_json),
        constraints: parseJsonArray(row.constraints_json),
        open_questions: parseJsonArray(row.open_questions_json),
        updated_at: row.updated_at
      },
      listOffset,
      listLimit,
      18 * 1024,
      explicitOffset
    )
  }

  listSsots() {
    if (this.missingReadonlyDb || !this.#hasTable('ssot')) {
      return []
    }
    const rows = this.db
      .prepare(
        `SELECT scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version
         FROM ssot
         ORDER BY updated_at DESC`
      )
      .all()

    return rows.map((row) => ({
      scope: row.scope,
      exists: true,
      version: row.version,
      goal: row.goal,
      decisions: parseJsonArray(row.decisions_json),
      constraints: parseJsonArray(row.constraints_json),
      open_questions: parseJsonArray(row.open_questions_json),
      updated_at: row.updated_at
    }))
  }

  listScopes() {
    if (this.missingReadonlyDb) return []
    const scopeSet = new Set()
    if (this.#hasTable('entries')) {
      for (const row of this.db.prepare('SELECT DISTINCT scope FROM entries').all()) {
        scopeSet.add(row.scope)
      }
    }
    if (this.#hasTable('ssot')) {
      for (const row of this.db.prepare('SELECT DISTINCT scope FROM ssot').all()) {
        scopeSet.add(row.scope)
      }
    }
    return Array.from(scopeSet).sort()
  }

  patchSsot(params) {
    this.#assertWritable()
    assertPlainObject(params, 'ctx_ssot_patch arguments')
    assertAllowedKeys(
      params,
      [
        'scope',
        'expected_version',
        'goal',
        'add_decisions',
        'remove_decisions',
        'add_constraints',
        'remove_constraints',
        'add_open_questions',
        'remove_open_questions'
      ],
      'ctx_ssot_patch'
    )

    const scope = validateScope(params.scope)
    if (params.expected_version === undefined || params.expected_version === null) {
      const msg = 'Field "expected_version" is required and must be a non-negative integer (use 0 when creating a new SSOT).'
      throw createStoreError('INVALID_PARAMS', msg, { field: 'expected_version', safeMessage: msg })
    }
    const expectedVersion = assertSafeIntegerRange(
      params.expected_version,
      'expected_version',
      0,
      Number.MAX_SAFE_INTEGER
    )

    let nextGoalParam
    if (params.goal !== undefined) {
      if (typeof params.goal !== 'string') {
        const msg = 'Field "goal" must be a string.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'goal', safeMessage: msg })
      }
      if (codePointLength(params.goal) > MAX_SSOT_GOAL_CHARS) {
        const msg = `Field "goal" exceeds max length of ${MAX_SSOT_GOAL_CHARS} characters.`
        throw createStoreError('INVALID_PARAMS', msg, { field: 'goal', safeMessage: msg })
      }
      nextGoalParam = params.goal
    }

    const addDecisions = assertStringArray(params.add_decisions, 'add_decisions', MAX_SSOT_ITEM_CHARS, MAX_SSOT_LIST_ITEMS)
    // Allow removing legacy oversized items (> MAX_SSOT_ITEM_CHARS) so historical SSOTs can always be cleaned up.
    const removeDecisions = assertStringArray(params.remove_decisions, 'remove_decisions', MAX_CONTENT_CHARS, MAX_SSOT_LIST_ITEMS)
    const addConstraints = assertStringArray(params.add_constraints, 'add_constraints', MAX_SSOT_ITEM_CHARS, MAX_SSOT_LIST_ITEMS)
    const removeConstraints = assertStringArray(params.remove_constraints, 'remove_constraints', MAX_CONTENT_CHARS, MAX_SSOT_LIST_ITEMS)
    const addOpenQuestions = assertStringArray(params.add_open_questions, 'add_open_questions', MAX_SSOT_ITEM_CHARS, MAX_SSOT_LIST_ITEMS)
    const removeOpenQuestions = assertStringArray(params.remove_open_questions, 'remove_open_questions', MAX_CONTENT_CHARS, MAX_SSOT_LIST_ITEMS)

    const applyListPatch = (current, toAdd, toRemove, fieldName) => {
      const removeSet = new Set(toRemove ?? [])
      const next = current.filter((item) => !removeSet.has(item))
      const seen = new Set(next)
      if (toAdd) {
        for (const val of toAdd) {
          if (!seen.has(val)) {
            seen.add(val)
            next.push(val)
          }
        }
      }
      // Allow legacy oversized SSOT lists (>100 items) to stay same size or shrink monotonically so they can be cleaned up.
      const limit = current.length > MAX_SSOT_LIST_ITEMS ? current.length : MAX_SSOT_LIST_ITEMS
      if (next.length > limit) {
        const msg = `SSOT "${fieldName}" exceeds max item count of ${MAX_SSOT_LIST_ITEMS}.`
        throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
      }
      return next
    }

    return runWithBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const existing = this.db
          .prepare(
            `SELECT scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version
             FROM ssot
             WHERE scope = ?`
          )
          .get(scope)

        const currentVersion = existing ? existing.version : 0
        if (currentVersion !== expectedVersion) {
          throw createStoreError(
            'VERSION_CONFLICT',
            `SSOT version conflict for scope "${scope}": expected version ${expectedVersion}, but current version is ${currentVersion}`,
            {
              error_code: 'VERSION_CONFLICT',
              scope,
              expected_version: expectedVersion,
              current_version: currentVersion
            }
          )
        }

        const goal = nextGoalParam !== undefined ? nextGoalParam : existing ? existing.goal : ''
        const decisions = applyListPatch(
          existing ? parseJsonArray(existing.decisions_json) : [],
          addDecisions,
          removeDecisions,
          'decisions'
        )
        const constraints = applyListPatch(
          existing ? parseJsonArray(existing.constraints_json) : [],
          addConstraints,
          removeConstraints,
          'constraints'
        )
        const openQuestions = applyListPatch(
          existing ? parseJsonArray(existing.open_questions_json) : [],
          addOpenQuestions,
          removeOpenQuestions,
          'open_questions'
        )

        const nextVersion = currentVersion + 1
        const now = Date.now()

        if (existing) {
          this.db
            .prepare(
              `UPDATE ssot
               SET goal = ?, decisions_json = ?, constraints_json = ?, open_questions_json = ?,
                   updated_at = ?, version = ?
               WHERE scope = ?`
            )
            .run(
              goal,
              JSON.stringify(decisions),
              JSON.stringify(constraints),
              JSON.stringify(openQuestions),
              now,
              nextVersion,
              scope
            )
        } else {
          this.db
            .prepare(
              `INSERT INTO ssot (
                 scope, goal, decisions_json, constraints_json, open_questions_json, updated_at, version
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              scope,
              goal,
              JSON.stringify(decisions),
              JSON.stringify(constraints),
              JSON.stringify(openQuestions),
              now,
              nextVersion
            )
        }

        this.db.exec('COMMIT')

        // Fixed-size compact write confirmation (independent of legacy long goal or large lists).
        return {
          scope,
          exists: true,
          version: nextVersion,
          updated_at: now,
          goal_chars: goal.length,
          ...(!goal.trim() && { metadata_warnings: ['SSOT_GOAL_MISSING'] }),
          decision_count: decisions.length,
          constraint_count: constraints.length,
          open_question_count: openQuestions.length
        }
      } catch (err) {
        this.#safeRollback()
        throw err
      }
    })
  }
}

export function openStore(options = {}) {
  return new ContextHubStore(options)
}
