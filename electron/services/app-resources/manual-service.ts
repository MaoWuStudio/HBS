// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { formatHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import {
  MANUAL_HOME_PATH,
  resolveManualHomePath,
  resolveManualLocale,
  type AppResourceEntry,
  type ManualArticle,
  type ManualCatalog,
} from '@shared/links/appResources'

/** Packaged Markdown is a read-only resource tree, independent of the active workspace. */
export class ManualService {
  private catalog?: ManualCatalog
  private readonly localeCatalogs = new Map<string, ManualCatalog>()
  constructor(private readonly directory: string) {}
  private resolve(relative: string): string {
    const root = fs.realpathSync.native(this.directory)
    const file = fs.realpathSync.native(path.join(root, relative))
    const difference = path.relative(root, file)
    if (path.isAbsolute(difference) || difference === '..' || difference.startsWith(`..${path.sep}`)) throw new Error('manual_path_outside_root')
    return file
  }
  read(relative = ''): { path: string; title: string; content: string } {
    const name = relative || MANUAL_HOME_PATH
    if (path.extname(name).toLowerCase() !== '.md') throw new Error('manual_markdown_required')
    const content = fs.readFileSync(this.resolve(name), 'utf8')
    return { path: formatHongbaoshuAddress({ kind: 'help', path: name }), title: /^#\s+(.+)$/mu.exec(content)?.[1] ?? path.basename(name, '.md'), content }
  }
  list(relative = ''): AppResourceEntry[] {
    return this.walk(relative)
  }
  private walk(relative: string, onDocument?: (name: string, document: ReturnType<ManualService['read']>) => void,
    unavailablePaths?: string[]): AppResourceEntry[] {
    const root = this.resolve(relative)
    if (!fs.statSync(root).isDirectory()) {
      const document = this.read(relative)
      return [{ address: document.path, title: document.title, kind: 'file' }]
    }
    const files: AppResourceEntry[] = [], pending = [relative]
    const visited = new Set<string>()
    while (pending.length) {
      const name = pending.pop()!
      try {
        const directory = this.resolve(name)
        if (visited.has(directory)) continue
        visited.add(directory)
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const child = path.posix.join(name.replaceAll('\\', '/'), entry.name)
          try {
            const target = this.resolve(child), stat = fs.statSync(target)
            if (stat.isDirectory()) {
              files.push({ address: formatHongbaoshuAddress({ kind: 'help', path: child }), title: entry.name, kind: 'directory' })
              pending.push(child)
            } else if (stat.isFile() && child.endsWith('.md')) {
              const document = this.read(child)
              onDocument?.(child, document)
              files.push({ address: document.path, title: document.title, kind: 'file' })
            }
          } catch (error) {
            if (!unavailablePaths) throw error
            unavailablePaths.push(child)
          }
        }
      } catch (error) {
        if (!unavailablePaths || !name) throw error
        unavailablePaths.push(name)
      }
    }
    return files.sort((left, right) => left.address.localeCompare(right.address))
  }

  listCatalog(options?: {
    locale?: string
    extensionArticles?: readonly ManualArticle[]
  }): ManualCatalog {
    const extensionArticles = options?.extensionArticles ?? []
    const requestedLocale = options?.locale
    if (!requestedLocale) {
      const base = this.catalog ?? this.buildLegacyCatalog()
      if (!extensionArticles.length) return base
      return {
        ...base,
        groups: [...base.groups, { title: '扩展与创作指南', articles: extensionArticles }],
      }
    }

    const targetLocale = resolveManualLocale(requestedLocale)
    const desiredHomePath = resolveManualHomePath(targetLocale)
    let resolvedLocale: 'zh-CN' | 'en-US' = targetLocale
    let homePath = desiredHomePath
    try {
      this.resolve(desiredHomePath)
    } catch {
      resolvedLocale = 'zh-CN'
      homePath = MANUAL_HOME_PATH
    }

    let base = this.localeCatalogs.get(resolvedLocale)
    if (!base) {
      base = this.buildLocaleCatalog(resolvedLocale, homePath)
      if (!base.unavailablePaths?.length) {
        this.localeCatalogs.set(resolvedLocale, base)
      }
    }
    if (!extensionArticles.length) return base
    return {
      ...base,
      groups: [
        ...base.groups,
        {
          title: targetLocale === 'en-US' ? 'Extension guides' : '扩展与创作指南',
          articles: extensionArticles,
        },
      ],
    }
  }

