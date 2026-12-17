// Shared isolated temp-root, env cleanup, and shell tokenization helpers for worker tests (non-.test. helper).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert } from 'orca/testing'
import * as main from '../worker'

export const ENV_KEYS = [
  'BOTS_CONTEXT_HUB_HOME',
  'BOTS_CONTEXT_HUB_DB',
  'BOTS_CONTEXT_HUB_BOTS_DIR',
  'BOTS_CONTEXT_HUB_ORCA_APPDATA',
  'BOTS_CONTEXT_HUB_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR',
  'BOTS_CONTEXT_HUB_ALIAS_DIRS',
  'BOTS_CONTEXT_HUB_SKILL_VAULT',
  'BOTS_CONTEXT_HUB_ACTIVE_BOTS',
  'BOTS_CONTEXT_HUB_NOW_ISO',
  'BOTS_CONTEXT_HUB_NODE_PATH',
  'ORCA_CLI_COMMAND',
  'ORCA_USER_DATA_PATH',
  'ORCA_DEV_USER_DATA_PATH',
  'ORCA_PROFILE',
  'XDG_CONFIG_HOME'
] as const

const savedEnv = new Map<string, string | undefined>()
const tempDirs: string[] = []

export function createTempRoot(): string {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-worker-'))
  process.env.BOTS_CONTEXT_HUB_HOME = path.join(dir, 'hub-home-test')
  process.env.BOTS_CONTEXT_HUB_SKILL_VAULT = path.join(dir, 'vault-test')
  process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS = '[]'
  process.env.BOTS_CONTEXT_HUB_SKILLS_DIR = path.join(dir, 'skills-test')
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  main.resetMcpNodeRuntimeCache()
  main.resetOrcaCliCache()
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  savedEnv.clear()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Mirrors Orca's `tokenizeCustomCommandTemplate(template, backslash)` rules for both
 * POSIX ('escape') and Windows ('literal') modes, verifying exact tokens and `divergesFromShell === false`.
 */
export function tokenizeOrcaCommand(
  template: string,
  backslash: 'escape' | 'literal'
): { ok: boolean; tokens: string[]; divergesFromShell: boolean; unquotedShellSyntax: boolean } {
  const backslashEscapes = backslash === 'escape'
  const shellSyntaxRe = /[|&;<>(){}[\]*?!]/
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let divergesFromShell = false
  let unquotedShellSyntax = false
  let anyDiverges = false
  let anyUnquotedShell = false
  let quote: '"' | "'" | null = null

  for (let i = 0; i < template.length; ) {
    const ch = template[i]
    if (quote) {
      if (backslashEscapes && ch === '\\' && quote === '"' && i + 1 < template.length) {
        divergesFromShell ||= !'$`"\\'.includes(template[i + 1])
        current += template[i + 1]
        i += 2
        continue
      }
      divergesFromShell ||=
        quote === '"' && (ch === '`' || (ch === '$' && '({'.includes(template[i + 1] ?? '\0')))
      if (ch === quote) {
        quote = null
        inToken = true
        i += 1
        continue
      }
      current += ch
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      i += 1
      continue
    }
    if (backslashEscapes && ch === '\\' && i + 1 < template.length) {
      divergesFromShell ||= template[i + 1] === '\n'
      current += template[i + 1]
      inToken = true
      i += 2
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        anyDiverges ||= divergesFromShell
        anyUnquotedShell ||= unquotedShellSyntax
        current = ''
        inToken = false
        divergesFromShell = false
        unquotedShellSyntax = false
      }
      i += 1
      continue
    }
    divergesFromShell ||= backslashEscapes && ch === '\\' && i + 1 >= template.length
    divergesFromShell ||=
      ';&|<>`'.includes(ch) ||
      (ch === '#' && !inToken) ||
      (ch === '$' && '({\'"'.includes(template[i + 1] ?? '\0'))
    unquotedShellSyntax ||= shellSyntaxRe.test(ch)
    current += ch
    inToken = true
    i += 1
  }
  if (quote) {
    return { ok: false, tokens: [], divergesFromShell: true, unquotedShellSyntax: true }
  }
  if (inToken) {
    tokens.push(current)
    anyDiverges ||= divergesFromShell
    anyUnquotedShell ||= unquotedShellSyntax
  }
  return { ok: true, tokens, divergesFromShell: anyDiverges, unquotedShellSyntax: anyUnquotedShell }
}

/**
 * Mirrors Windows PowerShell 5.1 single-quoted argument passing to a native Win32 process (CommandLineToArgvW).
 */
export function parsePs51BotToolsAddArgv(cmd: string): string[] {
  const prefix = 'orca bot tools add '
  assert.ok(cmd.startsWith(prefix))
  const rest = cmd.slice(prefix.length)
  const rawTokens: string[] = []

  for (let i = 0; i < rest.length; ) {
    while (i < rest.length && /\s/.test(rest[i])) i += 1
    if (i >= rest.length) break
    if (rest[i] === "'") {
      let val = ''
      i += 1
      let closed = false
      while (i < rest.length) {
        const ch = rest[i]
        if ("'\u2018\u2019\u201a\u201b".includes(ch)) {
          if (i + 1 < rest.length && rest[i + 1] === ch) {
            val += ch
            i += 2
            continue
          }
          if (ch === "'") {
            closed = true
            i += 1
            break
          }
          throw new Error(`Unescaped Unicode single quote in PS5.1 literal: ${ch}`)
        }
        val += ch
        i += 1
      }
      assert.equal(closed, true, 'Unclosed PS5.1 single-quoted argument')
      rawTokens.push(val)
    } else {
      let val = ''
      while (i < rest.length && !/\s/.test(rest[i])) val += rest[i++]
      rawTokens.push(val)
    }
  }

  // Decode each token as PowerShell 5.1 -> Win32 CommandLineToArgvW
  return rawTokens.map((psVal) => {
    const cmdLine = /\s/.test(psVal) ? `"${psVal}"` : psVal
    let out = ''
    for (let i = 0; i < cmdLine.length; ) {
      if (cmdLine[i] === '\\') {
        let bs = 0
        while (i < cmdLine.length && cmdLine[i] === '\\') {
          bs += 1
          i += 1
        }
        if (i < cmdLine.length && cmdLine[i] === '"') {
          out += '\\'.repeat(Math.floor(bs / 2))
          if (bs % 2 === 1) out += '"'
          i += 1
        } else {
          out += '\\'.repeat(bs)
        }
      } else if (cmdLine[i] === '"') {
        i += 1
      } else {
        out += cmdLine[i++]
      }
    }
    return out
  })
}
