// Tab 4 section: Global skills slimming, Vault archive/restore dry-run preview & apply.
import {
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Input,
  List,
  ListItem,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Text
} from 'orca'
import type {
  SkillArchivePreview,
  SkillGovernanceInventory,
  SkillRestorePreview
} from '../../protocol'
import { describeSkillBlocker, formatNumber } from '../format'
import {
  applyArchiveQuickFilter,
  confirmArchive,
  confirmRestore,
  getGlobalSkillReferences,
  invalidatePendingSkillPreviews,
  requestArchivePreview,
  requestMaintenancePreview,
  requestRestorePreview,
  selectArchiveGroup
} from '../skills-actions'
import {
  archiveCategory,
  archivePrefix,
  CATEGORY_LABELS,
  isSectionOpen,
  selectedArchiveIds,
  setSectionOpen
} from '../state'

export interface SkillsVaultSectionProps {
  inv: SkillGovernanceInventory
  busy: boolean
  category: string
  visible: SkillGovernanceInventory['globalSkills']
  selectedIds: string[]
  selected: Set<string>
  hiddenCount: number
  savings: number
  archivePreview: SkillArchivePreview | null
  restorePreview: SkillRestorePreview | null
  referencedSelectedInPreview: string[]
}

export function renderSkillsVaultSection(props: SkillsVaultSectionProps) {
  const {
    inv,
    busy,
    category,
    visible,
    selectedIds,
    selected,
    hiddenCount,
    savings,
    archivePreview,
    restorePreview,
    referencedSelectedInPreview
  } = props
  const pendingVaultTriggerKey =
    inv.pendingVaultOperations.length > 0
      ? inv.pendingVaultOperations.map((op) => `${op.action}:${op.skillId}:${op.phase}`).join(',')
      : ''
  const vaultListTriggerKey = restorePreview ? `restore:${restorePreview.previewToken}` : ''
  return (
          <Card
            title={`全局瘦身与 Vault 归档 (${inv.globalCount})`}
            description="默认只读；先选择并预览 Dry-Run Diff，确认后才执行归档与无损回滚"
          >
            <Stack gap="sm">
              <Select label="技能分类" value={category} onChange={val => set(archiveCategory, val)}
                options={['all', 'pstack-principle', 'pstack-workflow', 'orca-bundled', 'other'].map(value => ({
                  value, label: value === 'all' ? '全部' : value === 'other' ? '其他' : value
                }))} />
              <Input label="ID 或名称前缀" type="search" value={read(archivePrefix)}
                onChange={val => set(archivePrefix, val)} />
              <Row gap="xs" wrap>
                {['pstack-principle', 'pstack-workflow', 'orca-bundled'].map(group => {
                  const ids = inv.globalSkills
                    .filter(s => s.category === group && !getGlobalSkillReferences(inv, s).referenced)
                    .map(s => s.skillId)
                  const all = ids.length > 0 && ids.every(id => selected.has(id))
                  const pendingVaultTriggerKey =
    inv.pendingVaultOperations.length > 0
      ? inv.pendingVaultOperations.map((op) => `${op.action}:${op.skillId}:${op.phase}`).join(',')
      : ''
  const vaultListTriggerKey = restorePreview ? `restore:${restorePreview.previewToken}` : ''
  return (
                    <Button key={group} size="xs" variant="outline" disabled={busy || !ids.length}
                      onPress={() => selectArchiveGroup(ids, !all)}>
                      {`${all ? '取消' : '全选'} ${group}`}
                    </Button>
                  )
                })}
                <Button size="xs" variant="outline" disabled={busy || !visible.some(s => !getGlobalSkillReferences(inv, s).referenced)}
                  onPress={() => selectArchiveGroup(
                    visible.filter(s => !getGlobalSkillReferences(inv, s).referenced).map(s => s.skillId),
                    true
                  )}>
                  全选当前筛选结果
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || inv.globalCount === 0}
                  onPress={() => applyArchiveQuickFilter(inv, 'low-freq-orca')}
                >
                  低频 Orca 平台技能
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || inv.globalCount <= inv.healthyLimit}
                  onPress={() => applyArchiveQuickFilter(inv, 'excess')}
                >
                  全部超额非核心项
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy || selectedIds.length === 0}
                  onPress={() => selectArchiveGroup(selectedIds, false)}
                >
                  清空选择
                </Button>
              </Row>

              <Text size="sm">{`当前全局 ${inv.globalCount} → 预计剩余 ${inv.globalCount - selected.size}（预计每轮减少约 ${formatNumber(savings)} tokens 元数据）`}</Text>
              <Text size="xs">{`显示 ${visible.length} 项 · 筛选隐藏已选 ${hiddenCount} 项`}</Text>
              {inv.globalSkills.length === 0 ? (
                <EmptyState icon="file-text" title="全局技能目录为空" description={inv.paths.globalSkillsLabel} />
              ) : (
                <List label="全局技能列表">
                  {visible.map((skill) => {
                    const isSelected = selectedIds.includes(skill.skillId)
                    const refs = getGlobalSkillReferences(inv, skill)
                    const refNotes = [
                      refs.bots.length ? `活跃 Bot 投影：${refs.bots.join('、')}` : '',
                      refs.profiles.length ? `Profile 引用：${refs.profiles.join('、')}` : ''
                    ].filter(Boolean)
                    const pendingVaultTriggerKey =
    inv.pendingVaultOperations.length > 0
      ? inv.pendingVaultOperations.map((op) => `${op.action}:${op.skillId}:${op.phase}`).join(',')
      : ''
  const vaultListTriggerKey = restorePreview ? `restore:${restorePreview.previewToken}` : ''
  return (
                      <ListItem
                        key={skill.skillId}
                        icon="file-text"
                        title={skill.skillId}
                        description={`${CATEGORY_LABELS[skill.category]} · ~${skill.estimatedMetadataTokens} tok · ${skill.sectionCount} 节${skill.aliasCount > 0 ? ` · ${skill.aliasCount} 个别名链接` : ''}${refNotes.length ? ` · ${refNotes.join('；')}` : ''}`}
                        current={isSelected}
                        onPress={() => selectArchiveGroup([skill.skillId], !isSelected)}
                      >
                        <Badge tone={isSelected ? 'accent' : refs.referenced ? 'warning' : 'neutral'}>
                          {isSelected ? (refs.referenced ? '已选（受引用）' : '已选') : refs.referenced ? '受引用保护' : CATEGORY_LABELS[skill.category]}
                        </Badge>
                      </ListItem>
                    )
                  })}
                </List>
              )}

              <Row justify="between" align="center" wrap>
                <Text muted size="xs">
                  {`已选择 ${selectedIds.length} 项待归档`}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || selectedIds.length === 0}
                  onPress={() => void requestArchivePreview()}
                >
                  预览归档 Diff
                </Button>
              </Row>

              {archivePreview ? (
                <Callout tone="warning" title={`Dry-Run 归档预览（${archivePreview.toArchive.length} 项）`}>
                  <Stack gap="xs">
                    <Text size="xs">
                      {`将迁移 ${archivePreview.archivableCount} 项至 Vault，预计剩余 ${Math.max(0, inv.globalCount - archivePreview.archivableCount)} 项，冲突 ${archivePreview.conflicts.length} 项，移除 ${archivePreview.aliasLinksToRemove.length} 个已核验别名链接，预计节省 ~${formatNumber(archivePreview.estimatedSavedTokens)} tokens。`}
                    </Text>
                    {archivePreview.toArchive.length > 0 ? (
                      <Text size="xs">
                        {archivePreview.toArchive.map((i) => `${i.skillId}${i.cleanupOnly ? '（只清扫私有副本）' : ''}`).join('、')}
                      </Text>
                    ) : null}
                    {referencedSelectedInPreview.length > 0 ? (
                      <Text size="xs">
                        {`引用保护提醒：包含被活跃 Bot 投影或角色 Profile 引用的技能（${referencedSelectedInPreview.join('、')}），请确认是否仍要归档至 Vault。`}
                      </Text>
                    ) : null}
                    {archivePreview.conflicts.length > 0 ? (
                      <Text size="xs">
                        {`冲突跳过 (${archivePreview.conflicts.length})：${archivePreview.conflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                      </Text>
                    ) : null}
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || archivePreview.toArchive.length === 0}
                        onPress={() => void confirmArchive()}
                      >
                        确认归档到 Vault
                      </Button>
                      <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              ) : null}

              <Collapsible
                title={`待恢复操作 (${inv.pendingVaultOperations.length})`}
                description={
                  inv.pendingVaultOperations.length > 0
                    ? '检测到未完成 Vault 事务，已自动展开'
                    : inv.retainedVaultSkills.length > 0
                      ? `保留记录 ${inv.retainedVaultSkills.length} 项`
                      : '当前无待恢复事务'
                }
                open={isSectionOpen('skills.pendingVault', pendingVaultTriggerKey)}
                onChange={(next) => setSectionOpen('skills.pendingVault', next, pendingVaultTriggerKey)}
              >
                <Stack gap="xs">
                  {inv.pendingVaultOperations.length ? (
                    <Callout tone="warning" title="Vault 有待恢复的操作">
                      <Stack gap="xs">
                        {inv.pendingVaultOperations.map(({ skillId, action, phase, canExit }) => (
                          <Row gap="xs" wrap key={`${action}-${skillId}`}>
                            {phase === 'legacy' ? <Text size="xs">{`${skillId} 的旧记录待核验。`}</Text> : (
                              <Button size="xs" variant="outline" disabled={busy}
                                onPress={() => void (action === 'archive' ? requestArchivePreview([skillId]) : requestRestorePreview([skillId]))}>
                                {`预览${phase === 'cleanup' ? '清扫私有副本' : action === 'archive' ? '续做归档' : '续做还原'} · ${skillId}`}
                              </Button>
                            )}
                            {canExit ? <Button size="xs" variant="ghost" disabled={busy}
                              onPress={() => void requestMaintenancePreview({ kind: 'vault_recovery', skillId })}>预览退出事务</Button> : null}
                          </Row>
                        ))}
                      </Stack>
                    </Callout>
                  ) : (
                    <Text size="xs" muted>当前无待恢复的 Vault 事务。</Text>
                  )}
                  {inv.retainedVaultSkills.length ? (
                    <Text size="xs" muted>{`Vault 保留记录 · ${inv.retainedVaultSkills.join('、')}`}</Text>
                  ) : null}
                </Stack>
              </Collapsible>

              <Separator />

              <Collapsible
                title={`Vault 已归档 (${inv.vaultCount})`}
                description="归档技能仍可通过 MCP skill_search / skill_get 按需加载"
                open={isSectionOpen('skills.vaultList', vaultListTriggerKey)}
                onChange={(next) => setSectionOpen('skills.vaultList', next, vaultListTriggerKey)}
              >
                <Stack gap="sm">
                  <Row justify="between" align="center" wrap>
                    <Text size="xs" muted>
                      {inv.vaultCount > 0 ? `共 ${inv.vaultCount} 项已归档，支持单项或全量 Dry-Run 还原` : '暂无已归档技能'}
                    </Text>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || inv.vaultCount === 0}
                      onPress={() => void requestRestorePreview('all')}
                    >
                      一键全量还原（预览）
                    </Button>
                  </Row>

                  {inv.vaultSkills.length === 0 ? (
                    <Text muted size="xs">
                      Vault 暂无已归档技能。归档后的技能仍可通过 MCP 工具 skill_search / skill_get 按需加载。
                    </Text>
                  ) : (
                    <List label="Vault 归档技能列表">
                      {inv.vaultSkills.map((skill) => (
                        <ListItem
                          key={skill.skillId}
                          icon="file-text"
                          title={skill.skillId}
                          description={`${CATEGORY_LABELS[skill.category]} · ~${skill.estimatedMetadataTokens} tok · 记录 ${skill.recordedAliasCount} 个别名链接${skill.manifestState === 'legacy' || skill.manifestState === 'retained_recovery' ? ' · 历史指纹待核对' : ''}`}
                        >
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            onPress={() => void requestRestorePreview([skill.skillId])}
                          >
                            预览还原
                          </Button>
                          {skill.manifestState === 'legacy' || skill.manifestState === 'retained_recovery' ? (
                            <Button size="xs" variant="ghost" disabled={busy}
                              onPress={() => void requestMaintenancePreview({ kind: 'migration', skillId: skill.skillId })}>预览指纹迁移</Button>
                          ) : null}
                        </ListItem>
                      ))}
                    </List>
                  )}

                  {restorePreview ? (
                    <Callout tone="warning" title={`Dry-Run 还原预览（${restorePreview.toRestore.length} 项）`}>
                      <Stack gap="xs">
                        <Text size="xs">
                          {`将按登记的文件内容与目录树还原 ${restorePreview.toRestore.filter((i) => !i.cleanupOnly).length} 项，并重建 ${restorePreview.aliasLinksToRestore.length} 个别名链接。`}
                        </Text>
                        {restorePreview.toRestore.length > 0 ? (
                          <Text size="xs">
                            {restorePreview.toRestore.map((i) => `${i.skillId}${i.cleanupOnly ? '（只清扫私有副本）' : ''}`).join('、')}
                          </Text>
                        ) : null}
                        {restorePreview.conflicts.length > 0 ? (
                          <Text size="xs">
                            {`冲突跳过 (${restorePreview.conflicts.length})：${restorePreview.conflicts.map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`).join('、')}`}
                          </Text>
                        ) : null}
                        <Row gap="xs" wrap>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy || restorePreview.toRestore.length === 0}
                            onPress={() => void confirmRestore()}
                          >
                            确认还原
                          </Button>
                          <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                            取消
                          </Button>
                        </Row>
                      </Stack>
                    </Callout>
                  ) : null}
                </Stack>
              </Collapsible>
            </Stack>
          </Card>
  )
}
