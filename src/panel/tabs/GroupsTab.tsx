// Tab 1 (Default): Groups Command Center — Group switcher, whole-group rule alignment, members, work summary,
// and folded ungrouped / single-Bot advanced operations (preserving 100% of ComplianceTab capabilities).
import {
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  List,
  ListItem,
  read,
  RelativeTime,
  Row,
  Spinner,
  Stack,
  Text
} from 'orca'
import type { GroupMemberInfo } from '../../protocol'
import { renderGroupApplySection } from '../components/GroupApplySection'
import { renderGroupSummaryCard } from '../components/GroupSummaryCard'
import { l1Labels, mcpLabels } from '../format'
import { loadGroupsOverview } from '../groups-actions'
import {
  groupsError,
  groupsLoading,
  groupsOverviewAtom,
  isSectionOpen,
  localCommand,
  pendingMigrationPreview,
  selectedGroupIdAtom,
  setSectionOpen
} from '../state'
import { renderComplianceTab } from './ComplianceTab'

const ITEM_STATUS_LABELS: Record<string, string> = {
  working: '进行中',
  needs_you: '待你拍板',
  waiting: '等待中',
  planned: '计划中',
  done: '已完成',
  canceled: '已取消'
}

function memberMcpBadge(member: GroupMemberInfo): { tone: 'success' | 'warning' | 'danger'; label: string } {
  if (member.mcpStatus === 'attached_current') {
    const mode = member.attachmentMode === 'shim' ? 'via=shim' : member.attachmentMode === 'direct' ? 'direct' : ''
    return { tone: member.canMigrateToShim ? 'warning' : 'success', label: mode ? `MCP · ${mode}` : 'MCP · 当前' }
  }
  if (member.mcpStatus === 'misconfigured') return { tone: 'danger', label: 'MCP · 异常' }
  return { tone: 'warning', label: `MCP · ${mcpLabels[member.mcpStatus]}` }
}

function memberL1Badge(member: GroupMemberInfo): { tone: 'success' | 'warning' | 'neutral'; label: string } {
  if (member.l1Status === 'matched' && !member.disciplineOutdated) {
    return { tone: 'success', label: 'L1 · 已匹配' }
  }
  if (member.disciplineOutdated) return { tone: 'warning', label: 'L1 · 待更新' }
  if (member.l1Status === 'unknown') return { tone: 'neutral', label: 'L1 · 未知' }
  return { tone: 'warning', label: `L1 · ${l1Labels[member.l1Status]}` }
}

