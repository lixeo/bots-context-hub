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

const MODEL_ALIAS_ENV_KEY: Readonly<Record<string, string>> = Object.freeze({
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL'
})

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

export function resolveClaudeSettingsPath(
  options?: ContextGuardPathOptions,
  eventEnv?: Record<string, string>
): string {
  const eventConfigDir = eventEnv?.CLAUDE_CONFIG_DIR?.trim()
  if (eventConfigDir) {
    return path.join(path.resolve(eventConfigDir), 'settings.json')
  }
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

function tokenizeCommandLine(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i += 1
          continue
        }
      }
      if (ch === '"') {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]
      i += 1
      inToken = true
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) tokens.push(current)
  return tokens
}

interface ParsedLaunchCommandHints {
  cliModel: string | null
  inlineEnvModel: string | null
  inlineConfigDir: string | null
}

function parseLaunchCommandHints(command: string): ParsedLaunchCommandHints {
  if (!command) return { cliModel: null, inlineEnvModel: null, inlineConfigDir: null }
  const tokens = tokenizeCommandLine(command)
  let cliModel: string | null = null
  let inlineEnvModel: string | null = null
  let inlineConfigDir: string | null = null
  let seenCommandWord = false

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === '--' || tok === '-p' || tok === '--print' || tok.startsWith('--print=')) {
      break
    }
    if (!seenCommandWord) {
      const envMatch = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(tok)
      if (envMatch) {
        const key = envMatch[1]
        const val = envMatch[2].trim()
        if ((key === 'ANTHROPIC_MODEL' || key === 'CLAUDE_MODEL') && val) {
          inlineEnvModel = val
        } else if (key === 'CLAUDE_CONFIG_DIR' && val) {
          inlineConfigDir = val
        }
        continue
      }
      if (tok === 'env') continue
      seenCommandWord = true
    }

    if (tok === '--model') {
      const next = tokens[i + 1]?.trim()
      if (next && !next.startsWith('-')) {
        cliModel = next
        i += 1
      }
      continue
    }
    if (tok.startsWith('--model=')) {
      const val = tok.slice('--model='.length).trim()
      if (val) cliModel = val
    }
  }
  return { cliModel, inlineEnvModel, inlineConfigDir }
}

interface ClaudeSettingsModelInfo {
  model: string | null
  env: Record<string, string>
}

function readClaudeSettingsModelInfo(claudeSettingsPath: string): ClaudeSettingsModelInfo {
  const empty: ClaudeSettingsModelInfo = { model: null, env: {} }
  const raw = readRegularFileText(claudeSettingsPath, MAX_CLAUDE_SETTINGS_BYTES)
  if (!raw) return empty
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return empty
    const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null
    const env: Record<string, string> = {}
    if (isRecord(parsed.env)) {
      for (const [k, v] of Object.entries(parsed.env)) {
        if (typeof v === 'string' && v.trim()) env[k] = v.trim()
      }
    }
    return { model, env }
  } catch {
    return empty
  }
}

function resolveModelAliasTarget(
  model: string,
  eventEnv: Record<string, string> | undefined,
  settingsEnv: Record<string, string>
): string {
  const aliasKey = MODEL_ALIAS_ENV_KEY[model.trim().toLowerCase()]
  if (!aliasKey) return model
  const fromEvent = eventEnv?.[aliasKey]?.trim()
  if (fromEvent) return fromEvent
  const fromSettings = settingsEnv[aliasKey]?.trim()
  if (fromSettings) return fromSettings
  return model
}

export function isLargeWindowClaudeModel(
  command: string,
  claudeSettingsPath: string,
  eventEnv?: Record<string, string>
): boolean {
  const hints = parseLaunchCommandHints(command)
  const effectiveSettingsPath =
    hints.inlineConfigDir && !eventEnv?.CLAUDE_CONFIG_DIR?.trim()
      ? path.join(path.resolve(hints.inlineConfigDir), 'settings.json')
      : claudeSettingsPath
  const settingsInfo = readClaudeSettingsModelInfo(effectiveSettingsPath)

  // Real Claude CLI priority: last --model (before -- / -p / --print) > event.env model > settings.json.
  const explicitEventModel =
    eventEnv?.ANTHROPIC_MODEL?.trim() || eventEnv?.CLAUDE_MODEL?.trim() || hints.inlineEnvModel || null
  let selectedModel = hints.cliModel ?? explicitEventModel ?? settingsInfo.model
  if (!selectedModel) {
    selectedModel =
      settingsInfo.env.ANTHROPIC_MODEL ||
      settingsInfo.env.CLAUDE_MODEL ||
      settingsInfo.env.ANTHROPIC_DEFAULT_SONNET_MODEL ||
      settingsInfo.env.ANTHROPIC_DEFAULT_OPUS_MODEL ||
      settingsInfo.env.ANTHROPIC_DEFAULT_HAIKU_MODEL ||
      null
  }
  if (!selectedModel) return false
  const resolved = resolveModelAliasTarget(selectedModel, eventEnv, settingsInfo.env)
  return LARGE_WINDOW_MODEL_RE.test(resolved)
}

function hasExplicitEnvValue(env: Record<string, string> | undefined, key: string): boolean {
  return Boolean(env && Object.hasOwn(env, key) && typeof env[key] === 'string' && env[key].trim().length > 0)
}

export function computeLaunchGuardEnv(
  event: Pick<AgentLaunchBeforeEvent, 'agent' | 'command'> & { env?: Record<string, string> },
  options?: ContextGuardPathOptions
): Record<string, string> {
  if (typeof event?.agent !== 'string' || event.agent.trim().toLowerCase() !== 'claude') {
    return {}
  }
  const policy = readContextGuardPolicy(options)
  if (policy.preset === 'off') return {}

  const existingEnv = event.env
  const additions: Record<string, string> = {}
  if (!hasExplicitEnvValue(existingEnv, 'BASH_MAX_OUTPUT_LENGTH')) {
    additions.BASH_MAX_OUTPUT_LENGTH = String(policy.bashMaxOutputChars)
  }
  if (!hasExplicitEnvValue(existingEnv, 'MAX_MCP_OUTPUT_TOKENS')) {
    additions.MAX_MCP_OUTPUT_TOKENS = String(policy.maxMcpOutputTokens)
  }
  if (!hasExplicitEnvValue(existingEnv, 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE')) {
    const settingsPath = resolveClaudeSettingsPath(options, existingEnv)
    if (
      policy.applyAutoCompactToAllModels ||
      isLargeWindowClaudeModel(event.command ?? '', settingsPath, existingEnv)
    ) {
      additions.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(policy.largeWindowAutoCompactPct)
    }
  }
  return additions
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
      if (hasExplicitEnvValue(nextEnv, key)) continue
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
