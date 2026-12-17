// MCP tool call dispatcher (6 ctx_* tools + 2 skill_* tools).
import { callReadTool } from '../read-tools.mjs'
import { createStoreError } from '../store.mjs'
import { isPlainObject } from './errors.mjs'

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
