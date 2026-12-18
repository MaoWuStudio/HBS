// SPDX-License-Identifier: MPL-2.0
export const BROWSER_SHELVES = {
  'adblock-privacy': '广告拦截与隐私',
  'userscripts-automation': '用户脚本与自动化',
  'appearance-styling': '网页深色与样式',
  'tabs-bookmarks': '标签页与书签',
  'search-tools': '搜索与工具',
  'clipping-reading': '网页剪藏与阅读',
  'ai-tools': 'AI 助手',
  'translation-productivity': '翻译与效率',
  'video-enhancements': '视频增强',
  'devtools-network': '前端与开发调试',
}

export interface BrowserCatalogEntry {
  id: string
  name: string
  summary: string
  summaryEn?: string
  icon?: string
  category: keyof typeof BROWSER_SHELVES
  featured?: boolean
  author: string
  license: string
  knownExtensionIds?: string[]
  source: { kind: 'github-release'; repository: string; assetPattern: string }
}

const validEntry = (value: unknown): value is BrowserCatalogEntry => {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  const source = entry.source as Record<string, unknown> | undefined
  return typeof entry.id === 'string' && /^[a-z0-9][a-z0-9-]*$/u.test(entry.id)
    && ['name', 'author', 'summary', 'license'].every(key => typeof entry[key] === 'string' && entry[key].trim())
    && (entry.summaryEn === undefined || typeof entry.summaryEn === 'string')
    && (entry.featured === undefined || typeof entry.featured === 'boolean')
    && typeof entry.category === 'string' && Object.hasOwn(BROWSER_SHELVES, entry.category)
    && (entry.knownExtensionIds === undefined || (Array.isArray(entry.knownExtensionIds)
      && entry.knownExtensionIds.every(id => typeof id === 'string' && /^[a-p]{32}$/u.test(id))))
    && source?.kind === 'github-release' && typeof source.repository === 'string'
    && /^[\w-]+\/[\w-][\w.-]*$/u.test(source.repository)
    && typeof source.assetPattern === 'string' && /^[\w.-]+(?:\*[\w.-]*)?\.zip$/u.test(source.assetPattern)
}

export function parseBrowserCatalog(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('schemaVersion' in raw) || raw.schemaVersion !== 1
    || !('entries' in raw) || !Array.isArray(raw.entries)) throw new Error('浏览器扩展目录格式无效。')
  const seen = new Set<string>()
  const warnings: string[] = []
  const entries: BrowserCatalogEntry[] = []
  for (const [index, entry] of raw.entries.entries()) {
    if (!validEntry(entry) || seen.has(entry.id)) {
      warnings.push('Invalid browser extension entry #' + index)
      continue
    }
    seen.add(entry.id)
    // Older catalogs can omit icons. Ignore malformed or remote artwork
    // without hiding an otherwise installable extension.
    const { icon, ...metadata } = entry
    entries.push(typeof icon === 'string' && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u.test(icon)
      ? entry : metadata)
  }
  if (!entries.length) throw new Error('浏览器扩展目录没有有效条目。')
  return { document: { schemaVersion: 1, entries }, warnings, skippedCount: warnings.length }
}
