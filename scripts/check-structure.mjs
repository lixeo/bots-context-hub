#!/usr/bin/env node
// Zero-dependency repository structure gate:
//   1. Line count limit (<= 800 lines per code file)
//   2. Zero circular dependencies (DFS over relative static/dynamic imports & requires)
//   3. Strict layering boundaries (mcp/** -> src/** forbidden; src/** -> mcp/** facade-only)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_LINES = 800
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs', '.mts', '.js'])
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.orca', 'dist', 'out', 'coverage'])
const ALLOWED_SRC_TO_MCP_FACADES = new Set([
  'mcp/store.mjs',
  'mcp/skills-store.mjs',
  'mcp/shim-runtime.mjs'
])

function isCodeFile(name) {
  if (name.endsWith('.d.mts') || name.endsWith('.d.ts')) return true
  return CODE_EXTENSIONS.has(path.extname(name))
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/')
}

function walkCodeFiles(rootDir) {
  const results = []
  function visit(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        visit(path.join(dir, entry.name))
      } else if (entry.isFile() && isCodeFile(entry.name)) {
        results.push(toPosix(path.relative(rootDir, path.join(dir, entry.name))))
      }
    }
  }
  visit(rootDir)
  return results
}

function countLines(content) {
  if (!content.length) return 0
  let count = 0
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) count += 1
  }
  return content.charCodeAt(content.length - 1) === 10 ? count : count + 1
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'else', 'do', 'yield', 'await', 'export', 'default'
])
const REGEX_PRECEDING_CHARS = new Set([
  '', '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>'
])

function canStartRegexLiteral(lastSigChar, lastWord, prevRawChar) {
  if (prevRawChar === '<') return false
  if (lastWord && REGEX_PRECEDING_KEYWORDS.has(lastWord)) return true
  return REGEX_PRECEDING_CHARS.has(lastSigChar)
}

/**
 * Strip JS/TS single-line and block comments, mask template literals, and skip regex
 * literals (including `[...]` character classes and `\/` escapes) so quotes inside regexes
 * or comments never flip string scanning state or trigger false import matches.
 */
export function stripComments(source) {
  let out = ''
  let i = 0
  const n = source.length
  let lastSigChar = ''
  let lastWord = ''

  while (i < n) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    if (ch === '/' && next !== '/' && next !== '*' && canStartRegexLiteral(lastSigChar, lastWord, source[i - 1])) {
      // Scan regex literal /.../flags while respecting character classes [...] and \ escapes.
      let j = i + 1
      let inCharClass = false
      let closed = false
      while (j < n && source[j] !== '\n' && source[j] !== '\r') {
        const rc = source[j]
        if (rc === '\\' && j + 1 < n && source[j + 1] !== '\n' && source[j + 1] !== '\r') {
          j += 2
          continue
        }
        if (rc === '[') {
          inCharClass = true
        } else if (rc === ']' && inCharClass) {
          inCharClass = false
        } else if (rc === '/' && !inCharClass) {
          closed = true
          j += 1
          while (j < n && /[a-zA-Z]/.test(source[j])) j += 1
          break
        }
        j += 1
      }
      if (closed) {
        out += '/ /'
        i = j
        lastSigChar = '/'
        lastWord = ''
        continue
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      out += ch
      i += 1
      while (i < n) {
        const c = source[i]
        out += c
        i += 1
        if (c === '\\' && i < n) {
          out += source[i]
          i += 1
        } else if (c === quote) {
          break
        }
      }
      lastSigChar = quote
      lastWord = ''
      continue
    }
    if (ch === '`') {
      // Mask template literal contents (except newlines) so embedded code snippets
      // such as rendered shims or SQLite helper strings are not parsed as top-level imports.
      out += '` `'
      i += 1
      let braceDepth = 0
      while (i < n) {
        const c = source[i]
        if (c === '\\' && i + 1 < n) {
          if (source[i + 1] === '\n') out += '\n'
          i += 2
          continue
        }
        if (c === '$' && source[i + 1] === '{') {
          braceDepth += 1
          i += 2
          continue
        }
        if (c === '}' && braceDepth > 0) {
          braceDepth -= 1
          i += 1
          continue
        }
        if (c === '`' && braceDepth === 0) {
          i += 1
          break
        }
        if (c === '\n') out += '\n'
        i += 1
      }
      lastSigChar = '`'
      lastWord = ''
      continue
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j += 1
      const word = source.slice(i, j)
      out += word
      lastWord = word
      lastSigChar = word[word.length - 1]
      i = j
      continue
    }
    if (!/\s/.test(ch)) {
      lastSigChar = ch
      lastWord = ''
    }
    out += ch
    i += 1
  }
  return out
}

export function extractSpecifiers(source) {
  const cleaned = stripComments(source)
  const specs = new Set()
  const patterns = [
    // 1. Side-effect static imports (anchored to statement boundary).
    /(?:^|[;\n])\s*import\s+['"]([^'"\r\n]+)['"]/g,
    // 2. Static import/re-export with `from` (never crosses `;`, `=`, or declaration bodies).
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z0-9_$]+)?|\{[^};=]*\}|[A-Za-z0-9_$]+(?:\s*,\s*(?:\*\s+as\s+[A-Za-z0-9_$]+|\{[^};=]*\}))?)\s+from\s+['"]([^'"\r\n]+)['"]/g,
    // 3. Dynamic import() and CommonJS require() calls.
    /\bimport\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(cleaned)) !== null) {
      const spec = m[1].trim()
      if (spec.startsWith('./') || spec.startsWith('../')) {
        specs.add(spec)
      }
    }
  }
  return [...specs]
}

