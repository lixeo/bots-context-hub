// Tab 3 folded section: Bot role Profile projection and managed projection clear (280px compact).
import {
  Button,
  Callout,
  Collapsible,
  KeyValue,
  read,
  Row,
  Select,
  set,
  Stack,
  Text
} from 'orca'
import type {
  SkillClearProjectionPreview,
  SkillGovernanceBotItem,
  SkillGovernanceInventory,
  SkillProjectionPreview
} from '../../protocol'
import {
  canConfirmClearProjection,
  canConfirmProjection,
  describeSkillBlocker
} from '../format'
import {
  confirmClearProjection,
  confirmProjection,
  invalidatePendingSkillPreviews,
  requestClearProjectionPreview,
  requestMaintenancePreview,
  requestProjectionPreview
} from '../skills-actions'
import {
  isSectionOpen,
  PROFILE_LABELS,
  projectionJumpSeqAtom,
  selectedProjectionBotHandle,
  selectedProjectionProfile,
  setSectionOpen,
  UNSELECTED_PROFILE
} from '../state'

export interface SkillsProjectionSectionProps {
  inv: SkillGovernanceInventory
  busy: boolean
  activeBots: SkillGovernanceBotItem[]
  selectedBotObj: SkillGovernanceBotItem | null
  effectiveBotHandle: string
  profileKeys: string[]
  effectiveProfile: string
  selectedProfileExpected: string[]
  selectedProfileMissing: string[]
  selectedProfileAvailable: string[]
  botExpectedSkills: string[]
  botMissingSources: string[]
  botProfileStatus: 'complete' | 'partial_missing_sources' | 'unassigned'
  projPreview: SkillProjectionPreview | null
  clearPreview: SkillClearProjectionPreview | null
}

