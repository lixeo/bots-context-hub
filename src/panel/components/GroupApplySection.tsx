// Edge-triggered Dry-Run whole-group alignment preview, receipt, and error feedback (280px compact).
import { Badge, Button, Callout, Collapsible, read, Row, Stack, Text } from 'orca'
import type { GroupApplyMemberPlan, GroupSummary } from '../../protocol'
import { cancelGroupApplyPreview, confirmGroupApply } from '../groups-actions'
import {
  groupApplyBusy,
  groupApplyError,
  groupApplyNotice,
  groupPreviewSeqAtom,
  isSectionOpen,
  pendingGroupApplyPreview,
  setSectionOpen
} from '../state'
import { CompactRow } from './CompactUi'

function memberPlanShortAction(plan: GroupApplyMemberPlan): { tone: 'success' | 'warning' | 'danger'; label: string } {
  if (plan.mcpAction === 'blocked' || plan.disciplineAction === 'blocked') {
    return { tone: 'danger', label: '受阻' }
  }
  const actions: string[] = []
  if (plan.mcpAction === 'migrate') actions.push('迁Shim')
  else if (plan.mcpAction === 'attach') actions.push('接Shim')
  if (plan.disciplineAction === 'refresh') actions.push('更L1')
  else if (plan.disciplineAction === 'project') actions.push('投L1')
  if (actions.length === 0) return { tone: 'success', label: '已就绪' }
  return { tone: 'warning', label: actions.join('+') }
}

export function renderGroupApplySection(group: GroupSummary) {
  const preview = read(pendingGroupApplyPreview)
  const previewSeq = read(groupPreviewSeqAtom)
  const busy = read(groupApplyBusy)
  const applyErr = read(groupApplyError)
  const notice = read(groupApplyNotice)
  const activePreview = preview && preview.groupId === group.id ? preview : null

  const previewSectionKey = `groups.applyPreview.${group.id}`
  const previewTriggerKey = activePreview
    ? activePreview.planToken
      ? `plan:${activePreview.planToken}`
      : `noop:${activePreview.groupId}:${previewSeq}`
    : ''

  if (!applyErr && !notice && !activePreview) return null

  return (
    <Stack gap="sm">
      {applyErr ? (
        <Callout tone="danger" title="对齐异常">
          <Text size="xs">{applyErr}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone={notice.tone} title="执行回执">
          <Stack gap="xs">
            <Text size="xs">{notice.message}</Text>
            {notice.details.map((line, idx) => (
              <Text key={`res-${idx}`} size="xs" muted>{`• ${line}`}</Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      {activePreview ? (
        <Collapsible
          title={`整组预览 · ${activePreview.groupName}`}
          open={isSectionOpen(previewSectionKey, previewTriggerKey)}
          onChange={(next) => setSectionOpen(previewSectionKey, next, previewTriggerKey)}
        >
          <Stack gap="sm">
            <Text size="xs" muted>{activePreview.transactionNotice}</Text>

            {activePreview.vaultDisciplineNeedsUpdate ? (
              <Text size="xs">• 先原子更新 Vault 纪律技能，再逐 Bot 同步。</Text>
            ) : null}

            {activePreview.sharedMemberWarnings.length > 0 ? (
              <Callout tone="warning" title={`跨群共享 (${activePreview.sharedMemberWarnings.length})`}>
                <Stack gap="xs">
                  {activePreview.sharedMemberWarnings.map((w) => (
                    <Text key={w.botId} size="xs">
                      {`${w.botName} 同属：${w.otherGroupNames.join('、')}`}
                    </Text>
                  ))}
                </Stack>
              </Callout>
            ) : null}

            {activePreview.memberPlans.length > 0 ? (
              <Stack gap="xs">
                {activePreview.memberPlans.map((plan) => {
                  const badge = memberPlanShortAction(plan)
                  return (
                    <Stack key={plan.botId} gap="none">
                      <CompactRow
                        title={plan.botName}
                        right={<Badge tone={badge.tone}>{badge.label}</Badge>}
                      />
                      {plan.note ? (
                        <Text size="xs" muted truncate>{plan.note}</Text>
                      ) : null}
                    </Stack>
                  )
                })}
              </Stack>
            ) : (
              <Text size="xs" muted>无待执行变更。</Text>
            )}

            {activePreview.remoteReadOnlyMembers.length > 0 ? (
              <Text size="xs" muted>
                {`远端跳过：${activePreview.remoteReadOnlyMembers.map((m) => m.displayName).join('、')}`}
              </Text>
            ) : null}

            {activePreview.skippedInactiveMembers.length > 0 ? (
              <Text size="xs" muted>
                {`离线跳过：${activePreview.skippedInactiveMembers.map((m) => m.botName).join('、')}`}
              </Text>
            ) : null}

            <Row gap="xs" wrap>
              <Button
                size="xs"
                tooltip="逐 Bot 原子执行对齐计划（绝不改 SOUL.md）"
                disabled={busy || !activePreview.hasActionableChanges || !activePreview.planToken}
                onPress={() => void confirmGroupApply()}
              >
                确认执行
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onPress={cancelGroupApplyPreview}>
                取消
              </Button>
            </Row>
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}
