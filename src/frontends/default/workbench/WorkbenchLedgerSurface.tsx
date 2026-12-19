// SPDX-License-Identifier: MPL-2.0
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultUrlTransform } from 'react-markdown'
import { resolveSafeMarkdownImageSource } from '@/features/chat/attachments/markdownImageSource'
import { createPortal } from 'react-dom'
import { Check, ChevronDown } from 'lucide-react'
import type { AgentTask } from '@shared/agents/agentTasks'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'
import type { PromptModuleSourceScope } from '@shared/assets/promptModuleSource'
import type { RuntimeContextOriginalRequest } from '@shared/runtime/runtimeContextOriginal'
import type { BackendType } from '@/app/workbenchStoreTypes'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { agentTaskStatusKey } from '@/features/agent/agentTaskPresentation'
import { readFullPromptModuleSource } from '@/features/agent/readPromptModuleSource'
import { requestAgentTask, useAgentTasks } from '@/features/agent/useAgentTasks'
import { readFullRuntimeContextOriginal } from '@/features/chat/context/readRuntimeContextOriginal'
import { useWorkbenchStore, resolveSelectedModelOption } from '@/store'
import { readSessionContextDrawerRuntimeLedger } from '@/features/chat/context/runtimeContextLedgerRead'
import { describeManualContextCompactionResult, runManualContextCompaction } from '@/features/chat/context/manualContextCompaction'
import { openHandoffDialog } from '@/features/chat/context/handoffDialog'
import { loadRendererMessagePageCoalesced } from '@/features/sessions/sessionMessagePageRequests'
import { useI18n } from '@/i18n/I18nProvider'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { WorkbenchSurfaceTemplate, type WorkbenchSurfaceTemplateValues } from '../templates/WorkbenchSurfaceTemplate'
import { ConfigurationTemplate } from '../templates/ConfigurationTemplate'
import { PrototypeMessageStream } from '../chat/PrototypeMessageStream'
import { PrototypeCodeBlock } from '../content/PrototypeCodeBlock'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { localizeTool } from '@shared/tools/toolUserPresentation'
import { useWorkspaceCollections } from '../shell/WorkspaceCollections'
import { computeAuthoritativeLedgerBreakdown, formatLedgerTokens } from './contextLedgerAccounting'

const LazyMarkdownContent = lazy(() =>
  import('@/components/content/MarkdownContent').then(module => ({
    default: module.MarkdownContent,
  })),
)

