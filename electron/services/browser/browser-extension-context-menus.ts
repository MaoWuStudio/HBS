// SPDX-License-Identifier: MPL-2.0
import { Menu, type ContextMenuParams, type MenuItemConstructorOptions, type Session, type WebContents } from 'electron'
import { object, strings } from './browser-extension-packages'
import { matchesExtensionPattern } from './browser-extension-user-scripts'

interface MenuExtension { id: string; name: string; enabled: boolean; permissions: string[] }
export interface ExtensionMenuHost {
  session: Session
  extensions: () => MenuExtension[]
  ownsTab: (id: number) => boolean
  tabInfo: (id: string, tab: WebContents) => unknown
  grantGesture: (id: string) => void
  grantActiveTab?: (id: string, tab: WebContents) => void
  emit: (id: string, name: string, ...args: unknown[]) => void
}
type MenuId = string | number
type ItemType = 'normal' | 'checkbox' | 'radio' | 'separator'
interface MenuItem {
  id: MenuId; parentId?: MenuId; type: ItemType; title: string; enabled: boolean; visible: boolean; checked: boolean
  contexts: string[]; documentUrlPatterns?: string[]; targetUrlPatterns?: string[]
}
function menuId(raw: unknown): MenuId {
  if (typeof raw === 'string' && raw || typeof raw === 'number' && Number.isSafeInteger(raw)) return raw
  throw new Error('Invalid context menu item id.')
}
function parseItem(id: MenuId, raw: unknown, previous?: MenuItem): MenuItem {
  const input = object(raw)
  const item: MenuItem = previous ? { ...previous } : { id, title: '', type: 'normal', contexts: ['page'], enabled: true, visible: true, checked: false }
  if (input.type !== undefined) {
    if (input.type !== 'normal' && input.type !== 'checkbox' && input.type !== 'radio' && input.type !== 'separator') throw new Error('Invalid context menu item type.')
    item.type = input.type
  }
  if (input.title !== undefined) {
    if (typeof input.title !== 'string') throw new Error('Invalid context menu title.')
    item.title = input.title
  }
  if (!item.title && item.type !== 'separator') throw new Error('Context menu items require a title.')
  if (input.parentId !== undefined) item.parentId = input.parentId === null ? undefined : menuId(input.parentId)
  for (const key of ['checked', 'enabled', 'visible'] as const) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'boolean') throw new Error(`Invalid context menu ${key}.`)
    item[key] = input[key]
  }
  for (const key of ['contexts', 'documentUrlPatterns', 'targetUrlPatterns'] as const) {
    if (input[key] !== undefined) item[key] = strings(input[key])
  }
  return item
}

function contextsFor(params: ContextMenuParams) {
  const contexts = new Set(['all', 'page'])
  if (params.frame?.parent || params.frameURL && params.frameURL !== params.pageURL) contexts.add('frame')
  if (params.linkURL) contexts.add('link')
  if (params.isEditable) contexts.add('editable')
  if (params.selectionText) contexts.add('selection')
  if (['image', 'audio', 'video'].includes(params.mediaType)) contexts.add(params.mediaType)
  return contexts
}
function matchesMenu(item: MenuItem, contexts: Set<string>, params: ContextMenuParams) {
  return item.visible && item.contexts.some(context => contexts.has(context))
    && (!item.documentUrlPatterns || item.documentUrlPatterns.some(pattern => matchesExtensionPattern(pattern, params.frameURL || params.pageURL)))
    && (!item.targetUrlPatterns || item.targetUrlPatterns.some(pattern => [params.linkURL, params.srcURL].some(url => url && matchesExtensionPattern(pattern, url))))
}
function selectRadio(items: Map<MenuId, MenuItem>, item: MenuItem) {
  const siblings = [...items.values()].filter(sibling => sibling.parentId === item.parentId)
  const index = siblings.indexOf(item)
  for (const direction of [-1, 1]) {
    for (let i = index + direction; siblings[i]?.type === 'radio'; i += direction) siblings[i].checked = false
  }
  item.checked = true
}

export class BrowserExtensionContextMenus {
  private readonly menus = new Map<string, Map<MenuId, MenuItem>>()
  private nextId = 1
  constructor(private readonly host: ExtensionMenuHost) {}

