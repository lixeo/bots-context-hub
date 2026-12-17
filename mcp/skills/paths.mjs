// Multi-runtime skill root discovery and Vault/Bot path resolution.
import os from 'node:os'
import path from 'node:path'
import { PROFILES_FILENAME, VAULT_LOCK_FILENAME, VAULT_MANIFEST_FILENAME } from './constants.mjs'
import { normalizeForCompare, sha256Text } from './args.mjs'

export function parseAliasDirsEnv(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item) => typeof item === 'string' && item.trim().length > 0)
          .map((item) => path.resolve(item.trim()))
      }
    } catch {
      // Fall through to delimiter split
    }
  }
  return trimmed
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s))
}

export const KNOWN_ALIAS_ROOT_SUFFIXES = [
  ['/.claude/skills', '~/.claude/skills'],
  ['/.gemini/config/skills', '~/.gemini/config/skills'],
  ['/.gemini/antigravity-cli/skills', '~/.gemini/antigravity-cli/skills'],
  ['/.gemini/skills', '~/.gemini/skills'],
  ['/.codex/skills', '~/.codex/skills'],
  ['/.cursor/skills', '~/.cursor/skills'],
  ['/.continue/skills', '~/.continue/skills'],
  ['/.trae-cn/skills', '~/.trae-cn/skills'],
  ['/.grok/skills', '~/.grok/skills'],
  ['/.augment/skills', '~/.augment/skills'],
  ['/.zcode/skills', '~/.zcode/skills'],
  ['/.codebuddy/skills', '~/.codebuddy/skills'],
  ['/.kiro/skills', '~/.kiro/skills'],
  ['/.openclaude/skills', '~/.openclaude/skills'],
  ['/.factory/skills', '~/.factory/skills'],
  ['/.pi/agent/skills', '~/.pi/agent/skills'],
  ['/.omp/agent/skills', '~/.omp/agent/skills'],
  ['/.qoder/skills', '~/.qoder/skills'],
  ['/.prime/agent/skills', '~/.prime/agent/skills'],
  ['/.copilot/skills', '~/.copilot/skills'],
  ['/.dsh/skills', '~/.dsh/skills'],
  ['/.qwen/skills', '~/.qwen/skills'],
  ['/.hermes/skills', '~/.hermes/skills'],
  ['/opencode/skills', '~/.config/opencode/skills'],
  ['/muse/skills', '~/.config/muse/skills']
]

export function formatAliasRootLabel(aliasDir, idx) {
  const norm = aliasDir.replace(/\\/g, '/').toLowerCase()
  for (const [suffix, label] of KNOWN_ALIAS_ROOT_SUFFIXES) {
    if (norm.endsWith(suffix)) return label
  }
  return `alias[${idx}]`
}

export function formatAliasEntryLabel(aliasDir, idx, entryName) {
  return `${formatAliasRootLabel(aliasDir, idx)}/${entryName}`
}

export function resolveEnvDir(env, key) {
  const raw = env?.[key]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? path.resolve(trimmed) : null
}

