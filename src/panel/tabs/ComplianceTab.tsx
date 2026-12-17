// Tab 3: Bot MCP & L1 compliance audit, one-click atomic shim migration/rollback, and CLI fallback.
import {
  Badge,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  KeyValue,
  List,
  ListItem,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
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
  skillsInventoryAtom
} from '../state'

export function renderComplianceTab() {
  const audit = read(complianceAtom)
  if (read(complianceLoading)) return <Spinner label="正在核验活跃 Bot 的 MCP 和 L1" />
  if (!audit) return (
    <Callout tone="warning" title={read(complianceError) ? '合规检查失败' : '暂无合规检查数据'}>
      <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
    </Callout>
  )
  const filter = read(complianceFilter)
  const diskHints = audit.bots.filter(bot => bot.issue === 'unknown_with_disk_config').length
  const active = audit.activeBotCheckAvailable ? audit.bots.filter(bot => bot.activeInOrca) : []
  const mcpAttachedCurrentCount = audit.mcpAttachedCurrent ?? active.filter(bot => bot.mcpStatus === 'attached_current').length
  const mcpStaleCount = audit.mcpStaleVersion ?? active.filter(bot => bot.mcpStatus === 'attached_stale_version').length
  const l1MatchedCount = audit.l1Matched ?? active.filter(bot => bot.l1Status === 'matched').length
  const visible = active.filter(bot => {
    const missingMcp = bot.mcpStatus === 'missing'
    const staleMcp = bot.mcpStatus === 'attached_stale_version'
    const l1Missing = bot.l1Status === 'missing'
    if (filter === 'all') return true
    if (filter === 'mcp') return missingMcp || staleMcp
    if (filter === 'stale') return staleMcp
    if (filter === 'l1') return l1Missing
    return missingMcp || staleMcp || l1Missing
  })
  const candidates = audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
    ? active.filter(bot => bot.botId && bot.mcpStatus === 'missing' && bot.canGenerateRegisterCommand) : []
  const reattachCandidates = audit.nodeMeetsRequirement && audit.canGenerateRegisterCommand
    ? active.filter(bot => bot.botId && bot.mcpStatus === 'attached_stale_version' && (bot.canGenerateReattachCommand ?? true))
    : []
  const migrateCandidates = audit.nodeMeetsRequirement
    ? active.filter(bot => bot.botId && bot.canMigrateToShim)
    : []
  const selected = read(selectedMountIds)
  const targets = candidates.map(getComplianceBotKey).filter(id => selected.includes(id))
  const selectedReattach = read(selectedReattachIds)
  const reattachTargets = reattachCandidates.map(getComplianceBotKey).filter(id => selectedReattach.includes(id))
  const selectedMigrate = read(selectedMigrateIds)
  const migrateTargets = migrateCandidates.map(getComplianceBotKey).filter(id => selectedMigrate.includes(id))
  const migrationPreview = read(pendingMigrationPreview)
  const isMigrationBusy = read(migrationBusy)
  const migErr = read(migrationError)
  const migNotice = read(migrationNotice)
  const rollbackTxId = migNotice?.canRollback && migNotice.txId
    ? migNotice.txId
    : audit.latestMigration?.canRollback
      ? audit.latestMigration.txId
      : null
  const local = read(localCommand)
  const loading = read(commandLoading)
  const inventory = read(skillsInventoryAtom)

  return (
    <Stack gap="md">
      <Card title="子 Worker 只读 CLI" description="父 Bot 写入，子 Worker 按句柄分段读取。替换示例句柄即可。">
        <Stack gap="xs">
          {!audit.nodeMeetsRequirement ? (
            <Callout tone="warning" title="未检测到满足要求的 Node.js 24+ 运行时">
              <Text size="xs">{audit.nodeIssueReason ?? '请配置 BOTS_CONTEXT_HUB_NODE_PATH 后刷新。'}</Text>
            </Callout>
          ) : (
            <Text size="xs">
              {`${audit.runtimeKind === 'electron' ? 'Electron (RunAsNode)' : 'Node'} v${audit.nodeVersion} · ${audit.commandShellKind}${audit.shimReady ? ' · 稳定 Shim 就绪' : ''}`}
            </Text>
          )}
          {!audit.workerCliReadable && !audit.shimReady ? <Text size="xs">mcp/cli.mjs 缺失或不可读，无法生成派工命令。</Text> : null}
          {audit.nodeMeetsRequirement && audit.canGenerateWorkerCliCommand ? (
            <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'worker' })}>
              查看 Worker 命令（仅用于本机复制）
            </Button>
          ) : null}
          {local?.kind === 'worker' ? <CodeView code={local.code} language="sh" label="Worker 只读调用" wrap /> : null}
        </Stack>
      </Card>
      {read(commandError) ? <Callout tone="warning" title="无法生成命令"><Text size="xs">{read(commandError)}</Text></Callout> : null}
      {migErr ? <Callout tone="danger" title="一键迁移未完成"><Text size="xs">{migErr}</Text></Callout> : null}
      {migNotice ? (
        <Callout tone="success" title="迁移回执">
          <Stack gap="xs">
            <Text size="xs">{migNotice.message}</Text>
            {migNotice.canRollback && migNotice.txId ? (
              <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() => void rollbackMigrationByTxId(migNotice.txId!)}>
                撤销本次迁移
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
      <Card title={`MCP 与 L1 核验 · 活跃 ${active.length}`} description="L1 以受管技能包指纹匹配为准；支持一键原子迁移/接入至稳定 Shim（跨升级零漂移，新会话生效），保留复制命令作为兜底。">
        <Stack gap="sm">
          {!audit.activeBotCheckAvailable ? (
            <Callout tone="warning" title="无法获取本机活跃 Bot 清单">
              {diskHints ? <Text size="xs">{`${diskHints} 个目录发现私有配置，运行态未知`}</Text> : null}
              <Button size="xs" onPress={() => void loadComplianceAudit()}>重新检查 Bot 清单</Button>
            </Callout>
          ) : (
            <KeyValue
              label="合规核验总览"
              items={[
                { label: '活跃 Bot', value: String(active.length) },
                { label: 'MCP 已挂当前版', value: `${mcpAttachedCurrentCount} / ${active.length}` },
                { label: 'L1 受管且匹配', value: `${l1MatchedCount} / ${active.length}` },
                ...(mcpStaleCount > 0 ? [{ label: 'MCP 旧版待升级', value: String(mcpStaleCount) }] : [])
              ]}
            />
          )}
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
              <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => void rollbackMigrationByTxId(rollbackTxId)}>
                撤销上次迁移
              </Button>
            ) : null}
          </Row>
          <Select label="接入筛选" value={filter} onChange={val => set(complianceFilter, val)}
            options={[
              { value: 'all', label: '全部活跃' },
              { value: 'mcp', label: '缺 MCP / 旧版待升级' },
              { value: 'stale', label: '仅旧版待升级' },
              { value: 'l1', label: '缺 L1' },
              { value: 'either', label: '缺任一' }
            ]} />
          {!visible.length ? <Text size="xs">没有符合筛选条件的活跃 Bot</Text> : null}
          {visible.map(bot => {
            const id = getComplianceBotKey(bot)
            const checked = selected.includes(id)
            const reattachChecked = selectedReattach.includes(id)
            const migrateChecked = selectedMigrate.includes(id)
            const target = inventory?.activeBotCheckAvailable && bot.botId && bot.l1Status === 'missing'
              ? inventory.bots.find(b => b.activeInOrca && b.botId === bot.botId && b.dirName === bot.dirName)
              : null
            const modeSuffix =
              bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'shim'
                ? '（via=shim）'
                : bot.mcpStatus === 'attached_current' && bot.attachmentMode === 'direct'
                  ? '（direct）'
                  : ''
            const mcpDisplay =
              bot.issue === 'unknown_with_disk_config'
                ? '发现私有配置，运行态未知，请人工检查'
                : bot.issue === 'runtime_unavailable'
                  ? '运行时/CLI 暂不可用，请稍后刷新'
                  : `${mcpLabels[bot.mcpStatus]}${modeSuffix}${bot.issue === 'timeout' ? '（超时）' : ''}`
            return (
              <Stack key={id} gap="xs">
                <Text weight="semibold" size="sm">{formatComplianceBotLabel(bot)}</Text>
                <Text size="xs">{`MCP · ${mcpDisplay}`}</Text>
                <Text size="xs">{`L1 · ${l1Labels[bot.l1Status]}`}</Text>
                <Row gap="xs" wrap>
                  {migrateCandidates.includes(bot) ? (
                    <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() =>
                      selectMigrateIds(migrateChecked ? selectedMigrate.filter(key => key !== id) : [...selectedMigrate, id])}>
                      {`${migrateChecked ? '取消' : '勾选'}一键迁移/接入 · ${id}`}
                    </Button>
                  ) : null}
                  {candidates.includes(bot) ? (
                    <Button size="xs" variant="outline" onPress={() =>
                      selectMountIds(checked ? selected.filter(key => key !== id) : [...selected, id])}>
                      {`${checked ? '取消' : '选择'}接入 · ${id}`}
                    </Button>
                  ) : null}
                  {reattachCandidates.includes(bot) ? (
                    <Button size="xs" variant="outline" onPress={() =>
                      selectReattachIds(reattachChecked ? selectedReattach.filter(key => key !== id) : [...selectedReattach, id])}>
                      {`${reattachChecked ? '取消' : '选择'}升级重挂 · ${id}`}
                    </Button>
                  ) : null}
                  {target ? (
                    <Button size="xs" variant="outline" disabled={skillActionsUnavailable()} onPress={() => {
                      invalidatePendingSkillPreviews()
                      set(selectedProjectionBotHandle, target.botHandle)
                      set(selectedProjectionProfile, 'group-common')
                      clearLocalCommand()
                      set(activeTab, 'skills')
                    }}>{`前往 L1 投影 · ${id}`}</Button>
                  ) : null}
                </Row>
              </Stack>
            )
          })}
        </Stack>
      </Card>
      {migrateCandidates.length > 0 || migrateTargets.length > 0 || migrationPreview ? (
        <Card title={`一键迁移 / 接入至稳定 Shim (${migrateTargets.length})`} description="写入前自动 0600 备份与 SHA-256 校验，仅改 bots-context-hub 条目，不碰其他 MCP 服务、凭据与 SOUL.md；新会话生效。">
          <Stack gap="xs">
            <Row gap="xs" wrap>
              {migrateCandidates.some(b => b.mcpStatus === 'attached_stale_version') ? (
                <Button size="xs" variant="outline" disabled={isMigrationBusy} onPress={() =>
                  selectMigrateIds(migrateCandidates.filter(b => b.mcpStatus === 'attached_stale_version').map(getComplianceBotKey))}>
                  全选旧版待迁移
                </Button>
              ) : null}
              <Button size="xs" disabled={isMigrationBusy || migrateTargets.length === 0} onPress={() => void requestMigrationPreview(migrateTargets)}>
                预览一键迁移 / 接入
              </Button>
              {migrateTargets.length > 0 ? (
                <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => selectMigrateIds([])}>
                  清空迁移选择
                </Button>
              ) : null}
            </Row>
            {migrationPreview ? (
              <Callout tone="warning" title={`Dry-Run 迁移预览（${migrationPreview.items.length} 个 Bot）`}>
                <Stack gap="xs">
                  <Text size="xs">
                    {migrationPreview.items.map(item => `${item.botName}: ${item.beforeMode} → ${item.afterMode} (${item.action})`).join('；')}
                  </Text>
                  <Text size="xs" muted>
                    {`${migrationPreview.usesElectronFallback ? '使用内置 Electron (ELECTRON_RUN_AS_NODE=1) 回退运行；' : ''}变更对新会话生效，支持一键撤销。`}
                  </Text>
                  <Row gap="xs" wrap>
                    <Button size="xs" disabled={isMigrationBusy} onPress={() => void confirmMigration()}>
                      确认执行迁移
                    </Button>
                    <Button size="xs" variant="ghost" disabled={isMigrationBusy} onPress={() => {
                      revokePreview(migrationPreview.previewToken)
                      set(pendingMigrationPreview, null)
                    }}>
                      取消
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}
          </Stack>
        </Card>
      ) : null}
      <Card title={`增量接入命令 (${targets.length})`} description="仅限已选且确认缺 MCP 的活跃 Bot，生成前重新核验。">
        <Stack gap="xs">
          {!audit.serverScriptReadable ? <Text size="xs">mcp/server.mjs 缺失或不可读，已禁用接入。</Text> : null}
          {targets.length ? (
            <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'register', botIds: targets })}>
              查看接入命令（仅用于本机复制）
            </Button>
          ) : <Text size="xs">尚未选择接入目标</Text>}
          {local?.kind === 'register' ? <CodeView code={local.code} language="sh" label="orca bot tools add 命令" wrap /> : null}
          {targets.length ? <Button size="xs" variant="ghost" onPress={() => selectMountIds([])}>清空接入选择</Button> : null}
        </Stack>
      </Card>
      {reattachCandidates.length > 0 || reattachTargets.length > 0 ? (
        <Card title={`升级重挂命令 (${reattachTargets.length})`} description="先 rm 旧版 bots-context-hub 再 add 当前版，仅限已选旧版挂载的活跃 Bot。">
          <Stack gap="xs">
            {reattachTargets.length ? (
              <Button size="xs" disabled={loading} onPress={() => void showLocalCommand({ kind: 'reattach', botIds: reattachTargets })}>
                查看升级重挂命令（仅用于本机复制）
              </Button>
            ) : <Text size="xs">尚未选择待升级重挂的 Bot</Text>}
            {local?.kind === 'reattach' ? <CodeView code={local.code} language="sh" label="orca bot tools rm + add 升级重挂命令" wrap /> : null}
            {reattachTargets.length ? <Button size="xs" variant="ghost" onPress={() => selectReattachIds([])}>清空升级选择</Button> : null}
          </Stack>
        </Card>
      ) : null}
    </Stack>
  )
}
