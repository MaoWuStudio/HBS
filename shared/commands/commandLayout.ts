// SPDX-License-Identifier: MPL-2.0
import type { CommandDefinition, CommandPlace } from './commandDirectory'

export type LayoutLayer = {
  scope: string
  order?: string[]
  items?: { id: string; place?: CommandPlace; shortcut?: string; installation?: string }[]
}
export type CommandLayout = LayoutLayer[]
export const LAYOUT_CHANNEL = 'commands:layout'
export const layoutPlaces = ['bar', 'menu', 'more', 'hidden'] as const
export const shortcutPattern = /^(?:(?:Ctrl|Alt|Shift)\+)*(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Plus|[.,;\-=/\[\]])$/u
export function parseCommandLayout(raw: unknown, temporary = false): CommandLayout {
  const error = () => {
    throw new TypeError('输入器布局无效')
  }
  if (!Array.isArray(raw)) return error()
  const seen = new Set<string>()
  const allowed = (value: unknown, fields: string[]): value is Record<string, unknown> =>
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => fields.includes(k))
  const key = (value: unknown): value is string =>
    typeof value === 'string' &&
    /^(?:composer\.|skill:|action:|widget:|slash:|personal:|plugin:|secretary\.)[^\s]+$/u.test(value)
  return raw.map((layer: unknown) => {
    if (
      !allowed(layer, ['scope', 'order', 'items']) ||
      typeof layer.scope !== 'string' ||
      seen.has(layer.scope) ||
      !(
        /^(?:global|main|side|secretary|plugin:[^\s]+|(?:main|side|secretary)@[^\s]+)$/u.test(layer.scope) ||
        (temporary && layer.scope.startsWith('session:'))
      )
    )
      return error()
    seen.add(layer.scope)
    const result: LayoutLayer = { scope: layer.scope }
    if (layer.order !== undefined) {
      if (!Array.isArray(layer.order) || !layer.order.every(key) || new Set(layer.order).size !== layer.order.length)
        return error()
      result.order = layer.order
    }
    const ids = new Set<string>()
    if (layer.items !== undefined) {
      if (!Array.isArray(layer.items)) return error()
      result.items = layer.items.map((item: unknown) => {
        if (!allowed(item, ['id', 'place', 'shortcut', 'installation']) || !key(item.id) || ids.has(item.id))
          return error()
        ids.add(item.id)
        const { id, place, shortcut, installation } = item
        if (
          installation !== undefined &&
          (typeof installation !== 'string' || !installation.trim() || typeof shortcut !== 'string')
        )
          return error()
        if (place !== undefined && !layoutPlaces.some((p) => p === place)) return error()
        if (
          shortcut !== undefined &&
          (typeof shortcut !== 'string' ||
            (shortcut !== '' && (!shortcutPattern.test(shortcut) || !/^(Ctrl\+|Alt\+|F\d)/u.test(shortcut))))
        )
          return error()
        return {
          id,
          ...(place !== undefined ? { place: place as CommandPlace } : {}),
          ...(typeof shortcut === 'string' ? { shortcut } : {}),
          ...(typeof installation === 'string' ? { installation } : {}),
        }
      })
    }
    return result
  })
}
export function layoutScopes(surface: string, workspace?: string | null, session?: string | null) {
  const roots = surface === 'side' ? ['main', 'side'] : [surface]
  return [
    'global',
    ...roots,
    ...(workspace ? roots.map((name) => name + '@' + encodeURIComponent(workspace)) : []),
    ...(session ? ['session:' + surface + ':' + encodeURIComponent(session)] : []),
  ]
}

export function orderedItems<T extends { readonly id: string }>(items: readonly T[], order: readonly string[]) {
  const index = new Map(items.map((item) => [item.id, item]))
  const result: T[] = []
  for (const id of order) {
    const item = index.get(id.trim())
    if (item) {
      result.push(item)
      index.delete(item.id)
    }
  }
  return result.concat([...index.values()])
}
export function projectLayout(
  entries: readonly CommandDefinition[],
  layers: CommandLayout,
  scopes: readonly string[],
) {
  let rows = entries.map((item) => ({ ...item, place: item.defaultPlace, origin: 'default', shortcut: '' }))
  for (const scope of scopes) {
    const layer = layers.find((l) => l.scope === scope)
    if (!layer) continue
    const updates = new Map(layer.items?.map((it) => [it.id, it]))
    // Keep placements and key bindings saved before Explain became a draft command.
    const legacy = updates.get('skill:system:explain')
    if (legacy && !updates.has('composer.explain')) updates.set('composer.explain', legacy)
    const order = layer.order ?? []
    rows = orderedItems(rows, order.includes('composer.explain') ? order
      : order.map(id => id === 'skill:system:explain' ? 'composer.explain' : id)).map((item) => {
      const changes = updates.get(item.id)
      if (!changes) return item
      const place =
        changes.place && (changes.place === 'hidden' || !item.places || item.places.includes(changes.place))
          ? changes.place
          : undefined
      return {
        ...item,
        ...(place ? { place, origin: scope } : {}),
        shortcut:
          changes.shortcut === undefined
            ? item.shortcut
            : changes.installation === item.installation
              ? changes.shortcut
              : '',
      }
    })
  }
  return rows
}
