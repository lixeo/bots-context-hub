// Tab 2 Context Guard RPC actions (policy preset switch + PostToolUse hook preview/apply/cancel).
import { plugin, read, set } from 'orca'
import type { ContextGuardPreset } from '../protocol'
import { RPC_ACTIONS } from '../rpc-actions'
import { toErrorMessage } from './format'
import {
  guardBusy,
  guardError,
  guardNotice,
  guardPreviewSeqAtom,
  guardStatusAtom,
  pendingGuardHookPreview,
  revokePreview,
  usageAtom
} from './state'
import { loadUsageMetrics } from './usage-actions'

export async function setGuardPreset(preset: ContextGuardPreset): Promise<void> {
  if (read(guardBusy)) return
  set(guardBusy, true)
  set(guardError, null)
  set(guardNotice, null)
  try {
    const status = await plugin.request(RPC_ACTIONS.GUARD_SET_POLICY, { preset })
    set(guardStatusAtom, status)
    const curUsage = read(usageAtom)
    if (curUsage?.contextHealth) {
      set(usageAtom, {
        ...curUsage,
        contextHealth: {
          ...curUsage.contextHealth,
          guardStatus: status
        }
      })
    }
    const label = preset === 'balanced' ? '均衡' : preset === 'aggressive' ? '强力' : '关闭'
    set(guardNotice, { message: `护栏档位已切换为「${label}」（新会话生效）。`, tone: 'success' })
  } catch (err) {
    set(guardError, toErrorMessage(err))
  } finally {
    set(guardBusy, false)
  }
}

export async function previewGuardHook(action: 'install' | 'uninstall'): Promise<void> {
  if (read(guardBusy)) return
  const prev = read(pendingGuardHookPreview)
  if (prev?.planToken) revokePreview(prev.planToken)
  set(guardBusy, true)
  set(guardError, null)
  set(guardNotice, null)
  try {
    const preview = await plugin.request(RPC_ACTIONS.GUARD_PREVIEW_HOOK, { action })
    set(pendingGuardHookPreview, preview)
    set(guardPreviewSeqAtom, read(guardPreviewSeqAtom) + 1)
  } catch (err) {
    set(pendingGuardHookPreview, null)
    set(guardError, toErrorMessage(err))
  } finally {
    set(guardBusy, false)
  }
}

export function cancelGuardHookPreview(): void {
  const prev = read(pendingGuardHookPreview)
  if (prev?.planToken) revokePreview(prev.planToken)
  set(pendingGuardHookPreview, null)
}

export async function applyGuardHook(): Promise<void> {
  const preview = read(pendingGuardHookPreview)
  if (!preview?.planToken || read(guardBusy)) return
  set(guardBusy, true)
  set(guardError, null)
  set(guardNotice, null)
  try {
    const result = await plugin.request(RPC_ACTIONS.GUARD_APPLY_HOOK, { planToken: preview.planToken })
    set(pendingGuardHookPreview, null)
    set(guardNotice, { message: result.message, tone: 'success' })
    const status = await plugin.request(RPC_ACTIONS.GUARD_STATUS)
    set(guardStatusAtom, status)
    void loadUsageMetrics()
  } catch (err) {
    // Worker consumes activeGuardPlan on apply attempt; always clear stale preview so UI never keeps a dead Confirm button.
    set(pendingGuardHookPreview, null)
    set(guardError, toErrorMessage(err))
  } finally {
    set(guardBusy, false)
  }
}
