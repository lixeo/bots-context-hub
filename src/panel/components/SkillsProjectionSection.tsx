// Tab 4 section: Bot role Profile projection and managed projection clear.
import {
  Button,
  Callout,
  Card,
  Collapsible,
  KeyValue,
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
                    <Stack gap="xs">
                      <Text size="xs" muted>
                        {`当前 Profile：${selectedBotObj.profile ?? '未应用'} · 受管 ${selectedBotObj.managedSkills.length} 项 · 手工 ${selectedBotObj.manualSkills.length} 项`}
                      </Text>
                      <Collapsible
                        title="投影状态明细"
                        description={`${selectedBotObj.botName} · ${botProfileStatus === 'unassigned' ? '未分配' : botProfileStatus === 'complete' ? '覆盖完整' : '存在缺源'}`}
                        open={isSectionOpen(projectionDetailsKey, projectionDetailsTriggerKey)}
                        onChange={(next) => setSectionOpen(projectionDetailsKey, next, projectionDetailsTriggerKey)}
                      >
                        <Stack gap="xs">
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
                          {selectedBotObj.retainedSkills.length ? (
                            <Text size="xs" muted>{`保留记录 · ${selectedBotObj.retainedSkills.join('、')}`}</Text>
                          ) : null}
                        </Stack>
                      </Collapsible>
                    </Stack>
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
  )
}
