// Single-active dry-run preview token store, opaque Bot handles, and sanitized governance errors.
import crypto from 'node:crypto'
import { resolveSkillPaths, resolveUniqueBotDir } from '../../mcp/skills-store.mjs'
import type { MigrationPlan } from '../migration'
import type { SkillMaintenanceInput } from '../protocol'
import { queryActiveOrcaBots } from './orca-cli'

const PREVIEW_TOKEN_TTL_MS = 5 * 60 * 1000

interface BotHandleRecord {
  botHandle: string
  botId: string
  dirName: string
}

const botHandleToRecord = new Map<string, BotHandleRecord>()
const botIdentityToHandle = new Map<string, BotHandleRecord>()

export function getOrAssignBotHandle(botId: string, dirName: string): BotHandleRecord {
  const identity = JSON.stringify([botId, dirName])
  const existing = botIdentityToHandle.get(identity)
  if (existing) return existing
  const botHandle = `bot-${crypto.randomBytes(16).toString('base64url')}`
  const rec = { botHandle, botId, dirName }
  botIdentityToHandle.set(identity, rec)
  botHandleToRecord.set(botHandle, rec)
  return rec
}

export function formatSkillBotDisplayName(botName: string, botId: string, dirName: string): string {
  return dirName && dirName !== botId ? `${botName} (${dirName} · ${botId})` : `${botName} (${botId})`
}

export interface VaultPreviewIntent {
  skillIds: string[]
  manifestRevision: number
  packageHashes: Record<string, string>
  planHashes: Record<string, string>
}

export interface BotPreviewIntent {
  target: BotHandleRecord & { displayName: string }
  skillIds: string[] | null
  profileName: string | null
  planHash: string
}

export type MaintenanceIntent = (
  | { kind: 'bot_recovery'; target: BotPreviewIntent['target'] }
  | { kind: 'vault_recovery' | 'migration'; skillId: string }
) & { planHash: string }

export interface DisciplineRefreshIntent {
  bundleDir: string
  bundledPackageSha256: string
  vaultManifestRevision: number
  vaultNeedsUpdate: boolean
  affectedBots: Array<{
    botHandle: string
    botId: string
    dirName: string
    botName: string
    profile: string | null
  }>
}

type PreviewIntents = {
  archive: VaultPreviewIntent
  restore: VaultPreviewIntent
  projection: BotPreviewIntent
  clear_projection: BotPreviewIntent
  maintenance: MaintenanceIntent
  migration: { plan: MigrationPlan; botsDir: string }
  refresh_discipline: DisciplineRefreshIntent
}

type PreviewTokenRecord = { [A in keyof PreviewIntents]: { action: A; expiresAt: number; intent: PreviewIntents[A] } }[keyof PreviewIntents]
let activePreview: { token: string; record: PreviewTokenRecord } | null = null

export function resetActivePreview(): void {
  activePreview = null
}

// Target the exact token so a delayed cancellation cannot invalidate a newer preview.
export function takePreview(token: string): PreviewTokenRecord | null {
  if (!activePreview || activePreview.token !== token) return null
  const { record } = activePreview
  activePreview = null
  return record
}

export function issuePreviewToken<A extends keyof PreviewIntents>(action: A, intent: PreviewIntents[A]): { token: string; expiresAt: number } {
  const now = Date.now()
  const token = crypto.randomBytes(24).toString('base64url')
  const expiresAt = now + PREVIEW_TOKEN_TTL_MS
  activePreview = { token, record: { action, intent, expiresAt } as PreviewTokenRecord }
  return { token, expiresAt }
}

export function consumePreviewToken<A extends keyof PreviewIntents>(
  token: unknown,
  expectedAction: A
): PreviewIntents[A] {
  const now = Date.now()
  if (typeof token !== 'string' || token.trim().length === 0) {
    const err = new Error('PREVIEW_STALE: 缺少有效的预览令牌，请先重新预览。') as Error & { code?: string }
    err.code = 'PREVIEW_STALE'
    throw err
  }
  const rec = takePreview(token)
  if (!rec || rec.action !== expectedAction || rec.expiresAt <= now) {
    const err = new Error('PREVIEW_STALE: 预览令牌已失效或过期，请重新预览。') as Error & { code?: string }
    err.code = 'PREVIEW_STALE'
    throw err
  }
  return rec.intent as PreviewIntents[A]
}

