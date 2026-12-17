// Shared read-only Orca SQLite and bot.json metadata readers (zero message text / SOUL / MEMORY / secret reads).
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { openReadonlyDatabase } from '../../mcp/store.mjs'
import { readRegularFileText } from '../plugin-paths'
import type { GroupRemoteMemberInfo } from '../protocol'
import { isRecord } from './compliance'

export const DEFAULT_SNAPSHOT_MAX_BYTES = 128 * 1024 * 1024
export const LARGE_DB_MAX_BYTES = 4 * 1024 * 1024 * 1024

export interface OpenReadonlyOrcaDbOptions {
  maxSnapshotBytes?: number
  maxLargeDbBytes?: number
}

export interface ParsedGroupMemberRef {
  botId: string
  sessionId: string
}

export interface ParsedGroupRecord {
  id: string
  name: string
  hostId: string | null
  createdAt: number | null
  sidebarOrder: number | null
  threadCount: number
  members: ParsedGroupMemberRef[]
  remoteMembers: GroupRemoteMemberInfo[]
  allSessionIds: Set<string>
  sessionToBotId: Map<string, string>
}

export interface DiskBotMeta {
  dirName: string
  botId: string | null
  botName: string
  agent: string | null
}

export function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function asFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function formatSnapshotWarning(label: string, err: unknown): string {
  const code = isRecord(err) && typeof err.code === 'string' ? err.code : ''
  if (code === 'DB_TOO_LARGE') return `${label} 超出 256 MiB 只读快照预算，已安全降级。`
  if (code === 'DB_SIDECAR') return `${label} 存在异常 WAL 或侧车文件，已安全降级。`
  if (code === 'ROLLBACK_JOURNAL_ACTIVE' || code === 'SNAPSHOT_BUSY' || code === 'DB_UNSTABLE') {
    return `${label} 正在写入或暂不稳定，未取得只读快照，请稍后刷新。`
  }
  if (code === 'SNAPSHOT_UNSUPPORTED') return `${label} 非 WAL 快照需要 Node 24+ 内置 node:sqlite，已安全降级。`
  return `只读快照打开 ${label} 失败（可能损坏、被锁定或权限受限），已安全降级。`
}

function inspectOptionalRegularSidecar(
  filePath: string
): { exists: boolean; valid: boolean; size: number } {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (!st) return { exists: false, valid: true, size: 0 }
    if (st.isSymbolicLink() || !st.isFile()) return { exists: true, valid: false, size: 0 }
    return { exists: true, valid: true, size: st.size }
  } catch {
    return { exists: true, valid: false, size: 0 }
  }
}

function openDirectReadonly(target: string, label: string, warnings: string[]): DatabaseSync | null {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(target, { readOnly: true, timeout: 1500 })
    db.exec('PRAGMA query_only = ON')
    return db
  } catch {
    try {
      db?.close()
    } catch {
      // Ignore close error on failed open.
    }
    warnings.push(`${label} 零拷贝只读打开失败（可能被锁定、损坏或权限受限），已安全降级。`)
    return null
  }
}

