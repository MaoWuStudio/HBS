// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { MessageCircle } from 'lucide-react'
import { useWorkbenchStore } from '@/store'
import { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { normalizeProviderTurnOutcome } from '@shared/providers/providerActivity'
import { useIsSessionInLiveVoice } from '@/features/voice/liveVoiceController'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ChatTurnControlSnapshot } from '@shared/chat/chatTurnControl'
import './SessionActivityIndicator.css'

type Activity = 'idle' | 'working' | 'tools' | 'waiting' | 'voice' | 'completed' | 'error'
type TurnActivity = Pick<ChatTurnControlSnapshot, 'active' | 'revision' | 'waitingForTools'> & {
  readonly completed?: boolean
}
const EMPTY_MESSAGES: ChatMessage[] = []
const LABELS: Record<Activity, string> = {
  idle: '当前无运行任务', working: '正在生成', tools: '正在使用工具',
  waiting: '等待回答或批准', voice: '正在实时语音通话', completed: '已完成，待查看', error: '本轮未完成',
}

function isAbortedPauseReason(reason: ChatTurnControlSnapshot['pausedReason']): boolean {
  return reason === 'user_stopped' || reason === 'send_failed' || reason === 'restarted'
}

/** One event subscription for the sidebar; never probes every historical session. */
export function useSidebarTurnActivity() {
  const connected = useWorkbenchStore(state => state.connectionStatus === 'connected')
  const sessions = useWorkbenchStore(state => state.sessions)
  const [turns, setTurns] = useState<Record<string, TurnActivity>>({})
  useEffect(() => {
    setTurns({})
    if (!connected) return
    const release = window.workbench?.onChatTurnControlChanged?.(next => {
      setTurns(current => {
        const previous = current[next.sessionId]
        if (previous && previous.revision > next.revision) return current
        const { active, revision, waitingForTools } = next
        const aborted = isAbortedPauseReason(next.pausedReason)
        const isBackground = useWorkbenchStore.getState().currentSessionId !== next.sessionId
        const completed = active || aborted
          ? false
          : previous?.active
            ? isBackground
            : Boolean(previous?.completed && isBackground)
        return { ...current, [next.sessionId]: { active, revision, waitingForTools, completed } }
      })
    })
    const unsubscribeStore = useWorkbenchStore.subscribe((state, prevState) => {
      if (state.connectionStatus !== 'connected') return
      const activeId = state.currentSessionId
      if (activeId && activeId !== prevState.currentSessionId) {
        setTurns(current => {
          const entry = current[activeId]
          if (!entry?.completed) return current
          return { ...current, [activeId]: { ...entry, completed: false } }
        })
      }
      if (state.messagesBySession !== prevState.messagesBySession) {
        const completedIds: string[] = []
        const clearedIds: string[] = []
        for (const id of Object.keys(state.messagesBySession)) {
          const nextMessages = state.messagesBySession[id]
          const prevMessages = prevState.messagesBySession[id]
          if (nextMessages === prevMessages || id === activeId) continue
          const prevActivity = cachedBackgroundActivity(prevMessages ?? EMPTY_MESSAGES, undefined)
          const nextActivity = cachedBackgroundActivity(nextMessages ?? EMPTY_MESSAGES, undefined)
          if ((prevActivity === 'working' || prevActivity === 'tools') && nextActivity === 'idle') {
            completedIds.push(id)
          } else if (nextActivity !== 'idle' || nextMessages?.at(-1)?.role === 'user') {
            clearedIds.push(id)
          }
        }
        if (completedIds.length > 0 || clearedIds.length > 0) {
          setTurns(current => {
            let next: Record<string, TurnActivity> | null = null
            for (const id of completedIds) {
              const entry = (next ?? current)[id]
              if (!entry?.completed) {
                next ??= { ...current }
                next[id] = {
                  active: entry?.active ?? false,
                  revision: entry?.revision ?? -1,
                  waitingForTools: entry?.waitingForTools,
                  completed: true,
                }
              }
            }
            for (const id of clearedIds) {
              const entry = (next ?? current)[id]
              if (entry?.completed) {
                next ??= { ...current }
                next[id] = { ...entry, completed: false }
              }
            }
            return next ?? current
          })
        }
      }
    })
    return () => {
      release?.()
      unsubscribeStore()
    }
  }, [connected])
  useEffect(() => {
    const ids = new Set(sessions.map(session => session.id))
    setTurns(current => Object.keys(current).some(id => !ids.has(id))
      ? Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))) : current)
  }, [sessions])
  return turns
}

