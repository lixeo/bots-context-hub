// Non-destructive Claude Code PostToolUse hook preview, install, and uninstall manager.
// Guarantees 0600 timestamped backup + atomic JSON merge preserving all Orca hooks, env, model, statusLine, and theme.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ResolvedNodeRuntime } from '../platform'
import { readRegularFileText, resolveToolOutputGuardSourcePath } from '../plugin-paths'
import type {
  ContextGuardPreset,
  ContextGuardStatus,
  ToolGuardHookApplyResult,
  ToolGuardHookPreview,
  ToolGuardHookState
} from '../protocol'
import { isRecord } from './compliance'
import {
  readContextGuardPolicy,
  resolveClaudeSettingsPath,
  summarizeToolLogs,
  writeContextGuardPolicy,
  type ContextGuardPathOptions
} from './context-guard'
import { resolveMcpNodeRuntime } from './runtime'

export const TOOL_GUARD_SCRIPT_MARKER = 'tool-output-guard.mjs'
const GUARD_PLAN_TTL_MS = 5 * 60 * 1000
const MAX_SETTINGS_BYTES = 512 * 1024
const SETTINGS_LABEL = '~/.claude/settings.json'
const SCRIPT_LABEL = '~/.orca/context-hub/bin/tool-output-guard.mjs'

export interface ToolGuardInstallOptions extends ContextGuardPathOptions {
  deployedScriptPath?: string
  sourceScriptPath?: string
  backupDir?: string
  nodeRuntime?: ResolvedNodeRuntime
}

interface StoredGuardPlan {
  token: string
  action: 'install' | 'uninstall'
  expiresAt: number
  settingsHash: string
  options: ToolGuardInstallOptions
}

let activeGuardPlan: StoredGuardPlan | null = null

export function resetActiveGuardPlan(): void {
  activeGuardPlan = null
}

export function invalidateGuardPlanToken(token: string | null | undefined): boolean {
  if (!token || !activeGuardPlan || activeGuardPlan.token !== token) return false
  activeGuardPlan = null
  return true
}

export function resolveDeployedToolGuardPath(options?: ToolGuardInstallOptions): string {
  if (options?.deployedScriptPath?.trim()) return path.resolve(options.deployedScriptPath.trim())
  return path.join(os.homedir(), '.orca', 'context-hub', 'bin', TOOL_GUARD_SCRIPT_MARKER)
}

function resolveBackupDir(options?: ToolGuardInstallOptions): string {
  if (options?.backupDir?.trim()) return path.resolve(options.backupDir.trim())
  return path.join(os.homedir(), '.orca', 'context-hub', 'backups')
}

function sha256Text(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex')
}

