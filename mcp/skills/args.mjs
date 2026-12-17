// Validation helpers, path boundary predicates, and SHA-256 primitives for Skills Vault.
import crypto from 'node:crypto'
import path from 'node:path'
import { createStoreError } from '../store.mjs'
import { GOVERNANCE_ERROR_CODES, SKILL_ID_RE } from './constants.mjs'

export const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

export function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, Math.floor(ms)))
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

export function governanceReason(error, fallback = 'IO_ERROR') {
  return GOVERNANCE_ERROR_CODES.has(error?.code) ? error.code : fallback
}

export function assertPlainObject(value, label = 'arguments') {
  if (!isPlainObject(value)) {
    const msg = `${label} must be a JSON object.`
    throw createStoreError('INVALID_PARAMS', msg, { safeMessage: msg })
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

export function assertSafeIntegerRange(value, fieldName, min, max) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    const msg = `Field "${fieldName}" must be an integer between ${min} and ${max}.`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return value
}

export const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

/**
 * Strict slug validation without silent trimming or raw input echoing.
 */
export function validateSkillId(skillId, fieldName = 'skill_id') {
  if (
    typeof skillId !== 'string' ||
    !SKILL_ID_RE.test(skillId) ||
    /[. ]$/.test(skillId) ||
    WINDOWS_RESERVED_NAME_RE.test(skillId)
  ) {
    const msg = `Field "${fieldName}" must be a lowercase slug (1-128 chars: a-z, 0-9, ".", "_", "-", starting with a-z or 0-9, not a reserved name or ending with ".").`
    throw createStoreError('INVALID_PARAMS', msg, { field: fieldName, safeMessage: msg })
  }
  return skillId
}

export function validateBotDirName(botDirName) {
  if (
    typeof botDirName !== 'string' ||
    botDirName.length === 0 ||
    botDirName.length > 128 ||
    botDirName !== botDirName.trim() ||
    botDirName === '.' ||
    botDirName === '..' ||
    botDirName.includes('/') ||
    botDirName.includes('\\') ||
    botDirName.includes('\0') ||
    botDirName.startsWith('.') ||
    /[. ]$/.test(botDirName) ||
    WINDOWS_RESERVED_NAME_RE.test(botDirName)
  ) {
    throw createStoreError('INVALID_PARAMS', 'Field "botDirName" must be a valid single directory name')
  }
  return botDirName
}

export function normalizeForCompare(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isPathInside(parentPath, childPath) {
  const parent = normalizeForCompare(parentPath)
  const child = normalizeForCompare(childPath)
  if (child === parent) return true
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
  return child.startsWith(prefix)
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}