function messageActivity(messages: ChatMessage[], active: boolean | undefined): Activity {
  // Only the latest user turn can color the row; old tool failures are history.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') break
    if (message.role !== 'assistant') continue
    if (active !== false && isAssistantActivityInFlight(message)) {
      return message.toolCalls?.some(tool => tool.status === 'running' || tool.status === 'pending') ? 'tools' : 'working'
    }
    if (active) return 'working'
    const error = message.meta?.turnError
    if (error && typeof error === 'object' && 'source' in error && error.source === 'bridge'
      && 'message' in error && typeof error.message === 'string' && error.message.trim()
      && 'code' in error && typeof error.code === 'string' && error.code.trim()
      && 'occurredAt' in error && typeof error.occurredAt === 'number' && Number.isFinite(error.occurredAt)) return 'error'
    if (normalizeProviderTurnOutcome(message.meta?.turnOutcome)) return 'error'
    // A completed assistant response supersedes earlier activity in this turn.
    if (message.isComplete) return 'idle'
  }
  return active ? 'working' : 'idle'
}

const backgroundActivity = new WeakMap<ChatMessage[], { active: boolean | undefined; value: Activity }>()
function cachedBackgroundActivity(messages: ChatMessage[], active: boolean | undefined) {
  const cached = backgroundActivity.get(messages)
  if (cached && cached.active === active) return cached.value
  const value = messageActivity(messages, active)
  backgroundActivity.set(messages, { active, value })
  return value
}

export function SessionActivityIndicator({
  sessionId,
  turn,
  pinned = false,
}: {
  sessionId: string
  turn?: TurnActivity
  pinned?: boolean
}) {
  const uiText = usePrototypeText()
  const interruptions = useSessionConversationInterruptions(sessionId)
  const inLiveVoice = useIsSessionInLiveVoice(sessionId)
  const waiting = Boolean(interruptions.approvals.current || interruptions.clarifications.current)
  const isCurrentSession = useWorkbenchStore(state => state.currentSessionId === sessionId)
  const activity = useWorkbenchStore(state => {
    const active = state.connectionStatus === 'connected' ? turn?.active : false
    return sessionId === state.currentSessionId ? messageActivity(state.messages, active)
      : cachedBackgroundActivity(state.messagesBySession[sessionId] ?? EMPTY_MESSAGES, active)
  })
  const status: Activity = waiting ? 'waiting'
    : inLiveVoice ? 'voice'
    : turn?.active ? (turn.waitingForTools?.length ? 'tools' : activity === 'tools' ? 'tools' : 'working')
    : activity !== 'idle' ? activity
    : turn?.completed && !isCurrentSession ? 'completed'
    : 'idle'
  const visible = status !== 'idle' || pinned
  const label = uiText(LABELS[status])
  return (
    <span
      className="hbs-session-activity"
      data-session-activity={status}
      data-pinned={pinned || undefined}
      data-empty={!visible || undefined}
      role={visible ? 'img' : undefined}
      aria-hidden={!visible || undefined}
      aria-label={visible ? label : undefined}
      title={visible ? label : undefined}
    >
      {pinned ? (
        <MessageCircle aria-hidden="true" />
      ) : visible ? (
        <span className="hbs-session-light" aria-hidden="true" />
      ) : null}
    </span>
  )
}
