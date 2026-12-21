import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openReadonlyDatabase, openStore, resolveSnapshotTempParent } from './store.mjs'
import { archiveSkills } from './skills-store.mjs'

const cli = path.join(import.meta.dirname, 'cli.mjs')
const doc = { scope: 'test', key: 'one', title: 'title', summary: 'summary', content: '# 章节\n中文正文' }
const rollbackTest = test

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
  assert.match(run(['-h']), /0\.10\.0/)
  for (const args of [['put'], ['ctx_put'], ['ssot-patch'], ['constructor'], ['index', '--bogus', '1'],
    ['index', '--limit', '1.5'], ['index', '--limit', '1', '--limit', '2'], ['get'], ['get', 'x', '--section', '0'],
    ['skill-search', 'x', '--source', 'bogus'], ['skill-get', 'x', '--ref', '../foo']]) {
    assert.match(run(args, false).code, /UNKNOWN_COMMAND|INVALID|UNSAFE/)
  }
  const indexHandleErr = run(['index', 'ctx://test/one'], false)
  assert.equal(indexHandleErr.code, 'INVALID_PARAMS')
  assert.match(indexHandleErr.message, /get <handle>.*--scope/)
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
          if (db === process.env.BOTS_CONTEXT_HUB_DB) throw Error('direct source open')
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

test('closed WAL remains readable without creating source files', t => {
  const { run, dbPath } = fixture(t)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.close()
  const before = fs.readdirSync(path.dirname(dbPath))
  assert.deepEqual(before, ['hub.sqlite'])
  assert.equal(fs.readFileSync(dbPath).readUInt16BE(18), 0x0202)
  assert.equal(run(['index']).entries[0].handle, 'ctx://test/one')
  assert.equal(run(['get', 'ctx://test/one']).text, doc.content)
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), before)
  // A WAL header cannot confirm an idle rollback-mode journal.
  fs.writeFileSync(dbPath + '-journal', Buffer.alloc(28))
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'ROLLBACK_JOURNAL_ACTIVE' })
})

test('last writer closes between snapshot open and first query without recreating source sidecars', t => {
  const { dbPath } = fixture(t)
  const root = path.dirname(dbPath)
  const writer = openStore({ dbPath })
  const latest = '最新提交'.repeat(100000)
  let reader
  try {
    writer.putEntry(doc)
    writer.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    writer.putEntry({ ...doc, content: latest })
    assert.ok(fs.statSync(dbPath + '-wal').size > 0)
    const before = fs.readdirSync(root).sort()
    reader = openReadonlyDatabase(dbPath)
    assert.deepEqual(fs.readdirSync(root).sort(), before)
  } finally {
    writer.close()
  }
  let snapshot
  try {
    assert.deepEqual(fs.readdirSync(root), ['hub.sqlite'])
    assert.equal(reader.prepare('SELECT content FROM entries').get().content, latest)
    assert.deepEqual(fs.readdirSync(root), ['hub.sqlite'])
    assert.equal(reader.prepare('PRAGMA query_only').get().query_only, 1)
    assert.throws(() => reader.exec('DELETE FROM entries'), /readonly/i)
    snapshot = path.dirname(reader.prepare('PRAGMA database_list').get().file)
    assert.notEqual(snapshot, root)
    if (process.platform !== 'win32') assert.equal(fs.statSync(snapshot).mode & 0o777, 0o700)
  } finally {
    reader.close()
  }
  assert.equal(fs.existsSync(snapshot), false)
  assert.deepEqual(fs.readdirSync(root), ['hub.sqlite'])
})

