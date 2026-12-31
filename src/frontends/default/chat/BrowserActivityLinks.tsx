// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ActivityPreview } from '@/features/chat/activity/ActivityPreview'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { browserActivityDocument, browserActivityFrame } from '@shared/browser/browserActivityFrame'
import { browserPageKey, type BrowserPageTarget } from '@shared/browser/browserPresentation'
import { browserControllerMatchesCall, browserToolAction } from '@/features/browser/browserToolPresentation'
import { browserToolTargets } from '@/features/browser/browserToolReferences'
import { browserPageViews, useBrowserPageState, type BrowserPageView } from '@/features/browser/browserPageState'
import { controlBrowserPageFromUi, isFollowingBrowser, showBrowserPage } from '@/features/browser/browserPresentationState'
import { useBrowserActivityFrame } from '@/features/browser/useBrowserActivityFrame'
import { useI18n } from '@/i18n/I18nProvider'
import { PROTOTYPE_ICONS } from '../prototypePresentation'
import './BrowserActivityLinks.css'

interface BrowserActivityProps {
  calls?: readonly ToolCall[]
  sessionId?: string
  sessions?: readonly string[]
  expanded?: boolean
  activeRun?: boolean
  scriptRunning?: boolean
}
interface PageReference {
  target: BrowserPageTarget
  page?: BrowserPageView
  call?: ToolCall
  owned?: boolean
  matchedCall?: ToolCall
  bridged?: boolean
}

function browserFailure(raw?: string) {
  if (!raw) return null
  try {
    const result: unknown = JSON.parse(raw)
    if (!result || typeof result !== 'object') return null
    const error: unknown = Reflect.get(result, 'error')
    const reason: unknown = typeof error === 'object' && error ? Reflect.get(error, 'message') : error ?? Reflect.get(result, 'message')
    return typeof reason === 'string' ? reason : null
  } catch { return raw }
}

function actionLabel(call: ToolCall | undefined, page: BrowserPageView, t: ReturnType<typeof useI18n>['t']) {
  const label = call?.arguments?.label
  if (typeof label === 'string' && label.trim()) return label.trim()
  const action = call?.arguments?.action ?? page.action ?? (call && browserToolAction(call))
  switch (typeof action === 'string' && action.replace(/^.*browser_/u, '')) {
    case 'navigate': case 'open': case 'reload': case 'back': case 'forward': return t('messageList.browser.activityOpen')
    case 'click': case 'double_click': return t('messageList.browser.activityClick')
    case 'snapshot': case 'observe': case 'inspect': return t('messageList.browser.activityInspect')
    case 'take_screenshot': case 'screenshot': return t('messageList.browser.activityCapture')
    case 'type': case 'fill': case 'fill_form': return t('messageList.browser.activityInput')
    case 'scroll': return t('messageList.browser.activityScroll')
    case 'wait_for': case 'wait': return t('messageList.browser.activityWait')
    default: return t('messageList.browser.activityRunning')
  }
}

function pageTabLabel(entry: PageReference, t: ReturnType<typeof useI18n>['t']) {
  const { page, target } = entry
  if (!page) return t('messageList.browser.activityClosed')
  if (!page.available) return t('messageList.browser.activityUnavailable')
  if (page.privatePage) return t('messageList.browser.activityPrivate')
  if (page.title) return page.title
  return target.engine === 'embedded' ? t('messageList.browser.activityEmbedded')
    : target.engine === 'headless' ? t('messageList.browser.activityHeadless')
      : page.companionBrowser === 'edge' ? 'Edge' : page.companionBrowser === 'chrome' ? 'Chrome' : target.engine
}

