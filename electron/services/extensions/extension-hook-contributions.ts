// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'
import { createHash } from 'node:crypto'
import { isPluginHookEvent } from '@shared/agents/agentHooks'
import type { ExtensionDiagnostic, ExtensionHookContribution } from '@shared/extensions/extensionContracts'
import { isMissingExtensionFile, readExtensionText, readExtensionTextSync } from './extension-files'
import { ExtensionOperationError, isExtensionRecord } from './extension-validation'

function hookText(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new ExtensionOperationError('invalid_manifest', `Hook ${field} must be a non-empty string.`)
  return raw
}

export function parseExtensionHook(raw: Record<string, unknown>): ExtensionHookContribution {
  if (!isPluginHookEvent(raw.event)) throw new ExtensionOperationError('unsupported_contribution', 'This event is not available to plugin hooks.')
  if (raw.matcher !== undefined) {
    if (typeof raw.matcher !== 'string') throw new ExtensionOperationError('invalid_manifest', 'Hook matcher must be a string.')
    if (raw.matcher && !compileSafeRegex(raw.matcher, { forceFlags: 'u', parseSlashLiteral: false, allowLegacyEscapeFallback: false }).ok) { throw new ExtensionOperationError('invalid_manifest', 'Hook matcher must be a valid regular expression.') }
  }
  const base = { id: hookText(raw.id, 'id'), name: hookText(raw.name, 'name'), event: raw.event,
    ...(raw.matcher === undefined ? {} : { matcher: raw.matcher }) }
  if (raw.type === 'prompt') {
    if (raw.defaultEnabled !== undefined && typeof raw.defaultEnabled !== 'boolean') throw new ExtensionOperationError('invalid_manifest', 'Hook defaultEnabled must be boolean.')
    return { ...base, type: 'prompt', prompt: hookText(raw.prompt, 'prompt'), ...(raw.defaultEnabled === undefined ? {} : { defaultEnabled: raw.defaultEnabled }) }
  }
  if (raw.type !== 'command') throw new ExtensionOperationError('unsupported_contribution', 'Unsupported plugin hook type.')
  const timeout = raw.timeoutSeconds
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)) {
    throw new ExtensionOperationError('invalid_manifest', 'Hook timeoutSeconds must be a positive number.')
  }
  return { ...base, type: 'command', command: hookText(raw.command, 'command'),
    ...(raw.commandWindows === undefined ? {} : { commandWindows: hookText(raw.commandWindows, 'commandWindows') }),
    ...(timeout === undefined ? {} : { timeoutSeconds: timeout }) }
}

export function hookCommandDigest(hook: Extract<ExtensionHookContribution, { type: 'command' }>): string {
  // Hash the ordered pair, preserving every character and the absence of an OS-specific command.
  return createHash('sha256').update(JSON.stringify([hook.command, hook.commandWindows ?? null])).digest('hex')
}

export async function projectPortableHooks(root: string, declared: readonly ExtensionHookContribution[] | undefined, diagnostics: ExtensionDiagnostic[]) {
  let raw: unknown
  try {
    const source = await readExtensionText(root, 'hooks/hooks.json')
    raw = JSON.parse(source.replace(/^\uFEFF/u, '')) as unknown
  } catch (error) {
    if (!isMissingExtensionFile(error)) diagnostics.push({ component: 'hooks', severity: 'error', code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest',
      message: error instanceof SyntaxError ? 'Invalid hooks/hooks.json document.' : String(error) })
    return declared === undefined ? {} : { hooks: declared }
  }
  return { hooks: readPortableHookDocument(raw, declared, diagnostics) }
}

function readPortableHookDocument(raw: unknown, declared: readonly ExtensionHookContribution[] | undefined, diagnostics: ExtensionDiagnostic[]) {
  const report = (component: string, error: unknown) => diagnostics.push({ component, severity: 'error',
    code: error instanceof ExtensionOperationError ? error.code : 'invalid_manifest', message: error instanceof Error ? error.message : String(error) })
  const hooks = [...declared ?? []], explicit = new Set(hooks.map(hook => hook.id)), seen = new Set<string>()
  const add = (value: unknown, event: unknown, matcher: unknown, position: string) => {
    const eventName = typeof event === 'string' ? event : 'unknown'
    const fallback = `portable:${eventName}:${position}`
    try {
      if (!isExtensionRecord(value)) throw new Error('Hook entry must be an object.')
      if (value.event === 'PermissionRequest') throw new ExtensionOperationError('unsupported_contribution', 'This event is not available to plugin hooks.')
      const hook = parseExtensionHook({ ...value, event, matcher: matcher === undefined ? value.matcher : matcher, id: value.id ?? fallback,
        name: value.name ?? value.id ?? `${eventName} (${position})`, timeoutSeconds: value.timeoutSeconds ?? value.timeout })
      if (explicit.has(hook.id)) return
      if (seen.has(hook.id)) throw new Error(`Duplicate portable hook id: ${hook.id}.`)
      seen.add(hook.id)
      hooks.push(hook)
    } catch (error) { report(`hooks:${fallback}`, error) }
  }
  const events = isExtensionRecord(raw) && Object.hasOwn(raw, 'hooks') ? raw.hooks : raw
  if (Array.isArray(events)) {
    events.forEach((hook, index) => add(hook, isExtensionRecord(hook) ? hook.event : undefined, undefined, String(index + 1)))
  } else if (isExtensionRecord(events)) {
    for (const [event, groups] of Object.entries(events)) {
      if (!isPluginHookEvent(event)) { report(`hooks:${event}`, new ExtensionOperationError('unsupported_contribution', 'This event is not available to plugin hooks.')); continue }
      if (!Array.isArray(groups)) { report(`hooks:${event}`, new Error('Hook event groups must be an array.')); continue }
      groups.forEach((group: unknown, index) => {
        if (isExtensionRecord(group) && Object.hasOwn(group, 'hooks')) {
          if (!Array.isArray(group.hooks)) { report(`hooks:${event}`, new Error('Expected an array of hooks in this group.')); return }
          group.hooks.forEach((hook: unknown, item: number) => add(hook, event, group.matcher, `${index + 1}:${item + 1}`))
        } else add(group, event, undefined, String(index + 1))
      })
    }
  } else report('hooks', new Error('hooks/hooks.json must contain event groups or an array of hooks.'))
  return hooks
}

/** Locate the original declaration only when an oversized prompt needs on-demand readback. */
export function findPromptHookSourceFiles(root: string, hook: Extract<ExtensionHookContribution, { type: 'prompt' }>, manifestPaths: readonly string[]) {
  return [...manifestPaths, 'hooks/hooks.json'].filter(file => {
    try {
      const raw: unknown = JSON.parse(readExtensionTextSync(root, file).replace(/^\uFEFF/u, ''))
      if (file === 'hooks/hooks.json') return readPortableHookDocument(raw, undefined, []).some(
        item => item.type === 'prompt' && item.id === hook.id && item.prompt === hook.prompt && item.event === hook.event)
      const namespace = file === '.hbs/extension.json' ? raw : isExtensionRecord(raw) && isExtensionRecord(raw.extensions) ? raw.extensions['com.hongbaoshu'] : undefined
      return isExtensionRecord(namespace) && isExtensionRecord(namespace.contributes) && Array.isArray(namespace.contributes.hooks)
        && namespace.contributes.hooks.some((item: unknown) => isExtensionRecord(item) && item.type === 'prompt' && item.id === hook.id
          && item.prompt === hook.prompt && item.event === hook.event)
    } catch { return false }
  })
}
