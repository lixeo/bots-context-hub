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
  version: '0.5.0'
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
    description:
      'Store or update a shared context document in SQLite and return a compact ctx://<scope>/<key> receipt, section table of contents, and estimated saved chars. Supply author_bot for attribution. Omission preserves an existing author.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Logical scope / project / group namespace (no "/").' },
        key: { type: 'string', minLength: 1, maxLength: MAX_KEY_CHARS, description: 'Unique document key within the scope.' },
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS, description: 'Human-readable document title.' },
        summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY_CHARS, description: 'Concise summary returned in ctx_index.' },
        content: { type: 'string', maxLength: MAX_CONTENT_CHARS, description: 'Full Markdown or plain-text document content.' },
        author_bot: { type: 'string', minLength: 1, maxLength: MAX_AUTHOR_CHARS, description: 'Optional bot identifier that authored the entry.' },
        item_ref: { type: 'string', minLength: 1, maxLength: MAX_ITEM_REF_CHARS, description: 'Optional item or ticket reference (e.g., Item 26).' }
      },
      required: ['scope', 'key', 'title', 'summary', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_index',
    description:
      'List stored context entry handles, titles, summaries, char counts, section counts, authors, and timestamps without returning full document content.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Optional scope filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum number of entries to return (default 50).' },
        offset: { type: 'integer', minimum: 0, description: 'Optional pagination offset (default 0).' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ctx_get',
    description:
      'Fetch content from a ctx://<scope>/<key> handle by 1-based section integer, heading keyword string, or character offset with hard output budget truncation (max 16 KiB UTF-8 bytes per call; ~5,400 pure CJK / ~10,700 mixed Chinese-Markdown chars).',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', minLength: 1, description: 'Document handle in ctx://<scope>/<key> format.' },
        section: {
          oneOf: [{ type: 'integer', minimum: 1 }, { type: 'string', minLength: 1 }],
          description: 'Optional 1-based section integer or heading keyword string (strings are always matched against heading text).'
        },
        offset: { type: 'integer', minimum: 0, description: 'Optional UTF-16 character offset within the document or selected section.' },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, hard cap ${HARD_MAX_CHARS}; also capped at 16 KiB UTF-8 bytes, ~5,400 pure CJK / ~10,700 mixed Chinese-Markdown chars).`
        }
      },
      required: ['handle'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_search',
    description:
      'Search across stored context documents (FTS5 + multi-word AND literal CJK/substring/handle search with exact-handle and relevance priority and pagination), returning handles, section hints, and <= 400 char snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Optional scope filter.' },
        query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS, description: 'Search query (supports Chinese multi-word, English substrings, punctuation, slashes, ctx:// handles).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum hits to return (default 10).' },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Optional pagination offset (default 0).' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_get',
    description: 'Read the Single Source of Truth (SSOT) record for a scope (version, goal, decisions, constraints, open_questions, per-list pagination metadata, updated_at). Default view prioritizes latest entries.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope name.' },
        list_offset: { type: 'integer', minimum: 0, description: 'Optional forward list slice offset for paginating large SSOT arrays.' },
        list_limit: { type: 'integer', minimum: 1, maximum: MAX_SSOT_LIST_ITEMS, description: 'Optional list slice limit.' }
      },
      required: ['scope'],
      additionalProperties: false
    }
  },
  {
    name: 'ctx_ssot_patch',
    description:
      'Update a scope SSOT with mandatory optimistic locking (expected_version required; use 0 for initial creation) and return a compact fixed-size confirmation. Set goal on creation.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', minLength: 1, maxLength: MAX_SCOPE_CHARS, description: 'Target scope name.' },
        expected_version: {
          type: 'integer',
          minimum: 0,
          description: 'Required expected current version for optimistic lock check (pass 0 when creating a new SSOT).'
        },
        goal: { type: 'string', maxLength: MAX_SSOT_GOAL_CHARS, description: 'Replace the current goal text.' },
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
    description:
      'For a named rare workflow or a skill absent from resident metadata, first use skill_search(source="vault"), then skill_get by returned ID and section. Search across archived Vault and Global skills by English keywords, Chinese/CJK literals, or category, returning compact metadata summaries without full SKILL.md bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_QUERY_CHARS,
          description: 'Search query (supports English keywords, Chinese/CJK literals, and skill IDs).'
        },
        source: {
          type: 'string',
          enum: ['all', 'vault', 'global'],
          description: 'Optional inventory source filter (default "all").'
        },
        category: {
          type: 'string',
          enum: Array.from(SKILL_CATEGORIES),
          description: 'Optional skill category filter.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum hits to return (default 5, max 10).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Optional pagination offset (default 0).'
        }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'skill_get',
    description:
      'For non-resident or infrequent workflows, first skill_search(source="vault"), then skill_get by returned ID and section. Load a specific skill SKILL.md or references/<rel>.md file on demand from Vault or Global storage by 1-based section integer, heading keyword, or UTF-16 offset with hard output budget truncation.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_id: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: SKILL_ID_RE.source,
          description: 'Skill directory slug ID (e.g., "principle-fix-root-causes").'
        },
        source: {
          type: 'string',
          enum: ['auto', 'vault', 'global'],
          description: 'Where to resolve the skill from (default "auto": vault first, then global).'
        },
        section: {
          oneOf: [
            { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS }
          ],
          description: 'Optional 1-based section integer or heading keyword string.'
        },
        reference_path: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REFERENCE_PATH_CHARS,
          description: 'Optional relative Markdown path inside the skill references/ directory (e.g., "references/guide.md").'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description: 'Optional UTF-16 character offset within the document or selected section.'
        },
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_CHARS,
          description: `Maximum characters to return (default ${DEFAULT_MAX_CHARS}, hard cap ${HARD_MAX_CHARS}).`
        }
      },
      required: ['skill_id'],
      additionalProperties: false
    }
  }
]
