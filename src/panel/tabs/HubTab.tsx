// Tab 1: Shared Context Hub overview, SSOT card, entries list, and budgeted document preview.
import {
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
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import type { HubSsot } from '../../protocol'
import { formatNumber } from '../format'
import {
  handleEntriesNextPage,
  handleEntriesPrevPage,
  handleNextPage,
  handlePrevPage,
  handleScopeChange,
  handleSelectEntry,
  handleSelectSection,
  loadEntryDetail,
  loadHubOverview
} from '../hub-actions'
import {
  ALL_SCOPES_VALUE,
  decodeScopeOption,
  detailAtom,
  detailError,
  detailLoading,
  encodeScopeOption,
  entriesOffsetAtom,
  entryOffsetStack,
  groupsOverviewAtom,
  handleBoxOpen,
  hubError,
  hubLoading,
  isSectionOpen,
  overviewAtom,
  pageHistory,
  selectedGroupIdAtom,
  selectedHandle,
  selectedScopeOption,
  selectedSection,
  setSectionOpen
} from '../state'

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
          {`目标：${ssot.goal.trim() || '（缺 goal）'}`}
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

export function renderHubTab() {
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
  const missingGoalScopes = validOverview
    ? validOverview.ssots.filter((s) => !s.goal.trim()).map((s) => s.scope)
    : []
  const primaryEntries = validOverview ? validOverview.entries.slice(0, 6) : []
  const extraEntries = validOverview ? validOverview.entries.slice(6) : []
  const selectedInExtra = extraEntries.some((entry) => entry.handle === currentHandle)
  const extraEntriesTriggerKey = selectedInExtra && currentHandle ? `selected:${currentHandle}` : ''
  const groupsOverview = read(groupsOverviewAtom)
  const selectedGroupId = read(selectedGroupIdAtom)
  const activeGroup = groupsOverview?.groups.find((g) => g.id === selectedGroupId) ?? groupsOverview?.groups[0] ?? null
  const matchedGroupScope =
    activeGroup && validOverview
      ? validOverview.scopes.find(
          (s) => s === activeGroup.name || s.toLowerCase() === activeGroup.name.toLowerCase()
        ) ?? null
      : null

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
            title="Context Hub 总览"
            description={validOverview.dbExists ? 'SQLite WAL 已就绪' : '数据库尚未初始化（首次 ctx_put 自动创建）'}
          >
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Row gap="xs" align="center" wrap>
                  <Text size="sm" weight="medium">
                    {`条目 ${validOverview.totalEntries} · Scope ${validOverview.scopes.length} · 净省 ${formatNumber(validOverview.estimatedSavedChars)} chars`}
                  </Text>
                  <Badge tone={!validOverview.dbExists || missingGoalScopes.length > 0 ? 'warning' : 'success'}>
                    {!validOverview.dbExists
                      ? '待初始化'
                      : missingGoalScopes.length > 0
                        ? `缺 goal (${missingGoalScopes.length})`
                        : 'WAL 就绪'}
                  </Badge>
                </Row>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isLoading}
                  onPress={() => void loadHubOverview(scopeOpt, curEntriesOffset)}
                >
                  刷新上下文
                </Button>
              </Row>
              <Collapsible
                title="存储诊断指标"
                description={`累计 ${formatNumber(validOverview.totalChars)} chars · Phase 1 文件 ${validOverview.phase1Files.length}`}
                open={isSectionOpen('hub.diagnostics')}
                onChange={(next) => setSectionOpen('hub.diagnostics', next)}
              >
                <KeyValue
                  label="Context Hub 指标"
                  items={[
                    { label: '已入库条目', value: String(validOverview.totalEntries) },
                    { label: '缺 author_bot 的文档', value: String(validOverview.missingAuthors ?? '—') },
                    { label: '缺 goal 的 SSOT（全部）', value: missingGoalScopes.join('、') || '无' },
                    { label: '累计字符数', value: formatNumber(validOverview.totalChars) },
                    { label: '预估指针节省', value: `${formatNumber(validOverview.estimatedSavedChars)} chars` },
                    { label: 'Phase 1 文件', value: String(validOverview.phase1Files.length) }
                  ]}
                />
              </Collapsible>
            </Stack>
          </Card>

          {validOverview.scopes.length > 0 ? (
            <Stack gap="xs">
              {matchedGroupScope && scopeName !== matchedGroupScope ? (
                <Row justify="between" align="center" wrap>
                  <Text size="xs" muted>{`当前选中群组「${activeGroup?.name}」有匹配 Scope`}</Text>
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => handleScopeChange(encodeScopeOption(matchedGroupScope))}
                  >
                    {`按当前群组筛选：${matchedGroupScope}`}
                  </Button>
                </Row>
              ) : null}
              <Select
                label="Scope 切换"
                value={encodeScopeOption(scopeName)}
                options={[
                  { value: ALL_SCOPES_VALUE, label: `全部 Scope (${validOverview.scopes.length})` },
                  ...validOverview.scopes.map((s) => ({ value: encodeScopeOption(s), label: s }))
                ]}
                onChange={handleScopeChange}
              />
            </Stack>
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
                  {primaryEntries.map((entry) => (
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

                {extraEntries.length > 0 ? (
                  <Collapsible
                    title={`更多条目 (${extraEntries.length})`}
                    description="本批其余条目已默认折叠，展开浏览"
                    open={isSectionOpen('hub.entriesMore', extraEntriesTriggerKey)}
                    onChange={(next) => setSectionOpen('hub.entriesMore', next, extraEntriesTriggerKey)}
                  >
                    <List label="更多 ctx 条目列表">
                      {extraEntries.map((entry) => (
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
                  </Collapsible>
                ) : null}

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
              <Stack gap="xs">
                <Text size="xs">{detErr}</Text>
                {currentHandle ? (
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      variant="outline"
                      onPress={() => {
                        const curOffset = hist[hist.length - 1] ?? 0
                        void loadEntryDetail(currentHandle, sectionVal, curOffset, scopeOpt)
                      }}
                    >
                      重试
                    </Button>
                    {sectionVal !== 'all' ? (
                      <Button size="xs" variant="ghost" onPress={() => handleSelectSection('all')}>
                        回退查看全文
                      </Button>
                    ) : null}
                  </Row>
                ) : null}
              </Stack>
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

                <Collapsible
                  title="条目元信息"
                  description={`${formatNumber(validDetail.total_chars)} chars · ${validDetail.total_sections} 节 · 作者 ${validDetail.author_bot ?? '-'}`}
                  open={isSectionOpen('hub.entryMeta')}
                  onChange={(next) => setSectionOpen('hub.entryMeta', next)}
                >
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
                </Collapsible>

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

          <Collapsible
            title={`Phase 1 本地上下文文件 (${validOverview.phase1Files.length})`}
            description="只读扫描 ~/.orca/bots/group-orca/context/"
            open={isSectionOpen('hub.phase1')}
            onChange={(next) => setSectionOpen('hub.phase1', next)}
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
          </Collapsible>
        </Stack>
      )}
    </Stack>
  )
}
