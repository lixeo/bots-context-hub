import { createStoreError } from './store.mjs'
import { getSkillContent, searchSkills } from './skills-store.mjs'

export function callReadTool(store, name, safeArgs, skillOptions) {
  switch (name) {
    case 'ctx_index':
      return store.listIndex(safeArgs)
    case 'ctx_get':
      return store.getEntry(safeArgs)
    case 'ctx_search':
      return store.searchEntries(safeArgs)
    case 'ctx_ssot_get':
      return store.getSsot(safeArgs)
    case 'skill_search':
      return searchSkills(safeArgs, skillOptions)
    case 'skill_get':
      return getSkillContent(safeArgs, skillOptions)
    default:
      throw createStoreError('UNKNOWN_TOOL', 'Unknown tool.')
  }
}
