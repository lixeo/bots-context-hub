// Scope SSOT state reads, tail-first budgeting, optimistic locking, and patching.
import {
  MAX_CONTENT_CHARS,
  MAX_SSOT_GOAL_CHARS,
  MAX_SSOT_ITEM_CHARS,
  MAX_SSOT_LIST_ITEMS,
  runWithBusyRetry
} from './constants.mjs'
import {
  assertAllowedKeys,
  assertNonEmptyString,
  assertPlainObject,
  assertSafeIntegerRange,
  assertStringArray,
  assertWritableStore,
  codePointLength,
  createStoreError,
  hasStoreTable,
  isPlainObject,
  safeRollbackDb,
  validateScope
} from './errors.mjs'
import { parseJsonArray } from './text.mjs'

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

export function getSsot(store, scopeOrParams) {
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

  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'ssot')) {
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
  const row = store.db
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

export function listSsots(store) {
  if (store.missingReadonlyDb || !hasStoreTable(store.db, 'ssot')) {
    return []
  }
  const rows = store.db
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

export function listScopes(store) {
  if (store.missingReadonlyDb) return []
  const scopeSet = new Set()
  if (hasStoreTable(store.db, 'entries')) {
    for (const row of store.db.prepare('SELECT DISTINCT scope FROM entries').all()) {
      scopeSet.add(row.scope)
    }
  }
  if (hasStoreTable(store.db, 'ssot')) {
    for (const row of store.db.prepare('SELECT DISTINCT scope FROM ssot').all()) {
      scopeSet.add(row.scope)
    }
  }
  return Array.from(scopeSet).sort()
}

export function patchSsot(store, params) {
  assertWritableStore(store)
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
    store.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = store.db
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
        store.db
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
        store.db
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

      store.db.exec('COMMIT')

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
      safeRollbackDb(store.db)
      throw err
    }
  })
}
