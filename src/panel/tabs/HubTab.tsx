// Tab 4: Shared Context Hub redesigned for 280px narrow sidebar.
import {
  Badge,
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Input,
  KeyValue,
  List,
  ListItem,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import { CompactSection, KpiGrid } from '../components/CompactUi'
import { formatCompactNumber, formatNumber } from '../format'
import {
  handleEntriesNextPage,
  handleEntriesPrevPage,
  handleHandleInputChange,
  handleNextPage,
  handleOpenHandle,
  handlePrevPage,
  handleScopeChange,
  handleSearchInputChange,
  handleSearchSubmit,
  handleSelectEntry,
  handleSelectSection,
  HUB_SEARCH_LIMIT,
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
  entrySelectSeqAtom,
  groupsOverviewAtom,
  handleBoxOpen,
  hubError,
  hubHandleError,
  hubHandleInput,
  hubLoading,
  hubSearchError,
  hubSearchLoading,
  hubSearchQuery,
  hubSearchResult,
  isSectionOpen,
  overviewAtom,
  pageHistory,
  selectedGroupIdAtom,
  selectedHandle,
  selectedScopeOption,
  selectedSection,
  setSectionOpen
} from '../state'

function truncateText(text: string, maxChars = 72, emptyFallback = ''): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return emptyFallback
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean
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
  const handleValue = read(hubHandleInput)
  const handleErr = read(hubHandleError)
  const searchQuery = read(hubSearchQuery)
  const searchLoading = read(hubSearchLoading)
  const searchErr = read(hubSearchError)
  const searchResult = read(hubSearchResult)

  const validOverview =
    overview &&
    ((scopeName === null && overview.scopeFilter === null) ||
      overview.scopeFilter === scopeName)
      ? overview
      : null

  const validDetail = detail && detail.handle === currentHandle ? detail : null
  const validSearchResult =
    searchResult && searchResult.query === searchQuery.trim() ? searchResult : null
  const searchHits = validSearchResult ? validSearchResult.hits.slice(0, HUB_SEARCH_LIMIT) : []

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
  const activeGroup =
    groupsOverview?.groups.find((g) => g.id === selectedGroupId) ?? groupsOverview?.groups[0] ?? null
  const matchedGroupScope =
    activeGroup && validOverview
      ? validOverview.scopes.find(
          (s) => s === activeGroup.name || s.toLowerCase() === activeGroup.name.toLowerCase()
        ) ?? null
      : null

  const ssotScope =
    (scopeName === null ? validOverview?.scopes[0] : scopeName) ?? 'default'
  const currentSsot = validOverview
    ? validOverview.ssots.find((s) => s.scope === ssotScope)
    : undefined

  const selectSeq = read(entrySelectSeqAtom)
  const detailTriggerKey = detErr
    ? `err:${detErr}`
    : selectSeq > 0 && validDetail
      ? `detail:${validDetail.handle}:${selectSeq}`
      : ''

  return (
    <Stack gap="sm">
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
        <Row gap="xs" align="center">
          <Spinner label="加载知识" />
          <Text muted size="xs">读取只读快照...</Text>
        </Row>
      ) : !validOverview ? (
        <EmptyState icon="database" title="暂无知识数据" description="点击刷新读取本地快照" />
      ) : (
        <Stack gap="sm">
          {validOverview.scopes.length > 0 ? (
            <CompactSection>
              <Select
                label="Scope 切换"
                labelHidden
                value={encodeScopeOption(scopeName)}
                options={[
                  { value: ALL_SCOPES_VALUE, label: `全部 Scope (${validOverview.scopes.length})` },
                  ...validOverview.scopes.map((s) => ({ value: encodeScopeOption(s), label: s }))
                ]}
                onChange={handleScopeChange}
              />
              {matchedGroupScope && scopeName !== matchedGroupScope ? (
                <Row justify="between" align="center" gap="xs">
                  <Box grow minWidth={0}>
                    <Text size="xs" muted truncate>{`群组：${matchedGroupScope}`}</Text>
                  </Box>
                  <Box shrink={false}>
                    <Button
                      size="xs"
                      variant="outline"
                      tooltip={`按当前群组筛选 Scope：${matchedGroupScope}`}
                      onPress={() => handleScopeChange(encodeScopeOption(matchedGroupScope))}
                    >
                      切到群组
                    </Button>
                  </Box>
                </Row>
              ) : null}
            </CompactSection>
          ) : null}

          <CompactSection title="句柄直达">
            <Stack gap="xs">
              <Row gap="xs" align="center">
                <Box grow minWidth={0}>
                  <Input
                    label="ctx:// handle"
                    labelHidden
                    placeholder="粘贴 ctx:// handle"
                    value={handleValue}
                    onChange={handleHandleInputChange}
                    onSubmit={(val) => handleOpenHandle(val)}
                  />
                </Box>
                <Box shrink={false}>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!handleValue.trim()}
                    onPress={() => handleOpenHandle(read(hubHandleInput))}
                  >
                    打开
                  </Button>
                </Box>
              </Row>
              {handleErr ? (
                <Callout tone="danger" title="句柄无法打开">
                  <Text size="xs">{handleErr}</Text>
                </Callout>
              ) : null}
            </Stack>
          </CompactSection>

          <CompactSection title="全文搜索">
            <Stack gap="xs">
              <Row gap="xs" align="center">
                <Box grow minWidth={0}>
                  <Input
                    label="搜索知识"
                    labelHidden
                    type="search"
                    placeholder="搜索标题/正文/句柄"
                    value={searchQuery}
                    onChange={handleSearchInputChange}
                    onSubmit={(val) => handleSearchSubmit(val)}
                  />
                </Box>
                <Box shrink={false}>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!searchQuery.trim() || searchLoading}
                    onPress={() => handleSearchSubmit(read(hubSearchQuery))}
                  >
                    搜索
                  </Button>
                </Box>
              </Row>
              {searchLoading ? (
                <Row gap="xs" align="center">
                  <Spinner label="搜索知识" />
                  <Text muted size="xs">搜索中...</Text>
                </Row>
              ) : null}
              {searchErr ? (
                <Callout tone="warning" title="搜索不可用">
                  <Text size="xs">{searchErr}</Text>
                </Callout>
              ) : null}
              {validSearchResult ? (
                searchHits.length > 0 ? (
                  <Stack gap="xs">
                    <List label="搜索结果">
                      {searchHits.map((hit) => (
                        <ListItem
                          key={hit.handle}
                          icon="search"
                          title={truncateText(hit.title || hit.handle, 40, hit.handle)}
                          description={truncateText(hit.snippet, 64)}
                          current={hit.handle === currentHandle}
                          onPress={() => handleSelectEntry(hit.handle)}
                        />
                      ))}
                    </List>
                    <Text muted size="xs">
                      {`命中 ${searchHits.length}/${validSearchResult.total_count}${validSearchResult.has_more ? ' · 可缩小范围' : ''}`}
                    </Text>
                  </Stack>
                ) : (
                  <Text muted size="xs">未找到匹配条目</Text>
                )
              ) : null}
            </Stack>
          </CompactSection>

          <KpiGrid
            items={[
              { label: '条目', value: String(validOverview.totalEntries) },
              { label: 'Scope', value: String(validOverview.scopes.length) },
              {
                label: 'SSOT',
                value: currentSsot?.exists ? `v${currentSsot.version}` : '未建',
                tone: currentSsot?.exists ? 'accent' : 'neutral'
              },
              { label: '净省', value: `${formatCompactNumber(validOverview.estimatedSavedChars)}字` }
            ]}
          />

          <CompactSection
            title={`SSOT · ${ssotScope}`}
            badge={
              currentSsot?.exists ? (
                <Badge tone="accent">{`v${currentSsot.version}`}</Badge>
              ) : (
                <Badge tone="neutral">未建</Badge>
              )
            }
          >
            <Text size="xs" weight={currentSsot?.exists ? 'medium' : 'regular'} muted={!currentSsot?.exists}>
              {currentSsot?.exists ? truncateText(currentSsot.goal, 72, '（缺 goal）') : '尚未初始化，可通过 ctx_ssot_patch 写入。'}
            </Text>
          </CompactSection>

          <CompactSection title={`条目 (${validOverview.entries.length}/${validOverview.totalEntries})`}>
            {validOverview.entries.length === 0 ? (
              <Stack gap="xs">
                <EmptyState icon="file-text" title="暂无条目" description="通过 ctx_put 写入后显示" />
                {validOverview.entriesOffset > 0 || entryHist.length > 1 ? (
                  <Button size="xs" variant="outline" onPress={handleEntriesPrevPage}>
                    上一批
                  </Button>
                ) : null}
              </Stack>
            ) : (
              <Stack gap="xs">
                <List label="ctx 条目列表">
                  {primaryEntries.map((entry) => (
                    <ListItem
                      key={entry.handle}
                      icon="file-text"
                      title={entry.title}
                      current={entry.handle === currentHandle}
                      onPress={() => handleSelectEntry(entry.handle)}
                    >
                      <Badge tone="neutral">{`${entry.section_count}节`}</Badge>
                    </ListItem>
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
                      {`${validOverview.entriesOffset + 1}-${validOverview.entriesOffset + validOverview.entries.length}/${validOverview.totalEntries}`}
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
          </CompactSection>

          {currentSsot?.exists ? (
            <Collapsible
              title={`SSOT 决策与约束 (${currentSsot.decisions.length}/${currentSsot.constraints.length})`}
              open={isSectionOpen(`hub.ssotDetails.${currentSsot.scope}`)}
              onChange={(next) => setSectionOpen(`hub.ssotDetails.${currentSsot.scope}`, next)}
            >
              <Stack gap="sm">
                <Row justify="between" align="center" gap="xs">
                  <Text size="xs" weight="semibold">{`目标：${currentSsot.goal.trim() || '（缺 goal）'}`}</Text>
                  {currentSsot.updated_at > 0 ? <RelativeTime at={currentSsot.updated_at} format="short" muted /> : null}
                </Row>
                <Stack gap="xs">
                  <Text size="xs" weight="semibold" muted>{`决策 (${currentSsot.decisions.length})`}</Text>
                  {currentSsot.decisions.length === 0 ? (
                    <Text size="xs" muted>暂无决策</Text>
                  ) : (
                    currentSsot.decisions.map((item, idx) => (
                      <Text key={`d-${idx}`} size="xs">{`• ${item}`}</Text>
                    ))
                  )}
                </Stack>
                <Stack gap="xs">
                  <Text size="xs" weight="semibold" muted>{`约束 (${currentSsot.constraints.length})`}</Text>
                  {currentSsot.constraints.length === 0 ? (
                    <Text size="xs" muted>暂无约束</Text>
                  ) : (
                    currentSsot.constraints.map((item, idx) => (
                      <Text key={`c-${idx}`} size="xs">{`• ${item}`}</Text>
                    ))
                  )}
                </Stack>
                <Stack gap="xs">
                  <Text size="xs" weight="semibold" muted>{`待决 (${currentSsot.open_questions.length})`}</Text>
                  {currentSsot.open_questions.length === 0 ? (
                    <Text size="xs" muted>暂无待决</Text>
                  ) : (
                    currentSsot.open_questions.map((item, idx) => (
                      <Text key={`q-${idx}`} size="xs">{`• ${item}`}</Text>
                    ))
                  )}
                </Stack>
              </Stack>
            </Collapsible>
          ) : null}

          {extraEntries.length > 0 ? (
            <Collapsible
              title={`更多条目 (${extraEntries.length})`}
              open={isSectionOpen('hub.entriesMore', extraEntriesTriggerKey)}
              onChange={(next) => setSectionOpen('hub.entriesMore', next, extraEntriesTriggerKey)}
            >
              <List label="更多 ctx 条目列表">
                {extraEntries.map((entry) => (
                  <ListItem
                    key={entry.handle}
                    icon="file-text"
                    title={entry.title}
                    current={entry.handle === currentHandle}
                    onPress={() => handleSelectEntry(entry.handle)}
                  >
                    <Badge tone="neutral">{`${entry.section_count}节`}</Badge>
                  </ListItem>
                ))}
              </List>
            </Collapsible>
          ) : null}

          {isDetailLoading || detErr || validDetail ? (
            <Collapsible
              title={validDetail ? `条目详情 · ${validDetail.title}` : '条目详情与句柄'}
              open={isSectionOpen('hub.entryDetail', detailTriggerKey)}
              onChange={(next) => setSectionOpen('hub.entryDetail', next, detailTriggerKey)}
            >
              <Stack gap="sm">
                {detErr ? (
                  <Callout tone="danger" title="详情加载失败">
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
                              查看全文
                            </Button>
                          ) : null}
                        </Row>
                      ) : null}
                    </Stack>
                  </Callout>
                ) : null}

                {isDetailLoading ? (
                  <Row gap="xs" align="center">
                    <Spinner label="加载详情" />
                    <Text muted size="xs">读取条目中...</Text>
                  </Row>
                ) : validDetail ? (
                  <Stack gap="sm">
                    <Row justify="between" align="center" gap="xs" wrap>
                      <Code>{validDetail.handle}</Code>
                      <Button
                        size="xs"
                        variant="outline"
                        icon="copy"
                        tooltip="展开可复制 ctx:// 句柄"
                        onPress={() => set(handleBoxOpen, !showHandleBox)}
                      >
                        {showHandleBox ? '隐藏句柄' : '复制句柄'}
                      </Button>
                    </Row>

                    {showHandleBox ? <CodeView code={validDetail.handle} label="可复制 Handle" /> : null}

                    {validDetail.summary ? (
                      <Text size="xs" muted>{truncateText(validDetail.summary, 80)}</Text>
                    ) : null}

                    {validDetail.sections.length > 1 ? (
                      <Select
                        label="按章节预览"
                        value={sectionVal}
                        options={[
                          { value: 'all', label: `全文 (${formatCompactNumber(validDetail.total_chars)})` },
                          ...validDetail.sections.map((sec) => ({
                            value: String(sec.index),
                            label: `${sec.index}. ${sec.heading}`
                          }))
                        ]}
                        onChange={handleSelectSection}
                      />
                    ) : null}

                    {validDetail.truncation_notice ? (
                      <Callout tone="warning" title="已按预算截断">
                        <Text size="xs">{validDetail.truncation_notice}</Text>
                      </Callout>
                    ) : null}

                    <CodeView code={validDetail.text} language="markdown" label="内容预览" wrap maxHeight="md" />

                    <Row gap="xs" justify="between" align="center">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={hist.length <= 1}
                        onPress={() => handlePrevPage(validDetail)}
                      >
                        上一页
                      </Button>
                      <Text muted size="xs">
                        {`${validDetail.offset}-${validDetail.offset + validDetail.returned_chars}/${validDetail.section_chars}`}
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

                    <Collapsible
                      title="条目元信息"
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
                              ? `${validDetail.sections.length}/${validDetail.total_sections}`
                              : String(validDetail.total_sections)
                          },
                          { label: '作者', value: validDetail.author_bot ?? '-' },
                          { label: '关联 Item', value: validDetail.item_ref ?? '-' }
                        ]}
                      />
                    </Collapsible>
                  </Stack>
                ) : null}
              </Stack>
            </Collapsible>
          ) : null}

          <Collapsible
            title={`存储诊断与 Phase 1 (${validOverview.phase1Files.length})`}
            open={isSectionOpen('hub.diagnostics')}
            onChange={(next) => setSectionOpen('hub.diagnostics', next)}
          >
            <Stack gap="sm">
              <KeyValue
                label="Context Hub 指标"
                items={[
                  { label: '数据库', value: validOverview.dbExists ? 'WAL 就绪' : '待初始化' },
                  { label: '已入库条目', value: String(validOverview.totalEntries) },
                  { label: '缺 author', value: String(validOverview.missingAuthors ?? '—') },
                  { label: '缺 goal', value: missingGoalScopes.join('、') || '无' },
                  { label: '累计字符', value: formatNumber(validOverview.totalChars) },
                  { label: '指针净省', value: `${formatNumber(validOverview.estimatedSavedChars)} 字` },
                  { label: 'Phase 1', value: String(validOverview.phase1Files.length) }
                ]}
              />

              {validOverview.phase1Files.length === 0 ? (
                <Text muted size="xs">未发现 Phase 1 本地文件。</Text>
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
            </Stack>
          </Collapsible>

          <Row justify="between" align="center" gap="xs">
            <Badge tone={!validOverview.dbExists || missingGoalScopes.length > 0 ? 'warning' : 'success'}>
              {!validOverview.dbExists
                ? '待初始化'
                : missingGoalScopes.length > 0
                  ? `缺goal(${missingGoalScopes.length})`
                  : 'WAL就绪'}
            </Badge>
            <Button
              size="xs"
              variant="outline"
              tooltip="重新读取 Context Hub 只读快照"
              disabled={isLoading}
              onPress={() => void loadHubOverview(scopeOpt, curEntriesOffset)}
            >
              刷新
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}
