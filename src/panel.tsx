// Bots Context Hub sidebar panel (Orca components UI, zero build step).
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  ComplianceAudit,
  HubEntryDetail,
  HubOverview,
  HubSsot,
  ProviderUsageSummary,
  UsageMetrics
} from './protocol'

const ALL_SCOPES_VALUE = 'all'
const SCOPE_PREFIX = 'scope:'
const ENTRIES_PAGE_SIZE = 50
const PREVIEW_PAGE_CHARS = 2400

function encodeScopeOption(scopeName: string | null): string {
  return scopeName === null ? ALL_SCOPES_VALUE : `${SCOPE_PREFIX}${scopeName}`
}

function decodeScopeOption(optionValue: string): string | null {
  if (optionValue === ALL_SCOPES_VALUE) return null
  if (optionValue.startsWith(SCOPE_PREFIX)) return optionValue.slice(SCOPE_PREFIX.length)
  return optionValue
}

const activeTab = atom<string>('activeTab', 'hub', { persist: 'plugin' })
const selectedScopeOption = atom<string>('selectedScope', ALL_SCOPES_VALUE, {
  persist: 'plugin',
  version: 2,
  migrate(stored) {
    // Map legacy '__all__' to ALL, safely fall back ambiguous v1 values ('all' or 'scope:*')
    // to ALL so upgrades never silently switch to a wrong named scope, and encode unambiguous names.
    if (
      typeof stored !== 'string' ||
      stored.length === 0 ||
      stored === '__all__' ||
      stored === ALL_SCOPES_VALUE ||
      stored.startsWith(SCOPE_PREFIX)
    ) {
      return ALL_SCOPES_VALUE
    }
    return `${SCOPE_PREFIX}${stored}`
  }
})
const entriesOffsetAtom = atom<number>(0)
const entryOffsetStack = atom<number[]>([0])
const selectedHandle = atom<string | null>(null)
const selectedSection = atom<string>('all')
const pageHistory = atom<number[]>([0])
const handleBoxOpen = atom<boolean>(false)
const selectedBotForCmd = atom<string>('')

// Independent per-tab loading and error states (fault isolation).
const hubLoading = atom<boolean>(true)
const detailLoading = atom<boolean>(false)
const hubError = atom<string | null>(null)
const detailError = atom<string | null>(null)

const usageLoading = atom<boolean>(true)
const usageError = atom<string | null>(null)

const complianceLoading = atom<boolean>(true)
const complianceError = atom<string | null>(null)

const overviewAtom = atom<HubOverview | null>(null)
const detailAtom = atom<HubEntryDetail | null>(null)
const usageAtom = atom<UsageMetrics | null>(null)
const complianceAtom = atom<ComplianceAudit | null>(null)

// Monotonic request sequence counters to discard stale out-of-order async responses.
let overviewSeq = 0
let detailSeq = 0
let usageSeq = 0
let complianceSeq = 0

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return 'N/A'
  return `${(ratio * 100).toFixed(1)}%`
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  return String(err)
}

