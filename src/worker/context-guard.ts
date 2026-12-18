// Runtime context guard policy store and Orca `agent.launch.before` hook logic (<5ms, fail-open).
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readRegularFileText } from '../plugin-paths'
import type { ContextGuardPolicy, ContextGuardPreset, ToolLogsSummary } from '../protocol'
import { isRecord } from './compliance'

export interface ContextGuardPathOptions {
  policyPath?: string
  claudeSettingsPath?: string
  toolLogsDir?: string
  now?: () => number
}

export interface AgentLaunchBeforeEvent {
  agent: string
  workspaceId: string | null
  workspaceKind: 'worktree' | 'folder' | null
  terminalId?: string
  command: string
  env: Record<string, string>
}

export const CONTEXT_GUARD_PRESETS: Readonly<Record<ContextGuardPreset, Omit<ContextGuardPolicy, 'updatedAt'>>> =
  Object.freeze({
    balanced: Object.freeze({
      preset: 'balanced',
      bashMaxOutputChars: 12000,
      maxMcpOutputTokens: 6000,
      largeWindowAutoCompactPct: 35,
      applyAutoCompactToAllModels: false
    }),
    aggressive: Object.freeze({
      preset: 'aggressive',
      bashMaxOutputChars: 8000,
      maxMcpOutputTokens: 4000,
      largeWindowAutoCompactPct: 28,
      applyAutoCompactToAllModels: false
    }),
    off: Object.freeze({
      preset: 'off',
      bashMaxOutputChars: 0,
      maxMcpOutputTokens: 0,
      largeWindowAutoCompactPct: 0,
      applyAutoCompactToAllModels: false
    })
  })

const LARGE_WINDOW_MODEL_RE = /(?:deepseek|1m|1000k)/i
const MAX_POLICY_FILE_BYTES = 64 * 1024
const MAX_CLAUDE_SETTINGS_BYTES = 512 * 1024
const MAX_TOOL_LOG_SCAN_ENTRIES = 500

export function isValidGuardPreset(value: unknown): value is ContextGuardPreset {
  return value === 'balanced' || value === 'aggressive' || value === 'off'
}

export function getPresetDefaults(preset: ContextGuardPreset): ContextGuardPolicy {
  const base = CONTEXT_GUARD_PRESETS[preset]
  return { ...base, updatedAt: null }
}

export function resolveContextGuardPolicyPath(options?: ContextGuardPathOptions): string {
  if (options?.policyPath?.trim()) return path.resolve(options.policyPath.trim())
  const envPath = process.env.BOTS_CONTEXT_HUB_GUARD_POLICY_PATH?.trim()
  if (envPath) return path.resolve(envPath)
  return path.join(os.homedir(), '.orca', 'context-hub', 'context-guard-policy.json')
}

export function resolveClaudeSettingsPath(options?: ContextGuardPathOptions): string {
  if (options?.claudeSettingsPath?.trim()) return path.resolve(options.claudeSettingsPath.trim())
  const envPath = process.env.BOTS_CONTEXT_HUB_CLAUDE_SETTINGS_PATH?.trim()
  if (envPath) return path.resolve(envPath)
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim()
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR.trim())
    : path.join(os.homedir(), '.claude')
  return path.join(claudeConfigDir, 'settings.json')
}

export function resolveToolLogsDir(options?: ContextGuardPathOptions): string {
  if (options?.toolLogsDir?.trim()) return path.resolve(options.toolLogsDir.trim())
  const envDir = process.env.BOTS_CONTEXT_HUB_TOOL_LOGS_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  return path.join(os.homedir(), '.orca', 'context-hub', 'tool-logs')
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback
}

export function readContextGuardPolicy(options?: ContextGuardPathOptions): ContextGuardPolicy {
  const fallback = getPresetDefaults('balanced')
  const policyPath = resolveContextGuardPolicyPath(options)
  const raw = readRegularFileText(policyPath, MAX_POLICY_FILE_BYTES)
  if (!raw) return fallback
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return fallback
    const preset: ContextGuardPreset = isValidGuardPreset(parsed.preset) ? parsed.preset : 'balanced'
    const base = CONTEXT_GUARD_PRESETS[preset]
    const updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0
        ? Math.trunc(parsed.updatedAt)
        : null
    if (preset === 'off') {
      return {
        ...base,
        applyAutoCompactToAllModels: parsed.applyAutoCompactToAllModels === true,
        updatedAt
      }
    }
    return {
      preset,
      bashMaxOutputChars: clampInt(parsed.bashMaxOutputChars, base.bashMaxOutputChars, 1000, 256000),
      maxMcpOutputTokens: clampInt(parsed.maxMcpOutputTokens, base.maxMcpOutputTokens, 500, 128000),
      largeWindowAutoCompactPct: clampInt(parsed.largeWindowAutoCompactPct, base.largeWindowAutoCompactPct, 15, 90),
      applyAutoCompactToAllModels: parsed.applyAutoCompactToAllModels === true,
      updatedAt
    }
  } catch {
    return fallback
  }
}

