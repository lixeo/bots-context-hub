// Strict skill package inspection, directory scanning, and cross-platform alias detection.
import fs from 'node:fs'
import path from 'node:path'
import { createStoreError, parseMarkdownSections } from '../store.mjs'
import { SKILL_ID_RE } from './constants.mjs'
import { hasOwn, isPathInside, normalizeForCompare, sha256Buffer } from './args.mjs'
import { diskEntry, lstatSafe, readRegularFile, realpathOrNullOnEnoent, regularDirectory } from './locks.mjs'
import { formatAliasEntryLabel, formatAliasRootLabel } from './paths.mjs'
import { classifySkill, estimateMetadataTokens, parseSkillFrontmatter } from './metadata.mjs'
import {
  computePackageManifestAndHash,
  hasNonEmptyRegularSubdir,
  listRelativeReferenceFiles,
  packageFingerprint
} from './package.mjs'

export function inspectSkillPackageStrict(skillId, rootDir, source, orcaDigestIds, { includePackageHash = false } = {}) {
  const root = regularDirectory(rootDir)
  if (!root) return null

  const skillDir = path.join(root.dir, skillId)
  const dirProbe = diskEntry(skillDir)
  if (!dirProbe) return null

  if (dirProbe.stat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', `Skill "${skillId}" in ${source} must not be a symlink`)
  }
  if (!dirProbe.stat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} must be a regular directory`)
  }
  const realDir = fs.realpathSync(skillDir)
  if (normalizeForCompare(realDir) !== normalizeForCompare(skillDir)) {
    throw createStoreError('PATH_ESCAPE', `Skill "${skillId}" in ${source} escapes root boundary`)
  }

  const skillMdPath = path.join(realDir, 'SKILL.md')
  const mdProbe = diskEntry(skillMdPath)
  if (!mdProbe) {
    throw createStoreError('INVALID_SKILL_PACKAGE', `Skill "${skillId}" in ${source} is missing SKILL.md`)
  }
  if (mdProbe.stat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', `SKILL.md in "${skillId}" must not be a symlink`)
  }
  if (!mdProbe.stat.isFile()) {
    throw createStoreError('INVALID_SKILL_PACKAGE', `SKILL.md in "${skillId}" must be a regular file`)
  }
  const skillMdReal = fs.realpathSync(skillMdPath)
  if (!isPathInside(realDir, skillMdReal)) {
    throw createStoreError('PATH_ESCAPE', `SKILL.md in "${skillId}" escapes skill directory`)
  }

  const skillBytes = readRegularFile(skillMdReal, mdProbe.id)
  const content = skillBytes.toString('utf8')
  const frontmatter = parseSkillFrontmatter(content)
  const sections = parseMarkdownSections(content)
  const name = frontmatter.name || skillId
  const description = frontmatter.description || ''
  const category = classifySkill(skillId, frontmatter, orcaDigestIds)
  const estimatedMetadataTokens = estimateMetadataTokens(name, description)
  const hasReferences = hasNonEmptyRegularSubdir(realDir, 'references')
  const hasScripts = hasNonEmptyRegularSubdir(realDir, 'scripts')

  const pkg = includePackageHash ? computePackageManifestAndHash(realDir) : null
  const sha256 = sha256Buffer(skillBytes)
  if (pkg && pkg.skillMdSha256 !== sha256) {
    throw createStoreError('SOURCE_CHANGED', 'Skill metadata changed during inspection')
  }

  return {
    skillId,
    name,
    description,
    source,
    category,
    path: skillDir,
    realPath: realDir,
    content,
    sha256,
    packageSha256: pkg?.packageSha256 ?? null,
    fingerprint: pkg && packageFingerprint(pkg),
    legacyFingerprint: pkg && packageFingerprint(pkg, 0),
    directoryId: dirProbe.id,
    rootId: root.id,
    charCount: content.length,
    sectionCount: sections.length,
    hasReferences,
    hasScripts,
    estimatedMetadataTokens,
    upstreamVersion: frontmatter.upstreamVersion,
    upstreamCommit: frontmatter.upstreamCommit,
    updatedAt: Number(mdProbe.stat.mtimeMs)
  }
}

export function scanDirectorySkills(rootDir, source, orcaDigestIds) {
  const root = regularDirectory(rootDir)
  if (!root) return []

  const entries = fs.readdirSync(root.dir)
  entries.sort()
  const records = []
  for (const entryName of entries) {
    if (entryName.startsWith('.')) continue
    if (!SKILL_ID_RE.test(entryName)) continue
    try {
      const rec = inspectSkillPackageStrict(entryName, root.dir, source, orcaDigestIds)
      if (rec) records.push(rec)
    } catch {
      // Skip invalid/corrupt individual directories during bulk inventory scan
    }
  }
  return records
}

export function resolveWindowsPowerShellPath(env = process.env) {
  const rawRoot =
    typeof env?.SystemRoot === 'string' && env.SystemRoot.trim()
      ? env.SystemRoot.trim()
      : typeof env?.SYSTEMROOT === 'string' && env.SYSTEMROOT.trim()
        ? env.SYSTEMROOT.trim()
        : 'C:\\Windows'
  return path.win32.join(rawRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export function aliasLinkType(_linkPath) {
  // On Windows, always record and recreate directory aliases as junctions so restore works
  // without Developer Mode / SeCreateSymbolicLinkPrivilege and without spawning PowerShell.
  return process.platform === 'win32' ? 'junction' : 'dir'
}

export function findMatchingAliasRecords(skillId, globalSkillReal, aliasDirs, { includeIdentity = false, unsupportedRoots = null } = {}) {
  const matches = []
  const seenRoots = new Set()
  for (let i = 0; i < aliasDirs.length; i += 1) {
    const aliasDir = aliasDirs[i]
    let root = null
    try {
      root = regularDirectory(aliasDir)
    } catch (err) {
      if (err?.code === 'UNSUPPORTED_FILESYSTEM' && unsupportedRoots) {
        const label = formatAliasRootLabel(aliasDir, i)
        if (!unsupportedRoots.some((u) => u.label === label)) {
          unsupportedRoots.push({ label, reason: 'UNSUPPORTED_FILESYSTEM' })
        }
        continue
      }
      throw err
    }
    if (!root || seenRoots.has(root.id)) continue
    seenRoots.add(root.id)
    const candidate = path.join(root.dir, skillId)
    const probe = diskEntry(candidate)
    if (!probe?.stat.isSymbolicLink()) continue
    const targetReal = realpathOrNullOnEnoent(candidate)
    if (!targetReal) continue
    if (normalizeForCompare(targetReal) === normalizeForCompare(globalSkillReal)) {
      matches.push({
        aliasRoot: aliasDir,
        rootId: root.id,
        entryName: skillId,
        linkType: includeIdentity ? aliasLinkType(candidate) : null,
        originalTarget: globalSkillReal,
        rawTarget: includeIdentity ? fs.readlinkSync(candidate) : null,
        linkId: probe.id,
        displayLabel: formatAliasEntryLabel(aliasDir, i, skillId)
      })
    }
  }
  return matches
}
