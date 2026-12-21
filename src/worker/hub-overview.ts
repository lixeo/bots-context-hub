// Tab 1 Hub Overview and Entry Detail queries (L1/L2 SQLite + Phase 1 file scan).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  formatHandle,
  openStore,
  parseHandle,
  parseMarkdownSections,
  resolveDbPath,
  type ContextHubStore
} from '../../mcp/store.mjs'
import {
  HUB_SEARCH_QUERY_EMPTY_MESSAGE,
  validateHubHandleParts,
  validateHubSearchQueryInput
} from '../hub-input'
import type { HubEntryDetail, HubOverview, HubSearchResult, Phase1ContextFile } from '../protocol'
import { resolveBotsDir } from '../plugin-paths'

const HUB_SEARCH_DEFAULT_LIMIT = 20
const HUB_SEARCH_MAX_LIMIT = 20

function hubError(message: string, code: string): Error {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  return err
}

function errorCode(err: unknown): string {
  return err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : ''
}

function normalizeWorkerHandle(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) throw hubError('请输入 ctx://<scope>/<key> 句柄。', 'INVALID_HANDLE')
  let parsed: { scope: string; key: string }
  try {
    parsed = parseHandle(trimmed)
  } catch {
    throw hubError('句柄格式无效：应为 ctx://<scope>/<key>。', 'INVALID_HANDLE')
  }
  const problem = validateHubHandleParts(trimmed, parsed.scope, parsed.key)
  if (problem) throw hubError(problem, 'INVALID_HANDLE')
  return `ctx://${parsed.scope}/${parsed.key}`
}

function sanitizeHubReadError(err: unknown): Error {
  const code = errorCode(err)
  if (code === 'NOT_FOUND') return hubError('未找到该条目，请检查 handle 是否正确。', code)
  if (code === 'INVALID_PARAMS') return hubError('句柄或读取参数无效。', code)
  if (code === 'SECTION_NOT_FOUND') return hubError('未找到指定章节。', code)
  if (code === 'BUDGET_TOO_SMALL') return hubError('读取预算不足。', code)
  if (code === 'READ_FAILED' || code === 'INVALID_HANDLE' || code === 'SEARCH_FAILED') {
    return hubError('读取条目失败，请稍后重试。', code)
  }
  return hubError('读取只读快照失败或条目不可用，请稍后重试。', code || 'HUB_READ_FAILED')
}

function extractMarkdownTitle(filePath: string, fallback: string): string {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(1024)
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
      const head = buf.subarray(0, bytesRead).toString('utf8')
      const match = head.match(/^ {0,3}#[ \t]+(.+)$/m)
      return match ? match[1].trim() : fallback
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return fallback
  }
}

function scanPhase1ContextFiles(
  botsDir: string,
  store: ContextHubStore,
  scopeFilter?: string
): Phase1ContextFile[] {
  const contextRoot = path.join(botsDir, 'group-orca', 'context')
  if (!fs.existsSync(contextRoot)) return []

  const results: Phase1ContextFile[] = []
  const walk = (currentDir: string, depth: number): void => {
    if (depth > 4) return
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirents) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue

      let stat: fs.Stats
      try {
        stat = fs.statSync(fullPath)
      } catch {
        continue
      }
      if (!stat.isFile()) continue

      const relativePath = path.relative(contextRoot, fullPath).replace(/\\/g, '/')
      const parts = relativePath.split('/')
      const scopePart = parts.length > 1 ? parts[0] : 'group-orca'
      if (scopeFilter && scopePart !== scopeFilter) continue

      const withinScopePath = parts.length > 1 ? parts.slice(1).join('/') : relativePath
      // Single canonical key per file: strip one trailing .md extension (exact case-sensitive match).
      const canonicalKey = withinScopePath.replace(/\.md$/i, '')

      const title = extractMarkdownTitle(fullPath, entry.name)
      const isIngested = store.hasEntryInScope(scopePart, [canonicalKey])

      results.push({
        scope: scopePart,
        relativePath,
        fileName: entry.name,
        title,
        sizeBytes: stat.size,
        updatedAt: Math.floor(stat.mtimeMs),
        status: isIngested ? 'ingested' : 'file-only'
      })
    }
  }

  walk(contextRoot, 0)
  results.sort((a, b) => b.updatedAt - a.updatedAt)
  return results
}