function shellQuotePosix(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`
}

function shellQuoteWin(arg: string): string {
  return `"${arg.replaceAll('"', '\\"')}"`
}

export function buildToolGuardCommand(runtime: ResolvedNodeRuntime, scriptPath: string): string {
  if (process.platform === 'win32') {
    const base = `${shellQuoteWin(runtime.executablePath)} ${shellQuoteWin(scriptPath)}`
    return runtime.runtimeKind === 'electron' ? `cmd /c "set ELECTRON_RUN_AS_NODE=1&& ${base}"` : base
  }
  const base = `${shellQuotePosix(runtime.executablePath)} ${shellQuotePosix(scriptPath)}`
  return runtime.runtimeKind === 'electron' ? `ELECTRON_RUN_AS_NODE=1 ${base}` : base
}

function isManagedHookEntry(entry: unknown): boolean {
  return isRecord(entry) && typeof entry.command === 'string' && entry.command.includes(TOOL_GUARD_SCRIPT_MARKER)
}

function getManagedHookCommands(settings: Record<string, unknown>): string[] {
  const hooks = isRecord(settings.hooks) ? settings.hooks : null
  const postToolUse = hooks && Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : []
  const commands: string[] = []
  for (const group of postToolUse) {
    if (isManagedHookEntry(group)) {
      commands.push((group as { command: string }).command)
      continue
    }
    if (isRecord(group) && Array.isArray(group.hooks)) {
      for (const item of group.hooks) {
        if (isManagedHookEntry(item)) {
          commands.push((item as { command: string }).command)
        }
      }
    }
  }
  return commands
}

function readClaudeSettingsForEdit(settingsPath: string): {
  exists: boolean
  rawText: string
  data: Record<string, unknown>
  issue: string | null
} {
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(settingsPath, { throwIfNoEntry: false })
  } catch {
    return { exists: false, rawText: '', data: {}, issue: '无法检查 Claude 设置文件状态' }
  }
  if (!stat) {
    return { exists: false, rawText: '', data: {}, issue: null }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, rawText: '', data: {}, issue: 'settings.json 为符号链接或非普通文件，已拒绝修改' }
  }
  if (stat.size > MAX_SETTINGS_BYTES) {
    return { exists: true, rawText: '', data: {}, issue: 'settings.json 超过安全读取上限' }
  }
  let rawText: string
  try {
    rawText = fs.readFileSync(settingsPath, 'utf8')
  } catch {
    return { exists: true, rawText: '', data: {}, issue: '无法读取 settings.json' }
  }
  if (!rawText.trim()) {
    return { exists: true, rawText, data: {}, issue: null }
  }
  try {
    const parsed: unknown = JSON.parse(rawText)
    if (!isRecord(parsed)) {
      return { exists: true, rawText, data: {}, issue: 'settings.json 顶层不是 JSON 对象' }
    }
    return { exists: true, rawText, data: parsed, issue: null }
  } catch {
    return { exists: true, rawText, data: {}, issue: 'settings.json 不是合法 JSON，已拒绝自动改写' }
  }
}

export function mergeToolGuardIntoSettings(
  current: Record<string, unknown>,
  action: 'install' | 'uninstall',
  command?: string
): Record<string, unknown> {
  // Deep-clone only JSON-safe structure; preserve every unrelated top-level key and hook event verbatim.
  const next: Record<string, unknown> = structuredClone(current)
  const hooksObj: Record<string, unknown> = isRecord(next.hooks) ? { ...next.hooks } : {}
  const existingPost = Array.isArray(hooksObj.PostToolUse) ? hooksObj.PostToolUse : []

  const filteredPost: unknown[] = []
  for (const group of existingPost) {
    if (isManagedHookEntry(group)) continue
    if (isRecord(group) && Array.isArray(group.hooks)) {
      const remainingHooks = group.hooks.filter((item) => !isManagedHookEntry(item))
      if (remainingHooks.length === 0 && group.hooks.length > 0) {
        // Group belonged exclusively to tool-output-guard.mjs; drop empty wrapper.
        continue
      }
      filteredPost.push(remainingHooks.length === group.hooks.length ? group : { ...group, hooks: remainingHooks })
    } else {
      filteredPost.push(group)
    }
  }

  if (action === 'install') {
    if (!command) {
      throw Object.assign(new Error('缺少钩子执行命令'), { code: 'action_failed' })
    }
    filteredPost.push({
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command,
          timeout: 5
        }
      ]
    })
    hooksObj.PostToolUse = filteredPost
    next.hooks = hooksObj
  } else {
    if (filteredPost.length > 0) {
      hooksObj.PostToolUse = filteredPost
      next.hooks = hooksObj
    } else if (isRecord(next.hooks)) {
      delete hooksObj.PostToolUse
      if (Object.keys(hooksObj).length > 0) {
        next.hooks = hooksObj
      } else {
        delete next.hooks
      }
    }
  }

  return next
}

export function inspectToolGuardHookState(options?: ToolGuardInstallOptions): ToolGuardHookState {
  const settingsPath = resolveClaudeSettingsPath(options)
  const deployedPath = resolveDeployedToolGuardPath(options)
  const sourcePath = options?.sourceScriptPath ?? resolveToolOutputGuardSourcePath()
  const runtime = options?.nodeRuntime ?? resolveMcpNodeRuntime()

  const settings = readClaudeSettingsForEdit(settingsPath)
  const hookCommands = settings.issue ? [] : getManagedHookCommands(settings.data)
  const hookEntryCount = hookCommands.length
  const sourceText = readRegularFileText(sourcePath, 256 * 1024)
  const deployedText = readRegularFileText(deployedPath, 256 * 1024)
  const scriptDeployed = deployedText !== null
  const scriptUpToDate = Boolean(sourceText && deployedText && sha256Text(sourceText) === sha256Text(deployedText))
  const expectedCommand = runtime.meetsRequirement ? buildToolGuardCommand(runtime, deployedPath) : null
  const commandUpToDate = Boolean(
    expectedCommand && hookCommands.length === 1 && hookCommands[0] === expectedCommand
  )

  let issue = settings.issue
  if (!issue && !sourceText) issue = '插件内置裁剪脚本不可读'
  if (!issue && !runtime.meetsRequirement) issue = '未探测到可用的 Node 24+ 运行时'

  return {
    installed: hookEntryCount > 0 && scriptDeployed,
    scriptDeployed,
    scriptUpToDate,
    commandUpToDate,
    hookEntryCount,
    settingsExists: settings.exists,
    settingsLabel: SETTINGS_LABEL,
    scriptLabel: SCRIPT_LABEL,
    nodeMeetsRequirement: runtime.meetsRequirement,
    issue
  }
}

export function buildContextGuardStatus(options?: ToolGuardInstallOptions): ContextGuardStatus {
  const nowMs = options?.now ? options.now() : Date.now()
  return {
    policy: readContextGuardPolicy(options),
    hook: inspectToolGuardHookState(options),
    toolLogs: summarizeToolLogs(options),
    refreshedAt: Math.trunc(nowMs)
  }
}

export function setContextGuardPolicyAction(
  input: { preset: ContextGuardPreset; applyAutoCompactToAllModels?: boolean },
  options?: ToolGuardInstallOptions
): ContextGuardStatus {
  writeContextGuardPolicy(input, options)
  return buildContextGuardStatus(options)
}

export function previewToolGuardHookAction(
  input: { action: 'install' | 'uninstall' },
  options: ToolGuardInstallOptions = {}
): ToolGuardHookPreview {
  const action = input?.action
  if (action !== 'install' && action !== 'uninstall') {
    throw Object.assign(new Error('action 必须为 install 或 uninstall'), { code: 'invalid_params' })
  }

  const settingsPath = resolveClaudeSettingsPath(options)
  const settings = readClaudeSettingsForEdit(settingsPath)
  const hookState = inspectToolGuardHookState(options)
  const preservedHookEvents = isRecord(settings.data.hooks) ? Object.keys(settings.data.hooks).sort() : []

  if (settings.issue) {
    return {
      dryRun: true,
      action,
      planToken: null,
      expiresAt: null,
      alreadyInTargetState: false,
      settingsLabel: SETTINGS_LABEL,
      scriptLabel: SCRIPT_LABEL,
      willCreateBackup: false,
      willDeployScript: false,
      preservedHookEvents,
      changes: [],
      warning: settings.issue
    }
  }

  if (action === 'install' && !hookState.nodeMeetsRequirement) {
    return {
      dryRun: true,
      action,
      planToken: null,
      expiresAt: null,
      alreadyInTargetState: false,
      settingsLabel: SETTINGS_LABEL,
      scriptLabel: SCRIPT_LABEL,
      willCreateBackup: false,
      willDeployScript: false,
      preservedHookEvents,
      changes: [],
      warning: '未探测到可用的 Node 24+ 运行时，暂无法安装钩子。'
    }
  }

  const alreadyInTargetState =
    action === 'install'
      ? hookState.installed &&
        hookState.scriptUpToDate &&
        hookState.commandUpToDate === true &&
        hookState.hookEntryCount === 1
      : hookState.hookEntryCount === 0

  const changes: string[] = []
  if (action === 'install') {
    if (!hookState.scriptDeployed || !hookState.scriptUpToDate) {
      changes.push(`部署裁剪脚本至 ${SCRIPT_LABEL} (0755)`)
    }
    if (hookState.hookEntryCount === 0) {
      changes.push(`向 ${SETTINGS_LABEL} 合并 Bash PostToolUse 裁剪项（保留全部既有配置与 Orca hooks）`)
    } else if (hookState.hookEntryCount > 1) {
      changes.push(`去重并刷新 ${SETTINGS_LABEL} 中的 Bash PostToolUse 裁剪项`)
    } else if (hookState.commandUpToDate === false) {
      changes.push(`更新 ${SETTINGS_LABEL} 中 Bash PostToolUse 钩子的 Node/脚本路径`)
    }
  } else if (hookState.hookEntryCount > 0) {
    changes.push(`仅从 ${SETTINGS_LABEL} 移除 tool-output-guard.mjs 项（保留全部既有配置与 Orca hooks）`)
  }

  if (alreadyInTargetState) {
    activeGuardPlan = null
    return {
      dryRun: true,
      action,
      planToken: null,
      expiresAt: null,
      alreadyInTargetState: true,
      settingsLabel: SETTINGS_LABEL,
      scriptLabel: SCRIPT_LABEL,
      willCreateBackup: false,
      willDeployScript: false,
      preservedHookEvents,
      changes: [],
      warning: null
    }
  }

  const nowMs = options.now ? options.now() : Date.now()
  const token = crypto.randomBytes(16).toString('hex')
  const expiresAt = Math.trunc(nowMs) + GUARD_PLAN_TTL_MS
  activeGuardPlan = {
    token,
    action,
    expiresAt,
    settingsHash: sha256Text(settings.rawText),
    options
  }

  return {
    dryRun: true,
    action,
    planToken: token,
    expiresAt,
    alreadyInTargetState: false,
    settingsLabel: SETTINGS_LABEL,
    scriptLabel: SCRIPT_LABEL,
    willCreateBackup: settings.exists,
    willDeployScript: action === 'install',
    preservedHookEvents,
    changes,
    warning: null
  }
}

function createPreviewStaleError(detail: string): Error & { code: 'conflict' } {
  // Preserve Orca HostErrorCode 'conflict' while prefixing PREVIEW_STALE: to match skill-preview.ts contract.
  return Object.assign(new Error(`PREVIEW_STALE: ${detail}`), { code: 'conflict' as const })
}

function assertSafeTargetDir(dir: string): void {
  const existing = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw Object.assign(new Error('目标目录为符号链接或非普通目录，已拒绝写入。'), { code: 'action_failed' })
    }
    return
  }
  const tmpRoot = path.resolve(os.tmpdir())
  const homeRoot = path.resolve(os.homedir())
  let cur = path.dirname(dir)
  while (cur && cur !== path.dirname(cur) && cur !== tmpRoot && cur !== homeRoot) {
    const parentStat = fs.lstatSync(cur, { throwIfNoEntry: false })
    if (parentStat) {
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        throw Object.assign(new Error('目标父目录为符号链接或非普通目录，已拒绝写入。'), { code: 'action_failed' })
      }
      break
    }
    cur = path.dirname(cur)
  }
}

function writeFileAtomic(filePath: string, content: string, mode: number): void {
  const dir = path.dirname(filePath)
  assertSafeTargetDir(dir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw Object.assign(new Error('目标目录为符号链接或非普通目录，已拒绝写入。'), { code: 'action_failed' })
  }
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw Object.assign(new Error('目标路径为符号链接或非普通文件'), { code: 'action_failed' })
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    if (process.platform !== 'win32') fs.chmodSync(tmpPath, mode)
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure.
    }
    throw err
  }
}

export function applyToolGuardHookAction(
  input: { planToken: string },
  overrideOptions?: ToolGuardInstallOptions
): ToolGuardHookApplyResult {
  const planToken = typeof input?.planToken === 'string' ? input.planToken.trim() : ''
  if (!planToken || !activeGuardPlan || activeGuardPlan.token !== planToken) {
    throw createPreviewStaleError('预览令牌无效或已失效，请重新预览。')
  }
  const plan = activeGuardPlan
  activeGuardPlan = null
  const options = overrideOptions ?? plan.options
  const nowMs = options.now ? options.now() : Date.now()
  if (nowMs > plan.expiresAt) {
    throw createPreviewStaleError('预览已过期，请重新预览。')
  }

  const settingsPath = resolveClaudeSettingsPath(options)
  const settings = readClaudeSettingsForEdit(settingsPath)
  if (settings.issue) {
    throw Object.assign(new Error(settings.issue), { code: 'action_failed' })
  }
  if (sha256Text(settings.rawText) !== plan.settingsHash) {
    throw createPreviewStaleError('Claude settings.json 在预览后发生变化，已中止写入，请重新预览。')
  }

  let scriptDeployed = false
  let command: string | undefined
  if (plan.action === 'install') {
    const sourcePath = options.sourceScriptPath ?? resolveToolOutputGuardSourcePath()
    const sourceText = readRegularFileText(sourcePath, 256 * 1024)
    if (!sourceText) {
      throw Object.assign(new Error('插件内置 tool-output-guard.mjs 不可读'), { code: 'action_failed' })
    }
    const runtime = options.nodeRuntime ?? resolveMcpNodeRuntime()
    if (!runtime.meetsRequirement) {
      throw Object.assign(new Error('未探测到可用的 Node 24+ 运行时'), { code: 'action_failed' })
    }
    const deployedPath = resolveDeployedToolGuardPath(options)
    writeFileAtomic(deployedPath, sourceText, 0o755)
    scriptDeployed = true
    command = buildToolGuardCommand(runtime, deployedPath)
  }

  let backupCreated = false
  if (settings.exists) {
    const backupDir = resolveBackupDir(options)
    assertSafeTargetDir(backupDir)
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const backupName = `claude-settings-${Math.trunc(nowMs)}-${crypto.randomBytes(3).toString('hex')}.json`
    writeFileAtomic(path.join(backupDir, backupName), settings.rawText, 0o600)
    backupCreated = true
  }

  const merged = mergeToolGuardIntoSettings(settings.data, plan.action, command)
  const serialized = `${JSON.stringify(merged, null, 2)}\n`
  writeFileAtomic(settingsPath, serialized, 0o600)

  const afterState = inspectToolGuardHookState(options)
  return {
    dryRun: false,
    action: plan.action,
    status: 'applied',
    backupCreated,
    scriptDeployed,
    hookInstalled: afterState.installed,
    message:
      plan.action === 'install'
        ? '已备份并安装 Bash PostToolUse 大输出外置裁剪钩子（新建 Claude 会话生效）。'
        : '已备份并移除 Bash PostToolUse 裁剪钩子（Orca 既有配置完好保留）。'
  }
}
