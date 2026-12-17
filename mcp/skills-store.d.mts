import type { MarkdownSection } from './store.mjs'

export const SKILL_ID_RE: RegExp
export const GLOBAL_SKILLS_HEALTHY_LIMIT: number
export const GLOBAL_SKILLS_WARN_LIMIT: number
export const MANAGED_MANIFEST_FILENAME: string
export const VAULT_MANIFEST_FILENAME: string
export const PROFILES_FILENAME: string
export const VAULT_LOCK_FILENAME: string
export const BOT_MANAGED_LOCK_FILENAME: string
export const MAX_REFERENCE_PATH_CHARS: number
export const MAX_CATEGORY_CHARS: number
export const ORCA_BUNDLED_SKILLS: Set<string>
export const LOW_FREQ_ORCA_SKILLS: Set<string>
export const DEFAULT_ROLE_PROFILES: Readonly<Record<string, string[]>>
export const SKILL_CATEGORIES: Set<string>

export type SkillCategory =
  | 'pstack-principle'
  | 'pstack-workflow'
  | 'orca-bundled'
  | 'bot-discipline'
  | 'custom'

export type SkillHealthStatus = 'healthy' | 'warning' | 'over_limit'
export type ItemCommitStatus = 'committed' | 'conflict' | 'recoverable_error' | 'skipped'

export interface SkillStoreOptions {
  globalSkillsDir?: string
  aliasDirs?: string[]
  vaultDir?: string
  botsDir?: string
  expectedRevision?: number
  expectedPackageHashes?: Record<string, string>
  expectedBotId?: string | null
  expectedPlanHash?: string
  expectedVaultPlans?: Record<string, string>
  verifyBotActive?: () => void
}

export interface ResolvedSkillPaths {
  globalSkillsDir: string
  aliasDirs: string[]
  vaultDir: string
  vaultSkillsDir: string
  vaultManifestPath: string
  vaultLockPath: string
  profilesPath: string
  botsDir: string
}

export interface SkillFrontmatter {
  name: string
  description: string
  upstreamVersion: string | null
  upstreamCommit: string | null
  rawFrontmatter: string
}

export interface GlobalSkillItem {
  skillId: string
  name: string
  description: string
  source: 'global'
  category: SkillCategory
  sha256: string
  charCount: number
  sectionCount: number
  hasReferences: boolean
  hasScripts: boolean
  estimatedMetadataTokens: number
  aliasCount: number
  aliasLabels: string[]
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
}

export interface VaultSkillItem {
  skillId: string
  name: string
  description: string
  source: 'vault'
  category: SkillCategory
  sha256: string
  charCount: number
  sectionCount: number
  hasReferences: boolean
  hasScripts: boolean
  estimatedMetadataTokens: number
  recordedAliasCount: number
  recordedAliasLabels: string[]
  manifestState: string
  archivedAt: number
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
}

export interface ManagedBotSkillEntry {
  skillId: string
  source: string
  sha256: string | null
  packageSha256: string | null
  profile: string | null
  projectedAt: number
}

export interface BotSkillInventoryItem {
  dirName: string
  botName: string
  botId: string | null
  profile: string | null
  expectedSkills: string[]
  missingSources: string[]
  profileStatus: 'complete' | 'partial_missing_sources' | 'unassigned'
  pendingAction: 'projection' | 'clear_projection' | null
  canExitPending: boolean
  retainedSkills: string[]
  l1Status: 'matched' | 'manual_only' | 'missing' | 'drifted' | 'unknown'
  registeredManagedCount: number
  manifestRevision: number
  managedSkills: ManagedBotSkillEntry[]
  manualSkills: string[]
}