async function loadEntryDetail(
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
    const detail = await plugin.request('hub.entryDetail', input)
    if (
      seq !== detailSeq ||
      read(selectedScopeOption) !== expectedScopeOption ||
      read(selectedHandle) !== handle ||
      read(selectedSection) !== sectionKey
    ) {
      return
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

async function loadHubOverview(scopeOptionValue: string, entriesOffset = 0): Promise<void> {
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
    const overview = await plugin.request('hub.overview', reqInput)
    if (seq !== overviewSeq || read(selectedScopeOption) !== scopeOptionValue) return

    // If persisted scope disappeared from DB, automatically fall back to ALL and immediately re-query.
    if (scopeName !== null && !overview.scopes.includes(scopeName)) {
      set(selectedScopeOption, ALL_SCOPES_VALUE)
      set(entryOffsetStack, [0])
      set(selectedHandle, null)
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
      set(selectedSection, 'all')
      set(pageHistory, [0])
      set(detailAtom, null)
    }
  } catch (err) {
    if (seq !== overviewSeq) return
    set(overviewAtom, null)
    set(selectedHandle, null)
    set(detailAtom, null)
    set(handleBoxOpen, false)
    set(hubError, toErrorMessage(err))
  } finally {
    if (seq === overviewSeq) {
      set(hubLoading, false)
    }
  }
}

async function loadUsageMetrics(): Promise<void> {
  const seq = ++usageSeq
  set(usageLoading, true)
  set(usageError, null)
  try {
    const usage = await plugin.request('metrics.usage')
    if (seq !== usageSeq) return
    set(usageAtom, usage)
  } catch (err) {
    if (seq !== usageSeq) return
    set(usageError, toErrorMessage(err))
  } finally {
    if (seq === usageSeq) {
      set(usageLoading, false)
    }
  }
}

async function loadComplianceAudit(): Promise<void> {
  const seq = ++complianceSeq
  set(complianceLoading, true)
  set(complianceError, null)
  try {
    const compliance = await plugin.request('compliance.audit')
    if (seq !== complianceSeq) return
    set(complianceAtom, compliance)
    const selectableBots = compliance.activeBotCheckAvailable
      ? compliance.bots.filter((b) => b.activeInOrca && Boolean(b.registerCommand))
      : []
    if (selectableBots.length > 0) {
      const cur = read(selectedBotForCmd)
      if (!cur || !selectableBots.some((b) => b.botName === cur)) {
        set(selectedBotForCmd, selectableBots[0].botName)
      }
    } else {
      set(selectedBotForCmd, '')
    }
  } catch (err) {
    if (seq !== complianceSeq) return
    set(complianceError, toErrorMessage(err))
  } finally {
    if (seq === complianceSeq) {
      set(complianceLoading, false)
    }
  }
}

function refreshAll(): void {
  void loadHubOverview(read(selectedScopeOption), read(entriesOffsetAtom))
  void loadUsageMetrics()
  void loadComplianceAudit()
}

function handleScopeChange(nextScopeOption: string): void {
  set(selectedScopeOption, nextScopeOption)
  set(entriesOffsetAtom, 0)
  set(entryOffsetStack, [0])
  set(overviewAtom, null)
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(nextScopeOption, 0)
}

function handleEntriesNextPage(overview: HubOverview): void {
  const nextOffset = overview.entriesNextOffset ?? overview.entriesOffset + overview.entries.length
  if (nextOffset <= overview.entriesOffset) return
  const stack = read(entryOffsetStack)
  set(entryOffsetStack, [...stack, nextOffset])
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), nextOffset)
}

function handleEntriesPrevPage(): void {
  const stack = read(entryOffsetStack)
  const nextStack = stack.length > 1 ? stack.slice(0, -1) : [0]
  const prevOffset = nextStack[nextStack.length - 1] ?? 0
  set(entryOffsetStack, nextStack)
  set(selectedHandle, null)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadHubOverview(read(selectedScopeOption), prevOffset)
}

function handleSelectEntry(handle: string): void {
  set(selectedHandle, handle)
  set(selectedSection, 'all')
  set(pageHistory, [0])
  set(handleBoxOpen, false)
  set(detailAtom, null)
  set(detailError, null)
  void loadEntryDetail(handle, 'all', 0, read(selectedScopeOption))
}

function handleSelectSection(value: string): void {
  set(selectedSection, value)
  set(pageHistory, [0])
  const handle = read(selectedHandle)
  if (handle) {
    void loadEntryDetail(handle, value, 0, read(selectedScopeOption))
  }
}

function handleNextPage(detail: HubEntryDetail): void {
  if (detail.next_offset === null) return
  const nextOffset = detail.next_offset
  const hist = read(pageHistory)
  set(pageHistory, [...hist, nextOffset])
  void loadEntryDetail(detail.handle, read(selectedSection), nextOffset, read(selectedScopeOption))
}

function handlePrevPage(detail: HubEntryDetail): void {
  const hist = read(pageHistory)
  if (hist.length <= 1) return
  const nextHist = hist.slice(0, -1)
  const prevOffset = nextHist[nextHist.length - 1] ?? 0
  set(pageHistory, nextHist)
  void loadEntryDetail(detail.handle, read(selectedSection), prevOffset, read(selectedScopeOption))
}

