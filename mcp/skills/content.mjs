// Read-only MCP skill_search and skill_get content/reference retrieval.
import fs from 'node:fs'
import path from 'node:path'
import {
  clampMaxChars,
  codePointLength,
  createStoreError,
  findCaseInsensitiveUtf16Index,
  MAX_QUERY_CHARS,
  MAX_SECTIONS_RESPONSE_BYTES,
  MAX_TOOL_PAYLOAD_BYTES,
  parseMarkdownSections,
  safeSliceRange,
  safeTruncate
} from '../store.mjs'
import {
  capSectionsForResponse,
  isHighSurrogate,
  isLowSurrogate,
  truncateHeadingPreview,
  truncateUtf8ToBytes
} from '../store/text.mjs'
import { MAX_CATEGORY_CHARS, MAX_REFERENCE_PATH_CHARS, SKILL_CATEGORIES, SKILL_ID_RE } from './constants.mjs'
import {
  assertAllowedKeys,
  assertPlainObject,
  assertSafeIntegerRange,
  hasOwn,
  isPathInside,
  validateSkillId
} from './args.mjs'
import { diskEntry, lstatSafe, readRegularFile, regularDirectory } from './locks.mjs'
import { resolveSkillPaths } from './paths.mjs'
import { parseSkillFrontmatter, readOrcaDigestSkillIds } from './metadata.mjs'
import { listRelativeReferenceFiles } from './package.mjs'
import { inspectSkillPackageStrict, scanDirectorySkills } from './catalog.mjs'

export function validateReferencePathInput(rawReferencePath) {
  if (typeof rawReferencePath !== 'string') {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a non-empty string')
  }
  if (rawReferencePath.length === 0 || codePointLength(rawReferencePath) > MAX_REFERENCE_PATH_CHARS) {
    throw createStoreError(
      'INVALID_PARAMS',
      `Field "reference_path" must be between 1 and ${MAX_REFERENCE_PATH_CHARS} characters`
    )
  }
  if (rawReferencePath !== rawReferencePath.trim() || /[\x00-\x1f\x7f\\:]/.test(rawReferencePath)) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a normalized POSIX relative path inside references/')
  }
  if (
    rawReferencePath.startsWith('/') ||
    rawReferencePath.split('/').some((seg) => seg === '' || seg === '..' || seg === '.')
  ) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must be a relative path without ".", "..", or absolute prefix')
  }
  const relInsideRefs = rawReferencePath.startsWith('references/')
    ? rawReferencePath.slice('references/'.length)
    : rawReferencePath
  if (!relInsideRefs || !relInsideRefs.toLowerCase().endsWith('.md')) {
    throw createStoreError('INVALID_PARAMS', 'Field "reference_path" must target a .md file inside references/')
  }
  return relInsideRefs
}

export function resolveReferenceFileSafe(skillRealDir, relInsideRefs) {
  const refsRoot = path.join(skillRealDir, 'references')
  const refsProbe = lstatSafe(refsRoot)
  if (!refsProbe.exists) {
    throw createStoreError('REFERENCE_NOT_FOUND', 'Skill has no references/ directory')
  }
  if (refsProbe.lstat.isSymbolicLink()) {
    throw createStoreError('SYMLINK_NOT_ALLOWED', 'Skill references/ must not be a symlink')
  }
  if (!refsProbe.lstat.isDirectory()) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ must be a regular directory')
  }
  const refsRootReal = fs.realpathSync(refsRoot)
  if (!isPathInside(skillRealDir, refsRootReal)) {
    throw createStoreError('PATH_ESCAPE', 'Skill references/ escapes skill directory')
  }

  // Verify every intermediate segment is not a symlink
  const segments = relInsideRefs.split('/')
  let cur = refsRootReal
  let identity
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i])
    const segProbe = diskEntry(cur)
    if (!segProbe) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference file not found: references/${relInsideRefs}`)
    }
    if (segProbe.stat.isSymbolicLink()) {
      throw createStoreError('SYMLINK_NOT_ALLOWED', 'Symlink entries inside references/ are forbidden')
    }
    if (i < segments.length - 1 && !segProbe.stat.isDirectory()) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference path segment is not a directory: references/${relInsideRefs}`)
    }
    if (i === segments.length - 1 && !segProbe.stat.isFile()) {
      throw createStoreError('REFERENCE_NOT_FOUND', `Reference path is not a regular file: references/${relInsideRefs}`)
    }
    identity = segProbe.id
  }

  const candidateReal = fs.realpathSync(cur)
  if (!isPathInside(refsRootReal, candidateReal)) {
    throw createStoreError('PATH_ESCAPE', 'Reference path escapes references/ directory')
  }

  return {
    filePath: candidateReal,
    identity,
    displayPath: `references/${relInsideRefs}`
  }
}

