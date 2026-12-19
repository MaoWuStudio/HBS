// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ChevronLeft, Square } from 'lucide-react'
import { defaultUrlTransform, type Components } from 'react-markdown'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import { isAgentExecutionActive, type AgentTask } from '@shared/agents/agentTasks'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { getStudioProjectState, openStudioSurface } from '@/features/extensions/studioProjectSessionState'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useConversationRunPhase } from '@/features/chat/activity/useConversationRunPhase'
import { ApprovalReviewProvider } from '@/features/chat/message-list/ApprovalReviewContext'
import { ProductActivityLogo } from '@/components/brand/ProductActivityLogo'
import { ProductLogo } from '@/components/brand/ProductLogo'
import { resolveProductLogoThemeVariant } from '@/components/brand/productLogoThemeVariant'
import { MarkdownContent } from '@/components/content/MarkdownContent'
import { openPreferredBrowserLink } from '@/features/browser/browserWorkbenchBridge'
import { useI18n } from '@/i18n/I18nProvider'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { useWorkbenchStore } from '@/store'
import { requestAgentTask, closeAgentTask } from '@/features/agent/useAgentTasks'
import {
  currentAgentTaskExecution,
  agentTaskStatusKey,
  formatFriendlyTaskModel,
  formatTaskProviderModel,
} from '@/features/agent/agentTaskPresentation'
import { BrowserActivityLinks } from '../chat/BrowserActivityLinks'
import { PrototypeMessageStream } from '../chat/PrototypeMessageStream'
import { PrototypeInterruptions } from '../chat/PrototypeInterruptions'
import { RetryReason } from '../chat/RetryReason'
import { useSessionMessageSnapshot } from '@/features/chat/history/useSessionMessageSnapshot'
import '../chat/PrototypeRunStatus.css'
import '../content/PrototypeUserBody.css'
import '../templates/ActivityTemplate.css'
import '../templates/ConversationLayout.css'
import './AgentTaskDetails.css'

const EMPTY: readonly ChatMessage[] = []
const PROMPT_COLLAPSED_LINES = 7.5
const PROMPT_COLLAPSED_FALLBACK_HEIGHT = `calc(${PROMPT_COLLAPSED_LINES} * 1.72em)`

function mergeMessages(previous: readonly ChatMessage[], incoming: readonly ChatMessage[]): ChatMessage[] {
  const byId = new Map(previous.map(message => [message.id, message]))
  for (const message of incoming) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => (
    a.historySequence !== undefined && b.historySequence !== undefined
      ? a.historySequence - b.historySequence
      : a.timestamp - b.timestamp
  ))
}

function isEmptyLiveAssistantPlaceholder(message: ChatMessage): boolean {
  if (message.role !== 'assistant' || message.isComplete !== false) return false
  if (message.content?.trim() || message.thinking?.trim()) return false
  if (message.toolCalls && message.toolCalls.length > 0) return false
  if (message.segments && message.segments.length > 0) return false
  if (message.meta?.turnError || message.meta?.providerIncomplete) return false
  return true
}

