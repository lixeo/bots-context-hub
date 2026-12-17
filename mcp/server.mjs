#!/usr/bin/env node
import { callReadTool } from './read-tools.mjs'
import fs from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  codePointLength,
  createStoreError,
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_AUTHOR_CHARS,
  MAX_CONTENT_CHARS,
  MAX_ITEM_REF_CHARS,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SCOPE_CHARS,
  MAX_SSOT_GOAL_CHARS,
  MAX_SSOT_ITEM_CHARS,
  MAX_SSOT_LIST_ITEMS,
  MAX_SUMMARY_CHARS,
  MAX_TITLE_CHARS,
  openStore,
  parseHandle,
  safeSliceRange
} from './store.mjs'

import {
  MAX_REFERENCE_PATH_CHARS,
  SKILL_CATEGORIES,
  SKILL_ID_RE,
  validateReferencePathInput
} from './skills-store.mjs'

export const SERVER_INFO = {
  name: 'bots-context-hub',
  version: '0.5.0'
}

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05']
export const LATEST_PROTOCOL_VERSION = '2025-06-18'

export const MAX_HEADER_BYTES = 4096
export const MAX_FRAME_BYTES = 2 * 1024 * 1024
export const MAX_BUFFER_BYTES = 4 * 1024 * 1024
export const MAX_RESPONSE_FRAME_BYTES = 64 * 1024
export const MAX_REQUEST_ID_BYTES = 256
export const MAX_BATCH_SIZE = 16

