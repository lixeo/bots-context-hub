// Shared test helpers for MCP store, server, and skills suites (non-.test. helper module).
import assert from 'node:assert/strict'
import childProcess, { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const SERVER_PATH = path.resolve(__dirname, '..', 'server.mjs')

export const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

export function makeTempDb(name = 'hub.sqlite') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-test-'))
  tempDirs.push(dir)
  return path.join(dir, 'nested', name)
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

export function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

export const VALID_INIT_2025 = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' }
}

export const VALID_INIT_2024 = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'test-client', version: '1.0.0' }
}

export function createMcpClient(dbPath, extraEnv = {}, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, SERVER_PATH], {
    env: { ...process.env, BOTS_CONTEXT_HUB_DB: dbPath, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let stdoutBuf = Buffer.alloc(0)
  const pending = new Map()
  const nullIdQueue = []
  const nullIdWaiters = []
  const wireFrameByteSizes = []

  function dispatchMessage(msg, frameBytes) {
    wireFrameByteSizes.push(frameBytes)
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id)
      pending.delete(msg.id)
      resolve({ msg, frameBytes })
      return
    }
    if (nullIdWaiters.length > 0) {
      const waiter = nullIdWaiters.shift()
      waiter({ msg, frameBytes })
    } else {
      nullIdQueue.push({ msg, frameBytes })
    }
  }

  child.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk])
    while (stdoutBuf.length > 0) {
      const prefix = stdoutBuf.subarray(0, Math.min(stdoutBuf.length, 32)).toString('ascii')
      if (/^content-length\s*:/i.test(prefix)) {
        const sep = stdoutBuf.indexOf('\r\n\r\n')
        if (sep === -1) break
        const header = stdoutBuf.subarray(0, sep).toString('ascii')
        const m = header.match(/content-length\s*:\s*(\d+)/i)
        const len = Number(m[1])
        const totalFrameBytes = sep + 4 + len
        if (stdoutBuf.length < totalFrameBytes) break
        const body = stdoutBuf.subarray(sep + 4, totalFrameBytes).toString('utf8')
        stdoutBuf = stdoutBuf.subarray(totalFrameBytes)
        dispatchMessage(JSON.parse(body), totalFrameBytes)
      } else {
        const nl = stdoutBuf.indexOf(0x0a)
        if (nl === -1) break
        const totalFrameBytes = nl + 1
        const line = stdoutBuf.subarray(0, nl).toString('utf8').trim()
        stdoutBuf = stdoutBuf.subarray(totalFrameBytes)
        if (line) dispatchMessage(JSON.parse(line), totalFrameBytes)
      }
    }
  })

  const exitPromise = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode)
      return
    }
    child.once('exit', (code) => resolve(code))
  })

  let nextId = 1
  let closed = false
  return {
    wireFrameByteSizes,
    request(method, params = {}, framing = 'ndjson') {
      const id = nextId++
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`Timeout waiting for ${method} (stderr: ${stderr})`))
        }, 8000)
        pending.set(id, {
          resolve: (res) => {
            clearTimeout(timer)
            resolve(res)
          }
        })
        if (framing === 'content-length') {
          const bytes = Buffer.byteLength(payload, 'utf8')
          child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${payload}`)
        } else {
          child.stdin.write(`${payload}\n`)
        }
      })
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    writeRaw(data) {
      child.stdin.write(data)
    },
    nextNullIdMessage() {
      if (nullIdQueue.length > 0) return Promise.resolve(nullIdQueue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for null-id response (stderr: ${stderr})`)), 5000)
        nullIdWaiters.push((res) => {
          clearTimeout(timer)
          resolve(res)
        })
      })
    },
    async close() {
      if (!closed) {
        closed = true
        child.stdin.end()
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill()
      }, 3000)
      const code = await exitPromise
      clearTimeout(timer)
      return { stderr, code }
    }
  }
}

