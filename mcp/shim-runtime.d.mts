export const SHIM_VERSION: number
export const POINTER_SCHEMA_VERSION: number
export const PLUGIN_KEY_RE: RegExp
export const CONTENT_HASH_RE: RegExp
export const PRIMARY_PLUGIN_KEY: string
export const LEGACY_PLUGIN_KEY: string

export interface ShimPathOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  hubHome?: string
  orcaUserDataDir?: string
}

export interface ResolvedShimPaths {
  hubHome: string
  binDir: string
  mcpShimPath: string
  cliShimPath: string
  pointerPath: string
  policyPath: string
  migrationsDir: string
}

export interface RuntimePointer {
  version: number
  pluginKey: string
  shimVersion: number
  updatedAt: number | null
}

export interface ResolvedPluginTarget {
  pluginKey: string
  contentHash: string
  versionDir: string
  targetPath: string
}

export function isStrictAbsPath(raw: string, platform?: NodeJS.Platform): boolean
export function stripWinExtendedPrefix(p: string): string
export function normalizePathForBoundary(rawPath: string, platform?: NodeJS.Platform): string
export function isStrictlyInsideDir(parentDir: string, childPath: string, platform?: NodeJS.Platform): boolean
export function resolveContextHubHome(options?: ShimPathOptions): string
export function resolveShimPaths(options?: ShimPathOptions): ResolvedShimPaths
export function resolveOrcaUserDataDir(options?: ShimPathOptions): string
export function validateRuntimePointer(raw: unknown): RuntimePointer
export function detectCurrentPluginKey(
  pluginRootDir: string,
  platform?: NodeJS.Platform
): { pluginKey: string; contentHash: string } | null
export function resolvePluginTargetScript(
  targetRelPath: string,
  options?: ShimPathOptions
): ResolvedPluginTarget
export function renderShimScript(kind: 'mcp' | 'cli'): string
