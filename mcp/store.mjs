// Thin public facade for Context Hub SQLite storage (preserves all v0.5.0 exports).
export {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_AUTHOR_CHARS,
  MAX_CONTENT_CHARS,
  MAX_ITEM_REF_CHARS,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SCOPE_CHARS,
  MAX_SECTION_HEADING_PREVIEW_CHARS,
  MAX_SECTIONS_IN_RESPONSE,
  MAX_SECTIONS_RESPONSE_BYTES,
  MAX_SNIPPET_CHARS,
  MAX_SSOT_GOAL_CHARS,
  MAX_SSOT_ITEM_CHARS,
  MAX_SSOT_LIST_ITEMS,
  MAX_SUMMARY_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOOL_PAYLOAD_BYTES
} from './store/constants.mjs'

export {
  codePointLength,
  createStoreError,
  formatHandle,
  parseHandle,
  resolveDbPath
} from './store/errors.mjs'

export {
  clampMaxChars,
  estimatePointerSavings,
  findCaseInsensitiveUtf16Index,
  parseMarkdownSections,
  safeSliceRange,
  safeTruncate
} from './store/text.mjs'

export {
  backupDatabase,
  HUB_BACKUP_FILE_RE,
  openReadonlyDatabase,
  resolveSnapshotTempParent
} from './store/snapshot.mjs'

export {
  ContextHubStore,
  openStore
} from './store/client.mjs'
