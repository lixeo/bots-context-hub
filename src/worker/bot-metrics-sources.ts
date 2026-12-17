// Read-only local usage source parsers for Bot & Group Token attribution (Pi JSONL, Orca usage JSON, Agy step counts).
// Strict privacy & boundary rules: lstatSync symlink rejection, byte/file budgets, sanitized warnings, ZERO transcript text.
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from './compliance'
import { openReadonlyOrcaDb } from './orca-db'

export const MAX_PI_FILES = 200
export const MAX_PI_FILE_BYTES = 16 * 1024 * 1024
export const MAX_USAGE_JSON_BYTES = 32 * 1024 * 1024
export const MAX_AGY_DIRS = 32

export interface PiFileUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number | null
  turnCount: number
  lastTimestampMs: number | null
}

export function asNonNegNumber(val: unknown): number {
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

export function parseTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.trunc(val)
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms) && ms > 0) return Math.trunc(ms)
  }
  return null
}

export function normalizePathKey(raw: string): string {
  const resolved = path.resolve(raw)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function pushUniqueWarning(warnings: string[], msg: string): void {
  if (!warnings.includes(msg)) warnings.push(msg)
}

/**
 * Strictly parse ONLY `message.usage` numeric fields and `timestamp` from a Pi JSONL session file.
 * NEVER reads or retains message content, text, prompts, or replies.
 */
export function parsePiSessionUsageFile(
  filePath: string,
  warnings?: string[],
  options?: { maxFileBytes?: number }
): PiFileUsage | null {
  const maxBytes = options?.maxFileBytes ?? MAX_PI_FILE_BYTES
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch {
    return null
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    if (warnings) pushUniqueWarning(warnings, 'Pi 会话目录中存在符号链接或非普通文件，已跳过。')
    return null
  }
  if (stat.size === 0) return null
  if (stat.size > maxBytes) {
    if (warnings) {
      pushUniqueWarning(warnings, `部分 Pi 会话文件超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限，已跳过并安全降级。`)
    }
    return null
  }

  let content: string
  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    if (warnings) pushUniqueWarning(warnings, '部分 Pi 会话文件不可读，已安全跳过。')
    return null
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let costUsd: number | null = null
  let turnCount = 0
  let lastTimestampMs: number | null = null
  let corruptLines = 0

  const lines = content.split(/\r?\n/)
  for (const line of lines) {
    if (!line.trim()) continue
    if (!line.includes('"usage"')) {
      // Still detect truncated/corrupted lines that start like JSON objects without closing brace.
      const trimmed = line.trim()
      if (trimmed.startsWith('{') && !trimmed.endsWith('}')) corruptLines += 1
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      corruptLines += 1
      continue
    }
    if (!isRecord(parsed) || !isRecord(parsed.message) || !isRecord(parsed.message.usage)) continue
    const usage = parsed.message.usage
    const inp = asNonNegNumber(usage.input)
    const out = asNonNegNumber(usage.output)
    const cRead = asNonNegNumber(usage.cacheRead)
    const cWrite = asNonNegNumber(usage.cacheWrite)
    const reas = asNonNegNumber(usage.reasoning)
    const explicitTotal = asNonNegNumber(usage.totalTokens)
    const rowTotal = explicitTotal > 0 ? explicitTotal : inp + out + cRead + cWrite + reas

    inputTokens += inp
    outputTokens += out
    cacheReadTokens += cRead
    cacheWriteTokens += cWrite
    reasoningTokens += reas
    totalTokens += rowTotal
    turnCount += 1

    if (isRecord(usage.cost)) {
      const cTotal = asNonNegNumber(usage.cost.total)
      if (cTotal > 0) costUsd = (costUsd ?? 0) + cTotal
    } else if (typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
      costUsd = (costUsd ?? 0) + usage.cost
    }

    const ts = parseTimestampMs(parsed.timestamp)
    if (ts !== null && (lastTimestampMs === null || ts > lastTimestampMs)) {
      lastTimestampMs = ts
    }
  }

  if (corruptLines > 0 && warnings) {
    pushUniqueWarning(warnings, `Pi 会话日志中检测到损坏 JSONL 行（跳过 ${corruptLines} 行），其余记录已正常统计。`)
  }

  if (turnCount === 0 && totalTokens === 0) return null
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    turnCount,
    lastTimestampMs
  }
}

