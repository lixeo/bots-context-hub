// Root sidebar Panel component for 280px narrow sidebar (v0.6.1: compact header + 4 two-char tabs).
import { Badge, Box, IconButton, read, Row, set, Stack, Tab, Tabs, Text, type Tone } from 'orca'
import { clearLocalCommand } from './compliance-actions'
import { cancelGroupApplyPreview } from './groups-actions'
import { refreshAll } from './setup'
import { invalidatePendingSkillPreviews } from './skills-actions'
import {
  activeTab,
  complianceLoading,
  groupApplyBusy,
  groupsError,
  groupsLoading,
  groupsOverviewAtom,
  hubError,
  hubLoading,
  skillsError,
  skillsLoading,
  skillsWriting,
  usageAtom,
  usageError,
  usageLoading
} from './state'
import { renderGroupsTab } from './tabs/GroupsTab'
import { renderHubTab } from './tabs/HubTab'
import { renderMetricsTab } from './tabs/MetricsTab'
import { renderSkillGovernanceTab } from './tabs/SkillsTab'
import { loadUsageMetrics } from './usage-actions'

export default function Panel() {
  const rawTab = read(activeTab)
  const tab = rawTab === 'compliance' ? 'groups' : rawTab
  const anyLoading =
    read(groupsLoading) ||
    read(groupApplyBusy) ||
    read(hubLoading) ||
    read(usageLoading) ||
    read(complianceLoading) ||
    read(skillsLoading) ||
    read(skillsWriting)

  const anyError = Boolean(read(groupsError) || read(hubError) || read(usageError) || read(skillsError))
  const groupsOverview = read(groupsOverviewAtom)
  const hasPendingGroupFix = Boolean(groupsOverview?.groups.some((g) => !g.governance.allCompliant && g.governance.localActiveMembers > 0))

  const statusTone: Tone = anyLoading
    ? 'neutral'
    : anyError
      ? 'danger'
      : hasPendingGroupFix
        ? 'warning'
        : 'success'
  const statusLabel = anyLoading ? '同步中' : anyError ? '异常' : hasPendingGroupFix ? '待对齐' : '就绪'

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Box grow minWidth={0}>
          <Text size="sm" weight="semibold" truncate>
            Context Hub
          </Text>
        </Box>
        <Box shrink={false}>
          <Row gap="xs" align="center">
            <Badge tone={statusTone}>{statusLabel}</Badge>
            <IconButton
              icon="refresh"
              label="刷新"
              tooltip="刷新全部视图"
              variant="ghost"
              size="xs"
              disabled={anyLoading}
              onPress={() => refreshAll()}
            />
          </Row>
        </Box>
      </Row>

      <Tabs
        label="Context Hub 视图"
        value={tab}
        onChange={(val) => {
          invalidatePendingSkillPreviews()
          cancelGroupApplyPreview()
          clearLocalCommand()
          set(activeTab, val)
          if (val === 'metrics' && !read(usageLoading)) {
            const cur = read(usageAtom)
            if (!cur || Date.now() - cur.refreshedAt > 60_000) {
              void loadUsageMetrics()
            }
          }
        }}
      >
        <Tab value="groups" label="群组">
          {renderGroupsTab()}
        </Tab>
        <Tab value="metrics" label="用量">
          {renderMetricsTab()}
        </Tab>
        <Tab value="skills" label="技能">
          {renderSkillGovernanceTab()}
        </Tab>
        <Tab value="hub" label="知识">
          {renderHubTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
