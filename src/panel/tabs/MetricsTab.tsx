// Tab 2: Token & Skill usage metrics redesigned for 280px narrow sidebar.
import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  KeyValue,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type KeyValueItem
} from 'orca'
import type {
  AttributionConfidence,
  BotTokenMetrics,
  ProviderUsageSummary,
  SessionInflationSummary,
  UsageMetrics
} from '../../protocol'
import { CompactRow, CompactSection, KpiGrid } from '../components/CompactUi'
import { ContextGuardSection } from '../components/ContextGuardSection'
import {
  formatCompactNumber,
  formatCompactPercent,
  formatDurationMinutes,
  formatNumber,
  formatPercent,
  formatScanAge,
  freshnessLabels,
  shortFreshnessLabels
} from '../format'
import {
  activeTab,
  guardStatusAtom,
  isSectionOpen,
  setSectionOpen,
  usageAtom,
  usageError,
  usageLoading
} from '../state'
import { loadUsageMetrics } from '../usage-actions'

function providerStatusLabel(summary: ProviderUsageSummary): string {
  const status = summary.freshnessStatus
  const fallback = summary.freshnessSource === 'fileMtimeMs'
  return fallback
    ? freshnessLabels[status].replace('扫描新鲜', '文件近期更新')
    : freshnessLabels[status]
}

function providerStatusTone(
  status: ProviderUsageSummary['freshnessStatus']
): 'success' | 'neutral' | 'warning' | 'danger' {
  if (status === 'fresh') return 'success'
  if (status === 'no_recent_activity' || status === 'missing') return 'neutral'
  if (
    status === 'stale_48h' ||
    status === 'scan_error' ||
    status === 'read_error' ||
    status === 'invalid_format'
  ) {
    return 'danger'
  }
  return 'warning'
}

function isProviderAlert(summary: ProviderUsageSummary): boolean {
  const status = summary.freshnessStatus
  return status !== 'fresh' && status !== 'no_recent_activity' && status !== 'missing'
}

const CONFIDENCE_LABELS: Record<AttributionConfidence, string> = {
  exact_session: '会话精确',
  scoped_cwd: '范围归因',
  unattributed: '未上报'
}

function confidenceTone(confidence: AttributionConfidence): 'success' | 'warning' | 'neutral' {
  if (confidence === 'exact_session') return 'success'
  if (confidence === 'scoped_cwd') return 'warning'
  return 'neutral'
}

function buildBotDetailItems(bot: BotTokenMetrics): KeyValueItem[] {
  if (!bot.tokenDataAvailable) {
    return [
      { label: '状态', value: bot.blindSpotReason ?? '未上报 Token' },
      ...(bot.stepCount !== null ? [{ label: '步数', value: formatNumber(bot.stepCount) }] : []),
      { label: '会话', value: String(bot.sessionCount) }
    ]
  }
  const b = bot.breakdown
  return [
    { label: '总计', value: formatNumber(b.totalTokens) },
    { label: '输入', value: formatNumber(b.inputTokens) },
    { label: '输出', value: formatNumber(b.outputTokens) },
    ...(b.cacheReadTokens > 0 ? [{ label: '缓存读', value: formatNumber(b.cacheReadTokens) }] : []),
    ...(b.cacheWriteTokens > 0 ? [{ label: '缓存写', value: formatNumber(b.cacheWriteTokens) }] : []),
    ...(b.reasoningTokens > 0 ? [{ label: '推理', value: formatNumber(b.reasoningTokens) }] : []),
    ...(b.costUsd !== null && b.costUsd > 0 ? [{ label: '费用', value: `$${b.costUsd.toFixed(4)}` }] : []),
    { label: '会话', value: `${bot.matchedSessions}/${bot.sessionCount}` },
    ...(bot.turnCount > 0 ? [{ label: '轮次', value: formatNumber(bot.turnCount) }] : [])
  ]
}

