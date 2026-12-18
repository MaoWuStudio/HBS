// SPDX-License-Identifier: MPL-2.0
import { object } from './browser-extension-packages'

interface Item { id: number; windowId: number; pinned: boolean; groupId: number }
interface Group { id: number; windowId: number; color: string; collapsed: boolean; shared: boolean; title?: string }
const colors = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']

/** Chrome's pinned prefix and contiguous tab groups, shared by all extensions
 * in the one HBS browser window. The tab registry itself owns the order. */
export class BrowserExtensionTabLayout<T extends Item> {
  private readonly groups = new Map<number, Group>()
  private nextId = 1
  constructor(
    private readonly tabs: Map<number, T>,
    private readonly publish: (ordered: T[]) => void,
    private readonly notify: (name: string, ...args: unknown[]) => void,
    private readonly update: (tab: T, change: Record<string, unknown>) => void,
  ) {}

  private group(id: unknown) {
    const value = typeof id === 'number' && this.groups.get(id)
    if (!value) throw new Error('No tab group with this id.')
    return value
  }
  private members(id: number) { return [...this.tabs.values()].filter(tab => tab.groupId === id) }
  private assign(tab: T, groupId: number, pinned = false) {
    const change: Record<string, unknown> = {}
    if (tab.pinned !== pinned) change.pinned = tab.pinned = pinned
    if (tab.groupId !== groupId) change.groupId = tab.groupId = groupId
    if (Object.keys(change).length) this.update(tab, change)
  }
  removeEmpty() {
    const used = new Set([...this.tabs.values()].map(tab => tab.groupId))
    for (const group of this.groups.values()) {
      if (used.has(group.id)) continue
      this.groups.delete(group.id)
      this.notify('tabGroups.onRemoved', { ...group })
    }
  }
  private rest(selected: T[]) {
    const picked = new Set(selected)
    return [...this.tabs.values()].filter(item => !picked.has(item))
  }
  private place(selected: T[], rest: T[], index: number) {
    const before = [...this.tabs.keys()]
    const after = [...rest.slice(0, index), ...selected, ...rest.slice(index)]
    if (after.every((item, i) => item.id === before[i])) return
    this.tabs.clear()
    for (const tab of after) this.tabs.set(tab.id, tab)
    this.publish(after)
    for (const [offset, tab] of selected.entries()) {
      const fromIndex = before.indexOf(tab.id), toIndex = index + offset
      if (fromIndex !== toIndex) this.notify('tabs.onMoved', tab.id, { windowId: tab.windowId, fromIndex, toIndex })
    }
  }
  private destination(input: Record<string, unknown>, windowId: number, rest: T[]) {
    if (input.windowId !== undefined && input.windowId !== -2 && input.windowId !== windowId) throw new Error('No browser window with this id.')
    const index = input.index
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < -1) throw new Error('Invalid tab index.')
    return index === -1 ? rest.length : Math.min(index, rest.length)
  }
  private pinnedCount(tabs: T[]) { return tabs.filter(tab => tab.pinned).length }
  private inside(rest: T[], index: number) {
    const left = rest[index - 1]?.groupId
    return left !== undefined && left === rest[index]?.groupId ? left : -1
  }
  pin(tab: T, pinned: boolean) {
    if (tab.pinned === pinned) return
    const rest = this.rest([tab])
    this.place([tab], rest, this.pinnedCount(rest))
    this.assign(tab, -1, pinned)
    this.removeEmpty()
  }
  move(selected: T[], input: Record<string, unknown>) {
    const rest = this.rest(selected)
    const index = this.destination(input, selected[0].windowId, rest)
    const pinned = selected[0].pinned, boundary = this.pinnedCount(rest)
    if (selected.some(tab => tab.pinned !== pinned) || (pinned ? index > boundary : index < boundary)) throw new Error('Cannot move across the pinned tab boundary.')
    const interior = this.inside(rest, index)
    this.place(selected, rest, index)
    // Only a contiguous prefix/suffix can stay attached to a neighboring
    // group when a move includes tabs from several groups.
    const left = rest[index - 1]?.groupId, right = rest[index]?.groupId
    let start = 0, end = selected.length
    while (start < end && selected[start].groupId === left) start++
    while (start < end && selected[end - 1].groupId === right) end--
    for (const tab of selected.slice(start, end)) this.assign(tab, interior, pinned)
    this.removeEmpty()
  }
  groupTabs(selected: T[], input: Record<string, unknown>) {
    if (input.groupId !== undefined && input.createProperties !== undefined) throw new Error('Specify groupId or createProperties, not both.')
    const windowId = selected[0].windowId
    const requested = object(input.createProperties ?? {}).windowId
    if (requested !== undefined && requested !== -2 && requested !== windowId) throw new Error('No browser window with this id.')
    const existing = input.groupId === undefined ? undefined : this.group(input.groupId)
    const group = existing ?? { id: this.nextId++, windowId, color: 'grey', collapsed: false, shared: false }
    const all = [...this.tabs.values()]
    const move = all.filter(tab => selected.includes(tab) && tab.groupId !== group.id)
    if (!move.length) return group.id
    const rest = this.rest(move)
    let index = existing ? rest.map(item => item.groupId).lastIndexOf(group.id) + 1
      : Math.max(this.pinnedCount(rest), all.indexOf(move[0]))
    while (this.inside(rest, index) !== -1) index++
    if (!existing) {
      this.groups.set(group.id, group)
      this.notify('tabGroups.onCreated', { ...group })
    }
    this.place(move, rest, index)
    for (const tab of move) this.assign(tab, group.id)
    this.removeEmpty()
    return group.id
  }
  ungroup(selected: T[]) {
    for (const id of new Set(selected.map(tab => tab.groupId))) {
      if (id === -1) continue
      const members = this.members(id)
      const move = members.filter(tab => selected.includes(tab))
      const rest = this.rest(move)
      const index = rest.map(tab => tab.groupId).lastIndexOf(id)
      if (index >= 0 && move.some(tab => members.indexOf(tab) > 0)) this.place(move, rest, index + 1)
      for (const tab of move) this.assign(tab, -1)
    }
    this.removeEmpty()
  }
  request(method: string, args: unknown[]) {
    if (method === 'tabGroups.query') {
      const query = object(args[0] ?? {})
      return [...this.groups.values()].filter(group =>
        (query.windowId === undefined || query.windowId === -2 || query.windowId === group.windowId)
        && (query.title === undefined || query.title === (group.title ?? ''))
        && (query.color === undefined || query.color === group.color)
        && (query.shared === undefined || query.shared === group.shared)
        && (query.collapsed === undefined || query.collapsed === group.collapsed)).map(group => ({ ...group }))
    }
    const group = this.group(args[0])
    if (method === 'tabGroups.get') return { ...group }
    const input = object(args[1])
    if (method === 'tabGroups.update') {
      const { color, title, collapsed } = input
      if (color !== undefined && (typeof color !== 'string' || !colors.includes(color))
        || title !== undefined && typeof title !== 'string' || collapsed !== undefined && typeof collapsed !== 'boolean') throw new Error('Invalid tab group properties.')
      if (color !== undefined) group.color = color
      if (title !== undefined) group.title = title
      if (collapsed !== undefined) group.collapsed = collapsed
      this.notify('tabGroups.onUpdated', { ...group })
    } else if (method === 'tabGroups.move') {
      const members = this.members(group.id), rest = this.rest(members)
      const index = this.destination(input, group.windowId, rest)
      if (index < this.pinnedCount(rest) || this.inside(rest, index) !== -1) throw new Error('Cannot split a tab group or move before pinned tabs.')
      if (index !== [...this.tabs.values()].indexOf(members[0])) {
        this.place(members, rest, index)
        this.notify('tabGroups.onMoved', { ...group })
      }
    } else throw new Error('Invalid tab group operation.')
    return { ...group }
  }
}
