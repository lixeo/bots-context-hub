export const DEFAULT_MAX_CHARS: number
export const HARD_MAX_CHARS: number
export const MAX_SNIPPET_CHARS: number
export const MAX_SCOPE_CHARS: number
export const MAX_KEY_CHARS: number
export const MAX_TITLE_CHARS: number
export const MAX_SUMMARY_CHARS: number
export const MAX_AUTHOR_CHARS: number
export const MAX_ITEM_REF_CHARS: number
export const MAX_CONTENT_CHARS: number
export const MAX_SECTIONS_IN_RESPONSE: number
export const MAX_SECTIONS_RESPONSE_BYTES: number
export const MAX_SECTION_HEADING_PREVIEW_CHARS: number
export const MAX_QUERY_CHARS: number
export const MAX_SSOT_GOAL_CHARS: number
export const MAX_SSOT_ITEM_CHARS: number
export const MAX_SSOT_LIST_ITEMS: number
export const MAX_TOOL_PAYLOAD_BYTES: number

export interface MarkdownSection {
  index: number
  level: number
  heading: string
  start: number
  end: number
  chars: number
}

export interface EntryIndexItem {
  handle: string
  scope: string
  key: string
  title: string
  summary: string
  char_count: number
  section_count: number
  author_bot: string | null
  item_ref: string | null
  created_at: number
  updated_at: number
  estimated_saved_chars: number
}

export interface EntryDetail {
  handle: string
  scope: string
  key: string
  title: string
  summary: string
  text: string
  offset: number
  returned_chars: number
  total_chars: number
  section_chars: number
  selected_section: MarkdownSection | null
  truncated: boolean
  next_offset: number | null
  truncation_notice: string | null
  byte_budget?: number
  truncated_by_bytes?: boolean
  smart_toc_preview?: boolean
  sections: MarkdownSection[]
  total_sections: number
  sections_truncated: boolean
  author_bot: string | null
  item_ref: string | null
  updated_at: number
}

export interface SsotListPageMeta {
  total: number
  returned: number
  offset: number
  next_offset: number | null
  truncated: boolean
  omitted_before: number
  omitted_after: number
}

export interface SsotRecord {
  scope: string
  exists: boolean
  version: number
  goal: string
  decisions: string[]
  constraints: string[]
  open_questions: string[]
  decision_count?: number
  constraint_count?: number
  open_question_count?: number
  list_offset?: number
  truncated_by_budget?: boolean
  lists?: {
    decisions: SsotListPageMeta
    constraints: SsotListPageMeta
    open_questions: SsotListPageMeta
  }
  updated_at: number
}

export interface SearchHit {
  handle: string
  scope: string
  key: string
  title: string
  matched_section: { index: number; heading: string } | null
  snippet: string
  char_count: number
  updated_at: number
}

export interface StoreAggregates {
  total_entries: number
  missing_authors: number
  total_chars: number
  total_estimated_saved_chars: number
}

export function createStoreError(code: string, message: string, details?: Record<string, unknown>): Error & {
  code: string
  details?: Record<string, unknown>
}
export function codePointLength(str: string): number
export function openReadonlyDatabase(dbPath: string): import('node:sqlite').DatabaseSync | null
export function resolveSnapshotTempParent(source: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string
export const HUB_BACKUP_FILE_RE: RegExp
export interface BackupResult {
  fileName: string
  sidecarFileName: string
  sha256: string
  bytes: number
  createdAtMs: number
  counts: { entries: number; entries_fts: number; ssot: number }
  userVersion: number
}
export function backupDatabase(dbPath: string, destDir: string, options?: { nowMs?: number }): BackupResult
export function resolveDbPath(overridePath?: string): string
export function estimatePointerSavings(handle: string, summary: string, charCount: number): number
export function formatHandle(scope: string, key: string): string
export function parseHandle(handle: string): { scope: string; key: string }
export function safeSliceRange(text: string, rawStart: number, rawEnd: number): { start: number; end: number; text: string }
export function safeTruncate(text: string, maxChars: number): string
export function clampMaxChars(value?: number): number
export function parseMarkdownSections(content: string): MarkdownSection[]
export function findCaseInsensitiveUtf16Index(haystack: string, needle: string): number

export class ContextHubStore {
  readonly dbPath: string
  readonly readonly: boolean
  readonly missingReadonlyDb: boolean

  constructor(options?: { dbPath?: string; readonly?: boolean })
  close(): void
  putEntry(params: {
    scope: string
    key: string
    title: string
    summary: string
    content: string
    author_bot?: string
    item_ref?: string
  }): {
    handle: string
    id: string
    scope: string
    key: string
    title: string
    summary: string
    char_count: number
    sections: MarkdownSection[]
    total_sections: number
    sections_truncated: boolean
    estimated_saved_chars: number
    metadata_warnings?: ['AUTHOR_BOT_MISSING']
    author_bot: string | null
    item_ref: string | null
    created_at: number
    updated_at: number
  }
  deleteEntry(handle: string): { deleted: boolean; handle: string }
  getAggregates(scope?: string | null): StoreAggregates
  hasEntryInScope(scope: string, exactKeys: string[]): boolean
  listIndex(params?: { scope?: string; limit?: number; offset?: number }): {
    scope: string | null
    count: number
    total_count: number
    offset: number
    has_more: boolean
    next_offset: number | null
    truncated_by_budget: boolean
    entries: EntryIndexItem[]
  }
  getEntry(params: {
    handle: string
    section?: number | string
    offset?: number
    max_chars?: number
    full?: boolean
  }): EntryDetail
  searchEntries(params: { scope?: string; query: string; limit?: number; offset?: number }): {
    query: string
    scope: string | null
    mode: string
    count: number
    total_count: number
    offset: number
    has_more: boolean
    next_offset: number | null
    truncated_by_budget: boolean
    hits: SearchHit[]
  }
  getSsot(scopeOrParams: string | { scope: string; list_offset?: number; list_limit?: number }): SsotRecord
  listSsots(): SsotRecord[]
  listScopes(): string[]
  patchSsot(params: {
    scope: string
    expected_version: number
    goal?: string
    add_decisions?: string[]
    remove_decisions?: string[]
    add_constraints?: string[]
    remove_constraints?: string[]
    add_open_questions?: string[]
    remove_open_questions?: string[]
  }): {
    scope: string
    exists: boolean
    version: number
    updated_at: number
    metadata_warnings?: ['SSOT_GOAL_MISSING']
    goal_chars: number
    decision_count: number
    constraint_count: number
    open_question_count: number
  }
}

export function openStore(options?: { dbPath?: string; readonly?: boolean }): ContextHubStore
