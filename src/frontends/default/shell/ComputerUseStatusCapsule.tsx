// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useHbsConversationActions, useHbsSessionActions } from '@hongbaoshu/frontend-api/experimental'
import type { ComputerUseControlAction, ComputerUseStatusSnapshot } from '@shared/computer-use/computerUseState'
import { controlComputerUse, useComputerUseState } from '@/features/computer-use/computerUseState'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { getStudioProjectState, resolveForegroundStudioSessionId } from '@/features/extensions/studioProjectSessionState'
import { usePrototypeUi } from './PrototypeUi'
import './ComputerUseStatusCapsule.css'

const CONTINUATION_PROMPT = '请先观察当前窗口状态并继续刚才未完成的操作。'

export function ComputerUseStatusCapsule() {
  const snapshot = useComputerUseState()
  if (!snapshot || (snapshot.status !== 'running' && snapshot.status !== 'paused')) {
    return null
  }
  return <ActiveComputerUseStatusCapsule snapshot={snapshot} />
}

export function ActiveComputerUseStatusCapsule({ snapshot }: { snapshot: ComputerUseStatusSnapshot }) {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const navigate = useNavigate()
  const location = useLocation()
  const sessionActions = useHbsSessionActions()
  const conversationActions = useHbsConversationActions()
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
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
        <rect x="2" y="4" width="20" height="14" rx="2" />
        <path d="M8 21h8M12 18v3" />
      </svg>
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
