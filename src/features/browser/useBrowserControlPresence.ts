// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { useWorkbenchStore } from '@/store'
import { useBrowserPageState, browserPageViews, isBrowserSessionInTree } from './browserPageState'

/** One Host projection feeds tabs and aggregate activity; ordinary calls never open a panel. */
export function useBrowserControlPresence(): boolean {
  const browser = useBrowserPageState()
  const sessionId = useWorkbenchStore(state => state.currentSessionId)
  const [coordinator, setCoordinator] = useState<typeof import('./browserPresentationState')>()
  const hasPages = Boolean(
    browser?.tabs.length
    || browser?.controlSessions?.length
    || browser?.presentations?.length
    || browser?.companion?.profiles.some(profile => profile.tabs.length > 0),
  )
  useEffect(() => {
    if (!hasPages) return
    let active = true, detach: (() => void) | undefined
    const initial = useWorkbenchStore.getState()
    void import('./browserPresentationState').then(module => {
      if (!active) return
      detach = module.observeBrowserViewChoices(initial)
      setCoordinator(module)
    }).catch(error => initial.addToast({ type: 'error', message: String(error) }))
    return () => { active = false; detach?.() }
  }, [hasPages])
  useEffect(() => { if (browser) coordinator?.synchronizeBrowserPages(browser) }, [browser, sessionId, coordinator])
  return browserPageViews(browser).some(page => isBrowserSessionInTree(page.sessionId, sessionId) && page.control && ['running', 'waiting'].includes(page.control.phase))
    || Boolean(browser?.controlSessions?.some(session => isBrowserSessionInTree(session.sessionId, sessionId) && session.connected && session.activity.status === 'running'))
}
