// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { object, strings } from './browser-extension-packages'

interface Entry {
  id: string; title: string; parentId?: string; url?: string
  children?: string[]; dateAdded?: number; dateGroupModified?: number
}
interface NodeInfo extends Omit<Entry, 'children'> {
  children?: NodeInfo[]; index?: number; folderType?: string; syncing: boolean
}
interface Store { nodes: Map<string, Entry>; nextId: number }

function initial(): Store {
  const entries: Entry[] = [
    { id: '0', title: '', children: ['1', '2'] },
    { id: '1', title: '书签栏', parentId: '0', children: [] },
    { id: '2', title: '其他书签', parentId: '0', children: [] },
  ]
  return { nextId: 3, nodes: new Map(entries.map(item => [item.id, item])) }
}
function invalid(): never { throw new Error('浏览器书签数据无法读取，原文件已保留。') }

function restore(raw: Record<string, unknown>): Store {
  const { nextId, entries } = raw
  if (raw.schemaVersion !== 1 || typeof nextId !== 'number' || !Number.isSafeInteger(nextId) || nextId < 3 || !Array.isArray(entries)) invalid()
  const nodes = new Map<string, Entry>()
  for (const rawNode of entries) {
    const node = object(rawNode)
    if (typeof node.id !== 'string' || !/^(0|[1-9]\d*)$/u.test(node.id) || Number(node.id) >= nextId || nodes.has(node.id)
      || typeof node.title !== 'string' || node.id !== '0' && typeof node.parentId !== 'string'
      || node.id === '0' && node.parentId !== undefined
      || node.url === undefined && !Array.isArray(node.children)
      || node.url !== undefined && (typeof node.url !== 'string' || node.children !== undefined || !URL.canParse(node.url))) invalid()
    if (node.children) strings(node.children)
    nodes.set(node.id, node as unknown as Entry)
  }
  if (nodes.get('0')?.children?.join(',') !== '1,2' || !nodes.get('1')?.children || !nodes.get('2')?.children) invalid()
  const visited = new Set<string>()
  const pending = ['0']
  while (pending.length) {
    const id = pending.pop()!
    if (visited.has(id)) invalid()
    visited.add(id)
    for (const child of nodes.get(id)?.children ?? []) {
      if (nodes.get(child)?.parentId !== id) invalid()
      pending.push(child)
    }
  }
  if (visited.size !== nodes.size) invalid()
  return { nodes, nextId }
}

function urlValue(raw: unknown) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw new Error('Invalid bookmark URL.')
  return new URL(raw).href
}
function insertionIndex(value: unknown, length: number) {
  if (value === undefined) return length
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > length) throw new Error('Invalid bookmark index.')
  return value
}

/** The embedded browser has one local bookmark tree per profile. It never
 * imports the user's external browser profile or an extension's private data. */
export class BrowserExtensionBookmarks {
  private current?: Store
  constructor(private readonly filename: string, private readonly notify: (event: string, ...args: unknown[]) => void) {}