/**
 * On-demand search across Vault and Global skills (metadata-only, never leaks full SKILL.md body).
 * All parameters are validated strictly BEFORE any disk I/O.
 */
export function searchSkills(params, options = {}) {
  assertPlainObject(params, 'skill_search arguments')
  assertAllowedKeys(params, ['query', 'source', 'category', 'limit', 'offset'], 'skill_search')

  if (typeof params.query !== 'string') {
    const msg = 'Field "query" must be a string.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }
  if (codePointLength(params.query) > MAX_QUERY_CHARS) {
    const msg = `Field "query" exceeds max length of ${MAX_QUERY_CHARS} characters.`
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }
  const query = params.query.trim()
  if (!query) {
    const msg = 'Field "query" must be a non-empty string.'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'query', safeMessage: msg })
  }

  const source = params.source === undefined ? 'all' : params.source
  if (source !== 'all' && source !== 'vault' && source !== 'global') {
    const msg = 'Field "source" must be one of "all", "vault", "global".'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'source', safeMessage: msg })
  }

  let category = null
  if (params.category !== undefined) {
    if (
      typeof params.category !== 'string' ||
      codePointLength(params.category) > MAX_CATEGORY_CHARS ||
      !SKILL_CATEGORIES.has(params.category)
    ) {
      const msg = `Field "category" must be one of: ${Array.from(SKILL_CATEGORIES).join(', ')}.`
      throw createStoreError('INVALID_PARAMS', msg, { field: 'category', safeMessage: msg })
    }
    category = params.category
  }

  const limit = params.limit === undefined ? 5 : assertSafeIntegerRange(params.limit, 'limit', 1, 10)
  const offset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  const paths = resolveSkillPaths(options)
  if (source !== 'global') regularDirectory(paths.vaultDir)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  const candidates = []
  const seenIds = new Set()
  const addRecords = (recs) => {
    for (const rec of recs) {
      if (seenIds.has(rec.skillId)) continue
      seenIds.add(rec.skillId)
      candidates.push(rec)
    }
  }

  if (source === 'all' || source === 'vault') {
    addRecords(scanDirectorySkills(paths.vaultSkillsDir, 'vault', orcaDigestIds))
    const vault = regularDirectory(paths.vaultSkillsDir)
    if (vault) {
      for (const id of fs.readdirSync(vault.dir)) {
        if (SKILL_ID_RE.test(id)) seenIds.add(id)
      }
    }
  }
  if (source === 'all' || source === 'global') {
    addRecords(scanDirectorySkills(paths.globalSkillsDir, 'global', orcaDigestIds))
  }

  const tokens = query.split(/\s+/).filter(Boolean)
  const isWildcard = query === '*'
  const scored = []

  for (const rec of candidates) {
    if (category && rec.category !== category) continue

    let score = 0
    let matchReason = ''

    if (isWildcard) {
      score = 10
      matchReason = 'wildcard_all'
    } else if (rec.skillId.toLowerCase() === query.toLowerCase() || rec.name.toLowerCase() === query.toLowerCase()) {
      score = 100
      matchReason = 'exact_name'
    } else if (
      findCaseInsensitiveUtf16Index(rec.skillId, query) >= 0 ||
      findCaseInsensitiveUtf16Index(rec.name, query) >= 0
    ) {
      score = 80
      matchReason = 'name_literal'
    } else if (findCaseInsensitiveUtf16Index(rec.description, query) >= 0) {
      score = 60
      matchReason = 'description_literal'
    } else if (tokens.length > 1) {
      let matchedTokens = 0
      const haystack = `${rec.skillId} ${rec.name} ${rec.description}`
      for (const tok of tokens) {
        if (findCaseInsensitiveUtf16Index(haystack, tok) >= 0) {
          matchedTokens += 1
        }
      }
      if (matchedTokens > 0) {
        score = Math.round((matchedTokens / tokens.length) * 40)
        matchReason = 'token_match'
      }
    }

    if (score > 0) {
      scored.push({ rec, score, matchReason })
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.rec.skillId.localeCompare(b.rec.skillId)
  })

  const total = scored.length
  const hits = []
  let bytesUsed = 256
  let truncatedByBudget = false

  for (const { rec, matchReason } of scored.slice(offset, offset + limit)) {
    const summaryName = safeTruncate(String(rec.name || rec.skillId), 128)
    const summaryDesc =
      rec.description.length > 320 ? `${safeTruncate(rec.description, 317)}...` : rec.description
    const hit = {
      skill_id: rec.skillId,
      name: summaryName,
      description: summaryDesc,
      source: rec.source,
      category: rec.category,
      section_count: rec.sectionCount,
      has_references: rec.hasReferences,
      has_scripts: rec.hasScripts,
      estimated_metadata_tokens: rec.estimatedMetadataTokens,
      match_reason: matchReason
    }
    const hitBytes = Buffer.byteLength(JSON.stringify(hit), 'utf8') + 1
    if (hits.length > 0 && bytesUsed + hitBytes > MAX_TOOL_PAYLOAD_BYTES) {
      truncatedByBudget = true
      break
    }
    hits.push(hit)
    bytesUsed += hitBytes
  }

  const hasMore = offset + hits.length < total
  return {
    query,
    source,
    category,
    count: hits.length,
    total,
    offset,
    has_more: hasMore,
    next_offset: hasMore ? offset + hits.length : null,
    truncated: truncatedByBudget || hasMore,
    truncated_by_budget: truncatedByBudget,
    hits
  }
}

