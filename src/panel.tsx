// Bots Context Hub sidebar panel (Orca components UI, zero build step).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  BotComplianceItem,
  ComplianceAudit,
  ComplianceMigrationPreview,
  DisciplineRefreshPreview,
  HubEntryDetail,
  HubOverview,
  HubSsot,
  LocalCommandRequest,
  ProviderUsageSummary,
  SkillArchivePreview,
  SkillCategory,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillMaintenanceInput,
  SkillMaintenancePreview,
  SkillOperationItem,
  SkillProjectionPreview,
  SkillRestorePreview,
  UsageMetrics
} from './protocol'

const LOW_FREQ_ORCA_SKILL_IDS = new Set([
  'orca-computer-use',
  'orca-emulator',
  'orca-emulator-android',
  'orca-jira',
  'orca-linear',
  'orca-per-workspace-env',
  'orca-plugin-authoring',
  'jira-tickets',
  'linear-tickets'
])

const CATEGORY_LABELS: Record<SkillCategory, string> = {
  'pstack-principle': 'pstack 原则',
  'pstack-workflow': 'pstack 工作流',
  'orca-bundled': 'Orca 官方',
  'bot-discipline': 'Bot 纪律',
  custom: '自定义'
}

const PROFILE_LABELS: Record<string, string> = {
  'group-common': 'group-common（群聊公共基线）',
  lead: 'lead（架构与统筹）',
  researcher: 'researcher（源码与原理调研）',
  builder: 'builder（TS 开发与 TDD）',
  reviewer: 'reviewer（对抗评审与影响面）',
  verifier: 'verifier（验证与基准测试）'
}

const ALL_SCOPES_VALUE = 'all'
const SCOPE_PREFIX = 'scope:'
const UNSELECTED_PROFILE = '__unselected__'
const ENTRIES_PAGE_SIZE = 50
const PREVIEW_PAGE_CHARS = 2400

function encodeScopeOption(scopeName: string | null): string {
  return scopeName === null ? ALL_SCOPES_VALUE : `${SCOPE_PREFIX}${scopeName}`
}

function decodeScopeOption(optionValue: string): string | null {
  if (optionValue === ALL_SCOPES_VALUE) return null
  if (optionValue.startsWith(SCOPE_PREFIX)) return optionValue.slice(SCOPE_PREFIX.length)
  return optionValue
}

const activeTab = atom<string>('activeTab', 'hub', { persist: 'plugin' })
const selectedScopeOption = atom<string>('selectedScope', ALL_SCOPES_VALUE, {
  persist: 'plugin',
  version: 2,
  migrate(stored) {
    // Map legacy '__all__' to ALL, safely fall back ambiguous v1 values ('all' or 'scope:*')
    // to ALL so upgrades never silently switch to a wrong named scope, and encode unambiguous names.
    if (
      typeof stored !== 'string' ||
      stored.length === 0 ||
      stored === '__all__' ||
      stored === ALL_SCOPES_VALUE ||
      stored.startsWith(SCOPE_PREFIX)
    ) {
      return ALL_SCOPES_VALUE
    }
    return `${SCOPE_PREFIX}${stored}`
  }
})
const entriesOffsetAtom = atom<number>(0)
const entryOffsetStack = atom<number[]>([0])
const selectedHandle = atom<string | null>(null)
const selectedSection = atom<string>('all')
const pageHistory = atom<number[]>([0])
const handleBoxOpen = atom<boolean>(false)
const selectedMountIds = atom<string[]>([])
const selectedReattachIds = atom<string[]>([])
const selectedMigrateIds = atom<string[]>([])
const pendingMigrationPreview = atom<ComplianceMigrationPreview | null>(null)
const migrationBusy = atom<boolean>(false)
const migrationError = atom<string | null>(null)
const migrationNotice = atom<{ message: string; txId?: string | null; canRollback?: boolean } | null>(null)
const policyBusy = atom<boolean>(false)
const localCommand = atom<{ kind: LocalCommandRequest['kind']; code: string } | null>(null)
const commandLoading = atom<boolean>(false)
const commandError = atom<string | null>(null)
const complianceFilter = atom<string>('all')

// Independent per-tab loading and error states (fault isolation).
const hubLoading = atom<boolean>(true)
const detailLoading = atom<boolean>(false)
const hubError = atom<string | null>(null)
const detailError = atom<string | null>(null)

const usageLoading = atom<boolean>(true)
const usageError = atom<string | null>(null)

const complianceLoading = atom<boolean>(true)
const complianceError = atom<string | null>(null)

const skillsLoading = atom<boolean>(true)
const skillsError = atom<string | null>(null)
const skillsPreviewBusy = atom<boolean>(false)
const skillsWriting = atom<boolean>(false)
const skillsActionError = atom<string | null>(null)
const skillsActionNotice = atom<{ message: string; warning: boolean } | null>(null)
const archiveCategory = atom<string>('all')
const archivePrefix = atom<string>('')
const selectedArchiveIds = atom<string[]>([])
const pendingArchivePreview = atom<SkillArchivePreview | null>(null)
const pendingRestorePreview = atom<SkillRestorePreview | null>(null)
const selectedProjectionBotHandle = atom<string>('')
const selectedProjectionProfile = atom<string>('')
const pendingProjectionPreview = atom<SkillProjectionPreview | null>(null)
const pendingClearPreview = atom<SkillClearProjectionPreview | null>(null)
const pendingMaintenance = atom<SkillMaintenancePreview | null>(null)
const pendingDisciplineRefresh = atom<DisciplineRefreshPreview | null>(null)

const overviewAtom = atom<HubOverview | null>(null)
const detailAtom = atom<HubEntryDetail | null>(null)
const usageAtom = atom<UsageMetrics | null>(null)
const complianceAtom = atom<ComplianceAudit | null>(null)
const skillsInventoryAtom = atom<SkillGovernanceInventory | null>(null)

// Monotonic request sequence counters to discard stale out-of-order async responses.
let overviewSeq = 0
let detailSeq = 0
let usageSeq = 0
let complianceSeq = 0
let commandSeq = 0
let skillsSeq = 0
let skillsPreviewSeq = 0

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return 'N/A'
  return `${(ratio * 100).toFixed(1)}%`
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

function getComplianceBotKey(bot: BotComplianceItem): string {
  return bot.botId ?? bot.dirName
}

function formatComplianceBotLabel(bot: BotComplianceItem): string {
  if (bot.botId && bot.dirName && bot.dirName !== bot.botId) {
    return `${bot.botName} (${bot.dirName} · ${bot.botId})`
  }
  return `${bot.botName} (${bot.botId ?? bot.dirName})`
}

function canConfirmProjection(preview: SkillProjectionPreview): boolean {
  if (preview.recovery?.kind === 'legacy') return false
  return (
    preview.toAdd.length > 0 ||
    preview.toUpdate.length > 0 ||
    preview.toKeep.length > 0 ||
    preview.toRemove.length > 0 ||
    preview.recovery?.kind === 'cleanup'
  )
}

function canConfirmClearProjection(preview: SkillClearProjectionPreview): boolean {
  if (preview.recovery?.kind === 'legacy') return false
  return preview.toRemove.length > 0 || preview.recovery?.kind === 'cleanup'
}

