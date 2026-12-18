// Tab 2 Usage Metrics RPC action.
import { plugin, set } from 'orca'
import { RPC_ACTIONS } from '../rpc-actions'
import { toErrorMessage } from './format'
import { guardStatusAtom, usageAtom, usageError, usageLoading } from './state'

let usageSeq = 0

export async function loadUsageMetrics(): Promise<void> {
  const seq = ++usageSeq
  set(usageLoading, true)
  set(usageError, null)
  try {
    const usage = await plugin.request(RPC_ACTIONS.METRICS_USAGE)
    if (seq !== usageSeq) return
    set(usageAtom, usage)
    set(guardStatusAtom, usage.contextHealth?.guardStatus ?? null)
  } catch (err) {
    if (seq !== usageSeq) return
    set(usageError, toErrorMessage(err))
  } finally {
    if (seq === usageSeq) {
      set(usageLoading, false)
    }
  }
}
