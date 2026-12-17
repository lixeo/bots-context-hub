// Read-only Orca Groups, Members, Items, Tasks, and inferred activity aggregation.
// Strict privacy boundary: NEVER reads message texts, bot_group_sidebar.latest, SOUL.md, MEMORY.md, or secrets.
import path from 'node:path'
import { resolveOrcaAppDataDir } from '../platform'
import { resolveBotsDir } from '../plugin-paths'
import type {
  BotComplianceItem,
  ComplianceAudit,
  GroupItemBrief,
  GroupMemberInfo,
  GroupsOverview,
  GroupSummary,
  GroupTaskBrief,
  GroupWorkSummary,
  SkillGovernanceBotItem,
  SkillGovernanceInventory,
  UngroupedBotInfo
} from '../protocol'
import { buildComplianceAudit, type AuditOptions } from './compliance'
import {
  asNonEmptyString,
  openReadonlyOrcaDb,
  readDiskBotsMeta,
  readOrcaGroupsRaw,
  type DiskBotMeta,
  type ParsedGroupRecord
} from './orca-db'
import { queryActiveOrcaBots } from './orca-cli'
import { buildSkillGovernanceInventory } from './skills'

export { readOrcaGroupsRaw } from './orca-db'

export const HOST_BOUNDARY_NOTE =
  'Orca 1.4.311 宿主仅在 Bot/Worktree 侧边栏挂载插件面板，Group 主页侧边栏暂由宿主过滤；本页提供跨群组统一只读总览与整组治理入口。'

const ACTIVE_TASK_STATUSES = new Set(['pending', 'ready', 'dispatched', 'blocked'])
const ACTIVE_DISPATCH_STATES = new Set(['starting', 'ready', 'start_unknown', 'stopping', 'stop_unknown'])
const OPEN_ITEM_STATUSES = new Set<GroupItemBrief['status']>(['working', 'needs_you', 'waiting', 'planned'])
const VALID_ITEM_STATUSES = new Set<GroupItemBrief['status']>([
  'planned',
  'working',
  'waiting',
  'needs_you',
  'done',
  'canceled'
])
const MAX_OPEN_ITEMS_PER_GROUP = 25
const MAX_ACTIVE_TASKS_PER_GROUP = 25

export interface GroupsReadOptions {
  orcaAppDataDir?: string
  botsDir?: string
  now?: () => number
  refreshCompliance?: boolean
  complianceAudit?: ComplianceAudit
  skillInventory?: SkillGovernanceInventory
  activeLookup?: ReturnType<typeof queryActiveOrcaBots>
  auditOptions?: AuditOptions
}

function createEmptyWork(): GroupWorkSummary {
  return {
    totalItems: 0,
    workingItems: 0,
    needsYouItems: 0,
    waitingItems: 0,
    plannedItems: 0,
    doneItems: 0,
    activeTasksCount: 0,
    openItems: [],
    activeTasks: []
  }
}

