// Hybrid FTS5 + substring/CJK/handle search over Context Hub entries.
import {
  MAX_QUERY_CHARS,
  MAX_TOOL_PAYLOAD_BYTES
} from './constants.mjs'
import {
  assertAllowedKeys,
  assertNonEmptyString,
  assertPlainObject,
  assertSafeIntegerRange,
  formatHandle,
  hasStoreTable,
  parseHandle,
  validateScope
} from './errors.mjs'
import {
  buildSnippet,
  escapeFtsQuery,
  escapeLikePattern,
  stripCombiningMarks
} from './text.mjs'

export function searchEntries(store, params) {
  assertPlainObject(params, 'ctx_search arguments')
  assertAllowedKeys(params, ['scope', 'query', 'limit', 'offset'], 'ctx_search')

  const query = assertNonEmptyString(params.query, 'query', MAX_QUERY_CHARS)
  const scope = params.scope === undefined ? null : validateScope(params.scope)
  const limit = params.limit === undefined ? 10 : assertSafeIntegerRange(params.limit, 'limit', 1, 50)
  const offset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'entries')) {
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
    const stmt = store.db.prepare(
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
  if (ftsQuery && hasStoreTable(store.db, 'entries_fts')) {
    try {
      ftsRows = scope
        ? store.db
            .prepare(
              `SELECT e.scope, e.key, e.title, e.summary, e.content, e.char_count, e.updated_at
               FROM entries_fts f
               JOIN entries e ON e.id = f.entry_id
               WHERE entries_fts MATCH ? AND e.scope = ?
               ORDER BY bm25(entries_fts), e.updated_at DESC
               LIMIT ?`
            )
            .all(ftsQuery, scope, SCAN_CAP)
        : store.db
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
  const literalRows = store.db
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
