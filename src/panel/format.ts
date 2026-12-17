// Pure formatting, compact narrow-screen labels, and preview confirmation guards for panel tabs.
import type {
  BotComplianceItem,
  ProviderUsageSummary,
  SkillCategory,
  SkillClearProjectionPreview,
  SkillProjectionPreview
} from '../protocol'
import { SKILL_BLOCKERS } from './state'

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0'
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  if (abs >= 1_000_000_000) {
    return `${sign}${(abs / 1_000_000_000).toFixed(abs >= 100_000_000_000 ? 0 : 1).replace(/\.0$/, '')}B`
  }
  if (abs >= 1_000_000) {
    return `${sign}${(abs / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1).replace(/\.0$/, '')}M`
  }
  if (abs >= 1_000) {
    return `${sign}${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`
  }
  return `${sign}${Math.round(abs)}`
}

export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return 'N/A'
  return `${(ratio * 100).toFixed(1)}%`
}

export function formatCompactPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  return `${Math.round(ratio * 100)}%`
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

export function getComplianceBotKey(bot: BotComplianceItem): string {
  return bot.botId ?? bot.dirName
}

export function formatComplianceBotLabel(bot: BotComplianceItem): string {
  if (bot.botId && bot.dirName && bot.dirName !== bot.botId) {
    return `${bot.botName} (${bot.dirName} · ${bot.botId})`
  }
  return `${bot.botName} (${bot.botId ?? bot.dirName})`
}

export function canConfirmProjection(preview: SkillProjectionPreview): boolean {
  if (preview.recovery?.kind === 'legacy') return false
  return (
    preview.toAdd.length > 0 ||
    preview.toUpdate.length > 0 ||
    preview.toKeep.length > 0 ||
    preview.toRemove.length > 0 ||
    preview.recovery?.kind === 'cleanup'
  )
}

export function canConfirmClearProjection(preview: SkillClearProjectionPreview): boolean {
  if (preview.recovery?.kind === 'legacy') return false
  return preview.toRemove.length > 0 || preview.recovery?.kind === 'cleanup'
}

export function describeSkillBlocker(reason: string): string {
  return Object.hasOwn(SKILL_BLOCKERS, reason) ? SKILL_BLOCKERS[reason] : reason
}

export function isPreviewExpired(expiresAt: number): boolean {
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now()
}

export const freshnessLabels: Record<ProviderUsageSummary['freshnessStatus'], string> = {
  fresh: '扫描新鲜',
  source_newer_than_snapshot: '源会话有新活动，快照未刷新',
  stale_24h: '快照已超过 24 小时',
  stale_48h: '快照已超过 48 小时',
  scan_error: '最近扫描出错',
  scan_disabled: '用量扫描已关闭',
  missing: '快照不存在',
  read_error: '快照读取失败',
  invalid_format: '快照格式异常',
  future_timestamp: '时间戳在未来，请检查系统时间',
  no_recent_activity: '扫描新鲜，未见近期活动'
}

export function formatScanAge(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes) || minutes < 0) return '—'
  if (minutes < 1) return '<1 分钟前'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  return `${(minutes / 60).toFixed(1)} 小时前`
}

export function formatDurationMinutes(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes) || minutes < 0) return '—'
  if (minutes < 60) return `${Math.round(minutes)} 分钟`
  return `${(minutes / 60).toFixed(1)} 小时`
}

export const mcpLabels: Record<BotComplianceItem['mcpStatus'], string> = {
  attached_current: '已挂载当前包',
  attached_stale_version: '已挂载旧版插件，可升级重挂',
  attached_other_source: '其他来源，请人工检查',
  misconfigured: '配置异常，请人工检查',
  missing: '缺失',
  unknown: '未知，请人工检查'
}
export const l1Labels: Record<BotComplianceItem['l1Status'], string> = {
  matched: '受管且匹配', manual_only: '仅手动安装', drifted: '投影漂移', missing: '缺失', unknown: '未知'
}

export const shortFreshnessLabels: Record<ProviderUsageSummary['freshnessStatus'], string> = {
  fresh: '新鲜',
  source_newer_than_snapshot: '有新活',
  stale_24h: '>24h',
  stale_48h: '>48h',
  scan_error: '扫描错',
  scan_disabled: '已关闭',
  missing: '无快照',
  read_error: '读失败',
  invalid_format: '格式错',
  future_timestamp: '时间错',
  no_recent_activity: '无活动'
}

export const SHORT_CATEGORY_LABELS: Record<SkillCategory, string> = {
  'pstack-principle': '原则',
  'pstack-workflow': '工作流',
  'orca-bundled': '官方',
  'bot-discipline': '纪律',
  custom: '自定义'
}

export function shortMcpBadge(
  mcpStatus: BotComplianceItem['mcpStatus'],
  canMigrateToShim?: boolean
): { tone: 'success' | 'warning' | 'danger'; label: string } {
  if (mcpStatus === 'attached_current') {
    return canMigrateToShim
      ? { tone: 'warning', label: '待迁移' }
      : { tone: 'success', label: 'MCP ✓' }
  }
  if (mcpStatus === 'attached_stale_version') return { tone: 'warning', label: '旧版MCP' }
  if (mcpStatus === 'misconfigured') return { tone: 'danger', label: 'MCP异常' }
  if (mcpStatus === 'missing') return { tone: 'warning', label: '缺MCP' }
  return { tone: 'warning', label: 'MCP待查' }
}

export function shortL1Badge(
  l1Status: BotComplianceItem['l1Status'],
  disciplineOutdated?: boolean
): { tone: 'success' | 'warning' | 'neutral'; label: string } {
  if (l1Status === 'matched' && !disciplineOutdated) return { tone: 'success', label: 'L1 ✓' }
  if (l1Status === 'missing') return { tone: 'warning', label: '缺L1' }
  if (disciplineOutdated) return { tone: 'warning', label: 'L1待更' }
  if (l1Status === 'drifted') return { tone: 'warning', label: 'L1漂移' }
  if (l1Status === 'manual_only') return { tone: 'warning', label: 'L1手工' }
  return { tone: 'neutral', label: 'L1未知' }
}
