#!/usr/bin/env node
// Zero-dependency Claude Code PostToolUse guard for oversized Bash outputs.
// Strictly fail-open: only externalizes & trims oversized Bash text outputs; never touches Read/Edit/Write/Grep/Glob.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_PRESET_THRESHOLDS = Object.freeze({
  balanced: 12000,
  aggressive: 8000,
  off: 0
})

export const HEAD_KEEP_CHARS = 2000
export const TAIL_KEEP_CHARS = 4000
export const MAX_DIAGNOSTIC_LINES = 25
export const MAX_DIAGNOSTIC_LINE_CHARS = 240
export const TOOL_LOG_TTL_MS = 24 * 60 * 60 * 1000
export const TOOL_LOG_MAX_FILES = 100
export const TOOL_LOG_MAX_TOTAL_BYTES = 50 * 1024 * 1024
export const DIAGNOSTIC_LINE_RE =
  /\b(error|err|fail|failed|failure|exception|traceback|assert|panic|fatal|pass|passed|skipped|exit code|errno|warning)\b/i

const MAX_POLICY_BYTES = 64 * 1024
const MAX_STDIN_BYTES = 64 * 1024 * 1024

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function safeHeadSlice(text, maxChars) {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return text.slice(0, end)
}

function safeTailSliceWithStart(text, maxChars, minStart = 0) {
  let start = Math.max(minStart, text.length - maxChars)
  if (
    start > minStart &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1
  }
  return { start, text: text.slice(start) }
}

export function resolvePolicyPath(options = {}) {
  if (typeof options.policyPath === 'string' && options.policyPath.trim()) {
    return path.resolve(options.policyPath.trim())
  }
  const envPath = process.env.BOTS_CONTEXT_HUB_GUARD_POLICY_PATH?.trim()
  if (envPath) return path.resolve(envPath)
  return path.join(os.homedir(), '.orca', 'context-hub', 'context-guard-policy.json')
}

export function resolveToolLogsDir(options = {}) {
  if (typeof options.toolLogsDir === 'string' && options.toolLogsDir.trim()) {
    return path.resolve(options.toolLogsDir.trim())
  }
  const envDir = process.env.BOTS_CONTEXT_HUB_TOOL_LOGS_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  return path.join(os.homedir(), '.orca', 'context-hub', 'tool-logs')
}

export function readGuardThreshold(options = {}) {
  const fallback = { preset: 'balanced', thresholdChars: DEFAULT_PRESET_THRESHOLDS.balanced }
  const policyPath = resolvePolicyPath(options)
  try {
    const stat = fs.lstatSync(policyPath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_POLICY_BYTES) return fallback
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'))
    if (!isPlainObject(parsed)) return fallback
    const preset = parsed.preset === 'balanced' || parsed.preset === 'aggressive' || parsed.preset === 'off'
      ? parsed.preset
      : 'balanced'
    if (preset === 'off') return { preset: 'off', thresholdChars: 0 }
    const configured = Number(parsed.bashMaxOutputChars)
    const thresholdChars =
      Number.isSafeInteger(configured) && configured >= 1000 && configured <= 256000
        ? configured
        : DEFAULT_PRESET_THRESHOLDS[preset]
    return { preset, thresholdChars }
  } catch {
    return fallback
  }
}

