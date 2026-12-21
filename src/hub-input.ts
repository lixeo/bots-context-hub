// Pure read-only validation shared by the Knowledge panel and its worker RPC.

export const HUB_HANDLE_SCOPE_MAX_CHARS = 128
export const HUB_HANDLE_KEY_MAX_CHARS = 256
export const HUB_SEARCH_QUERY_MAX_CHARS = 500

export const HUB_HANDLE_EMPTY_MESSAGE = '请输入 ctx://<scope>/<key> 句柄。'
export const HUB_HANDLE_FORMAT_MESSAGE = '句柄格式无效：应为 ctx://<scope>/<key>。'
export const HUB_HANDLE_OVERLONG_MESSAGE = '句柄过长：scope 最多 128 字符，key 最多 256 字符。'
export const HUB_HANDLE_SLASH_MESSAGE = '句柄格式无效：不允许多余斜杠或路径片段。'
export const HUB_HANDLE_CHAR_MESSAGE = '句柄格式无效：包含不允许的字符或路径片段。'
export const HUB_HANDLE_PATH_MESSAGE = '句柄格式无效：包含不允许的路径片段。'
export const HUB_SEARCH_QUERY_EMPTY_MESSAGE = '请输入搜索关键词。'
export const HUB_SEARCH_QUERY_OVERLONG_MESSAGE = '搜索词过长（最多 500 字符）。'
export const HUB_SEARCH_QUERY_INVALID_MESSAGE = '搜索词无效。'

export interface ValidatedHubHandle {
  ok: true
  handle: string
  scope: string
  key: string
}

export interface InvalidHubInput {
  ok: false
  message: string
}

export type HubHandleValidation = ValidatedHubHandle | InvalidHubInput
export type HubSearchQueryValidation = { ok: true; query: string } | InvalidHubInput

const HANDLE_PART_PATH_PATTERN = /(?:^|[\s"'`([{=])(?:~?\/(?:\S|$)|[a-z]:\/|file:\/)/i
const HANDLE_PART_FORBIDDEN_PATTERN = /[\\\x00-\x1f\x7f]/
const HANDLE_PART_WHITESPACE_PATTERN = /\s/
const DRIVE_ONLY_PATTERN = /^[a-z]:$/i

export function codePointLength(value: string): number {
  let count = 0
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/**
 * Shared handle-part rules aligned with mcp/server/errors.mjs safeContextHandle:
 * canonical `ctx://<scope>/<key>`, bounded lengths, no extra slashes/segments,
 * no control/backslash/whitespace characters, and no filesystem-looking fragments.
 */
export function validateHubHandleParts(rawHandle: string, scope: string, key: string): string | null {
  if (rawHandle !== `ctx://${scope}/${key}`) return HUB_HANDLE_FORMAT_MESSAGE
  if (scope.includes('/') || key.includes('/')) return HUB_HANDLE_SLASH_MESSAGE
  if (codePointLength(scope) > HUB_HANDLE_SCOPE_MAX_CHARS || codePointLength(key) > HUB_HANDLE_KEY_MAX_CHARS) {
    return HUB_HANDLE_OVERLONG_MESSAGE
  }
  if (!scope || !key || scope === '.' || scope === '..' || key === '.' || key === '..') {
    return HUB_HANDLE_PATH_MESSAGE
  }
  if (
    HANDLE_PART_FORBIDDEN_PATTERN.test(scope) ||
    HANDLE_PART_FORBIDDEN_PATTERN.test(key) ||
    HANDLE_PART_WHITESPACE_PATTERN.test(scope) ||
    HANDLE_PART_WHITESPACE_PATTERN.test(key)
  ) {
    return HUB_HANDLE_CHAR_MESSAGE
  }
  if (
    DRIVE_ONLY_PATTERN.test(scope) ||
    DRIVE_ONLY_PATTERN.test(key) ||
    HANDLE_PART_PATH_PATTERN.test(scope) ||
    HANDLE_PART_PATH_PATTERN.test(key)
  ) {
    return HUB_HANDLE_PATH_MESSAGE
  }
  return null
}

export function validateHubHandleInput(raw: unknown): HubHandleValidation {
  if (typeof raw !== 'string') return { ok: false, message: HUB_HANDLE_FORMAT_MESSAGE }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, message: HUB_HANDLE_EMPTY_MESSAGE }
  if (!trimmed.startsWith('ctx://')) return { ok: false, message: HUB_HANDLE_FORMAT_MESSAGE }
  const rest = trimmed.slice('ctx://'.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0 || slashIdx === rest.length - 1) {
    return { ok: false, message: HUB_HANDLE_FORMAT_MESSAGE }
  }
  const scope = rest.slice(0, slashIdx)
  const key = rest.slice(slashIdx + 1)
  const problem = validateHubHandleParts(trimmed, scope, key)
  if (problem) return { ok: false, message: problem }
  return { ok: true, handle: `ctx://${scope}/${key}`, scope, key }
}

export function validateHubSearchQueryInput(raw: unknown): HubSearchQueryValidation {
  if (typeof raw !== 'string') return { ok: false, message: HUB_SEARCH_QUERY_INVALID_MESSAGE }
  const query = raw.trim()
  if (!query) return { ok: true, query: '' }
  if (codePointLength(query) > HUB_SEARCH_QUERY_MAX_CHARS) {
    return { ok: false, message: HUB_SEARCH_QUERY_OVERLONG_MESSAGE }
  }
  return { ok: true, query }
}