export function renderGroupsTab() {
  const isLoading = read(groupsLoading)
  const err = read(groupsError)
  const overview = read(groupsOverviewAtom)
  const selectedId = read(selectedGroupIdAtom)
  const migPreview = read(pendingMigrationPreview)
  const localCmd = read(localCommand)

  const selectedGroup =
    overview?.groups.find((g) => g.id === selectedId) ?? overview?.groups[0] ?? null

  const advancedTriggerKey = migPreview
    ? `mig:${migPreview.previewToken}`
    : localCmd
      ? `cmd:${localCmd.kind}:${localCmd.code}`
      : ''

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="群组总览加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadGroupsOverview(true)}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !overview ? (
        <Row gap="sm" align="center">
          <Spinner label="正在读取本地群组与成员状态" />
          <Text muted size="sm">正在聚合群组、Items、Tasks 与治理状态...</Text>
        </Row>
      ) : !overview ? (
        <EmptyState icon="bot" title="暂无群组数据" description="点击刷新读取本地 Orca 群组与 Bot 状态。" />
      ) : (
        <Stack gap="md">
          {overview.groups.length > 0 && selectedGroup ? (
            <>
              {renderGroupSummaryCard(overview.groups, selectedGroup.id)}
              {renderGroupApplySection(selectedGroup)}

              <Card
                title={`成员状态 (${selectedGroup.governance.totalMembers})`}
                description="活跃度来自本地会话时间戳与运行轮次推断（activitySource=inferred），非实时权威状态"
              >
                <Stack gap="sm">
                  {selectedGroup.members.map((member) => {
                    const mcp = memberMcpBadge(member)
                    const l1 = memberL1Badge(member)
                    return (
                      <Stack key={`${selectedGroup.id}-${member.botId}`} gap="xs">
                        <Row justify="between" align="center" wrap>
                          <Row gap="xs" align="center" wrap>
                            <Text size="sm" weight="semibold">{member.botName}</Text>
                            {member.runtime ? <Badge tone="neutral">{member.runtime}</Badge> : null}
                            <Badge tone={member.profile ? 'accent' : 'neutral'}>
                              {member.profile ? `Profile · ${member.profile}` : '未分配 Profile'}
                            </Badge>
                            {member.sharedGroupCount > 1 ? (
                              <Badge tone="warning">{`共用 ${member.sharedGroupCount} 组`}</Badge>
                            ) : null}
                            {!member.activeInOrca ? <Badge tone="neutral">未激活</Badge> : null}
                          </Row>
                          <Row gap="xs" wrap>
                            <Badge tone={mcp.tone}>{mcp.label}</Badge>
                            <Badge tone={l1.tone}>{l1.label}</Badge>
                          </Row>
                        </Row>
                        <Row justify="between" align="center" wrap>
                          <Text size="xs" muted>
                            {`推断活动：${
                              member.activity.lastActivityAt
                                ? new Date(member.activity.lastActivityAt).toLocaleString()
                                : '暂无记录'
                            }${member.activity.activeTurnCount > 0 ? ` · 活跃轮次 ${member.activity.activeTurnCount}` : ''}（推断）`}
                          </Text>
                          {member.sharedGroupNames.length > 0 ? (
                            <Text size="xs" muted>{`同属：${member.sharedGroupNames.join('、')}`}</Text>
                          ) : null}
                        </Row>
                      </Stack>
                    )
                  })}

                  {selectedGroup.remoteMembers.map((rm) => (
                    <Row key={`remote-${rm.botId}`} justify="between" align="center" wrap>
                      <Text size="sm" muted>{rm.displayName}</Text>
                      <Badge tone="neutral">远端只读</Badge>
                    </Row>
                  ))}
                </Stack>
              </Card>

              <Card
                title="工作与任务摘要"
                description="按成员 chat_id 精准反查 Items 与关联 Dispatch Tasks（不读取消息正文）"
              >
                <Stack gap="sm">
                  <Row justify="between" align="center" wrap>
                    <Text size="sm" weight="medium">
                      {`进行中 ${selectedGroup.work.workingItems} · 待你拍板 ${selectedGroup.work.needsYouItems} · 等待中 ${selectedGroup.work.waitingItems} · 活跃任务 ${selectedGroup.work.activeTasksCount}`}
                    </Text>
                    <Badge tone={selectedGroup.work.needsYouItems > 0 ? 'warning' : 'neutral'}>
                      {selectedGroup.work.needsYouItems > 0
                        ? `待拍板 ${selectedGroup.work.needsYouItems}`
                        : `总 Items ${selectedGroup.work.totalItems}`}
                    </Badge>
                  </Row>

                  <Collapsible
                    title={`展开未关闭 Items (${selectedGroup.work.openItems.length}) 与活跃 Tasks (${selectedGroup.work.activeTasks.length})`}
                    open={isSectionOpen(`groups.workDetails.${selectedGroup.id}`)}
                    onChange={(next) => setSectionOpen(`groups.workDetails.${selectedGroup.id}`, next)}
                  >
                    <Stack gap="sm">
                      {selectedGroup.work.openItems.length === 0 ? (
                        <Text size="xs" muted>当前无未关闭 Items。</Text>
                      ) : (
                        <List label="群组未关闭 Items 列表">
                          {selectedGroup.work.openItems.map((item) => (
                            <ListItem
                              key={item.uid}
                              icon="file-text"
                              title={`#${item.number} ${item.title}`}
                              description={`${ITEM_STATUS_LABELS[item.status] ?? item.status} · owner ${item.ownerBotId}`}
                            />
                          ))}
                        </List>
                      )}

                      {selectedGroup.work.activeTasks.length === 0 ? (
                        <Text size="xs" muted>当前无活跃关联 Tasks。</Text>
                      ) : (
                        <List label="群组活跃 Tasks 列表">
                          {selectedGroup.work.activeTasks.map((task) => (
                            <ListItem
                              key={task.id}
                              icon="blocks"
                              title={task.title}
                              description={`${task.status}${task.dispatchState ? ` · dispatch:${task.dispatchState}` : ''}`}
                            />
                          ))}
                        </List>
                      )}
                    </Stack>
                  </Collapsible>
                </Stack>
              </Card>
            </>
          ) : (
            <EmptyState
              icon="bot"
              title="未发现本地 Orca 群组"
              description="可在下方展开「未归组独立 Bot 与单 Bot 高级运维」继续管理独立 Bot。"
            />
          )}

          {overview.warnings.length > 0 ? (
            <Collapsible
              title={`只读降级提示 (${overview.warnings.length})`}
              description="缺失或受限数据源已自动降级，不阻塞面板使用"
              open={isSectionOpen('groups.warnings')}
              onChange={(next) => setSectionOpen('groups.warnings', next)}
            >
              <Stack gap="xs">
                {overview.warnings.map((w, idx) => (
                  <Text key={`warn-${idx}`} size="xs" muted>{`• ${w}`}</Text>
                ))}
                <Text size="xs" muted>{overview.hostBoundaryNote}</Text>
              </Stack>
            </Collapsible>
          ) : null}

          <Row justify="between" align="center" wrap>
            <Text size="xs" muted>快照时间</Text>
            {overview.snapshotAt > 0 ? <RelativeTime at={overview.snapshotAt} muted /> : <Text size="xs" muted>本地只读</Text>}
          </Row>
        </Stack>
      )}

      <Collapsible
        title={`未归组独立 Bot 与单 Bot 高级运维 (${overview?.ungroupedBots.length ?? 0})`}
        description="默认折叠 · 含未归组独立 Bot 清单，以及单 Bot 原子迁移/回滚/自动开关/Worker CLI/增量接入完整能力"
        open={isSectionOpen('groups.advancedCompliance', advancedTriggerKey)}
        onChange={(next) => setSectionOpen('groups.advancedCompliance', next, advancedTriggerKey)}
      >
        <Stack gap="md">
          {overview && overview.ungroupedBots.length > 0 ? (
            <Card title={`未归组独立 Bot (${overview.ungroupedBots.length})`} description="存在于活跃注册表或本地磁盘但未加入任何群组的 Bot">
              <Stack gap="xs">
                {overview.ungroupedBots.map((bot) => (
                  <Row key={`${bot.botId ?? bot.dirName ?? bot.botName}`} justify="between" align="center" wrap>
                    <Row gap="xs" align="center" wrap>
                      <Text size="xs" weight="semibold">{bot.botName}</Text>
                      {bot.runtime ? <Badge tone="neutral">{bot.runtime}</Badge> : null}
                      {bot.diskOnly ? <Badge tone="warning">仅磁盘目录（CLI 未注册）</Badge> : null}
                    </Row>
                    <Row gap="xs" wrap>
                      <Badge tone={bot.mcpStatus === 'attached_current' ? 'success' : 'warning'}>
                        {`MCP · ${mcpLabels[bot.mcpStatus]}`}
                      </Badge>
                      <Badge tone={bot.l1Status === 'matched' ? 'success' : 'neutral'}>
                        {`L1 · ${l1Labels[bot.l1Status]}`}
                      </Badge>
                    </Row>
                  </Row>
                ))}
              </Stack>
            </Card>
          ) : null}

          {renderComplianceTab()}
        </Stack>
      </Collapsible>
    </Stack>
  )
}