function AgentPromptCard({
  prompt,
  sessionId,
}: {
  prompt: string
  sessionId: string
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [over, setOver] = useState(() => prompt.length > 240 || prompt.split('\n').length > 6)
  const [collapsedHeight, setCollapsedHeight] = useState<number>()
  const innerRef = useRef<HTMLDivElement | null>(null)

  const sync = useCallback(() => {
    const element = innerRef.current
    if (!element || !element.isConnected) return
    if (element.scrollHeight > 0) {
      const styles = window.getComputedStyle(element)
      const lineHeight = parseFloat(styles.lineHeight) || (parseFloat(styles.fontSize) || 13) * 1.72
      const maxPx = lineHeight * PROMPT_COLLAPSED_LINES
      setCollapsedHeight(maxPx)
      setOver(element.scrollHeight > maxPx + 4)
      return
    }
    setOver(prompt.length > 240 || prompt.split('\n').length > 6)
  }, [prompt])

  useEffect(() => {
    sync()
    window.addEventListener('resize', sync)
    void document.fonts?.ready?.then?.(sync)
    const element = innerRef.current
    const observer = element && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null
    if (element) observer?.observe(element)
    return () => {
      window.removeEventListener('resize', sync)
      observer?.disconnect()
    }
  }, [sync])

  const openWeb = useCallback(async (url: string) => {
    await openPreferredBrowserLink({ url, sessionId })
  }, [sessionId])

  const components = useMemo<Components>(() => {
    const asBold: NonNullable<Components['h1']> = ({ children, node: _node, ...props }) => (
      <p {...props}><strong>{children}</strong></p>
    )
    return {
      h1: asBold,
      h2: asBold,
      h3: asBold,
      h4: asBold,
      h5: asBold,
      h6: asBold,
      table: ({ children, node: _node, ...props }) => (
        <div className="prototype-user-body__table"><table {...props}>{children}</table></div>
      ),
      img: ({ src, alt }) => {
        const url = typeof src === 'string' ? src : ''
        return (
          <a
            href={url}
            onClick={event => {
              event.preventDefault()
              if (/^https?:/iu.test(url)) void openWeb(url)
            }}
          >
            {alt || url}
          </a>
        )
      },
      a: ({ href = '', children, node: _node, ...props }) => (
        <a
          {...props}
          href={href}
          onClick={event => {
            if (/^https?:/iu.test(href)) {
              event.preventDefault()
              void openWeb(href)
            }
          }}
        >
          {children}
        </a>
      ),
    }
  }, [openWeb])

  const collapsed = over && !expanded

  return (
    <div
      className="hbs-agent-prompt-card"
      data-collapsible={over}
      data-collapsed={collapsed}
      aria-label={t('prototype.agentTask.assignment')}
    >
      <div
        className="hbs-agent-prompt-clip"
        style={{ maxHeight: collapsed ? collapsedHeight ?? PROMPT_COLLAPSED_FALLBACK_HEIGHT : 'none' }}
      >
        <div ref={innerRef} className="prototype-user-body hbs-agent-prompt-body">
          <MarkdownContent
            text={prompt}
            components={components}
            highlightCode={false}
            onRevealAnchor={() => setExpanded(true)}
          />
        </div>
      </div>
      {over && (
        <div className="hbs-agent-prompt-footer">
          <button
            type="button"
            className="prototype-user-body-toggle hbs-agent-prompt-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(current => !current)}
          >
            {t(expanded ? 'prototype.agentTask.collapsePrompt' : 'prototype.agentTask.expandPrompt')}
          </button>
        </div>
      )}
    </div>
  )
}

export function AgentTaskDetails({
  task,
  visible,
  onBack = closeAgentTask,
  workflowNode = false,
}: {
  task: AgentTask
  visible: boolean
  onBack?: () => void
  workflowNode?: boolean
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const [messages, setMessages] = useState<readonly ChatMessage[]>(EMPTY)
  const [before, setBefore] = useState<string>()
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [now, setNow] = useState(Date.now)
  const loadingRef = useRef(false)
  const pendingRef = useRef(false)
  const generation = useRef(0)
  const loadedOlder = useRef(false)
  const refreshRequested = useRef(false)
  const execution = currentAgentTaskExecution(task)
  const active = task.executions.some(item => isAgentExecutionActive(item.status))
  const canStop = active && !task.queuePaused
  const canContinue = Boolean(task.queuePaused) || (
    !active
    && !workflowNode
    && (
      execution?.status === 'cancelled'
      || execution?.status === 'interrupted'
      || execution?.status === 'failed'
    )
  )
  const { messages: live, history } = useSessionMessageSnapshot(task.childSessionId, visible)
  const historyRevision = history?.historyRevision
  const parentTitle = useWorkbenchStore(state => selectSessionById(state, task.rootSessionId)?.title)
  const availableModels = useWorkbenchStore(state => state.availableModels)

  const load = useCallback(async (olderThan?: string): Promise<void> => {
    if (loadingRef.current) {
      if (!olderThan) refreshRequested.current = true
      return
    }
    const ticket = ++generation.current
    loadingRef.current = true
    setLoading(true)
    try {
      const response = await requestAgentTask({
        type: 'detail',
        sessionId: task.rootSessionId,
        taskId: task.id,
        ...(olderThan ? { beforeMessageId: olderThan } : {}),
      })
      if (generation.current !== ticket) return
      if (!response.ok || !response.detail) throw new Error(response.ok ? 'agent_task_detail_missing' : response.error)
      setMessages(current => mergeMessages(current, response.detail!.messages))
      if (olderThan || !loadedOlder.current) {
        setBefore(response.detail.beforeMessageId)
        setHasMore(response.detail.hasMore)
      }
      if (olderThan) loadedOlder.current = true
      setError('')
    } catch (failure) {
      if (generation.current === ticket) setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      if (generation.current === ticket) {
        loadingRef.current = false
        setLoading(false)
        if (refreshRequested.current) {
          refreshRequested.current = false
          void load()
        }
      }
    }
  }, [task.id, task.rootSessionId])

  useEffect(() => {
    if (visible) void load()
  }, [visible, task.revision, historyRevision, load])

  useEffect(() => {
    if (!visible || !active) return
    // Live text already arrives through the stream bridge. Durable boundaries
    // above refresh immediately; the elapsed clock must not reload SQLite.
    const timer = window.setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
    const refresh = () => { if (!document.hidden) void load() }
    const recovery = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      window.clearInterval(recovery)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [visible, active, load])

  useEffect(() => () => {
    generation.current++
    loadingRef.current = false
  }, [])

  const retainedIds = useMemo(() => new Set(messages.map(message => message.id)), [messages])
  const displayed = useMemo(
    () => mergeMessages(messages, live.filter(message => (active && message.isComplete === false) || !retainedIds.has(message.id))),
    [messages, live, active, retainedIds],
  )

  const firstExecutionId = task.executions[0]?.id
  const initialInputMessageId = firstExecutionId ? `agent-input:${firstExecutionId}` : undefined
  const transcriptMessages = useMemo(() => {
    const trimmedPrompt = task.prompt.trim()
    return displayed.filter((message, index) => {
      if (message.role === 'user') {
        if (initialInputMessageId && message.id === initialInputMessageId) return false
        if (index === 0 && message.content.trim() === trimmedPrompt) return false
      }
      if (isEmptyLiveAssistantPlaceholder(message)) return false
      return true
    })
  }, [displayed, initialInputMessageId, task.prompt])

  const act = async () => {
    if (pendingRef.current || !execution) return
    pendingRef.current = true
    setPending(true)
    try {
      const response = await requestAgentTask(canStop
        ? { type: 'interrupt', sessionId: task.rootSessionId, taskId: task.id, executionId: execution.id }
        : { type: 'continue', sessionId: task.rootSessionId, taskId: task.id, requestId: crypto.randomUUID() })
      if (!response.ok) throw new Error(response.error)
      setError('')
      void load()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  const queued = task.executions.filter(item => item.status === 'queued').length
  const latestResult = [...task.executions].reverse().find(item => item.result !== undefined)
  const friendlyModel = formatFriendlyTaskModel(task.model, task.provider, availableModels)
  const fullModelTooltip = formatTaskProviderModel(task.provider, task.model)
  const settledStatusLabel = (!active || task.queuePaused)
    && (task.queuePaused || (execution?.status !== undefined && execution.status !== 'completed'))
    ? t(agentTaskStatusKey(task))
    : null
  const hasInlineTurnError = transcriptMessages.some(message => Boolean(message.meta?.turnError))
  const failureReason = !active && execution?.status === 'failed' && execution.error && !hasInlineTurnError
    ? execution.error
    : null
  return (
    <section className="hbs-agent-detail hbs-conversation-column" aria-label={t('prototype.agentTask.title')}>
      <header className="hbs-agent-topbar">
        <button
          type="button"
          className="hbs-agent-back"
          onClick={onBack}
          aria-label={`${t('prototype.agentTask.back')} · ${task.title}`}
          data-hbs-tooltip={t('prototype.agentTask.back')}
        >
          <ChevronLeft size={15} strokeWidth={1.8} aria-hidden="true" />
          <span className="hbs-agent-topbar-title">{task.title}</span>
        </button>
        <div className="hbs-agent-topbar-actions">
          {parentTitle && (
            <span className="hbs-agent-topbar-origin" title={`${t('prototype.agentTask.parent')} ${parentTitle}`}>
              {t('prototype.agentTask.parent')} {parentTitle}
            </span>
          )}
          <button
            type="button"
            className="hbs-agent-action"
            onClick={() => {
              const studio = getStudioProjectState()
              if (studio.foregroundRouteActive && studio.activeProject?.collectionId) {
                openStudioSurface(studio.activeProject.collectionId, 'ledger', { ledgerSessionId: task.childSessionId })
                return
              }
              useWorkbenchStore.getState().openWorkbenchSurface('ledger', { sessionId: task.childSessionId })
            }}
            aria-label={uiText('查看该子智能体的上下文账本')}
            data-hbs-tooltip={uiText('上下文账本')}
          >
            <Activity size={12} strokeWidth={1.8} aria-hidden="true" />
            <span>{uiText('上下文账本')}</span>
          </button>
          {(canStop || canContinue) && (
            <button
              type="button"
              className="hbs-agent-action"
              onClick={() => { void act() }}
              disabled={pending || !execution}
              aria-label={t(canStop ? 'prototype.agentTask.stop' : 'prototype.agentTask.continue')}
              data-hbs-tooltip={t(canStop ? 'prototype.agentTask.stop' : 'prototype.agentTask.continue')}
            >
              {canStop && <Square size={10} fill="currentColor" aria-hidden="true" />}
              <span>{t(canStop ? 'prototype.agentTask.stop' : 'prototype.agentTask.continue')}</span>
            </button>
          )}
        </div>
      </header>
      <div
        className="hbs-agent-scroll"
        data-screen-label="子任务记录"
        data-workbench-scroll
        data-hbs-msgscroll="agent-task"
      >
        <div className="hbs-agent-column hbs-conversation-messages">
          {friendlyModel !== '—' && (
            <div className="hbs-agent-model-line" title={fullModelTooltip}>
              <span>{t('prototype.agentTask.modelLabel', { model: friendlyModel })}</span>
              {queued > 0 && <span> · {t('prototype.agentTask.pending', { count: queued })}</span>}
            </div>
          )}
          {task.prompt.trim() && (
            <AgentPromptCard prompt={task.prompt} sessionId={task.childSessionId} />
          )}
          <BrowserActivityLinks sessions={[task.childSessionId]} />
          <PrototypeInterruptions sessionId={task.childSessionId} visible={visible} />
          {error && (
            <div className="hbs-agent-error" role="status">
              <span>{t('prototype.agentTask.unavailable')}</span>
              <button type="button" onClick={() => { void load() }}>{t('prototype.agentTask.retryRead')}</button>
              <details>
                <summary>{t('prototype.agentTask.diagnostics')}</summary>
                <code>{error}</code>
              </details>
            </div>
          )}
          <div className="hbs-agent-transcript">
            {hasMore && (
              <button type="button" className="hbs-agent-load-more" disabled={loading} onClick={() => { void load(before) }}>
                {t('prototype.agentTask.loadMore')}
              </button>
            )}
            {transcriptMessages.length > 0 ? (
              <PrototypeMessageStream
                sessionId={task.childSessionId}
                messages={transcriptMessages}
                visible={visible}
                readOnly
                virtualizeReadOnly
                compact
                generating={active}
              />
            ) : !active && latestResult?.result ? (
              <div className="hbs-agent-result-fallback">
                <MarkdownContent
                  text={latestResult.result}
                  urlTransform={(url, key) => (key === 'src' ? resolveSafeMarkdownImageSource(url) ?? '' : defaultUrlTransform(url))}
                />
              </div>
            ) : !active && loading ? (
              <p className="hbs-agent-empty">{t('prototype.agentTask.loading')}</p>
            ) : !active && execution?.status === 'completed' ? (
              <p className="hbs-agent-empty">{t('prototype.agentTask.noActivity')}</p>
            ) : null}
          </div>
          <ApprovalReviewProvider sessionId={task.childSessionId} messages={displayed} live={visible && active}>
            <AgentRunFooter task={task} messages={displayed} running={active} visible={visible} now={now}
              settledStatusLabel={settledStatusLabel} failureReason={failureReason} />
          </ApprovalReviewProvider>
        </div>
      </div>
    </section>
  )
}

function AgentRunFooter({ task, messages, running, visible, now, settledStatusLabel, failureReason }: {
  task: AgentTask; messages: readonly ChatMessage[]; running: boolean; visible: boolean; now: number
  settledStatusLabel: string | null; failureReason: string | null
}) {
  const { t } = useI18n(), theme = useThemeOptional()
  const active = running && !task.queuePaused
  const phase = useConversationRunPhase({ sessionId: task.childSessionId, messages, running: active && visible, now, execution: currentAgentTaskExecution(task) })
  const liveStatusLabel = active ? phase.label : null
  const recovery = phase.recovery
  const logoVariant = resolveProductLogoThemeVariant(theme?.resolvedThemePreset ?? 'light')
  const logoActive = active && !phase.still
  const canAnimateLogo = typeof window !== 'undefined' && typeof window.matchMedia === 'function'

  return (
    <div
      className="prototype-run-status hbs-agent-run-status"
      data-hbs-run-status={task.childSessionId}
      data-active={active && !task.queuePaused}
    >
      {canAnimateLogo ? (
        <ProductActivityLogo
          key={task.childSessionId}
          active={logoActive}
          size={20}
          variant={logoVariant}
          decorative
          replayLabel={t('prototype.chat.activityLogoReplay')}
        />
      ) : (
        <ProductLogo size={20} variant={logoVariant} decorative />
      )}
      <div className="prototype-run-details hbs-agent-live-status">
        {liveStatusLabel && <span role="status">{liveStatusLabel}</span>}
        {settledStatusLabel && <span>{settledStatusLabel}</span>}
        <RetryReason recovery={recovery} />
        {failureReason && (
          <details className="prototype-run-recovery">
            <summary>{t('prototype.agentTask.diagnostics')}</summary>
            <p>{failureReason}</p>
          </details>
        )}
      </div>
    </div>
  )
}
