// SPDX-License-Identifier: MPL-2.0
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { startTransition, useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'

export function resolvePrototypeRoute(path: string) {
  const view = path === '/agent' ? 'agent' : path === '/plugins' ? 'plugins' : path === '/settings' ? 'settings' : path === '/files' ? 'files' : path === '/diff' ? 'diff' : 'chat'
  return { view, app: path.startsWith('/apps/'), help: path === '/help' } as const
}

export function PrototypeNavigationSync() {
  const uiText = usePrototypeText()
  const location = useLocation()
  const navigate = useNavigate()
  const actions = useHbsSessionActions()
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const restoring = useRef<string | null>(null)
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const { view, app, help } = resolvePrototypeRoute(location.pathname)
  const standalone = app || help
  useEffect(() => {
    if (location.pathname !== '/') return
    const state: unknown = location.state
    if (!state || typeof state !== 'object' || !('hbsSessionId' in state)) return
    const sessionId = state.hbsSessionId
    if (sessionId !== null && typeof sessionId !== 'string' || useWorkbenchStore.getState().currentSessionId === sessionId) return
    let cancelled = false
    restoring.current = location.key
    const restore = sessionId === null ? actionsRef.current.beginDraft() : actionsRef.current.activate({ sessionId })
    void restore.then((result) => {
      if (!cancelled && !result.ok && result.error.code !== 'cancelled') useWorkbenchStore.getState().addToast({ type: 'error', message: result.error.message })
    }).catch((error) => {
      if (!cancelled) useWorkbenchStore.getState().addToast({ type: 'error', message: error instanceof Error ? error.message : uiText("无法恢复此导航记录中的会话。") })
    }).finally(() => { if (restoring.current === location.key) restoring.current = null })
    return () => { cancelled = true; if (restoring.current === location.key) restoring.current = null }
  }, [location.key, location.pathname, location.state])
  useEffect(() => {
    if (location.pathname !== '/' || currentSessionId === null || restoring.current) return
    const state: unknown = location.state
    if (state && typeof state === 'object' && 'hbsSessionId' in state && state.hbsSessionId !== null) return
    navigate('/', { replace: true, state: { hbsSessionId: currentSessionId } })
  }, [currentSessionId, location.pathname, location.state, navigate])
  useLayoutEffect(() => {
    if (standalone) return
    const state = useWorkbenchStore.getState()
    if (state.activeView !== view) state.setActiveView(view, { deferSessionMetadata: true })
    // Route projection is already committed. Only independent store commands need navigation.
    return useWorkbenchStore.subscribe((next, previous) => {
      if (next.activeView === previous.activeView) return
      const target = next.activeView === 'files' || next.activeView === 'diff' || next.activeView === 'agent' || next.activeView === 'plugins' || next.activeView === 'settings' ? `/${next.activeView}` : next.activeView === 'trash' ? '/settings?section=storage' : '/'
      if (target !== location.pathname) startTransition(() => navigate(target))
    })
  }, [standalone, location.pathname, navigate, view])
  return null
}
