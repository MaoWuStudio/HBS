// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BrowserAccountWorkflowProvider } from './BrowserAccountWorkflowProvider'
import { BrowserAccountWorkflowOverlay, BrowserLoginNotice } from './BrowserAccountWorkflowUi'
import { BrowserImportDialog } from './BrowserImportDialog'
import { BrowserCompanionDialog } from './BrowserCompanionDialog'
import { useBrowserAccountUi } from './BrowserAccountWorkflowContext'
import { useNavigate, type NavigateFunction } from 'react-router-dom'

function openBrowserServiceSettings(event: Event, navigate: NavigateFunction) {
  const detail = (event as CustomEvent<{ section?: string; view?: string; target?: unknown }>).detail
  if (detail?.section !== 'passwords' && detail?.section !== 'browser') return
  navigate(`/settings?section=${detail.section}${detail.view ? `&browserView=${encodeURIComponent(detail.view)}` : ''}${detail.target ? `&page=${encodeURIComponent(JSON.stringify(detail.target))}` : ''}`)
}

function NoticePortal({ sessionId }: { sessionId: string | null }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const accounts = useBrowserAccountUi(), active = Boolean(accounts?.state.logins.some(login => login.caller.rootSessionId === sessionId && login.phase !== 'approval'))
  useEffect(() => {
    if (!active) { setAnchor(null); return }
    const read = () => setAnchor([...document.querySelectorAll<HTMLElement>('[data-browser-login-session]')].find(element => element.dataset.browserLoginSession === sessionId)?.querySelector<HTMLElement>('[data-browser-login-notice]') ?? null)
    const observer = new MutationObserver(read); observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-browser-login-session'] }); read()
    return () => observer.disconnect()
  }, [sessionId, active])
  return anchor ? createPortal(<BrowserLoginNotice sessionId={sessionId} visible />, anchor) : null
}
/** Deferred Browser UI; the shell's initial bundle does not contain its data editors. */
export default function BrowserServices({ sessionId }: { sessionId: string | null }) {
  const navigate = useNavigate()
  const [importOpen, setImportOpen] = useState(false)
  const [companionOpen, setCompanionOpen] = useState(false)
  useEffect(() => {
    const owner = new AbortController()
    window.addEventListener('hbs:browser-settings-open', event => openBrowserServiceSettings(event, navigate), { signal: owner.signal })
    window.addEventListener('hbs:browser-import-open', () => setImportOpen(true), { signal: owner.signal })
    window.addEventListener('hbs:browser-companion-open', () => setCompanionOpen(true), { signal: owner.signal })
    return () => owner.abort()
  }, [navigate])
  return <BrowserAccountWorkflowProvider><BrowserAccountWorkflowOverlay sessionId={sessionId} /><NoticePortal sessionId={sessionId} />{importOpen && <BrowserImportDialog onClose={() => setImportOpen(false)} />}{companionOpen && <BrowserCompanionDialog onClose={() => setCompanionOpen(false)} />}</BrowserAccountWorkflowProvider>
}