export function buildHubOverview(params?: { scope?: string; offset?: number; limit?: number }): HubOverview {
  const normalizedScope = typeof params?.scope === 'string' && params.scope.trim() ? params.scope.trim() : undefined
  const offset =
    typeof params?.offset === 'number' && Number.isSafeInteger(params.offset) && params.offset >= 0
      ? params.offset
      : 0
  const limit =
    typeof params?.limit === 'number' && Number.isSafeInteger(params.limit) && params.limit >= 1
      ? Math.min(200, params.limit)
      : 50

  const dbPath = resolveDbPath()
  const store = openStore({ dbPath, readonly: true })
  try {
    const dbExists = !store.missingReadonlyDb
    const scopes = store.listScopes()
    const ssots = store.listSsots()
    const listArgs: { scope?: string; offset: number; limit: number } = { offset, limit }
    if (normalizedScope) listArgs.scope = normalizedScope
    const index = store.listIndex(listArgs)
    const aggregates = store.getAggregates(normalizedScope ?? null)
    const phase1Files = scanPhase1ContextFiles(resolveBotsDir(), store, normalizedScope)

    return {
      dbPath: 'hub.sqlite',
      dbExists,
      missingAuthors: aggregates.missing_authors,
      scopeFilter: normalizedScope ?? null,
      scopes,
      ssots,
      entries: index.entries,
      entriesOffset: offset,
      entriesLimit: limit,
      entriesHasMore: index.has_more,
      entriesNextOffset: index.next_offset,
      totalEntries: aggregates.total_entries,
      totalChars: aggregates.total_chars,
      estimatedSavedChars: aggregates.total_estimated_saved_chars,
      phase1Files,
      refreshedAt: Date.now()
    }
  } finally {
    store.close()
  }
}

export function readHubEntryDetail(params: {
  handle: string
  section?: number | string
  offset?: number
  max_chars?: number
}): HubEntryDetail {
  const handle = normalizeWorkerHandle(params?.handle)
  const store = openStore({ dbPath: resolveDbPath(), readonly: true })
  try {
    try {
      return store.getEntry({ ...params, handle })
    } catch (err) {
      const code = errorCode(err)
      if (params?.section !== undefined && code === 'SECTION_NOT_FOUND') {
        try {
          const fallback = store.getEntry({ handle, offset: 0, max_chars: params.max_chars })
          return { ...fallback, section_fallback: true }
        } catch (fallbackErr) {
          throw sanitizeHubReadError(fallbackErr)
        }
      }
      throw sanitizeHubReadError(err)
    }
  } finally {
    store.close()
  }
}

export function searchHubEntries(params?: {
  query?: unknown
  scope?: unknown
  limit?: unknown
  offset?: unknown
}): HubSearchResult {
  const validated = validateHubSearchQueryInput(params?.query)
  if (!validated.ok) throw hubError(validated.message, 'INVALID_PARAMS')
  if (!validated.query) throw hubError(HUB_SEARCH_QUERY_EMPTY_MESSAGE, 'INVALID_PARAMS')

  const requestedLimit = params?.limit
  const limit =
    typeof requestedLimit === 'number' && Number.isSafeInteger(requestedLimit) && requestedLimit >= 1
      ? Math.min(HUB_SEARCH_MAX_LIMIT, requestedLimit)
      : HUB_SEARCH_DEFAULT_LIMIT
  const requestedOffset = params?.offset
  const offset =
    typeof requestedOffset === 'number' && Number.isSafeInteger(requestedOffset) && requestedOffset >= 0
      ? requestedOffset
      : 0
  const scope = typeof params?.scope === 'string' && params.scope.trim() ? params.scope.trim() : undefined
  const searchArgs: { query: string; scope?: string; limit: number; offset: number } = {
    query: validated.query,
    limit,
    offset
  }
  if (scope) searchArgs.scope = scope

  const store = openStore({ dbPath: resolveDbPath(), readonly: true })
  try {
    return store.searchEntries(searchArgs) as HubSearchResult
  } catch (err) {
    const code = errorCode(err)
    if (code === 'INVALID_PARAMS') throw hubError('搜索参数无效。', code)
    throw hubError('搜索不可用：读取只读快照失败，请稍后重试。', code || 'SEARCH_FAILED')
  } finally {
    store.close()
  }
}
