// SPDX-License-Identifier: MPL-2.0
import type { ComposerMenuCommand } from './composerCommandCatalog'

export type CommandSource = 'host' | 'plugin' | 'skill' | 'personal' | 'mcp'
export type CommandPlace = 'bar' | 'menu' | 'more' | 'hidden'
export type CommandTrigger = 'slash' | 'button' | 'shortcut' | 'manual' | 'event' | 'schedule'
export interface CommandDefinition {
  id: string
  label: string
  source: CommandSource
  revision: string
  input: 'draft' | 'selection' | 'arguments' | 'none'
  effects: readonly ('ui' | 'draft' | 'session' | 'network' | 'metered' | 'owner')[]
  triggers: readonly CommandTrigger[]
  defaultPlace: CommandPlace
  places?: readonly CommandPlace[]
  installation?: string
  parameters?: readonly { name: string; required?: boolean; default?: string }[]
  unavailable?: string
}
export const actionKey = (pkg: string, id: string) =>
  'action:' + encodeURIComponent(pkg) + ':' + encodeURIComponent(id)
export const commandKey = (cmd: ComposerMenuCommand) =>
  'extension' in cmd ? 'slash:' + cmd.id : 'source' in cmd ? cmd.id : 'composer.' + cmd.id

export interface CommandTarget {
  surface: string
  object: string | null
  revision: number
  document: object
}
export const sameCommandTarget = (a: CommandTarget, b: CommandTarget) =>
  a.document === b.document && a.surface === b.surface && a.object === b.object && a.revision === b.revision

export function commandInfo(cmd: ComposerMenuCommand): CommandDefinition {
  if ('source' in cmd) return cmd.definition
  const action = 'extension' in cmd ? cmd.contribution.action : undefined
  const billable =
    cmd.id === 'predict' ||
    cmd.id === 'compact' ||
    (action?.type === 'prompt-template' && action.submit) ||
    (action?.type === 'host-action' && action.target === 'session.compact')
  const draft = cmd.id === 'skill' || cmd.id === 'goal' || cmd.id === 'explain' || action?.type === 'prompt-template'
  return {
    id: commandKey(cmd),
    label: cmd.label,
    source: 'extension' in cmd ? 'plugin' : 'host',
    ...('extension' in cmd ? { installation: cmd.extension.id } : {}),
    revision:
      'extension' in cmd
        ? JSON.stringify([cmd.extension.id, cmd.extension.version, cmd.extension.installedAt, action])
        : '1',
    input: cmd.id === 'predict' ? 'draft' : draft ? 'arguments' : 'none',
    effects: billable
      ? ['network', 'metered']
      : cmd.id === 'clear' || (action?.type === 'host-action' && action.target === 'session.clear')
        ? ['session']
        : draft
          ? ['draft']
          : ['ui'],
    defaultPlace: cmd.id === 'predict' ? 'bar' : 'hidden',
    triggers: ['button', 'slash', 'shortcut'],
  }
}

/** A projection has no authority to run backend jobs. Preview never calls a handler.
 * An intent owns exactly one attempt, including rejection and unknown outcomes. */
export function commandDirectory(entries: readonly CommandDefinition[]) {
  const index = new Map<string, CommandDefinition | null>()
  for (const item of entries) index.set(item.id, index.has(item.id) ? null : item)
  const query = () => [...index.values()].filter((entry): entry is CommandDefinition => !!entry)
  const resolve = (id: string) => index.get(id) ?? undefined
  function prepare(id: string, trigger: CommandTrigger, target: CommandTarget) {
    const descriptor = resolve(id)
    if (!descriptor || !descriptor.triggers.includes(trigger) || descriptor.unavailable) return null
    let attempt: Promise<void> | undefined
    return {
      descriptor,
      commit(
        current: () => { target: CommandTarget; resolve: typeof resolve },
        run: (valid: () => boolean) => unknown,
      ) {
        if (attempt) return attempt
        const valid = () => {
          const now = current(),
            fresh = now.resolve(id)
          return (
            sameCommandTarget(target, now.target) &&
            fresh?.revision === descriptor.revision &&
            !fresh.unavailable &&
            fresh.triggers.includes(trigger)
          )
        }
        if (!valid()) return Promise.reject(new Error('命令或输入目标已变更，请重新选择。'))
        let resolve!: () => void, reject!: (error: unknown) => void
        attempt = new Promise<void>((ok, fail) => {
          resolve = ok
          reject = fail
        })
        try {
          Promise.resolve(run(valid)).then(() => resolve(), reject)
        } catch (error) {
          reject(error)
        }
        return attempt
      },
    }
  }
  return { query, resolve, prepare }
}
