// SPDX-License-Identifier: MPL-2.0
import { actionKey, type CommandDefinition } from '@shared/commands/commandDirectory'
import type { ContributedCommand } from '@shared/commands/composerCommandCatalog'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { usePersonalCommands } from './usePersonalCommands'

export function composerContributions(
  personal: ReturnType<typeof usePersonalCommands>['items'],
  installed: readonly InstalledExtension[],
  personalLabel: string,
) {
  const extra: ContributedCommand[] = []
  const icon = { d: 'M4 4h16v16H4z', d2: 'M8 8h8M8 12h6' }
  for (const item of personal) {
    const definition: CommandDefinition = {
      id: item.id,
      label: item.label,
      revision: item.revision,
      source: 'personal',
      input: item.input,
      parameters: item.parameters,
      effects: item.output === 'submit' ? ['network', 'metered'] : item.output === 'draft' ? ['draft'] : ['owner'],
      triggers: [
        ...item.triggers,
        ...(item.placements.includes('slash') ? ['slash' as const] : []),
        ...(item.placements.includes('shortcut') ? ['shortcut' as const] : []),
        'button',
      ],
      places: [
        'hidden',
        ...(item.placements.includes('composer-bar') ? ['bar' as const] : []),
        ...(item.placements.includes('composer-menu') ? ['menu' as const, 'more' as const] : []),
      ],
      defaultPlace: item.placements.includes('composer-menu')
        ? 'menu'
        : item.placements.includes('composer-bar')
          ? 'bar'
          : 'hidden',
    }
    extra.push({
      ...icon,
      id: item.id,
      name: '/' + item.id,
      aliases: [item.id.split(':').at(-1)!, item.label, ...item.aliases],
      label: item.label,
      desc: item.description,
      source: personalLabel + ' · ' + item.id.split(':')[1],
      definition,
    })
  }
  const extensions = installed.filter((ext) => ext.enabled)
  for (const ext of extensions)
    for (const action of ext.contributes.actions ?? []) {
      const id = actionKey(ext.packageId, action.id)
      const editable = action.placement === 'composer-menu' || action.placement === 'composer-bar'
      const places =
        action.allowedPlacements ?? (editable ? (['bar', 'menu', 'more', 'hidden'] as const) : (['hidden'] as const))
      extra.push({
        ...icon,
        id,
        name: '/' + id,
        aliases: [],
        label: action.label,
        desc: action.description ?? '',
        source: ext.name,
        definition: {
          id,
          label: action.label,
          installation: ext.id,
          revision: JSON.stringify([ext.id, ext.installedAt, ext.version, action]),
          source: 'plugin',
          input: 'none',
          effects: action.command.type === 'insert-draft' ? ['draft'] : ['ui'],
          triggers: ['slash', 'button', 'shortcut'],
          places,
          defaultPlace: action.placement === 'composer-bar' ? 'bar' : editable ? 'menu' : 'hidden',
        },
      })
    }
  return { extra, extensions }
}