  private toManualArticle(name: string, document: ReturnType<ManualService['read']>): ManualArticle {
    const headings: { level: number; title: string }[] = []
    const plain = (line: string) => line.replace(/!?\[([^\]]*)\]\([^)]+\)/gu, '$1').replace(/[`*]/gu, '').replace(/(?<!\w)_([^_]+)_(?!\w)/gu, '$1').replace(/^\s*[#>|-]+\s*/u, '').trim()
    let fence = ''
    const lines = document.content.split(/\r?\n/u)
    for (const line of lines) {
      const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
      if (marker && !fence) { fence = marker; continue }
      if (fence) { if (marker?.startsWith(fence) && line.trim() === marker) fence = ''; continue }
      const heading = /^ {0,3}(#{2,3})\s+(.+?)\s*#*$/u.exec(line)
      if (heading) headings.push({ level: heading[1].length, title: plain(heading[2]) })
    }
    return {
      path: name,
      address: document.path,
      title: document.title,
      headings,
      searchText: lines.map(plain).filter(Boolean).join(' '),
    }
  }

  private buildLegacyCatalog(): ManualCatalog {
    const articles = new Map<string, ManualArticle>()
    const unavailablePaths: string[] = []
    let index = ''
    this.walk('', (name, document) => {
      if (name === MANUAL_HOME_PATH) index = document.content
      articles.set(name, this.toManualArticle(name, document))
    }, unavailablePaths)
    const home = articles.get(MANUAL_HOME_PATH)
    if (!home) throw new Error('manual_index_missing')
    articles.delete(MANUAL_HOME_PATH)
    const groups: { title: string; articles: ManualArticle[] }[] = []
    for (const line of index.split(/\r?\n/u)) {
      const title = /^##\s+(.+)$/u.exec(line)?.[1]
      if (title) groups.push({ title: title.trim(), articles: [] })
      const link = /^\s*-\s+\[[^\]]+\]\(([^)#]+)\)/u.exec(line)?.[1]
      const group = groups.at(-1)
      if (!link || !group) continue
      const name = path.posix.join(path.posix.dirname(MANUAL_HOME_PATH), link)
      const article = articles.get(name)
      if (article) { group.articles.push(article); articles.delete(name) }
    }
    for (const article of articles.values()) {
      // Do not mix en-US articles into legacy 0-arg zh-CN catalog.
      if (article.path.startsWith('en-US/')) continue
      const title = article.path.startsWith('tool-guides/') ? '按需工具指南' : path.posix.basename(path.posix.dirname(article.path))
      let group = groups.find(entry => entry.title === title)
      if (!group) { group = { title, articles: [] }; groups.push(group) }
      group.articles.push(article)
    }
    const catalog = { home, groups, ...(unavailablePaths.length ? { unavailablePaths } : {}) }
    if (!unavailablePaths.length) this.catalog = catalog
    return catalog
  }

  private buildLocaleCatalog(locale: 'zh-CN' | 'en-US', homePath: string): ManualCatalog {
    const articles = new Map<string, ManualArticle>()
    const unavailablePaths: string[] = []
    let index = ''
    this.walk(locale, (name, document) => {
      if (name === homePath) index = document.content
      articles.set(name, this.toManualArticle(name, document))
    }, unavailablePaths)
    const home = articles.get(homePath)
    if (!home) throw new Error('manual_index_missing')
    articles.delete(homePath)
    const groups: { title: string; articles: ManualArticle[] }[] = []
    for (const line of index.split(/\r?\n/u)) {
      const title = /^##\s+(.+)$/u.exec(line)?.[1]
      if (title) groups.push({ title: title.trim(), articles: [] })
      const link = /^\s*-\s+\[[^\]]+\]\(([^)#]+)\)/u.exec(line)?.[1]
      const group = groups.at(-1)
      if (!link || !group) continue
      const name = path.posix.normalize(path.posix.join(path.posix.dirname(homePath), link))
      let article = articles.get(name)
      if (article) {
        group.articles.push(article)
        articles.delete(name)
      } else {
        // Allow cross-folder relative links referenced explicitly by index.md (e.g. ../tool-guides/*.md in en-US).
        try {
          const doc = this.read(name)
          article = this.toManualArticle(name, doc)
          group.articles.push(article)
        } catch {
          unavailablePaths.push(name)
        }
      }
    }
    for (const article of articles.values()) {
      const folder = path.posix.basename(path.posix.dirname(article.path))
      let group = groups.find(entry => entry.title === folder)
      if (!group) { group = { title: folder, articles: [] }; groups.push(group) }
      group.articles.push(article)
    }
    return { home, groups, ...(unavailablePaths.length ? { unavailablePaths } : {}) }
  }
}
