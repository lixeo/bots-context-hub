// Tab 1 (Default): Groups Command Center redesigned for 280px narrow sidebar.
import {
  Badge,
  Button,
  Callout,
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
import { CompactRow, CompactSection, KpiGrid } from '../components/CompactUi'
import { renderGroupApplySection } from '../components/GroupApplySection'
import { renderGroupSummaryCard } from '../components/GroupSummaryCard'
import { shortL1Badge, shortMcpBadge } from '../format'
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
  needs_you: '待拍板',
  waiting: '等待中',
  planned: '计划中',
  done: '已完成',
  canceled: '已取消'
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
    <Stack gap="sm">
      {err ? (
        <Callout tone="danger" title="群组加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadGroupsOverview(true)}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !overview ? (
        <Row gap="xs" align="center">
          <Spinner label="加载群组" />
          <Text muted size="xs">加载群组中...</Text>
        </Row>
      ) : !overview ? (
        <EmptyState icon="bot" title="暂无群组" description="点击刷新读取本地状态" />
      ) : (
        <Stack gap="sm">
          {overview.groups.length > 0 && selectedGroup ? (
            <>
              {renderGroupSummaryCard(overview.groups, selectedGroup)}

              {renderGroupApplySection(selectedGroup)}

              <KpiGrid
                items={[
                  { label: '成员', value: String(selectedGroup.governance.totalMembers) },
                  {
                    label: '进行中',
                    value: String(selectedGroup.work.workingItems),
                    tone: selectedGroup.work.workingItems > 0 ? 'accent' : undefined
                  },
                  {
                    label: '待拍板',
                    value: String(selectedGroup.work.needsYouItems),
                    tone: selectedGroup.work.needsYouItems > 0 ? 'warning' : undefined
                  },
                  { label: '活跃任务', value: String(selectedGroup.work.activeTasksCount) }
                ]}
              />

              <CompactSection title={`成员 (${selectedGroup.governance.totalMembers})`}>
                <Stack gap="xs">
                  {selectedGroup.members.map((member) => {
                    const mcp = shortMcpBadge(member.mcpStatus, member.canMigrateToShim)
                    const l1 = shortL1Badge(member.l1Status, member.disciplineOutdated)
                    return (
                      <CompactRow
                        key={`${selectedGroup.id}-${member.botId}`}
                        title={member.botName}
                        right={
                          <>
                            <Badge tone={mcp.tone}>{mcp.label}</Badge>
                            <Badge tone={l1.tone}>{l1.label}</Badge>
                          </>
                        }
                      />
                    )
                  })}
                  {selectedGroup.remoteMembers.map((rm) => (
                    <CompactRow
                      key={`remote-${rm.botId}`}
                      title={rm.displayName}
                      muted
                      right={<Badge tone="neutral">远端</Badge>}
                    />
                  ))}
                </Stack>
              </CompactSection>

              <Collapsible
                title={`成员详情 (${selectedGroup.members.length + selectedGroup.remoteMembers.length})`}
                open={isSectionOpen(`groups.memberDetails.${selectedGroup.id}`)}
                onChange={(next) => setSectionOpen(`groups.memberDetails.${selectedGroup.id}`, next)}
              >
                <Stack gap="sm">
                  {selectedGroup.members.map((member) => (
                    <Stack key={`detail-${selectedGroup.id}-${member.botId}`} gap="xs">
                      <CompactRow
                        title={member.botName}
                        right={
                          <>
                            {member.runtime ? <Badge tone="neutral">{member.runtime}</Badge> : null}
                            <Badge tone={member.profile ? 'accent' : 'neutral'}>
                              {member.profile ?? '无Profile'}
                            </Badge>
                          </>
                        }
                      />
                      <Text size="xs" muted>
                        {`推断活动：${
                          member.activity.lastActivityAt
                            ? new Date(member.activity.lastActivityAt).toLocaleString()
                            : '暂无'
                        }${member.activity.activeTurnCount > 0 ? ` · 轮次 ${member.activity.activeTurnCount}` : ''}（推断）`}
                      </Text>
                      {member.sharedGroupCount > 1 ? (
                        <Text size="xs" muted>
                          {`共用 ${member.sharedGroupCount} 组${member.sharedGroupNames.length > 0 ? ` · 同属：${member.sharedGroupNames.join('、')}` : ''}`}
                        </Text>
                      ) : null}
                      {!member.activeInOrca ? (
                        <Text size="xs" muted>当前未在 Orca 激活</Text>
                      ) : null}
                    </Stack>
                  ))}
                  {selectedGroup.remoteMembers.map((rm) => (
                    <CompactRow
                      key={`remote-detail-${rm.botId}`}
                      title={rm.displayName}
                      muted
                      right={<Badge tone="neutral">远端只读</Badge>}
                    />
                  ))}
                </Stack>
              </Collapsible>

              <Collapsible
                title={`事项与任务 (${selectedGroup.work.openItems.length}/${selectedGroup.work.activeTasks.length})`}
                open={isSectionOpen(`groups.workDetails.${selectedGroup.id}`)}
                onChange={(next) => setSectionOpen(`groups.workDetails.${selectedGroup.id}`, next)}
              >
                <Stack gap="sm">
                  {selectedGroup.work.openItems.length === 0 ? (
                    <Text size="xs" muted>无未关闭事项。</Text>
                  ) : (
                    <List label="群组未关闭 Items 列表">
                      {selectedGroup.work.openItems.map((item) => (
                        <ListItem
                          key={item.uid}
                          icon="file-text"
                          title={`#${item.number} ${item.title}`}
                          description={`${ITEM_STATUS_LABELS[item.status] ?? item.status} · ${item.ownerBotId}`}
                        />
                      ))}
                    </List>
                  )}

                  {selectedGroup.work.activeTasks.length === 0 ? (
                    <Text size="xs" muted>无活跃任务。</Text>
                  ) : (
                    <List label="群组活跃 Tasks 列表">
                      {selectedGroup.work.activeTasks.map((task) => (
                        <ListItem
                          key={task.id}
                          icon="blocks"
                          title={task.title}
                          description={`${task.status}${task.dispatchState ? ` · ${task.dispatchState}` : ''}`}
                        />
                      ))}
                    </List>
                  )}
                </Stack>
              </Collapsible>
            </>
          ) : (
            <EmptyState
              icon="bot"
              title="暂无本地群组"
              description="可展开下方高级运维管理独立 Bot"
            />
          )}

          {overview.warnings.length > 0 ? (
            <Collapsible
              title={`降级提示 (${overview.warnings.length})`}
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

          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>快照</Text>
            {overview.snapshotAt > 0 ? (
              <RelativeTime at={overview.snapshotAt} format="short" muted />
            ) : (
              <Text size="xs" muted>只读</Text>
            )}
          </Row>
        </Stack>
      )}

      <Collapsible
        title={`未归组与高级运维 (${overview?.ungroupedBots.length ?? 0})`}
        open={isSectionOpen('groups.advancedCompliance', advancedTriggerKey)}
        onChange={(next) => setSectionOpen('groups.advancedCompliance', next, advancedTriggerKey)}
      >
        <Stack gap="sm">
          {overview && overview.ungroupedBots.length > 0 ? (
            <CompactSection title={`未归组 Bot (${overview.ungroupedBots.length})`}>
              <Stack gap="xs">
                {overview.ungroupedBots.map((bot) => {
                  const mcp = shortMcpBadge(bot.mcpStatus)
                  const l1 = shortL1Badge(bot.l1Status)
                  return (
                    <CompactRow
                      key={`${bot.botId ?? bot.dirName ?? bot.botName}`}
                      title={bot.botName}
                      right={
                        <>
                          <Badge tone={mcp.tone}>{mcp.label}</Badge>
                          <Badge tone={l1.tone}>{l1.label}</Badge>
                        </>
                      }
                    />
                  )
                })}
              </Stack>
            </CompactSection>
          ) : null}

          {renderComplianceTab()}
        </Stack>
      </Collapsible>
    </Stack>
  )
}