export function openReadonlyOrcaDb(
  dbPath: string,
  label: string,
  warnings: string[],
  options?: OpenReadonlyOrcaDbOptions
): DatabaseSync | null {
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(dbPath, { throwIfNoEntry: false })
  } catch {
    warnings.push(`无法探测 ${label} 文件状态，已安全降级。`)
    return null
  }
  if (!stat) return null
  if (stat.isSymbolicLink() || !stat.isFile()) {
    warnings.push(`${label} 为符号链接或非普通文件，已跳过只读读取。`)
    return null
  }

  const walSidecar = inspectOptionalRegularSidecar(`${dbPath}-wal`)
  const shmSidecar = inspectOptionalRegularSidecar(`${dbPath}-shm`)
  const journalSidecar = inspectOptionalRegularSidecar(`${dbPath}-journal`)
  if (!walSidecar.valid || !shmSidecar.valid || !journalSidecar.valid) {
    warnings.push(`${label} 存在异常侧车文件（符号链接或非普通文件），已跳过只读读取。`)
    return null
  }

  const maxSnapshotBytes = options?.maxSnapshotBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES
  const maxLargeDbBytes = options?.maxLargeDbBytes ?? LARGE_DB_MAX_BYTES
  const totalBytes = stat.size + walSidecar.size

  // 1. Small/normal databases (<= 128 MiB): always use isolated temp snapshot (zero host touches).
  if (totalBytes <= maxSnapshotBytes) {
    try {
      return openReadonlyDatabase(dbPath)
    } catch (err) {
      warnings.push(formatSnapshotWarning(label, err))
      return null
    }
  }

  // 2. Large host databases (> 128 MiB): enforce hard ceiling and zero-new-shm invariant.
  if (totalBytes > maxLargeDbBytes) {
    warnings.push(`${label} 体积超过 4 GiB 安全上限，已安全降级。`)
    return null
  }

  // 2a. Active host WAL with pre-existing regular -shm: zero-copy read-only open (never creates new -shm).
  if (shmSidecar.exists) {
    return openDirectReadonly(dbPath, label, warnings)
  }

  // 2b. Clean non-WAL large DB (no -wal, no -shm, no -journal): immutable URI read-only open.
  if (!walSidecar.exists && !journalSidecar.exists) {
    const uri = `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`
    return openDirectReadonly(uri, label, warnings)
  }

  // 2c. Cold WAL (-wal exists without -shm) or active rollback journal: refuse direct open to uphold B1 zero-shm redline.
  warnings.push(`${label} 超出只读快照上限且处于冷态 WAL/日志状态（缺少 -shm），为避免修改宿主目录已安全降级。`)
  return null
}

function addFormerSessions(
  rawList: unknown,
  allSessionIds: Set<string>,
  sessionToBotId: Map<string, string>
): void {
  if (!Array.isArray(rawList)) return
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      allSessionIds.add(item.trim())
    } else if (isRecord(item)) {
      const sid = asNonEmptyString(item.sessionId ?? item.id)
      const bid = asNonEmptyString(item.botId)
      if (sid) {
        allSessionIds.add(sid)
        if (bid && !sessionToBotId.has(sid)) sessionToBotId.set(sid, bid)
      }
    }
  }
}

export function parseGroupRecord(
  id: string,
  recordJson: string,
  sidebarOrder: number | null
): ParsedGroupRecord | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(recordJson)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const groupId = asNonEmptyString(parsed.id) ?? id
  const name = asNonEmptyString(parsed.name) ?? groupId
  const hostId = asNonEmptyString(parsed.hostId)
  const createdAt = asFiniteNumber(parsed.createdAt)
  const members: ParsedGroupMemberRef[] = []
  const seenBotIds = new Set<string>()
  const allSessionIds = new Set<string>()
  const sessionToBotId = new Map<string, string>()

  if (Array.isArray(parsed.members)) {
    for (const rawMember of parsed.members) {
      if (!isRecord(rawMember)) continue
      const botId = asNonEmptyString(rawMember.botId)
      const sessionId = asNonEmptyString(rawMember.sessionId)
      if (!botId || !sessionId) continue
      allSessionIds.add(sessionId)
      sessionToBotId.set(sessionId, botId)
      if (!seenBotIds.has(botId)) {
        seenBotIds.add(botId)
        members.push({ botId, sessionId })
      }
    }
  }

  addFormerSessions(parsed.formerSessionIds, allSessionIds, sessionToBotId)

  let threadCount = 0
  if (Array.isArray(parsed.threads)) {
    threadCount = parsed.threads.length
    for (const thread of parsed.threads) {
      if (!isRecord(thread)) continue
      if (Array.isArray(thread.members)) {
        for (const tm of thread.members) {
          if (!isRecord(tm)) continue
          const sid = asNonEmptyString(tm.sessionId)
          const bid = asNonEmptyString(tm.botId)
          if (sid) {
            allSessionIds.add(sid)
            if (bid && !sessionToBotId.has(sid)) sessionToBotId.set(sid, bid)
          }
        }
      }
      addFormerSessions(thread.formerSessionIds, allSessionIds, sessionToBotId)
    }
  }

  const remoteMembers: GroupRemoteMemberInfo[] = []
  if (Array.isArray(parsed.remoteMembers)) {
    for (const rm of parsed.remoteMembers) {
      if (!isRecord(rm)) continue
      const botId = asNonEmptyString(rm.botId ?? rm.id)
      if (!botId) continue
      remoteMembers.push({
        botId,
        displayName: asNonEmptyString(rm.name ?? rm.displayName) ?? botId,
        hostId: asNonEmptyString(rm.hostId),
        readOnly: true
      })
    }
  }

  return {
    id: groupId,
    name,
    hostId,
    createdAt,
    sidebarOrder,
    threadCount,
    members,
    remoteMembers,
    allSessionIds,
    sessionToBotId
  }
}

