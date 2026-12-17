// Single-Bot compliance audit, migration, rollback, auto-policy, and local CLI commands (280px compact).
import {
  Badge,
  Button,
  Callout,
  CodeView,
  Collapsible,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import type { BotComplianceItem } from '../../protocol'
import { CompactRow, CompactSection } from '../components/CompactUi'
import {
  clearLocalCommand,
  confirmMigration,
  loadComplianceAudit,
  requestMigrationPreview,
  rollbackMigrationByTxId,
  selectMigrateIds,
  selectMountIds,
  selectReattachIds,
  showLocalCommand,
  toggleAutoMigratePolicy
} from '../compliance-actions'
import {
  formatComplianceBotLabel,
  getComplianceBotKey,
  l1Labels,
  mcpLabels,
  shortL1Badge,
  shortMcpBadge
} from '../format'
import {
  invalidatePendingSkillPreviews,
  skillActionsUnavailable
} from '../skills-actions'
import {
  activeTab,
  commandError,
  commandLoading,
  complianceAtom,
  complianceError,
  complianceFilter,
  complianceLoading,
  isSectionOpen,
  localCommand,
  migrationBusy,
  migrationError,
  migrationNotice,
  pendingMigrationPreview,
  policyBusy,
  projectionJumpSeqAtom,
  revokePreview,
  selectedMigrateIds,
  selectedMountIds,
  selectedProjectionBotHandle,
  selectedProjectionProfile,
  selectedReattachIds,
  setSectionOpen,
  skillsInventoryAtom
} from '../state'

function formatBotMcpDisplay(bot: BotComplianceItem): string {
  const modeSuffix =
    bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'shim'
      ? '（via=shim）'
      : bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'direct'
        ? '（direct）'
        : ''
  if (bot.issue === 'unknown_with_disk_config') return '发现私有配置，运行态未知，请人工检查'
  if (bot.issue === 'runtime_unavailable') return '运行时/CLI 暂不可用，请稍后刷新'
  return `${mcpLabels[bot.mcpStatus]}${modeSuffix}${bot.issue === 'timeout' ? '（超时）' : ''}`
}

function isBotAlert(bot: BotComplianceItem): boolean {
  return (
    bot.mcpStatus === 'misconfigured' ||
    bot.issue === 'unknown_with_disk_config' ||
    bot.issue === 'runtime_unavailable' ||
    bot.issue === 'timeout' ||
    bot.issue === 'other_source'
  )
}

export function renderComplianceTab() {
  const audit = read(complianceAtom)
  if (read(complianceLoading)) return <Spinner label="核验活跃 Bot" />
  if (!audit) {
    return (
      <Callout tone="warning" title={read(complianceError) ? '合规检查失败' : '暂无合规数据'}>
        <Button size="xs" onPress={() => void loadComplianceAudit()}>重试</Button>
      </Callout>
    )
  }

  const filter = read(complianceFilter)
  const diskHints = audit.bots.filter((bot) => bot.issue === 'unknown_with_disk_config').length
  const active = audit.activeBotCheckAvailable ? audit.bots.filter((bot) => bot.activeInOrca) : []
  const mcpAttachedCurrentCount =
    audit.mcpAttachedCurrent ?? active.filter((bot) => bot.mcpStatus === 'attached_current').length
  const shimAttachedCount = active.filter(
    (bot) => bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'shim'
  ).length
  const mcpStaleCount =
    audit.mcpStaleVersion ?? active.filter((bot) => bot.mcpStatus === 'attached_stale_version').length
  const l1MatchedCount = audit.l1Matched ?? active.filter((bot) => bot.l1Status === 'matched').length
  const pendingFixCount = active.filter(
    (bot) => bot.mcpStatus !== 'attached_current' || bot.l1Status !== 'matched' || Boolean(bot.canMigrateToShim)
  ).length

  const visible = active.filter((bot) => {
    const missingMcp = bot.mcpStatus === 'missing'
    const staleMcp = bot.mcpStatus === 'attached_stale_version'
    const l1Missing = bot.l1Status === 'missing'
    if (filter === 'all') return true
    if (filter === 'mcp') return missingMcp || staleMcp
    if (filter === 'stale') return staleMcp
    if (filter === 'l1') return l1Missing
    return missingMcp || staleMcp || l1Missing
  })

  const candidates =
    audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
      ? active.filter((bot) => bot.botId && bot.mcpStatus === 'missing' && bot.canGenerateRegisterCommand)
      : []
  const reattachCandidates =
    audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
      ? active.filter(
          (bot) =>
            bot.botId &&
            bot.mcpStatus === 'attached_stale_version' &&
            (bot.canGenerateReattachCommand ?? true)
        )
      : []
  const migrateCandidates = audit.nodeMeetsRequirement
    ? active.filter((bot) => bot.botId && bot.canMigrateToShim)
    : []

  const selected = read(selectedMountIds)
  const targets = candidates.map(getComplianceBotKey).filter((id) => selected.includes(id))
  const selectedReattach = read(selectedReattachIds)
  const reattachTargets = reattachCandidates.map(getComplianceBotKey).filter((id) => selectedReattach.includes(id))
  const selectedMigrate = read(selectedMigrateIds)
  const migrateTargets = migrateCandidates.map(getComplianceBotKey).filter((id) => selectedMigrate.includes(id))

  const migrationPreview = read(pendingMigrationPreview)
  const isMigrationBusy = read(migrationBusy)
  const migErr = read(migrationError)
  const migNotice = read(migrationNotice)
  const cmdErr = read(commandError)
  const rollbackTxId =
    migNotice?.canRollback && migNotice.txId
      ? migNotice.txId
      : audit.latestMigration?.canRollback
        ? audit.latestMigration.txId
        : null
  const local = read(localCommand)
  const loading = read(commandLoading)
  const inventory = read(skillsInventoryAtom)

  const staleMigrateIds = migrateCandidates
    .filter((b) => b.mcpStatus === 'attached_stale_version')
    .map(getComplianceBotKey)
  const cliHasIssue = !audit.nodeMeetsRequirement || (!audit.workerCliReadable && !audit.shimReady)
  const migrationTriggerKey = migrationPreview
    ? `preview:${migrationPreview.previewToken}`
    : migErr
      ? `err:${migErr}`
      : ''
  const cliTriggerKey =
    local?.kind === 'worker'
      ? `cmd:${local.code}`
      : cliHasIssue
        ? `issue:${audit.nodeMeetsRequirement}:${audit.workerCliReadable}:${audit.shimReady}`
        : ''
  const registerTriggerKey =
    local?.kind === 'register'
      ? `cmd:${local.code}`
      : targets.length > 0
        ? `targets:${targets.join(',')}`
        : !audit.serverScriptReadable
          ? 'script_unreadable'
          : ''
  const reattachTriggerKey =
    local?.kind === 'reattach'
      ? `cmd:${local.code}`
      : reattachTargets.length > 0
        ? `targets:${reattachTargets.join(',')}`
        : ''

  return (
    <Stack gap="sm">
      <CompactSection
        title="单 Bot 规范总览"
        badge={
          <Badge tone={audit.shimReady ? 'success' : audit.nodeMeetsRequirement ? 'neutral' : 'warning'}>
            {audit.shimReady ? 'Shim就绪' : audit.nodeMeetsRequirement ? 'Node24+' : '受限'}
          </Badge>
        }
      >
        <Text size="xs" muted>
          {`活跃 ${active.length} · Shim ${shimAttachedCount} · 待修 ${pendingFixCount}`}
        </Text>
        <Text size="xs" muted>
          {`MCP ${mcpAttachedCurrentCount}/${active.length} · L1 ${l1MatchedCount}/${active.length}${mcpStaleCount > 0 ? ` · 旧版 ${mcpStaleCount}` : ''}`}
        </Text>
        <Row gap="xs" wrap align="center">
          {migrateTargets.length > 0 ? (
            <>
              <Button
                size="xs"
                tooltip="预览一键原子迁移/接入稳定 Shim"
                disabled={isMigrationBusy}
                onPress={() => void requestMigrationPreview(migrateTargets)}
              >
                预览迁移
              </Button>
              <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => selectMigrateIds([])}>
                清空选择
              </Button>
            </>
          ) : staleMigrateIds.length > 0 ? (
            <Button size="xs" disabled={isMigrationBusy} onPress={() => selectMigrateIds(staleMigrateIds)}>
              选旧版迁移
            </Button>
          ) : migrateCandidates.length > 0 ? (
            <Button
              size="xs"
              disabled={isMigrationBusy}
              onPress={() => selectMigrateIds(migrateCandidates.map(getComplianceBotKey))}
            >
              选待迁移
            </Button>
          ) : (
            <Button size="xs" variant="outline" onPress={() => void loadComplianceAudit()}>
              重新检查
            </Button>
          )}
        </Row>
      </CompactSection>

      {!audit.activeBotCheckAvailable ? (
        <Callout tone="warning" title="无法获取本机活跃 Bot 清单">
          <Stack gap="xs">
            {diskHints ? <Text size="xs">{`${diskHints} 个目录发现私有配置，运行态未知`}</Text> : null}
            <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查</Button>
          </Stack>
        </Callout>
      ) : null}

      {!audit.nodeMeetsRequirement ? (
        <Callout tone="warning" title="缺少 Node 24+ 运行时">
          <Text size="xs">{audit.nodeIssueReason ?? '请配置 BOTS_CONTEXT_HUB_NODE_PATH 后刷新。'}</Text>
        </Callout>
      ) : null}

      {cmdErr ? <Callout tone="warning" title="无法生成命令"><Text size="xs">{cmdErr}</Text></Callout> : null}
      {migErr ? <Callout tone="danger" title="迁移未完成"><Text size="xs">{migErr}</Text></Callout> : null}
      {migNotice ? (
        <Callout tone="success" title="迁移回执">
          <Stack gap="xs">
            <Text size="xs">{migNotice.message}</Text>
            {migNotice.canRollback && migNotice.txId ? (
              <Button
                size="xs"
                variant="outline"
                disabled={isMigrationBusy}
                onPress={() => void rollbackMigrationByTxId(migNotice.txId!)}
              >
                撤销迁移
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <CompactSection title={`活跃 Bot (${active.length})`}>
        <Select
          label="接入筛选"
          labelHidden
          value={filter}
          onChange={(val) => set(complianceFilter, val)}
          options={[
            { value: 'all', label: '全部活跃' },
            { value: 'mcp', label: '缺 MCP / 旧版' },
            { value: 'stale', label: '仅旧版待升级' },
            { value: 'l1', label: '缺 L1' },
            { value: 'either', label: '缺任一' }
          ]}
        />
        {!visible.length ? <Text size="xs" muted>无匹配活跃 Bot</Text> : null}
        {visible.map((bot) => {
          const id = getComplianceBotKey(bot)
          const checked = selected.includes(id)
          const reattachChecked = selectedReattach.includes(id)
          const migrateChecked = selectedMigrate.includes(id)
          const target =
            inventory?.activeBotCheckAvailable && bot.botId && bot.l1Status === 'missing'
              ? inventory.bots.find((b) => b.activeInOrca && b.botId === bot.botId && b.dirName === bot.dirName)
              : null
          const mcpDisplay = formatBotMcpDisplay(bot)
          const mcp = shortMcpBadge(bot.mcpStatus, bot.canMigrateToShim)
          const l1 = shortL1Badge(bot.l1Status)
          const botAlert = isBotAlert(bot)
          const botSectionKey = `compliance.bot.${id}`
          const botTriggerKey = botAlert ? `${bot.mcpStatus}:${bot.issue ?? ''}` : ''

          return (
            <Stack key={id} gap="xs">
              <CompactRow
                title={bot.botName}
                right={
                  <>
                    <Badge tone={mcp.tone}>{mcp.label}</Badge>
                    <Badge tone={l1.tone}>{l1.label}</Badge>
                  </>
                }
              />
              <Row gap="xs" wrap>
                {migrateCandidates.includes(bot) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={isMigrationBusy}
                    onPress={() =>
                      selectMigrateIds(
                        migrateChecked ? selectedMigrate.filter((key) => key !== id) : [...selectedMigrate, id]
                      )
                    }
                  >
                    {`${migrateChecked ? '取消' : '选'}迁移 · ${id}`}
                  </Button>
                ) : null}
                {candidates.includes(bot) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() =>
                      selectMountIds(checked ? selected.filter((key) => key !== id) : [...selected, id])
                    }
                  >
                    {`${checked ? '取消' : '选择'}接入 · ${id}`}
                  </Button>
                ) : null}
                {reattachCandidates.includes(bot) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() =>
                      selectReattachIds(
                        reattachChecked ? selectedReattach.filter((key) => key !== id) : [...selectedReattach, id]
                      )
                    }
                  >
                    {`${reattachChecked ? '取消' : '选择'}升级重挂 · ${id}`}
                  </Button>
                ) : null}
                {target ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={skillActionsUnavailable()}
                    onPress={() => {
                      invalidatePendingSkillPreviews()
                      set(selectedProjectionBotHandle, target.botHandle)
                      set(selectedProjectionProfile, 'group-common')
                      set(projectionJumpSeqAtom, read(projectionJumpSeqAtom) + 1)
                      clearLocalCommand()
                      set(activeTab, 'skills')
                    }}
                  >
                    {`前往 L1 投影 · ${id}`}
                  </Button>
                ) : null}
              </Row>
              <Collapsible
                title={`详情 · ${id}`}
                open={isSectionOpen(botSectionKey, botTriggerKey)}
                onChange={(next) => setSectionOpen(botSectionKey, next, botTriggerKey)}
              >
                <Stack gap="xs">
                  <Text size="xs" muted>{`标识：${formatComplianceBotLabel(bot)}`}</Text>
                  <Text size="xs">{`MCP：${mcpDisplay}`}</Text>
                  <Text size="xs">{`L1：${l1Labels[bot.l1Status]}`}</Text>
                  {bot.serviceName || bot.transport ? (
                    <Text size="xs" muted>{`服务：${bot.serviceName ?? '—'} · ${bot.transport ?? '—'}`}</Text>
                  ) : null}
                </Stack>
              </Collapsible>
            </Stack>
          )
        })}
      </CompactSection>

      <Collapsible
        title={`迁移策略与回滚 (${migrateTargets.length})`}
        open={isSectionOpen('compliance.migration', migrationTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.migration', next, migrationTriggerKey)}
      >
        <Stack gap="xs">
          <Text size="xs" muted>
            仅改 bots-context-hub 条目，不碰其他 MCP、凭据与 SOUL.md；写入前 0600 备份。
          </Text>
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="outline"
              tooltip="插件升级时自动迁移存量旧版挂载"
              disabled={read(policyBusy)}
              onPress={() => void toggleAutoMigratePolicy(!audit.autoMigrateStaleOnActivate)}
            >
              {`自动迁移：${audit.autoMigrateStaleOnActivate ? '已开' : '默认关'}`}
            </Button>
            {rollbackTxId && !(migNotice?.canRollback && migNotice.txId === rollbackTxId) ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={isMigrationBusy}
                onPress={() => void rollbackMigrationByTxId(rollbackTxId)}
              >
                撤销上次
              </Button>
            ) : null}
          </Row>
          {migrationPreview ? (
            <Callout tone="warning" title={`迁移预览 (${migrationPreview.items.length})`}>
              <Stack gap="xs">
                <Text size="xs">
                  {migrationPreview.items
                    .map((item) => `${item.botName}: ${item.beforeMode} → ${item.afterMode} (${item.action})`)
                    .join('；')}
                </Text>
                <Text size="xs" muted>
                  {`${migrationPreview.usesElectronFallback ? '使用内置 Electron 回退运行；' : ''}变更对新会话生效，支持一键撤销。`}
                </Text>
                <Row gap="xs" wrap>
                  <Button size="xs" disabled={isMigrationBusy} onPress={() => void confirmMigration()}>
                    确认迁移
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={isMigrationBusy}
                    onPress={() => {
                      revokePreview(migrationPreview.previewToken)
                      set(pendingMigrationPreview, null)
                    }}
                  >
                    取消
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : null}
        </Stack>
      </Collapsible>

      <Collapsible
        title="子 Worker CLI"
        open={isSectionOpen('compliance.cli', cliTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.cli', next, cliTriggerKey)}
      >
        <Stack gap="xs">
          <Text size="xs" muted>
            {audit.nodeMeetsRequirement
              ? `${audit.runtimeKind === 'electron' ? 'Electron' : 'Node'} v${audit.nodeVersion} · ${audit.commandShellKind}${audit.shimReady ? ' · Shim 就绪' : ''}`
              : '未检测到 Node 24+ 运行时'}
          </Text>
          {!audit.workerCliReadable && !audit.shimReady ? (
            <Text size="xs">mcp/cli.mjs 缺失或不可读。</Text>
          ) : null}
          {audit.nodeMeetsRequirement && audit.canGenerateWorkerCliCommand ? (
            <Button
              size="xs"
              tooltip="生成本机只读 Worker CLI 命令"
              disabled={loading}
              onPress={() => void showLocalCommand({ kind: 'worker' })}
            >
              查看 Worker 命令
            </Button>
          ) : null}
          {local?.kind === 'worker' ? <CodeView code={local.code} language="sh" label="Worker 只读调用" wrap /> : null}
        </Stack>
      </Collapsible>

      <Collapsible
        title={`增量接入命令 (${targets.length})`}
        open={isSectionOpen('compliance.register', registerTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.register', next, registerTriggerKey)}
      >
        <Stack gap="xs">
          {!audit.serverScriptReadable ? <Text size="xs">mcp/server.mjs 缺失或不可读。</Text> : null}
          {targets.length ? (
            <Button
              size="xs"
              tooltip="生成已选缺 MCP Bot 的接入命令"
              disabled={loading}
              onPress={() => void showLocalCommand({ kind: 'register', botIds: targets })}
            >
              查看接入命令
            </Button>
          ) : (
            <Text size="xs" muted>尚未选择接入目标</Text>
          )}
          {local?.kind === 'register' ? (
            <CodeView code={local.code} language="sh" label="orca bot tools add 命令" wrap />
          ) : null}
          {targets.length ? (
            <Button size="xs" variant="ghost" onPress={() => selectMountIds([])}>清空选择</Button>
          ) : null}
        </Stack>
      </Collapsible>

      {reattachCandidates.length > 0 || reattachTargets.length > 0 ? (
        <Collapsible
          title={`升级重挂命令 (${reattachTargets.length})`}
          open={isSectionOpen('compliance.reattach', reattachTriggerKey)}
          onChange={(next) => setSectionOpen('compliance.reattach', next, reattachTriggerKey)}
        >
          <Stack gap="xs">
            {reattachTargets.length ? (
              <Button
                size="xs"
                tooltip="先 rm 旧版再 add 当前版"
                disabled={loading}
                onPress={() => void showLocalCommand({ kind: 'reattach', botIds: reattachTargets })}
              >
                查看重挂命令
              </Button>
            ) : (
              <Text size="xs" muted>尚未选择升级目标</Text>
            )}
            {local?.kind === 'reattach' ? (
              <CodeView code={local.code} language="sh" label="orca bot tools rm + add 升级重挂命令" wrap />
            ) : null}
            {reattachTargets.length ? (
              <Button size="xs" variant="ghost" onPress={() => selectReattachIds([])}>清空选择</Button>
            ) : null}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}