for (const mode of ['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY']) {
  rollbackTest(mode + ' rollback journal blocks spilled dirty pages until rollback', t => {
    const { dbPath, run } = fixture(t)
    const root = path.dirname(dbPath)
    const writer = openStore({ dbPath })
    const db = writer.db
    try {
      assert.equal(db.prepare('PRAGMA journal_mode=' + mode).get().journal_mode, mode.toLowerCase())
      db.exec(`
        PRAGMA cache_size=3;
        PRAGMA cache_spill=ON;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 64)
        INSERT INTO entries(id,scope,key,title,summary,content,sections_json,char_count,created_at,updated_at)
        SELECT i,'test',printf('%03d',i),'title','old-summary',printf('%01500d',0),'[]',1500,1,1 FROM seq;
        BEGIN IMMEDIATE;
        UPDATE entries SET summary='new-summary';
      `)
      const active = mode === 'MEMORY' ? ['hub.sqlite'] : ['hub.sqlite', 'hub.sqlite-journal']
      assert.deepEqual(fs.readdirSync(root).sort(), active)
      // Inspect the spill in the child so closing a raw file descriptor cannot release the writer's POSIX locks.
      const error = run(['index'], false, `
        import fs from 'node:fs'
        if (!fs.readFileSync(process.env.BOTS_CONTEXT_HUB_DB).includes('new-summary')) {
          throw Error('dirty pages must have reached the main file')
        }`)
      assert.equal(error.code, mode === 'MEMORY' ? 'SNAPSHOT_BUSY' : 'ROLLBACK_JOURNAL_ACTIVE')
      assert.match(error.message, /retry/i)
      assert.throws(() => openReadonlyDatabase(dbPath), { code: error.code })
      if (mode === 'MEMORY') {
        // Even after the same-process attempt, the writer's EXCLUSIVE lock must remain intact.
        assert.equal(run(['index'], false).code, 'SNAPSHOT_BUSY')
        const direct = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import { openReadonlyDatabase } from '${new URL('./store.mjs', import.meta.url).href}'
          try { openReadonlyDatabase(process.argv[1]).close() }
          catch (error) { console.log(error.code) }
        `, dbPath], { encoding: 'utf8' })
        assert.equal(direct.status, 0, direct.stderr)
        assert.equal(direct.stdout.trim(), 'SNAPSHOT_BUSY')
      }
      assert.deepEqual(fs.readdirSync(root).sort(), active)
      db.exec('ROLLBACK')
      const idle = mode === 'DELETE' ? ['hub.sqlite'] : active
      assert.deepEqual(fs.readdirSync(root).sort(), idle)
      if (mode === 'TRUNCATE') assert.equal(fs.statSync(dbPath + '-journal').size, 0)
      if (mode === 'PERSIST') assert.deepEqual(fs.readFileSync(dbPath + '-journal').subarray(0, 28), Buffer.alloc(28))
      const entries = run(['index', '--limit', '64']).entries
      assert.equal(entries.length, 64)
      assert.ok(entries.every(row => row.summary === 'old-summary'))
      const reader = openReadonlyDatabase(dbPath)
      try {
        assert.equal(reader.isTransaction, true)
        assert.equal(reader.prepare('PRAGMA query_only').get().query_only, 1)
        assert.equal(reader.prepare("SELECT count(*) AS n FROM entries WHERE summary='old-summary'").get().n, 64)
        assert.notEqual(reader.prepare('PRAGMA database_list').get().file, dbPath)
        // The copy releases its source lock before returning the isolated reader.
        db.exec("PRAGMA busy_timeout = 10; BEGIN EXCLUSIVE; UPDATE entries SET summary='later'")
        assert.equal(reader.prepare("SELECT count(*) AS n FROM entries WHERE summary='old-summary'").get().n, 64)
        db.exec('ROLLBACK')
      } finally { reader.close() }
      reader.close()
      assert.equal(reader.isOpen, false)
      db.exec('BEGIN EXCLUSIVE; ROLLBACK')
      assert.deepEqual(fs.readdirSync(root).sort(), idle)
    } finally { writer.close() }
  })
}

rollbackTest('OFF mode respects exclusive locks without a disk journal and cleans all attempts', t => {
  const { dbPath } = fixture(t)
  const scratch = path.join(path.dirname(dbPath), 'snapshots')
  fs.mkdirSync(scratch)
  t.mock.method(os, 'tmpdir', () => scratch)
  const attempts = t.mock.method(fs, 'mkdtempSync')
  const writer = openStore({ dbPath })
  try {
    writer.putEntry(doc)
    writer.db.enableDefensive?.(false)
    assert.equal(writer.db.prepare('PRAGMA journal_mode=OFF').get().journal_mode, 'off')
    writer.db.exec('BEGIN EXCLUSIVE')
    assert.throws(() => openReadonlyDatabase(dbPath), { code: 'SNAPSHOT_BUSY' })
    assert.equal(attempts.mock.callCount(), 3)
    assert.deepEqual(fs.readdirSync(scratch), [])
    writer.db.exec('ROLLBACK')
    const reader = openReadonlyDatabase(dbPath)
    try { assert.equal(reader.prepare('SELECT summary FROM entries').get().summary, doc.summary) }
    finally { reader.close() }
    assert.deepEqual(fs.readdirSync(scratch), [])
  } finally { writer.close() }
})

test('non-WAL reads work without Python via Node sqlite helper and fail closed when helper is unavailable', t => {
  const { dbPath, run } = fixture(t)
  const noPythonNoHead = `
    import child from 'node:child_process'
    import sqlite from 'node:sqlite'
    import { syncBuiltinESMExports } from 'node:module'
    const spawn = child.spawnSync
    child.spawnSync = (exe, ...args) => ['/usr/bin/python3', '/usr/bin/head'].includes(exe)
      ? { error: { code: 'ENOENT' }, status: null } : spawn(exe, ...args)
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(file, opts) {
        if (file === process.env.BOTS_CONTEXT_HUB_DB || !opts.readOnly) throw Error('unsafe fallback')
        super(file, opts)
      }
    }
    syncBuiltinESMExports()`
  const missingNodeHelper = `
    import child from 'node:child_process'
    import sqlite from 'node:sqlite'
    import { syncBuiltinESMExports } from 'node:module'
    const spawn = child.spawnSync
    child.spawnSync = (exe, args, ...rest) => exe === process.execPath && Array.isArray(args) && args[0] === '-e' && String(args[1]).includes('VACUUM INTO')
      ? { status: 2, stderr: 'UNSUPPORTED', stdout: '' } : spawn(exe, args, ...rest)
    sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
      constructor(file, opts) {
        if (file === process.env.BOTS_CONTEXT_HUB_DB || !opts.readOnly) throw Error('unsafe fallback')
        super(file, opts)
      }
    }
    syncBuiltinESMExports()`
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.close()
  assert.equal(run(['index'], true, noPythonNoHead).entries[0].summary, doc.summary)
  const other = new DatabaseSync(dbPath)
  try { other.exec('PRAGMA journal_mode=DELETE') } finally { other.close() }
  // Without /usr/bin/python3 or /usr/bin/head, non-WAL DELETE mode succeeds via Node 24 VACUUM INTO helper.
  assert.equal(run(['index'], true, noPythonNoHead).entries[0].summary, doc.summary)
  // When the Node helper itself reports UNSUPPORTED, fail closed with SNAPSHOT_UNSUPPORTED.
  assert.equal(run(['index'], false, missingNodeHelper).code, 'SNAPSHOT_UNSUPPORTED')
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['hub.sqlite'])

  // Windows stages snapshots in a private .tmp-snapshots directory (honoring an existing hub home) instead of using os.tmpdir() directly.
  const winDir = resolveSnapshotTempParent('C:\\Users\\demo\\.orca\\context-hub\\hub.sqlite', 'win32', {})
  assert.ok(winDir.endsWith('.tmp-snapshots'))
  assert.notEqual(winDir, os.tmpdir())
})

rollbackTest('source switched to WAL before the helper took the lock is resampled', t => {
  const { dbPath } = fixture(t)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.db.exec('PRAGMA journal_mode=DELETE')
  writer.close()
  const create = fs.mkdtempSync
  let attempts = 0
  t.mock.method(fs, 'mkdtempSync', (...args) => {
    if (++attempts === 1) {
      const other = new DatabaseSync(dbPath)
      try { other.exec("PRAGMA journal_mode=WAL; UPDATE entries SET summary='after switch'") }
      finally { other.close() }
    }
    return create(...args)
  })
  const reader = openReadonlyDatabase(dbPath)
  try {
    assert.equal(attempts, 2)
    assert.equal(reader.prepare('SELECT summary FROM entries').get().summary, 'after switch')
    assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  } finally { reader.close() }
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['hub.sqlite'])
})

for (const stage of ['exec', 'prepare']) {
  rollbackTest('switch from rollback to WAL at first ' + stage + ' leaves no source sidecars', t => {
    const { dbPath } = fixture(t)
    const writer = openStore({ dbPath })
    writer.putEntry(doc)
    writer.db.exec('PRAGMA journal_mode=DELETE')
    writer.close()
    const original = DatabaseSync.prototype[stage]
    let switched = false
    function switchMode() {
      switched = true
      const other = new DatabaseSync(dbPath)
      try { other.exec('PRAGMA journal_mode=WAL') } finally { other.close() }
      assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['hub.sqlite'])
    }
    t.mock.method(DatabaseSync.prototype, stage, function (sql) {
      if (!switched && stage === 'prepare' && sql.includes('sqlite_schema')) switchMode()
      const result = original.call(this, sql)
      if (!switched && stage === 'exec' && sql.includes('BEGIN DEFERRED')) switchMode()
      return result
    })
    const reader = openReadonlyDatabase(dbPath)
    try {
      assert.equal(switched, true)
      assert.notEqual(reader.prepare('PRAGMA database_list').get().file, dbPath)
      assert.equal(reader.prepare('SELECT summary FROM entries').get().summary, doc.summary)
      assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['hub.sqlite'])
    } finally { reader.close() }
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ['hub.sqlite'])
  })
}

rollbackTest('snapshot retries journal changes during validation and refuses partial or active headers', t => {
  const { dbPath } = fixture(t)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.db.exec('PRAGMA journal_mode=DELETE')
  writer.close()
  const journal = dbPath + '-journal'
  const prepare = DatabaseSync.prototype.prepare
  let attempts = 0
  const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('sqlite_schema')) {
      if (++attempts === 1) fs.writeFileSync(journal, '')
      else if (attempts === 2) fs.writeFileSync(journal, Buffer.alloc(28))
      else fs.unlinkSync(journal)
    }
    return prepare.call(this, sql)
  })
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'ROLLBACK_JOURNAL_ACTIVE' })
  assert.equal(attempts, 3)
  hook.mock.restore()
  fs.writeFileSync(journal, Buffer.alloc(27))
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'ROLLBACK_JOURNAL_ACTIVE' })
  const header = Buffer.alloc(28)
  header[27] = 1
  fs.writeFileSync(journal, header)
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'ROLLBACK_JOURNAL_ACTIVE' })
})

test('snapshot retries changes, bounds unstable or oversized copies, and removes all scratch directories', t => {
  const { dbPath } = fixture(t)
  const scratch = path.join(path.dirname(dbPath), 'private-tmp')
  fs.mkdirSync(scratch)
  t.mock.method(os, 'tmpdir', () => scratch)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  const read = fs.readSync
  let remainingChanges = 1
  const hook = t.mock.method(fs, 'readSync', (...args) => {
    const bytes = read(...args)
    if (remainingChanges > 0) {
      remainingChanges--
      writer.putEntry({ ...doc, content: 'commit ' + remainingChanges })
    }
    return bytes
  })
  try {
    const db = openReadonlyDatabase(dbPath)
    try {
      assert.equal(db.prepare('SELECT content FROM entries').get().content, 'commit 0')
      assert.equal(fs.readdirSync(scratch).length, 1)
    } finally { db.close() }
    assert.deepEqual(fs.readdirSync(scratch), [])
    remainingChanges = 4
    assert.throws(() => openReadonlyDatabase(dbPath), { code: 'DB_UNSTABLE' })
    assert.equal(remainingChanges, 1)
    assert.deepEqual(fs.readdirSync(scratch), [])
  } finally {
    hook.mock.restore()
    writer.close()
  }
  fs.truncateSync(dbPath, 256 * 1024 * 1024 + 1)
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'DB_TOO_LARGE' })
  fs.writeFileSync(dbPath, 'invalid'.repeat(100))
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'DB_INVALID' })
  const corrupt = Buffer.alloc(100)
  corrupt.writeUInt16BE(0x0202, 18)
  fs.writeFileSync(dbPath, corrupt)
  assert.throws(() => openReadonlyDatabase(dbPath), { code: 'ERR_SQLITE_ERROR' })
  assert.deepEqual(fs.readdirSync(scratch), [])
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

test('v0.4.0 CLI aligns all 6 read-only tool options and returns actionable NOT_FOUND / SECTION_NOT_FOUND diagnostics', t => {
  const { run, dbPath, env } = fixture(t)
  const store = openStore({ dbPath })
  try {
    store.putEntry({ scope: 'rel', key: 'doc-a', title: '水印方案', summary: 's1', content: '# 一\n水印与验收' })
    store.putEntry({ scope: 'rel', key: 'doc-b', title: '水印验收', summary: 's2', content: '# 一\n水印\n## 二\n验收' })
    store.patchSsot({ scope: 'rel', expected_version: 0, goal: 'g', add_decisions: ['d1', 'd2', 'd3'] })
  } finally {
    store.close()
  }

  const idxPage = run(['index', '--scope', 'rel', '--limit', '1', '--offset', '1'])
  assert.equal(idxPage.offset, 1)
  assert.equal(idxPage.count, 1)

  const searchPage = run(['search', '水印 验收', '--scope', 'rel', '--limit', '1', '--offset', '1'])
  assert.equal(searchPage.offset, 1)
  assert.equal(searchPage.count, 1)
  assert.equal(searchPage.total_count, 2)

  const ssotPage = run(['ssot-get', 'rel', '--list-offset', '1', '--list-limit', '1'])
  assert.deepEqual(ssotPage.decisions, ['d2'])
  assert.equal(ssotPage.lists.decisions.next_offset, 2)
  assert.equal(ssotPage.truncated_by_budget, true)

  const nf = run(['get', 'ctx://rel/doc-missing'], false)
  assert.equal(nf.code, 'NOT_FOUND')
  assert.ok(Array.isArray(nf.available_handles) && nf.available_handles.length === 2)

  const sf = run(['get', 'ctx://rel/doc-b', '--section', '9'], false)
  assert.equal(sf.code, 'SECTION_NOT_FOUND')
  assert.equal(sf.valid_section_range, '1..2')
  assert.equal(sf.available_sections.length, 2)

  const globalSkillsDir = env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR
  const vaultDir = env.BOTS_CONTEXT_HUB_SKILL_VAULT
  for (const id of ['custom-a', 'custom-b']) {
    const dir = path.join(globalSkillsDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: Custom test\n---\n# ${id}\nHello`)
  }
  archiveSkills(['custom-a'], { globalSkillsDir, vaultDir, aliasDirs: [] })

  const skSearch = run(['skill-search', 'custom', '--category', 'custom', '--limit', '1', '--offset', '1'])
  assert.equal(skSearch.total, 2)
  assert.equal(skSearch.offset, 1)
  assert.equal(skSearch.count, 1)
  assert.equal(skSearch.has_more, false)

  const skGetVault = run(['skill-get', 'custom-a', '--source', 'vault'])
  assert.equal(skGetVault.source, 'vault')
  const skGetGlobal = run(['skill-get', 'custom-b', '--source', 'global'])
  assert.equal(skGetGlobal.source, 'global')
})