  private read() {
    if (this.current) return this.current
    const doc = readConfigDocument(this.filename)
    return this.current = doc.status === 'absent' ? initial() : doc.status === 'valid' ? restore(doc.parsed) : invalid()
  }
  private commit(store: Store, event: string, ...args: unknown[]) {
    fs.mkdirSync(path.dirname(this.filename), { recursive: true })
    writeConfigDocumentAtomically({ configPath: this.filename, backupPath: this.filename + '.bak',
      contents: JSON.stringify({ schemaVersion: 1, nextId: store.nextId, entries: [...store.nodes.values()] }) })
    this.current = store
    this.notify('bookmarks.' + event, ...args)
  }
  request(method: string, args: unknown[]) {
    const write = ['create', 'move', 'update', 'remove', 'removeTree'].includes(method)
    const store = write ? structuredClone(this.read()) : this.read()
    const nodes = store.nodes
    const get = (id: unknown) => {
      const node = typeof id === 'string' && nodes.get(id)
      if (!node) throw new Error('No bookmark with this id.')
      return node
    }
    const nodeInfo = (node: Entry, subtree = false, index?: number): NodeInfo => {
      const { children, ...info } = node
      const folderType = node.id === '1' ? 'bookmarks-bar' : node.id === '2' ? 'other' : undefined
      return { ...info, syncing: false, ...(folderType && { folderType }),
        ...(node.parentId && { index: index ?? get(node.parentId).children!.indexOf(node.id) }),
        ...(subtree && children && { children: children.map((id, i) => nodeInfo(get(id), true, i)) }) }
    }
    const [first, second] = args
    if (method === 'getTree') return [nodeInfo(get('0'), true)]
    if (method === 'getSubTree') return [nodeInfo(get(first), true)]
    if (method === 'get') return (Array.isArray(first) ? first : [first]).map(id => nodeInfo(get(id)))
    if (method === 'getChildren') return (get(first).children ?? []).map((id, i) => nodeInfo(get(id), false, i))
    if (method === 'getRecent') {
      if (typeof first !== 'number' || !Number.isSafeInteger(first) || first <= 0) throw new Error('Invalid bookmark count.')
      return [...nodes.values()].filter(item => item.url).sort((a, b) => (b.dateAdded ?? 0) - (a.dateAdded ?? 0) || Number(b.id) - Number(a.id))
        .slice(0, first).map(item => nodeInfo(item))
    }
    if (method === 'search') {
      const { query = '', title, url } = typeof first === 'string' ? { query: first, title: undefined, url: undefined } : object(first)
      if (typeof query !== 'string' || title !== undefined && typeof title !== 'string' || url !== undefined && typeof url !== 'string') throw new Error('Invalid bookmark search.')
      const terms = query.toLowerCase().match(/"[^"]*"|[^\s"]+/gu)?.map(term => term.replaceAll('"', '')) ?? []
      return [...nodes.values()].filter(item => item.parentId && item.parentId !== '0' && (title === undefined || title === item.title)
        && (url === undefined || url === item.url) && terms.every(term => (item.title + ' ' + (item.url ?? '')).toLowerCase().includes(term)))
        .map(item => nodeInfo(item))
    }
    if (!write) throw new Error('Invalid bookmark operation.')
    const folder = (id: unknown) => {
      const node = get(id)
      if (id === '0' || !node.children) throw new Error('Invalid bookmark parent.')
      return node as Entry & { children: string[] }
    }
    const now = Date.now()
    if (method === 'create') {
      const { parentId = '2', index, title = '', url } = object(first)
      if (typeof title !== 'string') throw new Error('Invalid bookmark title.')
      const parent = folder(parentId)
      const node: Entry = { id: String(store.nextId++), title, parentId: parent.id, dateAdded: now,
        ...(url == null ? { children: [], dateGroupModified: now } : { url: urlValue(url) }) }
      parent.children.splice(insertionIndex(index, parent.children.length), 0, node.id)
      parent.dateGroupModified = now
      nodes.set(node.id, node)
      const info = nodeInfo(node)
      this.commit(store, 'onCreated', node.id, info)
      return info
    }
    const node = get(first)
    if (!node.parentId || node.parentId === '0') throw new Error('Cannot modify a permanent bookmark folder.')
    const parent = folder(node.parentId), oldIndex = parent.children.indexOf(node.id)
    if (method === 'update') {
      const { title, url } = object(second)
      if (title !== undefined && typeof title !== 'string' || url !== undefined && node.children) throw new Error('Invalid bookmark update.')
      if (title !== undefined) node.title = title
      if (url !== undefined) node.url = urlValue(url)
      this.commit(store, 'onChanged', node.id, { title: node.title, ...(node.url && { url: node.url }) })
      return nodeInfo(node)
    }
    if (method === 'move') {
      const { parentId = parent.id, index } = object(second)
      const target = folder(parentId)
      for (let cursor: Entry | undefined = target; cursor; cursor = cursor.parentId ? get(cursor.parentId) : undefined) {
        if (cursor === node) throw new Error('Cannot move a folder into itself.')
      }
      let position = insertionIndex(index, target.children.length)
      if (parent === target && position > oldIndex) position--
      parent.children.splice(oldIndex, 1)
      target.children.splice(position, 0, node.id)
      node.parentId = target.id
      parent.dateGroupModified = target.dateGroupModified = now
      if (target !== parent || position !== oldIndex) this.commit(store, 'onMoved', node.id,
        { oldParentId: parent.id, oldIndex, parentId: target.id, index: position })
      return nodeInfo(node)
    }
    if (method === 'remove' && node.children?.length) throw new Error('Bookmark folder is not empty.')
    const removed = nodeInfo(node, true)
    const pending = [node]
    while (pending.length) {
      const entry = pending.pop()!
      for (const id of entry.children ?? []) pending.push(get(id))
      nodes.delete(entry.id)
    }
    parent.children.splice(oldIndex, 1)
    parent.dateGroupModified = now
    this.commit(store, 'onRemoved', node.id, { parentId: parent.id, index: oldIndex, node: removed })
    return undefined
  }
}
