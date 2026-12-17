// Root sidebar Panel component assembling all four tabs.
import { Button, Heading, read, Row, Separator, set, Stack, Tab, Tabs, Text } from 'orca'
import { clearLocalCommand } from './compliance-actions'
import { refreshAll } from './setup'
import { invalidatePendingSkillPreviews } from './skills-actions'
import {
  activeTab,
  complianceLoading,
  hubLoading,
  skillsLoading,
  skillsWriting,
  usageAtom,
  usageLoading
} from './state'
import { loadUsageMetrics } from './usage-actions'
import { renderHubTab } from './tabs/HubTab'
import { renderMetricsTab } from './tabs/MetricsTab'
import { renderComplianceTab } from './tabs/ComplianceTab'
import { renderSkillGovernanceTab } from './tabs/SkillsTab'

export default function Panel() {
  const tab = read(activeTab)
  const anyLoading = read(hubLoading) || read(usageLoading) || read(complianceLoading) || read(skillsLoading) || read(skillsWriting)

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
        <Tab value="hub" label="上下文与 SSOT" icon="database">
          {renderHubTab()}
        </Tab>
        <Tab value="metrics" label="Token 体检" icon="bar-chart-3">
          {renderMetricsTab()}
        </Tab>
        <Tab value="compliance" label="规范与接入" icon="bot">
          {renderComplianceTab()}
        </Tab>
        <Tab value="skills" label="Skill 治理" icon="blocks">
          {renderSkillGovernanceTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
