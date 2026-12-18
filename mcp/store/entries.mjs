// Context entry CRUD, index listing, and budgeted section/document reads.
import crypto from 'node:crypto'
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_AUTHOR_CHARS,
  MAX_CONTENT_CHARS,
  MAX_ITEM_REF_CHARS,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SCOPE_CHARS,
  MAX_SECTION_HEADING_PREVIEW_CHARS,
  MAX_SECTIONS_IN_RESPONSE,
  MAX_SECTIONS_RESPONSE_BYTES,
  MAX_SNIPPET_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOOL_PAYLOAD_BYTES,
  runWithBusyRetry
} from './constants.mjs'
import {
  assertAllowedKeys,
  assertNonEmptyString,
  assertOptionalNonEmptyString,
  assertPlainObject,
  assertSafeIntegerRange,
  assertWritableStore,
  codePointLength,
  createStoreError,
  formatHandle,
  hasStoreTable,
  parseHandle,
  safeRollbackDb,
  validateScope
} from './errors.mjs'
import {
  capSectionsForResponse,
  clampMaxChars,
  estimatePointerSavings,
  findCaseInsensitiveUtf16Index,
  isHighSurrogate,
  isLowSurrogate,
  parseMarkdownSections,
  safeSliceRange,
  safeTruncate,
  truncateHeadingPreview,
  truncateUtf8ToBytes
} from './text.mjs'

