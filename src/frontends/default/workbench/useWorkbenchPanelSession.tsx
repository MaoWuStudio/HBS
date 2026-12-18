// SPDX-License-Identifier: MPL-2.0
import { selectSessionById, selectSessionDraft } from '@/store/sessionIndexSelectors'
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import { useWorkbenchStore } from '@/store'
import { useActiveComposerDraftSessionIds } from '@/features/chat/composer/composerDraftPersistence'
import { deriveChatSessionTitle, isDraftSessionTitle, isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { getSessionParentSessionId, isUserFacingSession, sessionBelongsToWorkspace } from '@/features/sessions/sessionVisibility'
import { createSideSession, resolveSideSessionParentId } from '@/features/chat/history/sideSessionRouting'
import { startSideSessionInheritance } from '@/features/chat/history/sideSessionInheritance'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { SessionPickerTemplate } from '../templates/SessionPickerTemplate'

export function useWorkbenchPanelSession() {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const panelSessionId = useWorkbenchStore((state) => state.workbenchPanel.sessionId)
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const workspacePath = useWorkbenchStore((state) => state.currentWorkspace?.path)
  const draftSessions = useActiveComposerDraftSessionIds()
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const sessions = useWorkbenchStore(state => position ? state.sessions : null)
  const creating = useRef(false)
  const sessionId = panelSessionId ?? currentSessionId
  const isProvisionalBound = useWorkbenchStore(state => Boolean(selectSessionDraft(state, sessionId)))
  const root = useRef<HTMLDivElement>(null)
  const createSession = useCallback(async () => {
    if (creating.current) return null
    creating.current = true
    try {
      const parentSessionId = resolveSideSessionParentId(useWorkbenchStore.getState().currentSessionId)
      const created = await createSideSession(parentSessionId)
      setPosition(null); setQuery('')
      if (parentSessionId) startSideSessionInheritance({ parentSessionId, sideSessionId: created, t })
      return created
    } catch (failure) { useWorkbenchStore.getState().addToast({ type: 'error', message: failure instanceof Error ? failure.message : String(failure) }); return null }
    finally { creating.current = false }
  }, [t])
  useEffect(() => {
    if (!position) return
    const close = (event: MouseEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setPosition(null) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setPosition(null) }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [position])
  const openPicker = (event?: SyntheticEvent<HTMLElement>) => {
    const target = event?.currentTarget.closest('[role="button"]') ?? event?.currentTarget
    const rectangle = target?.getBoundingClientRect()
    setPosition({ left: Math.max(8, Math.min(rectangle?.left ?? window.innerWidth - 294, window.innerWidth - 282)), top: Math.min(rectangle ? rectangle.bottom + 6 : 80, window.innerHeight - 180) })
    setQuery('')
  }
  const prepareSessionBeforeSend = useCallback(async ({
    content,
    onSessionReady,
  }: {
    content: string
    now: number
    onSessionReady?: (readySessionId: string) => void
  }): Promise<string | null> => {
    const targetId = sessionId ?? await createSession()
    if (!targetId) return null
    const state = useWorkbenchStore.getState()
    if ((state.workbenchPanel.sessionId ?? state.currentSessionId) !== targetId) return null
    const target = selectSessionById(state, targetId) ?? null
    const owner = selectSessionDraft(state, targetId)
    if (!owner || !target) return targetId
    onSessionReady?.(targetId)
    const derivedTitle = deriveChatSessionTitle(content) ?? uiText('新对话')
    const nextTitle = isDraftSessionTitle(target.title, uiText('新对话')) ? derivedTitle : target.title
    await state.finalizeDraftSession(targetId, {
      provisionalOwnerToken: owner.ownerToken,
      title: nextTitle,
      taskDescription: content,
    })
    return targetId
  }, [createSession, sessionId, uiText])
  const available = sessions?.filter((session) => (
    isUserFacingSession(session)
    && !session.archivedAt
    && (!isUnfinalizedProvisionalDraftSession(session, uiText('新对话')) || session.id === sessionId)
    && sessionBelongsToWorkspace(session, workspacePath, currentSessionId)
    && session.id !== currentSessionId
  ))
  const rows = available?.filter((session) => !query.trim() || session.title.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  const picker = position && <div ref={root}><SessionPickerTemplate values={{
    sessPickLeft: position.left, sessPickTop: position.top, sessPickBottom: 'auto', sessPickQ: query,
    sessPickQInput: (event) => setQuery((event.currentTarget as HTMLInputElement).value), sessPickNew: () => { void createSession() }, sessPickNoHit: !rows.length,
    sessPickRows: rows.map((session) => ({ title: session.title, indent: getSessionParentSessionId(session) ? '22px' : '8px', isSide: Boolean(getSessionParentSessionId(session)), weight: session.id === sessionId ? 500 : 400, isTick: session.id === sessionId,
      click: () => {
        const prevState = useWorkbenchStore.getState()
        const outgoingId = prevState.workbenchPanel.sessionId
        prevState.setWorkbenchPanelSession(session.id)
        setPosition(null)
        if (outgoingId && outgoingId !== session.id && outgoingId !== prevState.currentSessionId && !draftSessions.has(outgoingId)) {
          const outgoing = prevState.sessions.find((entry) => entry.id === outgoingId)
          const outgoingProvisional = outgoing && isUnfinalizedProvisionalDraftSession(outgoing, uiText('新对话'))
            ? readSessionProvisionalMetadata(outgoing)
            : null
          if (outgoingProvisional && (prevState.messagesBySession[outgoingId]?.length ?? 0) === 0) {
            void prevState.abortProvisionalSession(outgoingId, outgoingProvisional.ownerToken).catch(() => undefined)
          }
        }
      },
    })),
  }} /></div>
  return { sessionId, createSession, openPicker, picker, closePicker: () => setPosition(null),
    prepareSessionBeforeSend: !sessionId || isProvisionalBound ? prepareSessionBeforeSend : undefined,
    ensureSession: async () => sessionId ?? createSession(),
    /**
     * 悬浮窗里那颗「在主区打开」：把侧边会话挪进主区。它和「放大为全页」是两件事——放大只是换个位置
     * （侧边会话和别的工作面一样走通用展开态，见 useWorkbenchPanelModel 的 zoomTab），挪进主区才切会话。
     *
     * 只有主区确实接管了，才收掉面板里的这一份：switchSession 读不回消息或元数据时返回 unavailable，
     * 被后一次切换抢掉时返回 superseded。原来不看返回值就关，于是主区没换成、面板里的那份也没了——
     * 一条正在跑的侧边会话看起来就像凭空崩掉。
     */
    openInMain: async () => {
      if (!sessionId) return
      const outcome = await useWorkbenchStore.getState().switchSession(sessionId).catch(() => 'unavailable' as const)
      if (outcome === 'superseded') return
      if (outcome !== 'activated') { useWorkbenchStore.getState().addToast({ type: 'error', message: t('sidePanel.openInMainUnavailable') }); return }
      if (useWorkbenchStore.getState().currentSessionId !== sessionId) return
      useWorkbenchStore.getState().closeWorkbenchSurface('session')
    },
  }
}
