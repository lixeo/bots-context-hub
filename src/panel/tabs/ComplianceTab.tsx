// Tab 3: Bot MCP & L1 compliance audit with compact summary bar, folded secondary cards, and auto-expanded previews/alerts.
import {
  Badge,
  Button,
  Callout,
  Card,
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
  mcpLabels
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

function mcpBadgeTone(bot: BotComplianceItem): 'success' | 'warning' | 'danger' | 'neutral' {
  if (bot.mcpStatus === 'attached_current') return 'success'
  if (bot.mcpStatus === 'misconfigured') return 'danger'
  return 'warning'
}

function l1BadgeTone(status: BotComplianceItem['l1Status']): 'success' | 'warning' | 'neutral' {
  if (status === 'matched') return 'success'
  if (status === 'unknown') return 'neutral'
  return 'warning'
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
  if (read(complianceLoading)) return <Spinner label="正在核验活跃 Bot 的 MCP 和 L1" />
  if (!audit) {
    return (
      <Callout tone="warning" title={read(complianceError) ? '合规检查失败' : '暂无合规检查数据'}>
        <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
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
    <Stack gap="md">
      <Card
        title="规范与接入总览"
        description="L1 以受管技能包指纹匹配为准；支持一键原子迁移至稳定 Shim（跨升级零漂移，新会话生效）"
      >
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Text size="sm" weight="medium">
              {`活跃 ${active.length} · 稳定入口 ${shimAttachedCount} · 待迁移/待修复 ${pendingFixCount}`}
            </Text>
            <Badge tone={audit.shimReady ? 'success' : audit.nodeMeetsRequirement ? 'neutral' : 'warning'}>
              {audit.shimReady ? '稳定 Shim 就绪' : audit.nodeMeetsRequirement ? 'Node 24+ 就绪' : '运行时受限'}
            </Badge>
          </Row>

          <Row justify="between" align="center" wrap>
            <Text size="xs" muted>
              {`MCP 当前 ${mcpAttachedCurrentCount}/${active.length} · L1 匹配 ${l1MatchedCount}/${active.length}${mcpStaleCount > 0 ? ` · 旧版 ${mcpStaleCount}` : ''}`}
            </Text>
            {migrateTargets.length > 0 ? (
              <Row gap="xs" wrap align="center">
                <Button size="xs" disabled={isMigrationBusy} onPress={() => void requestMigrationPreview(migrateTargets)}>
                  预览一键迁移 / 接入
                </Button>
                <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => selectMigrateIds([])}>
                  清空迁移选择
                </Button>
              </Row>
            ) : staleMigrateIds.length > 0 ? (
              <Button size="xs" disabled={isMigrationBusy} onPress={() => selectMigrateIds(staleMigrateIds)}>
                全选旧版待迁移
              </Button>
            ) : migrateCandidates.length > 0 ? (
              <Button
                size="xs"
                disabled={isMigrationBusy}
                onPress={() => selectMigrateIds(migrateCandidates.map(getComplianceBotKey))}
              >
                全选待迁移 / 接入
              </Button>
            ) : (
              <Button size="xs" variant="outline" onPress={() => void loadComplianceAudit()}>
                重新检查 Bot 清单
              </Button>
            )}
          </Row>
        </Stack>
      </Card>

      {!audit.activeBotCheckAvailable ? (
        <Callout tone="warning" title="无法获取本机活跃 Bot 清单">
          <Stack gap="xs">
            {diskHints ? <Text size="xs">{`${diskHints} 个目录发现私有配置，运行态未知`}</Text> : null}
            <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
          </Stack>
        </Callout>
      ) : null}

      {!audit.nodeMeetsRequirement ? (
        <Callout tone="warning" title="未检测到满足要求的 Node.js 24+ 运行时">
          <Text size="xs">{audit.nodeIssueReason ?? '请配置 BOTS_CONTEXT_HUB_NODE_PATH 后刷新。'}</Text>
        </Callout>
      ) : null}

      {cmdErr ? <Callout tone="warning" title="无法生成命令"><Text size="xs">{cmdErr}</Text></Callout> : null}
      {migErr ? <Callout tone="danger" title="一键迁移未完成"><Text size="xs">{migErr}</Text></Callout> : null}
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
                撤销本次迁移
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      <Card title={`活跃 Bot 清单 (${active.length})`} description="首屏仅展示名称、状态徽章与核心动作；详细路径与诊断按需展开">
        <Stack gap="sm">
          <Select
            label="接入筛选"
            value={filter}
            onChange={(val) => set(complianceFilter, val)}
            options={[
              { value: 'all', label: '全部活跃' },
              { value: 'mcp', label: '缺 MCP / 旧版待升级' },
              { value: 'stale', label: '仅旧版待升级' },
              { value: 'l1', label: '缺 L1' },
              { value: 'either', label: '缺任一' }
            ]}
          />
          {!visible.length ? <Text size="xs">没有符合筛选条件的活跃 Bot</Text> : null}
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
            const botAlert = isBotAlert(bot)
            const botSectionKey = `compliance.bot.${id}`
            const botTriggerKey = botAlert ? `${bot.mcpStatus}:${bot.issue ?? ''}` : ''

            return (
              <Stack key={id} gap="xs">
                <Row justify="between" align="center" wrap>
                  <Text weight="semibold" size="sm">{bot.botName}</Text>
                  <Row gap="xs" wrap>
                    <Badge tone={mcpBadgeTone(bot)}>{`MCP · ${mcpDisplay}`}</Badge>
                    <Badge tone={l1BadgeTone(bot.l1Status)}>{`L1 · ${l1Labels[bot.l1Status]}`}</Badge>
                  </Row>
                </Row>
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
                      {`${migrateChecked ? '取消' : '勾选'}一键迁移/接入 · ${id}`}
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
                        clearLocalCommand()
                        set(activeTab, 'skills')
                      }}
                    >
                      {`前往 L1 投影 · ${id}`}
                    </Button>
                  ) : null}
                </Row>
                <Collapsible
                  title={`详情与诊断 · ${id}`}
                  open={isSectionOpen(botSectionKey, botTriggerKey)}
                  onChange={(next) => setSectionOpen(botSectionKey, next, botTriggerKey)}
                >
                  <Stack gap="xs">
                    <Text size="xs" muted>{`标识与目录：${formatComplianceBotLabel(bot)}`}</Text>
                    <Text size="xs">{`MCP 详情：${mcpDisplay}`}</Text>
                    <Text size="xs">{`L1 详情：${l1Labels[bot.l1Status]}`}</Text>
                    {bot.serviceName || bot.transport ? (
                      <Text size="xs" muted>{`服务：${bot.serviceName ?? '—'} · 传输：${bot.transport ?? '—'}`}</Text>
                    ) : null}
                  </Stack>
                </Collapsible>
              </Stack>
            )
          })}
        </Stack>
      </Card>

      <Collapsible
        title={`迁移策略、自动开关与回滚 (${migrateTargets.length})`}
        description={`写入前自动 0600 备份与 SHA-256 校验 · 自动迁移：${audit.autoMigrateStaleOnActivate ? '已开' : '默认关'}`}
        open={isSectionOpen('compliance.migration', migrationTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.migration', next, migrationTriggerKey)}
      >
        <Stack gap="xs">
          <Text size="xs" muted>
            仅改 bots-context-hub 条目，不碰其他 MCP 服务、凭据与 SOUL.md；变更对新会话生效，支持一键撤销。
          </Text>
          <Row gap="xs" wrap align="center">
            <Button
              size="xs"
              variant="outline"
              disabled={read(policyBusy)}
              onPress={() => void toggleAutoMigratePolicy(!audit.autoMigrateStaleOnActivate)}
            >
              {`插件升级时自动迁移存量旧版挂载（${audit.autoMigrateStaleOnActivate ? '已开' : '默认关'}）`}
            </Button>
            {rollbackTxId && !(migNotice?.canRollback && migNotice.txId === rollbackTxId) ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={isMigrationBusy}
                onPress={() => void rollbackMigrationByTxId(rollbackTxId)}
              >
                撤销上次迁移
              </Button>
            ) : null}
          </Row>
          {migrationPreview ? (
            <Callout tone="warning" title={`Dry-Run 迁移预览（${migrationPreview.items.length} 个 Bot）`}>
              <Stack gap="xs">
                <Text size="xs">
                  {migrationPreview.items
                    .map((item) => `${item.botName}: ${item.beforeMode} → ${item.afterMode} (${item.action})`)
                    .join('；')}
                </Text>
                <Text size="xs" muted>
                  {`${migrationPreview.usesElectronFallback ? '使用内置 Electron (ELECTRON_RUN_AS_NODE=1) 回退运行；' : ''}变更对新会话生效，支持一键撤销。`}
                </Text>
                <Row gap="xs" wrap>
                  <Button size="xs" disabled={isMigrationBusy} onPress={() => void confirmMigration()}>
                    确认执行迁移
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
        title="子 Worker 只读 CLI"
        description={
          audit.nodeMeetsRequirement
            ? `${audit.runtimeKind === 'electron' ? 'Electron (RunAsNode)' : 'Node'} v${audit.nodeVersion} · ${audit.commandShellKind}${audit.shimReady ? ' · 稳定 Shim 就绪' : ''}`
            : '未检测到满足要求的 Node.js 24+ 运行时'
        }
        open={isSectionOpen('compliance.cli', cliTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.cli', next, cliTriggerKey)}
      >
        <Stack gap="xs">
          <Text size="xs" muted>父 Bot 写入，子 Worker 按句柄分段读取。替换示例句柄即可。</Text>
          {!audit.workerCliReadable && !audit.shimReady ? (
            <Text size="xs">mcp/cli.mjs 缺失或不可读，无法生成派工命令。</Text>
          ) : null}
          {audit.nodeMeetsRequirement && audit.canGenerateWorkerCliCommand ? (
            <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'worker' })}>
              查看 Worker 命令（仅用于本机复制）
            </Button>
          ) : null}
          {local?.kind === 'worker' ? <CodeView code={local.code} language="sh" label="Worker 只读调用" wrap /> : null}
        </Stack>
      </Collapsible>

      <Collapsible
        title={`增量接入命令 (${targets.length})`}
        description="仅限已选且确认缺 MCP 的活跃 Bot，生成前重新核验"
        open={isSectionOpen('compliance.register', registerTriggerKey)}
        onChange={(next) => setSectionOpen('compliance.register', next, registerTriggerKey)}
      >
        <Stack gap="xs">
          {!audit.serverScriptReadable ? <Text size="xs">mcp/server.mjs 缺失或不可读，已禁用接入。</Text> : null}
          {targets.length ? (
            <Button
              size="xs"
              disabled={loading}
              onPress={() => void showLocalCommand({ kind: 'register', botIds: targets })}
            >
              查看接入命令（仅用于本机复制）
            </Button>
          ) : (
            <Text size="xs">尚未选择接入目标</Text>
          )}
          {local?.kind === 'register' ? (
            <CodeView code={local.code} language="sh" label="orca bot tools add 命令" wrap />
          ) : null}
          {targets.length ? (
            <Button size="xs" variant="ghost" onPress={() => selectMountIds([])}>清空接入选择</Button>
          ) : null}
        </Stack>
      </Collapsible>

      {reattachCandidates.length > 0 || reattachTargets.length > 0 ? (
        <Collapsible
          title={`升级重挂命令 (${reattachTargets.length})`}
          description="先 rm 旧版 bots-context-hub 再 add 当前版，仅限已选旧版挂载的活跃 Bot"
          open={isSectionOpen('compliance.reattach', reattachTriggerKey)}
          onChange={(next) => setSectionOpen('compliance.reattach', next, reattachTriggerKey)}
        >
          <Stack gap="xs">
            {reattachTargets.length ? (
              <Button
                size="xs"
                disabled={loading}
                onPress={() => void showLocalCommand({ kind: 'reattach', botIds: reattachTargets })}
              >
                查看升级重挂命令（仅用于本机复制）
              </Button>
            ) : (
              <Text size="xs">尚未选择待升级重挂的 Bot</Text>
            )}
            {local?.kind === 'reattach' ? (
              <CodeView code={local.code} language="sh" label="orca bot tools rm + add 升级重挂命令" wrap />
            ) : null}
            {reattachTargets.length ? (
              <Button size="xs" variant="ghost" onPress={() => selectReattachIds([])}>清空升级选择</Button>
            ) : null}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}