export interface SkillInventorySnapshot {
  paths: {
    globalSkillsLabel: string
    aliasDirLabels: string[]
    vaultLabel: string
    botsLabel: string
  }
  unsupportedRoots?: Array<{ label: string; reason: 'UNSUPPORTED_FILESYSTEM' }>
  vaultManifestRevision: number
  pendingVaultOperations: Array<{ skillId: string; action: 'archive' | 'restore'; phase: 'retry' | 'cleanup' | 'legacy'; canExit: boolean }>
  retainedVaultSkills: string[]
  tokenEstimateNote: string
  healthyLimit: number
  warnLimit: number
  healthStatus: SkillHealthStatus
  globalCount: number
  vaultCount: number
  globalEstimatedTokens: number
  vaultEstimatedTokens: number
  savedEstimatedTokens: number
  categoryCounts: Record<SkillCategory, number>
  globalSkills: GlobalSkillItem[]
  vaultSkills: VaultSkillItem[]
  profiles: Record<string, string[]>
  bots: BotSkillInventoryItem[]
  refreshedAt: number
}

export interface SkillConflictItem {
  skillId: string
  reason: string
  displayPath: string
}

export interface ArchivePreviewResult {
  dryRun: true
  manifestRevision: number
  packageHashes: Record<string, string>
  planHashes: Record<string, string>
  toArchive: Array<{
    skillId: string
    cleanupOnly: boolean
    name: string
    category: SkillCategory
    sha256: string
    packageSha256: string
    estimatedMetadataTokens: number
    aliasLabels: string[]
  }>
  aliasLinksToRemove: Array<{ skillId: string; displayLabel: string }>
  conflicts: SkillConflictItem[]
  estimatedSavedTokens: number
}

export interface ArchiveApplyResult {
  dryRun: false
  manifestRevision: number
  archived: Array<{ skillId: string; sha256: string; packageSha256: string; archivedAt: number }>
  removedAliasLabels: string[]
  items: Array<{ skillId: string; status: ItemCommitStatus; reason?: string }>
  conflicts: SkillConflictItem[]
  errors: SkillConflictItem[]
  cleanupPending: string[]
  estimatedSavedTokens: number
}

export interface RestorePreviewResult {
  dryRun: true
  manifestRevision: number
  packageHashes: Record<string, string>
  planHashes: Record<string, string>
  toRestore: Array<{
    skillId: string
    cleanupOnly: boolean
    packageSha256: string
    aliasLabels: string[]
  }>
  aliasLinksToRestore: Array<{ skillId: string; displayLabel: string }>
  conflicts: SkillConflictItem[]
}

export interface RestoreApplyResult {
  dryRun: false
  manifestRevision: number
  restored: Array<{
    skillId: string
    sha256: string
    packageSha256: string
    status: 'committed'
  }>
  cleanupPending: string[]
  partial: Array<{
    skillId: string
    sha256: string
    packageSha256: string
    pendingAliasCount: number
  }>
  conflicts: SkillConflictItem[]
  errors: SkillConflictItem[]
  restoredAliasLabels: string[]
  items: Array<{ skillId: string; status: ItemCommitStatus; reason?: string }>
}

export interface ProjectionSkillChange {
  skillId: string
  source: 'vault' | 'global'
  sha256: string
  packageSha256: string
}

export interface ProjectionRecovery {
  skillId: string
  kind: 'add' | 'update' | 'remove' | 'cleanup' | 'legacy'
}

export interface ProjectionPreviewResult {
  dryRun: true
  botId: string | null
  botName: string
  botDirName: string
  profileName: string | null
  manifestRevision: number
  skillsDirExists: boolean
  planHash: string
  packageHashes: Record<string, string>
  targetHashes: Record<string, string>
  toAdd: ProjectionSkillChange[]
  toUpdate: ProjectionSkillChange[]
  toKeep: ProjectionSkillChange[]
  toRemove: Array<{ skillId: string; displayPath: string; registryOnly: boolean }>
  missing: string[]
  manualConflicts: SkillConflictItem[]
  recovery: ProjectionRecovery | null
}

export interface ProjectionApplyResult {
  dryRun: false
  botId: string | null
  botName: string
  botDirName: string
  profileName: string | null
  manifestRevision: number
  added: string[]
  updated: string[]
  removed: string[]
  missing: string[]
  manualConflicts: SkillConflictItem[]
  items: Array<{ skillId: string; status: ItemCommitStatus; reason?: string }>
  cleanupPending: string[]
}