/**
 * On-demand sectioned content fetch for Vault or Global skills.
 * Validates ALL params strictly before any disk access, and fails closed on corrupt Vault entries in source='auto'.
 */
export function getSkillContent(params, options = {}) {
  assertPlainObject(params, 'skill_get arguments')
  assertAllowedKeys(
    params,
    ['skill_id', 'source', 'section', 'reference_path', 'offset', 'max_chars'],
    'skill_get'
  )

  const skillId = validateSkillId(params.skill_id, 'skill_id')
  const source = params.source === undefined ? 'auto' : params.source
  if (source !== 'auto' && source !== 'vault' && source !== 'global') {
    const msg = 'Field "source" must be one of "auto", "vault", "global".'
    throw createStoreError('INVALID_PARAMS', msg, { field: 'source', safeMessage: msg })
  }

  const relReferencePath =
    params.reference_path !== undefined ? validateReferencePathInput(params.reference_path) : null

  const maxChars = clampMaxChars(params.max_chars)
  const relOffset =
    params.offset === undefined
      ? 0
      : assertSafeIntegerRange(params.offset, 'offset', 0, Number.MAX_SAFE_INTEGER)

  let sectionQuery = null
  if (params.section !== undefined) {
    if (typeof params.section === 'number') {
      if (!Number.isSafeInteger(params.section) || params.section < 1) {
        const msg = 'Field "section" number must be a positive integer >= 1.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      sectionQuery = { kind: 'index', value: params.section }
    } else if (typeof params.section === 'string') {
      if (codePointLength(params.section) > MAX_QUERY_CHARS) {
        const msg = `Field "section" exceeds max length of ${MAX_QUERY_CHARS} characters.`
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      const trimmed = params.section.trim()
      if (!trimmed) {
        const msg = 'Field "section" string must be non-empty.'
        throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
      }
      sectionQuery = { kind: 'heading', value: trimmed }
    } else {
      const msg = 'Field "section" must be a positive integer (>= 1) or a non-empty string.'
      throw createStoreError('INVALID_PARAMS', msg, { field: 'section', safeMessage: msg })
    }
  }

  // Disk access begins ONLY after every parameter is validated.
  const paths = resolveSkillPaths(options)
  if (source !== 'global') regularDirectory(paths.vaultDir)
  const orcaDigestIds = readOrcaDigestSkillIds(paths.globalSkillsDir)

  let rec = null
  if (source === 'vault') {
    rec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds)
  } else if (source === 'global') {
    rec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds)
  } else {
    // Fail-closed: if Vault entry exists but is corrupt/escaping, inspectSkillPackageStrict throws immediately (no silent fallback to global!).
    rec = inspectSkillPackageStrict(skillId, paths.vaultSkillsDir, 'vault', orcaDigestIds)
    if (!rec) {
      rec = inspectSkillPackageStrict(skillId, paths.globalSkillsDir, 'global', orcaDigestIds)
    }
  }

  if (!rec) {
    throw createStoreError('SKILL_NOT_FOUND', `Skill not found: ${skillId} (source=${source})`, {
      error_code: 'SKILL_NOT_FOUND',
      skill_id: skillId,
      source
    })
  }

  let content = rec.content
  let displayPath = 'SKILL.md'
  if (relReferencePath !== null) {
    const resolvedRef = resolveReferenceFileSafe(rec.realPath, relReferencePath)
    content = readRegularFile(resolvedRef.filePath, resolvedRef.identity).toString('utf8')
    displayPath = resolvedRef.displayPath
  }

  const sections = parseMarkdownSections(content)

  let targetStart = 0
  let targetEnd = content.length
  let selectedSection = null

  if (sectionQuery) {
    if (sectionQuery.kind === 'index') {
      const found = sections.find((s) => s.index === sectionQuery.value)
      if (!found) {
        throw createStoreError(
          'SECTION_NOT_FOUND',
          `Section ${sectionQuery.value} not found in ${skillId}/${displayPath} (available: 1..${sections.length})`,
          {
            error_code: 'SECTION_NOT_FOUND',
            skill_id: skillId,
            file_path: displayPath,
            section: sectionQuery.value,
            total_sections: sections.length
          }
        )
      }
      selectedSection = found
    } else {
      const found = sections.find(
        (s) => findCaseInsensitiveUtf16Index(String(s.heading || ''), sectionQuery.value) >= 0
      )
      if (!found) {
        throw createStoreError(
          'SECTION_NOT_FOUND',
          `Requested heading section not found in ${skillId}/${displayPath}`,
          {
            error_code: 'SECTION_NOT_FOUND',
            skill_id: skillId,
            file_path: displayPath
          }
        )
      }
      selectedSection = found
    }
    targetStart = selectedSection.start
    targetEnd = selectedSection.end
  }

  const sectionLength = targetEnd - targetStart
  let sliceStart = Math.min(targetEnd, targetStart + relOffset)
  if (
    sliceStart > targetStart &&
    sliceStart < targetEnd &&
    isLowSurrogate(content.charCodeAt(sliceStart)) &&
    isHighSurrogate(content.charCodeAt(sliceStart - 1))
  ) {
    sliceStart += 1
  }

  if (sliceStart < targetEnd) {
    const nextCodePoint = content.codePointAt(sliceStart)
    const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
    if (maxChars < minRequired) {
      throw createStoreError(
        'BUDGET_TOO_SMALL',
        `max_chars=${maxChars} is too small for the next Unicode code point at offset ${sliceStart - targetStart} (requires at least ${minRequired} UTF-16 code units)`,
        {
          error_code: 'BUDGET_TOO_SMALL',
          skill_id: skillId,
          file_path: displayPath,
          offset: sliceStart - targetStart,
          requested_max_chars: maxChars,
          min_required_chars: minRequired
        }
      )
    }
  }

  const sliceEnd = Math.min(targetEnd, sliceStart + maxChars)
  let sliced = safeSliceRange(content, sliceStart, sliceEnd)

  const maxTextBytes = 16 * 1024
  if (Buffer.byteLength(sliced.text, 'utf8') > maxTextBytes) {
    const fitted = truncateUtf8ToBytes(sliced.text, maxTextBytes)
    sliced = { start: sliced.start, end: sliced.start + fitted.length, text: fitted }
  }

  const hasMore = sliced.end < targetEnd
  const nextOffset = hasMore ? sliced.end - targetStart : null
  const truncationNotice = hasMore
    ? `Truncated output (${sliced.text.length} of ${sectionLength} chars shown; max_chars=${maxChars}). Call skill_get with offset=${nextOffset} to continue.`
    : null

  const sectionView = capSectionsForResponse(sections, MAX_SECTIONS_RESPONSE_BYTES)
  const namePreview = safeTruncate(String(rec.name || rec.skillId), 128)
  const descPreview = truncateUtf8ToBytes(String(rec.description || ''), 512)
  const selectedSectionPreview = selectedSection
    ? { ...selectedSection, heading: truncateHeadingPreview(selectedSection.heading) }
    : null
  const availableReferences = listRelativeReferenceFiles(rec.realPath)
    .filter((refPath) => {
      try {
        validateReferencePathInput(refPath)
        return true
      } catch {
        return false
      }
    })
    .slice(0, 30)

  return {
    skill_id: rec.skillId,
    source: rec.source,
    category: rec.category,
    file_path: displayPath,
    name: namePreview,
    description: descPreview,
    text: sliced.text,
    offset: sliced.start - targetStart,
    returned_chars: sliced.text.length,
    total_chars: content.length,
    section_chars: sectionLength,
    selected_section: selectedSectionPreview,
    truncated: hasMore,
    next_offset: nextOffset,
    truncation_notice: truncationNotice,
    sections: sectionView.sections,
    total_sections: sectionView.total_sections,
    sections_truncated: sectionView.sections_truncated,
    references: availableReferences,
    updated_at: rec.updatedAt
  }
}
