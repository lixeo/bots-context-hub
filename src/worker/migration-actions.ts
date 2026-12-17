// Tab 3 one-click atomic migration preview, apply, rollback, and auto-migrate policy handlers.
import { resolveShimPaths, type ShimPathOptions } from '../../mcp/shim-runtime.mjs'
import { resolveSkillPaths, resolveUniqueBotDir } from '../../mcp/skills-store.mjs'
import {
  applyBotMigrationPlan,
  ensureShimsAndPointer,
  prepareBotMigrationPlan,
  rollbackBotMigration,
  writeMigrationPolicy
} from '../migration'
import { resolveBotsDir, resolveMcpServerPath, resolvePluginRootDir } from '../plugin-paths'
import type {
  ComplianceAutoMigratePolicy,
  ComplianceMigrationApply,
  ComplianceMigrationPreview,
  ComplianceMigrationRollback,
  McpAudit
} from '../protocol'
import {
  botIdPattern,
  clearToolsCache,
  localCommandSupport,
  probeBotTools,
  type AuditOptions
} from './compliance'
import { queryActiveOrcaBots } from './orca-cli'
import {
  consumePreviewToken,
  issuePreviewToken,
  runSanitizedSkillOp,
  toSanitizedSkillError
} from './skill-preview'

export async function previewMigrationAction(
  input: { botIds: string[] },
  options: AuditOptions & ShimPathOptions = {},
  lookup?: ReturnType<typeof queryActiveOrcaBots>
): Promise<ComplianceMigrationPreview> {
  if (!Array.isArray(input?.botIds) || input.botIds.length === 0 ||
      !input.botIds.every((id) => typeof id === 'string' && botIdPattern.test(id))) {
    throw toSanitizedSkillError({ code: 'INVALID_PARAMS' })
  }
  const ids = [...new Set(input.botIds)]
  const active = lookup ?? queryActiveOrcaBots()
  if (!active.available || !ids.every((id) => active.byId.has(id))) {
    throw toSanitizedSkillError({ code: 'BOT_NOT_ACTIVE' })
  }
  if (!active.cliPath) {
    throw toSanitizedSkillError({ code: 'ORCA_CLI_UNAVAILABLE' })
  }

  // Keep dry-run preview strictly read-only: never write shims/pointer during preview.
  // applyMigrationAction() ensures shims/pointer are materialized before writing bot-tools.json.
  const shimPaths = resolveShimPaths(options)
  const server = options.serverPath ?? resolveMcpServerPath()
  const { runtime, verifiedNodes } = localCommandSupport(server)
  if (!runtime.meetsRequirement) {
    throw toSanitizedSkillError({ code: 'RUNTIME_UNAVAILABLE' })
  }
  const targetScriptPath = shimPaths.mcpShimPath
  const usesShim = true

  const audits = await probeBotTools(ids, active.cliPath, server, true, options.runTools, undefined, verifiedNodes)

  const botsDir = resolveBotsDir()
  const skillPaths = resolveSkillPaths({ botsDir })
  const targets: Array<{
    botId: string
    dirName: string
    botName: string
    botRoot: string
    mcpStatus: string
    attachmentMode: 'shim' | 'direct' | 'none'
  }> = []

  try {
    for (const botId of ids) {
      const live = active.byId.get(botId)
      if (!live) throw Object.assign(new Error('Inactive bot'), { code: 'BOT_NOT_ACTIVE' })
      const disk = resolveUniqueBotDir(skillPaths, botId)
      const audit = audits.get(botId)
      // Fail-closed when bot tools probe did not return an audit for this bot.
      const mcpStatus = audit?.mcpStatus ?? 'unknown'
      const attachmentMode = audit?.attachmentMode ?? 'none'
      targets.push({
        botId,
        dirName: disk.botDirName,
        botName: live.name,
        botRoot: disk.botDir,
        mcpStatus,
        attachmentMode
      })
    }
    const plan = prepareBotMigrationPlan(targets, runtime, targetScriptPath, usesShim)
    const { token, expiresAt } = issuePreviewToken('migration', { plan, botsDir })
    return {
      dryRun: true,
      previewToken: token,
      expiresAt,
      usesShim,
      usesElectronFallback: runtime.runtimeKind === 'electron',
      restartHint: true,
      items: plan.items.map((item) => ({
        botId: item.botId,
        botName: item.botName,
        beforeMode: item.beforeMode,
        afterMode: usesShim ? 'shim' : 'direct',
        action: item.action
      }))
    }
  } catch (err) {
    throw toSanitizedSkillError(err)
  }
}

export function applyMigrationAction(
  input: { previewToken: string },
  options: ShimPathOptions = {}
): ComplianceMigrationApply {
  return runSanitizedSkillOp(() => {
    const { plan, botsDir } = consumePreviewToken(input?.previewToken, 'migration')
    if (plan.usesShim) {
      ensureShimsAndPointer({
        ...options,
        pluginRootDir: resolvePluginRootDir()
      })
    }
    const result = applyBotMigrationPlan(plan, { ...options, botsDir })
    clearToolsCache()
    return {
      dryRun: false,
      txId: result.txId,
      status: result.status,
      migratedCount: result.migratedCount,
      attachedCount: result.attachedCount,
      usesElectronFallback: result.usesElectronFallback,
      restartHint: true,
      canRollback: result.canRollback,
      bots: result.bots
    }
  })
}

export function rollbackMigrationAction(
  input: { txId: string },
  options: ShimPathOptions = {}
): ComplianceMigrationRollback {
  return runSanitizedSkillOp(() => {
    const res = rollbackBotMigration(input?.txId, { ...options, botsDir: resolveBotsDir() })
    clearToolsCache()
    return res
  })
}

export function setAutoMigratePolicyAction(
  input: { autoMigrateStaleOnActivate: boolean },
  options: ShimPathOptions = {}
): ComplianceAutoMigratePolicy {
  return runSanitizedSkillOp(() => {
    const saved = writeMigrationPolicy(Boolean(input?.autoMigrateStaleOnActivate), options)
    return {
      autoMigrateStaleOnActivate: saved.autoMigrateStaleOnActivate,
      updatedAt: saved.updatedAt
    }
  })
}