  request(extension: MenuExtension, method: string, args: unknown[]) {
    if (!extension.enabled || !extension.permissions.includes('contextMenus')) throw new Error('扩展尚未获准使用 contextMenus。')
    const items = this.menus.get(extension.id) ?? new Map<MenuId, MenuItem>()
    if (method === 'removeAll') { this.revoke(extension.id); return }
    if (method === 'create' || method === 'update') {
      const input = object(args[method === 'create' ? 0 : 1])
      const id = method === 'update' ? menuId(args[0]) : input.id === undefined ? this.nextId++ : menuId(input.id)
      const previous = items.get(id)
      if (method === 'create' && previous) throw new Error(`Duplicate context menu item ${id}.`)
      if (method === 'update' && !previous) throw new Error(`Unknown context menu item ${id}.`)
      const item = parseItem(id, input, previous)
      for (let parent = item.parentId; parent !== undefined;) {
        if (parent === id) throw new Error('Cyclic context menu parent.')
        const ancestor = items.get(parent)
        if (!ancestor || ancestor.type !== 'normal') throw new Error('Invalid context menu parent.')
        parent = ancestor.parentId
      }
      if (item.type !== 'normal' && [...items.values()].some(child => child.parentId === id)) throw new Error('A menu with children must be a normal item.')
      items.set(id, item)
      if (item.type === 'radio' && item.checked) selectRadio(items, item)
      this.menus.set(extension.id, items)
      return method === 'create' ? id : undefined
    }
    if (method === 'remove') {
      const id = menuId(args[0])
      if (!items.has(id)) throw new Error(`Unknown context menu item ${id}.`)
      const removed = new Set([id])
      for (const parentId of removed) {
        items.delete(parentId)
        for (const child of items.values()) if (child.parentId === parentId) removed.add(child.id)
      }
      if (!items.size) this.revoke(extension.id)
      return
    }
    throw new Error(`Unsupported context menu operation: ${method}`)
  }

  getContextMenuItems(contents: WebContents, params: ContextMenuParams) {
    if (contents.isDestroyed() || contents.session !== this.host.session || !this.host.ownsTab(contents.id)) return []
    const template: MenuItemConstructorOptions[] = [], contexts = contextsFor(params)
    for (const extension of this.host.extensions()) {
      const items = this.menus.get(extension.id)
      if (!items || !extension.enabled || !extension.permissions.includes('contextMenus')) continue
      const children = new Map<MenuId | undefined, MenuItem[]>()
      for (const item of items.values()) {
        if (!matchesMenu(item, contexts, params)) continue
        const siblings = children.get(item.parentId) ?? []
        siblings.push(item); children.set(item.parentId, siblings)
      }
      const build = (item: MenuItem): MenuItemConstructorOptions => {
        const descendants = children.get(item.id)
        return {
          label: item.title.replace(/%s/gu, () => params.selectionText || ''), type: item.type,
          enabled: item.enabled, checked: item.checked,
          ...(descendants ? { submenu: descendants.map(build) } : { click: () => this.click(extension.id, items, item, contents, params) }),
        }
      }
      const roots = children.get(undefined)?.map(build) ?? []
      if (roots.length > 1) template.push({ label: extension.name, submenu: roots })
      else template.push(...roots)
    }
    return template.length ? Menu.buildFromTemplate(template).items : []
  }

  private click(id: string, items: Map<MenuId, MenuItem>, item: MenuItem, tab: WebContents, params: ContextMenuParams) {
    if (tab.isDestroyed() || tab.session !== this.host.session || !this.host.ownsTab(tab.id)
      || !this.host.extensions().some(extension => extension.id === id && extension.enabled && extension.permissions.includes('contextMenus'))
      || this.menus.get(id) !== items || items.get(item.id) !== item || item.type === 'separator') return
    const contexts = contextsFor(params)
    for (let ancestor: MenuItem | undefined = item; ancestor; ancestor = ancestor.parentId === undefined ? undefined : items.get(ancestor.parentId)) {
      if (!ancestor.enabled || !matchesMenu(ancestor, contexts, params)) return
    }
    const wasChecked = item.checked
    if (item.type === 'checkbox') item.checked = !wasChecked
    if (item.type === 'radio') selectRadio(items, item)
    const frame = params.frame
    const info = {
      menuItemId: item.id, editable: params.isEditable, pageUrl: params.pageURL,
      frameId: frame?.parent ? frame.frameTreeNodeId : 0,
      ...(item.parentId !== undefined && { parentMenuItemId: item.parentId }),
      ...(params.frameURL && { frameUrl: params.frameURL }), ...(params.linkURL && { linkUrl: params.linkURL }),
      ...(params.srcURL && { srcUrl: params.srcURL }), ...(params.selectionText && { selectionText: params.selectionText }),
      ...(['image', 'audio', 'video'].includes(params.mediaType) && { mediaType: params.mediaType }),
      ...((item.type === 'checkbox' || item.type === 'radio') && { checked: item.checked, wasChecked }),
    }
    this.host.grantGesture(id)
    if (this.host.grantActiveTab && params.pageURL === tab.getURL()) this.host.grantActiveTab(id, tab)
    this.host.emit(id, 'contextMenus.onClicked', info, this.host.tabInfo(id, tab))
  }

  revoke(id: string) {
    this.menus.get(id)?.clear()
    this.menus.delete(id)
  }
}
