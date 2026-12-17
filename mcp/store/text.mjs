// Markdown section parsing, surrogate-safe UTF-8/UTF-16 slicing, snippets, and search matchers.
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_SECTION_HEADING_PREVIEW_CHARS,
  MAX_SECTIONS_IN_RESPONSE,
  MAX_SECTIONS_RESPONSE_BYTES,
  MAX_SNIPPET_CHARS
} from './constants.mjs'
import { assertSafeIntegerRange, createStoreError } from './errors.mjs'

export function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

export function isLowSurrogate(code) {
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

export function truncateUtf8ToBytes(text, maxBytes) {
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

export function escapeFtsQuery(rawQuery) {
  const cleaned = String(rawQuery || '').trim()
  if (!cleaned) return ''
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length === 0) return ''
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' ')
}

export function escapeLikePattern(raw) {
  return String(raw).replace(/[\\%_]/g, '\\$&')
}

export function escapeRegExp(raw) {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function stripCombiningMarks(str) {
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

export function createContentMatcher(haystack) {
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

export function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function truncateHeadingPreview(heading, maxChars = MAX_SECTION_HEADING_PREVIEW_CHARS) {
  const str = String(heading ?? '')
  if (str.length <= maxChars) return str
  return `${safeTruncate(str, maxChars - 3)}...`
}

export function buildCollapsedFallbackSnippet(summaryText, content, maxChars) {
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

export function buildSnippet(row, query) {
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

export function capSectionsForResponse(sections, maxBytes = MAX_SECTIONS_RESPONSE_BYTES) {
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

export function estimatePointerSavings(handle, summary, charCount) {
  const pointerCost = handle.length + String(summary || '').length + 32
  return Math.max(0, charCount - pointerCost)
}
