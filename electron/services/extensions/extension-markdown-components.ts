// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { parseDocument } from 'yaml'
import type {
  ExtensionAgentContribution,
  ExtensionContributions,
  ExtensionDiagnostic,
  ExtensionSettingValue,
  ExtensionSlashCommandContribution,
} from '@shared/extensions/extensionContracts'
import { readExtensionText } from './extension-files'
import { isSensitiveConfigEntry } from './extension-sensitive-config'
import { ExtensionOperationError, extensionRelativePath, isExtensionRecord, normalizeExtensionCommandId } from './extension-manifest'

type MarkdownKind = 'commands' | 'agents'
type MarkdownContributions = Pick<ExtensionContributions, 'slashCommands' | 'agents'>

function readMarkdown(text: string) {
  const source = text.replace(/^\uFEFF/u, '')
  let fields: Record<string, unknown> = {}, body = source
  if (/^---[ \t]*\r?\n/u.test(source)) {
    const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu.exec(source)
    if (!match) throw new Error('Unterminated Markdown frontmatter.')
    const document = parseDocument(match[1])
    if (document.errors.length) throw new Error('Invalid YAML frontmatter.')
    const parsed: unknown = document.toJS()
    if (parsed !== null && !isExtensionRecord(parsed)) throw new Error('Markdown frontmatter must be an object.')
    fields = parsed ?? {}
    body = source.slice(match[0].length)
  }
  if (!body.trim()) throw new Error('Markdown instructions must have a non-empty body.')
  return { fields, body }
}

export function readAgentMarkdownBody(text: string): string {
  return readMarkdown(text).body
}

