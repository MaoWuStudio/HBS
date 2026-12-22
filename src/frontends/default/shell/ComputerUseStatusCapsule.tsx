// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsConversationActions, useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import type { ComputerUseControlAction, ComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import { controlComputerUse, useComputerUseState } from '@/features/computer-use/computerUseState'
import { GroundcrawlIcon } from '@/features/computer-use/GroundcrawlIcon'
import { useHostLiveDynamicIsland, useInPageLiveWatch } from '@/features/voice/liveVoiceController'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { getStudioProjectState, resolveForegroundStudioSessionId } from '@/features/extensions/studioProjectSessionState'
import { usePrototypeUi } from './PrototypeUi'
import './ComputerUseStatusCapsule.css'

const CONTINUATION_PROMPT = '请先观察当前窗口状态并继续刚才未完成的操作。'

function useSendDesktopContinuationTurn() {
  const ui = usePrototypeUi()
  const navigate = useNavigate()
  const location = useLocation()
  const sessionActions = useHbsSessionActions()
  const conversationActions = useHbsConversationActions()
  return useCallback(async (targetSessionId: string) => {
    const currentSessionId = useWorkbenchStore.getState().currentSessionId
    const studio = getStudioProjectState()
    const inForegroundStudio = Boolean(
      studio.activeProject
      && studio.foregroundRouteActive
      && studio.dockOpen
      && resolveForegroundStudioSessionId(useWorkbenchStore.getState().sessions, studio) === targetSessionId,
    )
    if (!inForegroundStudio) {
      if (currentSessionId !== targetSessionId) {
        const activated = await sessionActions.activate({ sessionId: targetSessionId })
        if (!activated.ok) {
          if (activated.error.code !== 'cancelled') {
            ui.notify(activated.error.message, 'error')
          }
          return
        }
      }
      if (location.pathname !== '/') {
        navigate('/')
      }
    }
    const sent = await conversationActions.send({
      target: { kind: 'session', sessionId: targetSessionId },
      text: CONTINUATION_PROMPT,
    })
    if (!sent.ok) {
      ui.notify(sent.error.message, 'error')
    }
  }, [conversationActions, location.pathname, navigate, sessionActions, ui])
}

export function ComputerUseStatusCapsule() {
  const snapshot = useComputerUseState()
  const uiText = usePrototypeText()
  const navigate = useNavigate()
  const sendContinuation = useSendDesktopContinuationTurn()

  useEffect(() => {
    const off = window.workbench?.onLiveIslandCommand?.((action) => {
      if (action.type === 'open-route' && action.route.startsWith('/')) {
        navigate(action.route)
      } else if (action.type === 'continue-desktop-session' && action.sessionId) {
        void sendContinuation(action.sessionId)
      }
    })
    return () => { off?.() }
  }, [navigate, sendContinuation])

  const cameras = snapshot?.cameras ?? []
  const watch = useInPageLiveWatch()
  const handledByHostIsland = useHostLiveDynamicIsland()
  const hasDesktop = Boolean(snapshot && snapshot.status !== 'idle' && !handledByHostIsland)
  if (!watch && !hasDesktop && cameras.length === 0) return null
  return (
    <div className="hbs-cu-capsule-dock" data-hbs-window-drag="false">
      {watch && (
        <div className="hbs-cu-capsule" role="group" aria-label={uiText('实时盯屏')} data-status="running">
          <span className="hbs-cu-capsule__indicator" aria-hidden="true" />
          <span className="hbs-cu-capsule__summary">
            <span className="hbs-cu-capsule__target">{uiText('盯屏中')} · {watch.targetTitle}</span>
          </span>
          <div className="hbs-cu-capsule__actions">
            <button className="hbs-cu-capsule__btn hbs-cu-capsule__btn--stop" type="button"
              onClick={() => { void window.workbench.controlLiveIsland({ type: 'stop-watch', watchId: watch.watchId }) }}>
              {uiText('停止盯屏')}
            </button>
          </div>
        </div>
      )}
      {cameras.map(({ sessionId, names, active }) => (
        <div
          key={sessionId}
          className="hbs-cu-capsule"
          role="group"
          aria-label={uiText('摄像头')}
          data-status={active ? 'camera-active' : 'camera-granted'}
          data-hbs-window-drag="false"
        >
          <span className="hbs-cu-capsule__indicator" aria-hidden="true" />
          <svg
            className="hbs-cu-capsule__icon"
            aria-hidden="true"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="2" y="6" width="14" height="12" rx="2.5" />
            <path d="M16 10.5l5-3v9l-5-3" />
          </svg>
          <span className="hbs-cu-capsule__summary">
            <span className="hbs-cu-capsule__target">
              {active ? `${uiText('正在使用摄像头')} · ${active}` : names.join(', ')}
            </span>
          </span>
          <div className="hbs-cu-capsule__actions">
            <button
              type="button"
              className="hbs-cu-capsule__btn hbs-cu-capsule__btn--stop"
              onClick={() => { void controlComputerUse({ action: 'revoke-camera', sessionId }) }}
            >
              {uiText('撤销摄像头授权')}
            </button>
          </div>
        </div>
      ))}
      {snapshot && hasDesktop && <ActiveComputerUseStatusCapsule snapshot={snapshot} />}
    </div>
  )
}