function l3StatusMessage(status: UsageMetrics['l3']['status']): string {
  switch (status) {
    case 'missing':
      return '尚未建库'
    case 'wal_unavailable':
      return 'WAL 文件异常，无法读取快照。'
    case 'snapshot_unsupported':
      return '非 WAL 库需要内置 node:sqlite 的 Node 24+ 运行时。'
    case 'snapshot_unstable':
      return '数据库或回滚日志暂不稳定，未取得快照，请稍后刷新。'
    case 'budget_exceeded':
      return '统计超过只读预算，未展示部分结果'
    default:
      return 'L3 读取失败'
  }
}

function computeAvgCacheRatio(providers: readonly ProviderUsageSummary[]): number | null {
  const valid = providers.filter(
    (p) => p.cacheReadRatio !== null && Number.isFinite(p.cacheReadRatio)
  )
  if (valid.length === 0) return null
  const totalWeight = valid.reduce((sum, p) => sum + Math.max(0, p.totalTokens), 0)
  if (totalWeight > 0) {
    return (
      valid.reduce((sum, p) => sum + (p.cacheReadRatio ?? 0) * Math.max(0, p.totalTokens), 0) /
      totalWeight
    )
  }
  return valid.reduce((sum, p) => sum + (p.cacheReadRatio ?? 0), 0) / valid.length
}

function inflationBasisLabel(basis: SessionInflationSummary['metricBasis'] | undefined): string {
  switch (basis) {
    case 'turn_peak':
      return '口径：单回合峰值。'
    case 'session_average':
      return '口径：会话均值。'
    case 'mixed':
      return '口径：混合（单回合峰值与会话均值并存）。'
    default:
      return '口径未标注。'
  }
}

function inflationValueLabel(basis: SessionInflationSummary['metricBasis'] | undefined): string {
  switch (basis) {
    case 'turn_peak':
      return '峰值'
    case 'session_average':
      return '最大会话均值'
    case 'mixed':
      return '最高值'
    default:
      return '最大值'
  }
}

function renderProviderCollapsible(summary: ProviderUsageSummary, label: string) {
  const status = summary.freshnessStatus
  const fallback = summary.freshnessSource === 'fileMtimeMs'
  const labelText = providerStatusLabel(summary)
  const shortStatus = shortFreshnessLabels[status]
  const alert = isProviderAlert(summary)
  const time = (ms: number | null | undefined) => (ms == null ? '—' : new Date(ms).toLocaleString())
  const scanAgeMinutes =
    summary.scanAgeMinutes ??
    (summary.freshnessAgeMs != null && summary.freshnessAgeMs >= 0
      ? Math.round(summary.freshnessAgeMs / 60000)
      : null)
  const items: KeyValueItem[] = [
    { label: '状态', value: labelText, tone: providerStatusTone(status) },
    { label: '扫描距今', value: formatScanAge(scanAgeMinutes) },
    ...(summary.sourceLatestMtimeMs != null
      ? [
          {
            label: '源会话活动',
            value:
              summary.sourceNewerThanSnapshot && summary.sourceLagMinutes != null
                ? `${time(summary.sourceLatestMtimeMs)}（领先 ${formatDurationMinutes(summary.sourceLagMinutes)}）`
                : time(summary.sourceLatestMtimeMs)
          }
        ]
      : []),
    { label: fallback ? '文件时间(回退)' : '文件时间', value: time(summary.fileMtimeMs) },
    {
      label: '覆盖日期',
      value: summary.overallFirstDate ? `${summary.overallFirstDate} 至 ${summary.overallLastDate}` : '—'
    },
    { label: '活跃天数', value: `${summary.activeDays} 天` },
    { label: '总 Token', value: formatNumber(summary.totalTokens) },
    { label: '输入 Token', value: formatNumber(summary.inputTokens) },
    { label: '输出 Token', value: formatNumber(summary.outputTokens) },
    { label: '缓存读取', value: formatNumber(summary.cacheReadTokens) },
    ...(summary.provider === 'claude'
      ? [
          {
            label: '缓存写入',
            value:
              summary.cacheWrite1hTokens > 0
                ? `${formatNumber(summary.cacheWriteTokens)} (1h:${formatNumber(summary.cacheWrite1hTokens)})`
                : formatNumber(summary.cacheWriteTokens)
          }
        ]
      : []),
    { label: summary.cacheRatioLabel, value: formatPercent(summary.cacheReadRatio) },
    ...(summary.provider === 'claude'
      ? [{ label: '缓存复用率', value: formatPercent(summary.cacheReuseRatio) }]
      : []),
    { label: '轮次/事件', value: formatNumber(summary.turnOrEventCount) }
  ]

  const sectionKey = `metrics.provider.${summary.provider}`
  const triggerKey = alert
    ? `${summary.freshnessStatus}:${summary.lastScanError ?? ''}:${summary.sourceLagMinutes ?? ''}`
    : ''
  return (
    <Collapsible
      title={`${label} · ${shortStatus} · ${formatCompactNumber(summary.totalTokens)}`}
      open={isSectionOpen(sectionKey, triggerKey)}
      onChange={(next) => setSectionOpen(sectionKey, next, triggerKey)}
    >
      <Stack gap="sm">
        <Callout tone={providerStatusTone(status)} title={labelText}>
          <Text size="xs">{summary.note ?? '仅统计有记录日期，缺日不补零。'}</Text>
        </Callout>
        <KeyValue label={`${label} 统计`} items={items} />
      </Stack>
    </Collapsible>
  )
}