export function renderSkillsProjectionSection(props: SkillsProjectionSectionProps) {
  const {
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
  } = props

  const jumpSeq = read(projectionJumpSeqAtom)
  const projectionOuterTriggerKey = projPreview
    ? `proj:${projPreview.previewToken}`
    : clearPreview
      ? `clear:${clearPreview.previewToken}`
      : selectedBotObj?.pendingAction
        ? `pending:${selectedBotObj.botHandle}:${selectedBotObj.pendingAction}`
        : jumpSeq > 0
          ? `jump:${jumpSeq}`
          : ''

  const projectionDetailsKey = selectedBotObj
    ? `skills.projectionDetails.${selectedBotObj.botHandle}`
    : 'skills.projectionDetails'
  const projectionDetailsTriggerKey = selectedBotObj
    ? selectedBotObj.pendingAction
      ? `pending:${selectedBotObj.pendingAction}`
      : botProfileStatus === 'partial_missing_sources'
        ? `missing:${botMissingSources.join(',')}`
        : ''
    : ''

  return (
    <Collapsible
      title={`Bot 投影管理 (${activeBots.length})`}
      open={isSectionOpen('skills.projection', projectionOuterTriggerKey)}
      onChange={(next) => setSectionOpen('skills.projection', next, projectionOuterTriggerKey)}
    >
      <Stack gap="sm">
        {activeBots.length === 0 ? (
          <Callout
            tone="warning"
            title={inv.activeBotCheckAvailable ? '无活跃 Bot' : '无法获取活跃 Bot'}
          >
            <Text size="xs">
              {inv.activeBotCheckAvailable
                ? '当前实时注册表无活跃 Bot。'
                : '未能核验活跃 Bot，已禁止对未核验目录投影。'}
            </Text>
          </Callout>
        ) : (
          <Stack gap="sm">
            <Select
              label="目标活跃 Bot"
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
                { value: UNSELECTED_PROFILE, label: '选择角色 Profile' },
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
                尚未预选角色 Profile，请先选择模板。
              </Text>
            ) : null}

            {effectiveProfile && selectedProfileMissing.length > 0 ? (
              <Callout
                tone="warning"
                title={`缺源 ${effectiveProfile} (${selectedProfileAvailable.length}/${selectedProfileExpected.length})`}
              >
                <Text size="xs">
                  {`缺失技能源：${selectedProfileMissing.join('、')}；可用：${selectedProfileAvailable.join('、') || '无'}。`}
                </Text>
              </Callout>
            ) : null}

            {selectedBotObj ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  {`Profile ${selectedBotObj.profile ?? '未应用'} · 受管 ${selectedBotObj.managedSkills.length} · 手工 ${selectedBotObj.manualSkills.length}`}
                </Text>
                <Collapsible
                  title="投影状态明细"
                  open={isSectionOpen(projectionDetailsKey, projectionDetailsTriggerKey)}
                  onChange={(next) => setSectionOpen(projectionDetailsKey, next, projectionDetailsTriggerKey)}
                >
                  <Stack gap="xs">
                    <KeyValue
                      label="当前 Bot 技能状态"
                      items={[
                        { label: '目标 Bot', value: selectedBotObj.botName },
                        { label: '标识/目录', value: `${selectedBotObj.botId} · ${selectedBotObj.dirName}` },
                        { label: '当前 Profile', value: selectedBotObj.profile ?? '未应用' },
                        {
                          label: 'Profile 覆盖',
                          value:
                            botProfileStatus === 'unassigned'
                              ? '未分配'
                              : botProfileStatus === 'complete'
                                ? `完整 (${botExpectedSkills.length}/${botExpectedSkills.length})`
                                : `缺源 (${botExpectedSkills.length - botMissingSources.length}/${botExpectedSkills.length}，缺：${botMissingSources.join('、')})`
                        },
                        {
                          label: '受管技能',
                          value:
                            selectedBotObj.managedSkills.length > 0
                              ? selectedBotObj.managedSkills.map((s) => s.skillId).join(', ')
                              : '无'
                        },
                        {
                          label: '手工保护',
                          value:
                            selectedBotObj.manualSkills.length > 0
                              ? selectedBotObj.manualSkills.join(', ')
                              : '无'
                        }
                      ]}
                    />
                    {selectedBotObj.retainedSkills.length ? (
                      <Text size="xs" muted>{`保留记录：${selectedBotObj.retainedSkills.join('、')}`}</Text>
                    ) : null}
                  </Stack>
                </Collapsible>
              </Stack>
            ) : null}

            <Row gap="xs" wrap>
              <Button
                size="xs"
                variant="outline"
                tooltip="仅写入受管技能目录，绝不修改 bot.json 与手工技能"
                disabled={
                  busy ||
                  !effectiveBotHandle ||
                  (!effectiveProfile && selectedBotObj?.pendingAction !== 'projection') ||
                  selectedBotObj?.pendingAction === 'clear_projection'
                }
                onPress={() =>
                  void requestProjectionPreview(
                    effectiveBotHandle,
                    effectiveProfile || (selectedBotObj?.profile ?? 'group-common')
                  )
                }
              >
                {selectedBotObj?.pendingAction === 'projection' ? '续做投影' : '预览投影'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={
                  busy ||
                  !effectiveBotHandle ||
                  !selectedBotObj ||
                  selectedBotObj.pendingAction === 'projection' ||
                  (selectedBotObj.registeredManagedCount === 0 && selectedBotObj.pendingAction !== 'clear_projection')
                }
                onPress={() => void requestClearProjectionPreview(effectiveBotHandle)}
              >
                {selectedBotObj?.pendingAction === 'clear_projection' ? '续做清理' : '清理投影'}
              </Button>
              {selectedBotObj?.canExitPending ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onPress={() =>
                    void requestMaintenancePreview({ kind: 'bot_recovery', botHandle: effectiveBotHandle })
                  }
                >
                  退出事务
                </Button>
              ) : null}
            </Row>

            {projPreview ? (
              <Callout
                tone={projPreview.manualConflicts.length > 0 ? 'warning' : 'neutral'}
                title={`投影预览 · ${projPreview.displayName} (${projPreview.profileName ?? '自定义'})`}
              >
                <Stack gap="xs">
                  <Text size="xs">
                    {`新增：${projPreview.toAdd.map((i) => i.skillId).join(', ') || '无'} · 更新：${projPreview.toUpdate.map((i) => i.skillId).join(', ') || '无'} · 移除：${projPreview.toRemove.map((i) => i.skillId).join(', ') || '无'}`}
                  </Text>
                  {projPreview.missing.length > 0 ? (
                    <Text size="xs">{`库存缺失：${projPreview.missing.join(', ')}`}</Text>
                  ) : null}
                  {projPreview.manualConflicts.length > 0 ? (
                    <Text size="xs">
                      {`阻塞：${projPreview.manualConflicts
                        .map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`)
                        .join('、')}`}
                    </Text>
                  ) : null}
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      disabled={busy || !canConfirmProjection(projPreview)}
                      onPress={() => void confirmProjection()}
                    >
                      确认投影
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                      取消
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}

            {clearPreview ? (
              <Callout tone="warning" title={`清理预览 · ${clearPreview.displayName}`}>
                <Stack gap="xs">
                  <Text size="xs">
                    {clearPreview.recovery?.kind === 'cleanup'
                      ? `只清扫 ${clearPreview.recovery.skillId} 事务私有副本。`
                      : `移除 ${clearPreview.toRemove.map((i) => (i.registryOnly ? `${i.skillId}（清登记）` : i.skillId)).join('、') || '无'}；保留手工 ${clearPreview.preservedManualSkills.join('、') || '无'}。`}
                  </Text>
                  {clearPreview.manualConflicts.length > 0 ? (
                    <Text size="xs">
                      {`阻塞：${clearPreview.manualConflicts
                        .map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`)
                        .join('、')}`}
                    </Text>
                  ) : null}
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      disabled={busy || !canConfirmClearProjection(clearPreview)}
                      onPress={() => void confirmClearProjection()}
                    >
                      确认清理
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                      取消
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}
          </Stack>
        )}
      </Stack>
    </Collapsible>
  )
}