function BrowserActivityCard({ item, canHandoff, preview, documentKey, tabStrip }: {
  documentKey?: string
  item: PageReference
  canHandoff: boolean
  preview: ReturnType<typeof browserActivityFrame>
  tabStrip?: ReactNode
}) {
  const { t } = useI18n()
  const { page, target, call, owned } = item
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  const live = useBrowserActivityFrame(card, preview && { ...preview, target })
  const [last, setLast] = useState<{ key: string; url: string; thumbUrl?: string }>()
  useLayoutEffect(() => {
    if (live && documentKey) setLast(prev => prev?.key === documentKey && prev.url === live ? prev : { key: documentKey, url: live })
    else setLast(previous => previous?.key === documentKey ? previous : undefined)
  }, [documentKey, live])
  const control = owned && page?.available && page.control?.phase !== 'ended' ? page.control : undefined
  const phase = control?.phase
  const human = phase === 'human' || phase === 'paused'
  const failed = call?.status === 'failed'
  const compact = !phase && !failed
  const frozen = last && last.key === documentKey ? (compact ? last.thumbUrl ?? last.url : last.url) : undefined
  const image = live || (documentKey || failed || phase === 'paused' || phase === 'waiting' || !phase ? frozen : undefined)
  useEffect(() => {
    if (!compact || !last || last.thumbUrl || last.key !== documentKey) return
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = 160
      canvas.height = 96
      const scale = Math.min(canvas.width / img.width, canvas.height / img.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(img, (160 - img.width * scale) / 2, (96 - img.height * scale) / 2, img.width * scale, img.height * scale)
      const thumbUrl = canvas.toDataURL('image/webp')
      setLast(current => current === last ? { ...last, thumbUrl } : current)
    }
    img.src = last.url
    return () => { img.onload = null }
  }, [compact, documentKey, last])
  const reason = failed && page && !page.privatePage ? browserFailure(call?.result) : null
  const following = isFollowingBrowser(page?.sessionId ?? null)
  const engine = target.engine === 'embedded' ? t('messageList.browser.activityEmbedded')
    : target.engine === 'headless' ? t('messageList.browser.activityHeadless')
      : page?.companionBrowser === 'edge' ? 'Edge' : page?.companionBrowser === 'chrome' ? 'Chrome' : ''
  const title = !page ? t('messageList.browser.activityClosed') : !page.available ? t('messageList.browser.activityUnavailable')
    : page.privatePage ? t('messageList.browser.activityPrivate') : page.title
  const action = phase === 'human' ? t('messageList.action.browserHuman') : phase === 'paused' ? t('messageList.action.browserPaused')
    : phase === 'pausing' ? t('messageList.browser.activityPausing')
      : page && phase === 'running' ? actionLabel(call, page, t) : undefined

  const act = async (operation: () => Promise<unknown>) => {
    if (pending) return
    setPending(true)
    setError(null)
    try { await operation() } catch (failure) { setError(String(failure)) } finally { setPending(false) }
  }
  const show = (follow = false) => act(async () => {
    const reason = await showBrowserPage(target, { follow })
    if (reason === 'target_unavailable') throw new Error(t('messageList.browser.activityClosed'))
  })
  const change = (command: 'resume' | 'pause' | 'takeover') => { void act(() => controlBrowserPageFromUi(target, command)) }
  const heading = action || title || engine
  const detail = [engine, action && title].filter(value => value && value !== heading).join(' · ')

  const controls = Boolean(page?.available && control) && <div className="hbs-browser-card-controls hbs-activity-island">
    <button type="button" aria-pressed={following} disabled={pending} onClick={() => { void show(!following) }}>
      {t(following ? 'messageList.browser.activityUnfollow' : 'messageList.browser.activityFollow')}
    </button>
    {canHandoff && (human
      ? <button type="button" className="hbs-browser-card-resume" disabled={pending} onClick={() => change('resume')}>{t('messageList.browser.activityResume')}</button>
      : <>
        <button type="button" disabled={pending || phase === 'pausing'} onClick={() => change('pause')}>{t('messageList.browser.activityPause')}</button>
        <button type="button" disabled={pending || phase === 'pausing'} onClick={() => change('takeover')}>{t('messageList.browser.activityTakeover')}</button>
      </>)}
  </div>
  const floating = !!image && !compact && phase === 'running' && !failed
  const header = <div className="hbs-browser-card-header">
      <button type="button" className="hbs-browser-card-page" disabled={pending || !page?.available} onClick={() => { void show() }} title={title}>
        {compact && image ? <img className="hbs-browser-thumb" src={image} alt="" /> : <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          {PROTOTYPE_ICONS.web.map(path => <path key={path} d={path} />)}
        </svg>}
        <span>
          <strong>{heading}</strong>
          {detail && <small>{detail}</small>}
        </span>
      </button>
      {!floating && controls}
    </div>
  return <div ref={card} className="hbs-browser-card" data-hbs-browser-card={phase ?? 'settled'}>
    {tabStrip}
    <ActivityPreview label={heading} phase={failed ? 'failed' : compact ? 'settled' : human ? 'paused' : phase === 'waiting' ? 'waiting' : 'running'}
      header={header} compact={compact} toolbar={floating && controls}>
      {image && <button type="button" className="hbs-browser-card-preview" disabled={pending} onClick={() => { void show() }} aria-label={t('messageList.browser.activityView')}>
        <img src={image} alt="" draggable={false} />
      </button>}
    </ActivityPreview>
    {reason && <span role="status" className="hbs-browser-failure">{reason}</span>}
    {error && <span role="status" style={{ color: 'var(--danger)' }}>{error}</span>}
  </div>
}

