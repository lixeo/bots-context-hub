// Shared limits, constants, and SQLite BUSY retry helpers for Context Hub store.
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

export function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, Math.floor(ms)))
}

export function isRetryableBusyError(err) {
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

export function runWithBusyRetry(fn) {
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
