// Maintenance preview, unsupported filesystem warning, and bundled discipline refresh callouts (280px compact).
import { Button, Callout, Row, Stack, Text } from 'orca'
import type {
  DisciplineRefreshPreview,
  SkillGovernanceInventory,
  SkillMaintenancePreview
} from '../../protocol'
import { describeSkillBlocker } from '../format'
import {
  confirmDisciplineRefresh,
  confirmMaintenance,
  invalidatePendingSkillPreviews,
  requestDisciplineRefreshPreview
} from '../skills-actions'

export function renderMaintenancePreviewCallout(
  maintenance: SkillMaintenancePreview | null,
  busy: boolean
) {
  if (!maintenance) return null
  return (
    <Callout
      tone={maintenance.reason ? 'danger' : 'warning'}
      title={`维护预览 · ${maintenance.displayName ?? maintenance.skillId}`}
    >
      <Stack gap="xs">
        <Text size="xs">
          {maintenance.reason
            ? describeSkillBlocker(maintenance.reason)
            : maintenance.mode === 'migrate'
              ? '仅更新 Vault 整树指纹，请确认全局对照包可信。'
              : maintenance.mode === 'restore_original'
                ? '将可信原副本移回原位，保留现有公开包和别名。'
                : '退出未完成事务，保留现有公开包与别名。'}
        </Text>
        <Row gap="xs">
          <Button
            size="xs"
            disabled={busy || !maintenance.previewToken || maintenance.expiresAt === null}
            onPress={() => void confirmMaintenance()}
          >
            确认维护
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
            取消
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

export function renderInventoryNotices(
  inv: SkillGovernanceInventory,
  disciplineRefreshPreview: DisciplineRefreshPreview | null,
  busy: boolean
) {
  return (
    <>
      {inv.unsupportedRoots && inv.unsupportedRoots.length > 0 ? (
        <Callout tone="warning" title="不支持稳定 inode">
          <Text size="xs">
            {`已安全拦截写操作：${inv.unsupportedRoots.map((r) => r.label).join('、')}。`}
          </Text>
        </Callout>
      ) : null}

      {inv.disciplineSync?.needsRefresh || disciplineRefreshPreview ? (
        <Callout tone="warning" title="纪律技能待同步">
          <Stack gap="xs">
            <Text size="xs">
              {inv.disciplineSync
                ? `内置 ${inv.disciplineSync.bundledSha256.slice(0, 8)} 与 ${inv.disciplineSync.vaultNeedsUpdate ? 'Vault' : 'Bot'} 存在差异${inv.disciplineSync.outdatedBotCount > 0 ? `（${inv.disciplineSync.outdatedBotNames.join('、')}）` : ''}。`
                : '准备同步内置群聊纪律技能。'}
            </Text>
            {!disciplineRefreshPreview ? (
              <Button
                size="xs"
                variant="outline"
                tooltip="预览更新 Vault 与受影响 Bot 纪律技能"
                disabled={busy}
                onPress={() => void requestDisciplineRefreshPreview()}
              >
                同步纪律
              </Button>
            ) : (
              <Stack gap="xs">
                <Text size="xs">
                  {`哈希 ${disciplineRefreshPreview.oldSha256 ? disciplineRefreshPreview.oldSha256.slice(0, 8) : '无'}→${disciplineRefreshPreview.newSha256.slice(0, 8)} · ${disciplineRefreshPreview.vaultNeedsUpdate ? '更新Vault' : 'Vault最新'} · Bot(${disciplineRefreshPreview.affectedBots.length})：${disciplineRefreshPreview.affectedBots.map((b) => b.botName).join('、') || '无'}。绝不修改 SOUL.md。`}
                </Text>
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    disabled={busy || !disciplineRefreshPreview.previewToken}
                    onPress={() => void confirmDisciplineRefresh()}
                  >
                    确认同步
                  </Button>
                  <Button size="xs" variant="ghost" disabled={busy} onPress={invalidatePendingSkillPreviews}>
                    取消
                  </Button>
                </Row>
              </Stack>
            )}
          </Stack>
        </Callout>
      ) : null}
    </>
  )
}
