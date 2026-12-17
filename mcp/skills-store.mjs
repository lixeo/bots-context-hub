// Thin public facade for Skills Vault & Bot Governance (preserves all v0.5.0 exports).
export {
  BOT_MANAGED_LOCK_FILENAME,
  DEFAULT_ROLE_PROFILES,
  DISCIPLINE_SKILL_ID,
  GLOBAL_SKILLS_HEALTHY_LIMIT,
  GLOBAL_SKILLS_WARN_LIMIT,
  LOW_FREQ_ORCA_SKILLS,
  MANAGED_MANIFEST_FILENAME,
  MAX_CATEGORY_CHARS,
  MAX_REFERENCE_PATH_CHARS,
  ORCA_BUNDLED_SKILLS,
  PROFILES_FILENAME,
  SKILL_CATEGORIES,
  SKILL_ID_RE,
  VAULT_LOCK_FILENAME,
  VAULT_MANIFEST_FILENAME
} from './skills/constants.mjs'

export {
  isPathInside,
  validateBotDirName,
  validateSkillId
} from './skills/args.mjs'

export {
  lstatSafe,
  withExclusiveLock
} from './skills/locks.mjs'

export { resolveSkillPaths } from './skills/paths.mjs'

export {
  classifySkill,
  estimateMetadataTokens,
  parseSkillFrontmatter
} from './skills/metadata.mjs'

export { computePackageManifestAndHash } from './skills/package.mjs'

export { resolveWindowsPowerShellPath } from './skills/catalog.mjs'

export {
  loadRoleProfiles,
  readBotManagedManifest,
  readVaultManifest,
  resolveVerifiedBotSkillsDir
} from './skills/manifest.mjs'

export { scanSkillInventory } from './skills/inventory.mjs'

export {
  archiveSkills,
  previewArchiveSkills,
  previewRestoreSkills,
  restoreSkills
} from './skills/vault-ops.mjs'

export {
  applyBotProjection,
  clearBotProjection,
  previewBotProjection,
  previewClearBotProjection,
  resolveBotDirSafe,
  resolveUniqueBotDir
} from './skills/bot-projection.mjs'

export {
  applyBotRecovery,
  applyVaultMaintenance,
  previewBotRecovery,
  previewVaultMaintenance
} from './skills/maintenance.mjs'

export {
  getSkillContent,
  searchSkills,
  validateReferencePathInput
} from './skills/content.mjs'

export {
  ensureBotDisciplineSkill,
  inspectBundledDisciplineSync,
  refreshBotDisciplineSkill,
  refreshVaultDisciplineSkill
} from './skills/discipline.mjs'
