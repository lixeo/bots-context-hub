// Store error helpers, input validation, handle formatting, and SQLite state guards.
import os from 'node:os'
import path from 'node:path'
import { MAX_KEY_CHARS, MAX_SCOPE_CHARS } from './constants.mjs'

export function createStoreError(code, message, details = undefined) {
  const err = new Error(message)
  err.code = code
  if (details !== undefined) {
    err.details = details
  }
  return err
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function assertPlainObject(value, label = 'arguments') {
  if (!isPlainObject(value)) {
    throw createStoreError('INVALID_PARAMS', `${label} must be a JSON object`, { safeMessage: `${label} must be a JSON object.` })
  }
}

export function assertAllowedKeys(obj, allowedKeys, contextName) {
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
export function assertNonEmptyString(value, fieldName, maxCodePoints) {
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

export function assertOptionalNonEmptyString(value, fieldName, maxCodePoints) {
  if (value === undefined) return null
  return assertNonEmptyString(value, fieldName, maxCodePoints)
}

export function assertSafeIntegerRange(value, fieldName, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    const msg = `Field "${fieldName}" must be an integer between ${min} and ${max}.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return value
}

export function assertStringArray(value, fieldName, maxItemChars, maxItems) {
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

export function validateScope(scope) {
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

export function assertWritableStore(store) {
  if (store.readonly || !store.db) {
    throw createStoreError('READONLY_STORE', 'ContextHubStore is opened in read-only mode')
  }
}

export function safeRollbackDb(db) {
  if (!db) return
  try {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
  } catch {
    // Never mask the original SQLite error when a transaction was already auto-rolled back.
  }
}

export function hasStoreTable(db, tableName) {
  if (!db) return false
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
    .get(tableName)
  return Boolean(row)
}
