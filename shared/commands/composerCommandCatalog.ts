// SPDX-License-Identifier: MPL-2.0
import type { InstalledExtension, ExtensionSlashCommandContribution } from '../extensions/extensionContracts'
import type { TranslationKey } from '../i18n/core'
import { EN_US_COMPOSER_COMMAND_MESSAGES, ZH_CN_COMPOSER_COMMAND_MESSAGES } from '../i18n/catalogs/composerCommandMessages'

/** Stable command names are independent of display language and translated aliases. */
export const PROTOTYPE_COMPOSER_COMMANDS = [
  { id: 'help', name: '/help', d: 'M4 4h16v16H4z', d2: 'M8 8h8M8 12h6' },
  { id: 'config', name: '/config', d: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z', d2: 'M12 3v2M12 19v2M3 12h2M19 12h2' },
  { id: 'goal', name: '/goal', d: 'M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9Z', d2: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z' },
  { id: 'model', name: '/model', d: 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Z', d2: 'M8 12h8' },
  { id: 'predict', name: '/predict', d: 'M11 3l2.6 6.4L20 12l-6.4 2.6L11 21l-2.6-6.4L2 12l6.4-2.6Z', d2: 'M20 2v5m-2.5-2.5h5' },
  { id: 'diff', name: '/diff', d: 'M12 3v18', d2: 'M5 8h14M5 16h14' },
  { id: 'files', name: '/files', d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z', d2: '' },
  { id: 'terminal', name: '/terminal', d: 'm4 17 6-6-6-6', d2: 'M12 19h8' },
  { id: 'context', name: '/context', d: 'M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9Z', d2: 'M12 8v4l3 2' },
  { id: 'compact', name: '/compact', d: 'M4 9h16', d2: 'M8 5l4-3 4 3M8 19l4 3 4-3M4 15h16' },
  { id: 'workspace', name: '/workspace', d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z', d2: 'M12 11v6M9 14h6' },
  { id: 'mcp', name: '/mcp', d: 'M12 2 2 7l10 5 10-5-10-5Z', d2: 'm2 17 10 5 10-5M2 12l10 5 10-5' },
  { id: 'usage', name: '/usage', d: 'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Z', d2: 'M12 6v6l4 2' },
  { id: 'init', name: '/init', d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', d2: 'M14 2v6h6' },
  { id: 'clear', name: '/clear', d: 'M3 6h18', d2: 'M8 6V4h8v2M19 6l-1 14H6L5 6' },
  { id: 'resume', name: '/resume', d: 'M3 12a9 9 0 1 0 9-9 9 9 0 0 0-6.36 2.64L3 8', d2: 'M3 3v5h5M12 7v5l4 2' },
  { id: 'skill', name: '/skill', d: 'M4 21v-7M12 21v-9M20 21v-5', d2: 'M2 14h4M10 8h4M18 16h4' },
  { id: 'explain', name: '/explain', d: 'M12 22a10 10 0 1 0 0-20 10 10 0 1 0 0 20Z', d2: 'M9 9a3 3 0 1 1 5 2.2c-1 .8-2 1.3-2 2.8M12 17h.01' },
] as const
export type PrototypeComposerCommand = typeof PROTOTYPE_COMPOSER_COMMANDS[number]['id']

export const normalizeComposerCommandName = (text: string) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')

// Old drafts must not invoke a new owner of a former host name or become ordinary sends.
const retiredNames = new Set(['cache', '缓存', '缓存维护'])
export function isRetiredComposerCommand(content: string) {
  const token = /^\s*[/／]\s*(\S+)/u.exec(content)?.[1]
  return !!token && retiredNames.has(normalizeComposerCommandName(token))
}

function builtinCommands(t: (key: TranslationKey) => string) {
  return PROTOTYPE_COMPOSER_COMMANDS.map(command => ({
    ...command,
    label: t(`composer.command.${command.id}.label`),
    desc: t(`composer.command.${command.id}.description`),
    aliases: t(`composer.command.${command.id}.aliases`).split('|').map(alias => alias.trim()).filter(Boolean),
  }))
}

type BuiltinCommand = ReturnType<typeof builtinCommands>[number]
type PluginCommand = Omit<BuiltinCommand, 'id' | 'name' | 'd' | 'd2'> & {
  id: string; name: string; d: string; d2: string
  extension: InstalledExtension
  contribution: ExtensionSlashCommandContribution
}
export interface ContributedCommand {
  id: string; name: string; label: string; desc: string; d: string; d2: string; aliases: string[]
  source: string
  definition: import('./commandDirectory').CommandDefinition
}
export type ComposerMenuCommand = BuiltinCommand | PluginCommand | ContributedCommand

/** Recompute short-name ownership on the merged projection, never on a filtered menu. */
export function withCommandContributions(base: readonly ComposerMenuCommand[], extra: readonly ContributedCommand[]) {
  if (!extra.length) return [...base]
  const reserved = new Set([...reservedTranslations, ...base.flatMap(cmd => [cmd.name.slice(1), ...('extension' in cmd ? [] : [cmd.label,...cmd.aliases])]).map(normalizeComposerCommandName)])
  const names = new Map<string,number>()
  const merged = [...base,...extra]
  for (const entry of merged) {
    if (!('source' in entry || 'extension' in entry)) continue
    reserved.add(normalizeComposerCommandName(entry.name.slice(1)))
    for (const name of new Set(entry.aliases.map(normalizeComposerCommandName))) names.set(name, (names.get(name) ?? 0)+1)
  }
  return merged.map(cmd => 'extension' in cmd || 'source' in cmd
    ? {...cmd,aliases:cmd.aliases.map(normalizeComposerCommandName).filter(name=>!reserved.has(name) && names.get(name)===1)} : cmd)
}

const reservedTranslations = [EN_US_COMPOSER_COMMAND_MESSAGES, ZH_CN_COMPOSER_COMMAND_MESSAGES]
  .flatMap(messages => Object.entries(messages).filter(([key]) => key.endsWith('.label') || key.endsWith('.aliases'))
    .flatMap(([, value]) => value.split('|').map(normalizeComposerCommandName)))
  .concat([...retiredNames])

export function localizeComposerCommands(t: (key: TranslationKey) => string, extensions: readonly InstalledExtension[] = []): ComposerMenuCommand[] {
  const builtins = builtinCommands(t)
  const entries = extensions.filter(extension => extension.enabled).flatMap(extension =>
    (extension.contributes.slashCommands ?? []).map(contribution => ({
      extension, contribution,
      qualified: `${extension.packageId}:${contribution.id}`,
      shortNames: new Set([contribution.id, ...(contribution.aliases ?? [])].map(normalizeComposerCommandName)),
    })))
  if (!entries.length) return builtins
  const reserved = new Set([...reservedTranslations, ...entries.map(entry => normalizeComposerCommandName(entry.qualified))])
  for (const builtin of builtins) {
    for (const name of [builtin.id, builtin.label, ...builtin.aliases]) reserved.add(normalizeComposerCommandName(name))
  }
  const owners = new Map<string, number>()
  for (const { shortNames } of entries) {
    for (const name of shortNames) owners.set(name, (owners.get(name) ?? 0) + 1)
  }
  const plugins = entries.map(({ extension, contribution, qualified, shortNames }): PluginCommand => ({
    id: qualified, name: `/${qualified}`, extension, contribution, label: contribution.label,
    desc: contribution.description ?? '', d: 'M4 4h16v16H4z', d2: 'm8 9 3 3-3 3m5 0h3',
    aliases: [...shortNames].filter(name => !reserved.has(name) && owners.get(name) === 1),
  }))
  return [...builtins, ...plugins]
}
