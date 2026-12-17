// Tab 4: Three-layer Skill Governance tab composing overview, maintenance, Vault, and Bot projection sections.
import {
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  KeyValue,
  read,
  Row,
  Spinner,
  Stack,
  Text
} from 'orca'
import { formatNumber } from '../format'
import {
  getGlobalSkillReferences,
  loadSkillInventory,
  skillActionsUnavailable
} from '../skills-actions'
import {
  archiveCategory,
  archivePrefix,
  isSectionOpen,
  pendingArchivePreview,
  pendingClearPreview,
  pendingDisciplineRefresh,
  pendingMaintenance,
  pendingProjectionPreview,
  pendingRestorePreview,
  selectedArchiveIds,
  selectedProjectionBotHandle,
  selectedProjectionProfile,
  setSectionOpen,
  skillsActionError,
  skillsActionNotice,
  skillsError,
  skillsInventoryAtom,
  skillsLoading,
  skillsPreviewBusy
} from '../state'
import {
  renderInventoryNotices,
  renderMaintenancePreviewCallout
} from '../components/SkillsMaintenanceSection'
import { renderSkillsVaultSection } from '../components/SkillsVaultSection'
import { renderSkillsProjectionSection } from '../components/SkillsProjectionSection'

export function renderSkillGovernanceTab() {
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

      {renderMaintenancePreviewCallout(maintenance, busy)}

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
          {renderInventoryNotices(inv, disciplineRefreshPreview, busy)}

          <Card title="三层 Skill 治理总览" description="全局核心列表默认展开；详细指标、Vault 已归档列表与投影明细按需展开">
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Text size="sm" weight="medium">
                  {`全局活跃：${inv.globalCount} 项 · Vault 归档：${inv.vaultCount} 项 · 已省 ~${formatNumber(inv.savedEstimatedTokens)} tok`}
                </Text>
                <Badge tone={healthBadgeTone}>{healthBadgeText}</Badge>
              </Row>
              <Collapsible
                title="详细库存指标与估算口径"
                description={`全局估算 ~${formatNumber(inv.globalEstimatedTokens)} tokens`}
                open={isSectionOpen('skills.overviewMetrics', false)}
                onChange={(next) => setSectionOpen('skills.overviewMetrics', next)}
              >
                <Stack gap="xs">
                  <Text size="xs" muted>{inv.tokenEstimateNote}</Text>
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
              </Collapsible>
            </Stack>
          </Card>

          {renderSkillsVaultSection({
            inv,
            busy,
            category,
            visible,
            selectedIds,
            selected,
            hiddenCount,
            savings,
            archivePreview,
            restorePreview,
            referencedSelectedInPreview
          })}

          {renderSkillsProjectionSection({
            inv,
            busy,
            activeBots,
            selectedBotObj,
            effectiveBotHandle,
            profileKeys,
            effectiveProfile,
            selectedProfileExpected,
            selectedProfileMissing,
            selectedProfileAvailable,
            botExpectedSkills,
            botMissingSources,
            botProfileStatus,
            projPreview,
            clearPreview
          })}
        </Stack>
      )}
    </Stack>
  )
}
