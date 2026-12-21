// MCP server metadata, wire limits, and the 8 tool definitions (order locked).
import {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  MAX_AUTHOR_CHARS,
  MAX_CONTENT_CHARS,
  MAX_ITEM_REF_CHARS,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SCOPE_CHARS,
  MAX_SSOT_GOAL_CHARS,
  MAX_SSOT_ITEM_CHARS,
  MAX_SSOT_LIST_ITEMS,
  MAX_SUMMARY_CHARS,
  MAX_TITLE_CHARS
} from '../store.mjs'
import {
  MAX_REFERENCE_PATH_CHARS,
  SKILL_CATEGORIES,
  SKILL_ID_RE
} from '../skills-store.mjs'

export const SERVER_INFO = {
  name: 'bots-context-hub',
  version: '0.10.0'
}

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05']
export const LATEST_PROTOCOL_VERSION = '2025-06-18'

export const MAX_HEADER_BYTES = 4096
export const MAX_FRAME_BYTES = 2 * 1024 * 1024
export const MAX_BUFFER_BYTES = 4 * 1024 * 1024
export const MAX_RESPONSE_FRAME_BYTES = 64 * 1024
export const MAX_REQUEST_ID_BYTES = 256
export const MAX_BATCH_SIZE = 16

export const MUTATING_TOOLS = new Set(['ctx_put', 'ctx_ssot_patch'])
export const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

export const TOOLS = [
  {
    name: 'ctx_put',
    description: 'Store/update a context doc in SQLite; returns ctx://<scope>/<key> receipt and section TOC. Pass author_bot for attribution.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Scope namespace (no "/").' },
        key: { type: 'string', minLength: 1, maxLength: MAX_KEY_CHARS, description: 'Unique key in scope.' },
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS, description: 'Document title.' },
        summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY_CHARS, description: 'Short summary for ctx_index.' },
        content: { type: 'string', maxLength: MAX_CONTENT_CHARS, description: 'Markdown or text body.' },
        author_bot: { type: 'string', minLength: 1, maxLength: MAX_AUTHOR_CHARS, description: 'Author bot ID.' },
        item_ref: { type: 'string', minLength: 1, maxLength: MAX_ITEM_REF_CHARS, description: 'Item/ticket ref.' }
      },
      required: ['scope', 'key', 'title', 'summary', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_index',
    description: 'List context handles, titles, summaries, sizes, and section counts without full bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Scope filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max entries (default 50).' },
        offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ctx_get',
    description: 'Read a ctx://<scope>/<key> doc by section, heading, or offset (16 KiB UTF-8 cap; docs >8 KiB return 4 KiB smart TOC preview unless full=true).',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', minLength: 1, description: 'ctx://<scope>/<key> handle.' },
        section: {
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', minLength: 1 }],
          description: '1-based section index or heading keyword.'
        },
        offset: { type: 'integer', minimum: 0, description: 'UTF-16 char offset.' },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Max chars (default ${DEFAULT_MAX_CHARS}, cap ${HARD_MAX_CHARS}, 16 KiB UTF-8 cap).`
        },
        full: {
          type: 'boolean',
          description: 'Bypass smart TOC preview on docs >8 KiB.'
        }
      },
      required: ['handle'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_search',
    description: 'Hybrid FTS5 + CJK/substring/handle search across context docs; returns handles, section hints, and <=400 char snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Scope filter.' },
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS, description: 'Query (CJK, English, symbols, or ctx:// handle).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max hits (default 10).' },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Pagination offset (default 0).' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_get',
    description: 'Read scope SSOT (version, goal, decisions, constraints, open_questions, updated_at).',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope.' },
        list_offset: { type: 'integer', minimum: 0, description: 'List pagination offset.' },
        list_limit: { type: 'integer', minimum: 1, maximum: MAX_SSOT_LIST_ITEMS, description: 'List slice limit.' }
      },
      required: ['scope'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_patch',
    description: 'Update scope SSOT with optimistic lock (expected_version; 0 to create) and return a compact receipt.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope.' },
        expected_version: {
          type: 'integer',
          minimum: 0,
          description: 'Expected current version (0 for new SSOT).'
        },
        goal: { type: 'string', maxLength: MAX_SSOT_GOAL_CHARS, description: 'Replace goal text.' },
        add_decisions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_decisions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } },
        add_constraints: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_constraints: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } },
        add_open_questions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1, maxLength: MAX_SSOT_ITEM_CHARS } },
        remove_open_questions: { type: 'array', maxItems: MAX_SSOT_LIST_ITEMS, items: { type: 'string', minLength: 1 } }
      },
      required: ['scope', 'expected_version'],
      additionalProperties: false
    }
  },
  {
    name: 'skill_search',
    description: 'Search Vault/Global skills by keyword, CJK, or category; returns metadata only. For rare skills, search source="vault" then skill_get.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_QUERY_CHARS,
          description: 'Search query (keywords, CJK, or skill ID).'
        },
        source: {
          type: 'string',
          enum: ['all', 'vault', 'global'],
          description: 'Inventory filter (default "all").'
        },
        category: {
          type: 'string',
          enum: Array.from(SKILL_CATEGORIES),
          description: 'Category filter.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Max hits (default 5, max 10).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Pagination offset (default 0).'
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'skill_get',
    description: 'Load a Vault/Global SKILL.md or references/<rel>.md on demand by section, heading, or offset (budgeted).',
    inputSchema: {
      type: 'object',
      properties: {
        skill_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SKILL_ID_RE.source,
          description: 'Skill slug ID.'
        },
        source: {
          type: 'string',
          enum: ['auto', 'vault', 'global'],
          description: 'Resolution order (default "auto": vault then global).'
        },
        section: {
          oneOf: [
            { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS }
          ],
          description: '1-based section index or heading keyword.'
        },
        reference_path: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REFERENCE_PATH_CHARS,
          description: 'Relative path under references/ (e.g., "references/guide.md").'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'UTF-16 char offset.'
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Max chars (default ${DEFAULT_MAX_CHARS}, cap ${HARD_MAX_CHARS}).`
        }
      },
      required: ['skill_id'],
      additionalProperties: false
    }
  }
]