function readGroupWorkAndTasks(
  orcaAppDataDir: string,
  groups: ParsedGroupRecord[],
  warnings: string[]
): Map<string, GroupWorkSummary> {
  const workByGroup = new Map<string, GroupWorkSummary>(groups.map((g) => [g.id, createEmptyWork()]))

  const sessionToGroupIds = new Map<string, string[]>()
  for (const group of groups) {
    for (const sid of group.allSessionIds) {
      const list = sessionToGroupIds.get(sid) ?? []
      list.push(group.id)
      sessionToGroupIds.set(sid, list)
    }
  }

  const itemUidToGroupIds = new Map<string, string[]>()
  const dispatchIdToItemUid = new Map<string, string>()

  const itemsDbPath = path.join(orcaAppDataDir, 'bot-items.sqlite')
  const itemsDb = openReadonlyOrcaDb(itemsDbPath, 'bot-items.sqlite', warnings)
  if (itemsDb) {
    try {
      try {
        // Strict privacy & exact mapping: match ONLY by chat_id in group sessionIds, NEVER by source.title.
        for (const row of itemsDb
          .prepare('SELECT uid, number, owner_bot_id, chat_id, status, title, updated_at FROM items')
          .iterate()) {
          const uid = asNonEmptyString(row.uid)
          const ownerBotId = asNonEmptyString(row.owner_bot_id)
          const chatId = asNonEmptyString(row.chat_id)
          const rawStatus = asNonEmptyString(row.status)
          if (!uid || !chatId || !ownerBotId) continue

          const matchedGroups = sessionToGroupIds.get(chatId)
          if (!matchedGroups || matchedGroups.length === 0) continue
          itemUidToGroupIds.set(uid, matchedGroups)

          const status: GroupItemBrief['status'] =
            rawStatus && VALID_ITEM_STATUSES.has(rawStatus as GroupItemBrief['status'])
              ? (rawStatus as GroupItemBrief['status'])
              : 'planned'
          const itemBrief: GroupItemBrief = {
            uid,
            number: typeof row.number === 'number' && Number.isFinite(row.number) ? row.number : 0,
            ownerBotId,
            chatId,
            status,
            title: asNonEmptyString(row.title) ?? `#${row.number ?? ''}`,
            updatedAt: typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0
          }
          for (const gid of matchedGroups) {
            const work = workByGroup.get(gid)
            if (!work) continue
            work.totalItems += 1
            if (status === 'working') work.workingItems += 1
            else if (status === 'needs_you') work.needsYouItems += 1
            else if (status === 'waiting') work.waitingItems += 1
            else if (status === 'planned') work.plannedItems += 1
            else if (status === 'done') work.doneItems += 1
            if (OPEN_ITEM_STATUSES.has(status)) {
              work.openItems.push(itemBrief)
            }
          }
        }
      } catch {
        warnings.push('bot-items.sqlite 缺少 items 表或字段不兼容，Items 统计已降级。')
      }

      try {
        for (const row of itemsDb
          .prepare("SELECT item_uid, ref FROM item_links WHERE kind = 'dispatch'")
          .iterate()) {
          const itemUid = asNonEmptyString(row.item_uid)
          const ref = asNonEmptyString(row.ref)
          if (itemUid && ref && itemUidToGroupIds.has(itemUid)) {
            dispatchIdToItemUid.set(ref, itemUid)
          }
        }
      } catch {
        // item_links is optional in older schemas.
      }
    } finally {
      itemsDb.close()
    }
  } else {
    warnings.push('未检测到 bot-items.sqlite，群组 Items 与关联任务统计已降级为空。')
  }

  for (const work of workByGroup.values()) {
    work.openItems.sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    if (work.openItems.length > MAX_OPEN_ITEMS_PER_GROUP) {
      work.openItems = work.openItems.slice(0, MAX_OPEN_ITEMS_PER_GROUP)
    }
  }

  const orchDbPath = path.join(orcaAppDataDir, 'orchestration.db')
  const orchDb = openReadonlyOrcaDb(orchDbPath, 'orchestration.db', warnings)
  if (orchDb && itemUidToGroupIds.size > 0) {
    try {
      const dispatchStateById = new Map<string, string>()
      try {
        for (const row of orchDb.prepare('SELECT dispatch_id, state FROM worker_dispatches').iterate()) {
          const did = asNonEmptyString(row.dispatch_id)
          const st = asNonEmptyString(row.state)
          if (did && st) dispatchStateById.set(did, st)
        }
      } catch {
        // worker_dispatches optional fallback.
      }

      const taskById = new Map<string, { id: string; runId: string; title: string; status: string }>()
      try {
        // Strict privacy: NEVER read `spec` or `result`.
        for (const row of orchDb.prepare('SELECT id, run_id, task_title, status FROM tasks').iterate()) {
          const id = asNonEmptyString(row.id)
          const status = asNonEmptyString(row.status)
          if (!id || !status) continue
          taskById.set(id, {
            id,
            runId: asNonEmptyString(row.run_id) ?? '',
            title: asNonEmptyString(row.task_title) ?? id,
            status
          })
        }
      } catch {
        warnings.push('orchestration.db 缺少 tasks 表，活跃任务统计已降级。')
      }

      const seenGroupTask = new Set<string>()
      try {
        for (const row of orchDb
          .prepare('SELECT id, task_id, status, origin_ref FROM dispatch_contexts')
          .iterate()) {
          const ctxId = asNonEmptyString(row.id)
          const taskId = asNonEmptyString(row.task_id)
          const originRef = asNonEmptyString(row.origin_ref)
          if (!ctxId || !taskId) continue
          let itemUid: string | null = null
          if (originRef && originRef.startsWith('bot-item:')) {
            itemUid = originRef.slice('bot-item:'.length).trim() || null
          }
          if (!itemUid) {
            itemUid = dispatchIdToItemUid.get(ctxId) ?? null
          }
          if (!itemUid) continue
          const matchedGroups = itemUidToGroupIds.get(itemUid)
          if (!matchedGroups || matchedGroups.length === 0) continue

          const task = taskById.get(taskId)
          const dispatchState = dispatchStateById.get(ctxId) ?? asNonEmptyString(row.status)
          const isActive =
            (task ? ACTIVE_TASK_STATUSES.has(task.status) : false) ||
            (dispatchState ? ACTIVE_DISPATCH_STATES.has(dispatchState) : false)
          if (!isActive || !task) continue

          const taskBrief: GroupTaskBrief = {
            id: task.id,
            runId: task.runId,
            title: task.title,
            status: task.status,
            dispatchState,
            itemUid
          }
          for (const gid of matchedGroups) {
            const dedupeKey = `${gid}:${task.id}`
            if (seenGroupTask.has(dedupeKey)) continue
            seenGroupTask.add(dedupeKey)
            const work = workByGroup.get(gid)
            if (!work) continue
            work.activeTasksCount += 1
            if (work.activeTasks.length < MAX_ACTIVE_TASKS_PER_GROUP) {
              work.activeTasks.push(taskBrief)
            }
          }
        }
      } catch {
        warnings.push('orchestration.db 缺少 dispatch_contexts 表，任务关联已降级。')
      }
    } finally {
      orchDb.close()
    }
  } else if (orchDb) {
    orchDb.close()
  }

  return workByGroup
}

