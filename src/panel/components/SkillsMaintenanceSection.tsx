// Maintenance preview, unsupported filesystem warning, and bundled discipline refresh callouts for Tab 4.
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
        <Callout tone={maintenance.reason ? 'danger' : 'warning'} title={`维护预览 · ${maintenance.displayName ?? maintenance.skillId}`}>
          <Stack gap="xs">
            <Text size="xs">
              {maintenance.reason ? describeSkillBlocker(maintenance.reason) : maintenance.mode === 'migrate'
                ? '仅更新 Vault 整树指纹。请确认全局对照包来自可信的独立副本。'
                : maintenance.mode === 'restore_original'
                  ? '将可信原副本无覆盖地移回原位，保留现有公开包和别名。'
                  : '退出未完成事务，保留现有公开包、别名及归属无法核验的内容。'}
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
            <Callout tone="warning" title="检测到不支持稳定 inode 的文件系统根目录">
              <Text size="xs">
                {`已标记为不支持（UNSUPPORTED_FILESYSTEM）：${inv.unsupportedRoots.map(r => r.label).join('、')}。相关写操作将安全拦截。`}
              </Text>
            </Callout>
          ) : null}

          {inv.disciplineSync?.needsRefresh || disciplineRefreshPreview ? (
            <Callout tone="warning" title="托管群聊纪律技能有新版待刷新">
              <Stack gap="xs">
                <Text size="xs">
                  {inv.disciplineSync
                    ? `内置 bots-group-context-discipline (${inv.disciplineSync.bundledSha256.slice(0, 10)}) 与当前 ${inv.disciplineSync.vaultNeedsUpdate ? 'Vault' : '已投影 Bot'} 存在版本差异${inv.disciplineSync.outdatedBotCount > 0 ? `（落后 Bot：${inv.disciplineSync.outdatedBotNames.join('、')}）` : ''}。`
                    : '准备刷新内置群聊纪律技能。'}
                </Text>
                {!disciplineRefreshPreview ? (
                  <Button size="xs" variant="outline" disabled={busy} onPress={() => void requestDisciplineRefreshPreview()}>
                    预览刷新纪律技能
                  </Button>
                ) : (
                  <Stack gap="xs">
                    <Text size="xs">
                      {`哈希变更：${disciplineRefreshPreview.oldSha256 ? disciplineRefreshPreview.oldSha256.slice(0, 12) : '无'} → ${disciplineRefreshPreview.newSha256.slice(0, 12)}；${disciplineRefreshPreview.vaultNeedsUpdate ? '将更新 Vault 包' : 'Vault 已最新'}；同步受影响 Bot (${disciplineRefreshPreview.affectedBots.length})：${disciplineRefreshPreview.affectedBots.map(b => b.botName).join('、') || '无'}。绝不修改 SOUL.md。`}
                    </Text>
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        disabled={busy || !disciplineRefreshPreview.previewToken}
                        onPress={() => void confirmDisciplineRefresh()}
                      >
                        确认刷新纪律技能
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
