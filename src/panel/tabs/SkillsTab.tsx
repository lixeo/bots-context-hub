// Tab 3: Three-layer Skill Governance redesigned for 280px narrow sidebar.
import {
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  KeyValue,
  read,
  Row,
  Spinner,
  Stack,
  Text,
  type Tone
} from 'orca'
import { KpiGrid } from '../components/CompactUi'
import {
  renderInventoryNotices,
  renderMaintenancePreviewCallout
} from '../components/SkillsMaintenanceSection'
import { renderSkillsProjectionSection } from '../components/SkillsProjectionSection'
import {
  renderSkillsGlobalSection,
  renderSkillsVaultCollapsible
} from '../components/SkillsVaultSection'
import { formatCompactNumber, formatNumber } from '../format'
import {
  getGlobalSkillReferences,
  loadSkillInventory,
  requestArchivePreview,
  requestDisciplineRefreshPreview,
  requestMaintenancePreview,
  requestRestorePreview,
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
  const visible = (inv?.globalSkills ?? []).filter((s) => {
    const match =
      category === 'other'
        ? ['custom', 'bot-discipline'].includes(s.category)
        : category === 'all' || s.category === category
    return match && (s.skillId.toLowerCase().startsWith(prefix) || s.name.toLowerCase().startsWith(prefix))
  })
  const hiddenCount = selected.size - visible.filter((s) => selected.has(s.skillId)).length
  const savings = (inv?.globalSkills ?? []).reduce(
    (sum, s) => sum + (selected.has(s.skillId) ? s.estimatedMetadataTokens : 0),
    0
  )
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
  const referencedSelectedInPreview =
    archivePreview && inv
      ? archivePreview.toArchive
          .map((item) => {
            const skill = inv.globalSkills.find((s) => s.skillId === item.skillId)
            if (!skill) return null
            const refs = getGlobalSkillReferences(inv, skill)
            return refs.referenced ? item.skillId : null
          })
          .filter((id): id is string => id !== null)
      : []

  const healthTone: Tone = !inv
    ? 'neutral'
    : inv.healthStatus === 'healthy'
      ? 'success'
      : inv.healthStatus === 'warning'
        ? 'warning'
        : 'danger'
  const healthValue = !inv
    ? '—'
    : inv.healthStatus === 'healthy'
      ? '健康'
      : inv.healthStatus === 'warning'
        ? '提醒'
        : '超标'
  const disciplineNeedsRefresh = Boolean(inv?.disciplineSync?.needsRefresh)

  const maintenanceTriggerParts: string[] = []
  if (maintenance) maintenanceTriggerParts.push(`maint:${maintenance.previewToken ?? maintenance.skillId}`)
  if (disciplineRefreshPreview) maintenanceTriggerParts.push(`disc:${disciplineRefreshPreview.previewToken}`)
  if (inv && inv.pendingVaultOperations.length > 0) {
    maintenanceTriggerParts.push(
      `pending:${inv.pendingVaultOperations.map((op) => `${op.action}:${op.skillId}:${op.phase}`).join(',')}`
    )
  }
  if (inv?.unsupportedRoots && inv.unsupportedRoots.length > 0) {
    maintenanceTriggerParts.push(`unsup:${inv.unsupportedRoots.map((r) => r.label).join(',')}`)
  }
  const maintenanceTriggerKey = maintenanceTriggerParts.join('|')

  return (
    <Stack gap="sm">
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
        <Callout tone={actionNotice.warning ? 'warning' : 'success'} title={actionNotice.warning ? '待处理' : '操作回执'}>
          <Text size="xs">{actionNotice.message}</Text>
        </Callout>
      ) : null}

      {isLoading && !inv ? (
        <Row gap="xs" align="center">
          <Spinner label="盘点技能" />
          <Text muted size="xs">扫描全局与 Vault 技能...</Text>
        </Row>
      ) : !inv ? (
        <EmptyState icon="blocks" title="暂无技能数据" description="点击刷新执行只读盘点" />
      ) : (
        <Stack gap="sm">
          <KpiGrid
            items={[
              { label: '全局技能', value: String(inv.globalCount) },
              { label: 'Vault 归档', value: String(inv.vaultCount) },
              {
                label: '纪律同步',
                value: disciplineNeedsRefresh ? '待同步' : '已最新',
                tone: disciplineNeedsRefresh ? 'warning' : 'success'
              },
              { label: '健康状态', value: healthValue, tone: healthTone }
            ]}
          />

          <Row justify="between" align="center" gap="xs">
            <Box grow minWidth={0}>
              <Text size="xs" muted truncate>
                {selectedIds.length > 0
                  ? `已选 ${selectedIds.length} · 省 ~${formatCompactNumber(savings)}`
                  : `Vault 已省 ~${formatCompactNumber(inv.savedEstimatedTokens)} tok`}
              </Text>
            </Box>
            <Box shrink={false}>
              {disciplineNeedsRefresh ? (
                <Button
                  size="xs"
                  variant="solid"
                  tooltip="预览同步内置群聊纪律技能（绝不改 SOUL.md）"
                  disabled={busy}
                  onPress={() => void requestDisciplineRefreshPreview()}
                >
                  同步纪律
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="solid"
                  tooltip="预览归档已选全局技能至 Vault"
                  disabled={busy || selectedIds.length === 0}
                  onPress={() => void requestArchivePreview()}
                >
                  预览归档
                </Button>
              )}
            </Box>
          </Row>

          {renderSkillsGlobalSection({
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
            referencedSelectedInPreview,
            showInlineArchiveCta: disciplineNeedsRefresh
          })}

          {renderSkillsVaultCollapsible(inv, busy, restorePreview)}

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

          <Collapsible
            title={`维护与待恢复 (${inv.pendingVaultOperations.length})`}
            open={isSectionOpen('skills.maintenance', maintenanceTriggerKey)}
            onChange={(next) => setSectionOpen('skills.maintenance', next, maintenanceTriggerKey)}
          >
            <Stack gap="sm">
              {renderMaintenancePreviewCallout(maintenance, busy)}
              {renderInventoryNotices(inv, disciplineRefreshPreview, busy)}

              {inv.pendingVaultOperations.length > 0 ? (
                <Callout tone="warning" title="待恢复 Vault 事务">
                  <Stack gap="xs">
                    {inv.pendingVaultOperations.map(({ skillId, action, phase, canExit }) => (
                      <Row gap="xs" wrap key={`${action}-${skillId}`}>
                        {phase === 'legacy' ? (
                          <Text size="xs">{`${skillId} 旧记录待核验。`}</Text>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onPress={() =>
                              void (action === 'archive'
                                ? requestArchivePreview([skillId])
                                : requestRestorePreview([skillId]))
                            }
                          >
                            {`续做${phase === 'cleanup' ? '清扫' : action === 'archive' ? '归档' : '还原'} · ${skillId}`}
                          </Button>
                        )}
                        {canExit ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={() => void requestMaintenancePreview({ kind: 'vault_recovery', skillId })}
                          >
                            退出事务
                          </Button>
                        ) : null}
                      </Row>
                    ))}
                  </Stack>
                </Callout>
              ) : (
                <Text size="xs" muted>当前无待恢复事务。</Text>
              )}

              {inv.retainedVaultSkills.length > 0 ? (
                <Text size="xs" muted>{`Vault 保留：${inv.retainedVaultSkills.join('、')}`}</Text>
              ) : null}

              <KeyValue
                label="技能库存指标"
                items={[
                  { label: '全局估算', value: `~${formatNumber(inv.globalEstimatedTokens)} tok` },
                  { label: 'Vault 已省', value: `~${formatNumber(inv.savedEstimatedTokens)} tok` },
                  { label: 'pstack 原则', value: String(inv.categoryCounts['pstack-principle'] ?? 0) },
                  { label: 'pstack 工作流', value: String(inv.categoryCounts['pstack-workflow'] ?? 0) },
                  { label: 'Orca 官方', value: String(inv.categoryCounts['orca-bundled'] ?? 0) },
                  {
                    label: '纪律 / 自定义',
                    value: `${inv.categoryCounts['bot-discipline'] ?? 0} / ${inv.categoryCounts.custom ?? 0}`
                  }
                ]}
              />
              <Text size="xs" muted>{inv.tokenEstimateNote}</Text>
            </Stack>
          </Collapsible>
        </Stack>
      )}
    </Stack>
  )
}
