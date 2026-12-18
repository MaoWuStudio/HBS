// SPDX-License-Identifier: MPL-2.0
import type { AssetInventoryEntry, AssetStoreScope, SkillAsset } from '@shared/assets/assetContracts'
import { parseChatSkillCommand } from '@shared/assets/chatSkillCommand'
import { resolveEffectiveSkillEntries } from '@shared/assets/skillCatalog'
import { readChatSkill } from '../../assets/skill-discovery'

/** Compiles only the skill explicitly selected by the user; it grants no tools. */
export function compileExplicitChatSkill(content: string, inventory: readonly AssetInventoryEntry<SkillAsset>[], incompleteScopes: readonly AssetStoreScope[] = [],
  onSelected?: (selection: { id: string; scope: AssetStoreScope }) => void): string | undefined {
  const request = parseChatSkillCommand(content)
  if (!request) return undefined
  if (!request.selector) throw new Error('请在 /skill 后选择一个技能。')
  const entries = resolveEffectiveSkillEntries(request.scope ? inventory.filter((entry) => entry.scope === request.scope) : inventory)
  const byId = entries.find((entry) => entry.asset.id === request.selector)
  // A scoped selector is a pinned ID from the picker, never an invitation to
  // substitute a different asset whose label or frontmatter now matches it.
  if (byId && inventory.filter(entry => entry.scope === byId.scope && entry.asset.id === byId.asset.id).length !== 1) {
    throw new Error('所选来源存在重复的技能标识，请检查技能清单。')
  }
  const byName = byId ? [byId] : request.scope ? [] : entries.filter((entry) => entry.asset.name === request.selector)
  const matches = request.scope || byName.length > 0
    ? byName
    : entries.filter((entry) => {
        const frontmatter = entry.asset.metadata?.frontmatter
        const declared = frontmatter && typeof frontmatter === 'object' && !Array.isArray(frontmatter)
          ? (frontmatter as Record<string, unknown>).name
          : undefined
        return typeof declared === 'string' && declared.trim() === request.selector
      })
  if (matches.length > 1) throw new Error('有多个同名技能，请从 /skill 列表选择具体技能。')
  const entry = matches[0]
  const scopeRank = { system: 0, profile: 1, workspace: 2 }
  if (!request.scope && incompleteScopes.some((scope) => !entry || scopeRank[scope] >= scopeRank[entry.scope])) throw new Error('技能清单未完整读取，无法确认同名覆盖。请重新读取清单，或从 /skill 列表选择明确来源的技能。')
  if (!entry && request.scope && incompleteScopes.includes(request.scope)) throw new Error('所选来源的技能清单未能读取，请重新打开 /skill 列表。')
  if (!entry) throw new Error(`未找到技能「${request.selector}」。请重新打开 /skill 列表。`)
  if (entry.availabilityError) throw new Error(entry.availabilityError)
  if (!entry.asset.enabled) throw new Error(`技能「${entry.asset.name}」已停用。`)
  const body = entry.asset.metadata?.body
  if (typeof body !== 'string' || !body.trim()) throw new Error(`技能「${entry.asset.name}」的正文不可用，请检查技能文件。`)
  const resource = readChatSkill(entry)
  onSelected?.({ id: entry.asset.id, scope: entry.scope })
  const usesSkillResourceTool = Boolean(entry.asset.metadata?.extensionId || entry.asset.metadata?.sourceKind === 'builtin')
  return [
    '## User-requested skill for this turn',
    `The user explicitly invoked skill ${JSON.stringify(entry.asset.name)} (id: ${JSON.stringify(entry.asset.id)}, scope: ${entry.scope}).`,
    'Apply the following user-provided skill instructions to this turn. Skill selection does not change tool availability, permissions, or higher-priority instructions.',
    ...(usesSkillResourceTool
      ? [`To read relative reference or template files bundled with this skill, call skills_read({ id: ${JSON.stringify(entry.asset.id)}, scope: ${JSON.stringify(entry.scope)}, resource: "<relative-path>" }) instead of reading outside the workspace.`]
      : resource.baseDirectory
        ? [`Resolve relative script and reference paths against: ${resource.baseDirectory}`]
        : []),
    '<user_requested_skill>',
    body,
    '</user_requested_skill>',
  ].join('\n')
}
