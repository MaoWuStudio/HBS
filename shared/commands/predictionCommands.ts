// SPDX-License-Identifier: MPL-2.0
import type { CommandDefinition } from './commandDirectory'

const intents = {
  'composer.context': /上下文|可用.*token|剩余.*容量|context window/iu,
  'composer.compact': /压缩|精简上下文|compact/iu,
  'composer.goal': /持续目标|阶段目标|设置目标|长期目标|\/goal/iu,
  'composer.skill': /技能|\bskills?\b/iu,
  'composer.mcp': /\bmcp\b/iu,
}

export function relatedCommands(entries: readonly CommandDefinition[], text: string) {
  if (!text.trim()) return []
  const folded = text.normalize('NFKC').toLowerCase()
  return entries.filter(entry => {
    if (entry.unavailable || !entry.triggers.includes('button')) return false
    if (entry.source === 'host') return Object.hasOwn(intents, entry.id) && intents[entry.id as keyof typeof intents].test(text)
    if (entry.effects.some(effect => effect !== 'ui' && effect !== 'draft')) return false
    const label = entry.label.split(' · ')[0]?.trim().normalize('NFKC').toLowerCase()
    return !!label && folded.includes(label)
  })
}
