// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { BrowserHistoryEntry } from '@shared/browser/browserLibrary'
import { object } from './browser-extension-packages'

export interface ExtensionHistoryStore {
  list: () => BrowserHistoryEntry[]
  visible: (url: string) => boolean
  add: (url: string) => string
  remove: (ids: Set<string>) => void
}

function urlId(url: string) { return createHash('sha256').update(url).digest('hex') }
function item(row: BrowserHistoryEntry, visitCount: number) {
  return { id: urlId(row.url), url: row.url, title: row.title, lastVisitTime: row.visitedAt, visitCount, typedCount: 0 }
}
function range(input: Record<string, unknown>, search = false) {
  const { startTime = search ? Date.now() - 86400000 : undefined, endTime = search ? Date.now() + 1 : undefined } = input
  if (typeof startTime !== 'number' || typeof endTime !== 'number' || !Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) throw new Error('Invalid history time range.')
  return (row: BrowserHistoryEntry) => row.visitedAt >= startTime && row.visitedAt < endTime
}

/** Only projected public web visits enter extension history. Session and
 * workspace identifiers, local paths, and private form state stay in HBS. */
export class BrowserExtensionHistory {
  constructor(private readonly store: ExtensionHistoryStore, private readonly emit: (name: string, value: unknown) => void) {}
  private rows() { return this.store.list().filter(row => this.store.visible(row.url)) }
  visited(id: string) {
    const rows = this.rows(), row = rows.find(entry => entry.id === id)
    if (row) this.emit('history.onVisited', item(row, rows.filter(entry => entry.url === row.url).length))
  }
  removed(rows: BrowserHistoryEntry[], all = false) {
    const urls = [...new Set(rows.map(row => row.url).filter(url => this.store.visible(url)))]
    if (urls.length) this.emit('history.onVisitRemoved', { allHistory: all, urls: all ? [] : urls })
  }
  request(method: string, raw: unknown) {
    const input = object(raw ?? {})
    if (method === 'history.addUrl' || method === 'history.getVisits' || method === 'history.deleteUrl') {
      if (typeof input.url !== 'string' || !URL.canParse(input.url)) throw new Error('Invalid history URL.')
      const url = new URL(input.url).href
      if (!this.store.visible(url)) throw new Error('History URL unavailable.')
      if (method === 'history.addUrl') {
        this.visited(this.store.add(url))
        return
      }
      const rows = this.rows().filter(row => row.url === url)
      if (method === 'history.getVisits') return rows.map(row => ({
        id: urlId(row.url), visitId: row.id, visitTime: row.visitedAt, transition: 'link', referringVisitId: '0', isLocal: true,
      }))
      this.store.remove(new Set(rows.map(row => row.id)))
      this.removed(rows)
      return
    }
    if (method === 'history.deleteRange' || method === 'history.deleteAll') {
      const all = method === 'history.deleteAll'
      const rows = all ? this.rows() : this.rows().filter(range(input))
      this.store.remove(new Set(rows.map(row => row.id)))
      this.removed(rows, all)
      return
    }
    if (method === 'topSites.get') {
      // A site-level ranking must not expose the underlying path/query log.
      const sites = new Map<string, number>()
      for (const row of this.rows()) {
        const origin = new URL(row.url).origin
        sites.set(origin, (sites.get(origin) ?? 0) + 1)
      }
      return [...sites].filter(([, visits]) => visits > 1).sort((a, b) => b[1] - a[1]).map(([url]) => ({ url: url + '/', title: new URL(url).hostname }))
    }
    if (method !== 'history.search') throw new Error('Invalid history operation.')
    const { text, maxResults = 100 } = input
    if (typeof text !== 'string' || typeof maxResults !== 'number' || !Number.isSafeInteger(maxResults) || maxResults < 0) throw new Error('Invalid history query.')
    const within = range(input, true), terms = text.toLowerCase().split(/\s+/u)
    const counts = new Map<string, number>(), matches = new Map<string, BrowserHistoryEntry>()
    for (const row of this.rows()) {
      counts.set(row.url, (counts.get(row.url) ?? 0) + 1)
      if (!within(row) || matches.has(row.url)) continue
      const source = (row.title + ' ' + row.url).toLowerCase()
      if (terms.every(term => source.includes(term))) matches.set(row.url, row)
    }
    return [...matches.values()].slice(0, maxResults || undefined).map(row => item(row, counts.get(row.url)!))
  }
}
