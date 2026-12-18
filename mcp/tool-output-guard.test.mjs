// Unit & subprocess tests for zero-dependency Claude Code PostToolUse Bash output guard.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  processPostToolUsePayload,
  pruneToolLogs,
  TOOL_LOG_TTL_MS
} from './tool-output-guard.mjs'

const GUARD_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'tool-output-guard.mjs')

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bch-tool-guard-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const policyPath = path.join(root, 'context-guard-policy.json')
  const toolLogsDir = path.join(root, 'tool-logs')
  return { root, policyPath, toolLogsDir }
}

function writePolicy(policyPath, policy) {
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2), 'utf8')
}

function makeLargeBashOutput(middleNoiseLines = 400) {
  const head = `HEAD_MARKER_START\n${'H'.repeat(2100)}\n`
  const middleLines = []
  for (let i = 0; i < middleNoiseLines; i += 1) {
    if (i === 50) middleLines.push('FAIL src/auth.test.ts: assertion mismatch at line 42')
    else if (i === 120) middleLines.push('Error: ECONNREFUSED 127.0.0.1:9999')
    else if (i === 240) middleLines.push('Traceback (most recent call last): exit code 1')
    else middleLines.push(`noise line ${i}: ${'x'.repeat(45)}`)
  }
  const tail = `\n${'T'.repeat(3900)}\nTAIL_MARKER_END`
  return head + middleLines.join('\n') + tail
}

