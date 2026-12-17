// Panel bootstrap and cross-tab refresh orchestration.
import { read, type PanelContext } from 'orca'
import { loadComplianceAudit } from './compliance-actions'
import { loadGroupsOverview } from './groups-actions'
import { loadHubOverview } from './hub-actions'
import { loadSkillInventory } from './skills-actions'
import { selectedScopeOption } from './state'
import { loadUsageMetrics } from './usage-actions'

export function refreshAll(refresh = true): void {
  void loadGroupsOverview(refresh)
  void loadHubOverview(read(selectedScopeOption))
  void loadUsageMetrics()
  void loadComplianceAudit(refresh)
  void loadSkillInventory()
}

export function setup(_ctx: PanelContext): void {
  refreshAll(false)
}
