// Idempotent keep-warm activation bootstrap, statusBar.update sync, and opt-in auto-migration.
import fs from 'node:fs'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { detectCurrentPluginKey, type ShimPathOptions } from '../../mcp/shim-runtime.mjs'
import { inspectBundledDisciplineSync } from '../../mcp/skills-store.mjs'
import {
  ensureShimsAndPointer,
  maybeMigrateLegacyPanelState,
  readMigrationPolicy
} from '../migration'
import { resolveBotsDir, resolveBundledDisciplineDir, resolvePluginRootDir } from '../plugin-paths'
import {
  buildComplianceAudit,
  type AuditOptions,
  type ToolsRunner
} from './compliance'
import { queryActiveOrcaBots } from './orca-cli'
import { applyMigrationAction, previewMigrationAction } from './migration-actions'

export interface KeepWarmBootstrapOptions extends ShimPathOptions {
  pluginRootDir?: string
  serverPath?: string
  runTools?: ToolsRunner
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
  skipStatusBar?: boolean
}

export async function runKeepWarmBootstrap(
  orca?: Partial<OrcaWorkerApi> | null,
  options: KeepWarmBootstrapOptions = {}
): Promise<{
  shimsUpdated: boolean
  pointerUpdated: boolean
  panelStateMigrated: boolean
  autoMigratedCount: number
  statusBarText: string | null
}> {
  const pluginRootDir = options.pluginRootDir ?? resolvePluginRootDir()
  let shimsUpdated = false
  let pointerUpdated = false
  let activePluginKey: string | null = null
  try {
    const ensured = ensureShimsAndPointer({ ...options, pluginRootDir })
    shimsUpdated = ensured.shimsUpdated
    pointerUpdated = ensured.pointerUpdated
    activePluginKey = ensured.activePluginKey
  } catch {
    // Shim/pointer bootstrap failure must never block or crash worker activation.
  }

  let panelStateMigrated = false
  try {
    const detected = detectCurrentPluginKey(pluginRootDir, options.platform)
    const panelMigration = maybeMigrateLegacyPanelState({
      ...options,
      activePluginKey: detected?.pluginKey ?? activePluginKey
    })
    panelStateMigrated = panelMigration.migrated
  } catch {
    // Legacy panel-state migration failure must never block or crash worker activation.
  }

  let autoMigratedCount = 0
  let statusBarText: string | null = null
  let statusBarTone: 'neutral' | 'warning' = 'neutral'
  let statusBarTooltip = 'Bots Context Hub status & migration'

  try {
    const policy = readMigrationPolicy(options)
    const active = options.activeLookup ?? queryActiveOrcaBots()
    const auditOpts: AuditOptions = {
      ...(options.serverPath ? { serverPath: options.serverPath } : {}),
      ...(options.runTools ? { runTools: options.runTools } : {})
    }
    const audit = await buildComplianceAudit(false, active, auditOpts)

    if (policy.autoMigrateStaleOnActivate && active.available) {
      // Opt-in auto-migration ONLY touches active bots currently attached to a stale plugin hash.
      // Never touches missing bots, attached_other_source, or SOUL.md.
      const staleBotIds = audit.bots
        .filter((b) => b.activeInOrca && b.botId && b.mcpStatus === 'attached_stale_version')
        .map((b) => b.botId as string)
      if (staleBotIds.length > 0) {
        const preview = await previewMigrationAction({ botIds: staleBotIds }, options, active)
        const applied = applyMigrationAction({ previewToken: preview.previewToken }, options)
        autoMigratedCount = applied.migratedCount
      }
    }

    const refreshedAudit = autoMigratedCount > 0
      ? await buildComplianceAudit(true, active, auditOpts)
      : audit

    let disciplineNeedsRefresh = false
    try {
      const bundleDir = resolveBundledDisciplineDir()
      if (fs.existsSync(path.join(bundleDir, 'SKILL.md'))) {
        const sync = inspectBundledDisciplineSync(bundleDir, { botsDir: resolveBotsDir() })
        const activeOutdated = active.available
          ? sync.outdatedBots.filter((b) => Boolean(b.botId) && active.byId.has(b.botId!))
          : sync.outdatedBots
        disciplineNeedsRefresh = sync.vaultNeedsUpdate || activeOutdated.length > 0
      }
    } catch {
      disciplineNeedsRefresh = false
    }

    const staleCount = refreshedAudit.mcpStaleVersion ?? 0
    const attachedCount = refreshedAudit.mcpAttachedCurrent ?? 0
    const activeCount = refreshedAudit.activeBots
    if (staleCount > 0) {
      statusBarText = `Hub · 待迁移 (${staleCount})`
      statusBarTone = 'warning'
      statusBarTooltip = `${staleCount} 个活跃 Bot 仍指向旧版插件路径，打开 Tab 3 一键迁移至稳定 Shim`
    } else if (disciplineNeedsRefresh) {
      statusBarText = 'Hub · 纪律待刷新'
      statusBarTone = 'warning'
      statusBarTooltip = '内置群聊纪律技能已有新版，打开 Tab 4 一键刷新'
    } else if (activeCount > 0) {
      statusBarText = `Hub · ${attachedCount}/${activeCount}`
      statusBarTone = 'neutral'
      statusBarTooltip = `Bots Context Hub · ${attachedCount}/${activeCount} 活跃 Bot 已就绪`
    } else {
      statusBarText = 'Context Hub'
      statusBarTone = 'neutral'
    }

    if (
      !options.skipStatusBar &&
      orca?.host &&
      typeof orca.host.call === 'function' &&
      (typeof orca.host.has !== 'function' || orca.host.has('statusBar.update'))
    ) {
      await orca.host.call('statusBar.update', {
        id: 'hub-status',
        text: statusBarText,
        tone: statusBarTone,
        tooltip: statusBarTooltip
      })
    }
  } catch {
    // Status bar / auto-check must never block worker activation.
  }

  return {
    shimsUpdated,
    pointerUpdated,
    panelStateMigrated,
    autoMigratedCount,
    statusBarText
  }
}

export function shouldRunKeepWarmOnActivate(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.BOTS_CONTEXT_HUB_SKIP_KEEP_WARM === '1') return false
  const forceKeepWarm = env.BOTS_CONTEXT_HUB_FORCE_KEEP_WARM === '1'
  const isUnderTestRunner =
    Boolean(env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-')) ||
    process.argv.some((arg) => arg === '--test')
  if (isUnderTestRunner && !forceKeepWarm) return false
  const hasExplicitHubHome = Boolean(env.BOTS_CONTEXT_HUB_HOME?.trim())
  const hasTestIsolationOverride = Boolean(
    env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim() ||
    env.BOTS_CONTEXT_HUB_SKILL_VAULT?.trim() ||
    env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR?.trim() ||
    env.BOTS_CONTEXT_HUB_DB?.trim()
  )
  if (hasTestIsolationOverride && !hasExplicitHubHome && !forceKeepWarm) return false
  // Only auto-write shims/pointer from an installed Orca plugin copy (<userData>/plugins/<key>/<hash>)
  // or when BOTS_CONTEXT_HUB_HOME is explicitly configured (prevents `orca plugin check` on a source checkout from mutating host files).
  return forceKeepWarm || hasExplicitHubHome || detectCurrentPluginKey(resolvePluginRootDir()) !== null
}
