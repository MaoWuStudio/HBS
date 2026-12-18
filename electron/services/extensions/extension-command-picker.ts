// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { actionKey, commandDirectory, type CommandDefinition } from '@shared/commands/commandDirectory'
import { parseCommandLayout, projectLayout, layoutScopes } from '@shared/commands/commandLayout'
import { sharedPersonalTemplate, personalCommandId } from '@shared/commands/personalCommands'
import type { ExtensionActionContribution } from '@shared/extensions/extensionContracts'
import { listPersonalCommands } from '../assets/personal-command-store'
import { loadConfig } from '../config/config-store'

interface PickerOwner {
  extensionId: string
  packageId: string
  appId: string
  secretary: boolean
  access: 'read' | 'request'
  actions: readonly ExtensionActionContribution[]
  assertCurrent(): void
}
function target(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Missing target')
  const read = (key: string) => {
    const value: unknown = Object.getOwnPropertyDescriptor(raw, key)?.value
    if (typeof value !== 'string' || !value.trim()) throw new Error('Missing ' + key)
    return value
  }
  const project = 'projectId' in raw ? read('projectId') : null
  return { project, identity: JSON.stringify([project, read('objectId'), read('inputTarget'), read('revision')]) }
}

async function collect(owner: PickerOwner) {
  owner.assertCurrent()
  const safe = loadConfig(['appearance']).appearance?.customizationSafeMode
  const items = safe ? [] : (await listPersonalCommands({ workspacePath: null })).items
  owner.assertCurrent()
  if (!!safe !== !!loadConfig(['appearance']).appearance?.customizationSafeMode) throw new Error('界面模式已变化')
  const definitions: CommandDefinition[] = []
  type Selection = (args: string) => { kind: 'draft'; text: string } | { kind: 'action'; action: 'predict' }
  const resolve = new Map<string, Selection>()
  function define(
    id: string,
    label: string,
    revision: string,
    source: CommandDefinition['source'],
    render: Selection,
  ) {
    definitions.push({
      id,
      revision,
      label,
      source,
      defaultPlace: source === 'host' ? 'bar' : 'menu',
      input: 'arguments',
      triggers: ['manual', 'button'],
      effects: source === 'host' ? ['network', 'metered'] : ['draft'],
    })
    resolve.set(id, render)
  }
  for (const { asset, revision } of items) {
    if (!asset.shareable || !asset.enabled || asset.scope !== 'global') continue
    define(personalCommandId(asset), asset.name, revision, 'personal', (args) => ({
      kind: 'draft',
      text: sharedPersonalTemplate(asset, args),
    }))
  }
  for (const { id, label, command } of safe ? [] : owner.actions) {
    if (command.type !== 'insert-draft') continue
    define(actionKey(owner.packageId, id), label, JSON.stringify(command), 'plugin', () => ({
      kind: 'draft',
      text: command.text,
    }))
  }
  if (owner.secretary)
    define('secretary.predict', '预测回复', '1', 'host', () => ({ kind: 'action', action: 'predict' }))
  return { directory: commandDirectory(definitions), resolve }
}

/** Bound to a single live document. Only opaque handles leave the trusted frame. */
export class ExtensionCommandPicker {
  private serial = 0
  private pending?: { target: string; token: string; choices: Map<string, { id: string; revision: string }> }
  async request(owner: PickerOwner, raw: Record<string, unknown>) {
    owner.assertCurrent()
    const prev = this.pending
    this.pending = undefined
    const serial = ++this.serial
    if (raw.type === 'command-picker:invalidate' || raw.type === 'host-command:cancel') return null
    if (raw.type === 'command-picker:list' && owner.access !== 'read') throw new Error('未授权读取快捷目录')
    const { project, identity } = target(raw.target)
    const { directory, resolve } = await collect(owner)
    owner.assertCurrent()
    if (this.serial !== serial) throw new Error('输入目标已失效')
    const surface = owner.secretary
      ? 'secretary'
      : 'plugin:' + encodeURIComponent(owner.packageId) + ':' + encodeURIComponent(owner.appId)
    const layout = parseCommandLayout(loadConfig(['commandLayout']).commandLayout ?? [])
    const rows = projectLayout(directory.query(), layout, layoutScopes(surface, project))
    const chosen =
      typeof raw.candidate === 'string' && prev?.target === identity ? prev.choices.get(raw.candidate) : undefined
    const selected = chosen && rows.find((item) => item.id === chosen.id && chosen.revision === item.revision)
    if (raw.candidate !== undefined && !selected) throw new Error('命令已变更，请重选')
    if (raw.type === 'host-command:commit') {
      if (!prev || prev.token !== raw.token || !selected || typeof raw.args !== 'string')
        throw new Error('命令确认已失效')
      return resolve.get(selected.id)!(raw.args)
    }
    const token = randomUUID(),
      choices = new Map<string, { id: string; revision: string }>()
    this.pending = { token, target: identity, choices }
    const items = rows
      .filter((item) => raw.type !== 'command-picker:list' || item.place !== 'hidden')
      .map((row) => {
        const candidate = randomUUID()
        choices.set(candidate, { id: row.id, revision: row.revision })
        return { candidate, source: row.source, label: row.label, place: row.place }
      })
    if (raw.type === 'command-picker:list') return { items }
    // Only the pinned renderer can request the internal projection. Never pass it to the iframe.
    return {
      token,
      items,
      selected: selected ? items[rows.indexOf(selected)].candidate : undefined,
      surface,
      project,
      entries: directory.query(),
    }
  }
}
