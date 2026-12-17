// ContextHubStore SQLite client facade composing entries, search, and SSOT operations.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runWithBusyRetry } from './constants.mjs'
import { resolveDbPath } from './errors.mjs'
import { openReadonlyDatabase } from './snapshot.mjs'
import {
  deleteEntry,
  getAggregates,
  getEntry,
  hasEntryInScope,
  listIndex,
  putEntry
} from './entries.mjs'
import { searchEntries } from './search.mjs'
import {
  getSsot,
  listScopes,
  listSsots,
  patchSsot
} from './ssot.mjs'

export class ContextHubStore {
  constructor(options = {}) {
    this.dbPath = resolveDbPath(options.dbPath)
    this.readonly = Boolean(options.readonly)
    this.db = null
    this.missingReadonlyDb = false

    if (this.readonly) {
      this.db = openReadonlyDatabase(this.dbPath)
      if (!this.db) {
        this.missingReadonlyDb = true
        return
      }
      return
    }

    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    // Set busy_timeout BEFORE switching journal_mode or creating tables to prevent cold-start SQLITE_BUSY.
    this.db.exec('PRAGMA busy_timeout = 5000;')
    runWithBusyRetry(() => {
      this.db.exec('PRAGMA journal_mode = WAL;')
    })
    runWithBusyRetry(() => {
      this.#initSchema()
    })
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        sections_json TEXT NOT NULL,
        char_count INTEGER NOT NULL,
        author_bot TEXT,
        item_ref TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope, key)
      );

      CREATE INDEX IF NOT EXISTS idx_entries_scope_updated
        ON entries(scope, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        entry_id UNINDEXED,
        scope,
        key,
        title,
        summary,
        content
      );

      CREATE TABLE IF NOT EXISTS ssot (
        scope TEXT PRIMARY KEY,
        goal TEXT NOT NULL DEFAULT '',
        decisions_json TEXT NOT NULL DEFAULT '[]',
        constraints_json TEXT NOT NULL DEFAULT '[]',
        open_questions_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
    `)
  }

  close() {
    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  putEntry(params) { return putEntry(this, params) }
  deleteEntry(handle) { return deleteEntry(this, handle) }
  getAggregates(scope = null) { return getAggregates(this, scope) }
  hasEntryInScope(scope, exactKeys) { return hasEntryInScope(this, scope, exactKeys) }
  listIndex(params = {}) { return listIndex(this, params) }
  getEntry(params) { return getEntry(this, params) }
  searchEntries(params) { return searchEntries(this, params) }
  getSsot(scopeOrParams) { return getSsot(this, scopeOrParams) }
  listSsots() { return listSsots(this) }
  listScopes() { return listScopes(this) }
  patchSsot(params) { return patchSsot(this, params) }
}

export function openStore(options = {}) {
  return new ContextHubStore(options)
}