export function setup(_ctx: PanelContext): void {
  refreshAll()
}

function renderSsotCard(ssot: HubSsot | undefined, scopeLabel: string) {
  if (!ssot || !ssot.exists) {
    return (
      <Card title={`SSOT 真理单 · ${scopeLabel}`} description="当前 Scope 尚未初始化 SSOT">
        <Text muted size="xs">
          可通过 MCP 工具 ctx_ssot_patch 写入目标、决策、约束与待决问题。
        </Text>
      </Card>
    )
  }

  return (
    <Card title={`SSOT 真理单 · ${ssot.scope}`} description={`版本 v${ssot.version}`}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Badge tone="accent">{`v${ssot.version}`}</Badge>
          {ssot.updated_at > 0 ? <RelativeTime at={ssot.updated_at} muted /> : null}
        </Row>
        <Text weight="semibold" size="sm">
          {`目标：${ssot.goal || '（未设置）'}`}
        </Text>
        <Collapsible title={`已锁定决策 (${ssot.decisions.length})`} defaultOpen>
          {ssot.decisions.length === 0 ? (
            <Text muted size="xs">
              暂无决策记录
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.decisions.map((item, idx) => (
                <Text key={`d-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
        <Collapsible title={`约束与红线 (${ssot.constraints.length})`}>
          {ssot.constraints.length === 0 ? (
            <Text muted size="xs">
              暂无约束记录
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.constraints.map((item, idx) => (
                <Text key={`c-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
        <Collapsible title={`待决问题 (${ssot.open_questions.length})`}>
          {ssot.open_questions.length === 0 ? (
            <Text muted size="xs">
              暂无待决问题
            </Text>
          ) : (
            <Stack gap="xs">
              {ssot.open_questions.map((item, idx) => (
                <Text key={`q-${idx}`} size="xs">
                  {`• ${item}`}
                </Text>
              ))}
            </Stack>
          )}
        </Collapsible>
      </Stack>
    </Card>
  )
}

function renderHubTab() {
  const isLoading = read(hubLoading)
  const err = read(hubError)
  const detErr = read(detailError)
  const overview = read(overviewAtom)
  const detail = read(detailAtom)
  const scopeOpt = read(selectedScopeOption)
  const scopeName = decodeScopeOption(scopeOpt)
  const currentHandle = read(selectedHandle)
  const showHandleBox = read(handleBoxOpen)
  const isDetailLoading = read(detailLoading)
  const sectionVal = read(selectedSection)
  const hist = read(pageHistory)
  const entryHist = read(entryOffsetStack)

  const validOverview =
    overview &&
    ((scopeName === null && overview.scopeFilter === null) ||
      overview.scopeFilter === scopeName)
      ? overview
      : null

  const validDetail =
    detail &&
    detail.handle === currentHandle &&
    (scopeName === null || detail.scope === scopeName)
      ? detail
      : null

  const showEntriesPagination = Boolean(
    validOverview && (validOverview.entriesHasMore || validOverview.entriesOffset > 0 || entryHist.length > 1)
  )

  const curEntriesOffset = read(entriesOffsetAtom)
  const canStepBackOnError = curEntriesOffset > 0 || entryHist.length > 1

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="上下文加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Row gap="xs" wrap>
              <Button size="xs" variant="outline" onPress={() => void loadHubOverview(scopeOpt, curEntriesOffset)}>
                重试
              </Button>
              {canStepBackOnError ? (
                <Button size="xs" variant="ghost" onPress={handleEntriesPrevPage}>
                  上一批
                </Button>
              ) : null}
              {canStepBackOnError ? (
                <Button size="xs" variant="ghost" onPress={() => handleScopeChange(scopeOpt)}>
                  回到首批
                </Button>
              ) : null}
              {scopeName !== null ? (
                <Button size="xs" variant="ghost" onPress={() => handleScopeChange(ALL_SCOPES_VALUE)}>
                  切回全部
                </Button>
              ) : null}
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !validOverview ? (
        <Row gap="sm" align="center">
          <Spinner label="正在加载 Context Hub 数据" />
          <Text muted size="sm">
            正在读取只读快照...
          </Text>
        </Row>
      ) : !validOverview ? (
        <EmptyState icon="database" title="暂无上下文数据" description="点击刷新重新加载 SQLite 与 Phase 1 文档。" />
      ) : (
        <Stack gap="md">
          <Card
            title="存储总览"
            description={validOverview.dbExists ? 'SQLite WAL 已就绪' : '数据库尚未初始化（首次 ctx_put 自动创建）'}
          >
            <KeyValue
              label="Context Hub 指标"
              items={[
                { label: '已入库条目', value: String(validOverview.totalEntries) },
                { label: '累计字符数', value: formatNumber(validOverview.totalChars) },
                { label: '预估指针节省', value: `${formatNumber(validOverview.estimatedSavedChars)} chars` },
                { label: 'Phase 1 文件', value: String(validOverview.phase1Files.length) }
              ]}
            />
          </Card>

          {validOverview.scopes.length > 0 ? (
            <Select
              label="Scope 切换"
              value={encodeScopeOption(scopeName)}
              options={[
                { value: ALL_SCOPES_VALUE, label: `全部 Scope (${validOverview.scopes.length})` },
                ...validOverview.scopes.map((s) => ({ value: encodeScopeOption(s), label: s }))
              ]}
              onChange={handleScopeChange}
            />
          ) : null}

          {renderSsotCard(
            (scopeName === null ? validOverview.scopes[0] : scopeName)
              ? validOverview.ssots.find(
                  (s) => s.scope === (scopeName === null ? validOverview.scopes[0] : scopeName)
                )
              : undefined,
            (scopeName === null ? validOverview.scopes[0] : scopeName) ?? 'default'
          )}

          <Card
            title={`ctx:// 条目清单 (${validOverview.entries.length} / ${validOverview.totalEntries})`}
            description="点击条目查看章节目录与分页预览"
          >
            {validOverview.entries.length === 0 ? (
              <Stack gap="sm">
                <EmptyState
                  icon="file-text"
                  title="暂无已入库条目"
                  description="使用 MCP 工具 ctx_put 写入文档后将在此展示。"
                />
                {validOverview.entriesOffset > 0 || entryHist.length > 1 ? (
                  <Button size="xs" variant="outline" onPress={handleEntriesPrevPage}>
                    上一批
                  </Button>
                ) : null}
              </Stack>
            ) : (
              <Stack gap="sm">
                <List label="ctx 条目列表">
                  {validOverview.entries.map((entry) => (
                    <ListItem
                      key={entry.handle}
                      icon="file-text"
                      title={entry.title}
                      description={`${entry.handle} · ${formatNumber(entry.char_count)} chars · ${entry.section_count} 节`}
                      current={entry.handle === currentHandle}
                      onPress={() => handleSelectEntry(entry.handle)}
                    />
                  ))}
                </List>

                {showEntriesPagination ? (
                  <Row gap="xs" justify="between" align="center">
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={validOverview.entriesOffset <= 0 && entryHist.length <= 1}
                      onPress={handleEntriesPrevPage}
                    >
                      上一批
                    </Button>
                    <Text muted size="xs">
                      {`第 ${validOverview.entriesOffset + 1}..${validOverview.entriesOffset + validOverview.entries.length} / ${validOverview.totalEntries} 条`}
                    </Text>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!validOverview.entriesHasMore}
                      onPress={() => handleEntriesNextPage(validOverview)}
                    >
                      下一批
                    </Button>
                  </Row>
                ) : null}
              </Stack>
            )}
          </Card>

          {detErr ? (
            <Callout tone="danger" title="条目详情加载失败">
              <Text size="xs">{detErr}</Text>
            </Callout>
          ) : null}

          {isDetailLoading ? (
            <Row gap="sm" align="center">
              <Spinner label="加载条目详情" />
              <Text muted size="xs">
                正在读取条目内容...
              </Text>
            </Row>
          ) : validDetail ? (
            <Card title={validDetail.title} description={validDetail.summary}>
              <Stack gap="sm">
                <Row justify="between" align="center" wrap>
                  <Code>{validDetail.handle}</Code>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="copy"
                    onPress={() => set(handleBoxOpen, !showHandleBox)}
                  >
                    {showHandleBox ? '隐藏句柄框' : '展开可复制句柄'}
                  </Button>
                </Row>

                {showHandleBox ? <CodeView code={validDetail.handle} label="可复制 Handle" /> : null}

                <KeyValue
                  label="条目元信息"
                  items={[
                    { label: '总字数', value: formatNumber(validDetail.total_chars) },
                    {
                      label: '章节数',
                      value: validDetail.sections_truncated
                        ? `${validDetail.sections.length} / ${validDetail.total_sections}`
                        : String(validDetail.total_sections)
                    },
                    { label: '作者', value: validDetail.author_bot ?? '-' },
                    { label: '关联 Item', value: validDetail.item_ref ?? '-' }
                  ]}
                />

                {validDetail.sections.length > 1 ? (
                  <Select
                    label="按章节预览"
                    value={sectionVal}
                    options={[
                      { value: 'all', label: `全文 (${formatNumber(validDetail.total_chars)} chars)` },
                      ...validDetail.sections.map((sec) => ({
                        value: String(sec.index),
                        label: `${sec.index}. ${sec.heading} (${formatNumber(sec.chars)} chars)`
                      }))
                    ]}
                    onChange={handleSelectSection}
                  />
                ) : null}

                {validDetail.truncation_notice ? (
                  <Callout tone="warning" title="内容已按预算截断">
                    <Text size="xs">{validDetail.truncation_notice}</Text>
                  </Callout>
                ) : null}

                <CodeView code={validDetail.text} language="markdown" label="内容预览" wrap maxHeight="md" />

                <Row gap="xs" justify="between">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={hist.length <= 1}
                    onPress={() => handlePrevPage(validDetail)}
                  >
                    上一页
                  </Button>
                  <Text muted size="xs">
                    {`偏移 ${validDetail.offset}..${validDetail.offset + validDetail.returned_chars} / ${validDetail.section_chars}`}
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!validDetail.truncated || validDetail.next_offset === null}
                    onPress={() => handleNextPage(validDetail)}
                  >
                    下一页
                  </Button>
                </Row>
              </Stack>
            </Card>
          ) : null}

          <Card
            title={`Phase 1 本地上下文文件 (${validOverview.phase1Files.length})`}
            description="只读扫描 ~/.orca/bots/group-orca/context/"
          >
            {validOverview.phase1Files.length === 0 ? (
              <Text muted size="xs">
                未发现 Phase 1 Markdown 文件。
              </Text>
            ) : (
              <List label="Phase 1 文件列表">
                {validOverview.phase1Files.map((file) => (
                  <ListItem
                    key={file.relativePath}
                    icon="file"
                    title={file.title}
                    description={`${file.relativePath} · ${formatNumber(file.sizeBytes)} B`}
                  >
                    <Badge tone={file.status === 'ingested' ? 'success' : 'neutral'}>
                      {file.status === 'ingested' ? '已入库' : '文件态'}
                    </Badge>
                  </ListItem>
                ))}
              </List>
            )}
          </Card>
        </Stack>
      )}
    </Stack>
  )
}

function renderProviderCard(summary: ProviderUsageSummary, label: string) {
  const items = [
    { label: '活跃天数', value: `${summary.activeDays} 天` },
    { label: '总 Token', value: formatNumber(summary.totalTokens) },
    { label: '输入 Token', value: formatNumber(summary.inputTokens) },
    { label: '输出 Token', value: formatNumber(summary.outputTokens) },
    { label: '缓存读取', value: formatNumber(summary.cacheReadTokens) },
    ...(summary.provider === 'claude'
      ? [
          {
            label: '缓存写入（含 1h）',
            value:
              summary.cacheWrite1hTokens > 0
                ? `${formatNumber(summary.cacheWriteTokens)}（1h: ${formatNumber(summary.cacheWrite1hTokens)}）`
                : formatNumber(summary.cacheWriteTokens)
          }
        ]
      : []),
    { label: summary.cacheRatioLabel, value: formatPercent(summary.cacheReadRatio) },
    ...(summary.provider === 'claude'
      ? [{ label: '缓存复用率 (Orca)', value: formatPercent(summary.cacheReuseRatio) }]
      : []),
    { label: '轮次/事件数', value: formatNumber(summary.turnOrEventCount) }
  ]

  return (
    <Card title={label} description={`近 ${summary.daysWindow} 天本地日历只读聚合`}>
      <Stack gap="sm">
        {!summary.available || summary.note ? (
          <Callout tone="neutral" title={summary.available ? '状态提示' : '未找到用量文件'}>
            <Text size="xs">{summary.note ?? '暂无数据'}</Text>
          </Callout>
        ) : null}
        <KeyValue label={`${label} 统计`} items={items} />
      </Stack>
    </Card>
  )
}

function renderMetricsTab() {
  const isLoading = read(usageLoading)
  const err = read(usageError)
  const usage = read(usageAtom)

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="用量加载失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadUsageMetrics()}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !usage ? (
        <Row gap="sm" align="center">
          <Spinner label="正在加载用量数据" />
          <Text muted size="sm">
            正在聚合近 7 天用量...
          </Text>
        </Row>
      ) : !usage ? (
        <EmptyState icon="bar-chart-3" title="暂无用量指标" description="点击刷新读取本地 Token 与缓存体检数据。" />
      ) : (
        <Stack gap="md">
          <Card title="全局 Skills 数量健康体检" description={usage.skillsDir}>
            <Stack gap="sm">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  {`当前全局技能数：${usage.globalSkillsCount}`}
                </Text>
                <Badge tone={usage.globalSkillsWarning ? 'warning' : 'success'}>
                  {usage.globalSkillsWarning
                    ? `超出阈值 (>${usage.globalSkillsThreshold})`
                    : `健康 (≤${usage.globalSkillsThreshold})`}
                </Badge>
              </Row>
              {usage.globalSkillsWarning ? (
                <Callout tone="warning" title="建议精简全局 Skills">
                  <Text size="xs">
                    {`全局技能目录超过 ${usage.globalSkillsThreshold} 个会增加系统提示词体积并稀释缓存命中率，建议按项目按需挂载。`}
                  </Text>
                </Callout>
              ) : (
                <Text muted size="xs">
                  全局技能数量处于合理范围，提示词基线负担可控。
                </Text>
              )}
            </Stack>
          </Card>

          {renderProviderCard(usage.claude, 'Claude 用量与缓存')}
          {renderProviderCard(usage.codex, 'Codex 用量与缓存')}
        </Stack>
      )}
    </Stack>
  )
}