const MUTATING_TOOLS = new Set(['ctx_put', 'ctx_ssot_patch'])
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export const TOOLS = [
  {
    name: 'ctx_put',
    description:
      'Store or update a shared context document in SQLite and return a compact ctx://<scope>/<key> receipt, section table of contents, and estimated saved chars. Supply author_bot for attribution. Omission preserves an existing author.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Logical scope / project / group namespace (no "/").' },
        key: { type: 'string', minLength: 1, maxLength: MAX_KEY_CHARS, description: 'Unique document key within the scope.' },
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS, description: 'Human-readable document title.' },
        summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY_CHARS, description: 'Concise summary returned in ctx_index.' },
        content: { type: 'string', maxLength: MAX_CONTENT_CHARS, description: 'Full Markdown or plain-text document content.' },
        author_bot: { type: 'string', minLength: 1, maxLength: MAX_AUTHOR_CHARS, description: 'Optional bot identifier that authored the entry.' },
        item_ref: { type: 'string', minLength: 1, maxLength: MAX_ITEM_REF_CHARS, description: 'Optional item or ticket reference (e.g., Item 26).' }
      },
      required: ['scope', 'key', 'title', 'summary', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_index',
    description:
      'List stored context entry handles, titles, summaries, char counts, section counts, authors, and timestamps without returning full document content.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Optional scope filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum number of entries to return (default 50).' },
        offset: { type: 'integer', minimum: 0, description: 'Optional pagination offset (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ctx_get',
    description:
      'Fetch content from a ctx://<scope>/<key> handle by 1-based section integer, heading keyword string, or character offset with hard output budget truncation (max 16 KiB UTF-8 bytes per call; ~5,400 pure CJK / ~10,700 mixed Chinese-Markdown chars).',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', minLength: 1, description: 'Document handle in ctx://<scope>/<key> format.' },
        section: {
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', minLength: 1 }],
          description: 'Optional 1-based section integer or heading keyword string (strings are always matched against heading text).'
        },
        offset: { type: 'integer', minimum: 0, description: 'Optional UTF-16 character offset within the document or selected section.' },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, hard cap ${HARD_MAX_CHARS}; also capped at 16 KiB UTF-8 bytes, ~5,400 pure CJK / ~10,700 mixed Chinese-Markdown chars).`
        }
      },
      required: ['handle'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_search',
    description:
      'Search across stored context documents (FTS5 + multi-word AND literal CJK/substring/handle search with exact-handle and relevance priority and pagination), returning handles, section hints, and <= 400 char snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Optional scope filter.' },
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS, description: 'Search query (supports Chinese multi-word, English substrings, punctuation, slashes, ctx:// handles).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum hits to return (default 10).' },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Optional pagination offset (default 0).' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_get',
    description: 'Read the Single Source of Truth (SSOT) record for a scope (version, goal, decisions, constraints, open_questions, per-list pagination metadata, updated_at). Default view prioritizes latest entries.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope name.' },
        list_offset: { type: 'integer', minimum: 0, description: 'Optional forward list slice offset for paginating large SSOT arrays.' },
        list_limit: { type: 'integer', minimum: 1, maximum: MAX_SSOT_LIST_ITEMS, description: 'Optional list slice limit.' }
      },
      required: ['scope'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_patch',
    description:
      'Update a scope SSOT with mandatory optimistic locking (expected_version required; use 0 for initial creation) and return a compact fixed-size confirmation. Set goal on creation.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope name.' },
        expected_version: {
          type: 'integer',
          minimum: 0,
          description: 'Required expected current version for optimistic lock check (pass 0 when creating a new SSOT).'
        },
        goal: { type: 'string', maxLength: MAX_SSOT_GOAL_CHARS, description: 'Replace the current goal text.' },
        add_decisions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_decisions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } },
        add_constraints: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_constraints: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } },
        add_open_questions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_open_questions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } }
      },
      required: ['scope', 'expected_version'],
      additionalProperties: false
    }
  },
  {
    name: 'skill_search',
    description:
      'For a named rare workflow or a skill absent from resident metadata, first use skill_search(source="vault"), then skill_get by returned ID and section. Search across archived Vault and Global skills by English keywords, Chinese/CJK literals, or category, returning compact metadata summaries without full SKILL.md bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_QUERY_CHARS,
          description: 'Search query (supports English keywords, Chinese/CJK literals, and skill IDs).'
        },
        source: {
          type: 'string',
          enum: ['all', 'vault', 'global'],
          description: 'Optional inventory source filter (default "all").'
        },
        category: {
          type: 'string',
          enum: Array.from(SKILL_CATEGORIES),
          description: 'Optional skill category filter.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum hits to return (default 5, max 10).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Optional pagination offset (default 0).'
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'skill_get',
    description:
      'For non-resident or infrequent workflows, first skill_search(source="vault"), then skill_get by returned ID and section. Load a specific skill SKILL.md or references/<rel>.md file on demand from Vault or Global storage by 1-based section integer, heading keyword, or UTF-16 offset with hard output budget truncation.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SKILL_ID_RE.source,
          description: 'Skill directory slug ID (e.g., "principle-fix-root-causes").'
        },
        source: {
          type: 'string',
          enum: ['auto', 'vault', 'global'],
          description: 'Where to resolve the skill from (default "auto": vault first, then global).'
        },
        section: {
          oneOf: [
            { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS }
          ],
          description: 'Optional 1-based section integer or heading keyword string.'
        },
        reference_path: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REFERENCE_PATH_CHARS,
          description: 'Optional relative Markdown path inside the skill references/ directory (e.g., "references/guide.md").'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Optional UTF-16 character offset within the document or selected section.'
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, hard cap ${HARD_MAX_CHARS}).`
        }
      },
      required: ['skill_id'],
      additionalProperties: false
    }
  }
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidMcpRequestId(id) {
  if (typeof id === 'number') {
    return Number.isSafeInteger(id)
  }
  if (typeof id === 'string') {
    return id.length > 0 && Buffer.byteLength(id, 'utf8') <= MAX_REQUEST_ID_BYTES
  }
  return false
}

function safeFallbackId(id) {
  return isValidMcpRequestId(id) ? id : null
}

const SKILL_TOOL_ERROR_WHITELIST = Object.freeze({
  SKILL_NOT_FOUND: 'Requested skill was not found.',
  SECTION_NOT_FOUND: 'Requested section was not found.',
  REFERENCE_NOT_FOUND: 'Requested reference file was not found.',
  BUDGET_TOO_SMALL: 'Output budget is too small for the next Unicode code point.',
  PATH_ESCAPE: 'Requested path escapes allowed skill storage boundary.',
  SYMLINK_NOT_ALLOWED: 'Symlink entries are not allowed inside skill packages.',
  INVALID_SKILL_PACKAGE: 'Skill package is incomplete or invalid.',
  MANIFEST_CORRUPT: 'Skill package or manifest is corrupted.',
  IO_ERROR: 'Skill storage read failed.',
  RESPONSE_TOO_LARGE: 'Response exceeds wire frame budget.'
})

