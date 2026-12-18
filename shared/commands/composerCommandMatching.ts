// SPDX-License-Identifier: MPL-2.0
import { formatChatSkillCommand, readChatSkillCommand } from '../assets/chatSkillCommand'
import { isRetiredComposerCommand, normalizeComposerCommandName as normalize, type ComposerMenuCommand } from './composerCommandCatalog'
export { localizeComposerCommands } from './composerCommandCatalog'

const names = (command: ComposerMenuCommand) =>
  ('extension' in command || 'source' in command ? command.aliases : [command.label, ...command.aliases]).map(normalize)

/** Returns only a single-line selector query; ordinary messages and multiline bodies are not queries. */
export function readComposerCommandQuery(content: string): string | null {
  const match = /^\s*[/／]([^\r\n]*)$/u.exec(content)
  return match && !isRetiredComposerCommand(content) ? match[1].trim() : null
}

export function matchComposerCommands(commands: readonly ComposerMenuCommand[], query: string): ComposerMenuCommand[] {
  const q = normalize(query)
  if (!q) return [...commands]
  const terms = q.split(' ')
  return commands.map(command => {
    const canonical = normalize(command.name.slice(1)), localized = names(command)
    const searchable = [canonical, ...localized, normalize(command.desc), normalize(command.label)]
    const score = canonical === q ? 0 : localized.includes(q) ? 1
      : canonical.startsWith(q) ? 2 : localized.some(name => name.startsWith(q)) ? 3
        : [canonical, ...localized].some(name => name.includes(q)) ? 4
          : terms.every(term => searchable.some(text => text.includes(term))) ? 5 : -1
    return { command, score }
  }).filter(hit => hit.score >= 0).sort((a, b) => a.score - b.score).map(hit => hit.command)
}

/** Resolve a complete command prefix, leaving every argument byte intact (including quotes and newlines). */
export function parseComposerCommand(content: string, commands: readonly ComposerMenuCommand[]) {
  const prefix = /^(\s*)[/／]/u.exec(content)
  if (!prefix || isRetiredComposerCommand(content)) return null
  const rest = content.slice(prefix[0].length)
  const vocabulary = commands.map(command => ({ command, canonical: normalize(command.name.slice(1)), localized: names(command) }))
  let maxNameLength = 0
  for (const entry of vocabulary) {
    maxNameLength = Math.max(maxNameLength, entry.canonical.length)
    for (const name of entry.localized) maxNameLength = Math.max(maxNameLength, name.length)
  }
  const candidates: Array<{ command: ComposerMenuCommand; end: number; canonical: boolean }> = []
  // Check original-text boundaries instead of slicing normalized text: NFKC can change string length.
  for (const boundary of rest.matchAll(/\s+|$/gu)) {
    // A terminal empty match after whitespace still belongs to the argument separator.
    if (boundary.index && /\s/u.test(rest[boundary.index - 1])) continue
    const token = normalize(rest.slice(0, boundary.index))
    if (token.length > maxNameLength) break
    if (token) for (const entry of vocabulary) {
      const canonical = entry.canonical === token
      if (canonical || entry.localized.includes(token)) candidates.push({ command: entry.command, end: prefix[0].length + boundary.index, canonical })
    }
    if (candidates.some(candidate => candidate.canonical)) break
    if (/[\r\n]/u.test(boundary[0])) break
  }
  // A translation cannot hijack a standard command. Prefer the longest complete localized phrase.
  candidates.sort((a, b) => Number(b.canonical) - Number(a.canonical) || b.end - a.end)
  const selected = candidates[0]
  if (!selected || candidates.some(other => other.canonical === selected.canonical && other.end === selected.end && other.command.id !== selected.command.id)) return null
  const args = content.slice(selected.end)
  return { command: selected.command, args, canonicalText: `${prefix[1]}${selected.command.name}${args}` }
}

export function leadingComposerCommand(parsed: ReturnType<typeof parseComposerCommand>, restored = false) {
  if (!parsed || !parsed.args && !restored) return null
  const { command, args } = parsed
  if (command.id === 'compact' || command.id === 'goal') {
    return { id: command.id, prefix: command.name + ' ', body: args.slice(1), selector: '', scope: undefined } as const
  }
  if (command.id !== 'skill') return null
  try {
    const skill = readChatSkillCommand(parsed.canonicalText)
    if (skill?.selector && (skill.rawTask || restored && skill.scope)) return { id: 'skill' as const, prefix: formatChatSkillCommand(skill.selector, skill.scope),
      body: skill.rawTask.slice(1), selector: skill.selector, scope: skill.scope }
  } catch { /* A partial quoted selector stays editable until complete. */ }
  return null
}

/** Substitutions are single-pass so argument text containing dollar tokens stays literal. */
export function expandComposerCommandTemplate(template: string, args: string, parameters: readonly { name: string; required?: boolean; default?: string }[] = []): string {
  const words = Array.from(args.matchAll(/(?:[^\s"]+|"[^"]*"?)+/gu), ([word]) => word.replaceAll('"', ''))
  const named = new Map<string, string>()
  for (const [i, parameter] of parameters.entries()) {
    const value = words[i] ?? parameter.default
    if (!value && parameter.required) throw new Error(`请填写参数「${parameter.name}」`)
    named.set(parameter.name, value ?? '')
    if (value !== undefined) words[i] = value
  }
  const tokens = named.size ? /\$ARGUMENTS\b|\$([1-9])(?!\d)|\$\{([^{}]+)\}/gu : /\$ARGUMENTS\b|\$([1-9])(?!\d)/gu
  return template.replace(tokens, (token: string, index: string | undefined, name: string | number | undefined) =>
    token === '$ARGUMENTS' ? args : typeof name === 'string' ? named.get(name) ?? token : words[Number(index) - 1] ?? '')
}