function renderComplianceTab() {
  const isLoading = read(complianceLoading)
  const err = read(complianceError)
  const audit = read(complianceAtom)

  const selectableBots =
    audit && audit.activeBotCheckAvailable
      ? audit.bots.filter((b) => b.activeInOrca && Boolean(b.registerCommand))
      : []

  const selectedBotName = read(selectedBotForCmd) || selectableBots[0]?.botName || ''
  const selectedBotObj = selectableBots.find((b) => b.botName === selectedBotName) ?? selectableBots[0]
  const concreteCommand = selectedBotObj?.registerCommand ?? null

  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="合规检查失败">
          <Stack gap="xs">
            <Text size="xs">{err}</Text>
            <Button size="xs" variant="outline" onPress={() => void loadComplianceAudit()}>
              重试
            </Button>
          </Stack>
        </Callout>
      ) : null}

      {isLoading && !audit ? (
        <Row gap="sm" align="center">
          <Spinner label="正在扫描本地 Bot" />
          <Text muted size="sm">
            正在检查 Bot 纪律配置...
          </Text>
        </Row>
      ) : !audit ? (
        <EmptyState icon="bot" title="暂无合规检查数据" description="点击刷新扫描本机 Bot 配置。" />
      ) : (
        <Stack gap="md">
          <Card title="L1 群聊上下文规范体检" description={audit.botsDir}>
            <Stack gap="sm">
              <Row justify="between" align="center">
                <Text size="sm" weight="medium">
                  {`合规 Bot：${audit.compliantBots} / ${audit.totalBots}${audit.activeBotCheckAvailable ? `（当前活跃 ${audit.activeBots}）` : ''}`}
                </Text>
                <Badge
                  tone={
                    audit.totalBots === 0
                      ? 'neutral'
                      : audit.compliantBots === audit.totalBots
                        ? 'success'
                        : 'warning'
                  }
                >
                  {audit.totalBots === 0
                    ? '无 Bot'
                    : audit.compliantBots === audit.totalBots
                      ? '全部合规'
                      : '待补齐'}
                </Badge>
              </Row>

              {!audit.botsDirExists || audit.bots.length === 0 ? (
                <EmptyState icon="bot" title="未发现已注册 Bot" description="未在 ~/.orca/bots/ 下检测到含有效 bot.json 的 Bot。" />
              ) : (
                <List label="Bot 合规清单">
                  {audit.bots.map((bot) => (
                    <ListItem
                      key={bot.dirName}
                      icon="bot"
                      title={bot.botName}
                      description={`目录: ${bot.dirName}${audit.activeBotCheckAvailable ? (bot.activeInOrca ? ' · 活跃' : ' · 仅磁盘遗留') : ''} · SOUL 纪律标题: ${bot.hasSoulDiscipline ? '已包含' : '缺失'} · Skill 文件: ${bot.hasSkillFile ? '已安装' : '缺失'}`}
                    >
                      <Badge tone={bot.compliant ? 'success' : 'warning'}>
                        {bot.compliant ? '合规' : '待完善'}
                      </Badge>
                    </ListItem>
                  ))}
                </List>
              )}
            </Stack>
          </Card>

          <Card title="MCP Server 接入命令" description="仅展示供人工复制执行（PowerShell 5.1 已验证），插件不会自动修改任何 Bot 配置">
            <Stack gap="sm">
              {concreteCommand ? (
                <Stack gap="sm">
                  <Select
                    label="目标 Bot（实时注册表已校验）"
                    value={selectedBotName}
                    options={selectableBots.map((b) => ({
                      value: b.botName,
                      label: `${b.botName} (${b.botId ?? b.dirName})`
                    }))}
                    onChange={(val) => set(selectedBotForCmd, val)}
                  />
                  <CodeView code={concreteCommand} language="sh" label="orca bot tools add 命令" wrap />
                </Stack>
              ) : (
                <Callout
                  tone="warning"
                  title={audit.activeBotCheckAvailable ? '未检测到可挂载的活跃 Bot' : '无法获取本机活跃 Bot 清单'}
                >
                  <Stack gap="xs">
                    <Text size="xs">
                      {audit.activeBotCheckAvailable
                        ? '当前 orca bot list --environment local --json 返回为空，已隐藏具体 Bot 挂载命令。请先创建或启用 Bot 后重试。'
                        : '未能通过 orca bot list --environment local --json 核验本机活跃 Bot，已禁止把磁盘目录直接作为挂载目标。'}
                    </Text>
                    <Button size="xs" variant="outline" onPress={() => void loadComplianceAudit()}>
                      重新检查 Bot 清单
                    </Button>
                  </Stack>
                </Callout>
              )}
            </Stack>
          </Card>
        </Stack>
      )}
    </Stack>
  )
}

export default function Panel() {
  const tab = read(activeTab)
  const anyLoading = read(hubLoading) || read(usageLoading) || read(complianceLoading)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Bots Context Hub</Heading>
        <Button size="xs" variant="outline" icon="refresh" disabled={anyLoading} onPress={refreshAll}>
          刷新
        </Button>
      </Row>

      <Separator />

      <Tabs label="Context Hub 视图" value={tab} onChange={(val) => set(activeTab, val)}>
        <Tab value="hub" label="上下文与 SSOT" icon="database">
          {renderHubTab()}
        </Tab>
        <Tab value="metrics" label="Token 体检" icon="bar-chart-3">
          {renderMetricsTab()}
        </Tab>
        <Tab value="compliance" label="规范与接入" icon="bot">
          {renderComplianceTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