export function readDiskBotsMeta(botsDir: string): DiskBotMeta[] {
  const out: DiskBotMeta[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(botsDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const raw = readRegularFileText(path.join(botsDir, entry.name, 'bot.json'), 64 * 1024)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!isRecord(parsed)) continue
      const agentRaw = asNonEmptyString(parsed.agent ?? parsed.runtime)
      out.push({
        dirName: entry.name,
        botId: asNonEmptyString(parsed.id),
        botName: asNonEmptyString(parsed.name) ?? entry.name,
        agent: agentRaw ? agentRaw.toLowerCase() : null
      })
    } catch {
      // Skip malformed bot.json safely.
    }
  }
  return out
}

export function readOrcaGroupsRaw(
  orcaAppDataDir: string,
  warnings: string[]
): { available: boolean; groups: ParsedGroupRecord[] } {
  const db = openReadonlyOrcaDb(path.join(orcaAppDataDir, 'orchestration.db'), 'orchestration.db', warnings)
  if (!db) return { available: false, groups: [] }
  try {
    const orderByGroup = new Map<string, number>()
    try {
      // Strict privacy: ONLY read group_id and sidebar_order; NEVER read `latest` (message preview text).
      for (const row of db.prepare('SELECT group_id, sidebar_order FROM bot_group_sidebar').iterate()) {
        const gid = asNonEmptyString(row.group_id)
        const order = typeof row.sidebar_order === 'number' && Number.isFinite(row.sidebar_order)
          ? row.sidebar_order
          : null
        if (gid && order !== null) orderByGroup.set(gid, order)
      }
    } catch {
      warnings.push('orchestration.db 缺少 bot_group_sidebar 排序表，已按默认顺序展示。')
    }

    const groups: ParsedGroupRecord[] = []
    try {
      for (const row of db.prepare('SELECT id, record FROM bot_groups').iterate()) {
        const id = asNonEmptyString(row.id)
        const record = typeof row.record === 'string' ? row.record : null
        if (!id || !record) continue
        const parsed = parseGroupRecord(id, record, orderByGroup.get(id) ?? null)
        if (parsed) groups.push(parsed)
      }
    } catch {
      warnings.push('orchestration.db 缺少 bot_groups 表或结构不兼容，已降级为空群组视图。')
      return { available: false, groups: [] }
    }

    groups.sort((a, b) => {
      if (a.sidebarOrder !== null && b.sidebarOrder !== null && a.sidebarOrder !== b.sidebarOrder) {
        return a.sidebarOrder - b.sidebarOrder
      }
      if ((a.sidebarOrder !== null) !== (b.sidebarOrder !== null)) {
        return a.sidebarOrder !== null ? -1 : 1
      }
      if (a.createdAt !== null && b.createdAt !== null && a.createdAt !== b.createdAt) {
        return b.createdAt - a.createdAt
      }
      return a.name.localeCompare(b.name)
    })

    return { available: true, groups }
  } finally {
    db.close()
  }
}

export function readItemSessionOwners(orcaAppDataDir: string, warnings: string[]): Map<string, string> {
  const map = new Map<string, string>()
  const db = openReadonlyOrcaDb(path.join(orcaAppDataDir, 'bot-items.sqlite'), 'bot-items.sqlite', warnings)
  if (!db) return map
  try {
    for (const row of db.prepare('SELECT DISTINCT chat_id, owner_bot_id FROM items').iterate()) {
      const chatId = asNonEmptyString(row.chat_id)
      const ownerId = asNonEmptyString(row.owner_bot_id)
      if (chatId && ownerId && !map.has(chatId)) {
        map.set(chatId, ownerId)
      }
    }
  } catch {
    // Degrade gracefully on schema mismatch.
  } finally {
    db.close()
  }
  return map
}
