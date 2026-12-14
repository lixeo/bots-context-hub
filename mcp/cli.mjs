#!/usr/bin/env node
import fs from 'node:fs'

const help = `bots-context-hub 0.3.0 · read only
get <handle> [--section <int|keyword>] [--offset <int>] [--max-chars <int>]
index [--scope <scope>] [--limit <int>]
search <query> [--scope <scope>] [--limit <int>]
ssot-get <scope>
skill-search <query> [--source <all|global|vault>] [--limit <int>]
skill-get <skill_id> [--section <int|keyword>] [--offset <int>] [--max-chars <int>] [--ref <path>]`

const commands = new Map([
  ['get', ['ctx_get', 'handle', ['section', 'offset', 'max-chars']]],
  ['index', ['ctx_index', null, ['scope', 'limit']]],
  ['search', ['ctx_search', 'query', ['scope', 'limit']]],
  ['ssot-get', ['ctx_ssot_get', 'scope', []]],
  ['skill-search', ['skill_search', 'query', ['source', 'limit']]],
  ['skill-get', ['skill_get', 'skill_id', ['section', 'offset', 'max-chars', 'ref']]]
])

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

function parse([command, ...rest]) {
  const spec = commands.get(command)
  if (!spec) fail('UNKNOWN_COMMAND', 'Unknown command. See --help.')
  const [tool, positional, flags] = spec
  const args = {}
  function takeValue() {
    const value = rest.shift()
    if (!value?.trim() || value.startsWith('-')) fail('INVALID_PARAMS', 'Missing or invalid argument.')
    return value
  }
  if (positional) args[positional] = takeValue()
  while (rest.length) {
    const flag = rest.shift()
    const key = flag.slice(2)
    const field = key === 'ref' ? 'reference_path' : key.replace('-', '_')
    if (!flag.startsWith('--') || !flags.includes(key) || Object.hasOwn(args, field)) {
      fail('INVALID_PARAMS', 'Unexpected or repeated option. See --help.')
    }
    const value = takeValue()
    if (['limit', 'offset', 'max-chars'].includes(key) || (key === 'section' && /^\d+$/.test(value))) {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || (+value === 0 && key !== 'offset')) {
        fail('INVALID_PARAMS', 'Invalid integer option.')
      }
      args[field] = +value
    } else args[field] = value
  }
  return { tool, args }
}

async function run(argv) {
  // Delay node:sqlite imports so older Node installations can show recovery instructions.
  if (Number(process.versions.node.split('.')[0]) < 24) {
    fail('NODE_VERSION', 'Node 24+ required. Use the verified absolute path from Tab 3: "<node24-absolute-path>" "' + process.argv[1] + '" --help')
  }
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return help
  const { tool, args } = parse(argv)
  const { callReadTool } = await import('./read-tools.mjs')
  if (tool.startsWith('skill_')) return callReadTool(null, tool, args)

  const { openStore, resolveDbPath } = await import('./store.mjs')
  const dbPath = resolveDbPath()
  const db = fs.statSync(dbPath, { throwIfNoEntry: false })
  if (!db) fail('DB_MISSING', 'Hub database missing. Ask the parent Bot to initialize it.')
  if (!db.isFile() || !db.size) fail('DB_INVALID', 'Expected a non-empty Hub database.')
  let walActive = false
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = fs.lstatSync(dbPath + suffix, { throwIfNoEntry: false })
    if (suffix === '-wal') walActive = Boolean(sidecar?.size)
    if (suffix === '-shm' && walActive && !sidecar?.size) {
      fail('DB_SIDECAR', 'Active WAL requires a readable shared-memory sidecar.')
    }
    if (sidecar) {
      if (!sidecar.isFile()) fail('DB_SIDECAR', 'Invalid WAL sidecar.')
      fs.accessSync(dbPath + suffix, fs.constants.R_OK)
    }
  }
  const store = openStore({ dbPath, readonly: true })
  try {
    if (store.missingReadonlyDb) fail('DB_MISSING', 'Hub database unavailable.')
    store.db.exec('PRAGMA busy_timeout = 1200; BEGIN')
    const table = tool === 'ctx_ssot_get' ? 'ssot' : 'entries'
    if (!store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) {
      fail('DB_INVALID', 'Expected an initialized Hub database.')
    }
    const result = callReadTool(store, tool, args)
    store.db.exec('COMMIT')
    return result
  } finally {
    store.close()
  }
}

run(process.argv.slice(2)).then(result => {
  console.log(typeof result === 'string' ? result : JSON.stringify(result))
}).catch(error => {
  const code = error.code || 'READ_ERROR'
  const message = /^(E[A-Z]+|ERR_SQLITE.*|READ_ERROR)$/.test(code)
    ? 'Unable to read data. Check file permissions and WAL sidecars.'
    : error.message
  console.error(JSON.stringify({ error: { code, message } }))
  process.exitCode = 1
})