const SKILL_TOOL_NUMERIC_DETAILS = [
  'section',
  'total_sections',
  'offset',
  'requested_max_chars',
  'min_required_chars'
]

const CONTEXT_TOOL_ERRORS = Object.freeze({
  BUDGET_TOO_SMALL: 'Output budget is too small for the next Unicode code point.',
  NOT_FOUND: 'Context entry was not found.',
  READONLY_STORE: 'Context storage is read-only.',
  SECTION_NOT_FOUND: 'Requested section was not found.',
  VERSION_CONFLICT: 'SSOT version conflict.'
})

function safeContextLabel(value, maxChars) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() &&
    codePointLength(value) <= maxChars && !/[\\\x00-\x1f\x7f]/.test(value) &&
    !/(?:^|[\s"'`([{=])(?:~?\/(?:\S|$)|[a-z]:\/|file:\/)/i.test(value)
}

function safeContextScope(value) {
  return safeContextLabel(value, MAX_SCOPE_CHARS) && !value.includes('/') && !/^[a-z]:$/i.test(value)
}

function safeContextHandle(value) {
  try {
    const { scope, key } = parseHandle(value)
    return value === `ctx://${scope}/${key}` && safeContextScope(scope) && safeContextLabel(key, MAX_KEY_CHARS) &&
      !key.split('/').some((part) => !part || part === '.' || part === '..' || /^[a-z]:$/i.test(part))
  } catch {
    return false
  }
}

function buildSanitizedContextToolError(toolErr) {
  const code = toolErr?.code
  if (!Object.hasOwn(CONTEXT_TOOL_ERRORS, code)) {
    return { error_code: 'TOOL_ERROR', message: 'Context storage operation failed.' }
  }
  const payload = { error_code: code, message: CONTEXT_TOOL_ERRORS[code] }
  const details = toolErr.details
  if (!isPlainObject(details)) return payload
  if (safeContextHandle(details.handle)) payload.handle = details.handle
  if (safeContextScope(details.scope)) payload.scope = details.scope
  if (code === 'SECTION_NOT_FOUND' && safeContextLabel(details.section, MAX_QUERY_CHARS)) {
    payload.section = details.section
  }
  for (const key of [...SKILL_TOOL_NUMERIC_DETAILS, 'expected_version', 'current_version', 'scope_total_entries']) {
    if (Number.isSafeInteger(details[key]) && details[key] >= 0) payload[key] = details[key]
  }
  if (code === 'NOT_FOUND') {
    if (Array.isArray(details.available_handles)) {
      payload.available_handles = details.available_handles
        .filter((h) => safeContextHandle(h))
        .slice(0, 5)
    }
    if (Array.isArray(details.available_scopes)) {
      const scopes = details.available_scopes.filter((s) => safeContextScope(s)).slice(0, 5)
      if (scopes.length > 0) payload.available_scopes = scopes
    }
  }
  if (code === 'SECTION_NOT_FOUND') {
    if (Number.isSafeInteger(details.total_sections) && details.total_sections >= 1) {
      payload.valid_section_range = `1..${details.total_sections}`
    }
    if (Array.isArray(details.available_sections)) {
      payload.available_sections = details.available_sections
        .slice(0, 20)
        .filter((s) => isPlainObject(s) && Number.isSafeInteger(s.index) && s.index >= 1 && typeof s.heading === 'string')
        .map((s) => ({
          index: s.index,
          heading: safeContextLabel(s.heading, 120) ? s.heading : '(section)'
        }))
    }
  }
  return payload
}

function buildSanitizedInvalidParamsMessage(toolErr, isSkillTool) {
  const prefix = isSkillTool ? 'Invalid skill tool arguments' : 'Invalid context tool arguments'
  const candidate = toolErr?.details?.safeMessage
  if (
    typeof candidate === 'string' &&
    candidate.length > 0 &&
    candidate.length <= 240 &&
    !/[\x00-\x1f\x7f]/.test(candidate) &&
    !/(?:^|[\s"'`([{=])(?:~?\/(?:\S|$)|[a-z]:\/|file:\/)/i.test(candidate)
  ) {
    return `${prefix}: ${candidate}`
  }
  return `${prefix}.`
}

function buildSanitizedSkillToolErrorPayload(toolErr) {
  const rawCode = typeof toolErr?.code === 'string' ? toolErr.code : ''
  const code = Object.prototype.hasOwnProperty.call(SKILL_TOOL_ERROR_WHITELIST, rawCode)
    ? rawCode
    : 'IO_ERROR'
  const payload = {
    error_code: code,
    message: SKILL_TOOL_ERROR_WHITELIST[code]
  }
  const details = toolErr?.details
  if (code !== 'IO_ERROR' && isPlainObject(details)) {
    if (typeof details.skill_id === 'string' && SKILL_ID_RE.test(details.skill_id)) payload.skill_id = details.skill_id
    if (['auto', 'vault', 'global'].includes(details.source)) payload.source = details.source
    for (const key of SKILL_TOOL_NUMERIC_DETAILS) {
      if (Number.isSafeInteger(details[key]) && details[key] >= 0) payload[key] = details[key]
    }
    if (details.file_path === 'SKILL.md') payload.file_path = details.file_path
    else if (typeof details.file_path === 'string' && details.file_path.startsWith('references/')) {
      try {
        payload.file_path = `references/${validateReferencePathInput(details.file_path)}`
      } catch {
        // Only valid logical reference paths belong on the wire.
      }
    }
  }
  return payload
}

export function callTool(store, name, args, skillOptions = undefined) {
  const safeArgs = args === undefined ? {} : args
  if (!isPlainObject(safeArgs)) {
    throw createStoreError('INVALID_PARAMS', 'Tool arguments must be a JSON object')
  }
  switch (name) {
    case 'ctx_put':
      return store.putEntry(safeArgs)
    case 'ctx_ssot_patch':
      return store.patchSsot(safeArgs)
    default:
      return callReadTool(store, name, safeArgs, skillOptions)
  }
}

export function createSessionState() {
  return {
    state: 'uninitialized', // 'uninitialized' | 'initializing' | 'ready'
    negotiatedProtocolVersion: '2024-11-05'
  }
}

function supportsStructuredContent(protocolVersion) {
  return typeof protocolVersion === 'string' && protocolVersion >= '2025-06-18'
}

function encodeWireFrame(payload, framing) {
  const json = JSON.stringify(payload)
  if (framing === 'content-length') {
    const bodyBytes = Buffer.byteLength(json, 'utf8')
    return Buffer.from(`Content-Length: ${bodyBytes}\r\n\r\n${json}`, 'utf8')
  }
  return Buffer.from(`${json}\n`, 'utf8')
}

function buildToolSuccessEnvelope(id, resultObj, useStructured) {
  const text = JSON.stringify(resultObj)
  const res = { content: [{ type: 'text', text }] }
  if (useStructured) {
    res.structuredContent = resultObj
  }
  return { jsonrpc: '2.0', id, result: res }
}

/**
 * Dynamically fit a read-tool result inside the exact encoded stdout wire frame budget,
 * accounting for JSON escape expansion (e.g. \t, "), dual content+structuredContent, request ID, and framing header.
 */
function fitToolResultToWireBudget(toolName, id, resultObj, useStructured, framing, maxBytes, fitOptions = {}) {
  let envelope = buildToolSuccessEnvelope(id, resultObj, useStructured)
  if (encodeWireFrame(envelope, framing).length <= maxBytes) {
    return envelope
  }

  const fits = (candidate) => {
    const env = buildToolSuccessEnvelope(id, candidate, useStructured)
    return encodeWireFrame(env, framing).length <= maxBytes
  }

  if (toolName === 'ctx_get' || toolName === 'skill_get') {
    const working = { ...resultObj }
    // First shrink sections/summary/description if they alone consume too much budget.
    if (!fits({ ...working, text: '' })) {
      working.sections = []
      working.sections_truncated = working.total_sections > 0
      if (toolName === 'ctx_get') {
        working.summary = ''
      } else {
        working.description = ''
        working.references = []
      }
    }
    const origText = String(working.text || '')
    let lo = 0
    let hi = origText.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      const sliced = safeSliceRange(origText, 0, mid).text
      const nextOff = working.offset + sliced.length
      const cand = {
        ...working,
        text: sliced,
        returned_chars: sliced.length,
        truncated: true,
        next_offset: nextOff,
        truncation_notice: `Truncated to fit wire budget (${sliced.length} of ${working.section_chars} chars shown). Call ${toolName} with offset=${nextOff} to continue.`
      }
      if (fits(cand)) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    const finalText = safeSliceRange(origText, 0, lo).text
    const nextEnd = working.offset + finalText.length
    const hasMore = nextEnd < working.section_chars

    if (hasMore && finalText.length === 0) {
      const nextCodePoint = origText.length > 0 ? origText.codePointAt(0) : undefined
      const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
      const errPayload = {
        error_code: 'BUDGET_TOO_SMALL',
        message: `Wire frame budget of ${maxBytes} bytes cannot fit the next Unicode code point at offset ${working.offset}`,
        offset: working.offset,
        min_required_chars: minRequired
      }
      const errResult = {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }]
      }
      if (useStructured) {
        errResult.structuredContent = errPayload
      }
      return { jsonrpc: '2.0', id, result: errResult }
    }

    const finalObj = {
      ...working,
      text: finalText,
      returned_chars: finalText.length,
      truncated: hasMore,
      next_offset: hasMore ? nextEnd : null,
      truncation_notice: hasMore
        ? `Truncated to fit wire budget (${finalText.length} of ${working.section_chars} chars shown). Call ${toolName} with offset=${nextEnd} to continue.`
        : null
    }
    return buildToolSuccessEnvelope(id, finalObj, useStructured)
  }

  if (toolName === 'ctx_index') {
    const entries = Array.isArray(resultObj.entries) ? resultObj.entries.slice() : []
    while (entries.length > 1) {
      entries.pop()
      const cand = {
        ...resultObj,
        entries,
        count: entries.length,
        has_more: true,
        next_offset: resultObj.offset + entries.length,
        truncated_by_budget: true
      }
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
    if (entries.length === 1) {
      const single = { ...entries[0] }
      let lo = 0
      let hi = String(single.summary || '').length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const candEntry = { ...single, summary: `${safeSliceRange(single.summary, 0, mid).text}...` }
        const cand = {
          ...resultObj,
          entries: [candEntry],
          count: 1,
          has_more: resultObj.offset + 1 < resultObj.total_count,
          next_offset: resultObj.offset + 1 < resultObj.total_count ? resultObj.offset + 1 : null,
          truncated_by_budget: true
        }
        if (fits(cand)) lo = mid
        else hi = mid - 1
      }
      const finalEntry = { ...single, summary: `${safeSliceRange(single.summary, 0, lo).text}...` }
      const hasMore = resultObj.offset + 1 < resultObj.total_count
      return buildToolSuccessEnvelope(
        id,
        {
          ...resultObj,
          entries: [finalEntry],
          count: 1,
          has_more: hasMore,
          next_offset: hasMore ? resultObj.offset + 1 : null,
          truncated_by_budget: true
        },
        useStructured
      )
    }
  }

  if (toolName === 'ctx_search' || toolName === 'skill_search') {
    const hits = Array.isArray(resultObj.hits) ? resultObj.hits.slice() : []
    const baseOffset = Number.isSafeInteger(resultObj.offset) ? resultObj.offset : 0
    const patchSearch = (nextHits) => ({
      ...resultObj,
      hits: nextHits,
      count: nextHits.length,
      has_more: true,
      next_offset: baseOffset + nextHits.length,
      ...(toolName === 'skill_search' ? { truncated: true } : {}),
      truncated_by_budget: true
    })
    while (hits.length > 1) {
      hits.pop()
      const cand = patchSearch(hits)
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
    if (hits.length === 1) {
      const single =
        toolName === 'ctx_search'
          ? { ...hits[0], snippet: safeSliceRange(String(hits[0].snippet || ''), 0, 120).text }
          : { ...hits[0], description: safeSliceRange(String(hits[0].description || ''), 0, 120).text }
      const total = Number.isSafeInteger(resultObj.total_count) ? resultObj.total_count
        : Number.isSafeInteger(resultObj.total) ? resultObj.total : 1
      const hasMore = baseOffset + 1 < total
      const cand = {
        ...resultObj,
        hits: [single],
        count: 1,
        has_more: hasMore,
        next_offset: hasMore ? baseOffset + 1 : null,
        ...(toolName === 'skill_search' ? { truncated: true } : {}),
        truncated_by_budget: true
      }
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
  }

  if (toolName === 'ctx_ssot_get') {
    const working = {
      ...resultObj,
      decisions: Array.isArray(resultObj.decisions) ? resultObj.decisions.slice() : [],
      constraints: Array.isArray(resultObj.constraints) ? resultObj.constraints.slice() : [],
      open_questions: Array.isArray(resultObj.open_questions) ? resultObj.open_questions.slice() : [],
      lists: isPlainObject(resultObj.lists)
        ? {
            decisions: { ...resultObj.lists.decisions },
            constraints: { ...resultObj.lists.constraints },
            open_questions: { ...resultObj.lists.open_questions }
          }
        : undefined,
      truncated_by_budget: true
    }
    const isDefaultTailView = !fitOptions.explicitListOffset
    const trimKey = (key) => {
      const meta = working.lists?.[key]
      while (working[key].length > 0 && !fits(working)) {
        if (isDefaultTailView) {
          working[key].shift()
          if (meta) {
            meta.returned = working[key].length
            meta.offset += 1
            meta.omitted_before += 1
            meta.truncated = meta.returned < meta.total
          }
        } else {
          working[key].pop()
          if (meta) {
            meta.returned = working[key].length
            meta.omitted_after += 1
            meta.next_offset = meta.returned > 0 && meta.omitted_after > 0 ? meta.offset + meta.returned : null
            meta.truncated = meta.returned < meta.total
          }
        }
      }
    }
    for (const key of ['decisions', 'constraints', 'open_questions']) {
      trimKey(key)
    }
    if (!fits(working) && typeof working.goal === 'string' && working.goal.length > 0) {
      const origGoal = working.goal
      let lo = 0
      let hi = origGoal.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const cand = { ...working, goal: `${safeSliceRange(origGoal, 0, mid).text}...` }
        if (fits(cand)) lo = mid
        else hi = mid - 1
      }
      working.goal = `${safeSliceRange(origGoal, 0, lo).text}...`
    }
    return buildToolSuccessEnvelope(id, working, useStructured)
  }

  return envelope
}

export function handleJsonRpcMessage(store, message, session = createSessionState(), options = {}) {
  const framing = options.framing ?? 'ndjson'
  const maxResponseFrameBytes = options.maxResponseFrameBytes ?? MAX_RESPONSE_FRAME_BYTES

  if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
    const rawId =
      isPlainObject(message) && Object.prototype.hasOwnProperty.call(message, 'id')
        ? safeFallbackId(message.id)
        : null
    return {
      jsonrpc: '2.0',
      id: rawId,
      error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object' }
    }
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
  if (hasId && !isValidMcpRequestId(message.id)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: `Invalid Request: id must be a non-empty string (<= ${MAX_REQUEST_ID_BYTES} bytes) or safe integer`
      }
    }
  }

  const id = hasId ? message.id : null
  const method = message.method
  if (typeof method !== 'string' || method.trim().length === 0) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request: method must be a non-empty string' }
    }
  }

  const hasParams = Object.prototype.hasOwnProperty.call(message, 'params') && message.params !== undefined
  if (hasParams && !isPlainObject(message.params)) {
    if (!hasId) return null
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Invalid params: expected a JSON object' }
    }
  }
  const params = hasParams ? message.params : {}

  // Valid notification (no id property): handle silently without sending a response.
  if (!hasId) {
    if (method === 'notifications/initialized' && session.state === 'initializing') {
      session.state = 'ready'
    }
    return null
  }

  try {
    switch (method) {
      case 'initialize': {
        if (session.state !== 'uninitialized') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32600,
              message: 'Invalid Request: server has already been initialized'
            }
          }
        }
        if (
          !hasParams ||
          typeof params.protocolVersion !== 'string' ||
          params.protocolVersion.trim().length === 0 ||
          !isPlainObject(params.capabilities) ||
          !isPlainObject(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' ||
          params.clientInfo.name.trim().length === 0 ||
          typeof params.clientInfo.version !== 'string' ||
          params.clientInfo.version.trim().length === 0
        ) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message:
                'Invalid params: initialize requires protocolVersion, capabilities object, and clientInfo { name, version }'
            }
          }
        }
        const requested = params.protocolVersion.trim()
        const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION
        session.negotiatedProtocolVersion = negotiated
        session.state = 'initializing'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: SERVER_INFO
          }
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        if (session.state !== 'ready') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: 'Server not ready: complete initialize and send notifications/initialized before tools/list'
            }
          }
        }
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      }
      case 'tools/call': {
        if (session.state !== 'ready') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: 'Server not ready: complete initialize and send notifications/initialized before tools/call'
            }
          }
        }
        const toolName = params.name
        const toolArgs = params.arguments
        if (typeof toolName !== 'string' || !toolName.trim()) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tools/call requires a non-empty "name"' }
          }
        }
        if (toolArgs !== undefined && !isPlainObject(toolArgs)) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: tools/call "arguments" must be a JSON object' }
          }
        }
        try {
          const result = callTool(store, toolName, toolArgs ?? {}, options.skillStoreOptions)
          const useStructured = supportsStructuredContent(session.negotiatedProtocolVersion)
          return fitToolResultToWireBudget(
            toolName,
            id,
            result,
            useStructured,
            framing,
            maxResponseFrameBytes,
            { explicitListOffset: isPlainObject(toolArgs) && toolArgs.list_offset !== undefined }
          )
        } catch (toolErr) {
          const code = toolErr?.code
          const isSkillTool = toolName === 'skill_search' || toolName === 'skill_get'
          if (code === 'UNKNOWN_TOOL' || code === 'INVALID_PARAMS') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: code === 'UNKNOWN_TOOL'
                  ? 'Unknown tool.'
                  : buildSanitizedInvalidParamsMessage(toolErr, isSkillTool)
              }
            }
          }
          const errPayload = isSkillTool
            ? buildSanitizedSkillToolErrorPayload(toolErr)
            : buildSanitizedContextToolError(toolErr)
          const errResult = {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(errPayload) }]
          }
          if (supportsStructuredContent(session.negotiatedProtocolVersion)) {
            errResult.structuredContent = errPayload
          }
          return {
            jsonrpc: '2.0',
            id,
            result: errResult
          }
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'Method not found.' }
        }
    }
  } catch {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: 'Internal server error.'
      }
    }
  }
}