export function pruneToolLogs(logsDir, options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const ttlMs = typeof options.ttlMs === 'number' && options.ttlMs > 0 ? options.ttlMs : TOOL_LOG_TTL_MS
  const maxFiles = typeof options.maxFiles === 'number' && options.maxFiles > 0 ? options.maxFiles : TOOL_LOG_MAX_FILES
  const maxTotalBytes =
    typeof options.maxTotalBytes === 'number' && options.maxTotalBytes > 0
      ? options.maxTotalBytes
      : TOOL_LOG_MAX_TOTAL_BYTES
  const keepFileName = typeof options.keepFileName === 'string' ? options.keepFileName : null

  let entries
  try {
    entries = fs.readdirSync(logsDir, { withFileTypes: true })
  } catch {
    return { removed: 0 }
  }

  const files = []
  for (const entry of entries) {
    if (!entry.name.endsWith('.log') || entry.isSymbolicLink() || !entry.isFile()) continue
    const fullPath = path.join(logsDir, entry.name)
    try {
      const st = fs.lstatSync(fullPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      files.push({ name: entry.name, fullPath, mtimeMs: st.mtimeMs, size: st.size })
    } catch {
      // Skip vanished files.
    }
  }

  let removed = 0
  const retained = []
  for (const file of files) {
    if (file.name !== keepFileName && nowMs - file.mtimeMs > ttlMs) {
      try {
        fs.unlinkSync(file.fullPath)
        removed += 1
        continue
      } catch {
        // Ignore removal errors.
      }
    }
    retained.push(file)
  }

  // Sort oldest first so we evict oldest logs when over count or byte cap.
  retained.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  let totalFiles = retained.length
  let totalBytes = retained.reduce((sum, f) => sum + f.size, 0)

  for (const file of retained) {
    if (totalFiles <= maxFiles && totalBytes <= maxTotalBytes) break
    if (file.name === keepFileName) continue
    try {
      fs.unlinkSync(file.fullPath)
      totalFiles -= 1
      totalBytes -= file.size
      removed += 1
    } catch {
      // Ignore removal errors.
    }
  }
  return { removed }
}

export function writeExternalToolLog(rawText, options = {}) {
  try {
    const logsDir = resolveToolLogsDir(options)
    const nowMs =
      typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? Math.trunc(options.nowMs) : Date.now()
    const existingDir = fs.lstatSync(logsDir, { throwIfNoEntry: false })
    if (existingDir && (existingDir.isSymbolicLink() || !existingDir.isDirectory())) {
      return null
    }
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })
    const dirStat = fs.lstatSync(logsDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null

    const rand = crypto.randomBytes(4).toString('hex')
    const fileName = `${nowMs}-${rand}.log`
    const logPath = path.join(logsDir, fileName)
    fs.writeFileSync(logPath, rawText, { encoding: 'utf8', mode: 0o600 })
    try {
      if (process.platform !== 'win32') fs.chmodSync(logPath, 0o600)
    } catch {
      // Best-effort permission tightening.
    }
    try {
      pruneToolLogs(logsDir, { ...options, nowMs, keepFileName: fileName })
    } catch {
      // Best-effort log pruning.
    }
    return logPath
  } catch {
    return null
  }
}

function shellQuoteHint(filePath) {
  if (process.platform === 'win32') {
    return `"${filePath.replaceAll('"', '\\"')}"`
  }
  return `'${filePath.replaceAll("'", "'\\''")}'`
}