test('Item 4: snapshot temp-dir ENOENT/EACCES maps to SNAPSHOT_IO_ERROR instead of DB_UNSTABLE or SNAPSHOT_UNSUPPORTED', t => {
  const { dbPath } = fixture(t)
  const root = path.dirname(dbPath)
  const writer = openStore({ dbPath })
  writer.putEntry(doc)
  writer.close()

  // Missing temp dir -> SNAPSHOT_IO_ERROR (never retried as DB_UNSTABLE)
  const missingTmp = path.join(root, 'does-not-exist-tmp')
  const tmpMock = t.mock.method(os, 'tmpdir', () => missingTmp)
  try {
    assert.throws(() => openReadonlyDatabase(dbPath), { code: 'SNAPSHOT_IO_ERROR' })
  } finally {
    tmpMock.mock.restore()
  }

  // Read-only temp dir on rollback-mode DB -> SNAPSHOT_IO_ERROR (never SNAPSHOT_UNSUPPORTED)
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const roTmp = path.join(root, 'readonly-tmp')
    fs.mkdirSync(roTmp, { mode: 0o500 })
    const roMock = t.mock.method(os, 'tmpdir', () => roTmp)
    try {
      const db = new DatabaseSync(dbPath)
      try { db.exec('PRAGMA journal_mode=DELETE') } finally { db.close() }
      assert.throws(() => openReadonlyDatabase(dbPath), { code: 'SNAPSHOT_IO_ERROR' })
    } finally {
      roMock.mock.restore()
      fs.chmodSync(roTmp, 0o700)
    }
  }
})