export function resolveDefaultAliasDirs(home, env, globalSkillsDir) {
  const xdgConfig = resolveEnvDir(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config')
  const qwenDir =
    resolveEnvDir(env, 'QWEN_CONFIG_DIR') ??
    (resolveEnvDir(env, 'QWEN_CLI_HOME') ? path.join(resolveEnvDir(env, 'QWEN_CLI_HOME'), '.qwen') : null) ??
    resolveEnvDir(env, 'QWEN_HOME') ??
    path.join(home, '.qwen')

  const rawCandidates = [
    // Orca 1.4.311 managed provider global roots (11 providers) + env overrides
    resolveEnvDir(env, 'CLAUDE_CONFIG_DIR') ? path.join(resolveEnvDir(env, 'CLAUDE_CONFIG_DIR'), 'skills') : null,
    path.join(home, '.claude', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
    path.join(home, '.cursor', 'skills'),
    path.join(home, '.continue', 'skills'),
    path.join(home, '.trae-cn', 'skills'),
    resolveEnvDir(env, 'GROK_HOME') ? path.join(resolveEnvDir(env, 'GROK_HOME'), 'skills') : null,
    path.join(home, '.grok', 'skills'),
    path.join(home, '.augment', 'skills'),
    path.join(home, '.zcode', 'skills'),
    path.join(home, '.codebuddy', 'skills'),
    resolveEnvDir(env, 'KIRO_HOME') ? path.join(resolveEnvDir(env, 'KIRO_HOME'), 'skills') : null,
    path.join(home, '.kiro', 'skills'),
    resolveEnvDir(env, 'OPENCLAUDE_CONFIG_DIR') ? path.join(resolveEnvDir(env, 'OPENCLAUDE_CONFIG_DIR'), 'skills') : null,
    path.join(home, '.openclaude', 'skills'),
    // Additional runtime global roots from Orca skills.discover (strictly excluding ~/.agents/skills and workspace roots)
    resolveEnvDir(env, 'CODEX_HOME') ? path.join(resolveEnvDir(env, 'CODEX_HOME'), 'skills') : null,
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'skills'),
    path.join(home, '.gemini', 'antigravity-cli', 'skills'),
    path.join(home, '.factory', 'skills'),
    path.join(home, '.pi', 'agent', 'skills'),
    path.join(home, '.omp', 'agent', 'skills'),
    path.join(home, '.qoder', 'skills'),
    path.join(home, '.prime', 'agent', 'skills'),
    path.join(home, '.copilot', 'skills'),
    resolveEnvDir(env, 'DSH_HOME') ? path.join(resolveEnvDir(env, 'DSH_HOME'), 'skills') : null,
    path.join(home, '.dsh', 'skills'),
    path.join(qwenDir, 'skills'),
    path.join(home, '.qwen', 'skills'),
    path.join(xdgConfig, 'opencode', 'skills'),
    path.join(xdgConfig, 'muse', 'skills'),
    resolveEnvDir(env, 'HERMES_HOME') ? path.join(resolveEnvDir(env, 'HERMES_HOME'), 'skills') : null,
    path.join(home, '.hermes', 'skills')
  ]

  const canonicalGlobalNorm = normalizeForCompare(globalSkillsDir)
  const agentsDefaultNorm = normalizeForCompare(path.join(home, '.agents', 'skills'))
  const seen = new Set()
  const out = []
  for (const candidate of rawCandidates) {
    if (!candidate) continue
    const resolved = path.resolve(candidate)
    const key = normalizeForCompare(resolved)
    if (key === canonicalGlobalNorm || key === agentsDefaultNorm || seen.has(key)) continue
    seen.add(key)
    out.push(resolved)
  }
  return out
}

/**
 * Pure path resolver supporting both explicit options and environment overrides.
 */
export function resolveSkillPaths(options = {}) {
  const home = os.homedir()

  let globalSkillsDir
  if (typeof options.globalSkillsDir === 'string' && options.globalSkillsDir.trim()) {
    globalSkillsDir = path.resolve(options.globalSkillsDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR.trim()
  ) {
    globalSkillsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_SKILLS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_SKILLS_DIR.trim()
  ) {
    globalSkillsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_SKILLS_DIR.trim())
  } else {
    globalSkillsDir = path.join(home, '.agents', 'skills')
  }

  let aliasDirs
  if (Array.isArray(options.aliasDirs)) {
    aliasDirs = options.aliasDirs
      .filter((p) => typeof p === 'string' && p.trim().length > 0)
      .map((p) => path.resolve(p.trim()))
  } else if (process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS !== undefined) {
    aliasDirs = parseAliasDirsEnv(process.env.BOTS_CONTEXT_HUB_ALIAS_DIRS) ?? []
  } else {
    aliasDirs = resolveDefaultAliasDirs(home, process.env, globalSkillsDir)
  }

  let vaultDir
  if (typeof options.vaultDir === 'string' && options.vaultDir.trim()) {
    vaultDir = path.resolve(options.vaultDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_SKILL_VAULT === 'string' &&
    process.env.BOTS_CONTEXT_HUB_SKILL_VAULT.trim()
  ) {
    vaultDir = path.resolve(process.env.BOTS_CONTEXT_HUB_SKILL_VAULT.trim())
  } else {
    vaultDir = path.join(home, '.orca', 'skill-vault')
  }

  let botsDir
  if (typeof options.botsDir === 'string' && options.botsDir.trim()) {
    botsDir = path.resolve(options.botsDir.trim())
  } else if (
    typeof process.env.BOTS_CONTEXT_HUB_BOTS_DIR === 'string' &&
    process.env.BOTS_CONTEXT_HUB_BOTS_DIR.trim()
  ) {
    botsDir = path.resolve(process.env.BOTS_CONTEXT_HUB_BOTS_DIR.trim())
  } else {
    botsDir = path.join(home, '.orca', 'bots')
  }

  return {
    globalSkillsDir,
    aliasDirs,
    vaultDir,
    vaultSkillsDir: path.join(vaultDir, 'skills'),
    vaultManifestPath: path.join(vaultDir, VAULT_MANIFEST_FILENAME),
    vaultLockPath: path.join(path.dirname(vaultDir), `${VAULT_LOCK_FILENAME}-${sha256Text(
      process.platform === 'win32' ? path.basename(vaultDir).toLowerCase() : path.basename(vaultDir)
    ).slice(0, 24)}`),
    profilesPath: path.join(vaultDir, PROFILES_FILENAME),
    botsDir
  }
}