function resolveRelativeTarget(rootDir, fromRelPosix, specifier, fileSet) {
  const baseDir = path.posix.dirname(fromRelPosix)
  const raw = path.posix.normalize(path.posix.join(baseDir, specifier))
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    `${raw}.mjs`,
    `${raw}.mts`,
    `${raw}.d.mts`,
    `${raw}.js`,
    `${raw}/index.ts`,
    `${raw}/index.tsx`,
    `${raw}/index.mjs`,
    `${raw}/index.js`
  ]
  if (raw.endsWith('.js')) {
    const stem = raw.slice(0, -3)
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mjs`)
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate
    const abs = path.join(rootDir, candidate)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return candidate
  }
  return null
}

function findCycles(graph) {
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map()
  const stack = []
  const cycles = []
  const seenKeys = new Set()

  function dfs(node) {
    color.set(node, GRAY)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      const state = color.get(next) ?? WHITE
      if (state === GRAY) {
        const idx = stack.indexOf(next)
        const cycle = [...stack.slice(idx), next]
        const key = [...cycle.slice(0, -1)].sort().join('|')
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          cycles.push(cycle)
        }
      } else if (state === WHITE) {
        dfs(next)
      }
    }
    stack.pop()
    color.set(node, BLACK)
  }

  for (const node of [...graph.keys()].sort()) {
    if ((color.get(node) ?? WHITE) === WHITE) dfs(node)
  }
  return cycles
}

export function runStructureCheck(rootDir) {
  const files = walkCodeFiles(rootDir)
  const fileSet = new Set(files)
  const graph = new Map()
  const fileStats = []
  const lineViolations = []
  const layerViolations = []
  const unresolvedImports = []

  for (const rel of files) {
    const abs = path.join(rootDir, rel)
    const content = fs.readFileSync(abs, 'utf8')
    const lines = countLines(content)
    fileStats.push({ file: rel, lines })
    if (lines > MAX_LINES) {
      lineViolations.push({ file: rel, lines, maxLines: MAX_LINES })
    }

    const specs = extractSpecifiers(content)
    const edges = []
    for (const spec of specs) {
      const target = resolveRelativeTarget(rootDir, rel, spec, fileSet)
      if (!target) {
        unresolvedImports.push({ file: rel, specifier: spec })
        continue
      }
      edges.push(target)

      // Layer rule 1: mcp/** must never import src/**
      if (rel.startsWith('mcp/') && target.startsWith('src/')) {
        layerViolations.push({
          rule: 'mcp_no_src',
          from: rel,
          to: target,
          message: 'mcp/** must not import from src/**'
        })
      }
      // Layer rule 2: src/** may only import the 3 top-level mcp/ facades
      if (rel.startsWith('src/') && target.startsWith('mcp/') && !ALLOWED_SRC_TO_MCP_FACADES.has(target)) {
        layerViolations.push({
          rule: 'src_mcp_facade_only',
          from: rel,
          to: target,
          message: `src/** may only import mcp/ top-level facades (${[...ALLOWED_SRC_TO_MCP_FACADES].join(', ')})`
        })
      }
    }
    graph.set(rel, [...new Set(edges)].sort())
  }

  const cycles = findCycles(graph)
  const sortedByLines = [...fileStats].sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file))
  const maxFile = sortedByLines[0] ?? { file: null, lines: 0 }
  const totalViolations =
    lineViolations.length + layerViolations.length + cycles.length + unresolvedImports.length

  return {
    ok: totalViolations === 0,
    maxLinesAllowed: MAX_LINES,
    totalFiles: files.length,
    maxFile,
    topFiles: sortedByLines.slice(0, 10),
    violations: {
      lineLimit: lineViolations,
      cycles,
      layering: layerViolations,
      unresolvedImports
    },
    totalViolations
  }
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirect) {
  const jsonMode = process.argv.includes('--json')
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const report = runStructureCheck(rootDir)
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `Structure check: ${report.ok ? 'PASS' : 'FAIL'} (${report.totalFiles} files, max ${report.maxFile.lines} lines in ${report.maxFile.file}, limit ${report.maxLinesAllowed})`
    )
    if (!report.ok) {
      if (report.violations.lineLimit.length) {
        console.error('Line limit violations:')
        for (const v of report.violations.lineLimit) console.error(`  - ${v.file}: ${v.lines} > ${v.maxLines}`)
      }
      if (report.violations.cycles.length) {
        console.error('Circular dependencies:')
        for (const c of report.violations.cycles) console.error(`  - ${c.join(' -> ')}`)
      }
      if (report.violations.layering.length) {
        console.error('Layering violations:')
        for (const v of report.violations.layering) console.error(`  - ${v.from} -> ${v.to}: ${v.message}`)
      }
      if (report.violations.unresolvedImports.length) {
        console.error('Unresolved relative imports:')
        for (const v of report.violations.unresolvedImports) console.error(`  - ${v.file}: ${v.specifier}`)
      }
    }
  }
  process.exitCode = report.ok ? 0 : 1
}
