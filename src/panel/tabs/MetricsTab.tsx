// Tab 2: Token & Skill usage metrics (Claude, Codex, OpenCode, L3 savings, provider coverage).
import {
  Badge,
  Button,
  Callout,
  Card,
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
import type { ProviderUsageSummary } from '../../protocol'
import {
  formatDurationMinutes,
  formatNumber,
  formatPercent,
  formatScanAge,
  freshnessLabels
} from '../format'
import { activeTab, usageAtom, usageError, usageLoading } from '../state'
import { loadUsageMetrics } from '../usage-actions'

function renderProviderCard(summary: ProviderUsageSummary, label: string) {
  const status = summary.freshnessStatus
  const fallback = summary.freshnessSource === 'fileMtimeMs'
  const labelText = fallback ? freshnessLabels[status].replace('扫描新鲜', '文件近期更新') : freshnessLabels[status]
  const time = (ms: number | null | undefined) => ms == null ? '—' : new Date(ms).toLocaleString()
  const scanAgeMinutes = summary.scanAgeMinutes ?? (
    summary.freshnessAgeMs != null && summary.freshnessAgeMs >= 0
      ? Math.round(summary.freshnessAgeMs / 60000)
      : null
  )
  const items = [
    { label: '扫描开始', value: time(summary.lastScanStartedAt) },
    { label: '扫描完成', value: time(summary.lastScanCompletedAt) },
    { label: '扫描距今', value: formatScanAge(scanAgeMinutes) },
    ...(summary.sourceLatestMtimeMs != null
      ? [{
          label: '源会话最近活动',
          value: summary.sourceNewerThanSnapshot && summary.sourceLagMinutes != null
            ? `${time(summary.sourceLatestMtimeMs)}（领先快照 ${formatDurationMinutes(summary.sourceLagMinutes)}）`
            : time(summary.sourceLatestMtimeMs)
        }]
      : []),
    { label: fallback ? '文件修改时间（回退依据）' : '文件修改时间', value: time(summary.fileMtimeMs) },
    { label: '全部覆盖', value: summary.overallFirstDate ? `${summary.overallFirstDate} 至 ${summary.overallLastDate}` : '—' },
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

  return (
    <Card title={label} description={`近 ${summary.daysWindow} 天本地日历只读聚合`}>
      <Stack gap="sm">
        <Callout tone={status === 'fresh' ? 'success' : status === 'no_recent_activity' ? 'neutral'
          : status === 'stale_48h' || status === 'scan_error' ? 'danger' : 'warning'} title={labelText}>
          <Text size="xs">{summary.note ?? '仅统计有记录的日期，缺日不补零。'}</Text>
        </Callout>
        <KeyValue label={`${label} 统计`} items={items} />
      </Stack>
    </Card>
  )
}

export function renderMetricsTab() {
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
                  <Stack gap="xs">
                    <Text size="xs">
                      {`全局技能目录超过 ${usage.globalSkillsThreshold} 个会增加系统提示词体积并稀释缓存命中率，建议在「Skill 治理」中归档低频技能至 Vault 并按 Bot 角色投影。`}
                    </Text>
                    <Button size="xs" variant="outline" onPress={() => set(activeTab, 'skills')}>
                      前往 Skill 治理
                    </Button>
                  </Stack>
                </Callout>
              ) : (
                <Row justify="between" align="center" wrap>
                  <Text muted size="xs">
                    全局技能数量处于合理范围，提示词基线负担可控。
                  </Text>
                  <Button size="xs" variant="ghost" onPress={() => set(activeTab, 'skills')}>
                    打开 Skill 治理
                  </Button>
                </Row>
              )}
            </Stack>
          </Card>

          <Card title="L3 趋势与健康" description="UTC 日历日 · upsert 现态，每篇仅计首次创建和最后变更（含新建）">
            {usage.l3.status === 'ok' ? (
              <Stack gap="sm">
                <KeyValue label="近 7 天" items={usage.l3.days.map(d => ({
                  label: d.day, value: `新增 ${d.created} · 变更 ${d.updated}`
                }))} />
                <Text size="sm">{`正文 ${formatNumber(usage.l3.totalChars)} · 指针净省 ${formatNumber(usage.l3.savedChars)} 字符（JS UTF-16）`}</Text>
                <KeyValue label="作者贡献" items={[
                  { label: '未标注', value: `${usage.l3.missingAuthors} 篇` },
                  ...usage.l3.authors.map(a => ({ label: a.name, value: `${a.count} 篇` }))
                ]} />
                <Heading level={3}>当前 SSOT</Heading>
                {usage.l3.ssots.map(s => (
                  <Text key={s.scope} size="xs">{`${s.scope} · v${s.version} · ${new Date(s.updated_at).toISOString()}${s.goalMissing ? ' · 缺 goal' : ''}`}</Text>
                ))}
              </Stack>
            ) : <Text size="xs">{usage.l3.status === 'missing' ? '尚未建库' :
              usage.l3.status === 'wal_unavailable' ? 'WAL 文件异常，无法读取快照。' :
              usage.l3.status === 'snapshot_unsupported' ? '非 WAL 库需要内置 node:sqlite 的 Node 24+ 运行时。' :
              usage.l3.status === 'snapshot_unstable' ? '数据库或回滚日志暂不稳定，未取得快照，请稍后刷新。' :
              usage.l3.status === 'budget_exceeded' ? '统计超过只读预算，未展示部分结果' : 'L3 读取失败'}</Text>}
          </Card>
          <Row justify="between" align="center">
            <Text muted size="xs">本地快照与覆盖说明</Text>
            {usage.refreshedAt > 0 ? <RelativeTime at={usage.refreshedAt} muted /> : null}
          </Row>
          {usage.providerCoverage?.available ? (
            <Callout
              tone={usage.providerCoverage.uncoveredBots > 0 ? 'warning' : 'success'}
              title={
                usage.providerCoverage.uncoveredBots > 0
                  ? `Provider 覆盖盲区 · 已覆盖 ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`
                  : `Provider 覆盖完整 · ${usage.providerCoverage.coveredBots}/${usage.providerCoverage.totalActiveBots} 个活跃 Bot`
              }
            >
              <Text size="xs">
                {usage.providerCoverage.uncoveredBots > 0
                  ? `已覆盖：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}；未覆盖：${usage.providerCoverage.uncoveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、')}（Orca 本地聚合文件不含这些运行时）。`
                  : `已覆盖活跃运行时：${usage.providerCoverage.coveredByProvider.map((p) => `${p.provider} ${p.count}`).join('、') || '无'}。`}
              </Text>
            </Callout>
          ) : null}
          <Text size="xs" muted>
            本页读取本机全量本地聚合文件（Claude / Codex / OpenCode），与 Orca 原生页默认 scope=orca 过滤及 Codex cachedInputTokens 包含口径可能存在差异。Pi 1.10.0+ 支持 MCP 但与 Antigravity 均尚未纳入本地用量聚合；刷新仅重读本地快照，请从 Orca 原生用量入口触发采集。
          </Text>
          {renderProviderCard(usage.claude, 'Claude 用量与缓存')}
          {renderProviderCard(usage.codex, 'Codex 用量与缓存')}
          {usage.opencode?.available ? renderProviderCard(usage.opencode, 'OpenCode 用量与缓存') : null}
        </Stack>
      )}
    </Stack>
  )
}