const SANITIZED_SKILL_ERROR_MESSAGES: Record<string, string> = {
  PREVIEW_STALE: '预览已过期或磁盘状态已变化，请重新预览后再确认。',
  MANIFEST_CORRUPT: '技能清单文件已损坏或不可读，已拒绝写入以保护数据。',
  BOT_NOT_ACTIVE: '目标 Bot 未在当前 Orca 实时注册表中处于活跃状态。',
  BOT_IDENTITY_MISMATCH: '目标 Bot 目录的 bot.json 身份与实时注册表不一致。',
  BOT_ID_AMBIGUOUS: '检测到多个本地 Bot 目录使用相同身份标识，已拒绝写入以防误操作。',
  RECOVERY_PENDING: '存在未完成的操作，可预览续做或退出。',
  RECOVERY_CONFLICT: '待恢复操作的文件归属或内容已变化，已保留现有文件。',
  LEGACY_MANIFEST: '历史整树指纹或事务归属证据缺失，已保留原内容。',
  MIGRATION_SOURCE_UNVERIFIED: '需要与历史摘要一致的独立全局对照包。',
  NO_PENDING_OPERATION: '当前没有可退出的未完成操作。',
  PUBLISH_UNSUPPORTED: '当前卷或系统缺少独占目录移动能力。',
  PUBLISH_CROSS_VOLUME: '待移动目录与事务工作目录需要位于同一卷。',
  PUBLISH_PATH_UNAVAILABLE: '技能或工作目录不可写。',
  MANUAL_MODIFICATION_CONFLICT: '受管技能目录已被手工修改，已拒绝覆盖或删除。',
  DESTINATION_EXISTS: '目标位置已存在同名条目，已拒绝覆盖。',
  PATH_ESCAPE: '检测到符号链接越界或非普通目录/文件，已拦截操作。',
  SYMLINK_NOT_ALLOWED: '检测到非法符号链接，已拦截操作。',
  INVALID_BOT_SKILLS_DIR: 'Bot skills 目录校验失败，必须是普通物理目录。',
  INVALID_SKILL_PACKAGE: '技能包结构不完整或包含非法条目。',
  UNSUPPORTED_FILESYSTEM: '当前文件系统不支持稳定 inode 标识，写操作已安全拦截。',
  CAS_CONFLICT: '目标 Bot 配置文件在预览后发生变更，已中止写入，请刷新重试。',
  INVALID_BOT_TOOLS: '目标 Bot 的 bot-tools.json 格式无效或存在重复服务名，请先修复。',
  UNSUPPORTED_MCP_STATE: '所选 Bot 当前挂载状态不支持一键迁移（如自定义第三方源），请检查后重试。',
  TX_NOT_FOUND: '未找到对应的迁移事务记录，无法撤销。',
  TX_NOT_ROLLBACKABLE: '该迁移事务已撤销或未完整提交，无法重复撤销。',
  RUNTIME_UNAVAILABLE: '未找到可用的 Node 24+ 或内置 Electron 运行时。',
  ORCA_CLI_UNAVAILABLE: '未找到可用的 Orca CLI，无法核验当前 Bot 挂载状态。',
  LOCK_TIMEOUT: '技能仓库正被其他进程占用，请稍后重试。',
  LOCK_ERROR: '无法获取技能仓库排他锁。',
  INVALID_PARAMS: '请求参数不合法，请检查后重试。',
  SKILL_NOT_FOUND: '未找到目标技能。',
  NOT_FOUND: '未找到目标技能或 Bot。',
  IO_ERROR: '文件系统访问失败，请检查权限后重试。'
}

export function toSanitizedSkillError(err: unknown): Error & { code: string } {
  const rawCode =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : ''
  // Strict domain whitelist: NEVER pass through raw Node fs error codes (ENOENT/EACCES/EPERM) or system paths.
  const whitelistedCode = Object.prototype.hasOwnProperty.call(SANITIZED_SKILL_ERROR_MESSAGES, rawCode)
    ? rawCode
    : 'IO_ERROR'
  const msg = SANITIZED_SKILL_ERROR_MESSAGES[whitelistedCode]
  const sanitized = new Error(`${whitelistedCode}: ${msg}`) as Error & { code: string }
  sanitized.code = whitelistedCode
  return sanitized
}

export function runSanitizedSkillOp<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    throw toSanitizedSkillError(err)
  }
}

export function resolveActiveBotByHandle(botHandle: string): BotPreviewIntent['target'] {
  const rec = botHandleToRecord.get(botHandle)
  if (!rec) throw Object.assign(new Error('Unknown Bot handle'), { code: 'BOT_NOT_ACTIVE' })
  const lookup = queryActiveOrcaBots()
  const live = lookup.available ? lookup.byId.get(rec.botId) : undefined
  if (!live) throw Object.assign(new Error('Inactive Bot handle'), { code: 'BOT_NOT_ACTIVE' })
  const disk = resolveUniqueBotDir(resolveSkillPaths(), rec.botId)
  if (disk.botDirName !== rec.dirName) {
    throw Object.assign(new Error('Bot directory changed'), { code: 'BOT_IDENTITY_MISMATCH' })
  }
  return { ...rec, displayName: formatSkillBotDisplayName(live.name, rec.botId, rec.dirName) }
}

export function assertBotStillActive(target: BotPreviewIntent['target']): void {
  const lookup = queryActiveOrcaBots()
  if (!lookup.available || !lookup.byId.has(target.botId)) {
    throw Object.assign(new Error('Bot availability changed since preview'), { code: 'PREVIEW_STALE' })
  }
}
