// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useReadingWidth } from '@/features/content/readingWidthPreferences'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, BookOpen, Maximize2, PanelRightOpen } from 'lucide-react'
import { SearchField } from '@/components/ui/SearchField'
import { MANUAL_HOME_PATH, resolveManualHomePath, type ManualArticle } from '@shared/links/appResources'
import { formatHongbaoshuShellAddress } from '@shared/links/codec'
import { BlockDocumentOutlineNavigator } from '@/components/content/BlockDocumentOutlineNavigator'
import { findOutlineItemByHeading, safeDecodeHeadingFragment, slugifyHeadingLookup } from '@/features/documents/documentOutlineNavigation'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { PrototypeMarkdown } from './PrototypeMarkdown'
import { dockManual, manualRoute, useManualCatalog } from './manualNavigation'
import './PrototypeHelpPage.css'

function useManualGroups() {
  const { t, locale } = useI18n()
  const { catalog, error } = useManualCatalog()
  const groups = useMemo(() => catalog?.groups.map(group => ({
    ...group,
    label: group.title === '参考' || group.title === 'Reference'
      ? t('prototype.chat.manualReference')
      : group.title === '使用帮助' || group.title === 'Getting help'
        ? t('prototype.chat.manualHelp')
        : group.title === '按需工具指南' || group.title === 'Tool guides'
          ? t('prototype.chat.manualGuides')
          : group.title === '扩展与创作指南' || group.title === 'Extension guides'
            ? (locale.toLowerCase().startsWith('zh') ? '扩展与创作指南' : 'Extension guides')
            : group.title,
  })) ?? [], [catalog, locale, t])
  return { catalog, groups, error }
}