export function ActiveComputerUseStatusCapsule({ snapshot }: { snapshot: ComputerUseStatusSnapshot }) {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const sendContinuation = useSendDesktopContinuationTurn()
  const [busyAction, setBusyAction] = useState<ComputerUseControlAction | null>(null)

  const isPaused = snapshot.status === 'paused'
  const targetLabel = (
    snapshot.targetWindowTitle?.trim()
    || snapshot.activeStepTitle?.trim()
    || uiText('桌面窗口')
  )
  const targetSessionId = snapshot.rootSessionId ?? snapshot.sessionId

  const handlePauseOrResume = async () => {
    if (busyAction) return
    const action: ComputerUseControlAction = isPaused ? 'resume' : 'pause'
    setBusyAction(action)
    try {
      const result = await controlComputerUse({
        action,
        sessionId: targetSessionId,
      })
      if (action === 'resume' && result?.requiresContinuationTurn && targetSessionId) {
        await sendContinuation(targetSessionId)
      }
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStop = async () => {
    if (busyAction) return
    setBusyAction('stop')
    try {
      await controlComputerUse({
        action: 'stop',
        sessionId: targetSessionId,
      })
    } catch (error) {
      ui.notify(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const controlsDisabled = busyAction !== null || undefined

  return (
    <div
      className="hbs-cu-capsule"
      role="group"
      aria-label={uiText('桌面操控')}
      data-status={snapshot.status}
      data-hbs-window-drag="false"
    >
      <span className="hbs-cu-capsule__indicator" aria-hidden="true" />
      <GroundcrawlIcon className="hbs-cu-capsule__icon" />
      <span className="hbs-cu-capsule__summary">
        <span className="hbs-cu-capsule__state">
          {isPaused ? uiText('桌面操控已暂停') : uiText('操控中')}
        </span>
        <span className="hbs-cu-capsule__sep" aria-hidden="true">·</span>
        <span className="hbs-cu-capsule__target">{targetLabel}</span>
      </span>
      <div className="hbs-cu-capsule__actions">
        <button
          type="button"
          className={`hbs-cu-capsule__btn${isPaused ? ' hbs-cu-capsule__btn--resume' : ''}`}
          aria-label={isPaused ? uiText('继续桌面操控') : uiText('暂停桌面操控')}
          aria-disabled={controlsDisabled}
          onClick={() => { void handlePauseOrResume() }}
        >
          {isPaused ? uiText('继续') : uiText('暂停')}
        </button>
        <button
          type="button"
          className="hbs-cu-capsule__btn hbs-cu-capsule__btn--stop"
          aria-label={uiText('结束操控桌面')}
          aria-disabled={controlsDisabled}
          onClick={() => { void handleStop() }}
        >
          {uiText('结束操控')}
        </button>
      </div>
    </div>
  )
}
