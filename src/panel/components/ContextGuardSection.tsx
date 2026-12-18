// Compact 280px Context Guard control block for Tab 2 (0 Cards, short badges/buttons, triggerKey preview).
import { Badge, Box, Button, Callout, Collapsible, read, Row, Stack, Text } from 'orca'
import type { ContextGuardPreset, ContextGuardStatus } from '../../protocol'
import { applyGuardHook, cancelGuardHookPreview, previewGuardHook, setGuardPreset } from '../guard-actions'
import {
  guardBusy,
  guardError,
  guardNotice,
  guardPreviewSeqAtom,
  isSectionOpen,
  pendingGuardHookPreview,
  setSectionOpen
} from '../state'
import { CompactRow, CompactSection } from './CompactUi'

const PRESET_OPTIONS: ReadonlyArray<{ id: ContextGuardPreset; label: string }> = [
  { id: 'balanced', label: '均衡' },
  { id: 'aggressive', label: '强力' },
  { id: 'off', label: '关闭' }
]

function presetBadgeLabel(preset: ContextGuardPreset): string {
  if (preset === 'balanced') return '均衡'
  if (preset === 'aggressive') return '强力'
  return '已关'
}

function presetBadgeTone(preset: ContextGuardPreset): 'success' | 'warning' | 'neutral' {
  if (preset === 'balanced') return 'success'
  if (preset === 'aggressive') return 'warning'
  return 'neutral'
}

function formatBytesCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export interface ContextGuardSectionProps {
  status: ContextGuardStatus
}

export function ContextGuardSection({ status }: ContextGuardSectionProps) {
  const busy = read(guardBusy)
  const err = read(guardError)
  const notice = read(guardNotice)
  const preview = read(pendingGuardHookPreview)
  const previewSeq = read(guardPreviewSeqAtom)

  const preset = status.policy.preset
  const hookInstalled = status.hook.installed
  const hookNeedsUpdate =
    hookInstalled && (!status.hook.scriptUpToDate || status.hook.commandUpToDate === false)
  const previewTriggerKey = preview ? `${preview.action}:${previewSeq}` : ''

  return (
    <CompactSection
      title="上下文护栏"
      badge={<Badge tone={presetBadgeTone(preset)}>{presetBadgeLabel(preset)}</Badge>}
    >
      <Stack gap="xs">
        <Row gap="xs" align="center">
          {PRESET_OPTIONS.map((opt) => (
            <Button
              key={opt.id}
              size="xs"
              variant={preset === opt.id ? undefined : 'outline'}
              disabled={busy || preset === opt.id}
              onPress={() => void setGuardPreset(opt.id)}
            >
              {opt.label}
            </Button>
          ))}
        </Row>

        <CompactRow
          title="Bash 裁剪钩子"
          right={
            <>
              <Badge tone={hookInstalled ? (hookNeedsUpdate ? 'warning' : 'success') : 'neutral'}>
                {hookInstalled ? (hookNeedsUpdate ? '待更新' : '已装') : '未装'}
              </Badge>
              {hookInstalled ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onPress={() => void previewGuardHook(hookNeedsUpdate ? 'install' : 'uninstall')}
                >
                  {hookNeedsUpdate ? '更新' : '卸钩子'}
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onPress={() => void previewGuardHook('install')}
                >
                  装钩子
                </Button>
              )}
            </>
          }
        />

        {status.toolLogs.fileCount > 0 ? (
          <Text size="xs" muted truncate>
            {`外置日志 ${status.toolLogs.fileCount} 份 · ${formatBytesCompact(status.toolLogs.totalBytes)}`}
          </Text>
        ) : null}

        {err ? (
          <Callout tone="danger" title="护栏操作失败">
            <Text size="xs">{err}</Text>
          </Callout>
        ) : null}

        {notice ? (
          <Callout tone={notice.tone} title="护栏已更新">
            <Text size="xs">{notice.message}</Text>
          </Callout>
        ) : null}

        {preview ? (
          <Collapsible
            title={preview.action === 'install' ? '安装预览' : '卸载预览'}
            open={isSectionOpen('metrics.guardPreview', previewTriggerKey)}
            onChange={(next) => setSectionOpen('metrics.guardPreview', next, previewTriggerKey)}
          >
            <Box padding="xs" radius="sm" background="muted" gap="xs">
              {preview.warning ? (
                <Callout tone="warning" title="无法继续">
                  <Text size="xs">{preview.warning}</Text>
                </Callout>
              ) : preview.alreadyInTargetState ? (
                <Text size="xs" muted>
                  {preview.action === 'install' ? '裁剪钩子已是最新安装状态。' : '未检测到已安装的裁剪钩子。'}
                </Text>
              ) : (
                <Stack gap="xs">
                  {preview.changes.map((line, idx) => (
                    <Text key={`chg-${idx}`} size="xs">{`• ${line}`}</Text>
                  ))}
                  {preview.preservedHookEvents.length > 0 ? (
                    <Text size="xs" muted>{`保留事件：${preview.preservedHookEvents.join(', ')}`}</Text>
                  ) : null}
                  {preview.willCreateBackup ? (
                    <Text size="xs" muted>将先创建 0600 时间戳备份再原子合并。</Text>
                  ) : null}
                </Stack>
              )}
              <Row gap="xs">
                {preview.planToken ? (
                  <Button
                    size="xs"
                    disabled={busy}
                    onPress={() => void applyGuardHook()}
                  >
                    确认
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onPress={() => cancelGuardHookPreview()}
                >
                  取消
                </Button>
              </Row>
            </Box>
          </Collapsible>
        ) : null}
      </Stack>
    </CompactSection>
  )
}
