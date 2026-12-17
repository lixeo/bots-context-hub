// Root sidebar Panel component assembling all four v0.6.0 tabs (Groups default, Metrics, Skills, Hub).
import { Button, Heading, read, Row, Separator, set, Stack, Tab, Tabs } from 'orca'
import { clearLocalCommand } from './compliance-actions'
import { cancelGroupApplyPreview } from './groups-actions'
import { refreshAll } from './setup'
import { invalidatePendingSkillPreviews } from './skills-actions'
import {
  activeTab,
  complianceLoading,
  groupApplyBusy,
  groupsLoading,
  hubLoading,
  skillsLoading,
  skillsWriting,
  usageAtom,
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

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Bots Context Hub</Heading>
        <Button size="xs" variant="outline" icon="refresh" disabled={anyLoading} onPress={() => refreshAll()}>
          刷新
        </Button>
      </Row>

      <Separator />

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
        <Tab value="groups" label="群组总控" icon="bot">
          {renderGroupsTab()}
        </Tab>
        <Tab value="metrics" label="Token 监控" icon="bar-chart-3">
          {renderMetricsTab()}
        </Tab>
        <Tab value="skills" label="技能库" icon="blocks">
          {renderSkillGovernanceTab()}
        </Tab>
        <Tab value="hub" label="上下文" icon="database">
          {renderHubTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
