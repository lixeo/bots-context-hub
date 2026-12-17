// Tab 2: Token & Skill usage metrics with compact summary bar and progressive disclosure.
import {
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  KeyValue,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import type {
  AttributionConfidence,
  BotTokenMetrics,
  GroupTokenMetrics,
  ProviderUsageSummary,
  UsageMetrics
} from '../../protocol'
import {
  formatDurationMinutes,
  formatNumber,
  formatPercent,
  formatScanAge,
  freshnessLabels
} from '../format'
import {
  activeTab,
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
  unattributed: '未上报 Token'
}

function confidenceTone(confidence: AttributionConfidence): 'success' | 'warning' | 'neutral' {
  if (confidence === 'exact_session') return 'success'
  if (confidence === 'scoped_cwd') return 'warning'
  return 'neutral'
}

function formatBotBreakdown(bot: BotTokenMetrics): string {
  if (!bot.tokenDataAvailable) {
    const stepPart = bot.stepCount !== null ? ` · 步数 ${formatNumber(bot.stepCount)}` : ''
    return `${bot.blindSpotReason ?? '未上报 Token'}${stepPart}`
  }
  const b = bot.breakdown
  const parts = [
    `总 ${formatNumber(b.totalTokens)}`,
    `输入 ${formatNumber(b.inputTokens)}`,
    `输出 ${formatNumber(b.outputTokens)}`
  ]
  if (b.cacheReadTokens > 0) parts.push(`缓存读 ${formatNumber(b.cacheReadTokens)}`)
  if (b.cacheWriteTokens > 0) parts.push(`缓存写 ${formatNumber(b.cacheWriteTokens)}`)
  if (b.reasoningTokens > 0) parts.push(`推理 ${formatNumber(b.reasoningTokens)}`)
  if (b.costUsd !== null && b.costUsd > 0) parts.push(`$${b.costUsd.toFixed(4)}`)
  return parts.join(' · ')
}

function renderGroupAndBotOverview(
  groupMetrics: GroupTokenMetrics[],
  botMetrics: BotTokenMetrics[],
  attributionWarnings: string[],
  snapshotAt: number | undefined,
  isLoading: boolean
) {
  if (groupMetrics.length === 0 && botMetrics.length === 0 && attributionWarnings.length === 0) return null
  return (
    <Card
      title="Group & Bot Token 概览"
      description="按会话精确归因（Claude / Codex / Pi）；Antigravity 与缺失来源诚实标为盲区，绝不虚报"
    >
      <Stack gap="sm">
        {attributionWarnings.length > 0 ? (
          <Callout tone="warning" title={`归因降级提示 (${attributionWarnings.length})`}>
            <Stack gap="xs">
              {attributionWarnings.map((w, idx) => (
                <Text key={`attr-warn-${idx}`} size="xs">{`• ${w}`}</Text>
              ))}
            </Stack>
          </Callout>
        ) : null}
        {groupMetrics.length > 0 ? (
          <Stack gap="xs">
            <Text size="xs" weight="semibold" muted>按 Group 汇总</Text>
            {groupMetrics.map((gm) => (
              <Row key={gm.groupId} justify="between" align="center" wrap>
                <Row gap="xs" align="center" wrap>
                  <Text size="sm" weight="medium">{gm.groupName}</Text>
                  <Badge tone={gm.blindSpotMembers > 0 ? 'warning' : 'success'}>
                    {`覆盖 ${gm.attributedMembers}/${gm.totalMembers}`}
                  </Badge>
                  {gm.blindSpotMembers > 0 ? (
                    <Badge tone="neutral">{`盲区 ${gm.blindSpotMembers}`}</Badge>
                  ) : null}
                </Row>
                <Text size="xs" muted>
                  {`总 Token ${formatNumber(gm.breakdown.totalTokens)} · 输入 ${formatNumber(gm.breakdown.inputTokens)} · 输出 ${formatNumber(gm.breakdown.outputTokens)}`}
                </Text>
              </Row>
            ))}
          </Stack>
        ) : null}

        {botMetrics.length > 0 ? (
          <Stack gap="xs">
            <Text size="xs" weight="semibold" muted>{`按 Bot 明细 (${botMetrics.length})`}</Text>
            {botMetrics.map((bot) => (
              <Stack key={bot.botId} gap="xs">
                <Row justify="between" align="center" wrap>
                  <Row gap="xs" align="center" wrap>
                    <Text size="sm" weight="medium">{bot.botName}</Text>
                    <Badge tone="neutral">{bot.runtime}</Badge>
                    <Badge tone={confidenceTone(bot.confidence)}>
                      {CONFIDENCE_LABELS[bot.confidence]}
                    </Badge>
                  </Row>
                  <Text size="xs" muted>
                    {bot.tokenDataAvailable
                      ? `总 Token ${formatNumber(bot.breakdown.totalTokens)}`
                      : '未上报 Token'}
                  </Text>
                </Row>
                <Text size="xs" muted>{formatBotBreakdown(bot)}</Text>
              </Stack>
            ))}
          </Stack>
        ) : null}

        <Row justify="between" align="center" wrap>
          {snapshotAt && snapshotAt > 0 ? <RelativeTime at={snapshotAt} muted /> : <Text size="xs" muted>本地只读快照</Text>}
          <Button size="xs" variant="outline" disabled={isLoading} onPress={() => void loadUsageMetrics()}>
            刷新归因快照
          </Button>
        </Row>
      </Stack>
    </Card>
  )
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

function renderProviderCollapsible(summary: ProviderUsageSummary, label: string) {
  const status = summary.freshnessStatus
  const fallback = summary.freshnessSource === 'fileMtimeMs'
  const labelText = providerStatusLabel(summary)
  const alert = isProviderAlert(summary)
  const time = (ms: number | null | undefined) => (ms == null ? '—' : new Date(ms).toLocaleString())
  const scanAgeMinutes =
    summary.scanAgeMinutes ??
    (summary.freshnessAgeMs != null && summary.freshnessAgeMs >= 0
      ? Math.round(summary.freshnessAgeMs / 60000)
      : null)
  const items = [
    { label: '扫描开始', value: time(summary.lastScanStartedAt) },
    { label: '扫描完成', value: time(summary.lastScanCompletedAt) },
    { label: '扫描距今', value: formatScanAge(scanAgeMinutes) },
    ...(summary.sourceLatestMtimeMs != null
      ? [
          {
            label: '源会话最近活动',
            value:
              summary.sourceNewerThanSnapshot && summary.sourceLagMinutes != null
                ? `${time(summary.sourceLatestMtimeMs)}（领先快照 ${formatDurationMinutes(summary.sourceLagMinutes)}）`
                : time(summary.sourceLatestMtimeMs)
          }
        ]
      : []),
    { label: fallback ? '文件修改时间（回退依据）' : '文件修改时间', value: time(summary.fileMtimeMs) },
    {
      label: '全部覆盖',
      value: summary.overallFirstDate ? `${summary.overallFirstDate} 至 ${summary.overallLastDate}` : '—'
    },
    { label: '近窗有记录日期', value: summary.windowDates.join('、') || '—' },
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

  const sectionKey = `metrics.provider.${summary.provider}`
  const triggerKey = alert
    ? `${summary.freshnessStatus}:${summary.lastScanError ?? ''}:${summary.sourceLagMinutes ?? ''}`
    : ''
  return (
    <Collapsible
      title={label}
      description={`${labelText} · 近 ${summary.daysWindow} 天 · 总 Token ${formatNumber(summary.totalTokens)}`}
      open={isSectionOpen(sectionKey, triggerKey)}
      onChange={(next) => setSectionOpen(sectionKey, next, triggerKey)}
    >
      <Stack gap="sm">
        <Callout tone={providerStatusTone(status)} title={labelText}>
          <Text size="xs">{summary.note ?? '仅统计有记录的日期，缺日不补零。'}</Text>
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
  const l3HasError = Boolean(usage && usage.l3.status !== 'ok' && usage.l3.status !== 'missing')
  const l3TriggerKey = usage && l3HasError ? usage.l3.status : ''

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
          {renderGroupAndBotOverview(
            usage.groupMetrics ?? [],
            usage.botMetrics ?? [],
            usage.attributionWarnings ?? [],
            usage.attributionSnapshotAt ?? usage.refreshedAt,
            isLoading
          )}

          <Card title="用量与健康结论" description="近 7 天本地快照摘要；详细指标与统计口径已折叠，异常自动展开">
            <Stack gap="sm">
              {providers.map(({ key, shortLabel, summary }) => (
                <Row key={key} justify="between" align="center" wrap>
                  <Row gap="xs" align="center" wrap>
                    <Text size="sm" weight="medium">{shortLabel}</Text>
                    <Badge tone={providerStatusTone(summary.freshnessStatus)}>
                      {providerStatusLabel(summary)}
                    </Badge>
                  </Row>
                  <Text size="xs" muted>
                    {`总 Token ${formatNumber(summary.totalTokens)} · 缓存 ${formatPercent(summary.cacheReadRatio)}`}
                  </Text>
                </Row>
              ))}

              <Row justify="between" align="center" wrap>
                <Text size="xs">
                  {`全局 Skills：${usage.globalSkillsCount} · L3：${
                    usage.l3.status === 'ok'
                      ? `正文 ${formatNumber(usage.l3.totalChars)} · 指针净省 ${formatNumber(usage.l3.savedChars)} 字符`
                      : l3StatusMessage(usage.l3.status)
                  }`}
                </Text>
                <Badge tone={usage.globalSkillsWarning ? 'warning' : 'success'}>
                  {usage.globalSkillsWarning
                    ? `超出阈值 (>${usage.globalSkillsThreshold})`
                    : `健康 (≤${usage.globalSkillsThreshold})`}
                </Badge>
              </Row>

              <Row justify="between" align="center" wrap>
                {usage.refreshedAt > 0 ? <RelativeTime at={usage.refreshedAt} muted /> : <Text size="xs" muted>本地只读快照</Text>}
                {usage.globalSkillsWarning ? (
                  <Button size="xs" onPress={() => set(activeTab, 'skills')}>
                    前往 Skill 治理
                  </Button>
                ) : (
                  <Button size="xs" variant="outline" disabled={isLoading} onPress={() => void loadUsageMetrics()}>
                    刷新本地快照
                  </Button>
                )}
              </Row>
            </Stack>
          </Card>

          {usage.globalSkillsWarning ? (
            <Callout tone="warning" title="建议精简全局 Skills">
              <Text size="xs">
                {`全局技能目录超过 ${usage.globalSkillsThreshold} 个会增加系统提示词体积并稀释缓存命中率，建议在「Skill 治理」中归档低频技能至 Vault 并按 Bot 角色投影。`}
              </Text>
            </Callout>
          ) : null}

          {l3HasError ? (
            <Callout tone="warning" title="L3 只读快照异常">
              <Text size="xs">{l3StatusMessage(usage.l3.status)}</Text>
            </Callout>
          ) : null}

          {usage.providerCoverage?.available && usage.providerCoverage.uncoveredBots > 0 ? (
            <Callout
              tone="warning"
              title={`Provider 覆盖盲区 · 已覆盖 ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`}
            >
              <Text size="xs">
                {`已覆盖：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}；未覆盖：${usage.providerCoverage.uncoveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、')}（Orca 本地聚合文件不含这些运行时）。`}
              </Text>
            </Callout>
          ) : null}

          {renderProviderCollapsible(usage.claude, 'Claude 用量与缓存')}
          {renderProviderCollapsible(usage.codex, 'Codex 用量与缓存')}
          {usage.opencode?.available ? renderProviderCollapsible(usage.opencode, 'OpenCode 用量与缓存') : null}

          <Collapsible
            title="L3 趋势、作者贡献与 SSOT 明细"
            description="UTC 日历日 · upsert 现态，每篇仅计首次创建和最后变更（含新建）"
            open={isSectionOpen('metrics.l3', l3TriggerKey)}
            onChange={(next) => setSectionOpen('metrics.l3', next, l3TriggerKey)}
          >
            {usage.l3.status === 'ok' ? (
              <Stack gap="sm">
                <KeyValue
                  label="近 7 天"
                  items={usage.l3.days.map((d) => ({
                    label: d.day,
                    value: `新增 ${d.created} · 变更 ${d.updated}`
                  }))}
                />
                <Text size="sm">
                  {`正文 ${formatNumber(usage.l3.totalChars)} · 指针净省 ${formatNumber(usage.l3.savedChars)} 字符（JS UTF-16）`}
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
                    {`${s.scope} · v${s.version} · ${new Date(s.updated_at).toISOString()}${s.goalMissing ? ' · 缺 goal' : ''}`}
                  </Text>
                ))}
              </Stack>
            ) : (
              <Text size="xs">{l3StatusMessage(usage.l3.status)}</Text>
            )}
          </Collapsible>

          <Collapsible
            title="统计口径与覆盖说明"
            description="本地聚合文件口径差异、Provider 覆盖范围与采集说明"
            open={isSectionOpen('metrics.footnote')}
            onChange={(next) => setSectionOpen('metrics.footnote', next)}
          >
            <Stack gap="xs">
              {usage.providerCoverage?.available && usage.providerCoverage.uncoveredBots === 0 ? (
                <Callout
                  tone="success"
                  title={`Provider 覆盖完整 · ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`}
                >
                  <Text size="xs">
                    {`已覆盖活跃运行时：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}。`}
                  </Text>
                </Callout>
              ) : null}
              <Text size="xs" muted>{`全局技能目录：${usage.skillsDir}`}</Text>
              <Text size="xs" muted>
                Provider 聚合区读取本机全量 Orca 原生聚合文件（Claude / Codex / OpenCode），与 Orca 原生页默认 scope=orca 过滤及 Codex cachedInputTokens 包含口径可能存在差异；上方「Group &amp; Bot Token 概览」额外只读解析 Pi 会话 JSONL 的 message.usage 元数据（不读对话正文），Antigravity 因运行时未上报 Token 仍诚实标注盲区。刷新仅重读本地快照，请从 Orca 原生用量入口触发采集。
              </Text>
            </Stack>
          </Collapsible>
        </Stack>
      )}
    </Stack>
  )
}