async function loadEntryDetail(
  handle: string,
  sectionKey: string,
  offset: number,
  expectedScopeOption: string
): Promise<void> {
  const seq = ++detailSeq
  set(detailLoading, true)
  set(detailError, null)
  try {
    const input: { handle: string; section?: number; offset: number; max_chars: number } = {
      handle,
      offset,
      max_chars: PREVIEW_PAGE_CHARS
    }
    if (sectionKey !== 'all') {
      input.section = Number(sectionKey)
    }
    const detail = await plugin.request('hub.entryDetail', input)
    if (
      seq !== detailSeq ||
      read(selectedScopeOption) !== expectedScopeOption ||
      read(selectedHandle) !== handle ||
      read(selectedSection) !== sectionKey
    ) {
      return
    }
    if (detail.section_fallback) {
      set(selectedSection, 'all')
      set(pageHistory, [0])
    }
    set(detailAtom, detail)
  } catch (err) {
    if (seq !== detailSeq || read(selectedHandle) !== handle) return
    set(detailAtom, null)
    set(handleBoxOpen, false)
    set(detailError, `读取条目详情失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === detailSeq) {
      set(detailLoading, false)
    }
  }
}

async function loadHubOverview(scopeOptionValue: string, entriesOffset = 0): Promise<void> {
  const seq = ++overviewSeq
  detailSeq += 1
  set(hubLoading, true)
  set(hubError, null)
  set(detailError, null)
  set(detailLoading, false)
  set(handleBoxOpen, false)
  set(entriesOffsetAtom, entriesOffset)

  const scopeName = decodeScopeOption(scopeOptionValue)
  try {
    const reqInput: { scope?: string; offset: number; limit: number } = {
      offset: entriesOffset,
      limit: ENTRIES_PAGE_SIZE
    }
    if (scopeName !== null) {
      reqInput.scope = scopeName
    }
    const overview = await plugin.request('hub.overview', reqInput)
    if (seq !== overviewSeq || read(selectedScopeOption) !== scopeOptionValue) return

    // If persisted scope disappeared from DB, automatically fall back to ALL and immediately re-query.
    if (scopeName !== null && !overview.scopes.includes(scopeName)) {
      set(selectedScopeOption, ALL_SCOPES_VALUE)
      set(entryOffsetStack, [0])
      set(selectedHandle, null)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
      set(overviewAtom, null)
      void loadHubOverview(ALL_SCOPES_VALUE, 0)
      return
    }

    set(overviewAtom, overview)

    const currentHandle = read(selectedHandle)
    if (currentHandle && overview.entries.some((e) => e.handle === currentHandle)) {
      const hist = read(pageHistory)
      const currentOffset = hist[hist.length - 1] ?? 0
      await loadEntryDetail(currentHandle, read(selectedSection), currentOffset, scopeOptionValue)
    } else if (overview.entries.length > 0) {
      const firstHandle = overview.entries[0].handle
      set(selectedHandle, firstHandle)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
      await loadEntryDetail(firstHandle, 'all', 0, scopeOptionValue)
    } else {
      set(selectedHandle, null)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
    }
  } catch (err) {
    if (seq !== overviewSeq) return
    set(overviewAtom, null)
    set(selectedHandle, null)
    set(detailAtom, null)
    set(handleBoxOpen, false)
    set(hubError, toErrorMessage(err))
  } finally {
    if (seq === overviewSeq) {
      set(hubLoading, false)
    }
  }
}

async function loadUsageMetrics(): Promise<void> {
  const seq = ++usageSeq
  set(usageLoading, true)
  set(usageError, null)
  try {
    const usage = await plugin.request('metrics.usage')
    if (seq !== usageSeq) return
    set(usageAtom, usage)
  } catch (err) {
    if (seq !== usageSeq) return
    set(usageError, toErrorMessage(err))
  } finally {
    if (seq === usageSeq) {
      set(usageLoading, false)
    }
  }
}

function clearLocalCommand(): void {
  commandSeq++
  set(localCommand, null)
  set(commandError, null)
  set(commandLoading, false)
}

function selectMountIds(ids: string[]): void {
  clearLocalCommand()
  set(selectedMountIds, ids)
}

function selectReattachIds(ids: string[]): void {
  clearLocalCommand()
  set(selectedReattachIds, ids)
}

function selectMigrateIds(ids: string[]): void {
  const prev = read(pendingMigrationPreview)
  if (prev?.previewToken) revokePreview(prev.previewToken)
  set(pendingMigrationPreview, null)
  set(migrationError, null)
  set(selectedMigrateIds, ids)
}

async function requestMigrationPreview(ids = read(selectedMigrateIds)): Promise<void> {
  if (read(migrationBusy) || ids.length === 0) return
  const prev = read(pendingMigrationPreview)
  if (prev?.previewToken) revokePreview(prev.previewToken)
  set(pendingMigrationPreview, null)
  set(migrationError, null)
  set(migrationNotice, null)
  set(migrationBusy, true)
  try {
    const preview = await plugin.request('compliance.previewMigrate', { botIds: ids })
    set(pendingMigrationPreview, preview)
  } catch (err) {
    set(migrationError, `预览一键迁移失败: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

async function confirmMigration(): Promise<void> {
  const preview = read(pendingMigrationPreview)
  if (!preview || read(migrationBusy)) return
  if (isPreviewExpired(preview.expiresAt)) {
    set(pendingMigrationPreview, null)
    set(migrationError, '迁移预览已过期，请重新预览后再执行。')
    return
  }
  const token = preview.previewToken
  set(pendingMigrationPreview, null)
  set(migrationBusy, true)
  set(migrationError, null)
  try {
    const res = await plugin.request('compliance.applyMigrate', { previewToken: token })
    set(selectedMigrateIds, [])
    set(migrationNotice, {
      message: res.status === 'noop'
        ? '所选 Bot 均已处于最新稳定 Shim 挂载状态，无需写入。'
        : `已完成原子迁移 ${res.migratedCount} 项、新接入 ${res.attachedCount} 项（新会话生效，运行中会话请重开或重启空闲会话）。`,
      txId: res.txId || null,
      canRollback: res.canRollback
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(migrationError, `执行一键迁移失败（已自动回滚未完成更改）: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

async function rollbackMigrationByTxId(txId: string): Promise<void> {
  if (!txId || read(migrationBusy)) return
  set(migrationBusy, true)
  set(migrationError, null)
  try {
    const res = await plugin.request('compliance.rollbackMigrate', { txId })
    set(migrationNotice, {
      message: `已撤销迁移事务 ${res.txId}：还原 ${res.restoredCount} 项${res.skippedModifiedCount > 0 ? `，跳过外部已改写 ${res.skippedModifiedCount} 项` : ''}（新会话生效）。`,
      txId: null,
      canRollback: false
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(migrationError, `撤销迁移失败: ${toErrorMessage(err)}`)
  } finally {
    set(migrationBusy, false)
  }
}

async function toggleAutoMigratePolicy(nextEnabled: boolean): Promise<void> {
  if (read(policyBusy)) return
  set(policyBusy, true)
  set(migrationError, null)
  try {
    const updated = await plugin.request('compliance.setAutoMigratePolicy', { autoMigrateStaleOnActivate: nextEnabled })
    const cur = read(complianceAtom)
    if (cur) set(complianceAtom, { ...cur, autoMigrateStaleOnActivate: updated.autoMigrateStaleOnActivate })
    set(migrationNotice, {
      message: updated.autoMigrateStaleOnActivate
        ? '已开启「插件升级时自动迁移存量旧版挂载」（仅作用于旧版 hash 存量 Bot，不触碰未接入 Bot 与 SOUL.md）。'
        : '已关闭「插件升级时自动迁移存量旧版挂载」（恢复默认手动一键预览/确认模式）。'
    })
  } catch (err) {
    set(migrationError, `更新自动迁移策略失败: ${toErrorMessage(err)}`)
  } finally {
    set(policyBusy, false)
  }
}

async function requestDisciplineRefreshPreview(): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewRefreshDiscipline')
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingDisciplineRefresh, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览纪律技能刷新失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmDisciplineRefresh(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingDisciplineRefresh)
  if (!preview || !preview.previewToken || preview.expiresAt === null) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '纪律技能刷新预览已过期，请重新预览。')
    return
  }
  const token = preview.previewToken
  set(pendingDisciplineRefresh, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const res = await plugin.request('skills.applyRefreshDiscipline', { previewToken: token })
    set(skillsActionNotice, {
      message: `已刷新纪律技能（${res.vaultUpdated ? 'Vault 已更新' : 'Vault 已是最新'}，同步 ${res.updatedBots.length} 个 Bot 投影${res.failedBots.length > 0 ? `，失败 ${res.failedBots.length} 个` : ''}，全程未改 SOUL.md）。`,
      warning: res.failedBots.length > 0
    })
    void loadComplianceAudit(true)
  } catch (err) {
    set(skillsActionError, `刷新纪律技能失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

async function showLocalCommand(input: LocalCommandRequest): Promise<void> {
  clearLocalCommand()
  const seq = commandSeq
  set(commandLoading, true)
  try {
    const { command } = await plugin.request('compliance.buildCommands', input)
    if (seq === commandSeq) set(localCommand, { kind: input.kind, code: command })
  } catch {
    if (seq === commandSeq) set(commandError, '本机命令生成失败，请刷新并检查运行时、插件脚本与挂载状态。')
  } finally {
    if (seq === commandSeq) set(commandLoading, false)
  }
}

async function loadComplianceAudit(refresh = true): Promise<void> {
  selectMountIds([])
  selectReattachIds([])
  selectMigrateIds([])
  set(complianceAtom, null)
  const seq = ++complianceSeq
  set(complianceLoading, true)
  set(complianceError, null)
  try {
    const compliance = await plugin.request('compliance.audit', { refresh })
    if (seq !== complianceSeq) return
    set(complianceAtom, compliance)
  } catch (err) {
    if (seq !== complianceSeq) return
    set(complianceError, toErrorMessage(err))
  } finally {
    if (seq === complianceSeq) {
      set(complianceLoading, false)
    }
  }
}

function revokePreview(previewToken: string | null | undefined): void {
  if (!previewToken) return
  void plugin.request('skills.invalidatePreview', { previewToken }).catch(() => {
    set(skillsActionError, '无法确认预览令牌已作废，请刷新技能盘点。')
  })
}

function invalidatePendingSkillPreviews(): void {
  const pending = read(pendingArchivePreview) ?? read(pendingRestorePreview) ?? read(pendingProjectionPreview)
    ?? read(pendingClearPreview) ?? read(pendingMaintenance) ?? read(pendingDisciplineRefresh)
  revokePreview(pending?.previewToken)
  skillsPreviewSeq += 1
  set(skillsPreviewBusy, false)
  set(pendingArchivePreview, null)
  set(pendingRestorePreview, null)
  set(pendingProjectionPreview, null)
  set(pendingClearPreview, null)
  set(pendingMaintenance, null)
  set(pendingDisciplineRefresh, null)
}

const SKILL_BLOCKERS: Record<string, string> = {
  LEGACY_MANIFEST: '缺少可信的历史整树指纹或事务归属证据，原内容已保留',
  manual_skill_conflict: '存在同名手工技能',
  MANUAL_MODIFICATION_CONFLICT: '受管技能有手工改动或归属无法核验',
  RECOVERY_CONFLICT: '历史目录树或事务归属与当前内容不一致',
  SOURCE_CHANGED: '已确认的投影来源发生变化',
  MIGRATION_SOURCE_UNVERIFIED: '缺少与历史摘要一致的独立全局对照包',
  NO_PENDING_OPERATION: '没有可退出的未完成事务',
  PUBLISH_UNSUPPORTED: '文件系统或宿主缺少独占移动能力',
  PUBLISH_CROSS_VOLUME: '目录与事务工作区位于不同的卷',
  PUBLISH_PATH_UNAVAILABLE: '操作所需目录不可写'
}

function describeSkillBlocker(reason: string): string {
  return Object.hasOwn(SKILL_BLOCKERS, reason) ? SKILL_BLOCKERS[reason] : reason
}

function isPreviewExpired(expiresAt: number): boolean {
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now()
}

function skillActionsUnavailable(): boolean {
  return read(skillsWriting) || read(skillsLoading) || Boolean(read(skillsError)) || !read(skillsInventoryAtom)
}

function showSkillReceipt(message: string, items: SkillOperationItem[], conflicts: number): void {
  const pending = items.filter((item) => item.status === 'recoverable_error')
  const skipped = items.filter((item) => item.status === 'skipped')
  const rejected = items.filter((item) => item.status === 'conflict')
  const cleanup = items.filter((item) => item.reason === 'CLEANUP_PENDING')
  const retained = items.filter((item) => item.reason === 'UNVERIFIED_SCRATCH_RETAINED')
  const details = [
    pending.length ? `待重试 ${pending.map((item) => item.skillId).join('、')}` : '',
    skipped.length ? `未执行 ${skipped.map((item) => item.skillId).join('、')}` : '',
    rejected.length ? `有冲突 ${rejected.map((item) => item.skillId).join('、')}` : '',
    cleanup.length ? `数据已提交，私有副本待清扫 ${cleanup.map((item) => item.skillId).join('、')}` : '',
    retained.length ? `已保留无法核验归属的暂存内容 ${retained.map((item) => item.skillId).join('、')}` : ''
  ].filter(Boolean)
  set(skillsActionNotice, {
    message: details.length ? `${message} ${details.join('。')}。` : message,
    warning: details.length > 0 || conflicts > 0
  })
}

async function loadSkillInventory(): Promise<void> {
  const seq = ++skillsSeq
  invalidatePendingSkillPreviews()
  set(skillsLoading, true)
  set(skillsError, null)
  try {
    const inv = await plugin.request('skills.inventory')
    if (seq !== skillsSeq) return
    set(skillsInventoryAtom, inv)

    const globalIdSet = new Set(inv.globalSkills.map((s) => s.skillId))
    const filteredSelected = read(selectedArchiveIds).filter((id) => globalIdSet.has(id))
    set(selectedArchiveIds, filteredSelected)

    const activeBots = inv.activeBotCheckAvailable ? inv.bots.filter((b) => b.activeInOrca) : []
    const profileKeys = Object.keys(inv.profiles)
    const savedProfileFor = (bot: SkillGovernanceInventory['bots'][number] | undefined): string =>
      bot?.profile && profileKeys.includes(bot.profile) ? bot.profile : ''

    const curBotHandle = read(selectedProjectionBotHandle)
    const curProfile = read(selectedProjectionProfile)
    if (activeBots.length > 0) {
      const existingBot = activeBots.find((b) => b.botHandle === curBotHandle)
      if (!existingBot) {
        set(selectedProjectionBotHandle, activeBots[0].botHandle)
        set(selectedProjectionProfile, savedProfileFor(activeBots[0]))
      } else if (curProfile && !profileKeys.includes(curProfile)) {
        set(selectedProjectionProfile, savedProfileFor(existingBot))
      }
    } else {
      set(selectedProjectionBotHandle, '')
      set(selectedProjectionProfile, '')
    }
  } catch (err) {
    if (seq !== skillsSeq) return
    invalidatePendingSkillPreviews()
    set(skillsError, toErrorMessage(err))
  } finally {
    if (seq === skillsSeq) {
      set(skillsLoading, false)
    }
  }
}

function selectArchiveGroup(ids: string[], selected: boolean): void {
  if (skillActionsUnavailable() || read(skillsPreviewBusy)) return
  invalidatePendingSkillPreviews()
  set(skillsActionError, null)
  const next = new Set(read(selectedArchiveIds))
  for (const id of ids) {
    if (selected) next.add(id)
    else next.delete(id)
  }
  set(selectedArchiveIds, [...next])
}

function getGlobalSkillReferences(
  inv: SkillGovernanceInventory,
  skill: SkillGovernanceInventory['globalSkills'][number]
): { bots: string[]; profiles: string[]; referenced: boolean } {
  const bots =
    Array.isArray(skill.referencedByBots)
      ? skill.referencedByBots
      : inv.bots
          .filter((b) => b.activeInOrca && b.managedSkills.some((m) => m.skillId === skill.skillId))
          .map((b) => b.botName)
  const profiles =
    Array.isArray(skill.referencedByProfiles)
      ? skill.referencedByProfiles
      : Object.entries(inv.profiles)
          .filter(([, ids]) => ids.includes(skill.skillId))
          .map(([name]) => name)
  return { bots, profiles, referenced: bots.length > 0 || profiles.length > 0 }
}

function applyArchiveQuickFilter(inv: SkillGovernanceInventory, mode: 'low-freq-orca' | 'excess'): void {
  if (mode === 'low-freq-orca') {
    selectArchiveGroup(
      inv.globalSkills
        .filter((s) => LOW_FREQ_ORCA_SKILL_IDS.has(s.skillId) && !getGlobalSkillReferences(inv, s).referenced)
        .map((s) => s.skillId),
      true
    )
    return
  }
  const excessCount = Math.max(0, inv.globalCount - inv.healthyLimit)
  const priority = (cat: SkillCategory, id: string): number => {
    if (cat === 'pstack-principle') return 1
    if (LOW_FREQ_ORCA_SKILL_IDS.has(id)) return 2
    if (cat === 'pstack-workflow') return 3
    if (cat === 'custom') return 4
    if (cat === 'orca-bundled') return 5
    return 99
  }
  const candidates = inv.globalSkills
    .filter((s) => s.category !== 'bot-discipline' && !getGlobalSkillReferences(inv, s).referenced)
    .slice()
    .sort((a, b) => {
      const diff = priority(a.category, a.skillId) - priority(b.category, b.skillId)
      return diff !== 0 ? diff : a.skillId.localeCompare(b.skillId)
    })
  selectArchiveGroup(candidates.slice(0, excessCount).map(s => s.skillId), true)
}

async function requestArchivePreview(ids = read(selectedArchiveIds)): Promise<void> {
  if (skillActionsUnavailable()) return
  if (ids.length === 0) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewArchive', { skillIds: ids })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingArchivePreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览归档失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmArchive(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingArchivePreview)
  if (!preview || preview.toArchive.length === 0) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '归档预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingArchivePreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request('skills.archive', { previewToken })
    set(selectedArchiveIds, [])
    showSkillReceipt(
      `已归档 ${result.archived.length} 项到 Vault，移除 ${result.removedAliasLabels.length} 个别名链接。`,
      result.items, result.conflicts.length
    )
    void loadUsageMetrics()
  } catch (err) {
    set(skillsActionError, `执行归档失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

async function requestRestorePreview(skillIds: string[] | 'all'): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewRestore', { skillIds })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingRestorePreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览还原失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmRestore(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingRestorePreview)
  if (!preview || preview.toRestore.length === 0) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionError, '还原预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingRestorePreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request('skills.restore', { previewToken })
    showSkillReceipt(
      `已完全还原 ${result.restored.length} 项到全局目录，重建 ${result.restoredAliasLabels.length} 个别名链接。`,
      result.items, result.conflicts.length
    )
    void loadUsageMetrics()
  } catch (err) {
    set(skillsActionError, `执行还原失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

async function requestProjectionPreview(botHandle: string, profileName: string): Promise<void> {
  if (skillActionsUnavailable() || !botHandle || !profileName) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewProjection', { botHandle, profileName })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingProjectionPreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览角色投影失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmProjection(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingProjectionPreview)
  if (!preview || !canConfirmProjection(preview)) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '投影预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingProjectionPreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request('skills.applyProjection', { previewToken })
    showSkillReceipt(
      `${result.displayName} 的投影已新增 ${result.added.length} 项，更新 ${result.updated.length} 项，移除 ${result.removed.length} 项。手工冲突 ${result.manualConflicts.length} 项。`,
      result.items, result.manualConflicts.length
    )
    void loadComplianceAudit()
  } catch (err) {
    set(skillsActionError, `执行投影失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

async function requestClearProjectionPreview(botHandle: string): Promise<void> {
  if (skillActionsUnavailable() || !botHandle) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewClearProjection', { botHandle })
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingClearPreview, preview)
  } catch (err) {
    if (seq !== skillsPreviewSeq) return
    set(skillsActionError, `预览清理投影失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmClearProjection(): Promise<void> {
  if (skillActionsUnavailable()) return
  const preview = read(pendingClearPreview)
  if (!preview || !canConfirmClearProjection(preview)) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '清理预览已过期，请重新预览后再确认。')
    return
  }
  const previewToken = preview.previewToken
  set(pendingClearPreview, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request('skills.clearProjection', { previewToken })
    showSkillReceipt(
      `已清理 ${result.displayName} 的 ${result.removed.length} 项受管投影，保留 ${result.preservedManualSkills.length} 项手工技能。`,
      result.items, result.manualConflicts.length
    )
    void loadComplianceAudit()
  } catch (err) {
    set(skillsActionError, `清理投影失败: ${toErrorMessage(err)}`)
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

async function requestMaintenancePreview(input: SkillMaintenanceInput): Promise<void> {
  if (skillActionsUnavailable()) return
  invalidatePendingSkillPreviews()
  const seq = ++skillsPreviewSeq
  set(skillsPreviewBusy, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const preview = await plugin.request('skills.previewMaintenance', input)
    if (seq !== skillsPreviewSeq) return revokePreview(preview.previewToken)
    set(pendingMaintenance, preview)
  } catch (err) {
    if (seq === skillsPreviewSeq) set(skillsActionError, toErrorMessage(err))
  } finally {
    if (seq === skillsPreviewSeq) set(skillsPreviewBusy, false)
  }
}

async function confirmMaintenance(): Promise<void> {
  const preview = read(pendingMaintenance)
  if (skillActionsUnavailable() || !preview?.previewToken || preview.expiresAt === null) return
  if (isPreviewExpired(preview.expiresAt)) {
    invalidatePendingSkillPreviews()
    set(skillsActionNotice, null)
    set(skillsActionError, '维护预览已过期，请重新预览后再确认。')
    return
  }
  set(pendingMaintenance, null)
  set(skillsWriting, true)
  set(skillsActionError, null)
  set(skillsActionNotice, null)
  try {
    const result = await plugin.request('skills.applyMaintenance', { previewToken: preview.previewToken })
    const message = result.mode === 'migrate' ? `已为 ${result.skillId} 登记整树指纹。`
      : result.mode === 'restore_original' ? `已恢复 ${result.skillId} 的可信原副本并退出事务。`
        : `已退出 ${result.skillId} 的未完成事务。`
    set(skillsActionNotice, { message: result.retained ? `${message} 已登记保留的副本或公开内容。` : message, warning: result.retained })
  } catch (err) {
    set(skillsActionError, toErrorMessage(err))
  } finally {
    set(skillsWriting, false)
    void loadSkillInventory()
  }
}

function refreshAll(refresh = true): void {
  void loadHubOverview(read(selectedScopeOption), read(entriesOffsetAtom))
  void loadUsageMetrics()
  void loadComplianceAudit(refresh)
  void loadSkillInventory()
}

function handleScopeChange(nextScopeOption: string): void {
  set(selectedScopeOption, nextScopeOption)
  set(entriesOffsetAtom, 0)
  set(entryOffsetStack, [0])
  set(overviewAtom, null)
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(nextScopeOption, 0)
}

function handleEntriesNextPage(overview: HubOverview): void {
  const nextOffset = overview.entriesNextOffset ?? overview.entriesOffset + overview.entries.length
  if (nextOffset <= overview.entriesOffset) return
  const stack = read(entryOffsetStack)
  set(entryOffsetStack, [...stack, nextOffset])
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), nextOffset)
}

function handleEntriesPrevPage(): void {
  const stack = read(entryOffsetStack)
  const nextStack = stack.length > 1 ? stack.slice(0, -1) : [0]
  const prevOffset = nextStack[nextStack.length - 1] ?? 0
  set(entryOffsetStack, nextStack)
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), prevOffset)
}

function handleSelectEntry(handle: string): void {
  set(selectedHandle, handle)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadEntryDetail(handle, 'all', 0, read(selectedScopeOption))
}

function handleSelectSection(value: string): void {
  set(selectedSection, value)
  set(pageHistory, [0])
  const handle = read(selectedHandle)
  if (handle) {
    void loadEntryDetail(handle, value, 0, read(selectedScopeOption))
  }
}

function handleNextPage(detail: HubEntryDetail): void {
  if (detail.next_offset === null) return
  const nextOffset = detail.next_offset
  const hist = read(pageHistory)
  set(pageHistory, [...hist, nextOffset])
  void loadEntryDetail(detail.handle, read(selectedSection), nextOffset, read(selectedScopeOption))
}

function handlePrevPage(detail: HubEntryDetail): void {
  const hist = read(pageHistory)
  if (hist.length <= 1) return
  const nextHist = hist.slice(0, -1)
  const prevOffset = nextHist[nextHist.length - 1] ?? 0
  set(pageHistory, nextHist)
  void loadEntryDetail(detail.handle, read(selectedSection), prevOffset, read(selectedScopeOption))
}

export function setup(_ctx: PanelContext): void {
  refreshAll(false)
}

function renderSsotCard(ssot: HubSsot | undefined, scopeLabel: string) {
  if (!ssot || !ssot.exists) {
    return (
      <Card title={`SSOT 真理单 · ${scopeLabel}`} description="当前 Scope 尚未初始化 SSOT">
        <Text muted size="xs">
          可通过 MCP 工具 ctx_ssot_patch 写入目标、决策、约束与待决问题。
        </Text>
      </Card>
    )
  }

  return (
    <Card title={`SSOT 真理单 · ${ssot.scope}`} description={`版本 v${ssot.version}`}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Badge tone="accent">{`v${ssot.version}`}</Badge>
          {ssot.updated_at > 0 ? <RelativeTime at={ssot.updated_at} muted /> : null}
        </Row>
        <Text weight="semibold" size="sm">
          {`目标：${ssot.goal.trim() || '（缺 goal）'}`}
        </Text>
        <Collapsible title={`已锁定决策 (${ssot.decisions.length})`} defaultOpen>
          {ssot.decisions.length === 0 ? (
            <Text muted size="xs">
              暂无决策记录
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.decisions.map((item, idx) => (
                <Text key={`d-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
        <Collapsible title={`约束与红线 (${ssot.constraints.length})`}>
          {ssot.constraints.length === 0 ? (
            <Text muted size="xs">
              暂无约束记录
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.constraints.map((item, idx) => (
                <Text key={`c-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
        <Collapsible title={`待决问题 (${ssot.open_questions.length})`}>
          {ssot.open_questions.length === 0 ? (
            <Text muted size="xs">
              暂无待决问题
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.open_questions.map((item, idx) => (
                <Text key={`q-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
      </Stack>
    </Card>
  )
}

function renderHubTab() {
  const isLoading = read(hubLoading)
  const err = read(hubError)
  const detErr = read(detailError)
  const overview = read(overviewAtom)
  const detail = read(detailAtom)
  const scopeOpt = read(selectedScopeOption)
  const scopeName = decodeScopeOption(scopeOpt)
  const currentHandle = read(selectedHandle)
  const showHandleBox = read(handleBoxOpen)
  const isDetailLoading = read(detailLoading)
  const sectionVal = read(selectedSection)
  const hist = read(pageHistory)
  const entryHist = read(entryOffsetStack)

  const validOverview =
    overview &&
    ((scopeName === null && overview.scopeFilter === null) ||
      overview.scopeFilter === scopeName)
      ? overview
      : null

  const validDetail =
    detail &&
    detail.handle === currentHandle &&
    (scopeName === null || detail.scope === scopeName)
      ? detail
      : null

  const showEntriesPagination = Boolean(
    validOverview && (validOverview.entriesHasMore || validOverview.entriesOffset > 0 || entryHist.length > 1)
  )

  const curEntriesOffset = read(entriesOffsetAtom)
  const canStepBackOnError = curEntriesOffset > 0 || entryHist.length > 1

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="上下文加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Row gap="xs" wrap>
              <Button size="xs" variant="outline" onPress={() => void loadHubOverview(scopeOpt, curEntriesOffset)}>
                重试
              </Button>
              {canStepBackOnError ? (
                <Button size="xs" variant="ghost" onPress={handleEntriesPrevPage}>
                  上一批
                </Button>
              ) : null}
              {canStepBackOnError ? (
                <Button size="xs" variant="ghost" onPress={() => handleScopeChange(scopeOpt)}>
                  回到首批
                </Button>
              ) : null}
              {scopeName !== null ? (
                <Button size="xs" variant="ghost" onPress={() => handleScopeChange(ALL_SCOPES_VALUE)}>
                  切回全部
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !validOverview ? (
        <Row gap="sm" align="center">
          <Spinner label="正在加载 Context Hub 数据" />
          <Text muted size="sm">
            正在读取只读快照...
          </Text>
        </Row>
      ) : !validOverview ? (
        <EmptyState icon="database" title="暂无上下文数据" description="点击刷新重新加载 SQLite 与 Phase 1 文档。" />
      ) : (
        <Stack gap="md">
          <Card
            title="存储总览"
            description={validOverview.dbExists ? 'SQLite WAL 已就绪' : '数据库尚未初始化（首次 ctx_put 自动创建）'}
          >
            <KeyValue
              label="Context Hub 指标"
              items={[
                { label: '已入库条目', value: String(validOverview.totalEntries) },
                { label: '缺 author_bot 的文档', value: String(validOverview.missingAuthors ?? '—') },
                { label: '缺 goal 的 SSOT（全部）', value: validOverview.ssots.filter(s => !s.goal.trim()).map(s => s.scope).join('、') || '无' },
                { label: '累计字符数', value: formatNumber(validOverview.totalChars) },
                { label: '预估指针节省', value: `${formatNumber(validOverview.estimatedSavedChars)} chars` },
                { label: 'Phase 1 文件', value: String(validOverview.phase1Files.length) }
              ]}
            />
          </Card>

          {validOverview.scopes.length > 0 ? (
            <Select
              label="Scope 切换"
              value={encodeScopeOption(scopeName)}
              options={[
                { value: ALL_SCOPES_VALUE, label: `全部 Scope (${validOverview.scopes.length})` },
                ...validOverview.scopes.map((s) => ({ value: encodeScopeOption(s), label: s }))
              ]}
              onChange={handleScopeChange}
            />
          ) : null}

          {renderSsotCard(
            (scopeName === null ? validOverview.scopes[0] : scopeName)
              ? validOverview.ssots.find(
                  (s) => s.scope === (scopeName === null ? validOverview.scopes[0] : scopeName)
                )
              : undefined,
            (scopeName === null ? validOverview.scopes[0] : scopeName) ?? 'default'
          )}

          <Card
            title={`ctx:// 条目清单 (${validOverview.entries.length} / ${validOverview.totalEntries})`}
            description="点击条目查看章节目录与分页预览"
          >
            {validOverview.entries.length === 0 ? (
              <Stack gap="sm">
                <EmptyState
                  icon="file-text"
                  title="暂无已入库条目"
                  description="使用 MCP 工具 ctx_put 写入文档后将在此展示。"
                />
                {validOverview.entriesOffset > 0 || entryHist.length > 1 ? (
                  <Button size="xs" variant="outline" onPress={handleEntriesPrevPage}>
                    上一批
                  </Button>
                ) : null}
              </Stack>
            ) : (
              <Stack gap="sm">
                <List label="ctx 条目列表">
                  {validOverview.entries.map((entry) => (
                    <ListItem
                      key={entry.handle}
                      icon="file-text"
                      title={entry.title}
                      description={`${entry.handle} · ${formatNumber(entry.char_count)} chars · ${entry.section_count} 节`}
                      current={entry.handle === currentHandle}
                      onPress={() => handleSelectEntry(entry.handle)}
                    />
                  ))}
                </List>

                {showEntriesPagination ? (
                  <Row gap="xs" justify="between" align="center">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={validOverview.entriesOffset <= 0 && entryHist.length <= 1}
                      onPress={handleEntriesPrevPage}
                    >
                      上一批
                    </Button>
                    <Text muted size="xs">
                      {`第 ${validOverview.entriesOffset + 1}..${validOverview.entriesOffset + validOverview.entries.length} / ${validOverview.totalEntries} 条`}
                    </Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!validOverview.entriesHasMore}
                      onPress={() => handleEntriesNextPage(validOverview)}
                    >
                      下一批
                    </Button>
                  </Row>
                ) : null}
              </Stack>
            )}
          </Card>

          {detErr ? (
            <Callout tone="danger" title="条目详情加载失败">
              <Stack gap="xs">
                <Text size="xs">{detErr}</Text>
                {currentHandle ? (
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => {
                        const curOffset = hist[hist.length - 1] ?? 0
                        void loadEntryDetail(currentHandle, sectionVal, curOffset, scopeOpt)
                      }}
                    >
                      重试
                    </Button>
                    {sectionVal !== 'all' ? (
                      <Button size="xs" variant="ghost" onPress={() => handleSelectSection('all')}>
                        回退查看全文
                      </Button>
                    ) : null}
                  </Row>
                ) : null}
              </Stack>
            </Callout>
          ) : null}

          {isDetailLoading ? (
            <Row gap="sm" align="center">
              <Spinner label="加载条目详情" />
              <Text muted size="xs">
                正在读取条目内容...
              </Text>
            </Row>
          ) : validDetail ? (
            <Card title={validDetail.title} description={validDetail.summary}>
              <Stack gap="sm">
                <Row justify="between" align="center" wrap>
                  <Code>{validDetail.handle}</Code>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="copy"
                    onPress={() => set(handleBoxOpen, !showHandleBox)}
                  >
                    {showHandleBox ? '隐藏句柄框' : '展开可复制句柄'}
                  </Button>
                </Row>

                {showHandleBox ? <CodeView code={validDetail.handle} label="可复制 Handle" /> : null}

                <KeyValue
                  label="条目元信息"
                  items={[
                    { label: '总字数', value: formatNumber(validDetail.total_chars) },
                    {
                      label: '章节数',
                      value: validDetail.sections_truncated
                        ? `${validDetail.sections.length} / ${validDetail.total_sections}`
                        : String(validDetail.total_sections)
                    },
                    { label: '作者', value: validDetail.author_bot ?? '-' },
                    { label: '关联 Item', value: validDetail.item_ref ?? '-' }
                  ]}
                />

                {validDetail.sections.length > 1 ? (
                  <Select
                    label="按章节预览"
                    value={sectionVal}
                    options={[
                      { value: 'all', label: `全文 (${formatNumber(validDetail.total_chars)} chars)` },
                      ...validDetail.sections.map((sec) => ({
                        value: String(sec.index),
                        label: `${sec.index}. ${sec.heading} (${formatNumber(sec.chars)} chars)`
                      }))
                    ]}
                    onChange={handleSelectSection}
                  />
                ) : null}

                {validDetail.truncation_notice ? (
                  <Callout tone="warning" title="内容已按预算截断">
                    <Text size="xs">{validDetail.truncation_notice}</Text>
                  </Callout>
                ) : null}

                <CodeView code={validDetail.text} language="markdown" label="内容预览" wrap maxHeight="md" />

                <Row gap="xs" justify="between">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={hist.length <= 1}
                    onPress={() => handlePrevPage(validDetail)}
                  >
                    上一页
                  </Button>
                  <Text muted size="xs">
                    {`偏移 ${validDetail.offset}..${validDetail.offset + validDetail.returned_chars} / ${validDetail.section_chars}`}
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!validDetail.truncated || validDetail.next_offset === null}
                    onPress={() => handleNextPage(validDetail)}
                  >
                    下一页
                  </Button>
                </Row>
              </Stack>
            </Card>
          ) : null}

          <Card
            title={`Phase 1 本地上下文文件 (${validOverview.phase1Files.length})`}
            description="只读扫描 ~/.orca/bots/group-orca/context/"
          >
            {validOverview.phase1Files.length === 0 ? (
              <Text muted size="xs">
                未发现 Phase 1 Markdown 文件。
              </Text>
            ) : (
              <List label="Phase 1 文件列表">
                {validOverview.phase1Files.map((file) => (
                  <ListItem
                    key={file.relativePath}
                    icon="file"
                    title={file.title}
                    description={`${file.relativePath} · ${formatNumber(file.sizeBytes)} B`}
                  >
                    <Badge tone={file.status === 'ingested' ? 'success' : 'neutral'}>
                      {file.status === 'ingested' ? '已入库' : '文件态'}
                    </Badge>
                  </ListItem>
                ))}
              </List>
            )}
          </Card>
        </Stack>
      )}
    </Stack>
  )
}

const freshnessLabels: Record<ProviderUsageSummary['freshnessStatus'], string> = {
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

function formatScanAge(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes) || minutes < 0) return '—'
  if (minutes < 1) return '<1 分钟前'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  return `${(minutes / 60).toFixed(1)} 小时前`
}

function formatDurationMinutes(minutes: number | null | undefined): string {
  if (minutes == null || !Number.isFinite(minutes) || minutes < 0) return '—'
  if (minutes < 60) return `${Math.round(minutes)} 分钟`
  return `${(minutes / 60).toFixed(1)} 小时`
}

function renderProviderCard(summary: ProviderUsageSummary, label: string) {
  const status = summary.freshnessStatus
  const fallback = summary.freshnessSource === 'fileMtimeMs'
  const labelText = fallback ? freshnessLabels[status].replace('扫描新鲜', '文件近期更新') : freshnessLabels[status]
  const time = (ms: number | null | undefined) => ms == null ? '—' : new Date(ms).toLocaleString()
  const scanAgeMinutes = summary.scanAgeMinutes ?? (
    summary.freshnessAgeMs != null && summary.freshnessAgeMs >= 0
      ? Math.round(summary.freshnessAgeMs / 60000)
      : null
  )
  const items = [
    { label: '扫描开始', value: time(summary.lastScanStartedAt) },
    { label: '扫描完成', value: time(summary.lastScanCompletedAt) },
    { label: '扫描距今', value: formatScanAge(scanAgeMinutes) },
    ...(summary.sourceLatestMtimeMs != null
      ? [{
          label: '源会话最近活动',
          value: summary.sourceNewerThanSnapshot && summary.sourceLagMinutes != null
            ? `${time(summary.sourceLatestMtimeMs)}（领先快照 ${formatDurationMinutes(summary.sourceLagMinutes)}）`
            : time(summary.sourceLatestMtimeMs)
        }]
      : []),
    { label: fallback ? '文件修改时间（回退依据）' : '文件修改时间', value: time(summary.fileMtimeMs) },
    { label: '全部覆盖', value: summary.overallFirstDate ? `${summary.overallFirstDate} 至 ${summary.overallLastDate}` : '—' },
    { label: '近窗有记录日期', value: summary.windowDates.join('、') || '—' },
    { label: '活跃天数', value: `${summary.activeDays} 天` },
    { label: '总 Token', value: formatNumber(summary.totalTokens) },
    { label: '输入 Token', value: formatNumber(summary.inputTokens) },
    { label: '输出 Token', value: formatNumber(summary.outputTokens) },
    { label: '缓存读取', value: formatNumber(summary.cacheReadTokens) },
    ...(summary.provider === 'claude'
      ? [
          {
            label: '缓存写入（含 1h）',
            value:
              summary.cacheWrite1hTokens > 0
                ? `${formatNumber(summary.cacheWriteTokens)}（1h: ${formatNumber(summary.cacheWrite1hTokens)}）`
                : formatNumber(summary.cacheWriteTokens)
          }
        ]
      : []),
    { label: summary.cacheRatioLabel, value: formatPercent(summary.cacheReadRatio) },
    ...(summary.provider === 'claude'
      ? [{ label: '缓存复用率 (Orca)', value: formatPercent(summary.cacheReuseRatio) }]
      : []),
    { label: '轮次/事件数', value: formatNumber(summary.turnOrEventCount) }
  ]

  return (
    <Card title={label} description={`近 ${summary.daysWindow} 天本地日历只读聚合`}>
      <Stack gap="sm">
        <Callout tone={status === 'fresh' ? 'success' : status === 'no_recent_activity' ? 'neutral'
          : status === 'stale_48h' || status === 'scan_error' ? 'danger' : 'warning'} title={labelText}>
          <Text size="xs">{summary.note ?? '仅统计有记录的日期，缺日不补零。'}</Text>
        </Callout>
        <KeyValue label={`${label} 统计`} items={items} />
      </Stack>
    </Card>
  )
}

function renderMetricsTab() {
  const isLoading = read(usageLoading)
  const err = read(usageError)
  const usage = read(usageAtom)

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="用量加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadUsageMetrics()}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !usage ? (
        <Row gap="sm" align="center">
          <Spinner label="正在加载用量数据" />
          <Text muted size="sm">
            正在聚合近 7 天用量...
          </Text>
        </Row>
      ) : !usage ? (
        <EmptyState icon="bar-chart-3" title="暂无用量指标" description="点击刷新读取本地 Token 与缓存体检数据。" />
      ) : (
        <Stack gap="md">
          <Card title="全局 Skills 数量健康体检" description={usage.skillsDir}>
            <Stack gap="sm">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  {`当前全局技能数：${usage.globalSkillsCount}`}
                </Text>
                <Badge tone={usage.globalSkillsWarning ? 'warning' : 'success'}>
                  {usage.globalSkillsWarning
                    ? `超出阈值 (>${usage.globalSkillsThreshold})`
                    : `健康 (≤${usage.globalSkillsThreshold})`}
                </Badge>
              </Row>
              {usage.globalSkillsWarning ? (
                <Callout tone="warning" title="建议精简全局 Skills">
                  <Stack gap="xs">
                    <Text size="xs">
                      {`全局技能目录超过 ${usage.globalSkillsThreshold} 个会增加系统提示词体积并稀释缓存命中率，建议在「Skill 治理」中归档低频技能至 Vault 并按 Bot 角色投影。`}
                    </Text>
                    <Button size="xs" variant="outline" onPress={() => set(activeTab, 'skills')}>
                      前往 Skill 治理
                    </Button>
                  </Stack>
                </Callout>
              ) : (
                <Row justify="between" align="center" wrap>
                  <Text muted size="xs">
                    全局技能数量处于合理范围，提示词基线负担可控。
                  </Text>
                  <Button size="xs" variant="ghost" onPress={() => set(activeTab, 'skills')}>
                    打开 Skill 治理
                  </Button>
                </Row>
              )}
            </Stack>
          </Card>

          <Card title="L3 趋势与健康" description="UTC 日历日 · upsert 现态，每篇仅计首次创建和最后变更（含新建）">
            {usage.l3.status === 'ok' ? (
              <Stack gap="sm">
                <KeyValue label="近 7 天" items={usage.l3.days.map(d => ({
                  label: d.day, value: `新增 ${d.created} · 变更 ${d.updated}`
                }))} />
                <Text size="sm">{`正文 ${formatNumber(usage.l3.totalChars)} · 指针净省 ${formatNumber(usage.l3.savedChars)} 字符（JS UTF-16）`}</Text>
                <KeyValue label="作者贡献" items={[
                  { label: '未标注', value: `${usage.l3.missingAuthors} 篇` },
                  ...usage.l3.authors.map(a => ({ label: a.name, value: `${a.count} 篇` }))
                ]} />
                <Heading level={3}>当前 SSOT</Heading>
                {usage.l3.ssots.map(s => (
                  <Text key={s.scope} size="xs">{`${s.scope} · v${s.version} · ${new Date(s.updated_at).toISOString()}${s.goalMissing ? ' · 缺 goal' : ''}`}</Text>
                ))}
              </Stack>
            ) : <Text size="xs">{usage.l3.status === 'missing' ? '尚未建库' :
              usage.l3.status === 'wal_unavailable' ? 'WAL 文件异常，无法读取快照。' :
              usage.l3.status === 'snapshot_unsupported' ? '非 WAL 库需要内置 node:sqlite 的 Node 24+ 运行时。' :
              usage.l3.status === 'snapshot_unstable' ? '数据库或回滚日志暂不稳定，未取得快照，请稍后刷新。' :
              usage.l3.status === 'budget_exceeded' ? '统计超过只读预算，未展示部分结果' : 'L3 读取失败'}</Text>}
          </Card>
          <Row justify="between" align="center">
            <Text muted size="xs">本地快照与覆盖说明</Text>
            {usage.refreshedAt > 0 ? <RelativeTime at={usage.refreshedAt} muted /> : null}
          </Row>
          {usage.providerCoverage?.available ? (
            <Callout
              tone={usage.providerCoverage.uncoveredBots > 0 ? 'warning' : 'success'}
              title={
                usage.providerCoverage.uncoveredBots > 0
                  ? `Provider 覆盖盲区 · 已覆盖 ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`
                  : `Provider 覆盖完整 · ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`
              }
            >
              <Text size="xs">
                {usage.providerCoverage.uncoveredBots > 0
                  ? `已覆盖：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}；未覆盖：${usage.providerCoverage.uncoveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、')}（Orca 本地聚合文件不含这些运行时）。`
                  : `已覆盖活跃运行时：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}。`}
              </Text>
            </Callout>
          ) : null}
          <Text size="xs" muted>
            本页读取本机全量本地聚合文件（Claude / Codex / OpenCode），与 Orca 原生页默认 scope=orca 过滤及 Codex cachedInputTokens 包含口径可能存在差异。Pi 1.10.0+ 支持 MCP 但与 Antigravity 均尚未纳入本地用量聚合；刷新仅重读本地快照，请从 Orca 原生用量入口触发采集。
          </Text>
          {renderProviderCard(usage.claude, 'Claude 用量与缓存')}
          {renderProviderCard(usage.codex, 'Codex 用量与缓存')}
          {usage.opencode?.available ? renderProviderCard(usage.opencode, 'OpenCode 用量与缓存') : null}
        </Stack>
      )}
    </Stack>
  )
}

const mcpLabels: Record<BotComplianceItem['mcpStatus'], string> = {
  attached_current: '已挂载当前包',
  attached_stale_version: '已挂载旧版插件，可升级重挂',
  attached_other_source: '其他来源，请人工检查',
  misconfigured: '配置异常，请人工检查',
  missing: '缺失',
  unknown: '未知，请人工检查'
}
const l1Labels: Record<BotComplianceItem['l1Status'], string> = {
  matched: '受管且匹配', manual_only: '仅手动安装', drifted: '投影漂移', missing: '缺失', unknown: '未知'
}

function renderComplianceTab() {
  const audit = read(complianceAtom)
  if (read(complianceLoading)) return <Spinner label="正在核验活跃 Bot 的 MCP 和 L1" />
  if (!audit) return (
    <Callout tone="warning" title={read(complianceError) ? '合规检查失败' : '暂无合规检查数据'}>
      <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
    </Callout>
  )
  const filter = read(complianceFilter)
  const diskHints = audit.bots.filter(bot => bot.issue === 'unknown_with_disk_config').length
  const active = audit.activeBotCheckAvailable ? audit.bots.filter(bot => bot.activeInOrca) : []
  const mcpAttachedCurrentCount = audit.mcpAttachedCurrent ?? active.filter(bot => bot.mcpStatus === 'attached_current').length
  const mcpStaleCount = audit.mcpStaleVersion ?? active.filter(bot => bot.mcpStatus === 'attached_stale_version').length
  const l1MatchedCount = audit.l1Matched ?? active.filter(bot => bot.l1Status === 'matched').length
  const visible = active.filter(bot => {
    const missingMcp = bot.mcpStatus === 'missing'
    const staleMcp = bot.mcpStatus === 'attached_stale_version'
    const l1Missing = bot.l1Status === 'missing'
    if (filter === 'all') return true
    if (filter === 'mcp') return missingMcp || staleMcp
    if (filter === 'stale') return staleMcp
    if (filter === 'l1') return l1Missing
    return missingMcp || staleMcp || l1Missing
  })
  const candidates = audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
    ? active.filter(bot => bot.botId && bot.mcpStatus === 'missing' && bot.canGenerateRegisterCommand) : []
  const reattachCandidates = audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
    ? active.filter(bot => bot.botId && bot.mcpStatus === 'attached_stale_version' && (bot.canGenerateReattachCommand ?? true))
    : []
  const migrateCandidates = audit.nodeMeetsRequirement
    ? active.filter(bot => bot.botId && bot.canMigrateToShim)
    : []
  const selected = read(selectedMountIds)
  const targets = candidates.map(getComplianceBotKey).filter(id => selected.includes(id))
  const selectedReattach = read(selectedReattachIds)
  const reattachTargets = reattachCandidates.map(getComplianceBotKey).filter(id => selectedReattach.includes(id))
  const selectedMigrate = read(selectedMigrateIds)
  const migrateTargets = migrateCandidates.map(getComplianceBotKey).filter(id => selectedMigrate.includes(id))
  const migrationPreview = read(pendingMigrationPreview)
  const isMigrationBusy = read(migrationBusy)
  const migErr = read(migrationError)
  const migNotice = read(migrationNotice)
  const rollbackTxId = migNotice?.canRollback && migNotice.txId
    ? migNotice.txId
    : audit.latestMigration?.canRollback
      ? audit.latestMigration.txId
      : null
  const local = read(localCommand)
  const loading = read(commandLoading)
  const inventory = read(skillsInventoryAtom)

  return (
    <Stack gap="md">
      <Card title="子 Worker 只读 CLI" description="父 Bot 写入，子 Worker 按句柄分段读取。替换示例句柄即可。">
        <Stack gap="xs">
          {!audit.nodeMeetsRequirement ? (
            <Callout tone="warning" title="未检测到满足要求的 Node.js 24+ 运行时">
              <Text size="xs">{audit.nodeIssueReason ?? '请配置 BOTS_CONTEXT_HUB_NODE_PATH 后刷新。'}</Text>
            </Callout>
          ) : (
            <Text size="xs">
              {`${audit.runtimeKind === 'electron' ? 'Electron (RunAsNode)' : 'Node'} v${audit.nodeVersion} · ${audit.commandShellKind}${audit.shimReady ? ' · 稳定 Shim 就绪' : ''}`}
            </Text>
          )}
          {!audit.workerCliReadable && !audit.shimReady ? <Text size="xs">mcp/cli.mjs 缺失或不可读，无法生成派工命令。</Text> : null}
          {audit.nodeMeetsRequirement && audit.canGenerateWorkerCliCommand ? (
            <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'worker' })}>
              查看 Worker 命令（仅用于本机复制）
            </Button>
          ) : null}
          {local?.kind === 'worker' ? <CodeView code={local.code} language="sh" label="Worker 只读调用" wrap /> : null}
        </Stack>
      </Card>
      {read(commandError) ? <Callout tone="warning" title="无法生成命令"><Text size="xs">{read(commandError)}</Text></Callout> : null}
      {migErr ? <Callout tone="danger" title="一键迁移未完成"><Text size="xs">{migErr}</Text></Callout> : null}
      {migNotice ? (
        <Callout tone="success" title="迁移回执">
          <Stack gap="xs">
            <Text size="xs">{migNotice.message}</Text>
            {migNotice.canRollback && migNotice.txId ? (
              <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() => void rollbackMigrationByTxId(migNotice.txId!)}>
                撤销本次迁移
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
      <Card title={`MCP 与 L1 核验 · 活跃 ${active.length}`} description="L1 以受管技能包指纹匹配为准；支持一键原子迁移/接入至稳定 Shim（跨升级零漂移，新会话生效），保留复制命令作为兜底。">
        <Stack gap="sm">
          {!audit.activeBotCheckAvailable ? (
            <Callout tone="warning" title="无法获取本机活跃 Bot 清单">
              {diskHints ? <Text size="xs">{`${diskHints} 个目录发现私有配置，运行态未知`}</Text> : null}
              <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
            </Callout>
          ) : (
            <KeyValue
              label="合规核验总览"
              items={[
                { label: '活跃 Bot', value: String(active.length) },
                { label: 'MCP 已挂当前版', value: `${mcpAttachedCurrentCount} / ${active.length}` },
                { label: 'L1 受管且匹配', value: `${l1MatchedCount} / ${active.length}` },
                ...(mcpStaleCount > 0 ? [{ label: 'MCP 旧版待升级', value: String(mcpStaleCount) }] : [])
              ]}
            />
          )}
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="outline"
              disabled={read(policyBusy)}
              onPress={() => void toggleAutoMigratePolicy(!audit.autoMigrateStaleOnActivate)}
            >
              {`插件升级时自动迁移存量旧版挂载（${audit.autoMigrateStaleOnActivate ? '已开' : '默认关'}）`}
            </Button>
            {rollbackTxId && !(migNotice?.canRollback && migNotice.txId === rollbackTxId) ? (
              <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => void rollbackMigrationByTxId(rollbackTxId)}>
                撤销上次迁移
              </Button>
            ) : null}
          </Row>
          <Select label="接入筛选" value={filter} onChange={val => set(complianceFilter, val)}
            options={[
              { value: 'all', label: '全部活跃' },
              { value: 'mcp', label: '缺 MCP / 旧版待升级' },
              { value: 'stale', label: '仅旧版待升级' },
              { value: 'l1', label: '缺 L1' },
              { value: 'either', label: '缺任一' }
            ]} />
          {!visible.length ? <Text size="xs">没有符合筛选条件的活跃 Bot</Text> : null}
          {visible.map(bot => {
            const id = getComplianceBotKey(bot)
            const checked = selected.includes(id)
            const reattachChecked = selectedReattach.includes(id)
            const migrateChecked = selectedMigrate.includes(id)
            const target = inventory?.activeBotCheckAvailable && bot.botId && bot.l1Status === 'missing'
              ? inventory.bots.find(b => b.activeInOrca && b.botId === bot.botId && b.dirName === bot.dirName)
              : null
            const modeSuffix =
              bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'shim'
                ? '（via=shim）'
                : bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'direct'
                  ? '（direct）'
                  : ''
            const mcpDisplay =
              bot.issue === 'unknown_with_disk_config'
                ? '发现私有配置，运行态未知，请人工检查'
                : bot.issue === 'runtime_unavailable'
                  ? '运行时/CLI 暂不可用，请稍后刷新'
                  : `${mcpLabels[bot.mcpStatus]}${modeSuffix}${bot.issue === 'timeout' ? '（超时）' : ''}`
            return (
              <Stack key={id} gap="xs">
                <Text weight="semibold" size="sm">{formatComplianceBotLabel(bot)}</Text>
                <Text size="xs">{`MCP · ${mcpDisplay}`}</Text>
                <Text size="xs">{`L1 · ${l1Labels[bot.l1Status]}`}</Text>
                <Row gap="xs" wrap>
                  {migrateCandidates.includes(bot) ? (
                    <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() =>
                      selectMigrateIds(migrateChecked ? selectedMigrate.filter(key => key !== id) : [...selectedMigrate, id])}>
                      {`${migrateChecked ? '取消' : '勾选'}一键迁移/接入 · ${id}`}
                    </Button>
                  ) : null}
                  {candidates.includes(bot) ? (
                    <Button size="xs" variant="outline" onPress={() =>
                      selectMountIds(checked ? selected.filter(key => key !== id) : [...selected, id])}>
                      {`${checked ? '取消' : '选择'}接入 · ${id}`}
                    </Button>
                  ) : null}
                  {reattachCandidates.includes(bot) ? (
                    <Button size="xs" variant="outline" onPress={() =>
                      selectReattachIds(reattachChecked ? selectedReattach.filter(key => key !== id) : [...selectedReattach, id])}>
                      {`${reattachChecked ? '取消' : '选择'}升级重挂 · ${id}`}
                    </Button>
                  ) : null}
                  {target ? (
                    <Button size="xs" variant="outline" disabled={skillActionsUnavailable()} onPress={() => {
                      invalidatePendingSkillPreviews()
                      set(selectedProjectionBotHandle, target.botHandle)
                      set(selectedProjectionProfile, 'group-common')
                      clearLocalCommand()
                      set(activeTab, 'skills')
                    }}>{`前往 L1 投影 · ${id}`}</Button>
                  ) : null}
                </Row>
              </Stack>
            )
          })}
        </Stack>
      </Card>
      {migrateCandidates.length > 0 || migrateTargets.length > 0 || migrationPreview ? (
        <Card title={`一键迁移 / 接入至稳定 Shim (${migrateTargets.length})`} description="写入前自动 0600 备份与 SHA-256 校验，仅改 bots-context-hub 条目，不碰其他 MCP 服务、凭据与 SOUL.md；新会话生效。">
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {migrateCandidates.some(b => b.mcpStatus === 'attached_stale_version') ? (
                <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() =>
                  selectMigrateIds(migrateCandidates.filter(b => b.mcpStatus === 'attached_stale_version').map(getComplianceBotKey))}>
                  全选旧版待迁移
                </Button>
              ) : null}
              <Button size="xs" disabled={isMigrationBusy || migrateTargets.length === 0} onPress={() => void requestMigrationPreview(migrateTargets)}>
                预览一键迁移 / 接入
              </Button>
              {migrateTargets.length > 0 ? (
                <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => selectMigrateIds([])}>
                  清空迁移选择
                </Button>
              ) : null}
            </Row>
            {migrationPreview ? (
              <Callout tone="warning" title={`Dry-Run 迁移预览（${migrationPreview.items.length} 个 Bot）`}>
                <Stack gap="xs">
                  <Text size="xs">
                    {migrationPreview.items.map(item => `${item.botName}: ${item.beforeMode} → ${item.afterMode} (${item.action})`).join('；')}
                  </Text>
                  <Text size="xs" muted>
                    {`${migrationPreview.usesElectronFallback ? '使用内置 Electron (ELECTRON_RUN_AS_NODE=1) 回退运行；' : ''}变更对新会话生效，支持一键撤销。`}
                  </Text>
                  <Row gap="xs" wrap>
                    <Button size="xs" disabled={isMigrationBusy} onPress={() => void confirmMigration()}>
                      确认执行迁移
                    </Button>
                    <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => {
                      revokePreview(migrationPreview.previewToken)
                      set(pendingMigrationPreview, null)
                    }}>
                      取消
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}
          </Stack>
        </Card>
      ) : null}
      <Card title={`增量接入命令 (${targets.length})`} description="仅限已选且确认缺 MCP 的活跃 Bot，生成前重新核验。">
        <Stack gap="xs">
          {!audit.serverScriptReadable ? <Text size="xs">mcp/server.mjs 缺失或不可读，已禁用接入。</Text> : null}
          {targets.length ? (
            <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'register', botIds: targets })}>
              查看接入命令（仅用于本机复制）
            </Button>
          ) : <Text size="xs">尚未选择接入目标</Text>}
          {local?.kind === 'register' ? <CodeView code={local.code} language="sh" label="orca bot tools add 命令" wrap /> : null}
          {targets.length ? <Button size="xs" variant="ghost" onPress={() => selectMountIds([])}>清空接入选择</Button> : null}
        </Stack>
      </Card>
      {reattachCandidates.length > 0 || reattachTargets.length > 0 ? (
        <Card title={`升级重挂命令 (${reattachTargets.length})`} description="先 rm 旧版 bots-context-hub 再 add 当前版，仅限已选旧版挂载的活跃 Bot。">
          <Stack gap="xs">
            {reattachTargets.length ? (
              <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'reattach', botIds: reattachTargets })}>
                查看升级重挂命令（仅用于本机复制）
              </Button>
            ) : <Text size="xs">尚未选择待升级重挂的 Bot</Text>}
            {local?.kind === 'reattach' ? <CodeView code={local.code} language="sh" label="orca bot tools rm + add 升级重挂命令" wrap /> : null}
            {reattachTargets.length ? <Button size="xs" variant="ghost" onPress={() => selectReattachIds([])}>清空升级选择</Button> : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}

function renderSkillGovernanceTab() {
  const isLoading = read(skillsLoading)
  const err = read(skillsError)
  const inv = read(skillsInventoryAtom)
  const busy = skillActionsUnavailable() || read(skillsPreviewBusy)
  const actionErr = read(skillsActionError)
  const actionNotice = read(skillsActionNotice)
  const selectedIds = read(selectedArchiveIds)
  const selected = new Set(selectedIds)
  const category = read(archiveCategory)
  const prefix = read(archivePrefix).trim().toLowerCase()
  const visible = (inv?.globalSkills ?? []).filter(s => {
    const match = category === 'other' ? ['custom', 'bot-discipline'].includes(s.category)
      : category === 'all' || s.category === category
    return match && (s.skillId.toLowerCase().startsWith(prefix) || s.name.toLowerCase().startsWith(prefix))
  })
  const hiddenCount = selected.size - visible.filter(s => selected.has(s.skillId)).length
  const savings = (inv?.globalSkills ?? []).reduce((sum, s) =>
    sum + (selected.has(s.skillId) ? s.estimatedMetadataTokens : 0), 0)
  const archivePreview = read(pendingArchivePreview)
  const restorePreview = read(pendingRestorePreview)
  const projBotHandle = read(selectedProjectionBotHandle)
  const projProfile = read(selectedProjectionProfile)
  const projPreview = read(pendingProjectionPreview)
  const clearPreview = read(pendingClearPreview)
  const maintenance = read(pendingMaintenance)
  const disciplineRefreshPreview = read(pendingDisciplineRefresh)

  const activeBots =
    inv && inv.activeBotCheckAvailable ? inv.bots.filter((b) => b.activeInOrca) : []
  const selectedBotObj =
    activeBots.find((b) => b.botHandle === projBotHandle) ?? activeBots[0] ?? null
  const effectiveBotHandle = selectedBotObj?.botHandle ?? ''
  const profileKeys = inv ? Object.keys(inv.profiles) : []
  const effectiveProfile = profileKeys.includes(projProfile) ? projProfile : ''
  const availableSourceIds = new Set([
    ...(inv?.globalSkills ?? []).map((s) => s.skillId),
    ...(inv?.vaultSkills ?? []).map((s) => s.skillId)
  ])
  const selectedProfileExpected = inv && effectiveProfile ? inv.profiles[effectiveProfile] ?? [] : []
  const selectedProfileMissing = selectedProfileExpected.filter((id) => !availableSourceIds.has(id))
  const selectedProfileAvailable = selectedProfileExpected.filter((id) => availableSourceIds.has(id))
  const botExpectedSkills =
    selectedBotObj?.expectedSkills ??
    (inv && selectedBotObj?.profile && Object.hasOwn(inv.profiles, selectedBotObj.profile)
      ? inv.profiles[selectedBotObj.profile]
      : [])
  const botMissingSources =
    selectedBotObj?.missingSources ??
    botExpectedSkills.filter((id) => !availableSourceIds.has(id))
  const botProfileStatus =
    selectedBotObj?.profileStatus ??
    (!selectedBotObj?.profile
      ? 'unassigned'
      : botMissingSources.length > 0
        ? 'partial_missing_sources'
        : 'complete')
  const referencedSelectedInPreview = archivePreview && inv
    ? archivePreview.toArchive
        .map((item) => {
          const skill = inv.globalSkills.find((s) => s.skillId === item.skillId)
          if (!skill) return null
          const refs = getGlobalSkillReferences(inv, skill)
          return refs.referenced ? item.skillId : null
        })
        .filter((id): id is string => id !== null)
    : []

  const healthBadgeTone =
    !inv
      ? 'neutral'
      : inv.healthStatus === 'healthy'
        ? 'success'
        : inv.healthStatus === 'warning'
          ? 'warning'
          : 'danger'

  const healthBadgeText =
    !inv
      ? '-'
      : inv.healthStatus === 'healthy'
        ? `健康 (≤${inv.healthyLimit})`
        : inv.healthStatus === 'warning'
          ? `提醒 (${inv.healthyLimit + 1}–${inv.warnLimit})`
          : `超标 (>${inv.warnLimit})`

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="Skill 盘点加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadSkillInventory()}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {actionErr ? (
        <Callout tone="danger" title="操作未完成">
          <Text size="xs">{actionErr}</Text>
        </Callout>
      ) : null}

      {actionNotice ? (
        <Callout tone={actionNotice.warning ? 'warning' : 'success'} title={actionNotice.warning ? '有操作待处理' : '操作回执'}>
          <Text size="xs">{actionNotice.message}</Text>
        </Callout>
      ) : null}

      {maintenance ? (
        <Callout tone={maintenance.reason ? 'danger' : 'warning'} title={`维护预览 · ${maintenance.displayName ?? maintenance.skillId}`}>
          <Stack gap="xs">
            <Text size="xs">
              {maintenance.reason ? describeSkillBlocker(maintenance.reason) : maintenance.mode === 'migrate'
                ? '仅更新 Vault 整树指纹。请确认全局对照包来自可信的独立副本。'
                : maintenance.mode === 'restore_original'
                  ? '将可信原副本无覆盖地移回原位，保留现有公开包和别名。'
                  : '退出未完成事务，保留现有公开包、别名及归属无法核验的内容。'}
            </Text>
            <Row gap="xs">
              <Button
                size="xs"
                disabled={busy || !maintenance.previewToken || maintenance.expiresAt === null}
                onPress={() => void confirmMaintenance()}
              >
                确认维护
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                取消
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !inv ? (
        <Row gap="sm" align="center">
          <Spinner label="正在盘点全局与 Vault Skills" />
          <Text muted size="sm">
            正在只读扫描全局目录、Vault 与 Bot 技能...
          </Text>
        </Row>
      ) : !inv ? (
        <EmptyState icon="blocks" title="暂无 Skill 治理数据" description="点击刷新执行只读盘点。" />
      ) : (
        <Stack gap="md">
          {inv.unsupportedRoots && inv.unsupportedRoots.length > 0 ? (
            <Callout tone="warning" title="检测到不支持稳定 inode 的文件系统根目录">
              <Text size="xs">
                {`已标记为不支持（UNSUPPORTED_FILESYSTEM）：${inv.unsupportedRoots.map(r => r.label).join('、')}。相关写操作将安全拦截。`}
              </Text>
            </Callout>
          ) : null}

          {inv.disciplineSync?.needsRefresh || disciplineRefreshPreview ? (
            <Callout tone="warning" title="托管群聊纪律技能有新版待刷新">
              <Stack gap="xs">
                <Text size="xs">
                  {inv.disciplineSync
                    ? `内置 bots-group-context-discipline (${inv.disciplineSync.bundledSha256.slice(0, 10)}) 与当前 ${inv.disciplineSync.vaultNeedsUpdate ? 'Vault' : '已投影 Bot'} 存在版本差异${inv.disciplineSync.outdatedBotCount > 0 ? `（落后 Bot：${inv.disciplineSync.outdatedBotNames.join('、')}）` : ''}。`
                    : '准备刷新内置群聊纪律技能。'}
                </Text>
                {!disciplineRefreshPreview ? (
                  <Button size="xs" variant="outline" disabled={busy} onPress={() => void requestDisciplineRefreshPreview()}>
                    预览刷新纪律技能
                  </Button>
                ) : (
                  <Stack gap="xs">
                    <Text size="xs">
                      {`哈希变更：${disciplineRefreshPreview.oldSha256 ? disciplineRefreshPreview.oldSha256.slice(0, 12) : '无'} → ${disciplineRefreshPreview.newSha256.slice(0, 12)}；${disciplineRefreshPreview.vaultNeedsUpdate ? '将更新 Vault 包' : 'Vault 已最新'}；同步受影响 Bot (${disciplineRefreshPreview.affectedBots.length})：${disciplineRefreshPreview.affectedBots.map(b => b.botName).join('、') || '无'}。绝不修改 SOUL.md。`}
                    </Text>
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        disabled={busy || !disciplineRefreshPreview.previewToken}
                        onPress={() => void confirmDisciplineRefresh()}
                      >
                        确认刷新纪律技能
                      </Button>
                      <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                        取消
                      </Button>
                    </Row>
                  </Stack>
                )}
              </Stack>
            </Callout>
          ) : null}

          <Card title="三层 Skill 治理总览" description={inv.tokenEstimateNote}>
            <Stack gap="sm">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  {`全局活跃：${inv.globalCount} 项 · Vault 归档：${inv.vaultCount} 项`}
                </Text>
                <Badge tone={healthBadgeTone}>{healthBadgeText}</Badge>
              </Row>
              <KeyValue
                label="技能库存指标"
                items={[
                  { label: '全局活跃估算', value: `~${formatNumber(inv.globalEstimatedTokens)} tokens` },
                  { label: 'Vault 已省估算', value: `~${formatNumber(inv.savedEstimatedTokens)} tokens` },
                  { label: 'pstack 原则', value: String(inv.categoryCounts['pstack-principle'] ?? 0) },
                  { label: 'pstack 工作流', value: String(inv.categoryCounts['pstack-workflow'] ?? 0) },
                  { label: 'Orca 官方', value: String(inv.categoryCounts['orca-bundled'] ?? 0) },
                  { label: 'Bot 纪律 / 自定义', value: `${inv.categoryCounts['bot-discipline'] ?? 0} / ${inv.categoryCounts.custom ?? 0}` }
                ]}
              />
            </Stack>
          </Card>

          <Card
            title={`全局瘦身与 Vault 归档 (${inv.globalCount})`}
            description="默认只读；先选择并预览 Dry-Run Diff，确认后才执行归档与无损回滚"
          >
            <Stack gap="sm">
              <Select label="技能分类" value={category} onChange={val => set(archiveCategory, val)}
                options={['all', 'pstack-principle', 'pstack-workflow', 'orca-bundled', 'other'].map(value => ({
                  value, label: value === 'all' ? '全部' : value === 'other' ? '其他' : value
                }))} />
              <Input label="ID 或名称前缀" type="search" value={read(archivePrefix)}
                onChange={val => set(archivePrefix, val)} />
              <Row gap="xs" wrap>
                {['pstack-principle', 'pstack-workflow', 'orca-bundled'].map(group => {
                  const ids = inv.globalSkills
                    .filter(s => s.category === group && !getGlobalSkillReferences(inv, s).referenced)
                    .map(s => s.skillId)
                  const all = ids.length > 0 && ids.every(id => selected.has(id))
                  return (
                    <Button key={group} size="xs" variant="outline" disabled={busy || !ids.length}
                      onPress={() => selectArchiveGroup(ids, !all)}>
                      {`${all ? '取消' : '全选'} ${group}`}
                    </Button>
                  )
                })}
                <Button size="xs" variant="outline" disabled={busy || !visible.some(s => !getGlobalSkillReferences(inv, s).referenced)}
                  onPress={() => selectArchiveGroup(
                    visible.filter(s => !getGlobalSkillReferences(inv, s).referenced).map(s => s.skillId),
                    true
                  )}>
                  全选当前筛选结果
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || inv.globalCount === 0}
                  onPress={() => applyArchiveQuickFilter(inv, 'low-freq-orca')}
                >
                  低频 Orca 平台技能
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || inv.globalCount <= inv.healthyLimit}
                  onPress={() => applyArchiveQuickFilter(inv, 'excess')}
                >
                  全部超额非核心项
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy || selectedIds.length === 0}
                  onPress={() => selectArchiveGroup(selectedIds, false)}
                >
                  清空选择
                </Button>
              </Row>

              <Text size="sm">{`当前全局 ${inv.globalCount} → 预计剩余 ${inv.globalCount - selected.size}（预计每轮减少约 ${formatNumber(savings)} tokens 元数据）`}</Text>
              <Text size="xs">{`显示 ${visible.length} 项 · 筛选隐藏已选 ${hiddenCount} 项`}</Text>
              {inv.globalSkills.length === 0 ? (
                <EmptyState icon="file-text" title="全局技能目录为空" description={inv.paths.globalSkillsLabel} />
              ) : (
                <List label="全局技能列表">
                  {visible.map((skill) => {
                    const isSelected = selectedIds.includes(skill.skillId)
                    const refs = getGlobalSkillReferences(inv, skill)
                    const refNotes = [
                      refs.bots.length ? `活跃 Bot 投影：${refs.bots.join('、')}` : '',
                      refs.profiles.length ? `Profile 引用：${refs.profiles.join('、')}` : ''
                    ].filter(Boolean)
                    return (
                      <ListItem
                        key={skill.skillId}
                        icon="file-text"
                        title={skill.skillId}
                        description={`${CATEGORY_LABELS[skill.category]} · ~${skill.estimatedMetadataTokens} tok · ${skill.sectionCount} 节${skill.aliasCount > 0 ? ` · ${skill.aliasCount} 个别名链接` : ''}${refNotes.length ? ` · ${refNotes.join('；')}` : ''}`}
                        current={isSelected}
                        onPress={() => selectArchiveGroup([skill.skillId], !isSelected)}
                      >
                        <Badge tone={isSelected ? 'accent' : refs.referenced ? 'warning' : 'neutral'}>
                          {isSelected ? (refs.referenced ? '已选（受引用）' : '已选') : refs.referenced ? '受引用保护' : CATEGORY_LABELS[skill.category]}
                        </Badge>
                      </ListItem>
                    )
                  })}
                </List>
              )}

              <Row justify="between" align="center" wrap>
                <Text muted size="xs">
                  {`已选择 ${selectedIds.length} 项待归档`}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || selectedIds.length === 0}
                  onPress={() => void requestArchivePreview()}
                >
                  预览归档 Diff
                </Button>
              </Row>

              {archivePreview ? (
                <Callout tone="warning" title={`Dry-Run 归档预览（${archivePreview.toArchive.length} 项）`}>
                  <Stack gap="xs">
                    <Text size="xs">
                      {`将迁移 ${archivePreview.archivableCount} 项至 Vault，预计剩余 ${Math.max(0, inv.globalCount - archivePreview.archivableCount)} 项，冲突 ${archivePreview.conflicts.length} 项，移除 ${archivePreview.aliasLinksToRemove.length} 个已核验别名链接，预计节省 ~${formatNumber(archivePreview.estimatedSavedTokens)} tokens。`}
                    </Text>
                    {archivePreview.toArchive.length > 0 ? (
                      <Text size="xs">
                        {archivePreview.toArchive.map((i) => `${i.skillId}${i.cleanupOnly ? '（只清扫私有副本）' : ''}`).join('、')}
                      </Text>
                    ) : null}
                    {referencedSelectedInPreview.length > 0 ? (
                      <Text size="xs">
                        {`引用保护提醒：包含被活跃 Bot 投影或角色 Profile 引用的技能（${referencedSelectedInPreview.join('、')}），请确认是否仍要归档至 Vault。`}
                      </Text>
                    ) : null}
                    {archivePreview.conflicts.length > 0 ? (
                      <Text size="xs">
                        {`冲突跳过 (${archivePreview.conflicts.length})：${archivePreview.conflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                      </Text>
                    ) : null}
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || archivePreview.toArchive.length === 0}
                        onPress={() => void confirmArchive()}
                      >
                        确认归档到 Vault
                      </Button>
                      <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}

              {inv.pendingVaultOperations.length ? (
                <Callout tone="warning" title="Vault 有待恢复的操作">
                  <Stack gap="xs">
                    {inv.pendingVaultOperations.map(({ skillId, action, phase, canExit }) => (
                      <Row gap="xs" wrap key={`${action}-${skillId}`}>
                        {phase === 'legacy' ? <Text size="xs">{`${skillId} 的旧记录待核验。`}</Text> : (
                          <Button size="xs" variant="outline" disabled={busy}
                            onPress={() => void (action === 'archive' ? requestArchivePreview([skillId]) : requestRestorePreview([skillId]))}>
                            {`预览${phase === 'cleanup' ? '清扫私有副本' : action === 'archive' ? '续做归档' : '续做还原'} · ${skillId}`}
                          </Button>
                        )}
                        {canExit ? <Button size="xs" variant="ghost" disabled={busy}
                          onPress={() => void requestMaintenancePreview({ kind: 'vault_recovery', skillId })}>预览退出事务</Button> : null}
                      </Row>
                    ))}
                  </Stack>
                </Callout>
              ) : null}
              {inv.retainedVaultSkills.length ? <Text size="xs" muted>{`Vault 保留记录 · ${inv.retainedVaultSkills.join('、')}`}</Text> : null}

              <Separator />

              <Row justify="between" align="center" wrap>
                <Text size="sm" weight="medium">
                  {`Vault 已归档 (${inv.vaultCount})`}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || inv.vaultCount === 0}
                  onPress={() => void requestRestorePreview('all')}
                >
                  一键全量还原（预览）
                </Button>
              </Row>

              {inv.vaultSkills.length === 0 ? (
                <Text muted size="xs">
                  Vault 暂无已归档技能。归档后的技能仍可通过 MCP 工具 skill_search / skill_get 按需加载。
                </Text>
              ) : (
                <List label="Vault 归档技能列表">
                  {inv.vaultSkills.map((skill) => (
                    <ListItem
                      key={skill.skillId}
                      icon="file-text"
                      title={skill.skillId}
                      description={`${CATEGORY_LABELS[skill.category]} · ~${skill.estimatedMetadataTokens} tok · 记录 ${skill.recordedAliasCount} 个别名链接${skill.manifestState === 'legacy' || skill.manifestState === 'retained_recovery' ? ' · 历史指纹待核对' : ''}`}
                    >
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onPress={() => void requestRestorePreview([skill.skillId])}
                      >
                        预览还原
                      </Button>
                      {skill.manifestState === 'legacy' || skill.manifestState === 'retained_recovery' ? (
                        <Button size="xs" variant="ghost" disabled={busy}
                          onPress={() => void requestMaintenancePreview({ kind: 'migration', skillId: skill.skillId })}>预览指纹迁移</Button>
                      ) : null}
                    </ListItem>
                  ))}
                </List>
              )}

              {restorePreview ? (
                <Callout tone="warning" title={`Dry-Run 还原预览（${restorePreview.toRestore.length} 项）`}>
                  <Stack gap="xs">
                    <Text size="xs">
                      {`将按登记的文件内容与目录树还原 ${restorePreview.toRestore.filter((i) => !i.cleanupOnly).length} 项，并重建 ${restorePreview.aliasLinksToRestore.length} 个别名链接。`}
                    </Text>
                    {restorePreview.toRestore.length > 0 ? (
                      <Text size="xs">
                        {restorePreview.toRestore.map((i) => `${i.skillId}${i.cleanupOnly ? '（只清扫私有副本）' : ''}`).join('、')}
                      </Text>
                    ) : null}
                    {restorePreview.conflicts.length > 0 ? (
                      <Text size="xs">
                        {`冲突跳过 (${restorePreview.conflicts.length})：${restorePreview.conflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                      </Text>
                    ) : null}
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || restorePreview.toRestore.length === 0}
                        onPress={() => void confirmRestore()}
                      >
                        确认还原
                      </Button>
                      <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}
            </Stack>
          </Card>

          <Card
            title="Bot 角色 Profile 投影"
            description="仅向 <botDir>/skills/<skill-id>/ 写入受管实目录副本，绝不修改 bot.json 或未托管手工技能"
          >
            <Stack gap="sm">
              {activeBots.length === 0 ? (
                <Callout
                  tone="warning"
                  title={inv.activeBotCheckAvailable ? '未检测到活跃 Bot' : '无法获取实时活跃 Bot 注册表'}
                >
                  <Text size="xs">
                    {inv.activeBotCheckAvailable
                      ? '当前实时注册表无活跃 Bot，暂不开放角色投影目标选择。'
                      : '未能通过 orca bot list --environment local --json 核验活跃 Bot，已禁止对未核验磁盘目录执行投影。'}
                  </Text>
                </Callout>
              ) : (
                <Stack gap="sm">
                  <Select
                    label="目标活跃 Bot（实时注册表已校验）"
                    value={effectiveBotHandle}
                    options={activeBots.map((b) => ({
                      value: b.botHandle,
                      label: b.displayName
                    }))}
                    disabled={busy}
                    onChange={(val) => {
                      set(selectedProjectionBotHandle, val)
                      const nextBot = activeBots.find((b) => b.botHandle === val)
                      const nextProfile = nextBot?.profile && profileKeys.includes(nextBot.profile) ? nextBot.profile : ''
                      set(selectedProjectionProfile, nextProfile)
                      invalidatePendingSkillPreviews()
                    }}
                  />

                  <Select
                    label="角色 Profile 模板"
                    value={effectiveProfile || UNSELECTED_PROFILE}
                    options={[
                      { value: UNSELECTED_PROFILE, label: '请选择角色 Profile（未预选）' },
                      ...profileKeys.map((key) => ({
                        value: key,
                        label: Object.hasOwn(PROFILE_LABELS, key) ? PROFILE_LABELS[key] : key
                      }))
                    ]}
                    disabled={busy}
                    onChange={(val) => {
                      set(selectedProjectionProfile, val === UNSELECTED_PROFILE ? '' : val)
                      invalidatePendingSkillPreviews()
                    }}
                  />

                  {!effectiveProfile ? (
                    <Text muted size="xs">
                      当前 Bot 尚未预选角色 Profile，请先选择模板后再预览投影 Diff。
                    </Text>
                  ) : null}

                  {effectiveProfile && selectedProfileMissing.length > 0 ? (
                    <Callout tone="warning" title={`所选 Profile 缺源 · ${effectiveProfile} (${selectedProfileAvailable.length}/${selectedProfileExpected.length})`}>
                      <Text size="xs">
                        {`缺失技能源：${selectedProfileMissing.join('、')}；可用源：${selectedProfileAvailable.join('、') || '无'}。`}
                      </Text>
                    </Callout>
                  ) : null}

                  {selectedBotObj ? (
                    <KeyValue
                      label="当前 Bot 技能状态"
                      items={[
                        { label: '目标 Bot', value: selectedBotObj.botName },
                        { label: '稳定标识 / 目录', value: `${selectedBotObj.botId} · ${selectedBotObj.dirName}` },
                        { label: '当前 Profile', value: selectedBotObj.profile ?? '未应用' },
                        {
                          label: 'Profile 覆盖与缺口',
                          value:
                            botProfileStatus === 'unassigned'
                              ? '未分配'
                              : botProfileStatus === 'complete'
                                ? `完整 (${botExpectedSkills.length}/${botExpectedSkills.length})`
                                : `缺源 (${botExpectedSkills.length - botMissingSources.length}/${botExpectedSkills.length}，缺失：${botMissingSources.join('、')})`
                        },
                        {
                          label: '受管投影技能',
                          value:
                            selectedBotObj.managedSkills.length > 0
                              ? selectedBotObj.managedSkills.map((s) => s.skillId).join(', ')
                              : '无'
                        },
                        {
                          label: '手工技能（受保护）',
                          value:
                            selectedBotObj.manualSkills.length > 0
                              ? selectedBotObj.manualSkills.join(', ')
                              : '无'
                        }
                      ]}
                    />
                  ) : null}

                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={
                        busy ||
                        !effectiveBotHandle ||
                        (!effectiveProfile && selectedBotObj?.pendingAction !== 'projection') ||
                        selectedBotObj?.pendingAction === 'clear_projection'
                      }
                      onPress={() => void requestProjectionPreview(effectiveBotHandle, effectiveProfile || (selectedBotObj?.profile ?? 'group-common'))}
                    >
                      {selectedBotObj?.pendingAction === 'projection' ? '预览续做投影' : '预览投影 Diff'}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy || !effectiveBotHandle || !selectedBotObj || selectedBotObj.pendingAction === 'projection' ||
                        (selectedBotObj.registeredManagedCount === 0 && selectedBotObj.pendingAction !== 'clear_projection')}
                      onPress={() => void requestClearProjectionPreview(effectiveBotHandle)}
                    >
                      {selectedBotObj?.pendingAction === 'clear_projection' ? '预览续做清理' : '预览清理受管投影'}
                    </Button>
                    {selectedBotObj?.canExitPending ? <Button size="xs" variant="ghost" disabled={busy}
                      onPress={() => void requestMaintenancePreview({ kind: 'bot_recovery', botHandle: effectiveBotHandle })}>预览退出事务</Button> : null}
                  </Row>
                  {selectedBotObj?.retainedSkills.length ? <Text size="xs" muted>{`保留记录 · ${selectedBotObj.retainedSkills.join('、')}`}</Text> : null}

                  {projPreview ? (
                    <Callout
                      tone={projPreview.manualConflicts.length > 0 ? 'warning' : 'neutral'}
                      title={`Dry-Run ${projPreview.recovery ? '续做' : ''}投影预览 · ${projPreview.displayName} (${projPreview.profileName ?? '自定义'})`}
                    >
                      <Stack gap="xs">
                        <Text size="xs">
                          {`新增：${projPreview.toAdd.map((i) => i.skillId).join(', ') || '无'} · 更新：${projPreview.toUpdate.map((i) => i.skillId).join(', ') || '无'} · 移除：${projPreview.toRemove.map((i) => i.skillId).join(', ') || '无'}`}
                        </Text>
                        {projPreview.missing.length > 0 ? (
                          <Text size="xs">
                            {`库存缺失（已跳过）：${projPreview.missing.join(', ')}`}
                          </Text>
                        ) : null}
                        {projPreview.manualConflicts.length > 0 ? (
                          <Text size="xs">
                            {`投影阻塞：${projPreview.manualConflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                          </Text>
                        ) : null}
                        <Row gap="xs" wrap>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || !canConfirmProjection(projPreview)}
                            onPress={() => void confirmProjection()}
                          >
                            确认应用投影
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={invalidatePendingSkillPreviews}
                          >
                            取消
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : null}

                  {clearPreview ? (
                    <Callout tone="warning" title={`Dry-Run ${clearPreview.recovery ? '续做' : ''}清理预览 · ${clearPreview.displayName}`}>
                      <Stack gap="xs">
                        <Text size="xs">
                          {clearPreview.recovery?.kind === 'cleanup' ? `只清扫 ${clearPreview.recovery.skillId} 的事务私有副本。` :
                            `将移除 ${clearPreview.toRemove.map((i) => i.registryOnly ? `${i.skillId}（仅清理登记）` : i.skillId).join('、') || '无'}。保留手工技能 ${clearPreview.preservedManualSkills.join('、') || '无'}。`}
                        </Text>
                        {clearPreview.manualConflicts.length > 0 ? (
                          <Text size="xs">
                            {`清理阻塞：${clearPreview.manualConflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                          </Text>
                        ) : null}
                        <Row gap="xs" wrap>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || !canConfirmClearProjection(clearPreview)}
                            onPress={() => void confirmClearProjection()}
                          >
                            确认清理受管投影
                          </Button>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={invalidatePendingSkillPreviews}
                          >
                            取消
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : null}
                </Stack>
              )}
            </Stack>
          </Card>
        </Stack>
      )}
    </Stack>
  )
}

