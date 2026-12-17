// Regression tests for scripts/check-structure.mjs (B2 cross-statement swallow & false positives,
// N1 regex-literal quote handling, 801-line limit, cycle detection, and layering boundaries).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractSpecifiers, runStructureCheck } from './check-structure.mjs'

function makeFixtureRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-struct-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return root
}

test('B2: side-effect import between export declaration and re-export is never swallowed', (t) => {
  const src = [
    'export const X = 1',
    'import "../src/plugin-paths.ts"',
    'export { openStore } from "./store.mjs"'
  ].join('\n')
  const specs = extractSpecifiers(src)
  assert.ok(specs.includes('../src/plugin-paths.ts'))
  assert.ok(specs.includes('./store.mjs'))

  const root = makeFixtureRepo(t, {
    'src/plugin-paths.ts': 'export const ROOT = "."\n',
    'mcp/store.mjs': 'export function openStore() { return null }\n',
    'mcp/swallow.mjs': `${src}\n`
  })
  const report = runStructureCheck(root)
  assert.equal(report.ok, false)
  assert.equal(report.violations.layering.length, 1)
  assert.equal(report.violations.layering[0].rule, 'mcp_no_src')
  assert.equal(report.violations.layering[0].from, 'mcp/swallow.mjs')
  assert.equal(report.violations.layering[0].to, 'src/plugin-paths.ts')
})

test('B2: string literal containing "from \'./nonexistent.mjs\'" does not trigger false positive', (t) => {
  const src = [
    'export const msg = "copied from \'./nonexistent.mjs\'"',
    'export const other = \'imported from "./also-missing.mjs"\'',
    'export { ok } from "./real.mjs"'
  ].join('\n')
  assert.deepEqual(extractSpecifiers(src), ['./real.mjs'])

  const root = makeFixtureRepo(t, {
    'src/real.mjs': 'export const ok = true\n',
    'src/caller.mjs': `${src}\n`
  })
  const report = runStructureCheck(root)
  assert.equal(report.ok, true)
  assert.equal(report.totalViolations, 0)
})

test('N1: regex literal containing an unmatched quote does not corrupt comment/import scanning', (t) => {
  const src = [
    'const UNSAFE = /[\\r\\n\\0%!"]/',
    'const ESCAPED = /foo\\/bar"baz/g',
    '// import "../src/commented-out.ts"',
    'import "../src/plugin-paths.ts"'
  ].join('\n')
  assert.deepEqual(extractSpecifiers(src), ['../src/plugin-paths.ts'])

  const root = makeFixtureRepo(t, {
    'src/plugin-paths.ts': 'export const ROOT = "."\n',
    'mcp/regex-edge.mjs': `${src}\n`
  })
  const report = runStructureCheck(root)
  assert.equal(report.ok, false)
  assert.equal(report.violations.unresolvedImports.length, 0)
  assert.equal(report.violations.layering.length, 1)
  assert.equal(report.violations.layering[0].to, 'src/plugin-paths.ts')
})

test('structure gate enforces <= 800 lines, zero cycles, and src -> mcp facade-only boundary', (t) => {
  const root = makeFixtureRepo(t, {
    'mcp/store.mjs': 'export const STORE = 1\n',
    'mcp/store/client.mjs': 'export const CLIENT = 1\n',
    'src/ok-facade.ts': 'import { STORE } from "../mcp/store.mjs"\nexport const x = STORE\n',
    'src/bad-deep.ts': 'import { CLIENT } from "../mcp/store/client.mjs"\nexport const y = CLIENT\n',
    'src/cycle-a.ts': 'import { b } from "./cycle-b"\nexport const a = b\n',
    'src/cycle-b.ts': 'import { a } from "./cycle-a"\nexport const b = a\n',
    'src/too-long.ts': `${Array.from({ length: 801 }, (_, i) => `const line${i} = ${i}`).join('\n')}\n`,
    'src/exact-800.ts': `${Array.from({ length: 800 }, (_, i) => `const ok${i} = ${i}`).join('\n')}\n`
  })
  const report = runStructureCheck(root)
  assert.equal(report.ok, false)
  assert.deepEqual(
    report.violations.lineLimit.map((v) => ({ file: v.file, lines: v.lines })),
    [{ file: 'src/too-long.ts', lines: 801 }]
  )
  assert.equal(report.violations.cycles.length, 1)
  assert.equal(report.violations.layering.length, 1)
  assert.equal(report.violations.layering[0].rule, 'src_mcp_facade_only')
  assert.equal(report.violations.layering[0].from, 'src/bad-deep.ts')
  assert.equal(report.violations.layering[0].to, 'mcp/store/client.mjs')
})
