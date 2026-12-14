import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openStore } from './store.mjs'
import { archiveSkills } from './skills-store.mjs'

const cli = path.join(import.meta.dirname, 'cli.mjs')
const doc = { scope: 'test', key: 'one', title: 'title', summary: 'summary', content: '# 章节\n中文正文' }

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dbPath = path.join(root, 'hub.sqlite')
  const env = { HOME: root, BOTS_CONTEXT_HUB_DB: dbPath, BOTS_CONTEXT_HUB_ALIAS_DIRS: '[]',
    BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR: path.join(root, 'global'), BOTS_CONTEXT_HUB_SKILL_VAULT: path.join(root, 'vault') }
  function run(args, ok = true, preload = '') {
    const opt = preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []
    const r = spawnSync(process.execPath, [...opt, cli, ...args], { env, encoding: 'utf8' })
    assert.equal(r.status, ok ? 0 : 1, r.stderr)
    if (!ok) {
      assert.equal(r.stdout, '')
      return JSON.parse(r.stderr.trim().split('\n').at(-1)).error
    }
    return args[0].startsWith('-') ? r.stdout : JSON.parse(r.stdout)
  }
  return { dbPath, run, env }
}

test('CLI rejects writes and malformed arguments without creating a database, and diagnoses old Node', t => {
  const { run, dbPath } = fixture(t)
  assert.match(run(['-h']), /0\.3\.0/)
  for (const args of [['put'], ['ctx_put'], ['ssot-patch'], ['constructor'], ['index', '--offset', '1'],
    ['index', '--limit', '1.5'], ['index', '--limit', '1', '--limit', '2'], ['get'], ['get', 'x', '--section', '0'],
    ['skill-search', 'x', '--source', 'bogus'], ['skill-get', 'x', '--ref', '../foo']]) {
    assert.match(run(args, false).code, /UNKNOWN_COMMAND|INVALID|UNSAFE/)
  }
  assert.equal(run(['index'], false).code, 'DB_MISSING')
  assert.match(run(['index'], false, "Object.defineProperty(process.versions, 'node', {value:'18.1.0'})").message, /Node 24.*node24-absolute-path/)
  assert.equal(fs.existsSync(dbPath), false)
})

test('CLI uses readOnly connections and sees committed live WAL data without checkpointing', t => {
  const { run, dbPath } = fixture(t)
  const store = openStore({ dbPath })
  try {
    const { handle } = store.putEntry(doc)
    store.patchSsot({ scope: doc.scope, expected_version: 0, goal: 'ship' })
    const before = fs.readdirSync(path.dirname(dbPath)).sort()
    const wal = fs.readFileSync(dbPath + '-wal')
    const guard = `import sqlite from 'node:sqlite'
      import { syncBuiltinESMExports } from 'node:module'
      sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
        constructor(db, opts) {
          if (!opts?.readOnly) throw Error('write connection')
          super(db, opts)
        }
      }
      syncBuiltinESMExports()`
    assert.match(run(['get', handle, '--section', '1', '--offset', '0', '--max-chars', '20'], true, guard).text, /正文/)
    assert.equal(run(['search', '中文', '--scope', 'test']).hits[0].handle, handle)
    assert.equal(run(['index', '--limit', '1']).count, 1)
    assert.equal(run(['ssot-get', 'test']).goal, 'ship')
    assert.deepEqual(fs.readFileSync(dbPath + '-wal'), wal)
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)).sort(), before)
  } finally { store.close() }
  fs.writeFileSync(dbPath + '-wal', 'unexpected')
  assert.equal(run(['index'], false).code, 'DB_SIDECAR')
  assert.equal(fs.existsSync(dbPath + '-shm'), false)
  fs.unlinkSync(dbPath + '-wal')
  fs.mkdirSync(dbPath + '-wal')
  assert.equal(run(['index'], false).code, 'DB_SIDECAR')
})

test('closed WAL is rejected before SQLite opens or adds any files', t => {
  const { run, dbPath } = fixture(t)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.close()
  const before = fs.readdirSync(path.dirname(dbPath))
  assert.deepEqual(before, ['hub.sqlite'])
  assert.equal(fs.readFileSync(dbPath).readUInt16BE(18), 0x0202)
  assert.equal(run(['index'], false).code, 'DB_SIDECAR')
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), before)
})

test('clean non-login CLI reads isolated Vault references without any database', t => {
  const { run, dbPath, env } = fixture(t)
  const globalSkillsDir = env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR
  const vaultDir = env.BOTS_CONTEXT_HUB_SKILL_VAULT
  const skill = path.join(globalSkillsDir, 'rare')
  fs.mkdirSync(path.join(skill, 'references'), { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: rare\ndescription: rare workflow\n---\n# Guide\nHello')
  fs.writeFileSync(path.join(skill, 'references', 'one.md'), '# Hello\nWorld')
  assert.equal(archiveSkills(['rare'], { globalSkillsDir, vaultDir, aliasDirs: [] }).items[0].status, 'committed')
  fs.mkdirSync(dbPath)
  const forbidOpen = `import sqlite from 'node:sqlite'
    import { syncBuiltinESMExports } from 'node:module'
    sqlite.DatabaseSync = class { constructor() { throw Error('unexpected database') } }
    syncBuiltinESMExports()`
  assert.equal(run(['skill-search', 'rare', '--source', 'vault'], true, forbidOpen).hits[0].skill_id, 'rare')
  assert.match(run(['skill-get', 'rare', '--ref', 'references/one.md'], true, forbidOpen).text, /World/)
  assert.deepEqual(fs.readdirSync(dbPath), [])
})
