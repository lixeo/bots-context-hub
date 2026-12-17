// Compact 280px Group switcher, compliance status badge, and single primary CTA.
import { Badge, Button, read, Row, Select, Text } from 'orca'
import type { GroupSummary } from '../../protocol'
import { loadGroupsOverview, requestGroupApplyPreview, selectGroup } from '../groups-actions'
import { groupApplyBusy } from '../state'
import { CompactSection } from './CompactUi'

export function renderGroupSummaryCard(groups: GroupSummary[], selectedGroup: GroupSummary) {
  const busy = read(groupApplyBusy)
  const { governance } = selectedGroup
  const badgeTone = governance.allCompliant
    ? 'success'
    : governance.localActiveMembers === 0
      ? 'neutral'
      : 'warning'
  const badgeLabel = governance.allCompliant
    ? '已合规'
    : governance.localActiveMembers === 0
      ? '无本地'
      : '待对齐'

  return (
    <CompactSection>
      <Select
        label="切换群组"
        labelHidden
        value={selectedGroup.id}
        options={groups.map((g) => ({ value: g.id, label: g.name }))}
        onChange={(val) => selectGroup(val)}
      />
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Badge tone={badgeTone}>{badgeLabel}</Badge>
          {!governance.allCompliant && governance.pendingFixCount > 0 ? (
            <Text size="xs" muted>{`${governance.pendingFixCount} 项`}</Text>
          ) : null}
        </Row>
        {governance.allCompliant ? (
          <Button
            size="xs"
            variant="outline"
            tooltip="全部本地活跃成员已对齐，点击刷新状态"
            disabled={busy}
            onPress={() => void loadGroupsOverview(true)}
          >
            刷新
          </Button>
        ) : (
          <Button
            size="xs"
            variant="solid"
            tooltip="只读预览整组 MCP Shim 与 L1 纪律对齐计划（绝不改 SOUL.md）"
            disabled={busy || governance.localActiveMembers === 0}
            onPress={() => void requestGroupApplyPreview(selectedGroup.id)}
          >
            对齐预览
          </Button>
        )}
      </Row>
    </CompactSection>
  )
}
