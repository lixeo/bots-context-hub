#!/usr/bin/env node

import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const help = `bots-context-hub 0.10.0 · read only
get <handle> [--section <int|keyword>] [--offset <int>] [--max-chars <int>] [--full]
index [--scope <scope>] [--limit <int>] [--offset <int>]
search <query> [--scope <scope>] [--limit <int>] [--offset <int>]
ssot-get <scope> [--list-offset <int>] [--list-limit <int>]
skill-search <query> [--source <all|global|vault>] [--category <cat>] [--limit <int>] [--offset <int>]
skill-get <skill_id> [--source <auto|vault|global>] [--section <int|keyword>] [--offset <int>] [--max-chars <int>] [--ref <path>]`

const commands = new Map([
  ['get', ['ctx_get', 'handle', ['section', 'offset', 'max-chars', 'full']]],
  ['index', ['ctx_index', null, ['scope', 'limit', 'offset']]],
  ['search', ['ctx_search', 'query', ['scope', 'limit', 'offset']]],
  ['ssot-get', ['ctx_ssot_get', 'scope', ['list-offset', 'list-limit']]],
  ['skill-search', ['skill_search', 'query', ['source', 'category', 'limit', 'offset']]],
  ['skill-get', ['skill_get', 'skill_id', ['source', 'section', 'offset', 'max-chars', 'ref']]]
])

const ZERO_ALLOWED_INT_FLAGS = new Set(['offset', 'list-offset'])
const POSITIVE_INT_FLAGS = new Set(['limit', 'list-limit', 'max-chars'])
const BOOLEAN_FLAGS = new Set(['full'])

function fail(code, message, details = undefined) {
  const err = Object.assign(new Error(message), { code })
  if (details) err.details = details
  throw err
}

function parse([command, ...rest]) {
  const spec = commands.get(command)
  if (!spec) {
    fail('UNKNOWN_COMMAND', `Unknown command. Read-only commands: ${Array.from(commands.keys()).join(', ')}. See --help.`)
  }
  const [tool, positional, flags] = spec
  const allowedList = flags.map((f) => `--${f}`).join(', ')
  const args = {}
  function takeValue(label) {
    const value = rest.shift()
    if (!value?.trim() || value.startsWith('-')) {
      fail('INVALID_PARAMS', `Missing or invalid value for ${label}. See --help.`, { field: label })
    }
    return value
  }
  if (positional) args[positional] = takeValue(`<${positional}>`)
  while (rest.length) {
    const flag = rest.shift()
    if (!flag.startsWith('--')) {
      if (command === 'index' && flag.startsWith('ctx://')) {
        fail(
          'INVALID_PARAMS',
          'Command "index" does not accept a ctx:// handle. Use "get <handle>" to read an entry, or "index --scope <scope>" to filter by scope.',
          { field: 'scope', hint: 'Use get <handle> or index --scope <scope>.' }
        )
      }
      fail(
        'INVALID_PARAMS',
        `Unexpected argument for "${command}". Allowed options: ${allowedList || '(none)'}. See --help.`
      )
    }
    const key = flag.slice(2)
    const field = key === 'ref' ? 'reference_path' : key.replaceAll('-', '_')
    if (!flags.includes(key)) {
      fail(
        'INVALID_PARAMS',
        `Unknown option "--${key}" for "${command}". Allowed options: ${allowedList || '(none)'}. See --help.`,
        { field: key }
      )
    }
    if (Object.hasOwn(args, field)) {
      fail('INVALID_PARAMS', `Repeated option "--${key}". Each option may only be provided once.`, { field: key })
    }
    if (BOOLEAN_FLAGS.has(key)) {
      args[field] = true
      continue
    }
    const value = takeValue(`--${key}`)
    if (ZERO_ALLOWED_INT_FLAGS.has(key) || POSITIVE_INT_FLAGS.has(key) || (key === 'section' && /^\d+$/.test(value))) {
      const min = ZERO_ALLOWED_INT_FLAGS.has(key) ? 0 : 1
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < min) {
        fail('INVALID_PARAMS', `Option "--${key}" must be an integer >= ${min}.`, { field: field })
      }
      args[field] = +value
    } else args[field] = value
  }
  return { tool, args }
}

function buildCliErrorPayload(error) {
  const code = error.code || 'READ_ERROR'
  const message = /^(E[A-Z]+|ERR_SQLITE.*|READ_ERROR)$/.test(code)
    ? 'Unable to read data. Check file permissions and WAL sidecars.'
    : error.message
  const payload = { code, message }
  const d = error.details
  if (d && typeof d === 'object' && !Array.isArray(d)) {
    if (typeof d.field === 'string') payload.field = d.field
    if (typeof d.hint === 'string') payload.hint = d.hint
    if (Number.isSafeInteger(d.scope_total_entries)) payload.scope_total_entries = d.scope_total_entries
    if (Array.isArray(d.available_handles) && d.available_handles.length > 0) {
      payload.available_handles = d.available_handles.slice(0, 5)
    }
    if (Array.isArray(d.available_scopes) && d.available_scopes.length > 0) {
      payload.available_scopes = d.available_scopes.slice(0, 5)
    }
    if (Number.isSafeInteger(d.total_sections)) payload.total_sections = d.total_sections
    if (typeof d.valid_section_range === 'string') payload.valid_section_range = d.valid_section_range
    if (Array.isArray(d.available_sections) && d.available_sections.length > 0) {
      payload.available_sections = d.available_sections.slice(0, 20)
    }
  }
  return { error: payload }
}

export async function run(argv = process.argv.slice(2)) {
  // Delay node:sqlite imports so older Node installations can show recovery instructions.
  if (Number(process.versions.node.split('.')[0]) < 24) {
    fail('NODE_VERSION', 'Node 24+ required. Use the verified absolute path from Tab 3: "<node24-absolute-path>" "' + process.argv[1] + '" --help')
  }
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return help
  const { tool, args } = parse(argv)
  const { callReadTool } = await import('./read-tools.mjs')
  if (tool.startsWith('skill_')) return callReadTool(null, tool, args)

  const { openStore } = await import('./store.mjs')
  const store = openStore({ readonly: true })
  try {
    if (store.missingReadonlyDb) fail('DB_MISSING', 'Hub database unavailable.')
    const table = tool === 'ctx_ssot_get' ? 'ssot' : 'entries'
    if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
      fail('DB_INVALID', 'Expected an initialized Hub database.')
    }
    return callReadTool(store, tool, args)
  } finally {
    store.close()
  }
}

export async function runCliAndPrint(argv = process.argv.slice(2)) {
  try {
    const result = await run(argv)
    console.log(typeof result === 'string' ? result : JSON.stringify(result))
    return 0
  } catch (error) {
    console.error(JSON.stringify(buildCliErrorPayload(error)))
    process.exitCode = 1
    return 1
  }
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
  void runCliAndPrint(process.argv.slice(2))
}