function readInferredSessionActivity(
  orcaAppDataDir: string,
  sessionIds: Set<string>,
  warnings: string[]
): { lastActivityBySession: Map<string, number>; activeTurnsBySession: Map<string, number> } {
  const lastActivityBySession = new Map<string, number>()
  const activeTurnsBySession = new Map<string, number>()
  if (sessionIds.size === 0) {
    return { lastActivityBySession, activeTurnsBySession }
  }

  const dbPath = path.join(orcaAppDataDir, 'agent-session-domain.db')
  const db = openReadonlyOrcaDb(dbPath, 'agent-session-domain.db', warnings)
  if (!db) {
    return { lastActivityBySession, activeTurnsBySession }
  }

  try {
    try {
      // Strict privacy: ONLY read numeric last_activity_at timestamp.
      for (const row of db.prepare('SELECT session_id, last_activity_at FROM journal_chat_state').iterate()) {
        const sid = asNonEmptyString(row.session_id)
        if (!sid || !sessionIds.has(sid)) continue
        const ts = typeof row.last_activity_at === 'number' && Number.isFinite(row.last_activity_at) && row.last_activity_at > 0
          ? row.last_activity_at
          : null
        if (ts !== null) lastActivityBySession.set(sid, ts)
      }
    } catch {
      warnings.push('agent-session-domain.db 缺少 journal_chat_state，活跃度推断已降级。')
    }

    try {
      // Strict privacy: ONLY aggregate running turn counts; NEVER read payload_json/wire_json/output_blob.
      for (const row of db
        .prepare("SELECT session_id, COUNT(*) AS cnt FROM journal_items WHERE lifecycle_state = 'running' GROUP BY session_id")
        .iterate()) {
        const sid = asNonEmptyString(row.session_id)
        if (!sid || !sessionIds.has(sid)) continue
        const cnt = typeof row.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : Number(row.cnt) || 0
        if (cnt > 0) activeTurnsBySession.set(sid, cnt)
      }
    } catch {
      // Optional table/column in older versions.
    }
  } finally {
    db.close()
  }

  return { lastActivityBySession, activeTurnsBySession }
}