export function createIsolatedSkillEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bots-context-hub-skills-'))
  tempDirs.push(root)
  const globalSkillsDir = path.join(root, 'global-skills')
  const aliasClaudeDir = path.join(root, 'alias-claude')
  const aliasGeminiDir = path.join(root, 'alias-gemini')
  const vaultDir = path.join(root, 'skill-vault')
  const botsDir = path.join(root, 'bots')
  const dbPath = path.join(root, 'context-hub', 'hub.sqlite')
  fs.mkdirSync(globalSkillsDir, { recursive: true })
  fs.mkdirSync(aliasClaudeDir, { recursive: true })
  fs.mkdirSync(aliasGeminiDir, { recursive: true })
  fs.mkdirSync(botsDir, { recursive: true })
  const opts = {
    globalSkillsDir,
    aliasDirs: [aliasClaudeDir, aliasGeminiDir],
    vaultDir,
    botsDir
  }
  const env = {
    BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR: globalSkillsDir,
    BOTS_CONTEXT_HUB_ALIAS_DIRS: JSON.stringify([aliasClaudeDir, aliasGeminiDir]),
    BOTS_CONTEXT_HUB_SKILL_VAULT: vaultDir,
    BOTS_CONTEXT_HUB_BOTS_DIR: botsDir
  }
  return { root, dbPath, globalSkillsDir, aliasClaudeDir, aliasGeminiDir, vaultDir, botsDir, opts, env }
}

export function seedSkill(rootDir, skillId, content, extras = {}) {
  const dir = path.join(rootDir, skillId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8')
  if (extras.references) {
    for (const [rel, text] of Object.entries(extras.references)) {
      const refFile = path.join(dir, 'references', rel)
      fs.mkdirSync(path.dirname(refFile), { recursive: true })
      fs.writeFileSync(refFile, text, 'utf8')
    }
  }
  if (extras.scripts) {
    for (const [rel, text] of Object.entries(extras.scripts)) {
      const scriptFile = path.join(dir, 'scripts', rel)
      fs.mkdirSync(path.dirname(scriptFile), { recursive: true })
      fs.writeFileSync(scriptFile, text, 'utf8')
    }
  }
  return dir
}

export function abortSkillOperation(fx, operation, kind, target) {
  async function childMain() {
    const { default: fs } = await import('node:fs')
    const { default: path } = await import('node:path')
    const { default: childProcess } = await import('node:child_process')
    const { syncBuiltinESMExports } = await import('node:module')
    const [moduleUrl, opts, kind, target, action, selection] = JSON.parse(process.argv[1])
    const skills = await import(moduleUrl)
    const mkdir = fs.mkdirSync
    const write = fs.writeFileSync
    const rename = fs.renameSync
    const move = childProcess.spawnSync
    fs.mkdirSync = (dir, ...args) => {
      const result = mkdir(dir, ...args)
      if (kind === 'workspace' && path.basename(dir).startsWith('.orca-skill-txn-')) process.exit(41)
      return result
    }
    fs.writeFileSync = (file, ...args) => {
      const result = write(file, ...args)
      if (kind === 'copy' && typeof file === 'string' && path.basename(file) === 'SKILL.md') process.exit(41)
      return result
    }
    fs.renameSync = (from, to) => {
      if (kind === 'intent-temp' && to === target) process.exit(41)
      const result = rename(from, to)
      if (kind === 'intent' && to === target &&
          JSON.parse(fs.readFileSync(to, 'utf8')).archived[selection[0][0]]?.operation) process.exit(41)
      return result
    }
    childProcess.spawnSync = (...args) => {
      const result = move(...args)
      if (kind === 'publish' && result.status === 0 && args[2]?.env?.BCH_MOVE_DESTINATION === target) process.exit(41)
      return result
    }
    syncBuiltinESMExports()
    skills[action](...selection, opts)
  }
  const moduleUrl = new URL('../skills-store.mjs', import.meta.url).href
  const crash = spawnSync(process.execPath, ['--input-type=module', '--eval', '(' + childMain.toString() + ')()',
    JSON.stringify([moduleUrl, fx.opts, kind, target, ...operation])], { timeout: 15000, windowsHide: true })
  assert.equal(crash.status, 41)
}

export function interceptNativeMove(t, target, beforeMove) {
  const original = childProcess.spawnSync
  const mock = t.mock.method(childProcess, 'spawnSync', (...args) => {
    if (args[2]?.env?.BCH_MOVE_DESTINATION === target) {
      const result = beforeMove()
      if (result) return result
    }
    return original(...args)
  })
  syncBuiltinESMExports()
  return () => {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
}
