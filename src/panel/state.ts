// Reactive Orca panel state atoms and shared UI constants.
import { atom, plugin, read, set } from 'orca'
import { RPC_ACTIONS } from '../rpc-actions'
import type {
  ComplianceAudit,
  ComplianceMigrationPreview,
  ContextGuardStatus,
  DisciplineRefreshPreview,
  GroupApplyPreview,
  GroupsOverview,
  HubEntryDetail,
  HubOverview,
  HubSearchResult,
  LocalCommandRequest,
  SkillArchivePreview,
  SkillClearProjectionPreview,
  SkillGovernanceInventory,
  SkillMaintenancePreview,
  SkillProjectionPreview,
  SkillRestorePreview,
  ToolGuardHookPreview,
  UsageMetrics
} from '../protocol'

export const LOW_FREQ_ORCA_SKILL_IDS = new Set([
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

export const PROFILE_LABELS: Record<string, string> = {
  'group-common': 'group-common（群聊公共基线）',
  lead: 'lead（架构与统筹）',
  researcher: 'researcher（源码与原理调研）',
  builder: 'builder（TS 开发与 TDD）',
  reviewer: 'reviewer（对抗评审与影响面）',
  verifier: 'verifier（验证与基准测试）'
}

export const ALL_SCOPES_VALUE = 'all'
export const SCOPE_PREFIX = 'scope:'
export const UNSELECTED_PROFILE = '__unselected__'
export const ENTRIES_PAGE_SIZE = 50
export const PREVIEW_PAGE_CHARS = 2400

export function encodeScopeOption(scopeName: string | null): string {
  return scopeName === null ? ALL_SCOPES_VALUE : `${SCOPE_PREFIX}${scopeName}`
}

export function decodeScopeOption(optionValue: string): string | null {
  if (optionValue === ALL_SCOPES_VALUE) return null
  if (optionValue.startsWith(SCOPE_PREFIX)) return optionValue.slice(SCOPE_PREFIX.length)
  return optionValue
}

export const activeTab = atom<string>('activeTab', 'groups', {
  persist: 'plugin',
  version: 2,
  migrate(stored) {
    if (stored === 'compliance') return 'groups'
    if (stored === 'groups' || stored === 'metrics' || stored === 'skills' || stored === 'hub') {
      return stored
    }
    return 'groups'
  }
})
export const selectedScopeOption = atom<string>('selectedScope', ALL_SCOPES_VALUE, {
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
export const entriesOffsetAtom = atom<number>(0)
export const entryOffsetStack = atom<number[]>([0])
export const selectedHandle = atom<string | null>(null)
export const entrySelectSeqAtom = atom<number>(0)
export const selectedSection = atom<string>('all')
export const pageHistory = atom<number[]>([0])
export const handleBoxOpen = atom<boolean>(false)
export const selectedMountIds = atom<string[]>([])
export const selectedReattachIds = atom<string[]>([])
export const selectedMigrateIds = atom<string[]>([])
export const pendingMigrationPreview = atom<ComplianceMigrationPreview | null>(null)
export const migrationBusy = atom<boolean>(false)
export const migrationError = atom<string | null>(null)
export const migrationNotice = atom<{ message: string; txId?: string | null; canRollback?: boolean } | null>(null)
export const policyBusy = atom<boolean>(false)
export const localCommand = atom<{ kind: LocalCommandRequest['kind']; code: string } | null>(null)
export const commandLoading = atom<boolean>(false)
export const commandError = atom<string | null>(null)
export const complianceFilter = atom<string>('all')

// Independent per-tab loading and error states (fault isolation).
export const hubLoading = atom<boolean>(true)
export const detailLoading = atom<boolean>(false)
export const hubError = atom<string | null>(null)
export const detailError = atom<string | null>(null)
export const hubHandleInput = atom<string>('')
export const hubHandleError = atom<string | null>(null)
export const hubSearchQuery = atom<string>('')
export const hubSearchLoading = atom<boolean>(false)
export const hubSearchError = atom<string | null>(null)
export const hubSearchResult = atom<HubSearchResult | null>(null)

export const usageLoading = atom<boolean>(true)
export const usageError = atom<string | null>(null)
export const guardStatusAtom = atom<ContextGuardStatus | null>(null)
export const guardBusy = atom<boolean>(false)
export const guardError = atom<string | null>(null)
export const guardNotice = atom<{ message: string; tone: 'success' | 'warning' } | null>(null)
export const pendingGuardHookPreview = atom<ToolGuardHookPreview | null>(null)
export const guardPreviewSeqAtom = atom<number>(0)

export const complianceLoading = atom<boolean>(true)
export const complianceError = atom<string | null>(null)

export const groupsLoading = atom<boolean>(true)
export const groupsError = atom<string | null>(null)
export const selectedGroupIdAtom = atom<string>('')
export const pendingGroupApplyPreview = atom<GroupApplyPreview | null>(null)
export const groupPreviewSeqAtom = atom<number>(0)
export const groupApplyBusy = atom<boolean>(false)
export const groupApplyError = atom<string | null>(null)
export const groupApplyNotice = atom<{ message: string; tone: 'success' | 'warning' | 'danger'; details: string[] } | null>(null)

export const skillsLoading = atom<boolean>(true)
export const skillsError = atom<string | null>(null)
export const skillsPreviewBusy = atom<boolean>(false)
export const skillsWriting = atom<boolean>(false)
export const skillsActionError = atom<string | null>(null)
export const skillsActionNotice = atom<{ message: string; warning: boolean } | null>(null)
export const archiveCategory = atom<string>('all')
export const archivePrefix = atom<string>('')
export const selectedArchiveIds = atom<string[]>([])
export const pendingArchivePreview = atom<SkillArchivePreview | null>(null)
export const pendingRestorePreview = atom<SkillRestorePreview | null>(null)
export const selectedProjectionBotHandle = atom<string>('')
export const selectedProjectionProfile = atom<string>('')
export const projectionJumpSeqAtom = atom<number>(0)
export const pendingProjectionPreview = atom<SkillProjectionPreview | null>(null)
export const pendingClearPreview = atom<SkillClearProjectionPreview | null>(null)
export const pendingMaintenance = atom<SkillMaintenancePreview | null>(null)
export const pendingDisciplineRefresh = atom<DisciplineRefreshPreview | null>(null)

export const overviewAtom = atom<HubOverview | null>(null)
export const detailAtom = atom<HubEntryDetail | null>(null)
export const usageAtom = atom<UsageMetrics | null>(null)
export const complianceAtom = atom<ComplianceAudit | null>(null)
export const skillsInventoryAtom = atom<SkillGovernanceInventory | null>(null)
export const groupsOverviewAtom = atom<GroupsOverview | null>(null)

export interface SectionOverride {
  open: boolean
  triggerKey: string
}

export const sectionOpenOverrides = atom<Record<string, SectionOverride>>({})

export function isSectionOpen(key: string, triggerKey = ''): boolean {
  const override = read(sectionOpenOverrides)[key]
  if (override && override.triggerKey === triggerKey) return override.open
  return triggerKey.length > 0
}

export function setSectionOpen(key: string, next: boolean, triggerKey = ''): void {
  const cur = read(sectionOpenOverrides)
  set(sectionOpenOverrides, { ...cur, [key]: { open: next, triggerKey } })
}

export const SKILL_BLOCKERS: Record<string, string> = {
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

export function revokePreview(previewToken: string | null | undefined): void {
  if (!previewToken) return
  void plugin.request(RPC_ACTIONS.SKILLS_INVALIDATE_PREVIEW, { previewToken }).catch(() => {
    set(skillsActionError, '无法确认预览令牌已作废，请刷新技能盘点。')
  })
}
