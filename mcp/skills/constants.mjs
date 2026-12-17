// Shared constants, limits, default role profiles, and error code sets for Skills Vault.
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
export const GLOBAL_SKILLS_HEALTHY_LIMIT = 12
export const GLOBAL_SKILLS_WARN_LIMIT = 30
export const MANAGED_MANIFEST_FILENAME = '.orca-skill-managed.json'
export const VAULT_MANIFEST_FILENAME = 'vault-manifest.json'
export const PROFILES_FILENAME = 'profiles.json'
export const VAULT_LOCK_FILENAME = '.vault.lock'
export const BOT_MANAGED_LOCK_FILENAME = '.orca-skill-managed.lock'
export const BOT_TRANSACTION_FILENAME = '.orca-skill-transaction.json'
export const RETAINED_OPERATIONS_FILENAME = '.orca-skill-retained.json'
export const TREE_FINGERPRINT_VERSION = 1
export const TRANSACTION_VERSION = 2
export const SHA256_RE = /^[a-f0-9]{64}$/
export const DISK_ID_RE = /^\d+:\d+:-?\d+$/
export const TRANSACTION_DIR_RE = /^\.orca-skill-txn-[a-f0-9]{32}$/
export const PROFILE_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u
export const GOVERNANCE_ERROR_CODES = new Set([
  'ALIAS_PENDING', 'COPY_VERIFY_FAILED', 'DESTINATION_EXISTS', 'INVALID_SKILL_PACKAGE', 'IO_ERROR',
  'LEGACY_MANIFEST', 'MANIFEST_CORRUPT', 'PATH_ESCAPE', 'RECOVERY_CONFLICT', 'RECOVERY_PENDING',
  'PUBLISH_UNSUPPORTED', 'PUBLISH_CROSS_VOLUME', 'PUBLISH_PATH_UNAVAILABLE',
  'MIGRATION_SOURCE_UNVERIFIED',
  'SOURCE_CHANGED', 'SYMLINK_NOT_ALLOWED'
])
export const MAX_REFERENCE_PATH_CHARS = 256
export const MAX_CATEGORY_CHARS = 64

export const ORCA_BUNDLED_SKILLS = new Set([
  'orca-cli',
  'orca-computer-use',
  'orca-emulator',
  'orca-emulator-android',
  'orca-jira',
  'orca-linear',
  'orca-per-workspace-env',
  'orca-plugin-authoring',
  'orchestration',
  'jira-tickets',
  'linear-tickets'
])

export const LOW_FREQ_ORCA_SKILLS = new Set([
  'orca-computer-use',
  'orca-emulator',
  'orca-emulator-android',
  'orca-jira',
  'orca-linear',
  'orca-per-workspace-env',
  'orca-plugin-authoring',
  'jira-tickets',
  'linear-tickets'
])

export const DEFAULT_ROLE_PROFILES = Object.freeze({
  'group-common': ['bots-group-context-discipline'],
  lead: ['bots-group-context-discipline', 'architect', 'plan'],
  researcher: ['bots-group-context-discipline', 'how', 'why'],
  builder: ['bots-group-context-discipline', 'typescript-best-practices', 'tdd'],
  reviewer: ['bots-group-context-discipline', 'interrogate', 'blast-radius'],
  verifier: ['bots-group-context-discipline', 'tdd', 'benchmark-checklist']
})

export const SKILL_CATEGORIES = new Set([
  'pstack-principle',
  'pstack-workflow',
  'orca-bundled',
  'bot-discipline',
  'custom'
])

export const DISCIPLINE_SKILL_ID = 'bots-group-context-discipline'