export function ManualSidebar({ width }: { width: number }) {
  const { t, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const { catalog, groups, error } = useManualGroups()
  const homePath = catalog?.home.path ?? resolveManualHomePath(locale)
  const rawPath = params.get('path')
  const path = !rawPath || rawPath === MANUAL_HOME_PATH || rawPath === 'en-US/index.md' ? homePath : rawPath
  const needle = query.trim().toLocaleLowerCase()
  const matches = (article: ManualArticle) => [article.title, ...article.headings.map(h => h.title)].join(' ').toLocaleLowerCase().includes(needle)
  const row = (article: ManualArticle, label = article.title) => <button key={article.path} type="button" aria-current={path === article.path ? 'page' : undefined} onClick={() => navigate(manualRoute(article.path))}>{label}</button>
  const start = groups.flatMap(group => group.articles).find(article =>
    article.path === 'zh-CN/使用帮助/开始使用.md' || article.path === 'en-US/getting-started/getting-started.md',
  )
  return <aside className="hbs-manual-sidebar" style={{ width }} aria-label={t('prototype.chat.manualChapter')}>
    <SearchField type="text" aria-label={t('prototype.chat.manualFilter')} placeholder={t('prototype.chat.manualFilter')} value={query} onValueChange={setQuery} />
    {error && <p role="alert">{error}</p>}
    {catalog?.unavailablePaths?.length ? <p role="status">{t('prototype.chat.manualUnavailable', { paths: catalog.unavailablePaths.join(', ') })}</p> : null}
    {catalog && matches(catalog.home) && row(catalog.home, t('prototype.chat.manualHome'))}
    {start && matches(start) && row(start)}
    {groups.map(group => {
      const articles = group.articles.filter(article => article !== start && matches(article))
      if (!articles.length) return null
      const open = Boolean(needle) || !collapsed.has(group.title)
      return <div key={group.title}><button className="hbs-manual-group" type="button" aria-expanded={open} onClick={() => setCollapsed(previous => {
        const next = new Set(previous)
        if (next.has(group.title)) next.delete(group.title)
        else next.add(group.title)
        return next
      })}>{group.label}<span aria-hidden="true">{open ? '−' : '+'}</span></button>{open && articles.map(article => row(article))}</div>
    })}
  </aside>
}

export function PrototypeHelpPage({ returnTo = '/' }: { returnTo?: string }) {
  const { locale } = useI18n()
  const { catalog } = useManualGroups()
  const [params] = useSearchParams(), navigate = useNavigate(), location = useLocation()
  const homePath = catalog?.home.path ?? resolveManualHomePath(locale)
  const rawPath = params.get('path')
  const path = !rawPath || rawPath === MANUAL_HOME_PATH || rawPath === 'en-US/index.md' ? homePath : rawPath
  return <ManualReader path={path} anchor={safeDecodeHeadingFragment(location.hash.slice(1))}
    open={(next, heading) => navigate(manualRoute(next, heading))}
    switchView={heading => { dockManual(path, heading); navigate(returnTo) }} />
}

export function ManualPanel() {
  const { locale } = useI18n()
  const { catalog } = useManualGroups()
  const current = useWorkbenchStore(state => state.workbenchPanel.helpDocument)
  const homePath = catalog?.home.path ?? resolveManualHomePath(locale)
  const path = current?.path ?? homePath
  const navigate = useNavigate()
  return <ManualReader compact path={path} anchor={current?.anchor} open={dockManual} switchView={heading => navigate(manualRoute(path, heading))} />
}

interface ReaderProps {
  path: string
  anchor?: string
  compact?: boolean
  open: (path: string, heading?: string) => void
  switchView: (heading?: string) => void
}
function ManualReader({ path, anchor, compact, open, switchView }: ReaderProps) {
  const { t, locale } = useI18n()
  const { catalog, groups, error: catalogError } = useManualGroups()
  const [page, setPage] = useState<{ path: string; title: string; content: string }>()
  const [error, setError] = useState('')
  const [active, setActive] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const readingWidth = useReadingWidth()
  const fullWidth = useThemeOptional()?.fullWidthPage
  const articles = useMemo(() => catalog ? [catalog.home, ...groups.flatMap(group => group.articles)] : [], [catalog, groups])
  const index = articles.findIndex(article => article.path === path)
  const group = groups.find(item => item.articles.some(article => article.path === path))
  const homePath = catalog?.home.path ?? resolveManualHomePath(locale)
  const home = path === homePath || path === MANUAL_HOME_PATH || path === 'en-US/index.md'
  const currentPage = page?.path === path ? page : undefined
  const content = currentPage?.content.replace(/(?:^|\r?\n)\[(?:返回首页|Back to manual home)\]\([^)\n]+\)\s*$/u, '').trimEnd() ?? ''
  const outline = useMemo(() => {
    const headings = home ? groups.map(g => ({ level: 2, title: g.label })) : articles[index]?.headings ?? []
    return headings.map((item, n) => ({ id: String(n), label: item.title, level: item.level }))
  }, [articles, groups, home, index])
  useEffect(() => {
    let current = true
    setActive(''); setError('')
    root.current?.scrollTo?.({ top: 0 })
    void Promise.resolve().then(() => window.workbench.readManual(formatHongbaoshuShellAddress({ kind: 'help', path }), locale)).then(doc => {
      if (current) setPage({ ...doc, path })
    }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [locale, path])
  const scrollHeading = useCallback((heading: string) => {
    const target = home ? groups.find(group => group.title === heading)?.label ?? heading : heading
    const nodes = Array.from(root.current?.querySelectorAll<HTMLElement>('article h2, article h3') ?? [])
    const match = findOutlineItemByHeading(nodes.map((node, n) => ({ id: String(n), label: node.textContent ?? '', level: 2 })), target)
    if (!match) return false
    nodes[Number(match.id)].scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    setActive(match.id)
    return true
  }, [groups, home])
  useEffect(() => {
    const node = root.current
    if (!currentPage || !anchor || !node || scrollHeading(anchor)) return
    const observer = new MutationObserver(() => { if (scrollHeading(anchor)) observer.disconnect() })
    observer.observe(node, { subtree: true, childList: true })
    return () => observer.disconnect()
  }, [anchor, currentPage, scrollHeading])
  const onScroll = () => {
    const node = root.current
    if (!node) return
    const top = node.getBoundingClientRect().top + 36
    const headings = [...node.querySelectorAll('article h2, article h3')]
    let last = -1
    for (const [index, heading] of headings.entries()) {
      if (heading.getBoundingClientRect().top > top) break
      last = index
    }
    setActive(last < 0 ? '' : String(last))
  }
  const navigateHeading = useCallback((heading: string) => {
    if (heading === anchor) scrollHeading(heading)
    else open(path, heading)
  }, [anchor, open, path, scrollHeading])
  const link = useCallback((href: string) => {
    if (/^[a-z][a-z\d+.-]*:/iu.test(href)) return false
    try {
      const url = new URL(href, 'https://manual.local/' + path)
      if (url.origin !== 'https://manual.local') return false
      const next = decodeURIComponent(url.pathname.slice(1)), fragment = safeDecodeHeadingFragment(url.hash.slice(1))
      if (next === path && fragment) navigateHeading(fragment)
      else open(next, fragment)
      return true
    } catch { return false }
  }, [navigateHeading, open, path])
  const headingAnchor = useCallback((heading: string) => {
    const slug = slugifyHeadingLookup(heading)
    return <a className="hbs-manual-anchor" aria-label={heading} href={'#' + manualRoute(path, slug)} onClick={event => {
      event.preventDefault(); navigateHeading(slug)
    }} />
  }, [navigateHeading, path])
  const neighbor = (direction: -1 | 1) => {
    const article = index >= 0 ? articles[index + direction] : undefined
    if (!article) return null
    const label = t(direction < 0 ? 'prototype.chat.manualPrevious' : 'prototype.chat.manualNext')
    return <button type="button" aria-label={label + ' · ' + article.title} title={article.title} onClick={() => open(article.path)}>
      {direction < 0 ? <ArrowLeft size={16} /> : <ArrowRight size={16} />}{!compact && <span><small>{label}</small>{article.title}</span>}</button>
  }
  const viewLabel = t(compact ? 'prototype.chat.manualExpand' : 'prototype.chat.manualDock')
  const viewButton = <button type="button" aria-label={viewLabel} data-hbs-tooltip={viewLabel} onClick={() => switchView(outline.find(item => item.id === active)?.label ?? anchor)}>
    {compact ? <Maximize2 size={16} /> : <><PanelRightOpen size={16} />{viewLabel}</>}</button>
  return <section className={'hbs-manual' + (compact ? ' is-compact' : '')} aria-label={t('prototype.chat.manual')}>
    <header>{compact ? <><ThemedSelect aria-label={t('prototype.chat.manualChapter')} value={path} onChange={e => open(e.target.value)}>
      {catalog && <option value={catalog.home.path}>{t('prototype.chat.manualHome')}</option>}
      {groups.map(g => <optgroup key={g.title} label={g.label}>{g.articles.map(a => <option key={a.path} value={a.path}>{a.title}</option>)}</optgroup>)}
    </ThemedSelect>{neighbor(-1)}{neighbor(1)}</> : <nav><button onClick={() => open(homePath)}>{t('prototype.chat.manual')}</button>{group && <> › <button onClick={() => open(homePath, group.title)}>{group.label}</button> › {currentPage?.title}</>}</nav>}{viewButton}</header>
    <div className="hbs-manual-scroll" ref={root} onScroll={onScroll}><div className="hbs-manual-columns" style={{ maxWidth: fullWidth ? 'none' : readingWidth + 280 }}><article style={{ maxWidth: fullWidth ? 'none' : readingWidth }}>
      {(error || catalogError) && <p role="alert">{error || catalogError}</p>}
      {currentPage ? <PrototypeMarkdown content={home && groups.length ? content.split(/^##\s/mu)[0] : content} onNavigateLink={link} renderHeadingAnchor={headingAnchor} /> : !error && <p role="status">…</p>}
      {home && <div className="hbs-manual-cards">{groups.map(g => <section key={g.title}><BookOpen size={20} /><h2>{g.label}{headingAnchor(g.label)}</h2>{g.articles.map(a => <button key={a.path} onClick={() => open(a.path)}>{a.title}</button>)}</section>)}</div>}
      {!compact && <footer>{neighbor(-1)}{neighbor(1)}</footer>}
    </article>{!compact && outline.length > 0 && <div className="hbs-manual-outline"><BlockDocumentOutlineNavigator title={t('prototype.chat.manualOutline')} items={outline} activeId={active} onSelect={item => navigateHeading(item.label)} /></div>}</div></div>
  </section>
}
