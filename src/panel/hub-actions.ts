// Tab 1 Hub Overview & Entry Detail RPC actions and pagination handlers.
import { plugin, read, set } from 'orca'
import type { HubEntryDetail, HubOverview } from '../protocol'
import { RPC_ACTIONS } from '../rpc-actions'
import { toErrorMessage } from './format'
import {
  ALL_SCOPES_VALUE,
  decodeScopeOption,
  detailAtom,
  detailError,
  detailLoading,
  encodeScopeOption,
  entriesOffsetAtom,
  ENTRIES_PAGE_SIZE,
  entryOffsetStack,
  entrySelectSeqAtom,
  handleBoxOpen,
  hubError,
  hubLoading,
  overviewAtom,
  pageHistory,
  PREVIEW_PAGE_CHARS,
  selectedHandle,
  selectedScopeOption,
  selectedSection
} from './state'

let overviewSeq = 0
let detailSeq = 0

export async function loadEntryDetail(
  handle: string,
  sectionKey: string,
  offset: number,
  expectedScopeOption: string
): Promise<void> {
  const seq = ++detailSeq
  set(detailLoading, true)
  set(detailError, null)
  try {
    const input: { handle: string; section?: number; offset: number; max_chars: number } = {
      handle,
      offset,
      max_chars: PREVIEW_PAGE_CHARS
    }
    if (sectionKey !== 'all') {
      input.section = Number(sectionKey)
    }
    const detail = await plugin.request(RPC_ACTIONS.HUB_ENTRY_DETAIL, input)
    if (
      seq !== detailSeq ||
      read(selectedScopeOption) !== expectedScopeOption ||
      read(selectedHandle) !== handle ||
      read(selectedSection) !== sectionKey
    ) {
      return
    }
    if (detail.section_fallback) {
      set(selectedSection, 'all')
      set(pageHistory, [0])
    }
    set(detailAtom, detail)
  } catch (err) {
    if (seq !== detailSeq || read(selectedHandle) !== handle) return
    set(detailAtom, null)
    set(handleBoxOpen, false)
    set(detailError, `读取条目详情失败: ${toErrorMessage(err)}`)
  } finally {
    if (seq === detailSeq) {
      set(detailLoading, false)
    }
  }
}

export async function loadHubOverview(scopeOptionValue: string, entriesOffset = 0): Promise<void> {
  const seq = ++overviewSeq
  detailSeq += 1
  set(hubLoading, true)
  set(hubError, null)
  set(detailError, null)
  set(detailLoading, false)
  set(handleBoxOpen, false)
  set(entriesOffsetAtom, entriesOffset)

  const scopeName = decodeScopeOption(scopeOptionValue)
  try {
    const reqInput: { scope?: string; offset: number; limit: number } = {
      offset: entriesOffset,
      limit: ENTRIES_PAGE_SIZE
    }
    if (scopeName !== null) {
      reqInput.scope = scopeName
    }
    const overview = await plugin.request(RPC_ACTIONS.HUB_OVERVIEW, reqInput)
    if (seq !== overviewSeq || read(selectedScopeOption) !== scopeOptionValue) return

    // If persisted scope disappeared from DB, automatically fall back to ALL and immediately re-query.
    if (scopeName !== null && !overview.scopes.includes(scopeName)) {
      set(selectedScopeOption, ALL_SCOPES_VALUE)
      set(entryOffsetStack, [0])
      set(selectedHandle, null)
      set(entrySelectSeqAtom, 0)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
      set(overviewAtom, null)
      void loadHubOverview(ALL_SCOPES_VALUE, 0)
      return
    }

    set(overviewAtom, overview)

    const currentHandle = read(selectedHandle)
    if (currentHandle && overview.entries.some((e) => e.handle === currentHandle)) {
      const hist = read(pageHistory)
      const currentOffset = hist[hist.length - 1] ?? 0
      await loadEntryDetail(currentHandle, read(selectedSection), currentOffset, scopeOptionValue)
    } else if (overview.entries.length > 0) {
      const firstHandle = overview.entries[0].handle
      set(selectedHandle, firstHandle)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
      await loadEntryDetail(firstHandle, 'all', 0, scopeOptionValue)
    } else {
      set(selectedHandle, null)
      set(entrySelectSeqAtom, 0)
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
    }
  } catch (err) {
    if (seq !== overviewSeq) return
    set(overviewAtom, null)
    set(selectedHandle, null)
    set(entrySelectSeqAtom, 0)
    set(detailAtom, null)
    set(handleBoxOpen, false)
    set(hubError, toErrorMessage(err))
  } finally {
    if (seq === overviewSeq) {
      set(hubLoading, false)
    }
  }
}

export function handleScopeChange(nextScopeOption: string): void {
  set(selectedScopeOption, nextScopeOption)
  set(entriesOffsetAtom, 0)
  set(entryOffsetStack, [0])
  set(overviewAtom, null)
  set(selectedHandle, null)
  set(entrySelectSeqAtom, 0)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(nextScopeOption, 0)
}

export function handleEntriesNextPage(overview: HubOverview): void {
  const nextOffset = overview.entriesNextOffset ?? overview.entriesOffset + overview.entries.length
  if (nextOffset <= overview.entriesOffset) return
  const stack = read(entryOffsetStack)
  set(entryOffsetStack, [...stack, nextOffset])
  set(selectedHandle, null)
  set(entrySelectSeqAtom, 0)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), nextOffset)
}

export function handleEntriesPrevPage(): void {
  const stack = read(entryOffsetStack)
  const nextStack = stack.length > 1 ? stack.slice(0, -1) : [0]
  const prevOffset = nextStack[nextStack.length - 1] ?? 0
  set(entryOffsetStack, nextStack)
  set(selectedHandle, null)
  set(entrySelectSeqAtom, 0)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), prevOffset)
}

export function handleSelectEntry(handle: string): void {
  set(selectedHandle, handle)
  set(entrySelectSeqAtom, read(entrySelectSeqAtom) + 1)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadEntryDetail(handle, 'all', 0, read(selectedScopeOption))
}

export function handleSelectSection(value: string): void {
  set(selectedSection, value)
  set(pageHistory, [0])
  const handle = read(selectedHandle)
  if (handle) {
    void loadEntryDetail(handle, value, 0, read(selectedScopeOption))
  }
}

export function handleNextPage(detail: HubEntryDetail): void {
  if (detail.next_offset === null) return
  const nextOffset = detail.next_offset
  const hist = read(pageHistory)
  set(pageHistory, [...hist, nextOffset])
  void loadEntryDetail(detail.handle, read(selectedSection), nextOffset, read(selectedScopeOption))
}

export function handlePrevPage(detail: HubEntryDetail): void {
  const hist = read(pageHistory)
  if (hist.length <= 1) return
  const nextHist = hist.slice(0, -1)
  const prevOffset = nextHist[nextHist.length - 1] ?? 0
  set(pageHistory, nextHist)
  void loadEntryDetail(detail.handle, read(selectedSection), prevOffset, read(selectedScopeOption))
}
