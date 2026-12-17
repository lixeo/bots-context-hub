// Tab 3 section: Compact global skill list, folded quick-filter & batch select, and Vault archive/restore.
import {
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Input,
  List,
  ListItem,
  read,
  Row,
  Select,
  set,
  Stack,
  Text
} from 'orca'
import type {
  SkillArchivePreview,
  SkillGovernanceInventory,
  SkillRestorePreview
} from '../../protocol'
import { describeSkillBlocker, formatNumber, SHORT_CATEGORY_LABELS } from '../format'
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
  isSectionOpen,
  selectedArchiveIds,
  setSectionOpen
} from '../state'
import { CompactSection } from './CompactUi'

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
  showInlineArchiveCta: boolean
}

export function renderSkillsGlobalSection(props: SkillsVaultSectionProps) {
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
    referencedSelectedInPreview,
    showInlineArchiveCta
  } = props

  return (
    <Stack gap="sm">
      <CompactSection
        title={`全局技能 (${visible.length}/${inv.globalCount})`}
        action={
          selectedIds.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onPress={() => selectArchiveGroup(selectedIds, false)}
            >
              清空
            </Button>
          ) : undefined
        }
      >
        <Select
          label="技能分类"
          labelHidden
          value={category}
          onChange={(val) => set(archiveCategory, val)}
          options={[
            { value: 'all', label: '全部分类' },
            { value: 'pstack-principle', label: 'pstack 原则' },
            { value: 'pstack-workflow', label: 'pstack 工作流' },
            { value: 'orca-bundled', label: 'Orca 官方' },
            { value: 'other', label: '纪律 / 自定义' }
          ]}
        />

        <Collapsible
          title={`筛选与批量 (${selectedIds.length})`}
          open={isSectionOpen('skills.quickFilter')}
          onChange={(next) => setSectionOpen('skills.quickFilter', next)}
        >
          <Stack gap="xs">
            <Input
              label="ID 或名称前缀"
              labelHidden
              placeholder="按 ID 或名称前缀过滤"
              type="search"
              value={read(archivePrefix)}
              onChange={(val) => set(archivePrefix, val)}
            />
            <Row gap="xs" wrap>
              {(['pstack-principle', 'pstack-workflow', 'orca-bundled'] as const).map((group) => {
                const ids = inv.globalSkills
                  .filter((s) => s.category === group && !getGlobalSkillReferences(inv, s).referenced)
                  .map((s) => s.skillId)
                const all = ids.length > 0 && ids.every((id) => selected.has(id))
                return (
                  <Button
                    key={group}
                    size="xs"
                    variant="outline"
                    disabled={busy || !ids.length}
                    onPress={() => selectArchiveGroup(ids, !all)}
                  >
                    {`${all ? '取消' : '全选'}${SHORT_CATEGORY_LABELS[group]}`}
                  </Button>
                )
              })}
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !visible.some((s) => !getGlobalSkillReferences(inv, s).referenced)}
                onPress={() =>
                  selectArchiveGroup(
                    visible.filter((s) => !getGlobalSkillReferences(inv, s).referenced).map((s) => s.skillId),
                    true
                  )
                }
              >
                全选当前
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || inv.globalCount === 0}
                onPress={() => applyArchiveQuickFilter(inv, 'low-freq-orca')}
              >
                低频官方
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy || inv.globalCount <= inv.healthyLimit}
                onPress={() => applyArchiveQuickFilter(inv, 'excess')}
              >
                超额非核心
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
            <Text size="xs" muted>
              {`预计剩余 ${inv.globalCount - selected.size} · 隐藏已选 ${hiddenCount} · 省 ~${formatNumber(savings)} tok`}
            </Text>
          </Stack>
        </Collapsible>

        {inv.globalSkills.length === 0 ? (
          <EmptyState icon="file-text" title="全局技能为空" description={inv.paths.globalSkillsLabel} />
        ) : visible.length === 0 ? (
          <Text size="xs" muted>无匹配技能</Text>
        ) : (
          <List label="全局技能列表">
            {visible.map((skill) => {
              const isSelected = selectedIds.includes(skill.skillId)
              const refs = getGlobalSkillReferences(inv, skill)
              return (
                <ListItem
                  key={skill.skillId}
                  icon="file-text"
                  title={skill.skillId}
                  current={isSelected}
                  onPress={() => selectArchiveGroup([skill.skillId], !isSelected)}
                >
                  <Badge tone={isSelected ? 'accent' : refs.referenced ? 'warning' : 'neutral'}>
                    {isSelected
                      ? refs.referenced
                        ? '已选!'
                        : '已选'
                      : refs.referenced
                        ? '受引用'
                        : SHORT_CATEGORY_LABELS[skill.category]}
                  </Badge>
                </ListItem>
              )
            })}
          </List>
        )}

        {showInlineArchiveCta && selectedIds.length > 0 ? (
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" muted>{`已选 ${selectedIds.length} 项`}</Text>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onPress={() => void requestArchivePreview()}
            >
              预览归档
            </Button>
          </Row>
        ) : null}
      </CompactSection>

      {archivePreview ? (
        <Callout tone="warning" title={`归档预览 (${archivePreview.toArchive.length})`}>
          <Stack gap="xs">
            <Text size="xs">
              {`迁入 Vault ${archivePreview.archivableCount} 项 · 剩余 ${Math.max(0, inv.globalCount - archivePreview.archivableCount)} 项 · 冲突 ${archivePreview.conflicts.length} · 省 ~${formatNumber(archivePreview.estimatedSavedTokens)} tok`}
            </Text>
            {archivePreview.toArchive.length > 0 ? (
              <Text size="xs">
                {archivePreview.toArchive
                  .map((i) => `${i.skillId}${i.cleanupOnly ? '（清扫副本）' : ''}`)
                  .join('、')}
              </Text>
            ) : null}
            {referencedSelectedInPreview.length > 0 ? (
              <Text size="xs">
                {`引用保护：${referencedSelectedInPreview.join('、')} 仍被 Bot/Profile 引用。`}
              </Text>
            ) : null}
            {archivePreview.conflicts.length > 0 ? (
              <Text size="xs">
                {`冲突 (${archivePreview.conflicts.length})：${archivePreview.conflicts
                  .map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`)
                  .join('、')}`}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                size="xs"
                disabled={busy || archivePreview.toArchive.length === 0}
                onPress={() => void confirmArchive()}
              >
                确认归档
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                取消
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Stack>
  )
}

export function renderSkillsVaultCollapsible(
  inv: SkillGovernanceInventory,
  busy: boolean,
  restorePreview: SkillRestorePreview | null
) {
  const vaultListTriggerKey = restorePreview ? `restore:${restorePreview.previewToken}` : ''
  return (
    <Collapsible
      title={`Vault 已归档 (${inv.vaultCount})`}
      open={isSectionOpen('skills.vaultList', vaultListTriggerKey)}
      onChange={(next) => setSectionOpen('skills.vaultList', next, vaultListTriggerKey)}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs">
          <Text size="xs" muted>
            {inv.vaultCount > 0 ? `共 ${inv.vaultCount} 项，MCP 可按需读取` : '暂无归档'}
          </Text>
          <Button
            size="xs"
            variant="outline"
            tooltip="预览全量还原 Vault 技能到全局目录"
            disabled={busy || inv.vaultCount === 0}
            onPress={() => void requestRestorePreview('all')}
          >
            全量还原
          </Button>
        </Row>

        {inv.vaultSkills.length > 0 ? (
          <List label="Vault 归档技能列表">
            {inv.vaultSkills.map((skill) => (
              <ListItem
                key={skill.skillId}
                icon="file-text"
                title={skill.skillId}
                description={`${SHORT_CATEGORY_LABELS[skill.category]} · ~${skill.estimatedMetadataTokens} tok`}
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
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onPress={() => void requestMaintenancePreview({ kind: 'migration', skillId: skill.skillId })}
                  >
                    指纹迁移
                  </Button>
                ) : null}
              </ListItem>
            ))}
          </List>
        ) : null}

        {restorePreview ? (
          <Callout tone="warning" title={`还原预览 (${restorePreview.toRestore.length})`}>
            <Stack gap="xs">
              <Text size="xs">
                {`还原 ${restorePreview.toRestore.filter((i) => !i.cleanupOnly).length} 项 · 重建别名 ${restorePreview.aliasLinksToRestore.length} 个。`}
              </Text>
              {restorePreview.toRestore.length > 0 ? (
                <Text size="xs">
                  {restorePreview.toRestore
                    .map((i) => `${i.skillId}${i.cleanupOnly ? '（清扫副本）' : ''}`)
                    .join('、')}
                </Text>
              ) : null}
              {restorePreview.conflicts.length > 0 ? (
                <Text size="xs">
                  {`冲突 (${restorePreview.conflicts.length})：${restorePreview.conflicts
                    .map((c) => `${c.skillId}（${describeSkillBlocker(c.reason)}）`)
                    .join('、')}`}
                </Text>
              ) : null}
              <Row gap="xs" wrap>
                <Button
                  size="xs"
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
  )
}