export function collectPiJsonlFiles(
  piSessionsDir: string,
  warnings: string[],
  options?: { maxFiles?: number }
): string[] {
  const maxFiles = options?.maxFiles ?? MAX_PI_FILES
  let rootReal: string
  try {
    const st = fs.lstatSync(piSessionsDir)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      if (st.isSymbolicLink()) pushUniqueWarning(warnings, 'Pi 会话根目录为符号链接，已跳过。')
      return []
    }
    rootReal = fs.realpathSync(piSessionsDir)
  } catch {
    return []
  }

  const files: string[] = []
  let truncated = false

  const visit = (dir: string, depth: number): void => {
    if (depth > 3) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) {
        pushUniqueWarning(warnings, 'Pi 会话目录中存在符号链接条目，已跳过。')
        continue
      }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (files.length >= maxFiles) {
          truncated = true
          return
        }
        visit(full, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        if (files.length >= maxFiles) {
          truncated = true
          return
        }
        try {
          const real = fs.realpathSync(full)
          if (isInsideRoot(rootReal, real)) files.push(real)
        } catch {
          // Skip unresolvable files.
        }
      }
    }
  }
  visit(rootReal, 0)
  if (truncated) {
    pushUniqueWarning(warnings, `Pi 会话文件数量达到扫描上限（${maxFiles} 个），其余历史文件已截断。`)
  }
  return files
}

export function readAgyStepCounts(
  agySessionsDir: string | null,
  agyIdToBotId: Map<string, string>,
  warnings: string[]
): Map<string, number> {
  const stepsByBotId = new Map<string, number>()
  if (!agySessionsDir || agyIdToBotId.size === 0) return stepsByBotId
  let subdirs: fs.Dirent[]
  try {
    subdirs = fs.readdirSync(agySessionsDir, { withFileTypes: true })
  } catch {
    return stepsByBotId
  }

  let visited = 0
  for (const entry of subdirs) {
    if (visited >= MAX_AGY_DIRS) break
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    const dbPath = path.join(agySessionsDir, entry.name, 'conversation_summaries.db')
    const db = openReadonlyOrcaDb(dbPath, 'conversation_summaries.db', warnings)
    if (!db) continue
    visited += 1
    try {
      // Strict privacy: ONLY read conversation_id and numeric step_count; NEVER title/preview/raw_summary.
      for (const row of db.prepare('SELECT conversation_id, step_count FROM conversation_summaries').iterate()) {
        const cid = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : ''
        if (!cid) continue
        const botId = agyIdToBotId.get(cid)
        if (!botId) continue
        const steps = asNonNegNumber(row.step_count)
        if (steps > 0) {
          stepsByBotId.set(botId, (stepsByBotId.get(botId) ?? 0) + steps)
        }
      }
    } catch {
      // Optional table.
    } finally {
      db.close()
    }
  }
  return stepsByBotId
}

export function readUsageSessionsArray(
  filePath: string,
  label: string,
  warnings: string[],
  options?: { maxBytes?: number }
): Array<Record<string, unknown>> | null {
  const maxBytes = options?.maxBytes ?? MAX_USAGE_JSON_BYTES
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
  } catch {
    pushUniqueWarning(warnings, `无法检查 ${label} 文件状态，已跳过归因。`)
    return null
  }
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile()) {
    pushUniqueWarning(warnings, `${label} 为符号链接或非普通文件，已拒绝读取。`)
    return null
  }
  if (stat.size > maxBytes) {
    pushUniqueWarning(warnings, `${label} 超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限，已跳过会话级归因。`)
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    pushUniqueWarning(warnings, `${label} 损坏或无法解析为 JSON，会话级归因已降级。`)
    return null
  }
  if (!isRecord(parsed)) {
    pushUniqueWarning(warnings, `${label} 顶层结构异常，会话级归因已降级。`)
    return null
  }
  if (parsed.sessions === undefined) return null
  if (!Array.isArray(parsed.sessions)) {
    pushUniqueWarning(warnings, `${label} 的 sessions 字段格式异常，已安全跳过。`)
    return null
  }
  return parsed.sessions.filter((item): item is Record<string, unknown> => isRecord(item))
}