export function writeContextGuardPolicy(
  input: { preset: ContextGuardPreset; applyAutoCompactToAllModels?: boolean },
  options?: ContextGuardPathOptions
): ContextGuardPolicy {
  if (!isValidGuardPreset(input?.preset)) {
    throw Object.assign(new Error('无效的护栏档位'), { code: 'invalid_params' })
  }
  const policyPath = resolveContextGuardPolicyPath(options)
  const dir = path.dirname(policyPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw Object.assign(new Error('策略目录不可用'), { code: 'action_failed' })
  }
  const existingStat = fs.lstatSync(policyPath, { throwIfNoEntry: false })
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw Object.assign(new Error('策略文件不可写或为符号链接'), { code: 'action_failed' })
  }

  const nowMs = options?.now ? options.now() : Date.now()
  const base = CONTEXT_GUARD_PRESETS[input.preset]
  const current = readContextGuardPolicy(options)
  const nextPolicy: ContextGuardPolicy = {
    ...base,
    applyAutoCompactToAllModels:
      typeof input.applyAutoCompactToAllModels === 'boolean'
        ? input.applyAutoCompactToAllModels
        : current.applyAutoCompactToAllModels,
    updatedAt: Math.trunc(nowMs)
  }

  const tmpPath = path.join(dir, `.context-guard-policy.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(nextPolicy, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, policyPath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure.
    }
    throw err
  }
  return nextPolicy
}

function extractModelFromCommand(command: string): string | null {
  if (!command) return null
  const patterns = [
    /(?:^|\s)--model(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i,
    /(?:^|\s)-m\s+(?:"([^"]+)"|'([^']+)'|(\S+))/,
    /(?:^|\s)(?:ANTHROPIC_MODEL|CLAUDE_MODEL)=(?:"([^"]+)"|'([^']+)'|(\S+))/
  ]
  for (const re of patterns) {
    const match = re.exec(command)
    if (match) {
      const candidate = (match[1] ?? match[2] ?? match[3] ?? '').trim()
      if (candidate) return candidate
    }
  }
  return null
}

function readClaudeSettingsModel(claudeSettingsPath: string): string | null {
  const raw = readRegularFileText(claudeSettingsPath, MAX_CLAUDE_SETTINGS_BYTES)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    if (typeof parsed.model === 'string' && parsed.model.trim()) {
      return parsed.model.trim()
    }
    if (isRecord(parsed.env)) {
      for (const key of ['ANTHROPIC_MODEL', 'CLAUDE_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL']) {
        const val = parsed.env[key]
        if (typeof val === 'string' && val.trim()) return val.trim()
      }
    }
    return null
  } catch {
    return null
  }
}

export function isLargeWindowClaudeModel(command: string, claudeSettingsPath: string): boolean {
  const cliModel = extractModelFromCommand(command)
  if (cliModel !== null) {
    return LARGE_WINDOW_MODEL_RE.test(cliModel)
  }
  const settingsModel = readClaudeSettingsModel(claudeSettingsPath)
  if (settingsModel !== null) {
    return LARGE_WINDOW_MODEL_RE.test(settingsModel)
  }
  return false
}

export function computeLaunchGuardEnv(
  event: Pick<AgentLaunchBeforeEvent, 'agent' | 'command'>,
  options?: ContextGuardPathOptions
): Record<string, string> {
  if (typeof event?.agent !== 'string' || event.agent.trim().toLowerCase() !== 'claude') {
    return {}
  }
  const policy = readContextGuardPolicy(options)
  if (policy.preset === 'off') return {}

  const env: Record<string, string> = {
    BASH_MAX_OUTPUT_LENGTH: String(policy.bashMaxOutputChars),
    MAX_MCP_OUTPUT_TOKENS: String(policy.maxMcpOutputTokens)
  }
  const settingsPath = resolveClaudeSettingsPath(options)
  if (policy.applyAutoCompactToAllModels || isLargeWindowClaudeModel(event.command ?? '', settingsPath)) {
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(policy.largeWindowAutoCompactPct)
  }
  return env
}

export function applyContextGuardToLaunchEvent<T extends AgentLaunchBeforeEvent>(
  event: T,
  options?: ContextGuardPathOptions
): T {
  try {
    const additions = computeLaunchGuardEnv(event, options)
    const keys = Object.keys(additions)
    if (keys.length === 0) return event
    const nextEnv: Record<string, string> = { ...(event.env ?? {}) }
    for (const key of keys) {
      if (key.toUpperCase().startsWith('ORCA_')) continue
      nextEnv[key] = additions[key]
    }
    return { ...event, env: nextEnv }
  } catch {
    // Strictly fail-open: never block agent launch.
    return event
  }
}

export function summarizeToolLogs(options?: ContextGuardPathOptions): ToolLogsSummary {
  const logsDir = resolveToolLogsDir(options)
  let entries: fs.Dirent[]
  try {
    const st = fs.lstatSync(logsDir)
    if (st.isSymbolicLink() || !st.isDirectory()) return { fileCount: 0, totalBytes: 0 }
    entries = fs.readdirSync(logsDir, { withFileTypes: true })
  } catch {
    return { fileCount: 0, totalBytes: 0 }
  }

  let fileCount = 0
  let totalBytes = 0
  let scanned = 0
  for (const entry of entries) {
    if (scanned >= MAX_TOOL_LOG_SCAN_ENTRIES) break
    scanned += 1
    if (!entry.name.endsWith('.log') || entry.isSymbolicLink() || !entry.isFile()) continue
    try {
      const st = fs.lstatSync(path.join(logsDir, entry.name))
      if (st.isSymbolicLink() || !st.isFile()) continue
      fileCount += 1
      totalBytes += st.size
    } catch {
      // Skip vanished log files.
    }
  }
  return { fileCount, totalBytes }
}
