import type { MarkdownSection } from './store.mjs'

export const SKILL_ID_RE: RegExp
export const GLOBAL_SKILLS_HEALTHY_LIMIT: number
export const GLOBAL_SKILLS_WARN_LIMIT: number
export const MANAGED_MANIFEST_FILENAME: string
export const VAULT_MANIFEST_FILENAME: string
export const PROFILES_FILENAME: string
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

export interface SkillStoreOptions {
  globalSkillsDir?: string
  aliasDirs?: string[]
  vaultDir?: string
  botsDir?: string
}

export interface ResolvedSkillPaths {
  globalSkillsDir: string
  aliasDirs: string[]
  vaultDir: string
  vaultSkillsDir: string
  vaultManifestPath: string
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
  aliasLinks: string[]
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
  originalPath: string
  recordedAliasLinks: string[]
  archivedAt: number
  upstreamVersion: string | null
  upstreamCommit: string | null
  updatedAt: number
}

export interface ManagedBotSkillEntry {
  skillId: string
  source: string
  sha256: string | null
  profile: string | null
  projectedAt: number
}

export interface BotSkillInventoryItem {
  dirName: string
  botName: string
  botId: string | null
  profile: string | null
  managedSkills: ManagedBotSkillEntry[]
  manualSkills: string[]
}

export interface SkillInventorySnapshot {
  paths: {
    globalSkillsDir: string
    aliasDirs: string[]
    vaultDir: string
    botsDir: string
  }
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
  path: string
  message?: string
}

export interface ArchivePreviewResult {
  dryRun: true
  toArchive: Array<{
    skillId: string
    name: string
    category: SkillCategory
    sourcePath: string
    vaultPath: string
    sha256: string
    estimatedMetadataTokens: number
    aliasLinks: string[]
  }>
  aliasLinksToRemove: Array<{ skillId: string; linkPath: string; aliasDir: string }>
  conflicts: SkillConflictItem[]
  estimatedSavedTokens: number
}

export interface ArchiveApplyResult {
  dryRun: false
  archived: Array<{ skillId: string; vaultPath: string; sha256: string; archivedAt: number }>
  removedAliasLinks: string[]
  conflicts: SkillConflictItem[]
  estimatedSavedTokens: number
}

export interface RestorePreviewResult {
  dryRun: true
  toRestore: Array<{
    skillId: string
    vaultPath: string
    destGlobalPath: string
    aliasLinks: string[]
  }>
  aliasLinksToRestore: Array<{ skillId: string; linkPath: string }>
  conflicts: SkillConflictItem[]
}

export interface RestoreApplyResult {
  dryRun: false
  restored: Array<{ skillId: string; destGlobalPath: string; sha256: string }>
  restoredAliasLinks: string[]
  conflicts: SkillConflictItem[]
}

export interface ProjectionSkillChange {
  skillId: string
  source: 'vault' | 'global'
  sha256: string
  destPath: string
}

export interface ProjectionPreviewResult {
  dryRun: true
  botDirName: string
  profileName: string | null
  toAdd: ProjectionSkillChange[]
  toUpdate: ProjectionSkillChange[]
  toKeep: ProjectionSkillChange[]
  toRemove: Array<{ skillId: string; destPath: string }>
  missing: string[]
  manualConflicts: SkillConflictItem[]
}

export interface ProjectionApplyResult {
  dryRun: false
  botDirName: string
  profileName: string | null
  added: string[]
  updated: string[]
  removed: string[]
  missing: string[]
  manualConflicts: SkillConflictItem[]
}

export interface ClearProjectionPreviewResult {
  dryRun: true
  botDirName: string
  toRemove: Array<{ skillId: string; destPath: string }>
  preservedManualSkills: string[]
}

export interface ClearProjectionApplyResult {
  dryRun: false
  botDirName: string
  removed: string[]
  preservedManualSkills: string[]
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
export function isPathInside(parentPath: string, childPath: string): boolean
export function resolveSkillPaths(options?: SkillStoreOptions): ResolvedSkillPaths
export function parseSkillFrontmatter(content: string): SkillFrontmatter
export function estimateMetadataTokens(name: string, description: string): number
export function classifySkill(skillId: string, frontmatter: SkillFrontmatter, orcaDigestIds?: Set<string>): SkillCategory
export function readVaultManifest(options?: SkillStoreOptions): { version: number; archived: Record<string, unknown> }
export function loadRoleProfiles(options?: SkillStoreOptions): Record<string, string[]>
export function readBotManagedManifest(botDir: string): {
  version: number
  profile: string | null
  skills: Record<string, ManagedBotSkillEntry>
}
export function scanSkillInventory(options?: SkillStoreOptions): SkillInventorySnapshot
export function previewArchiveSkills(skillIds: string[], options?: SkillStoreOptions): ArchivePreviewResult
export function archiveSkills(skillIds: string[], options?: SkillStoreOptions): ArchiveApplyResult
export function previewRestoreSkills(skillIdsOrAll: string[] | 'all', options?: SkillStoreOptions): RestorePreviewResult
export function restoreSkills(skillIdsOrAll: string[] | 'all', options?: SkillStoreOptions): RestoreApplyResult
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
  params: { query: string; source?: 'all' | 'vault' | 'global'; category?: SkillCategory; limit?: number },
  options?: SkillStoreOptions
): SkillSearchResult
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