export function putEntry(store, params) {
  assertWritableStore(store)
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
    store.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = store.db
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
        store.db
          .prepare(
            `UPDATE entries
             SET title = ?, summary = ?, content = ?, sections_json = ?, char_count = ?,
                 author_bot = ?, item_ref = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(title, summary, content, sectionsJson, charCount, authorBot, itemRef, now, id)
        store.db.prepare('DELETE FROM entries_fts WHERE entry_id = ?').run(id)
      } else {
        store.db
          .prepare(
            `INSERT INTO entries (
               id, scope, key, title, summary, content, sections_json, char_count,
               author_bot, item_ref, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(id, scope, key, title, summary, content, sectionsJson, charCount, authorBot, itemRef, createdAt, now)
      }

      store.db
        .prepare(
          `INSERT INTO entries_fts (entry_id, scope, key, title, summary, content)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, scope, key, title, summary, content)

      store.db.exec('COMMIT')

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
      safeRollbackDb(store.db)
      throw err
    }
  })
}

export function deleteEntry(store, handle) {
  assertWritableStore(store)
  const { scope, key } = parseHandle(handle)
  return runWithBusyRetry(() => {
    store.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = store.db.prepare('SELECT id FROM entries WHERE scope = ? AND key = ?').get(scope, key)
      if (!existing) {
        store.db.exec('COMMIT')
        return { deleted: false, handle: formatHandle(scope, key) }
      }
      store.db.prepare('DELETE FROM entries WHERE id = ?').run(existing.id)
      store.db.prepare('DELETE FROM entries_fts WHERE entry_id = ?').run(existing.id)
      store.db.exec('COMMIT')
      return { deleted: true, handle: formatHandle(scope, key) }
    } catch (err) {
      safeRollbackDb(store.db)
      throw err
    }
  })
}

/**
 * Exact full-DB (or per-scope) aggregates using consistent JS UTF-16 length units.
 */
export function getAggregates(store, scope = null) {
  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) {
    return { total_entries: 0, missing_authors: 0, total_chars: 0, total_estimated_saved_chars: 0 }
  }
  const rows = scope
    ? store.db.prepare('SELECT scope, key, summary, char_count, author_bot FROM entries WHERE scope = ?').all(scope)
    : store.db.prepare('SELECT scope, key, summary, char_count, author_bot FROM entries').all()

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

export function hasEntryInScope(store, scope, exactKeys) {
  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) return false
  if (!scope || !Array.isArray(exactKeys) || exactKeys.length === 0) return false
  const cleaned = exactKeys.map((c) => String(c)).filter(Boolean)
  if (cleaned.length === 0) return false
  const placeholders = cleaned.map(() => '?').join(', ')
  const row = store.db
    .prepare(
      `SELECT 1 AS found
       FROM entries
       WHERE scope = ? AND key IN (${placeholders})
       LIMIT 1`
    )
    .get(scope, ...cleaned)
  return Boolean(row?.found)
}

function countStoredSections(store, row) {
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
  const contentRow = store.db
    .prepare('SELECT content FROM entries WHERE scope = ? AND key = ?')
    .get(row.scope, row.key)
  return parseMarkdownSections(String(contentRow?.content || '')).length
}

function notFoundHints(store, scope, key) {
  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) {
    return { scope_total_entries: 0, available_handles: [], available_scopes: [] }
  }
  const countRow = store.db
    .prepare('SELECT COUNT(*) AS n FROM entries WHERE scope = ?')
    .get(scope)
  const scopeTotal = Number(countRow?.n ?? 0)
  if (scopeTotal === 0) {
    const scopes = store.db
      .prepare('SELECT DISTINCT scope FROM entries ORDER BY scope ASC LIMIT 5')
      .all()
      .map((r) => String(r.scope))
    return { scope_total_entries: 0, available_handles: [], available_scopes: scopes }
  }
  const rows = store.db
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

export function listIndex(store, params = {}) {
  assertPlainObject(params, 'ctx_index arguments')
  assertAllowedKeys(params, ['scope', 'limit', 'offset'], 'ctx_index')

  const scope = params.scope === undefined ? null : validateScope(params.scope)
  const limit = params.limit === undefined ? 50 : assertSafeIntegerRange(params.limit, 'limit', 1, 200)
  const offset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) {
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

  const agg = getAggregates(store, scope)

  const rows = scope
    ? store.db
        .prepare(
          `SELECT scope, key, title, summary, sections_json, char_count, author_bot, item_ref, created_at, updated_at
           FROM entries
           WHERE scope = ?
           ORDER BY updated_at DESC, key ASC
           LIMIT ? OFFSET ?`
        )
        .all(scope, limit, offset)
    : store.db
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
    const sectionCount = countStoredSections(store, row)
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

const SMART_TOC_THRESHOLD_CHARS = 8192
const SMART_TOC_PREVIEW_CHARS = 4096

export function getEntry(store, params) {
  assertPlainObject(params, 'ctx_get arguments')
  assertAllowedKeys(params, ['handle', 'section', 'offset', 'max_chars', 'full'], 'ctx_get')

  const { scope, key } = parseHandle(params.handle)
  if (params.full !== undefined && typeof params.full !== 'boolean') {
    const msg = 'Field "full" must be a boolean.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'full', safeMessage: msg })
  }
  const fullRequested = params.full === true
  const maxChars =
    params.max_chars !== undefined
      ? clampMaxChars(params.max_chars)
      : fullRequested
        ? HARD_MAX_CHARS
        : DEFAULT_MAX_CHARS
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

  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) {
    throw createStoreError('NOT_FOUND', `Entry not found: ${formatHandle(scope, key)}`, {
      error_code: 'NOT_FOUND',
      handle: formatHandle(scope, key),
      scope,
      scope_total_entries: 0,
      available_handles: [],
      available_scopes: []
    })
  }

  const row = store.db
    .prepare(
      `SELECT id, scope, key, title, summary, content, sections_json, char_count,
              author_bot, item_ref, created_at, updated_at
       FROM entries
       WHERE scope = ? AND key = ?`
    )
    .get(scope, key)

  if (!row) {
    const hints = notFoundHints(store, scope, key)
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

  const isSmartTocPreview =
    params.section === undefined &&
    params.offset === undefined &&
    params.max_chars === undefined &&
    !fullRequested &&
    content.length > SMART_TOC_THRESHOLD_CHARS
  const effectiveMaxChars = isSmartTocPreview ? SMART_TOC_PREVIEW_CHARS : maxChars

  if (sliceStart < targetEnd) {
    const nextCodePoint = content.codePointAt(sliceStart)
    const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
    if (effectiveMaxChars < minRequired) {
      throw createStoreError(
        'BUDGET_TOO_SMALL',
        `max_chars=${effectiveMaxChars} is too small for the next Unicode code point at offset ${sliceStart - targetStart} (requires at least ${minRequired} UTF-16 code units)`,
        {
          error_code: 'BUDGET_TOO_SMALL',
          handle,
          offset: sliceStart - targetStart,
          requested_max_chars: effectiveMaxChars,
          min_required_chars: minRequired
        }
      )
    }
  }

  const sliceEnd = Math.min(targetEnd, sliceStart + effectiveMaxChars)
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
    ? isSmartTocPreview
      ? `Smart TOC preview (${sliced.text.length} of ${sectionLength} chars shown; document > ${SMART_TOC_THRESHOLD_CHARS} chars). Read sections[] and call ctx_get with section=<index|heading>, offset=${nextOffset}, or full=true.`
      : truncatedByBytes
        ? `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; 16 KiB UTF-8 byte budget reached, max_chars=${effectiveMaxChars}). Call ctx_get with offset=${nextOffset} to continue.`
        : `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; max_chars=${effectiveMaxChars}). Call ctx_get with offset=${nextOffset} to continue.`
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
    ...(isSmartTocPreview ? { smart_toc_preview: true } : {}),
    sections: sectionView.sections,
    total_sections: sectionView.total_sections,
    sections_truncated: sectionView.sections_truncated,
    author_bot: row.author_bot ?? null,
    item_ref: row.item_ref ?? null,
    updated_at: row.updated_at
  }
}
