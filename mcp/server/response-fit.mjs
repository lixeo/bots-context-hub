// Session state, wire frame encoding, and dynamic 64 KiB response budget fitting.
import {
  codePointLength,
  createStoreError,
  safeSliceRange
} from '../store.mjs'
import { LATEST_PROTOCOL_VERSION } from './definitions.mjs'
import { isPlainObject } from './errors.mjs'

export function createSessionState() {
  return {
    state: 'uninitialized', // 'uninitialized' | 'initializing' | 'ready'
    negotiatedProtocolVersion: '2024-11-05'
  }
}

export function supportsStructuredContent(protocolVersion) {
  return typeof protocolVersion === 'string' && protocolVersion >= '2025-06-18'
}

export function encodeWireFrame(payload, framing) {
  const json = JSON.stringify(payload)
  if (framing === 'content-length') {
    const bodyBytes = Buffer.byteLength(json, 'utf8')
    return Buffer.from(`Content-Length: ${bodyBytes}\r\n\r\n${json}`, 'utf8')
  }
  return Buffer.from(`${json}\n`, 'utf8')
}

export function buildToolSuccessEnvelope(id, resultObj, useStructured) {
  const text = JSON.stringify(resultObj)
  const res = { content: [{ type: 'text', text }] }
  if (useStructured) {
    res.structuredContent = resultObj
  }
  return { jsonrpc: '2.0', id, result: res }
}

/**
 * Dynamically fit a read-tool result inside the exact encoded stdout wire frame budget,
 * accounting for JSON escape expansion (e.g. \t, "), dual content+structuredContent, request ID, and framing header.
 */
