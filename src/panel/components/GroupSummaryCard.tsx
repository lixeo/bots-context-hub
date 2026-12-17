// Compact Group switcher and cross-Group governance overview card.
import { Badge, Card, List, ListItem } from 'orca'
import type { GroupSummary } from '../../protocol'
import { selectGroup } from '../groups-actions'

export function renderGroupSummaryCard(groups: GroupSummary[], selectedGroupId: string) {
  return (
    <Card
      title={`群组总览 (${groups.length})`}
      description="点击群组切换主控视图 · 展示成员数、进行中/待拍板 Items、活跃 Tasks 与合规状态"
    >
      <List label="群组总览列表">
        {groups.map((group) => {
          const { governance, work } = group
          const badgeTone = governance.allCompliant
            ? 'success'
            : governance.localActiveMembers === 0
              ? 'neutral'
              : 'warning'
          const badgeLabel = governance.allCompliant
            ? '已合规'
            : governance.localActiveMembers === 0
              ? '无活跃本地成员'
              : `待处理 ${governance.pendingFixCount}`
          return (
            <ListItem
              key={group.id}
              icon="bot"
              title={group.name}
              description={`成员 ${governance.totalMembers} · 进行中 ${work.workingItems} · 待拍板 ${work.needsYouItems} · 活跃任务 ${work.activeTasksCount}`}
              current={group.id === selectedGroupId}
              onPress={() => selectGroup(group.id)}
            >
              <Badge tone={badgeTone}>{badgeLabel}</Badge>
            </ListItem>
          )
        })}
      </List>
    </Card>
  )
}
