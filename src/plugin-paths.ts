// Single authoritative plugin root and runtime path resolver (never infer root from submodule depth).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PLUGIN_ROOT_DIR = path.resolve(SRC_DIR, '..')

export function resolvePluginRootDir(): string {
  const override = process.env.BOTS_CONTEXT_HUB_PLUGIN_ROOT?.trim()
  if (override) return path.resolve(override)
  return DEFAULT_PLUGIN_ROOT_DIR
}

export function resolveMcpServerPath(): string {
  return path.join(resolvePluginRootDir(), 'mcp', 'server.mjs')
}

export function resolveToolOutputGuardSourcePath(): string {
  return path.join(resolvePluginRootDir(), 'mcp', 'tool-output-guard.mjs')
}

export function resolveBundledDisciplineDir(): string {
  return path.join(resolvePluginRootDir(), 'skills', 'bots-group-context-discipline')
}

export function resolveBotsDir(): string {
  const override = process.env.BOTS_CONTEXT_HUB_BOTS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.orca', 'bots')
}

export function resolveSkillsDir(): string {
  const globalOverride = process.env.BOTS_CONTEXT_HUB_GLOBAL_SKILLS_DIR?.trim()
  if (globalOverride) return path.resolve(globalOverride)
  const override = process.env.BOTS_CONTEXT_HUB_SKILLS_DIR?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), '.agents', 'skills')
}

export function readRegularFileText(filePath: string, maxBytes = 1024 * 1024): string | null {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const fstat = fs.fstatSync(fd)
      if (!fstat.isFile() || fstat.size > maxBytes) return null
      const buf = Buffer.alloc(fstat.size)
      const bytesRead = fs.readSync(fd, buf, 0, fstat.size, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}