export interface ClearProjectionPreviewResult {
  dryRun: true
  botId: string | null
  botName: string
  botDirName: string
  manifestRevision: number
  skillsDirExists: boolean
  planHash: string
  packageHashes: Record<string, string>
  toRemove: Array<{ skillId: string; displayPath: string; registryOnly: boolean }>
  manualConflicts: SkillConflictItem[]
  preservedManualSkills: string[]
  recovery: ProjectionRecovery | null
}

export interface ClearProjectionApplyResult {
  dryRun: false
  botId: string | null
  botName: string
  botDirName: string
  manifestRevision: number
  removed: string[]
  manualConflicts: SkillConflictItem[]
  preservedManualSkills: string[]
  items: Array<{ skillId: string; status: ItemCommitStatus; reason?: string }>
  cleanupPending: string[]
}

export interface SkillSearchHit {
  skill_id: string
  name: string
  description: string
  source: 'vault' | 'global'
  category: SkillCategory
  section_count: number
  has_references: boolean
  has_scripts: boolean
  estimated_metadata_tokens: number
  match_reason: string
}

export interface SkillSearchResult {
  query: string
  source: 'all' | 'vault' | 'global'
  category: SkillCategory | null
  count: number
  total: number
  offset: number
  has_more: boolean
  next_offset: number | null
  truncated: boolean
  truncated_by_budget: boolean
  hits: SkillSearchHit[]
}

export interface SkillContentResult {
  skill_id: string
  source: 'vault' | 'global'
  category: SkillCategory
  file_path: string
  name: string
  description: string
  text: string
  offset: number
  returned_chars: number
  total_chars: number
  section_chars: number
  selected_section: MarkdownSection | null
  truncated: boolean
  next_offset: number | null
  truncation_notice: string | null
  sections: MarkdownSection[]
  total_sections: number
  sections_truncated: boolean
  references: string[]
  updated_at: number
}