const EMPTY_MESSAGES: ChatMessage[] = []
const tokens = (value: number) => value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/u, '')}k` : String(Math.round(value))
type Original = { kind: 'history' } | { kind: 'text'; title: string; titleLabel?: '当前压缩摘要原文'; suffix?: '当前模块原文' | '历史结果预览' | '最近请求的工具定义原文' | '工具返回原文'; text: string; language?: string; loading?: boolean; error?: string }

interface LedgerTargetOption {
  readonly id: string | null
  readonly selectValue: string | null
  readonly kind: 'primary' | 'side' | 'subagent'
  readonly kindLabel: string
  readonly title: string
  readonly statusLabel?: string
  readonly task?: AgentTask
}

export interface WorkbenchLedgerSurfaceProps {
  sessionId: string | null
  visible: boolean
  /** Primary conversation of this dock (Main Chat `currentSessionId`, or Studio `studioSessionId`). */
  primarySessionId?: string | null
  /** Optional distinct side session currently open in the dock. */
  sideSessionId?: string | null
  /** Controlled callback when switching context target (`null` = auto-follow primary session). */
  onSelectSessionId?: (sessionId: string | null) => void
  /** Display badge for the primary conversation (defaults to '主会话'). */
  primaryKindLabel?: string
}

export function WorkbenchLedgerSurface({
  sessionId: requestedSessionId,
  visible,
  primarySessionId,
  sideSessionId,
  onSelectSessionId,
  primaryKindLabel,
}: WorkbenchLedgerSurfaceProps) {
  const { t } = useI18n()
  const { openMemory } = useWorkspaceCollections()
  const uiText = usePrototypeText()
  const currentSessionId = useWorkbenchStore((state) => state.currentSessionId)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const backend = useWorkbenchStore((state) => state.selectedBackendType)
  const models = useWorkbenchStore((state) => state.availableModels)
  const reasoning = useWorkbenchStore((state) => state.thinkingTier)
  const chatPlanPanelOpen = useWorkbenchStore((state) => state.chatPlanPanelOpen)

  const effectivePrimaryId = primarySessionId !== undefined ? primarySessionId : requestedSessionId
  const effectiveSideId = sideSessionId && sideSessionId !== effectivePrimaryId ? sideSessionId : null

  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null)
  const [targetMenuOpen, setTargetMenuOpen] = useState(false)
  useEffect(() => {
    setLocalSelectedId(null)
    setTargetMenuOpen(false)
  }, [effectivePrimaryId])

  const primaryTasksView = useAgentTasks(effectivePrimaryId, visible && Boolean(effectivePrimaryId))
  const sideTasksView = useAgentTasks(effectiveSideId, visible && Boolean(effectiveSideId))

  const subagentTasks = useMemo(() => {
    const seen = new Set<string>()
    const list: AgentTask[] = []
    for (const task of [...primaryTasksView.tasks, ...sideTasksView.tasks]) {
      if (!task.childSessionId || seen.has(task.childSessionId)) continue
      seen.add(task.childSessionId)
      list.push(task)
    }
    return list
  }, [primaryTasksView.tasks, sideTasksView.tasks])

  const primarySession = useWorkbenchStore(state => selectSessionById(state, effectivePrimaryId) ?? null)
  const sideSession = useWorkbenchStore(state => selectSessionById(state, effectiveSideId) ?? null)

  const targets = useMemo<readonly LedgerTargetOption[]>(() => {
    const list: LedgerTargetOption[] = []
    if (effectivePrimaryId) {
      list.push({
        id: effectivePrimaryId,
        selectValue: null,
        kind: 'primary',
        kindLabel: primaryKindLabel ?? uiText('主会话'),
        title: primarySession?.title || uiText('新对话'),
      })
    }
    if (effectiveSideId) {
      list.push({
        id: effectiveSideId,
        selectValue: effectiveSideId,
        kind: 'side',
        kindLabel: uiText('侧边会话'),
        title: sideSession?.title || uiText('新对话'),
      })
    }
    for (const task of subagentTasks) {
      list.push({
        id: task.childSessionId,
        selectValue: task.childSessionId,
        kind: 'subagent',
        kindLabel: uiText('子智能体'),
        title: task.title || uiText('子智能体'),
        statusLabel: t(agentTaskStatusKey(task)),
        task,
      })
    }
    return list
  }, [effectivePrimaryId, effectiveSideId, primaryKindLabel, primarySession?.title, sideSession?.title, subagentTasks, t, uiText])

  const desiredSessionId = onSelectSessionId ? requestedSessionId : (localSelectedId ?? requestedSessionId)
  const hasDesiredSession = useWorkbenchStore(state => Boolean(selectSessionById(state, desiredSessionId)))
  const waitingForSubagentTasks = Boolean(
    effectivePrimaryId
    && desiredSessionId
    && desiredSessionId !== effectivePrimaryId
    && desiredSessionId !== effectiveSideId
    && !hasDesiredSession
    && (!primaryTasksView.available || primaryTasksView.loading),
  )

  const activeTarget = useMemo<LedgerTargetOption | null>(() => {
    if (desiredSessionId) {
      const exact = targets.find((item) => item.id === desiredSessionId)
      if (exact) return exact
      if (waitingForSubagentTasks) {
        return {
          id: desiredSessionId,
          selectValue: desiredSessionId,
          kind: 'subagent',
          kindLabel: uiText('子智能体'),
          title: uiText('子智能体'),
        }
      }
    }
    return targets[0] ?? null
  }, [desiredSessionId, targets, uiText, waitingForSubagentTasks])

  const sessionId = activeTarget?.id ?? effectivePrimaryId ?? null
  const session = useWorkbenchStore(state => selectSessionById(state, sessionId))
  const storeMessages = useWorkbenchStore((state) => (
    sessionId
      ? sessionId === state.currentSessionId
        ? state.messages
        : state.messagesBySession[sessionId] ?? EMPTY_MESSAGES
      : EMPTY_MESSAGES
  ))
  const history = useWorkbenchStore((state) => (sessionId ? state.messageHistoryBySession[sessionId] : undefined))

  const [hydrated, setHydrated] = useState<{ sessionId: string; messages: readonly ChatMessage[]; hasMore: boolean } | null>(null)
  const [ledger, setLedger] = useState<RuntimeContextLedger | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [opened, setOpened] = useState<Record<string, boolean>>({ history: true })
  const [original, setOriginal] = useState<Original | null>(null)
  const originalRequest = useRef(0)
  const epoch = useRef(0)
  const owner = useRef(sessionId)
  owner.current = sessionId

  const messages = storeMessages.length > 0
    ? storeMessages
    : hydrated?.sessionId === sessionId
      ? hydrated.messages
      : EMPTY_MESSAGES
  const visibleHistoryComplete = storeMessages.length > 0
    ? history?.hasMore === false
    : hydrated?.sessionId === sessionId
      ? !hydrated.hasMore
      : history?.hasMore === false

  const lastMessage = messages.at(-1)
  const refresh = useCallback(async () => {
    if (!sessionId || !window.workbench?.getRuntimeContextLedger) { setLedger(null); return }
    const request = ++epoch.current
    setLoading(true); setError(null)
    try {
      const next = await readSessionContextDrawerRuntimeLedger({ sessionId, detailLevel: 'full', readLedger: window.workbench.getRuntimeContextLedger })
      if (request === epoch.current && owner.current === sessionId) setLedger(next)
    } catch (failure) { if (request === epoch.current && owner.current === sessionId) setError(String(failure)) }
    finally { if (request === epoch.current) setLoading(false) }
  }, [sessionId])

  useEffect(() => {
    setLedger(null)
    setOriginal(null)
    setHydrated(null)
    return () => { epoch.current += 1 }
  }, [sessionId])

  useEffect(() => { if (visible) void refresh() }, [visible, refresh, messages.length, lastMessage?.isComplete])

  const activeTaskId = activeTarget?.task?.id
  const activeTaskRootId = activeTarget?.task?.rootSessionId
  useEffect(() => {
    if (!visible || !sessionId || sessionId === currentSessionId || storeMessages.length > 0) return
    let cancelled = false
    if (activeTaskId && activeTaskRootId) {
      void requestAgentTask({ type: 'detail', sessionId: activeTaskRootId, taskId: activeTaskId })
        .then((response) => {
          if (cancelled || !response.ok || !response.detail) return
          setHydrated({
            sessionId,
            messages: response.detail.messages,
            hasMore: Boolean(response.detail.hasMore),
          })
        })
        .catch(() => undefined)
      return () => { cancelled = true }
    }
    if (typeof window.workbench?.loadMessagePage === 'function') {
      void loadRendererMessagePageCoalesced(window.workbench, { sessionId, limit: 100 })
        .then((page) => {
          if (cancelled) return
          setHydrated({
            sessionId,
            messages: page.messages,
            hasMore: Boolean(page.hasMore),
          })
        })
        .catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [activeTaskId, activeTaskRootId, currentSessionId, sessionId, storeMessages.length, visible])

  useNativeSurfaceOverlay(visible && Boolean(original))

  const preferredModel = activeTarget?.task?.model
    || (typeof session?.metadata?.preferredModelId === 'string' ? session.metadata.preferredModelId : undefined)
    || session?.model
    || ledger?.route.model
    || selectedModel
  const effectiveBackend = (session?.backendType ?? (ledger?.route.backendType as BackendType | null | undefined) ?? backend) as BackendType
  const model = resolveSelectedModelOption(models, preferredModel, effectiveBackend)
  const effectivePlanMode = typeof session?.metadata?.planMode === 'boolean'
    ? session.metadata.planMode
    : (sessionId === currentSessionId ? chatPlanPanelOpen : false)
  const breakdown = useMemo(() => computeAuthoritativeLedgerBreakdown({
    messages,
    visibleHistoryComplete,
    ledger,
    session,
    model,
    preferredModel,
    effectiveBackend,
    thinkingTier: reasoning,
    planMode: effectivePlanMode,
    label: uiText('上下文占用'),
  }), [effectiveBackend, effectivePlanMode, ledger, messages, model, preferredModel, reasoning, session, uiText, visibleHistoryComplete])

  const displaySystemPromptTokens = breakdown.systemPromptTokens
  const displayVisibleMessageTokens = breakdown.conversationTokens
  const displayTotalTokens = breakdown.displayTotalTokens
  const capacity = breakdown.capacity
  const triggerRatio = breakdown.triggerRatio
  const readPrompt = async (block: NonNullable<typeof ledger>['prompt']['blocks'][number]) => {
    const request = ++originalRequest.current
    setOriginal({ kind: 'text', title: block.title, suffix: '当前模块原文', text: '', loading: true })
    try {
      const source = await readFullPromptModuleSource({ id: block.id, scope: ['builtin', 'system', 'profile', 'workspace'].includes(block.scope) ? block.scope as PromptModuleSourceScope : undefined, workspacePath: ledger?.workspace.path, sessionId })
      if (request === originalRequest.current && owner.current === sessionId) setOriginal({ kind: 'text', title: source.name, suffix: '当前模块原文', text: source.content })
    } catch (failure) { if (request === originalRequest.current && owner.current === sessionId) setOriginal({ kind: 'text', title: block.title, text: '', error: String(failure) }) }
  }
  const readRuntimeOriginal = async (input: RuntimeContextOriginalRequest, title: string) => {
    const request = ++originalRequest.current
    setOriginal({ kind: 'text', title, text: '', loading: true })
    try {
      const source = await readFullRuntimeContextOriginal(input)
      if (request === originalRequest.current && owner.current === sessionId) setOriginal(source.sourceKind === 'retained-project-memory'
        ? { kind: 'text', title: `${t('projectMemory.requestSnapshot')} · ${source.title}`, text: source.content, language: source.format }
        : { kind: 'text', title: source.title, suffix: source.sourceKind === 'legacy-result-preview' ? '历史结果预览' : source.sourceKind === 'current-tool-definition' ? '最近请求的工具定义原文' : '工具返回原文', text: source.content, language: source.format })
    } catch (failure) { if (request === originalRequest.current && owner.current === sessionId) setOriginal({ kind: 'text', title, text: '', error: String(failure) }) }
  }
  const itemCount = (count: number) => count === 1 ? uiText('1 项') : uiText('{{count}} 项', { count })
  const memory = ledger?.projectMemory
  const activeDisplayTitle = activeTarget?.title || session?.title || ledger?.session.title || uiText('完整会话')
  const groups = [
    ...(memory ? [{ id: 'project-memory', name: t('projectMemory.title'), sub: `${t(memory.requestKind === 'compaction' ? 'projectMemory.compactionRequest' : 'projectMemory.answerRequest')} · ${t(`projectMemory.${memory.status}`)}`, tok: memory.estimatedTokens,
      p1: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5V16h8v-2.5A6 6 0 0 0 12 3Z', p2: '',
      kids: [
        { name: memory.relativePath, tok: tokens(memory.estimatedTokens), tag: '', peekLabel: t('projectMemory.requestSnapshot'),
          peek: memory.originalAvailable && sessionId ? () => { void readRuntimeOriginal({ kind: 'project-memory', sessionId, turnId: memory.turnId }, t('projectMemory.requestSnapshot')) } : undefined },
        { name: memory.workspacePath, tok: '—', tag: '', peekLabel: t('projectMemory.currentFile'), peek: () => {
          void openMemory({ workspacePath: memory.workspacePath, relativePath: memory.relativePath }).catch(failure => setError(String(failure)))
        } },
        ...(memory.sourceVersion ? [{ name: `${t('projectMemory.sourceVersion')} · ${memory.sourceVersion}`, tok: '—', tag: '' }] : []),
        ...(memory.reason ? [{ name: memory.reason, tok: '—', tag: '' }] : []),
      ],
    }] : []),
    { id: 'prompt', name: '系统提示与模块', sub: itemCount(ledger?.prompt.blocks.length ?? 0), tok: displaySystemPromptTokens, p1: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z', p2: 'M14 2v6h6',
      kids: ledger?.prompt.blocks.map((block) => ({ name: block.title, tok: uiText('约 {{tokens}}', { tokens: tokens(block.estimatedTokens) }), tag: '', peek: () => { void readPrompt(block) } })) ?? [] },
    { id: 'tools', name: '工具定义', sub: ledger?.tools.requestSnapshot ? `${uiText('最近一次模型请求')} · ${itemCount(ledger.tools.requestSnapshot.tools.length)}` : uiText('尚无保留的模型请求'), tok: breakdown.toolsTokens, p1: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z', p2: 'm8 13 3 3 5-5',
      kids: ledger?.tools.requestSnapshot?.tools.map(({ name, revision }) => ({ name: `${localizeTool(name, t).label} · ${name}`, tok: '—', tag: '', peek: sessionId ? () => { void readRuntimeOriginal({ kind: 'tool-definition', sessionId, name, expectedRevision: revision }, name) } : undefined })) ?? [] },
    { id: 'history', name: '会话历史', sub: (ledger?.session.messageCount ?? messages.length) === 1 ? uiText('1 条记录') : uiText('{{count}} 条记录', { count: ledger?.session.messageCount ?? messages.length }), tok: displayVisibleMessageTokens, p1: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z', p2: '',
      kids: [{ name: activeDisplayTitle, tok: formatLedgerTokens(displayVisibleMessageTokens), tag: breakdown.summaryTokens > 0 ? '已压缩' : '原文', peek: () => setOriginal({ kind: 'history' }) }] },
    { id: 'results', name: '工具结果', sub: '', tok: breakdown.toolResultTokens, p1: 'm4 17 6-6-6-6', p2: 'M12 19h8',
      kids: messages.flatMap((message) => message.toolCalls?.map((call) => ({ name: call.name, tok: '—', tag: '', peekLabel: uiText('查看原文'), peek: call.result && sessionId ? () => { void readRuntimeOriginal({ kind: 'tool-result', sessionId, messageId: message.id, toolCallId: call.id }, call.name) } : undefined })) ?? []) },
    { id: 'documents', name: '工作区资料', sub: itemCount((ledger?.documents.pinned.length ?? 0) + (ledger?.workspace.folders?.filter((f) => f.instructions.present).length ?? 0)), tok: breakdown.documentTokens + breakdown.workspaceInstructionsTokens, p1: 'M3 7h6l2-3h10v16H3Z', p2: '',
      kids: [
        ...(ledger?.workspace.folders?.filter((f) => f.instructions.present).map((folder) => ({
          name: `${folder.name} · ${folder.instructions.fileName ?? 'AGENTS.md'}`,
          tok: formatLedgerTokens(folder.instructions.estimatedTokens),
          tag: '工程约定',
          peek: folder.instructions.content ? () => setOriginal({ kind: 'text', title: `${folder.name} · ${folder.instructions.fileName ?? 'AGENTS.md'}`, text: folder.instructions.content!, language: 'markdown' }) : undefined,
        })) ?? []),
        ...(ledger?.documents.pinned.map((document) => ({ name: document.path, tok: '—', tag: document.missing ? '不可用' : '原文', peek: () => { if (ledger.workspace.path) useWorkbenchStore.getState().openWorkbenchSurface('files', { path: document.path, workspacePath: ledger.workspace.path }) } })) ?? []),
      ] },
    { id: 'summary', name: '当前会话摘要', sub: '', tok: breakdown.summaryTokens, p1: 'M22 12h-4l-3 9L9 3l-3 9H2', p2: '',
      kids: [...(breakdown.activeSummaryText ? [{ name: breakdown.activeSummaryProjection === 'tool_results' ? uiText('当前工具结果摘要') : uiText('当前上下文摘要'), tok: formatLedgerTokens(breakdown.summaryTokens), tag: '原文', peek: () => setOriginal({ kind: 'text', title: '', titleLabel: '当前压缩摘要原文', text: breakdown.activeSummaryText! }) }] : [])] },
  ]
  const compact = async () => {
    if (!sessionId || busy || activeTarget?.kind === 'subagent') return
    setBusy(true); setError(null)
    try {
      const result = await runManualContextCompaction(sessionId)
      const notice = describeManualContextCompactionResult(result)
      if (notice.type !== 'success') useWorkbenchStore.getState().addToast({ type: notice.type, message: `${t(notice.messageKey, notice.values)}${notice.detail ? ` ${notice.detail}` : ''}` })
      await refresh()
    } catch (failure) { setError(String(failure)) }
    finally { setBusy(false) }
  }
  const values: WorkbenchSurfaceTemplateValues = {
    isLedger: true, ledgerHasData: Boolean(ledger), ledgerIsEmpty: !ledger && !loading && !error,
    ledgerHead: uiText('约 {{used}} / {{capacity}}', { used: formatLedgerTokens(displayTotalTokens), capacity: capacity ? formatLedgerTokens(capacity) : uiText('未知') }),
    ledgerTick: triggerRatio === undefined ? undefined : `${Math.min(100, triggerRatio * 100)}%`,
    segs: breakdown.segments.map((segment) => ({ name: segment.id === 'memory' ? t('projectMemory.title') : uiText(segment.labelKey), tok: formatLedgerTokens(segment.value), c: segment.color, w: `${segment.widthPct}%` })),
    entries: groups.map((group) => ({ name: uiText(group.name), sub: group.sub, tok: tokens(group.tok), p1: group.p1, p2: group.p2, open: Boolean(opened[group.id]), rot: opened[group.id] ? 'rotate(90deg)' : 'rotate(0deg)', toggle: () => setOpened((current) => ({ ...current, [group.id]: !current[group.id] })), kids: group.kids.map((item) => ({ ...item, tag: uiText(item.tag), tagged: Boolean(item.tag), op: item.tag === '已压缩' || item.tag === '不可用' ? 0.55 : 1, tokColor: 'var(--text-faint)' })) })),
    tidyCtx: activeTarget?.kind === 'subagent' ? undefined : () => { void compact() },
  }
  const originalTitle = !original ? '' : original.kind === 'history' ? uiText('会话原文') : original.titleLabel ? uiText(original.titleLabel) : original.suffix ? `${original.title} · ${uiText(original.suffix)}` : original.title
  const OriginalDocument = useMemo(() => function LedgerOriginalDocument() {
    const uiText = usePrototypeText()
    const [mode, setMode] = useState<'render' | 'source'>('render')
    if (!original) return null
    if (original.kind === 'history') {
      return (
        <PrototypeMessageStream
          sessionId={sessionId}
          messages={messages.length > 0 ? messages : undefined}
          visible
          readOnly
        />
      )
    }
    if (original.loading) return <div role="status">{uiText('正在读取完整原文…')}</div>
    if (original.error) return <div role="alert" style={{ color: 'var(--danger)' }}>{original.error}</div>
    const supportsMarkdown = original.language === 'markdown'
      || original.suffix === '当前模块原文'
      || original.titleLabel === '当前压缩摘要原文'
    if (!supportsMarkdown) {
      return <PrototypeCodeBlock text={original.text} language={original.language ?? 'text'} />
    }
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div role="group" aria-label={uiText('渲染')} style={{ display: 'inline-flex', alignSelf: 'flex-start', gap: 2, padding: 2, border: '1px solid var(--border-subtle)', borderRadius: 7 }}>
          <button type="button" aria-pressed={mode === 'render'} onClick={() => setMode('render')}
            style={{ height: 22, padding: '0 9px', border: 0, borderRadius: 5, fontSize: 11.5, cursor: 'pointer', background: mode === 'render' ? 'var(--selected)' : 'transparent', color: mode === 'render' ? 'var(--text-primary)' : 'var(--text-tertiary)', fontWeight: mode === 'render' ? 500 : 400 }}>
            {uiText('渲染')}
          </button>
          <button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}
            style={{ height: 22, padding: '0 9px', border: 0, borderRadius: 5, fontSize: 11.5, cursor: 'pointer', background: mode === 'source' ? 'var(--selected)' : 'transparent', color: mode === 'source' ? 'var(--text-primary)' : 'var(--text-tertiary)', fontWeight: mode === 'source' ? 500 : 400 }}>
            {uiText('原文')}
          </button>
        </div>
        {mode === 'render' ? (
          <div style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--text-primary)' }}>
            <Suspense fallback={<PrototypeCodeBlock text={original.text} language="markdown" />}>
              <LazyMarkdownContent
                text={original.text}
                filePreview
                urlTransform={(url, key) => (key === 'src' ? resolveSafeMarkdownImageSource(url) ?? '' : defaultUrlTransform(url))}
              />
            </Suspense>
          </div>
        ) : (
          <PrototypeCodeBlock text={original.text} language="markdown" />
        )}
      </div>
    )
  }, [messages, original, sessionId])

  const selectTarget = (option: LedgerTargetOption) => {
    setTargetMenuOpen(false)
    if (onSelectSessionId) {
      onSelectSessionId(option.selectValue)
    } else {
      setLocalSelectedId(option.selectValue)
    }
  }

  const canSwitchTarget = targets.length > 1
  const targetHeader = activeTarget && (
    <div
      data-ledger-target-bar
      style={{
        flex: 'none',
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        padding: '7px 14px',
        borderBottom: '1px solid var(--border-subtle)',
        background: 'var(--surface-1)',
      }}
    >
      {canSwitchTarget ? (
        <div style={{ position: 'relative', minWidth: 0, flex: 1 }}>
          <button
            type="button"
            aria-haspopup="listbox"
            aria-expanded={targetMenuOpen}
            aria-label={uiText('切换上下文账本对象')}
            onClick={() => setTargetMenuOpen((open) => !open)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              maxWidth: '100%',
              padding: '3px 8px 3px 6px',
              borderRadius: 7,
              border: '1px solid var(--border-subtle)',
              background: targetMenuOpen ? 'var(--selected)' : 'var(--surface-2)',
              color: 'var(--text-primary)',
              fontFamily: 'inherit',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            <span
              style={{
                flex: 'none',
                padding: '1px 6px',
                borderRadius: 5,
                background: 'var(--surface-1)',
                color: 'var(--text-secondary)',
                fontSize: 11,
                fontWeight: 500,
              }}
            >
              {activeTarget.kindLabel}
            </span>
            <span
              style={{
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontWeight: 500,
              }}
            >
              {activeTarget.title}
            </span>
            {activeTarget.statusLabel && (
              <span style={{ flex: 'none', fontSize: 11, color: 'var(--text-tertiary)' }}>
                · {activeTarget.statusLabel}
              </span>
            )}
            <ChevronDown size={13} style={{ flex: 'none', color: 'var(--text-tertiary)' }} aria-hidden="true" />
          </button>
          {targetMenuOpen && (
            <AnchoredPopup
              align="start"
              side="bottom"
              role="listbox"
              aria-label={uiText('上下文账本对象')}
              onDismiss={() => setTargetMenuOpen(false)}
              style={{
                minWidth: 240,
                maxWidth: 320,
                maxHeight: 280,
                overflowY: 'auto',
                padding: 4,
                borderRadius: 10,
                border: '1px solid var(--border-subtle)',
                background: 'var(--surface-elevated)',
                boxShadow: 'var(--shadow-pop)',
              }}
            >
              {targets.map((option) => {
                const selected = option.id === activeTarget.id
                return (
                  <button
                    key={`${option.kind}:${option.id ?? 'none'}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => selectTarget(option)}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 8px',
                      border: 'none',
                      borderRadius: 7,
                      background: selected ? 'var(--selected)' : 'transparent',
                      color: 'var(--text-primary)',
                      fontFamily: 'inherit',
                      fontSize: 12,
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span
                      style={{
                        flex: 'none',
                        padding: '1px 5px',
                        borderRadius: 4,
                        background: 'var(--surface-2)',
                        color: 'var(--text-secondary)',
                        fontSize: 10.5,
                        fontWeight: 500,
                      }}
                    >
                      {option.kindLabel}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        fontWeight: selected ? 500 : 400,
                      }}
                    >
                      {option.title}
                    </span>
                    {option.statusLabel && (
                      <span style={{ flex: 'none', fontSize: 10.5, color: 'var(--text-tertiary)' }}>
                        {option.statusLabel}
                      </span>
                    )}
                    {selected && <Check size={13} style={{ flex: 'none', color: 'var(--accent)' }} aria-hidden="true" />}
                  </button>
                )
              })}
            </AnchoredPopup>
          )}
        </div>
      ) : (
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            flex: 1,
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <span
            style={{
              flex: 'none',
              padding: '1px 6px',
              borderRadius: 5,
              background: 'var(--surface-2)',
              color: 'var(--text-secondary)',
              fontSize: 11,
              fontWeight: 500,
            }}
          >
            {activeTarget.kindLabel}
          </span>
          <span
            style={{
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: 'var(--text-primary)',
              fontWeight: 500,
            }}
          >
            {activeTarget.title}
          </span>
        </div>
      )}
      {sessionId && activeTarget.kind !== 'subagent' && (
        <button type="button" className="hbs-ctx-btn" onClick={() => openHandoffDialog(sessionId)}>
          {uiText('交接与压缩')}
        </button>
      )}
    </div>
  )

  const originalDialog = original && visible && createPortal(<ConfigurationTemplate values={{ v: { edShow: true, edCrumb: originalTitle, edTag: activeDisplayTitle || uiText('上下文账本'), edClose: () => { originalRequest.current += 1; setOriginal(null) }, edHasTabs: false, edShowMeta: false, edShowDoc: true, edHasFoot: true, edFootHint: original.kind === 'text' && original.loading ? uiText('正在读取完整原文…') : uiText('读取保留的原始内容'), edActs: [{ label: uiText('关闭'), fg: 'var(--text-secondary)', bg: 'transparent', bd: '1px solid var(--border-strong)', click: () => { originalRequest.current += 1; setOriginal(null) } }] } }} slots={{ EditorDocument: OriginalDocument }} />, document.body)
  return (
    <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--surface-1)' }}>
      {targetHeader}
      <div style={{ flex: 1, minHeight: 0 }}>
        <WorkbenchSurfaceTemplate
          values={values}
          slots={{
            LedgerOriginal: (
              <>
                {loading && !ledger ? <div role="status" style={{ padding: 16, color: 'var(--text-faint)' }}>{uiText('正在读取上下文…')}</div> : null}
                {error && <div role="alert" style={{ padding: 12, color: 'var(--danger)', fontSize: 12 }}>{error}<button type="button" onClick={() => { void refresh() }}>{uiText('重试')}</button></div>}
                {busy && <div role="status" style={{ padding: '6px 12px', color: 'var(--text-faint)', fontSize: 11.5 }}>{uiText('正在处理…')}</div>}
              </>
            ),
          }}
        />
      </div>
      {originalDialog}
    </div>
  )
}