export function fitToolResultToWireBudget(toolName, id, resultObj, useStructured, framing, maxBytes, fitOptions = {}) {
  let envelope = buildToolSuccessEnvelope(id, resultObj, useStructured)
  if (encodeWireFrame(envelope, framing).length <= maxBytes) {
    return envelope
  }

  const fits = (candidate) => {
    const env = buildToolSuccessEnvelope(id, candidate, useStructured)
    return encodeWireFrame(env, framing).length <= maxBytes
  }

  if (toolName === 'ctx_get' || toolName === 'skill_get') {
    const working = { ...resultObj }
    // First shrink sections/summary/description if they alone consume too much budget.
    if (!fits({ ...working, text: '' })) {
      working.sections = []
      working.sections_truncated = working.total_sections > 0
      if (toolName === 'ctx_get') {
        working.summary = ''
      } else {
        working.description = ''
        working.references = []
      }
    }
    const origText = String(working.text || '')
    let lo = 0
    let hi = origText.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      const sliced = safeSliceRange(origText, 0, mid).text
      const nextOff = working.offset + sliced.length
      const cand = {
        ...working,
        text: sliced,
        returned_chars: sliced.length,
        truncated: true,
        next_offset: nextOff,
        truncation_notice: `Truncated to fit wire budget (${sliced.length} of ${working.section_chars} chars shown). Call ${toolName} with offset=${nextOff} to continue.`
      }
      if (fits(cand)) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    const finalText = safeSliceRange(origText, 0, lo).text
    const nextEnd = working.offset + finalText.length
    const hasMore = nextEnd < working.section_chars

    if (hasMore && finalText.length === 0) {
      const nextCodePoint = origText.length > 0 ? origText.codePointAt(0) : undefined
      const minRequired = nextCodePoint !== undefined && nextCodePoint > 0xffff ? 2 : 1
      const errPayload = {
        error_code: 'BUDGET_TOO_SMALL',
        message: `Wire frame budget of ${maxBytes} bytes cannot fit the next Unicode code point at offset ${working.offset}`,
        offset: working.offset,
        min_required_chars: minRequired
      }
      const errResult = {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(errPayload) }]
      }
      if (useStructured) {
        errResult.structuredContent = errPayload
      }
      return { jsonrpc: '2.0', id, result: errResult }
    }

    const finalObj = {
      ...working,
      text: finalText,
      returned_chars: finalText.length,
      truncated: hasMore,
      next_offset: hasMore ? nextEnd : null,
      truncation_notice: hasMore
        ? `Truncated to fit wire budget (${finalText.length} of ${working.section_chars} chars shown). Call ${toolName} with offset=${nextEnd} to continue.`
        : null
    }
    return buildToolSuccessEnvelope(id, finalObj, useStructured)
  }

  if (toolName === 'ctx_index') {
    const entries = Array.isArray(resultObj.entries) ? resultObj.entries.slice() : []
    while (entries.length > 1) {
      entries.pop()
      const cand = {
        ...resultObj,
        entries,
        count: entries.length,
        has_more: true,
        next_offset: resultObj.offset + entries.length,
        truncated_by_budget: true
      }
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
    if (entries.length === 1) {
      const single = { ...entries[0] }
      let lo = 0
      let hi = String(single.summary || '').length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const candEntry = { ...single, summary: `${safeSliceRange(single.summary, 0, mid).text}...` }
        const cand = {
          ...resultObj,
          entries: [candEntry],
          count: 1,
          has_more: resultObj.offset + 1 < resultObj.total_count,
          next_offset: resultObj.offset + 1 < resultObj.total_count ? resultObj.offset + 1 : null,
          truncated_by_budget: true
        }
        if (fits(cand)) lo = mid
        else hi = mid - 1
      }
      const finalEntry = { ...single, summary: `${safeSliceRange(single.summary, 0, lo).text}...` }
      const hasMore = resultObj.offset + 1 < resultObj.total_count
      return buildToolSuccessEnvelope(
        id,
        {
          ...resultObj,
          entries: [finalEntry],
          count: 1,
          has_more: hasMore,
          next_offset: hasMore ? resultObj.offset + 1 : null,
          truncated_by_budget: true
        },
        useStructured
      )
    }
  }

  if (toolName === 'ctx_search' || toolName === 'skill_search') {
    const hits = Array.isArray(resultObj.hits) ? resultObj.hits.slice() : []
    const baseOffset = Number.isSafeInteger(resultObj.offset) ? resultObj.offset : 0
    const patchSearch = (nextHits) => ({
      ...resultObj,
      hits: nextHits,
      count: nextHits.length,
      has_more: true,
      next_offset: baseOffset + nextHits.length,
      ...(toolName === 'skill_search' ? { truncated: true } : {}),
      truncated_by_budget: true
    })
    while (hits.length > 1) {
      hits.pop()
      const cand = patchSearch(hits)
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
    if (hits.length === 1) {
      const single =
        toolName === 'ctx_search'
          ? { ...hits[0], snippet: safeSliceRange(String(hits[0].snippet || ''), 0, 120).text }
          : { ...hits[0], description: safeSliceRange(String(hits[0].description || ''), 0, 120).text }
      const total = Number.isSafeInteger(resultObj.total_count) ? resultObj.total_count
        : Number.isSafeInteger(resultObj.total) ? resultObj.total : 1
      const hasMore = baseOffset + 1 < total
      const cand = {
        ...resultObj,
        hits: [single],
        count: 1,
        has_more: hasMore,
        next_offset: hasMore ? baseOffset + 1 : null,
        ...(toolName === 'skill_search' ? { truncated: true } : {}),
        truncated_by_budget: true
      }
      if (fits(cand)) return buildToolSuccessEnvelope(id, cand, useStructured)
    }
  }

  if (toolName === 'ctx_ssot_get') {
    const working = {
      ...resultObj,
      decisions: Array.isArray(resultObj.decisions) ? resultObj.decisions.slice() : [],
      constraints: Array.isArray(resultObj.constraints) ? resultObj.constraints.slice() : [],
      open_questions: Array.isArray(resultObj.open_questions) ? resultObj.open_questions.slice() : [],
      lists: isPlainObject(resultObj.lists)
        ? {
            decisions: { ...resultObj.lists.decisions },
            constraints: { ...resultObj.lists.constraints },
            open_questions: { ...resultObj.lists.open_questions }
          }
        : undefined,
      truncated_by_budget: true
    }
    const isDefaultTailView = !fitOptions.explicitListOffset
    const trimKey = (key) => {
      const meta = working.lists?.[key]
      while (working[key].length > 0 && !fits(working)) {
        if (isDefaultTailView) {
          working[key].shift()
          if (meta) {
            meta.returned = working[key].length
            meta.offset += 1
            meta.omitted_before += 1
            meta.truncated = meta.returned < meta.total
          }
        } else {
          working[key].pop()
          if (meta) {
            meta.returned = working[key].length
            meta.omitted_after += 1
            meta.next_offset = meta.returned > 0 && meta.omitted_after > 0 ? meta.offset + meta.returned : null
            meta.truncated = meta.returned < meta.total
          }
        }
      }
    }
    for (const key of ['decisions', 'constraints', 'open_questions']) {
      trimKey(key)
    }
    if (!fits(working) && typeof working.goal === 'string' && working.goal.length > 0) {
      const origGoal = working.goal
      let lo = 0
      let hi = origGoal.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const cand = { ...working, goal: `${safeSliceRange(origGoal, 0, mid).text}...` }
        if (fits(cand)) lo = mid
        else hi = mid - 1
      }
      working.goal = `${safeSliceRange(origGoal, 0, lo).text}...`
    }
    return buildToolSuccessEnvelope(id, working, useStructured)
  }

  return envelope
}
