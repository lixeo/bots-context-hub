// SKILL.md frontmatter parsing, token estimation, and category classification.
import fs from 'node:fs'
import path from 'node:path'
import { LOW_FREQ_ORCA_SKILLS, ORCA_BUNDLED_SKILLS, SKILL_CATEGORIES, SKILL_ID_RE } from './constants.mjs'
import { isPlainObject } from './args.mjs'
import { diskEntry, lstatSafe, readRegularFile, regularDirectory } from './locks.mjs'

export function unquoteYamlScalar(raw) {
  const s = raw.trim()
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1)
    if (s.startsWith('"')) {
      return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    return inner.replace(/''/g, "'")
  }
  return s
}

export function parseSkillFrontmatter(content) {
  const text = typeof content === 'string' ? content : ''
  const result = {
    name: '',
    description: '',
    upstreamVersion: null,
    upstreamCommit: null,
    rawFrontmatter: ''
  }

  const openMatch = text.match(/^---[ \t]*\r?\n/)
  if (!openMatch) return result

  const afterOpen = text.slice(openMatch[0].length)
  const closeMatch = afterOpen.match(/\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!closeMatch || closeMatch.index === undefined) return result

  const fmText = afterOpen.slice(0, closeMatch.index)
  result.rawFrontmatter = fmText
  const lines = fmText.split(/\r?\n/)

  const parsed = {}
  let inMetadata = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue

    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      inMetadata = false
    }

    const kvMatch = line.match(/^([ \t]*)([a-zA-Z0-9_.-]+)[ \t]*:[ \t]*(.*)$/)
    if (!kvMatch) continue

    const key = kvMatch[2]
    const rawVal = kvMatch[3].trim()

    if (indent === 0 && key === 'metadata' && rawVal === '') {
      inMetadata = true
      continue
    }

    if (indent > 0 && !inMetadata) continue

    let value = ''
    if (rawVal === '>' || rawVal === '>-' || rawVal === '|' || rawVal === '|-') {
      const isFolded = rawVal.startsWith('>')
      const blockLines = []
      let j = i + 1
      let blockIndent = null
      while (j < lines.length) {
        const nextLine = lines[j]
        if (!nextLine.trim()) {
          blockLines.push('')
          j += 1
          continue
        }
        const nextIndent = nextLine.length - nextLine.trimStart().length
        if (nextIndent <= indent) break
        if (blockIndent === null) blockIndent = nextIndent
        blockLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)))
        j += 1
      }
      i = j - 1
      value = isFolded
        ? blockLines.join('\n').replace(/\n+/g, ' ').trim()
        : blockLines.join('\n').trim()
    } else {
      value = unquoteYamlScalar(rawVal)
    }

    if (inMetadata) {
      parsed[`metadata.${key}`] = value
    } else {
      parsed[key] = value
    }
  }

  result.name = parsed.name || ''
  result.description = parsed.description || ''
  result.upstreamVersion = parsed['upstream-version'] || parsed['metadata.upstream-version'] || null
  result.upstreamCommit = parsed['upstream-commit'] || parsed['metadata.upstream-commit'] || null
  return result
}

export function estimateMetadataTokens(name, description) {
  const combined = `${name || ''} ${description || ''}`.trim()
  if (!combined) return 0
  let cjk = 0
  let nonCjk = 0
  for (const ch of combined) {
    if (/[\p{Script=Han}\u3040-\u30ff\uac00-\ud7af]/u.test(ch)) {
      cjk += 1
    } else {
      nonCjk += 1
    }
  }
  return Math.round(nonCjk / 4 + cjk)
}

export function readOrcaDigestSkillIds(globalSkillsDir) {
  const ids = new Set()
  const root = regularDirectory(globalSkillsDir)
  if (!root) return ids
  for (const fileName of ['.orca-skill-digests', '.orca-skill-digests.json']) {
    const filePath = path.join(root.dir, fileName)
    const probe = diskEntry(filePath)
    if (!probe?.stat.isFile()) continue
    try {
      const raw = readRegularFile(filePath, probe.id).toString('utf8')
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed)) {
        for (const k of Object.keys(parsed)) {
          if (SKILL_ID_RE.test(k)) ids.add(k)
        }
      }
    } catch {
      // Ignore malformed Orca digest hint file
    }
  }
  return ids
}

export function classifySkill(skillId, frontmatter, orcaDigestIds = new Set()) {
  if (skillId === 'bots-group-context-discipline') return 'bot-discipline'
  if (skillId.startsWith('principle-')) return 'pstack-principle'
  if (ORCA_BUNDLED_SKILLS.has(skillId) || orcaDigestIds.has(skillId)) return 'orca-bundled'
  const fmLower = `${frontmatter.rawFrontmatter || ''} ${frontmatter.description || ''}`.toLowerCase()
  if (
    frontmatter.upstreamVersion ||
    frontmatter.upstreamCommit ||
    skillId.includes('pstack') ||
    skillId.startsWith('poteto-') ||
    fmLower.includes('pstack')
  ) {
    return 'pstack-workflow'
  }
  return 'custom'
}