export function buildHighFidelitySummary(text, logPath, options = {}) {
  const headChars = options.headChars ?? HEAD_KEEP_CHARS
  const tailChars = options.tailChars ?? TAIL_KEEP_CHARS
  const maxDiagLines = options.maxDiagnosticLines ?? MAX_DIAGNOSTIC_LINES
  const totalChars = text.length
  const totalLines = totalChars === 0 ? 0 : text.split(/\r?\n/).length

  const head = safeHeadSlice(text, headChars)
  const tailSlice = safeTailSliceWithStart(text, tailChars, head.length)
  const tail = tailSlice.text
  // Keep middleEnd strictly aligned with UTF-16 surrogate pairs so middle never ends on a lone high surrogate.
  let middleEnd = tailSlice.start
  if (
    middleEnd > head.length &&
    middleEnd <= text.length &&
    isHighSurrogate(text.charCodeAt(middleEnd - 1)) &&
    (middleEnd === text.length || isLowSurrogate(text.charCodeAt(middleEnd)))
  ) {
    middleEnd -= 1
  }
  const middle = middleEnd > head.length ? text.slice(head.length, middleEnd) : ''

  const diagnosticLines = []
  if (middle.length > 0 && maxDiagLines > 0) {
    const seen = new Set()
    const rawLines = middle.split(/\r?\n/)
    for (const rawLine of rawLines) {
      if (diagnosticLines.length >= maxDiagLines) break
      const trimmed = rawLine.trim()
      if (!trimmed || !DIAGNOSTIC_LINE_RE.test(trimmed)) continue
      const compact =
        trimmed.length > MAX_DIAGNOSTIC_LINE_CHARS
          ? `${safeHeadSlice(trimmed, MAX_DIAGNOSTIC_LINE_CHARS - 3)}...`
          : trimmed
      if (seen.has(compact)) continue
      seen.add(compact)
      diagnosticLines.push(compact)
    }
  }

  const parts = [head]
  const omittedChars = Math.max(0, middleEnd - head.length)
  if (diagnosticLines.length > 0) {
    parts.push(
      `\n... [trimmed ${omittedChars} middle chars; ${diagnosticLines.length} diagnostic lines preserved] ...\n` +
        diagnosticLines.join('\n') +
        '\n... [tail] ...\n'
    )
  } else {
    parts.push(`\n... [trimmed ${omittedChars} middle chars] ...\n`)
  }
  parts.push(tail)

  const quotedPath = shellQuoteHint(logPath)
  parts.push(
    `\n\n[bots-context-hub tool-output-guard] Original Bash output (${totalChars} chars, ${totalLines} lines) saved to: ${logPath}\n` +
      `Inspect specific lines with: sed -n '1,120p' ${quotedPath}  |  grep -nE 'error|fail|warn' ${quotedPath}`
  )
  return parts.join('')
}

/**
 * Pure entry point for PostToolUse hook payload processing.
 * Returns a Claude Code PostToolUse JSON response object when trimming applies, or null to pass through untouched.
 */