export async function buildGroupsOverview(options: GroupsReadOptions = {}): Promise<GroupsOverview> {
  const snapshotAt = (options.now ?? Date.now)()
  const orcaAppDataDir = options.orcaAppDataDir ?? resolveOrcaAppDataDir()
  const botsDir = options.botsDir ?? resolveBotsDir()
  const warnings: string[] = []

  const rawGroups = readOrcaGroupsRaw(orcaAppDataDir, warnings)
  const activeLookup = options.activeLookup ?? queryActiveOrcaBots()
  const diskBots = readDiskBotsMeta(botsDir)

  let compliance: ComplianceAudit | null = options.complianceAudit ?? null
  if (!compliance) {
    try {
      compliance = await buildComplianceAudit(options.refreshCompliance === true, activeLookup, {
        ...options.auditOptions,
        skipSoulCheck: true
      })
    } catch {
      warnings.push('合规审计暂不可用，成员 MCP/L1 状态已降级为未知。')
    }
  }

  let skillInv: SkillGovernanceInventory | null = options.skillInventory ?? null
  if (!skillInv) {
    try {
      skillInv = buildSkillGovernanceInventory({ botsDir, activeLookup, preservePreview: true })
    } catch {
      warnings.push('技能盘点暂不可用，成员角色 Profile 状态已降级。')
    }
  }

  const complianceByBotId = new Map<string, BotComplianceItem>()
  if (compliance) {
    for (const bot of compliance.bots) {
      if (bot.botId && !complianceByBotId.has(bot.botId)) {
        complianceByBotId.set(bot.botId, bot)
      }
    }
  }

  const skillBotById = new Map<string, SkillGovernanceBotItem>()
  if (skillInv) {
    for (const bot of skillInv.bots) {
      if (bot.botId && !skillBotById.has(bot.botId)) {
        skillBotById.set(bot.botId, bot)
      }
    }
  }

  const outdatedDisciplineBotNames = new Set(skillInv?.disciplineSync?.outdatedBotNames ?? [])
  const diskByBotId = new Map<string, DiskBotMeta>()
  for (const dbBot of diskBots) {
    if (dbBot.botId && !diskByBotId.has(dbBot.botId)) diskByBotId.set(dbBot.botId, dbBot)
  }

  // Track multi-group membership per botId keyed strictly by group.id (never group.name).
  const groupsPerBotId = new Map<string, Array<{ groupId: string; groupName: string }>>()
  const allMemberSessionIds = new Set<string>()
  for (const group of rawGroups.groups) {
    for (const member of group.members) {
      allMemberSessionIds.add(member.sessionId)
      const list = groupsPerBotId.get(member.botId) ?? []
      list.push({ groupId: group.id, groupName: group.name })
      groupsPerBotId.set(member.botId, list)
    }
  }

  const workByGroup = readGroupWorkAndTasks(orcaAppDataDir, rawGroups.groups, warnings)
  const { lastActivityBySession, activeTurnsBySession } = readInferredSessionActivity(
    orcaAppDataDir,
    allMemberSessionIds,
    warnings
  )

  const groupedBotIds = new Set<string>()
  const groups: GroupSummary[] = rawGroups.groups.map((group) => {
    const members: GroupMemberInfo[] = group.members.map((m) => {
      groupedBotIds.add(m.botId)
      const live = activeLookup.available ? activeLookup.byId.get(m.botId) : undefined
      const comp = complianceByBotId.get(m.botId)
      const skillBot = skillBotById.get(m.botId)
      const disk = diskByBotId.get(m.botId)
      const botName = live?.name ?? comp?.botName ?? skillBot?.botName ?? disk?.botName ?? m.botId
      const activeInOrca = comp ? comp.activeInOrca : Boolean(live)
      const mcpStatus = comp?.mcpStatus ?? 'unknown'
      const attachmentMode = comp?.attachmentMode ?? 'none'
      const canMigrateToShim = Boolean(comp?.canMigrateToShim)
      const l1Status = comp?.l1Status ?? 'unknown'
      const disciplineOutdated =
        outdatedDisciplineBotNames.has(botName) ||
        (skillBot ? outdatedDisciplineBotNames.has(skillBot.botName) : false)
      const allMemberships = groupsPerBotId.get(m.botId) ?? []
      const sharedGroups = allMemberships.filter((g) => g.groupId !== group.id)
      const sharedNames = sharedGroups.map((g) => g.groupName)

      return {
        botId: m.botId,
        botName,
        dirName: comp?.dirName ?? skillBot?.dirName ?? disk?.dirName ?? null,
        runtime: live?.agent ?? disk?.agent ?? null,
        sessionId: m.sessionId,
        activeInOrca,
        mcpStatus,
        attachmentMode,
        canMigrateToShim,
        l1Status,
        disciplineOutdated,
        profile: skillBot?.profile ?? null,
        profileStatus: skillBot?.profileStatus ?? 'unassigned',
        missingSources: skillBot?.missingSources ?? [],
        sharedGroupCount: allMemberships.length,
        sharedGroupNames: sharedNames,
        sharedGroups,
        activity: {
          activitySource: 'inferred',
          lastActivityAt: lastActivityBySession.get(m.sessionId) ?? null,
          activeTurnCount: activeTurnsBySession.get(m.sessionId) ?? 0,
          snapshotAt
        }
      }
    })

    const localActive = members.filter((m) => m.activeInOrca)
    const mcpReadyCount = localActive.filter((m) => m.mcpStatus === 'attached_current' && !m.canMigrateToShim).length
    const mcpNeedsActionCount = localActive.filter(
      (m) => m.mcpStatus !== 'attached_current' || m.canMigrateToShim
    ).length
    const l1MatchedCount = localActive.filter((m) => m.l1Status === 'matched' && !m.disciplineOutdated).length
    const disciplineOutdatedCount = localActive.filter(
      (m) => m.disciplineOutdated || m.l1Status !== 'matched'
    ).length
    const pendingFixCount = localActive.filter(
      (m) =>
        m.mcpStatus !== 'attached_current' ||
        m.canMigrateToShim ||
        m.l1Status !== 'matched' ||
        m.disciplineOutdated
    ).length
    const sharedMemberBotIds = members.filter((m) => m.sharedGroupCount > 1).map((m) => m.botId)

    return {
      id: group.id,
      name: group.name,
      hostId: group.hostId,
      createdAt: group.createdAt,
      sidebarOrder: group.sidebarOrder,
      threadCount: group.threadCount,
      members,
      remoteMembers: group.remoteMembers,
      work: workByGroup.get(group.id) ?? createEmptyWork(),
      governance: {
        totalMembers: members.length + group.remoteMembers.length,
        localActiveMembers: localActive.length,
        localInactiveMembers: members.length - localActive.length,
        remoteReadOnlyMembers: group.remoteMembers.length,
        mcpReadyCount,
        mcpNeedsActionCount,
        l1MatchedCount,
        disciplineOutdatedCount,
        pendingFixCount,
        sharedMemberBotIds,
        allCompliant: localActive.length > 0 && pendingFixCount === 0
      }
    }
  })

  // Collect ungrouped Bots (active registry bots or disk bots not belonging to any Group)
  const ungroupedBots: UngroupedBotInfo[] = []
  const seenUngroupedKey = new Set<string>()

  const pushUngrouped = (
    botId: string | null,
    botName: string,
    dirName: string | null,
    runtime: string | null,
    activeInOrca: boolean,
    diskOnly: boolean
  ) => {
    const key = botId ? `id:${botId}` : `dir:${dirName ?? botName}`
    if (seenUngroupedKey.has(key)) return
    seenUngroupedKey.add(key)
    const comp = botId ? complianceByBotId.get(botId) : undefined
    const skillBot = botId ? skillBotById.get(botId) : undefined
    ungroupedBots.push({
      botId,
      botName,
      dirName: dirName ?? comp?.dirName ?? skillBot?.dirName ?? null,
      runtime,
      activeInOrca,
      diskOnly,
      mcpStatus: comp?.mcpStatus ?? 'unknown',
      attachmentMode: comp?.attachmentMode ?? 'none',
      l1Status: comp?.l1Status ?? 'unknown',
      profile: skillBot?.profile ?? null
    })
  }

  if (activeLookup.available) {
    for (const live of activeLookup.entries) {
      if (live.id && groupedBotIds.has(live.id)) continue
      const disk = live.id ? diskByBotId.get(live.id) : undefined
      pushUngrouped(live.id, live.name, disk?.dirName ?? null, live.agent ?? disk?.agent ?? null, true, false)
    }
  }
  for (const disk of diskBots) {
    if (disk.botId && groupedBotIds.has(disk.botId)) continue
    const live = activeLookup.available && disk.botId ? activeLookup.byId.get(disk.botId) : undefined
    const activeInOrca = Boolean(live)
    const diskOnly = activeLookup.available && !live
    pushUngrouped(disk.botId, live?.name ?? disk.botName, disk.dirName, live?.agent ?? disk.agent, activeInOrca, diskOnly)
  }

  ungroupedBots.sort((a, b) => {
    if (a.activeInOrca !== b.activeInOrca) return a.activeInOrca ? -1 : 1
    return a.botName.localeCompare(b.botName)
  })

  if (!rawGroups.available) {
    warnings.push('未检测到 orchestration.db 中的 bot_groups 数据，已仅展示未归组独立 Bot。')
  }

  return {
    available: rawGroups.available,
    groups,
    ungroupedBots,
    warnings,
    hostBoundaryNote: HOST_BOUNDARY_NOTE,
    snapshotAt
  }
}
