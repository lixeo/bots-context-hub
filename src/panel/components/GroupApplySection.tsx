// Whole-group governance headline, single primary CTA, and edge-triggered Dry-Run preview/confirm section.
import { Badge, Button, Callout, Card, Collapsible, read, Row, Stack, Text } from 'orca'
import type { GroupApplyMemberPlan, GroupSummary } from '../../protocol'
import {
  cancelGroupApplyPreview,
  confirmGroupApply,
  loadGroupsOverview,
  requestGroupApplyPreview
} from '../groups-actions'
import {
  groupApplyBusy,
  groupApplyError,
  groupApplyNotice,
  groupPreviewSeqAtom,
  isSectionOpen,
  pendingGroupApplyPreview,
  setSectionOpen
} from '../state'

function formatMemberPlanLine(plan: GroupApplyMemberPlan): string {
  const mcpPart =
    plan.mcpAction === 'migrate'
      ? `MCP ${plan.mcpBeforeMode} → shim`
      : plan.mcpAction === 'attach'
        ? 'MCP 首次接入 shim'
        : plan.mcpAction === 'blocked'
          ? 'MCP 受阻'
          : 'MCP 已就绪'
  const discPart =
    plan.disciplineAction === 'refresh'
      ? 'L1 刷新最新版'
      : plan.disciplineAction === 'project'
        ? 'L1 投影纪律技能'
        : plan.disciplineAction === 'blocked'
          ? 'L1 受阻'
          : 'L1 已匹配'
  const profilePart = plan.currentProfile
    ? `Profile:${plan.currentProfile}`
    : `建议 Profile:${plan.suggestedProfile ?? 'group-common'}`
  return `${plan.botName}：${mcpPart} · ${discPart} · ${profilePart}${plan.note ? `（${plan.note}）` : ''}`
}

export function renderGroupApplySection(group: GroupSummary) {
  const preview = read(pendingGroupApplyPreview)
  const previewSeq = read(groupPreviewSeqAtom)
  const busy = read(groupApplyBusy)
  const applyErr = read(groupApplyError)
  const notice = read(groupApplyNotice)
  const activePreview = preview && preview.groupId === group.id ? preview : null
  const { governance } = group

  const conclusion =
    governance.localActiveMembers === 0
      ? `本组暂无本地活跃 Bot（远端只读 ${governance.remoteReadOnlyMembers} · 离线 ${governance.localInactiveMembers}）。`
      : governance.allCompliant
        ? `全部 ${governance.localActiveMembers} 个本地活跃成员已对齐稳定 Shim 与最新版 L1 纪律。`
        : `共 ${governance.pendingFixCount}/${governance.localActiveMembers} 个本地成员待规则对齐（MCP ${governance.mcpNeedsActionCount} · L1/纪律 ${governance.disciplineOutdatedCount}）。`

  const previewSectionKey = `groups.applyPreview.${group.id}`
  const previewTriggerKey = activePreview
    ? activePreview.planToken
      ? `plan:${activePreview.planToken}`
      : `noop:${activePreview.groupId}:${previewSeq}`
    : ''

  return (
    <Stack gap="sm">
      <Card
        title={`${group.name} · 整组规则对齐`}
        description={`本地活跃 ${governance.localActiveMembers} · MCP 就绪 ${governance.mcpReadyCount} · L1 匹配 ${governance.l1MatchedCount}${governance.remoteReadOnlyMembers > 0 ? ` · 远端只读 ${governance.remoteReadOnlyMembers}` : ''}`}
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Text size="sm" weight="medium">{conclusion}</Text>
            <Badge tone={governance.allCompliant ? 'success' : governance.localActiveMembers === 0 ? 'neutral' : 'warning'}>
              {governance.allCompliant ? '整组合规' : `待对齐 ${governance.pendingFixCount}`}
            </Badge>
          </Row>

          <Row justify="between" align="center" wrap>
            <Text size="xs" muted>
              {governance.sharedMemberBotIds.length > 0
                ? `含 ${governance.sharedMemberBotIds.length} 个跨群共用成员；执行前先只读预览并展示共享提示。`
                : '严格只读预览后确认执行，绝不修改 SOUL.md。'}
            </Text>
            {governance.allCompliant ? (
              <Button size="xs" variant="outline" disabled={busy} onPress={() => void loadGroupsOverview(true)}>
                已合规 · 刷新
              </Button>
            ) : (
              <Button
                size="xs"
                disabled={busy || governance.localActiveMembers === 0}
                onPress={() => void requestGroupApplyPreview(group.id)}
              >
                整组规则对齐预览
              </Button>
            )}
          </Row>
        </Stack>
      </Card>

      {applyErr ? (
        <Callout tone="danger" title="整组规则对齐异常">
          <Text size="xs">{applyErr}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone={notice.tone} title="整组执行回执">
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
          title={`Dry-Run 整组对齐预览 · ${activePreview.groupName}`}
          description={`MCP 变更 ${activePreview.mcpActionCount} · 纪律技能 ${activePreview.disciplineActionCount} · Profile 提示 ${activePreview.profileHintCount}`}
          open={isSectionOpen(previewSectionKey, previewTriggerKey)}
          onChange={(next) => setSectionOpen(previewSectionKey, next, previewTriggerKey)}
        >
          <Stack gap="sm">
            <Callout tone={activePreview.hasActionableChanges ? 'warning' : 'neutral'} title="整组执行语义与安全边界">
              <Text size="xs">{activePreview.transactionNotice}</Text>
            </Callout>

            {activePreview.vaultDisciplineNeedsUpdate ? (
              <Text size="xs">• 将先通过两阶段原子流程更新 Vault 内置纪律技能源，再逐 Bot 同步。</Text>
            ) : null}

            {activePreview.sharedMemberWarnings.length > 0 ? (
              <Callout tone="warning" title={`跨群共享成员提醒 (${activePreview.sharedMemberWarnings.length})`}>
                <Stack gap="xs">
                  {activePreview.sharedMemberWarnings.map((w) => (
                    <Text key={w.botId} size="xs">
                      {`• ${w.botName} 同时属于：${w.otherGroupNames.join('、')}（本次对齐将对这些群共用生效）`}
                    </Text>
                  ))}
                </Stack>
              </Callout>
            ) : null}

            {activePreview.remoteReadOnlyMembers.length > 0 ? (
              <Text size="xs" muted>
                {`远端只读成员（不执行本地写入）：${activePreview.remoteReadOnlyMembers.map((m) => m.displayName).join('、')}`}
              </Text>
            ) : null}

            {activePreview.skippedInactiveMembers.length > 0 ? (
              <Text size="xs" muted>
                {`已跳过离线/未激活成员：${activePreview.skippedInactiveMembers.map((m) => m.botName).join('、')}`}
              </Text>
            ) : null}

            <Stack gap="xs">
              {activePreview.memberPlans.map((plan) => (
                <Text key={plan.botId} size="xs">{`• ${formatMemberPlanLine(plan)}`}</Text>
              ))}
            </Stack>

            <Row gap="xs" wrap>
              <Button
                size="xs"
                disabled={busy || !activePreview.hasActionableChanges || !activePreview.planToken}
                onPress={() => void confirmGroupApply()}
              >
                确认整组执行
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onPress={cancelGroupApplyPreview}>
                取消预览
              </Button>
            </Row>
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}
