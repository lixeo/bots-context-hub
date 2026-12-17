// Tab 1 Hub Overview and Entry Detail queries (L1/L2 SQLite + Phase 1 file scan).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  formatHandle,
  openStore,
  parseMarkdownSections,
  resolveDbPath,
  type ContextHubStore
} from '../../mcp/store.mjs'
import type { HubEntryDetail, HubOverview, Phase1ContextFile } from '../protocol'
import { resolveBotsDir } from '../plugin-paths'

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
  const store = openStore({ dbPath: resolveDbPath(), readonly: true })
  try {
    try {
      return store.getEntry(params)
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : ''
      if (params.section !== undefined && code === 'SECTION_NOT_FOUND') {
        const fallback = store.getEntry({
          handle: params.handle,
          offset: 0,
          max_chars: params.max_chars
        })
        return { ...fallback, section_fallback: true }
      }
      throw err
    }
  } finally {
    store.close()
  }
}