export function BrowserActivityLinks({ calls = [], sessionId, sessions = [], expanded = true, activeRun = false, scriptRunning = false }: BrowserActivityProps) {
  const { t } = useI18n()
  const state = useBrowserPageState()
  const pages = browserPageViews(state)
  const [matchedTurns, setMatchedTurns] = useState<readonly string[]>([])
  const [selectedTab, setSelectedTab] = useState<{ autoKey: string; manualKey: string } | null>(null)
  const references = new Map<string, PageReference>()
  for (const call of calls) for (const target of browserToolTargets(call)) references.set(browserPageKey(target), { target, call })
  const newlyMatchedTurns: string[] = []
  for (const page of pages) {
    const key = browserPageKey(page.target), owner = page.control?.owner
    const turnKey = owner ? `${owner.sessionId}:${owner.turnId}` : undefined
    const child = Boolean(owner && sessions.includes(owner.sessionId))
    const match = owner && owner.sessionId === sessionId ? calls.find(call => browserControllerMatchesCall(owner, call)) : undefined
    if (match && turnKey && !matchedTurns.includes(turnKey)) newlyMatchedTurns.push(turnKey)
    const bridged = Boolean(owner && owner.sessionId === sessionId && page.control?.phase !== 'ended'
      && (scriptRunning || (activeRun && turnKey && matchedTurns.includes(turnKey))))
    const reference = references.get(key)
    if (match || bridged || child || reference || page.sessionId && sessions.includes(page.sessionId)) {
      references.set(key, {
        target: page.target,
        page,
        call: match || reference?.call,
        owned: Boolean(match || bridged || child),
        matchedCall: match,
        bridged,
      })
    }
  }
  const newlyMatchedTurnsKey = newlyMatchedTurns.join('\0')
  useLayoutEffect(() => {
    if (!newlyMatchedTurnsKey) return
    const incoming = newlyMatchedTurnsKey.split('\0')
    setMatchedTurns(prev => {
      const additions = incoming.filter(turn => !prev.includes(turn))
      return additions.length > 0 ? [...prev, ...additions] : prev
    })
  }, [newlyMatchedTurnsKey])
  const visibleItems = [...references.values()].filter(({ page, owned }) => expanded || (Boolean(page?.available) && (Boolean(owned) || !page?.control)))
  if (visibleItems.length === 0) return null
  const visibleByKey = new Map(visibleItems.map(entry => [browserPageKey(entry.target), entry] as const))
  let autoActiveKey: string | undefined
  for (let i = visibleItems.length - 1; i >= 0; i -= 1) {
    const item = visibleItems[i]!
    const phase = item.owned && item.page?.available ? item.page.control?.phase : undefined
    if (phase === 'human' || phase === 'paused') { autoActiveKey = browserPageKey(item.target); break }
  }
  if (!autoActiveKey) {
    for (let i = visibleItems.length - 1; i >= 0; i -= 1) {
      const item = visibleItems[i]!
      const phase = item.owned && item.page?.available ? item.page.control?.phase : undefined
      if (phase === 'running' || phase === 'waiting' || phase === 'pausing') { autoActiveKey = browserPageKey(item.target); break }
    }
  }
  if (!autoActiveKey) {
    for (let i = calls.length - 1; i >= 0 && !autoActiveKey; i -= 1) {
      const targets = browserToolTargets(calls[i]!)
      for (let j = targets.length - 1; j >= 0; j -= 1) {
        const key = browserPageKey(targets[j]!)
        if (visibleByKey.has(key)) { autoActiveKey = key; break }
      }
    }
  }
  autoActiveKey ??= browserPageKey(visibleItems.at(-1)!.target)
  const activeKey = (selectedTab?.autoKey === autoActiveKey && visibleByKey.has(selectedTab.manualKey)
    ? selectedTab.manualKey
    : undefined) ?? autoActiveKey
  const activeItem = visibleByKey.get(activeKey) ?? visibleItems.at(-1)!
  const { target, page, owned, matchedCall, bridged } = activeItem
  const canHandoff = target.engine !== 'headless' || Boolean(state?.controlSessions?.some(session =>
    session.sessionId === target.sessionId && session.connectionId === target.connectionId && session.capabilities?.handoff))
  const preview = owned && (matchedCall ? matchedCall.status === 'running' : bridged || page?.control?.phase === 'running')
    ? browserActivityFrame(state, target)
    : null
  const documentKey = owned && page?.available ? browserActivityDocument(state, target)?.documentKey : undefined
  const tabStrip = visibleItems.length > 1 ? (
    <div className="hbs-browser-card-tabs" role="tablist">
      {visibleItems.map(entry => {
        const key = browserPageKey(entry.target)
        const selected = key === browserPageKey(activeItem.target)
        const activeControl = Boolean(entry.owned && entry.page?.available && entry.page.control && entry.page.control.phase !== 'ended')
        const label = pageTabLabel(entry, t)
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={selected}
            className="hbs-browser-card-tab"
            title={label}
            onClick={() => setSelectedTab({ autoKey: autoActiveKey, manualKey: key })}
          >
            {activeControl && <span className="hbs-browser-card-tab-dot" aria-hidden="true" />}
            <span>{label}</span>
          </button>
        )
      })}
    </div>
  ) : undefined
  return <div className="hbs-browser-activity">
    <BrowserActivityCard key={browserPageKey(target)} item={activeItem} canHandoff={canHandoff} preview={preview} documentKey={documentKey} tabStrip={tabStrip} />
  </div>
}
