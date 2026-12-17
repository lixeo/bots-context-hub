// Sanitized MCP tool error payloads and request ID validation.
import {
  codePointLength,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SCOPE_CHARS,
  parseHandle,
  safeSliceRange
} from '../store.mjs'
import { SKILL_ID_RE, validateReferencePathInput } from '../skills-store.mjs'
import { MAX_REQUEST_ID_BYTES } from './definitions.mjs'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isValidMcpRequestId(id) {
  if (typeof id === 'number') {
    return Number.isSafeInteger(id)
  }
  if (typeof id === 'string') {
    return id.length > 0 && Buffer.byteLength(id, 'utf8') <= MAX_REQUEST_ID_BYTES
  }
  return false
}

export function safeFallbackId(id) {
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

export function buildSanitizedContextToolError(toolErr) {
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

export function buildSanitizedInvalidParamsMessage(toolErr, isSkillTool) {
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

export function buildSanitizedSkillToolErrorPayload(toolErr) {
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