export function processPostToolUsePayload(payload, options = {}) {
  if (!isPlainObject(payload)) return null
  if (payload.tool_name !== 'Bash') return null

  const { preset, thresholdChars } = readGuardThreshold(options)
  if (preset === 'off' || thresholdChars <= 0) return null

  const hasToolResponse = Object.hasOwn(payload, 'tool_response') && payload.tool_response !== undefined
  const response = hasToolResponse ? payload.tool_response : payload.tool_output

  // Case 1: Claude Code 2.1.352 native Bash outputSchema object ({ stdout, stderr, interrupted, isImage, ... }).
  if (isPlainObject(response)) {
    if (response.isImage === true) return null
    const hasStdout = typeof response.stdout === 'string'
    const hasStderr = typeof response.stderr === 'string'
    if (!hasStdout && !hasStderr) return null
    const stdout = hasStdout ? response.stdout : ''
    const stderr = hasStderr ? response.stderr : ''
    const totalLen = stdout.length + stderr.length
    if (totalLen <= thresholdChars) return null

    const rawCombined = stdout && stderr ? `${stdout}\n\n[stderr]\n${stderr}` : (stdout || stderr)
    const logPath = writeExternalToolLog(rawCombined, options)
    if (!logPath) return null

    const nextResponse = { ...response }
    const stdoutBudget = Math.max(HEAD_KEEP_CHARS + TAIL_KEEP_CHARS, Math.floor(thresholdChars * 0.75))
    const stderrBudget = Math.max(2400, Math.floor(thresholdChars * 0.35))

    if (hasStdout && (stdout.length > stdoutBudget || (!hasStderr || stderr.length <= stderrBudget))) {
      nextResponse.stdout =
        stdout.length > HEAD_KEEP_CHARS + TAIL_KEEP_CHARS
          ? buildHighFidelitySummary(stdout, logPath, options)
          : stdout
    }
    if (hasStderr && stderr.length > stderrBudget) {
      const stderrSummaryOpts =
        stdout.length > stdoutBudget
          ? { headChars: 800, tailChars: 1600, maxDiagnosticLines: 10 }
          : options
      nextResponse.stderr = buildHighFidelitySummary(stderr, logPath, stderrSummaryOpts)
    }
    // Guarantee combined shrinkage; never inflate output over original length.
    if (
      (typeof nextResponse.stdout === 'string' ? nextResponse.stdout.length : 0) +
        (typeof nextResponse.stderr === 'string' ? nextResponse.stderr.length : 0) >=
      totalLen
    ) {
      if (stdout.length >= stderr.length && hasStdout) {
        nextResponse.stdout = buildHighFidelitySummary(stdout, logPath, {
          headChars: Math.min(HEAD_KEEP_CHARS, Math.floor(stdout.length / 4)),
          tailChars: Math.min(TAIL_KEEP_CHARS, Math.floor(stdout.length / 3)),
          maxDiagnosticLines: Math.min(MAX_DIAGNOSTIC_LINES, 10)
        })
      } else if (hasStderr) {
        nextResponse.stderr = buildHighFidelitySummary(stderr, logPath, {
          headChars: Math.min(HEAD_KEEP_CHARS, Math.floor(stderr.length / 4)),
          tailChars: Math.min(TAIL_KEEP_CHARS, Math.floor(stderr.length / 3)),
          maxDiagnosticLines: Math.min(MAX_DIAGNOSTIC_LINES, 10)
        })
      }
      if (
        (typeof nextResponse.stdout === 'string' ? nextResponse.stdout.length : 0) +
          (typeof nextResponse.stderr === 'string' ? nextResponse.stderr.length : 0) >=
        totalLen
      ) {
        return null
      }
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: nextResponse
      }
    }
  }

  // Case 2: String fallback tool_response / tool_output (with shrinkage guard against high-density inflation).
  if (typeof response === 'string') {
    if (response.length <= thresholdChars) return null
    const logPath = writeExternalToolLog(response, options)
    if (!logPath) return null
    let summary = buildHighFidelitySummary(response, logPath, options)
    if (summary.length >= response.length) {
      summary = buildHighFidelitySummary(response, logPath, {
        ...options,
        headChars: Math.min(HEAD_KEEP_CHARS, Math.max(200, Math.floor(response.length * 0.2))),
        tailChars: Math.min(TAIL_KEEP_CHARS, Math.max(400, Math.floor(response.length * 0.3))),
        maxDiagnosticLines: Math.min(MAX_DIAGNOSTIC_LINES, 8)
      })
    }
    if (summary.length >= response.length) {
      return null
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: summary
      }
    }
  }

  return null
}

function readStdinText() {
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let exceeded = false
    process.stdin.on('data', (chunk) => {
      if (exceeded) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.length
      if (bytes > MAX_STDIN_BYTES) {
        exceeded = true
        resolve('')
        return
      }
      chunks.push(buf)
    })
    process.stdin.on('end', () => {
      if (exceeded) return
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    process.stdin.on('error', () => resolve(''))
  })
}

async function runCli() {
  try {
    const raw = await readStdinText()
    if (!raw || !raw.trim()) return
    const payload = JSON.parse(raw)
    const output = processPostToolUsePayload(payload)
    if (output) {
      process.stdout.write(`${JSON.stringify(output)}\n`)
    }
  } catch {
    // Strictly fail-open: never block or fail a tool call on guard errors.
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  try {
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url))
    const argvReal = fs.realpathSync(process.argv[1])
    if (process.platform === 'win32') return selfReal.toLowerCase() === argvReal.toLowerCase()
    return selfReal === argvReal
  } catch {
    return fileURLToPath(import.meta.url) === process.argv[1]
  }
}

if (isExecutedDirectly()) {
  void runCli()
}