export default function Panel() {
  const tab = read(activeTab)
  const anyLoading = read(hubLoading) || read(usageLoading) || read(complianceLoading) || read(skillsLoading) || read(skillsWriting)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Bots Context Hub</Heading>
        <Button size="xs" variant="outline" icon="refresh" disabled={anyLoading} onPress={() => refreshAll()}>
          刷新
        </Button>
      </Row>

      <Separator />

      <Tabs
        label="Context Hub 视图"
        value={tab}
        onChange={(val) => {
          invalidatePendingSkillPreviews()
          clearLocalCommand()
          set(activeTab, val)
          if (val === 'metrics' && !read(usageLoading)) {
            const cur = read(usageAtom)
            if (!cur || Date.now() - cur.refreshedAt > 60_000) {
              void loadUsageMetrics()
            }
          }
        }}
      >
        <Tab value="hub" label="上下文与 SSOT" icon="database">
          {renderHubTab()}
        </Tab>
        <Tab value="metrics" label="Token 体检" icon="bar-chart-3">
          {renderMetricsTab()}
        </Tab>
        <Tab value="compliance" label="规范与接入" icon="bot">
          {renderComplianceTab()}
        </Tab>
        <Tab value="skills" label="Skill 治理" icon="blocks">
          {renderSkillGovernanceTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