describe('mcp/tool-output-guard.mjs', () => {
  test('externalizes oversized Bash object tool_response preserving exact Bash schema, head/diagnostics/tail, and log path', (t) => {
    const { policyPath, toolLogsDir } = makeFixture(t)
    const rawStdout = makeLargeBashOutput()
    assert.ok(rawStdout.length > 12000)

    const result = processPostToolUsePayload(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: {
          stdout: rawStdout,
          stderr: 'minor stderr',
          interrupted: false,
          isImage: false,
          returnCodeInterpretation: 'non_zero'
        }
      },
      { policyPath, toolLogsDir }
    )

    assert.ok(result)
    assert.equal(result.hookSpecificOutput.hookEventName, 'PostToolUse')
    const updated = result.hookSpecificOutput.updatedToolOutput
    assert.equal(typeof updated, 'object')
    assert.equal(updated.interrupted, false)
    assert.equal(updated.isImage, false)
    assert.equal(updated.returnCodeInterpretation, 'non_zero')
    assert.equal(updated.stderr, 'minor stderr')
    assert.ok(updated.stdout.length < rawStdout.length)
    assert.match(updated.stdout, /HEAD_MARKER_START/)
    assert.match(updated.stdout, /FAIL src\/auth\.test\.ts/)
    assert.match(updated.stdout, /Error: ECONNREFUSED/)
    assert.match(updated.stdout, /Traceback \(most recent call last\)/)
    assert.match(updated.stdout, /TAIL_MARKER_END/)
    assert.match(updated.stdout, /sed -n '1,120p'/)
    assert.match(updated.stdout, /grep -nE/)

    const logFiles = fs.readdirSync(toolLogsDir).filter((f) => f.endsWith('.log'))
    assert.equal(logFiles.length, 1)
    const savedPath = path.join(toolLogsDir, logFiles[0])
    assert.ok(updated.stdout.includes(savedPath))
    const savedContent = fs.readFileSync(savedPath, 'utf8')
    assert.ok(savedContent.includes(rawStdout))
    assert.ok(savedContent.includes('minor stderr'))
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600)
    }
  })

  test('respects quality floor: never truncates Read, Edit, Write, Grep, Glob, MCP, or isImage Bash outputs', (t) => {
    const { policyPath, toolLogsDir } = makeFixture(t)
    const huge = 'Z'.repeat(30000)

    for (const toolName of ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'mcp__hub__ctx_get']) {
      const res = processPostToolUsePayload(
        { tool_name: toolName, tool_response: { stdout: huge, content: huge } },
        { policyPath, toolLogsDir }
      )
      assert.equal(res, null, `${toolName} must never be truncated`)
    }

    const imgRes = processPostToolUsePayload(
      { tool_name: 'Bash', tool_response: { stdout: huge, stderr: '', isImage: true, interrupted: false } },
      { policyPath, toolLogsDir }
    )
    assert.equal(imgRes, null)
    assert.equal(fs.existsSync(toolLogsDir), false)
  })

  test('honors policy presets: off skips completely, aggressive trims at 8000 chars, balanced allows <= 12000 chars', (t) => {
    const { policyPath, toolLogsDir } = makeFixture(t)
    const midOutput = 'M'.repeat(10000)

    // Balanced (default 12000): 10000 chars passes through untouched
    writePolicy(policyPath, { preset: 'balanced', bashMaxOutputChars: 12000 })
    assert.equal(
      processPostToolUsePayload({ tool_name: 'Bash', tool_response: { stdout: midOutput, stderr: '' } }, { policyPath, toolLogsDir }),
      null
    )

    // Aggressive (8000): 10000 chars gets externalized and trimmed
    writePolicy(policyPath, { preset: 'aggressive', bashMaxOutputChars: 8000 })
    const aggRes = processPostToolUsePayload(
      { tool_name: 'Bash', tool_response: { stdout: midOutput, stderr: '' } },
      { policyPath, toolLogsDir }
    )
    assert.ok(aggRes)
    assert.ok(aggRes.hookSpecificOutput.updatedToolOutput.stdout.length < midOutput.length)

    // Off: even 30000 chars passes through untouched
    writePolicy(policyPath, { preset: 'off', bashMaxOutputChars: 0 })
    assert.equal(
      processPostToolUsePayload({ tool_name: 'Bash', tool_response: { stdout: 'X'.repeat(30000), stderr: '' } }, { policyPath, toolLogsDir }),
      null
    )
  })

  test('prunes expired (>24h) and over-cap (>count / >bytes) logs while keeping newest file', (t) => {
    const { toolLogsDir } = makeFixture(t)
    fs.mkdirSync(toolLogsDir, { recursive: true })
    const now = 1_800_000_000_000

    // 1 expired file (>24h old)
    const expiredPath = path.join(toolLogsDir, 'old-expired.log')
    fs.writeFileSync(expiredPath, 'expired', 'utf8')
    const expiredTime = new Date(now - TOOL_LOG_TTL_MS - 60_000)
    fs.utimesSync(expiredPath, expiredTime, expiredTime)

    // 4 recent files (200 bytes each), test maxFiles=2 & maxTotalBytes=450
    for (let i = 1; i <= 4; i += 1) {
      const fp = path.join(toolLogsDir, `recent-${i}.log`)
      fs.writeFileSync(fp, 'A'.repeat(200), 'utf8')
      const mtime = new Date(now - (5 - i) * 1000)
      fs.utimesSync(fp, mtime, mtime)
    }

    const { removed } = pruneToolLogs(toolLogsDir, {
      nowMs: now,
      maxFiles: 2,
      maxTotalBytes: 450,
      keepFileName: 'recent-4.log'
    })
    assert.equal(removed, 3)
    const remaining = fs.readdirSync(toolLogsDir).sort()
    assert.deepEqual(remaining, ['recent-3.log', 'recent-4.log'])
  })

  test('CLI subprocess is strictly fail-open on corrupt/empty JSON and returns valid JSON for oversized Bash', (t) => {
    const { policyPath, toolLogsDir } = makeFixture(t)
    const env = {
      ...process.env,
      BOTS_CONTEXT_HUB_GUARD_POLICY_PATH: policyPath,
      BOTS_CONTEXT_HUB_TOOL_LOGS_DIR: toolLogsDir
    }

    for (const badInput of ['', '{corrupt json', 'null', '123', '[]']) {
      const r = spawnSync(process.execPath, [GUARD_SCRIPT], { input: badInput, env, encoding: 'utf8' })
      assert.equal(r.status, 0)
      assert.equal(r.stdout, '')
      assert.equal(r.stderr, '')
    }

    const hugePayload = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: makeLargeBashOutput(300)
    })
    const ok = spawnSync(process.execPath, [GUARD_SCRIPT], { input: hugePayload, env, encoding: 'utf8' })
    assert.equal(ok.status, 0)
    assert.equal(ok.stderr, '')
    const parsed = JSON.parse(ok.stdout)
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PostToolUse')
    assert.equal(typeof parsed.hookSpecificOutput.updatedToolOutput, 'string')
    assert.match(parsed.hookSpecificOutput.updatedToolOutput, /HEAD_MARKER_START/)
    assert.match(parsed.hookSpecificOutput.updatedToolOutput, /TAIL_MARKER_END/)
  })
})