export function validateSkillId(skillId: string, fieldName?: string): string
export function validateBotDirName(botDirName: string): string
export function validateReferencePathInput(rawReferencePath: string): string
export function resolveWindowsPowerShellPath(env?: NodeJS.ProcessEnv): string
export function isPathInside(parentPath: string, childPath: string): boolean
export function lstatSafe(targetPath: string): { exists: boolean; lstat: unknown }
export function withExclusiveLock<T>(lockFilePath: string, fn: () => T): T
export function resolveSkillPaths(options?: SkillStoreOptions): ResolvedSkillPaths
export function parseSkillFrontmatter(content: string): SkillFrontmatter
export function estimateMetadataTokens(name: string, description: string): number
export function classifySkill(skillId: string, frontmatter: SkillFrontmatter, orcaDigestIds?: Set<string>): SkillCategory
export function computePackageManifestAndHash(packageDir: string): {
  packageSha256: string
  skillMdSha256: string
  fileCount: number
  files: Array<{ relPath: string; sha256: string; size: number }>
  directories: string[]
}
export function readVaultManifest(options?: SkillStoreOptions): {
  version: number
  revision: number
  archived: Record<string, unknown>
}
export function loadRoleProfiles(options?: SkillStoreOptions): Record<string, string[]>
export function resolveVerifiedBotSkillsDir(
  botRealDir: string,
  opts?: { createIfMissing?: boolean }
): { exists: boolean; dir: string; id: string | null }
export function readBotManagedManifest(botDir: string): {
  version: number
  revision: number
  profile: string | null
  skills: Record<string, ManagedBotSkillEntry>
}
export function resolveBotDirSafe(
  botDirName: string,
  paths: ResolvedSkillPaths,
  expectedBotId?: string | null
): { botDirName: string; botDir: string; botId: string | null; botName: string; dirId: string; identity: string }
export function resolveUniqueBotDir(paths: ResolvedSkillPaths, botId: string): ReturnType<typeof resolveBotDirSafe>
export function scanSkillInventory(options?: SkillStoreOptions): SkillInventorySnapshot
export function previewArchiveSkills(skillIds: string[], options?: SkillStoreOptions): ArchivePreviewResult
export function archiveSkills(skillIds: string[], options?: SkillStoreOptions): ArchiveApplyResult
export function previewRestoreSkills(skillIdsOrAll: string[] | 'all', options?: SkillStoreOptions): RestorePreviewResult
export function restoreSkills(skillIdsOrAll: string[] | 'all', options?: SkillStoreOptions): RestoreApplyResult
export interface SkillMaintenancePlan {
  skillId: string
  subject: 'vault' | 'bot'
  mode: 'migrate' | 'release' | 'restore_original'
  reason: string | null
  planHash: string
}
export interface SkillMaintenanceResult {
  skillId: string
  mode: SkillMaintenancePlan['mode']
  retained: boolean
}
export function previewVaultMaintenance(skillId: string, action: 'migrate' | 'recover', options?: SkillStoreOptions): SkillMaintenancePlan
export function applyVaultMaintenance(skillId: string, action: 'migrate' | 'recover', options?: SkillStoreOptions): SkillMaintenanceResult
export function previewBotRecovery(botDirName: string, options?: SkillStoreOptions): SkillMaintenancePlan
export function applyBotRecovery(botDirName: string, options?: SkillStoreOptions): SkillMaintenanceResult
export function previewBotProjection(
  botDirName: string,
  skillIds: string[] | null,
  profileName?: string | null,
  options?: SkillStoreOptions
): ProjectionPreviewResult
export function applyBotProjection(
  botDirName: string,
  skillIds: string[] | null,
  profileName?: string | null,
  options?: SkillStoreOptions
): ProjectionApplyResult
export function previewClearBotProjection(botDirName: string, options?: SkillStoreOptions): ClearProjectionPreviewResult
export function clearBotProjection(botDirName: string, options?: SkillStoreOptions): ClearProjectionApplyResult
export function searchSkills(
  params: { query: string; source?: 'all' | 'vault' | 'global'; category?: SkillCategory; limit?: number; offset?: number },
  options?: SkillStoreOptions
): SkillSearchResult
export const DISCIPLINE_SKILL_ID: string

export interface BundledDisciplineSyncStatus {
  skillId: string
  bundledSha256: string
  bundledPackageSha256: string
  targetSource: 'vault' | 'global'
  vaultPresent: boolean
  vaultSha256: string | null
  vaultPackageSha256: string | null
  currentSourceSha256: string | null
  currentSourcePackageSha256: string | null
  vaultManifestRevision: number
  vaultNeedsUpdate: boolean
  outdatedBots: Array<{
    dirName: string
    botName: string
    botId: string | null
    profile: string | null
    currentSha256: string | null
    currentPackageSha256: string | null
  }>
  needsRefresh: boolean
}

export function inspectBundledDisciplineSync(
  bundleSkillDir: string,
  options?: SkillStoreOptions
): BundledDisciplineSyncStatus

export function refreshVaultDisciplineSkill(
  bundleSkillDir: string,
  options?: SkillStoreOptions & { expectedBundledPackageSha256?: string }
): {
  updated: boolean
  manifestRevision: number
  previousSha256: string | null
  newSha256: string
  newPackageSha256: string
}

export function refreshBotDisciplineSkill(
  botDirName: string,
  options?: SkillStoreOptions & { allowInitialAdd?: boolean; fallbackProfile?: string | null }
): {
  updated: boolean
  botId: string | null
  botName: string
  botDirName: string
  profileName: string | null
  manifestRevision: number
  sha256: string | null
  packageSha256: string | null
}

export function ensureBotDisciplineSkill(
  botDirName: string,
  options?: SkillStoreOptions & { fallbackProfile?: string | null }
): ReturnType<typeof refreshBotDisciplineSkill>

export function getSkillContent(
  params: {
    skill_id: string
    source?: 'auto' | 'vault' | 'global'
    section?: number | string
    reference_path?: string
    offset?: number
    max_chars?: number
  },
  options?: SkillStoreOptions
): SkillContentResult