export function renderMetricsTab() {
  const isLoading = read(usageLoading)
  const err = read(usageError)
  const usage = read(usageAtom)

  const providers = usage
    ? [
        { key: 'claude', shortLabel: 'Claude', summary: usage.claude },
        { key: 'codex', shortLabel: 'Codex', summary: usage.codex },
        ...(usage.opencode?.available
          ? [{ key: 'opencode', shortLabel: 'OpenCode', summary: usage.opencode }]
          : [])
      ]
    : []

  const groupMetrics = usage?.groupMetrics ?? []
  const botMetrics = usage?.botMetrics ?? []
  const attributionWarnings = usage?.attributionWarnings ?? []
  const contextHealth = usage?.contextHealth
  const lowCacheBots = contextHealth?.lowCacheHitBots ?? []
  const inflation = contextHealth?.inflation
  const cacheCollapseDays = contextHealth?.cacheCollapseDays ?? []
  const guardStatus = read(guardStatusAtom) ?? contextHealth?.guardStatus ?? null

  const providerTotalTokens = providers.reduce((sum, p) => sum + p.summary.totalTokens, 0)
  const botTotalTokens = botMetrics.reduce((sum, b) => sum + b.breakdown.totalTokens, 0)
  const totalTokens = providerTotalTokens > 0 ? providerTotalTokens : botTotalTokens
  const avgCache = computeAvgCacheRatio(providers.map((p) => p.summary))

  const attributedBots = botMetrics.filter((b) => b.tokenDataAvailable).length
  const coverageText =
    botMetrics.length > 0
      ? `${attributedBots}/${botMetrics.length}`
      : usage?.providerCoverage?.available
        ? `${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots}`
        : '—'
  const hasBlindSpot =
    (botMetrics.length > 0 && attributedBots < botMetrics.length) ||
    Boolean(usage?.providerCoverage?.available && usage.providerCoverage.uncoveredBots > 0)

  const l3HasError = Boolean(usage && usage.l3.status !== 'ok' && usage.l3.status !== 'missing')
  const l3TriggerKey = usage && l3HasError ? usage.l3.status : ''
  const l3KpiValue = !usage
    ? '—'
    : usage.l3.status === 'ok'
      ? `${formatCompactNumber(usage.l3.savedChars)}字`
      : usage.l3.status === 'missing'
        ? '未建库'
        : '异常'

  const alertTriggerParts: string[] = []
  if (attributionWarnings.length > 0) {
    alertTriggerParts.push(`attr:${attributionWarnings.join('|')}`)
  }
  if (usage?.globalSkillsWarning) {
    alertTriggerParts.push(`skills:${usage.globalSkillsCount}/${usage.globalSkillsThreshold}`)
  }
  if (lowCacheBots.length > 0) {
    alertTriggerParts.push(
      `lowcache:${lowCacheBots.map((b) => `${b.botId}:${Math.round(b.cacheReadRatio * 100)}`).join(',')}`
    )
  }
  if (inflation && inflation.over500kCount > 0) {
    alertTriggerParts.push(`inflate500k:${inflation.over500kCount}:${inflation.maxPeakTokens}`)
  }
  if (cacheCollapseDays.length > 0) {
    alertTriggerParts.push(`cachecollapse:${cacheCollapseDays.map((d) => d.day).join(',')}`)
  }
  const alertsTriggerKey = alertTriggerParts.join('|')
  const totalAlertCount =
    attributionWarnings.length +
    lowCacheBots.length +
    (inflation && inflation.over500kCount > 0 ? 1 : 0) +
    cacheCollapseDays.length

  return (
    <Stack gap="sm">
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
        <Row gap="xs" align="center">
          <Spinner label="加载用量" />
          <Text muted size="xs">加载近 7 天用量...</Text>
        </Row>
      ) : !usage ? (
        <EmptyState icon="bar-chart-3" title="暂无用量" description="点击刷新读取本地快照" />
      ) : (
        <Stack gap="sm">
          <KpiGrid
            items={[
              { label: '总 Token', value: formatCompactNumber(totalTokens) },
              {
                label: '平均缓存',
                value: formatCompactPercent(avgCache),
                tone: avgCache !== null && avgCache >= 0.7 ? 'success' : undefined
              },
              {
                label: '精确覆盖',
                value: coverageText,
                tone: hasBlindSpot ? 'warning' : 'success'
              },
              {
                label: '上下文省流',
                value: l3KpiValue,
                tone: l3HasError ? 'warning' : undefined
              }
            ]}
          />

          {guardStatus ? <ContextGuardSection status={guardStatus} /> : null}

          {groupMetrics.length > 0 ? (
            <CompactSection title="群组用量">
              <Stack gap="xs">
                {groupMetrics.map((gm) => (
                  <CompactRow
                    key={gm.groupId}
                    title={gm.groupName}
                    right={
                      <>
                        <Text size="sm" weight="semibold">
                          {formatCompactNumber(gm.breakdown.totalTokens)}
                        </Text>
                        <Badge tone={gm.blindSpotMembers > 0 ? 'warning' : 'success'}>
                          {`${gm.attributedMembers}/${gm.totalMembers}`}
                        </Badge>
                      </>
                    }
                  />
                ))}
              </Stack>
            </CompactSection>
          ) : null}

          {botMetrics.length > 0 ? (
            <CompactSection title={`Bot 用量 (${botMetrics.length})`}>
              <Stack gap="xs">
                {botMetrics.map((bot) => {
                  const botKey = `metrics.bot.${bot.botId}`
                  const expanded = isSectionOpen(botKey)
                  return (
                    <Stack key={bot.botId} gap="xs">
                      <CompactRow
                        title={bot.botName}
                        right={
                          <>
                            {bot.tokenDataAvailable ? (
                              <Text size="sm" weight="semibold">
                                {formatCompactNumber(bot.breakdown.totalTokens)}
                              </Text>
                            ) : (
                              <Badge tone="neutral">未上报</Badge>
                            )}
                            <IconButton
                              icon={expanded ? 'collapse' : 'expand'}
                              label={`明细 ${bot.botName}`}
                              tooltip={expanded ? '收起明细' : '查看构成与会话数'}
                              variant="ghost"
                              size="xs"
                              onPress={() => setSectionOpen(botKey, !expanded)}
                            />
                          </>
                        }
                      />
                      {expanded ? (
                        <Box padding="sm" radius="sm" background="muted" gap="xs">
                          <Row gap="xs" wrap>
                            <Badge tone="neutral">{bot.runtime}</Badge>
                            <Badge tone={confidenceTone(bot.confidence)}>
                              {CONFIDENCE_LABELS[bot.confidence]}
                            </Badge>
                          </Row>
                          <KeyValue label={`${bot.botName} 明细`} items={buildBotDetailItems(bot)} />
                        </Box>
                      ) : null}
                    </Stack>
                  )
                })}
              </Stack>
            </CompactSection>
          ) : (
            <CompactSection title="Provider 概览">
              <Stack gap="xs">
                {providers.map(({ key, shortLabel, summary }) => (
                  <CompactRow
                    key={key}
                    title={shortLabel}
                    right={
                      <>
                        <Text size="sm" weight="semibold">
                          {formatCompactNumber(summary.totalTokens)}
                        </Text>
                        <Badge tone={providerStatusTone(summary.freshnessStatus)}>
                          {shortFreshnessLabels[summary.freshnessStatus]}
                        </Badge>
                      </>
                    }
                  />
                ))}
              </Stack>
            </CompactSection>
          )}

          {renderProviderCollapsible(usage.claude, 'Claude')}
          {renderProviderCollapsible(usage.codex, 'Codex')}
          {usage.opencode?.available ? renderProviderCollapsible(usage.opencode, 'OpenCode') : null}

          <Collapsible
            title="L3 省流趋势"
            open={isSectionOpen('metrics.l3', l3TriggerKey)}
            onChange={(next) => setSectionOpen('metrics.l3', next, l3TriggerKey)}
          >
            {usage.l3.status === 'ok' ? (
              <Stack gap="sm">
                <KeyValue
                  label="近 7 天"
                  items={usage.l3.days.map((d) => ({
                    label: d.day,
                    value: `+${d.created} / 改${d.updated}`
                  }))}
                />
                <Text size="xs">
                  {`正文 ${formatNumber(usage.l3.totalChars)} · 净省 ${formatNumber(usage.l3.savedChars)} 字`}
                </Text>
                <KeyValue
                  label="作者贡献"
                  items={[
                    { label: '未标注', value: `${usage.l3.missingAuthors} 篇` },
                    ...usage.l3.authors.map((a) => ({ label: a.name, value: `${a.count} 篇` }))
                  ]}
                />
                <Heading level={3}>当前 SSOT</Heading>
                {usage.l3.ssots.map((s) => (
                  <Text key={s.scope} size="xs">
                    {`${s.scope} · v${s.version}${s.goalMissing ? ' · 缺 goal' : ''}`}
                  </Text>
                ))}
              </Stack>
            ) : (
              <Text size="xs">{l3StatusMessage(usage.l3.status)}</Text>
            )}
          </Collapsible>

          <Collapsible
            title={`口径与告警${totalAlertCount > 0 ? ` (${totalAlertCount})` : ''}`}
            open={isSectionOpen('metrics.alerts', alertsTriggerKey)}
            onChange={(next) => setSectionOpen('metrics.alerts', next, alertsTriggerKey)}
          >
            <Stack gap="sm">
              {lowCacheBots.length > 0 ? (
                <Callout tone="warning" title={`低缓存命中 (${lowCacheBots.length})`}>
                  <Stack gap="xs">
                    {lowCacheBots.map((b) => (
                      <Text key={`low-cache-${b.botId}`} size="xs">
                        {`• ${b.botName} (${b.runtime}) 命中 ${formatCompactPercent(b.cacheReadRatio)} · 未命中 ${formatCompactNumber(b.uncachedInputTokens)}`}
                      </Text>
                    ))}
                  </Stack>
                </Callout>
              ) : null}

              {cacheCollapseDays.length > 0 ? (
                <Callout tone="danger" title={`缓存坍塌日 (${cacheCollapseDays.length})`}>
                  <Stack gap="xs">
                    {cacheCollapseDays.map((d) => (
                      <Text key={`cache-collapse-${d.day}`} size="xs">
                        {`• ${d.day} 缓存读取率 ${formatPercent(d.cacheReadRatio)} · 零缓存 ${d.zeroCacheReadTurnCount}/${d.turnCount} 轮 (${formatPercent(d.zeroCacheReadRatio)})`}
                      </Text>
                    ))}
                  </Stack>
                </Callout>
              ) : null}

              {inflation && (inflation.over500kCount > 0 || inflation.over250kCount > 0) ? (
                <Callout
                  tone={inflation.over500kCount > 0 ? 'danger' : 'warning'}
                  title={`会话高膨胀 (>500k: ${inflation.over500kCount})`}
                >
                  <Text size="xs">
                    {`${inflationBasisLabel(inflation.metricBasis)}扫描 ${inflation.scannedSessions} 会话：>250k ${inflation.over250kCount} 个，>500k ${inflation.over500kCount} 个，${inflationValueLabel(inflation.metricBasis)} ${formatCompactNumber(inflation.maxPeakTokens)}。`}
                  </Text>
                </Callout>
              ) : null}

              {attributionWarnings.length > 0 ? (
                <Callout tone="warning" title={`归因告警 (${attributionWarnings.length})`}>
                  <Stack gap="xs">
                    {attributionWarnings.map((w, idx) => (
                      <Text key={`attr-warn-${idx}`} size="xs">{`• ${w}`}</Text>
                    ))}
                  </Stack>
                </Callout>
              ) : null}

              {usage.globalSkillsWarning ? (
                <Callout tone="warning" title={`全局技能超阈值 (${usage.globalSkillsCount}/${usage.globalSkillsThreshold})`}>
                  <Stack gap="xs">
                    <Text size="xs">全局技能过多会稀释缓存命中率，建议归档低频技能至 Vault。</Text>
                    <Button size="xs" variant="outline" onPress={() => set(activeTab, 'skills')}>
                      前往技能
                    </Button>
                  </Stack>
                </Callout>
              ) : null}

              {usage.providerCoverage?.available ? (
                <Callout
                  tone={usage.providerCoverage.uncoveredBots > 0 ? 'warning' : 'success'}
                  title={`Provider 覆盖 ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots}`}
                >
                  <Text size="xs">
                    {`已覆盖：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}${
                      usage.providerCoverage.uncoveredBots > 0
                        ? `；未覆盖：${usage.providerCoverage.uncoveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、')}`
                        : ''
                    }。`}
                  </Text>
                </Callout>
              ) : null}

              <Text size="xs" muted>{`全局技能目录：${usage.skillsDir}`}</Text>
              <Text size="xs" muted>
                Provider 区读取全量 Orca 本地聚合文件（可能与原生 scope=orca 口径存在差异）；Bot 明细按会话精确归因并解析 Pi JSONL 用量元数据，Antigravity 未上报 Token 诚实标为盲区。缓存读取率 &lt;75% 或零缓存轮次占比 ≥15%（且轮次 ≥100）的日期标为缓存坍塌日；会话高膨胀按数据实际口径标注（单回合口径或会话均值）。
              </Text>
            </Stack>
          </Collapsible>

          <Row justify="between" align="center" gap="xs">
            {(usage.attributionSnapshotAt ?? usage.refreshedAt) > 0 ? (
              <RelativeTime at={usage.attributionSnapshotAt ?? usage.refreshedAt} format="short" muted />
            ) : (
              <Text size="xs" muted>本地只读</Text>
            )}
            <Button
              size="xs"
              variant="outline"
              tooltip="重新读取本地只读用量快照"
              disabled={isLoading}
              onPress={() => void loadUsageMetrics()}
            >
              刷新
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}