function isAllowedHeaderLineByte(byte) {
  // Printable ASCII (0x21..0x7e), SP (0x20), or HTAB (0x09). No bare CR (0x0d) or other control chars.
  return (byte >= 0x21 && byte <= 0x7e) || byte === 0x20 || byte === 0x09
}

function hasValidPendingHeaderBytes(buf) {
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

function trimHorizontalWs(str) {
  return str.replace(/^[ \t]+|[ \t]+$/g, '')
}

function parseStrictContentLengthHeaders(headerBuf) {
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

function encodeTooLargeFallback(id, framing, maxResponseFrameBytes) {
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

/**
 * Create a stdio JSON-RPC 2.0 frame reader/writer supporting both NDJSON and Content-Length framing,
 * with exact stdout Buffer wire-frame budget, fail-closed Content-Length bad-header handling,
 * strict MCP lifecycle state machine, and true single-listener output backpressure.
 */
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

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  try {
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url))
    const argvReal = fs.realpathSync(process.argv[1])
    if (process.platform === 'win32') {
      return selfReal.toLowerCase() === argvReal.toLowerCase()
    }
    return selfReal === argvReal
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1]
  }
}

if (isExecutedDirectly()) {
  process.stderr.on('error', () => {})
  try {
    const srv = startStdioServer({
      onDiagnostic: (message) => process.stderr.write(`${message}\n`, () => {}),
      onFatalClose: (code) => {
        if (typeof process.stdin.destroy === 'function') process.stdin.destroy()
        process.exitCode = code
      }
    })
    const shutdown = () => {
      srv.close()
      process.stdin.destroy()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch {
    process.stderr.write('Unable to start Bots Context Hub storage.\n')
    process.exitCode = 1
  }
}