function candidates(kind: MarkdownKind, files: readonly string[], sources: readonly Record<string, unknown>[], diagnostics: ExtensionDiagnostic[]) {
  const entries = new Map<string, string>()
  const addDirectory = (directory: string) => {
    const prefix = directory + '/'
    for (const file of files) {
      if (file.startsWith(prefix) && /\.md$/iu.test(file) && !entries.has(file)) entries.set(file, file.slice(prefix.length))
    }
  }
  addDirectory(kind)
  for (const source of sources) {
    const declared = source[kind]
    for (const raw of Array.isArray(declared) ? declared : declared === undefined ? [] : [declared]) {
      try {
        const relative = extensionRelativePath(typeof raw === 'string' ? raw.trim().replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '') : raw)
        if (files.includes(relative)) {
          if (!/\.md$/iu.test(relative)) throw new Error('Expected a Markdown file or a directory.')
          if (!entries.has(relative)) entries.set(relative, path.posix.basename(relative))
        } else if (files.some(file => file.startsWith(relative + '/'))) {
          addDirectory(relative)
        } else {
          throw new Error('Declared Markdown file or directory was not found in this bundle.')
        }
      } catch (error) {
        diagnostics.push({ component: kind, severity: 'warning', code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
          message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return entries
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function agentTier(effort: unknown): ExtensionAgentContribution['thinkingTier'] {
  if (typeof effort !== 'string') return undefined
  switch (effort.toLowerCase()) {
    case 'none': case 'off': return 'off'
    case 'low': return 'low'
    case 'medium': case 'mid': return 'mid'
    case 'high': return 'high'
    case 'xhigh': return 'xhigh'
    case 'max': return 'max'
    default: return undefined
  }
}

/** Portable content stays declarative. Only the selected body becomes instructions. */
export async function projectMarkdownComponents(
  root: string,
  declared: MarkdownContributions,
  diagnostics: ExtensionDiagnostic[],
  portable?: { files: readonly string[]; sources: readonly Record<string, unknown>[] },
): Promise<MarkdownContributions> {
  const slashCommands = [...declared.slashCommands ?? []]
  const agents: ExtensionAgentContribution[] = []
  const warn = (component: string, message: string) => diagnostics.push({ component, severity: 'warning', code: 'ignored_metadata', message })
  const report = (component: string, error: unknown) => diagnostics.push({ component, severity: 'error', code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
    message: error instanceof Error ? error.message : String(error) })
  const warnInline = (component: string, body: string) => {
    if (body.includes('!`')) warn(component, 'Inline shell syntax is retained as plain text.')
  }
  const loadAgent = async (entry: string, id: string) => {
    const markdown = readMarkdown(await readExtensionText(root, entry))
    const ignored = ['permissionMode', 'hooks', 'mcpServers', 'tools'].filter(key => Object.hasOwn(markdown.fields, key))
    if (ignored.length) warn(`agents:${id}`, `Ignored agent authority fields: ${ignored.join(', ')}. Parent session permissions apply.`)
    warnInline(`agents:${id}`, markdown.body)
    return markdown.fields
  }
  for (const command of slashCommands) {
    if (command.action.type === 'prompt-template') warnInline(`slashCommands:${command.id}`, command.action.template)
  }
  for (const agent of declared.agents ?? []) {
    try {
      await loadAgent(agent.entry, agent.id)
      agents.push(agent)
    } catch (error) { report(`agents:${agent.id}`, error) }
  }
  if (portable) {
    for (const kind of ['commands', 'agents'] as const) {
      const explicitIds = new Set((kind === 'commands' ? declared.slashCommands : declared.agents)?.map(item => item.id))
      const ids = new Set<string>()
      for (const [entry, relative] of candidates(kind, portable.files, portable.sources, diagnostics)) {
        try {
          const id = normalizeExtensionCommandId(relative.slice(0, -3).replaceAll('/', ':'))
          if (explicitIds.has(id)) continue
          if (ids.has(id)) {
            warn(`${kind}:${id}`, `Duplicate Markdown component in ${entry} was ignored.`)
            continue
          }
          if (kind === 'commands') {
            const { fields, body } = readMarkdown(await readExtensionText(root, entry))
            warnInline(`slashCommands:${id}`, body)
            const aliases = Array.isArray(fields.aliases) ? fields.aliases : typeof fields.aliases === 'string' ? [fields.aliases] : []
            slashCommands.push({
              id, label: id, description: optionalText(fields.description), argumentHint: optionalText(fields['argument-hint'] ?? fields.argumentHint),
              ...(aliases.length ? { aliases: [...new Set(aliases.map(alias => normalizeExtensionCommandId(alias)))] } : {}),
              action: { type: 'prompt-template', template: body },
            })
          } else {
            const fields = await loadAgent(entry, id)
            const name = optionalText(fields.name) ?? id
            agents.push({ id, name, entry, description: optionalText(fields.description) ?? optionalText(fields['when-to-use']) ?? name,
              thinkingTier: agentTier(fields.effort) })
          }
          ids.add(id)
        } catch (error) { report(`${kind}:${entry}`, error) }
      }
    }
  }
  return {
    ...(declared.slashCommands || slashCommands.length ? { slashCommands } : {}),
    ...(declared.agents || agents.length ? { agents } : {}),
  }
}

export function interpolateMarkdown(text: string, root: string, settings: Readonly<Record<string, ExtensionSettingValue>>): string {
  return text.replace(/\$\{(?:(?:CLAUDE_|CURSOR_)?PLUGIN_ROOT|user_config\.([^{}]+))\}/gu, (placeholder: string, key?: string) => {
    if (key === undefined) return root
    return Object.hasOwn(settings, key) && !isSensitiveConfigEntry(key, settings[key]) ? String(settings[key]) : placeholder
  })
}

export function resolveSlashCommandTemplates(commands: readonly ExtensionSlashCommandContribution[], root: string, settings: Readonly<Record<string, ExtensionSettingValue>>) {
  return commands.map(command => command.action.type === 'prompt-template'
    ? { ...command, action: { ...command.action, template: interpolateMarkdown(command.action.template, root, settings) } }
    : command)
}
