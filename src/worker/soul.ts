// CommonMark-safe SOUL.md discipline heading detection.
import { parseMarkdownSections } from '../../mcp/store.mjs'

const DISCIPLINE_HEADING_TEXT_RE = /群聊上下文与\s*Token\s*纪律/

function stripInlineHtmlCommentsOutsideCodeSpans(heading: string): string {
  let out = ''
  let i = 0
  const len = heading.length

  while (i < len) {
    if (heading[i] === '`') {
      let tickLen = 1
      while (i + tickLen < len && heading[i + tickLen] === '`') {
        tickLen += 1
      }
      // Search for matching closing backtick run of exact length `tickLen`.
      let closePos = -1
      let j = i + tickLen
      while (j < len) {
        if (heading[j] === '`') {
          let run = 1
          while (j + run < len && heading[j + run] === '`') {
            run += 1
          }
          if (run === tickLen) {
            closePos = j + run
            break
          }
          j += run
        } else {
          j += 1
        }
      }
      if (closePos !== -1) {
        out += heading.slice(i, closePos)
        i = closePos
      } else {
        out += heading.slice(i, i + tickLen)
        i += tickLen
      }
      continue
    }

    if (heading.startsWith('<!--', i)) {
      const endIdx = heading.indexOf('-->', i + 4)
      if (endIdx !== -1) {
        i = endIdx + 3
        continue
      }
    }

    out += heading[i]
    i += 1
  }
  return out.trim()
}

export function hasRealDisciplineHeading(soulText: string): boolean {
  const sections = parseMarkdownSections(soulText)
  return sections.some((sec) => {
    if (sec.level < 1 || sec.level > 3) return false
    const visibleHeading = stripInlineHtmlCommentsOutsideCodeSpans(sec.heading)
    return DISCIPLINE_HEADING_TEXT_RE.test(visibleHeading)
  })
}
