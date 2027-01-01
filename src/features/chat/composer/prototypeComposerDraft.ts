// SPDX-License-Identifier: MPL-2.0
import { matchesMcpRequestLine, mcpRequestLine, type ComposerMcpTurnRequest } from '@shared/extensions/composerMcp'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { readManualContextCompactionActivity } from '../context/manualContextCompactionActivity'
import { describeManualContextCompactionResult, runManualContextCompaction } from '../context/manualContextCompaction'
import { useSessionOrchestratorState } from '../models/useOrchestratorState'
import { isAstra63, type AstraTurnOptions } from '@shared/providers/openaiAstra'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import { useComposerSessionPreset } from './useComposerSessionPreset'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useHbsFrontendClient, useHbsConversationActions, useHbsModels, useHbsModelActions } from '@hongbaoshu/frontend-api/experimental'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { sendChatMessage } from '@/app/workbenchBridge'
import { readChatModelSpeedTier } from '../models/modelSelectorPreferences'
import { CHAT_USER_TURN_DRAFT_VERSION, type ChatUserTurnDraft } from '@shared/chat/chatUserTurnDraft'
import { CHAT_USER_TURN_FILE_MAX_BYTES, CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES } from '@shared/chat/chatUserTurnAttachmentLimits'
import type { ChatQueuedMessage, ChatTurnControlRequest } from '@shared/chat/chatTurnControl'
import { useChatTurnControl } from '../turn-control/useChatTurnControl'
import type { ConversationContextMetadata } from '@shared/chat/conversationContext'
import type { ConversationContextBeforeSendInput } from '../context/conversationContext'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { insertChatSkillCommand } from '@shared/assets/chatSkillCommand'
import { leadingComposerCommand, parseComposerCommand } from '@shared/commands/composerCommandMatching'
import { isRetiredComposerCommand, localizeComposerCommands } from '@shared/commands/composerCommandCatalog'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useThemeOptional } from '@/theme/ThemeProvider'
import { RUNTIME_PROMPT_IMAGE_MAX_BYTES, RUNTIME_PROMPT_IMAGE_MAX_COUNT, RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES, RUNTIME_PROMPT_IMAGE_MEDIA_TYPES } from '@shared/runtime/context/runtimePromptImage'
import { createToolSurfaceEntryContext } from '@shared/tools/toolSurfaceScenarioActivation'
import { resolveEffectiveReasoningTier, resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import { useComposerDraftPersistence, type ComposerDraftPendingSubmission } from './composerDraftPersistence'
import {
  adoptPendingUserTurnSession,
  buildOptimisticUserTurnMessage,
  clearPendingUserTurn,
  setPendingUserTurn,
  settlePendingUserTurnOrigin,
} from './pendingUserTurnProjection'
import { cancelSideSessionInheritance } from '../history/sideSessionInheritance'
import { type ChatComposerDraft, type ComposerQuote } from '../history/useChatHistoryRewindDraft'
import { readChatMessageEdit, registerChatMessageEditComposer } from '../history/chatMessageEditing'
import { receiveComposerInsertions, type ComposerInsertion } from './composerInsertion'
import {
  readComposerDropReferences,
  readComposerHistoryImage,
  readExternalDroppedUrls,
  type ComposerDropReferenceItem,
} from './composerDropPayload'
import { applyComposerAnnotation } from './composerAnnotationDraft'
import { fitsComposerAttachmentBudget } from '../attachments/composerAttachmentBudget'
import { imagePinOwner } from '../attachments/imagePinQuotes'
import { isCanvasSelectionAttachmentId } from '@/features/image-canvas/imageCanvasState'
import {
  buildPastedTextAttachment,
  decodePastedTextAttachment,
  isPastedTextAttachment,
  spliceExpandedTextIntoDraft,
} from './composerPastedText'
import {
  reorderSubsetByIds,
  type StoredComposerClipboardBundle,
} from './composerAttachmentOperations'
import { stopBoundConversation } from '../turn-control/stopBoundConversation'
import { stopSessionConversation } from '../history/sessionConversationCommands'
import { frontendErrorTranslationKey } from '@/features/frontend-api/frontendErrorPresentation'
import { resolveLegacyCliChatBackend } from '../models/chatModelSourcePolicy'
import { createChatInputContextBudgetPreparer, prepareChatInputContextBudget } from '../context/chatInputContextBudget'
import type { ImageAnnotationTool } from '../attachments/imageAnnotationOps'

const EMPTY_MESSAGES: ChatMessage[] = []
// Streaming prose is absent from Provider history until settlement. Keep anchors,
// capability metadata and compaction segments observable during the response.
function sameStreamingCompactionFolds(previous: ChatMessage, next: ChatMessage): boolean {
  if (previous.segments === next.segments) return true
  const before = previous.segments?.filter(segment => segment.type === 'context-compaction') ?? []
  const after = next.segments?.filter(segment => segment.type === 'context-compaction') ?? []
  return before.length === after.length && before.every((segment, index) => segment.fold === after[index]?.fold)
}

function sameAccountingMetadata(before: ChatMessage['meta'], after: ChatMessage['meta']) {
  if (before === after) return true
  // Recovery and tool UI patches do not change the next provider-visible request.
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].every(key =>
    key === 'providerRecovery' || key === 'runtimeCapabilityChain' || key === 'providerActivities'
    || before?.[key] === after?.[key])
}

function createComposerAccountingHistory() {
  let previous: ChatMessage[] = EMPTY_MESSAGES
  let observed = previous
  return (next: ChatMessage[]) => {
    if (next === observed) return previous
    observed = next
    const tail = next.at(-1)
    const prior = previous.at(-1)
    if (tail?.role === 'assistant' && prior?.role === 'assistant' && !tail.isComplete && !prior.isComplete
      && tail.id === prior.id && sameAccountingMetadata(prior.meta, tail.meta) && tail.timestamp === prior.timestamp
      && tail.historySequence === prior.historySequence && tail.modelId === prior.modelId && tail.backendType === prior.backendType
      && tail.isComplete === prior.isComplete
      && sameStreamingCompactionFolds(prior, tail)
      && next.length === previous.length && next.every((message, index) => index === next.length - 1 || message === previous[index])) return previous
    previous = next
    return next
  }
}

const EMPTY_DRAFT: ChatComposerDraft = { text: '', quotes: [], expandedQuotes: {}, attachments: [] }
const IMAGE_TYPES = new Set<string>(RUNTIME_PROMPT_IMAGE_MEDIA_TYPES)
const localId = (kind: string) => `${kind}-${crypto.randomUUID()}`
function queuedUserDraft(draft: ChatComposerDraft, messageId = localId('user')): ChatUserTurnDraft {
  return { version: CHAT_USER_TURN_DRAFT_VERSION, messageId, displayContent: draft.text,
    quotes: draft.quotes.map(quote => ({ sourceRole: quote.sourceRole,
      ...(quote.media ? { media: quote.media } : {}), ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}),
      ...(quote.sourceLabel ? { sourceLabel: quote.sourceLabel } : {}), ...(quote.source ? { source: quote.source } : {}),
      ...(quote.annotation ? { annotation: quote.annotation } : {}), scope: quote.isSelection ? 'selection' : 'message', text: quote.text })),
    attachments: draft.attachments.map(attachment => ({ type: attachment.type, name: attachment.name, content: attachment.content!,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}),
      ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
      ...(attachment.annotationIds?.length ? { annotationIds: attachment.annotationIds } : {}) })),
  }
}

function bindDraftAstra(key: string, options: AstraTurnOptions, draft: ChatComposerDraft) {
  const media = options.media
  if (!media) return { key, options }
  const selected = draft.attachments[media.index]
  if (selected?.type !== 'file' || selected.name !== media.name) return
  return { key, options, mediaId: selected.id }
}

function restoreQueuedUserDraft(user: ChatUserTurnDraft): ChatComposerDraft {
  return { text: user.displayContent, expandedQuotes: {},
    quotes: (user.quotes ?? []).map(quote => ({ ...quote, id: localId('quote'), createdAt: Date.now(), isSelection: quote.scope === 'selection' })),
    attachments: (user.attachments ?? []).map(attachment => ({ ...attachment, id: localId('attachment'), mimeType: attachment.mimeType ?? '',
      annotationIds: attachment.annotationIds ? [...attachment.annotationIds] : undefined,
      size: attachment.storedFile?.byteLength ?? Math.max(0, Math.floor(attachment.content.length * 3 / 4) - (attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0)),
      ...(attachment.type === 'image' ? { preview: `data:${attachment.mimeType};base64,${attachment.content}` } : {}),
    })),
  }
}
/**
 * 「本轮已发出、活动还没出现」这个窗口的兜底上限。窗口卡住时 generating 会恒为 true，
 * 用户连发都发不出去，所以它必须有界，不能只靠下面那几个终止信号。取值要大过慢模型的
 * 首字延迟（推理模型几十秒是常态），又要短到真卡住时能自己恢复。
 */
const AWAITING_TURN_TIMEOUT_MS = 90_000

interface ComposerSend {
  originSessionId: string | null
  sessionId: string | null
  clear?: {
    revision: number
    quotes: readonly ComposerQuote[]
    attachments: readonly ChatComposerDraft['attachments'][number][]
  }
}

function sendForSession(sends: ReadonlyMap<symbol, ComposerSend>, sessionId: string | null) {
  return [...sends.values()].find(send => send.sessionId === sessionId || send.originSessionId === sessionId)
}

export interface PrototypeComposerDraftOptions {
  sessionId?: string | null
  visible?: boolean
  draftScope?: 'main' | 'side'
  generating?: boolean
  acceptInsertions?: boolean
  acceptHistoryRewind?: boolean
  planMode?: boolean
  ensureSessionBeforeSend?: (input: { content: string; now: number; onSessionReady?: (sessionId: string) => void }) => Promise<string | null> | string | null
  ensureProvisionalSession?: () => Promise<string | null> | string | null
  prepareSessionBeforeSend?: (input: { content: string; now: number; onSessionReady?: (sessionId: string) => void }) => Promise<string | null> | string | null
  getConversationContextBeforeSend?: (input: ConversationContextBeforeSendInput) => ConversationContextMetadata | null | undefined
  onMessageSubmitted?: (input: { sessionId: string; content: string }) => void
  onAttachmentInsertedOpenEditor?: (attachmentId: string, tool?: ImageAnnotationTool) => void
}

/** Existing composer data/actions, without importing or rendering the retired input UI. */
export function usePrototypeComposerDraft(options: PrototypeComposerDraftOptions = {}, modelMenuOpen = false) {
  const { visible = true, draftScope = 'main', acceptInsertions = true, planMode = false, ensureSessionBeforeSend, prepareSessionBeforeSend, getConversationContextBeforeSend, onMessageSubmitted, onAttachmentInsertedOpenEditor } = options
  const onMessageSubmittedRef = useRef(onMessageSubmitted)
  onMessageSubmittedRef.current = onMessageSubmitted
  const onAttachmentInsertedOpenEditorRef = useRef(onAttachmentInsertedOpenEditor)
  onAttachmentInsertedOpenEditorRef.current = onAttachmentInsertedOpenEditor
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const { conversation } = useHbsFrontendClient()
  const activeSessionId = useSyncExternalStore(conversation.subscribe, () => conversation.getSnapshot().sessionId)
  const activeInProgress = useSyncExternalStore(conversation.subscribe, () => conversation.getSnapshot().activity === 'in_progress')
  const conversationActions = useHbsConversationActions()
  const models = useHbsModels()
  const modelActions = useHbsModelActions()
  const sessionId = options.sessionId === undefined ? activeSessionId : options.sessionId
  const turnControl = useChatTurnControl(sessionId)
  const orchestrator = useSessionOrchestratorState(sessionId, visible)
  const editingQueueId = useRef<{ sessionId: string; id: string } | null>(null)
  const currentSession = useWorkbenchStore((state) => selectSessionById(state, sessionId) ?? null)
  const connectionStatus = useWorkbenchStore((state) => state.connectionStatus)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const selectedBackendType = useWorkbenchStore((state) => state.selectedBackendType)
  const availableModels = useWorkbenchStore((state) => state.availableModels)
  const thinkingTier = useWorkbenchStore((state) => state.thinkingTier)
  const setThinkingTier = useWorkbenchStore((state) => state.setThinkingTier)
  const addToast = useWorkbenchStore((state) => state.addToast)
  const history = useWorkbenchStore((state) => sessionId ? state.messageHistoryBySession[sessionId] : undefined)
  const selectAccountingHistory = useMemo(createComposerAccountingHistory, [sessionId])
  const accountingMessages = useWorkbenchStore(state => selectAccountingHistory(!visible || !sessionId
    ? EMPTY_MESSAGES : sessionId === state.currentSessionId ? state.messages : state.messagesBySession[sessionId] ?? EMPTY_MESSAGES))
  const readMessages = useCallback(() => {
    const state = useWorkbenchStore.getState()
    return !visible || !sessionId ? EMPTY_MESSAGES : sessionId === state.currentSessionId ? state.messages : state.messagesBySession[sessionId] ?? EMPTY_MESSAGES
  }, [sessionId, visible])
  const messages = accountingMessages
  const previousPrompts = useRef<readonly string[]>([])
  const userPrompts = useMemo(() => {
    const prompts = messages.filter(row => row.role === 'user' && row.content.trim()).map(row => row.content)
    if (prompts.length !== previousPrompts.current.length || prompts.some((text, index) => text !== previousPrompts.current[index])) previousPrompts.current = prompts
    return previousPrompts.current
  }, [messages])
  const durable = useComposerDraftPersistence(draftScope, sessionId)
  const [sends, setSends] = useState<ReadonlyMap<symbol, ComposerSend>>(() => new Map())
  const sendsRef = useRef(sends)
  const updateSend = useCallback((id: symbol, entry?: ComposerSend) => {
    const next = new Map(sendsRef.current)
    if (entry) next.set(id, entry)
    else next.delete(id)
    sendsRef.current = next
    setSends(next)
  }, [])
  const activeSend = sendForSession(sends, sessionId)
  const optimisticClear = activeSend?.clear
  const optimisticClearRef = useRef(optimisticClear)
  optimisticClearRef.current = optimisticClear
  const textRevision = useRef(0)
  const typing = useRef<{ sessionId: typeof sessionId; revision: number } | null>(null)
  const rawValue = durable.state.draft.text
  const value = optimisticClear && durable.state.textRevision === optimisticClear.revision ? '' : rawValue
  const setDraftValue = useCallback((next: string | ((current: string) => string), maskedRevision: number | null) => durable.setDraft(current => ({
    ...current,
    text: typeof next === 'function' ? next(maskedRevision !== null ? '' : current.text) : next,
  })), [durable.setDraft])
  const { extensions } = useInstalledExtensions()
  const safeMode = useThemeOptional()?.customizationSafeMode
  const commandCatalog = useMemo(() => localizeComposerCommands(t, safeMode ? [] : extensions), [t, extensions, safeMode])
  const editingReplacement = Boolean(durable.state.edit || durable.state.queueEditId
    && turnControl.snapshot?.queue.some(item => item.id === durable.state.queueEditId && item.replaces))
  const commandTyped = typing.current?.sessionId === sessionId && typing.current.revision === textRevision.current
  const parsedCommand = editingReplacement ? null : parseComposerCommand(value, commandCatalog)
  const leading = leadingComposerCommand(parsedCommand, typing.current?.sessionId !== sessionId || typing.current.revision !== textRevision.current)
  const bodyValue = leading?.body ?? value
  const goalDraft = parsedCommand?.command.id === 'goal'
  const setValue = useCallback((next: string | ((current: string) => string)) => {
    const maskedRevision = optimisticClearRef.current && durable.current().textRevision === optimisticClearRef.current.revision ? optimisticClearRef.current.revision : null
    textRevision.current += 1
    setDraftValue(next, maskedRevision)
  }, [durable.current, setDraftValue])
  const editValue = (text: string) => {
    setValue(text)
    typing.current = { sessionId, revision: textRevision.current }
  }
  const rawQuotes = durable.state.draft.quotes
  const quotes = useMemo(
    () => (optimisticClear ? rawQuotes.filter(quote => !optimisticClear.quotes.includes(quote)) : rawQuotes),
    [optimisticClear, rawQuotes],
  )
  const setQuotes = useCallback((next: ComposerQuote[] | ((current: ComposerQuote[]) => ComposerQuote[])) => durable.setDraft(current => ({ ...current, quotes: typeof next === 'function' ? next(current.quotes) : next })), [durable.setDraft])
  const quotesRef = useRef(rawQuotes)
  quotesRef.current = rawQuotes
  const rawExpandedQuotes = durable.state.draft.expandedQuotes
  const expandedQuotes = useMemo(() => {
    if (!optimisticClear?.quotes.length) return rawExpandedQuotes
    const hidden = new Set(optimisticClear.quotes.map(quote => quote.id))
    return Object.fromEntries(Object.entries(rawExpandedQuotes).filter(([id]) => !hidden.has(id)))
  }, [optimisticClear, rawExpandedQuotes])
  const setExpandedQuotes = useCallback((next: Record<string, boolean> | ((current: Record<string, boolean>) => Record<string, boolean>)) => durable.setDraft(current => ({ ...current, expandedQuotes: typeof next === 'function' ? next(current.expandedQuotes) : next })), [durable.setDraft])
  const rawAttachments = durable.state.draft.attachments
  const [invalidImage, setInvalidImage] = useState<{ id: string; message: string } | null>(null)
  const visibleAttachments = useMemo(
    () => (optimisticClear ? rawAttachments.filter(attachment => !optimisticClear.attachments.includes(attachment)) : rawAttachments),
    [optimisticClear, rawAttachments],
  )
  const attachmentActions = useMemo(() => ({
    add: (attachment: ChatComposerDraft['attachments'][number]) => durable.setDraft(current => ({ ...current, attachments: [...current.attachments, attachment] })),
    remove: (id: string) => durable.setDraft(current => ({ ...current, attachments: current.attachments.filter(attachment => attachment.id !== id) })),
    replace: (attachments: ChatComposerDraft['attachments']) => durable.setDraft(current => ({ ...current, attachments })),
    getCurrent: () => durable.current().draft.attachments,
  }), [durable.current, durable.setDraft])
  const attachments = { ...attachmentActions, attachments: visibleAttachments }
  editingQueueId.current = durable.state.queueEditId && sessionId ? { sessionId, id: durable.state.queueEditId } : null
  const [big, setBig] = useState(false)
  const [preview, setPreview] = useState(false)
  const [focused, setFocused] = useState(false)
  const sending = Boolean(activeSend)
  // 按下发送到第一条助手活动出现之间有一段空窗：主进程准入很快就返回（草稿这时已经清空、
  // 用户气泡也落了），但 conversation.activity 要等 Provider 吐出第一个 chunk、由 stream_start
  // 落下一条 in-flight 助手行之后才会翻成 in_progress。这一段里输入器必须已经是活动态。
  const [awaitedTurn, setAwaitedTurn] = useState<{ sessionId: string; messageId: string; assistantCount: number } | null>(null)
  const awaitingTurn = awaitedTurn?.sessionId === sessionId ? awaitedTurn : null
  const assistantCountRef = useRef(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const scopeRef = useRef({ sessionId, revision: 0, active: true })
  const readers = useRef(new Map<FileReader, { scope: typeof scopeRef.current; image: boolean; size: number }>())
  useLayoutEffect(() => {
    const scope = { sessionId, revision: scopeRef.current.revision + 1, active: true }
    scopeRef.current = scope
    if (sessionId) settlePendingUserTurnOrigin(draftScope, sessionId)
    return () => { scope.active = false }
  }, [draftScope, sessionId])
  useEffect(() => () => { clearPendingUserTurn(draftScope) }, [draftScope])
  useEffect(() => { setBig(false); setPreview(false); setAwaitedTurn(null) }, [sessionId])
  useEffect(() => { const pending = readers.current; return () => { for (const reader of pending.keys()) reader.abort(); pending.clear() } }, [])

  const applyDraft = useCallback((draft: ChatComposerDraft) => {
    setValue(draft.text); setQuotes(draft.quotes); setExpandedQuotes(draft.expandedQuotes); attachments.replace(draft.attachments); setPreview(false)
    if (visible) textareaRef.current?.focus()
  }, [attachments.replace, setValue, visible])
  const rewind = durable.rewind
  const messageEdit = durable.state.edit
  const acceptInsertion = useCallback((insertion: ComposerInsertion) => {
    if (insertion.kind === 'text') setValue((current) => current ? `${current}\n${insertion.text}` : insertion.text)
    else if (insertion.kind === 'skill') setValue((current) => {
      const command = parseComposerCommand(current, commandCatalog)
      return insertChatSkillCommand(leadingComposerCommand(command)?.body ?? (command?.command.id === 'skill' ? command.canonicalText : current), insertion.skillId, insertion.scope)
    })
    else if (insertion.kind === 'annotation') {
      const next = applyComposerAnnotation(quotesRef.current, attachments.getCurrent(), insertion)
      if (!next) return
      quotesRef.current = next.quotes
      setQuotes(next.quotes)
      attachments.replace(next.attachments)
      return
    }
    else if (insertion.kind === 'quote') {
      setQuotes((current) => [...current, { ...insertion.quote, id: localId('quote'), isSelection: insertion.quote.scope === 'selection', createdAt: Date.now() }])
      if (insertion.defaultText) setValue(current => current ? current : insertion.defaultText!)
    }
    else if (insertion.kind === 'canvas-selection') {
      const current = attachments.getCurrent()
      const existingById = new Map(current.map((entry) => [entry.id, entry]))
      const desiredIds = new Set(insertion.attachments.map((item) => item.canvasSelectionId))
      const removedCanvasIds = new Set(
        current
          .filter((entry) => isCanvasSelectionAttachmentId(entry.id) && !desiredIds.has(entry.id))
          .map((entry) => entry.id),
      )
      const keptNonCanvas = current.filter(
        (entry) =>
          !isCanvasSelectionAttachmentId(entry.id)
          && !entry.annotationIds?.some((annId) => {
            const owner = imagePinOwner(annId)
            return Boolean(owner && removedCanvasIds.has(owner))
          }),
      )
      const nextCanvasItems: ChatComposerDraft['attachments'][number][] = []
      let hitBudget = false
      for (const item of insertion.attachments) {
        const existing = existingById.get(item.canvasSelectionId)
        if (existing) {
          if (fitsComposerAttachmentBudget([...keptNonCanvas, ...nextCanvasItems, existing])) {
            nextCanvasItems.push(existing)
          } else {
            hitBudget = true
          }
          continue
        }
        const { canvasSelectionId, ...attachment } = item
        const mimeType = attachment.mimeType ?? ''
        const preview = attachment.type === 'image' && !attachment.preview && attachment.content
          ? `data:${mimeType || 'image/png'};base64,${attachment.content}`
          : attachment.preview
        const candidate: ChatComposerDraft['attachments'][number] = {
          ...attachment,
          id: canvasSelectionId,
          mimeType,
          ...(preview ? { preview } : {}),
          size: attachment.storedFile?.byteLength ?? (attachment.content ? Math.floor(attachment.content.length * 3 / 4) - (attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0) : 0),
        }
        if (fitsComposerAttachmentBudget([...keptNonCanvas, ...nextCanvasItems, candidate])) {
          nextCanvasItems.push(candidate)
        } else {
          hitBudget = true
        }
      }
      if (removedCanvasIds.size > 0) {
        const filteredQuotes = quotesRef.current.filter((quote) => {
          const owner = imagePinOwner(quote.annotation?.id)
          return !(owner && removedCanvasIds.has(owner))
        })
        if (filteredQuotes.length !== quotesRef.current.length) {
          quotesRef.current = filteredQuotes
          setQuotes(filteredQuotes)
        }
      }
      attachments.replace([...keptNonCanvas, ...nextCanvasItems])
      if (hitBudget && insertion.attachments.length > 0) {
        addToast({ type: 'warning', message: t('chatInput.imageBatchLimit', { name: insertion.attachments[insertion.attachments.length - 1]!.name }) })
      }
      return
    }
    else {
      const attachment = insertion.attachment
      const mimeType = attachment.mimeType ?? ''
      const preview = attachment.type === 'image' && !attachment.preview && attachment.content
        ? `data:${mimeType || 'image/png'};base64,${attachment.content}`
        : attachment.preview
      const candidate = { ...attachment, id: localId('attachment'), mimeType, ...(preview ? { preview } : {}), size: attachment.storedFile?.byteLength ?? (attachment.content ? Math.floor(attachment.content.length * 3 / 4) - (attachment.content.endsWith('==') ? 2 : attachment.content.endsWith('=') ? 1 : 0) : 0) }
      const current = attachments.getCurrent()
      const delivered = candidate.storedFile
      if (delivered?.mediaDelivery && current.some(item => !item.annotationIds?.length
        && item.storedFile?.mediaDelivery === delivered.mediaDelivery && item.storedFile?.sha256 === delivered.sha256)) return
      if (!fitsComposerAttachmentBudget([...current, candidate])) {
        const images = current.filter(item => item.type === 'image')
        const limitMessage = candidate.type === 'image'
          ? candidate.size > RUNTIME_PROMPT_IMAGE_MAX_BYTES
            ? 'chatInput.imageTooLarge' as const
            : images.length >= RUNTIME_PROMPT_IMAGE_MAX_COUNT || images.reduce((total, item) => total + item.size, candidate.size) > RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES
              ? 'chatInput.imageBatchLimit' as const
              : 'chatInput.attachmentBatchLimit' as const
          : candidate.size > CHAT_USER_TURN_FILE_MAX_BYTES
            ? 'chatInput.fileTooLarge' as const
            : 'chatInput.attachmentBatchLimit' as const
        addToast({ type: 'warning', message: t(limitMessage, { name: candidate.name }) })
        return
      }
      attachments.add(candidate)
      if (insertion.openImageEditor && candidate.type === 'image') {
        onAttachmentInsertedOpenEditorRef.current?.(candidate.id, insertion.openImageEditor.tool)
        return
      }
    }
    textareaRef.current?.focus()
  }, [addToast, attachments.add, attachments.getCurrent, attachments.replace, commandCatalog, setQuotes, setValue, t])

  useEffect(() => {
    if (!visible || !acceptInsertions) return
    const release = receiveComposerInsertions(acceptInsertion, draftScope === 'side' ? { scope: 'side', sessionId } : undefined)
    const releaseSession = draftScope === 'main' ? receiveComposerInsertions(acceptInsertion, { scope: 'main', sessionId }) : undefined
    return () => { release(); releaseSession?.() }
  }, [acceptInsertion, acceptInsertions, draftScope, sessionId, visible])

  const [astraChoice, setAstraChoice] = useState<{ key: string; options: AstraTurnOptions; mediaId?: string }>()
  const displacedAstra = useRef<{ messageId: string; key: string; options: AstraTurnOptions } | undefined>(undefined)
  const currentModel = useMemo(() => resolveSelectedModelOption(availableModels, selectedModel, selectedBackendType), [availableModels, selectedModel, selectedBackendType])
  const publicModel = models.items.find((model) => model.id === models.selectedModelId)
  const legacyBackend = resolveLegacyCliChatBackend(currentSession?.metadata?.preferredBackendType, currentSession?.backendType, currentModel?.backendType, selectedBackendType)
  const modelError = legacyBackend ? t('chatInput.legacyCliMigrationRequired', { model: currentModel?.name ?? selectedModel })
    : !publicModel ? t(models.items.length ? 'prototype.channel.chooseModel' : 'prototype.channel.connectModel') : null
  const sendUnavailableReason = leading?.id === 'compact' ? undefined : modelError ?? undefined
  // 会话里真的有一条助手活动在飞——它由消息列表反推，所以必然晚于「用户按了发送」。
  const turnInFlight = sessionId === activeSessionId ? activeInProgress : messages.some((message) => message.role === 'assistant' && message.isComplete === false)
  const assistantCount = useMemo(() => messages.reduce((total, message) => message.role === 'assistant' ? total + 1 : total, 0), [messages])
  assistantCountRef.current = assistantCount
  const generating = visible && (options.generating ?? (turnInFlight || turnControl.snapshot?.active || sending || Boolean(awaitingTurn)))
  // 空窗的终止信号，任意一个到了就收：真的活动来了 / 落下了任何一条新的助手消息（包括
  // Provider 首字之前就报错时 bridge 补的那条）/ 连接断了 / 兜底超时。
  useEffect(() => {
    if (!awaitingTurn) return
    if (turnInFlight || assistantCount > awaitingTurn.assistantCount || connectionStatus !== 'connected') {
      if (assistantCount > awaitingTurn.assistantCount || connectionStatus !== 'connected') clearPendingUserTurn(draftScope, awaitingTurn.messageId)
      setAwaitedTurn(null)
      return
    }
    const timer = setTimeout(() => { clearPendingUserTurn(draftScope, awaitingTurn.messageId); setAwaitedTurn(null) }, AWAITING_TURN_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [assistantCount, awaitingTurn, connectionStatus, draftScope, turnInFlight])
  const hasQuoteContent = quotes.some((quote) => quote.text.trim() || quote.annotation?.note.trim())
  const canSend = leading?.id === 'goal' ? Boolean(bodyValue.trim()) : Boolean(leading?.id === 'compact' || bodyValue.trim() || attachments.attachments.length || hasQuoteContent)
  const reasoning = useMemo(() => resolveReasoningCapability({ backendType: currentModel?.backendType ?? selectedBackendType, provider: currentModel?.provider, apiProvider: currentModel?.providerId, model: currentModel?.modelId ?? selectedModel, modelCapability: currentModel?.reasoningCapability, endpointFingerprint: currentModel?.endpointFingerprint }), [currentModel, selectedBackendType, selectedModel])
  const effectiveThinkingTier = resolveEffectiveReasoningTier(thinkingTier, reasoning)
  const prepareBudget = useMemo(
    () => visible && sessionId ? createChatInputContextBudgetPreparer() : prepareChatInputContextBudget,
    [visible, sessionId],
  )
  const budgetLabel = t('chatInput.contextBudgetLabel')
  const preparedContextBudget = useMemo(() => visible ? prepareBudget({
    messages: accountingMessages,
    generating,
    model: currentModel ?? { modelId: selectedModel, backendType: selectedBackendType },
    currentModelId: currentModel?.modelId ?? selectedModel,
    selectedBackendType,
    reasoningTier: effectiveThinkingTier,
    toolSurfacePlanMode: planMode,
    visibleHistoryComplete: history?.hasMore === false,
    label: budgetLabel,
  }) : null, [prepareBudget, currentModel, effectiveThinkingTier, generating, history?.hasMore, accountingMessages, planMode, selectedBackendType, selectedModel, budgetLabel, visible])
  const contextBudget = useMemo(() => preparedContextBudget?.(value) ?? null, [preparedContextBudget, value])

  const removeQuote = useCallback((id: string) => {
    const current = quotesRef.current
    const annotationId = current.find((quote) => quote.id === id)?.annotation?.id
    const remaining = current.filter((quote) => quote.id !== id)
    quotesRef.current = remaining
    if (annotationId && !remaining.some((quote) => quote.annotation?.id === annotationId)) attachments.replace(attachments.getCurrent().flatMap((attachment) => {
      if (!attachment.annotationIds?.includes(annotationId)) return [attachment]
      const annotationIds = attachment.annotationIds.filter((value) => value !== annotationId)
      return annotationIds.length ? [{ ...attachment, annotationIds }] : []
    }))
    setQuotes(remaining)
    setExpandedQuotes((current) => { const next = { ...current }; delete next[id]; return next })
  }, [attachments.getCurrent, attachments.replace])
  const removeAnnotationAttachment = useCallback((quoteId: string, attachmentId: string) => {
    const annotationId = quotesRef.current.find((quote) => quote.id === quoteId)?.annotation?.id
    if (!annotationId) return
    attachments.replace(attachments.getCurrent().flatMap((attachment) => {
      if (attachment.id !== attachmentId) return [attachment]
      const annotationIds = attachment.annotationIds?.filter((id) => id !== annotationId)
      return annotationIds?.length ? [{ ...attachment, annotationIds }] : []
    }))
  }, [attachments.getCurrent, attachments.replace])

  const lastPastedAnchorsRef = useRef(new Map<string, { start: number; end: number } | null>())
  useEffect(() => {
    lastPastedAnchorsRef.current.clear()
  }, [sessionId])

  const reorderAttachments = useCallback((orderedSubsetIds: readonly string[]) => {
    attachments.replace(reorderSubsetByIds(attachments.getCurrent(), orderedSubsetIds))
  }, [attachments.getCurrent, attachments.replace])

  const reorderQuotes = useCallback((orderedSubsetIds: readonly string[]) => {
    setQuotes((current) => {
      const next = reorderSubsetByIds(current, orderedSubsetIds)
      quotesRef.current = next
      return next
    })
  }, [setQuotes])

  const reorderAttachmentsByClusters = useCallback((orderedKinds: readonly ('img' | 'drop' | 'paste')[]) => {
    const activeAnnotationIds = new Set(quotesRef.current.flatMap((quote) => quote.annotation?.id ? [quote.annotation.id] : []))
    const current = attachments.getCurrent()
    const unpinned = current.filter((attachment) => !attachment.annotationIds?.some((id) => activeAnnotationIds.has(id)))
    if (unpinned.length <= 1) return
    const buckets: Record<'img' | 'drop' | 'paste', typeof unpinned> = {
      img: [],
      drop: [],
      paste: [],
    }
    for (const attachment of unpinned) {
      if (attachment.type === 'image') buckets.img.push(attachment)
      else if (isPastedTextAttachment(attachment)) buckets.paste.push(attachment)
      else buckets.drop.push(attachment)
    }
    const seenKinds = new Set<'img' | 'drop' | 'paste'>()
    const orderedUnpinnedIds: string[] = []
    for (const kind of orderedKinds) {
      if (seenKinds.has(kind)) continue
      seenKinds.add(kind)
      for (const item of buckets[kind]) orderedUnpinnedIds.push(item.id)
    }
    for (const fallbackKind of ['img', 'drop', 'paste'] as const) {
      if (seenKinds.has(fallbackKind)) continue
      for (const item of buckets[fallbackKind]) orderedUnpinnedIds.push(item.id)
    }
    attachments.replace(reorderSubsetByIds(current, orderedUnpinnedIds))
  }, [attachments.getCurrent, attachments.replace])

  const appendPastedTextAttachment = useCallback((
    rawText: string,
    pasteSelection?: { readonly start: number; readonly end: number } | null,
  ): boolean => {
    const candidate = buildPastedTextAttachment(rawText, localId('attachment'))
    const current = attachments.getCurrent()
    if (!fitsComposerAttachmentBudget([...current, candidate])) {
      return false
    }
    lastPastedAnchorsRef.current.set(
      candidate.id,
      pasteSelection ? { start: pasteSelection.start, end: pasteSelection.end } : null,
    )
    attachments.add(candidate)
    return true
  }, [attachments.add, attachments.getCurrent])

  const expandPastedTextAttachment = useCallback((attachmentId: string) => {
    const target = attachments.getCurrent().find((item) => item.id === attachmentId)
    if (!target) return
    const text = decodePastedTextAttachment(target)
    if (text === null) return
    const currentText = durable.current().draft.text
    const textarea = textareaRef.current
    const offset = textarea ? currentText.length - textarea.value.length : 0
    const savedAnchor = lastPastedAnchorsRef.current.get(attachmentId) ?? null
    lastPastedAnchorsRef.current.delete(attachmentId)
    const selection = textarea && typeof document !== 'undefined' && document.activeElement === textarea
      ? { start: offset + textarea.selectionStart, end: offset + textarea.selectionEnd }
      : savedAnchor && savedAnchor.start === savedAnchor.end && savedAnchor.start <= currentText.length
        ? savedAnchor
        : null
    const { nextValue, nextCursor } = spliceExpandedTextIntoDraft(currentText, text, selection)
    attachments.remove(attachmentId)
    setValue(nextValue)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try { el.setSelectionRange(nextCursor - offset, nextCursor - offset) } catch { /* noop */ }
    })
  }, [attachments.getCurrent, attachments.remove, durable.current, setValue])

  const pasteComposerClipboardBundle = useCallback((bundle: StoredComposerClipboardBundle): boolean => {
    if (!bundle.attachments.length && !bundle.quotes.length) return false
    const currentAttachments = attachments.getCurrent()
    const nextAttachments: ChatComposerDraft['attachments'] = []
    for (const rawAtt of bundle.attachments) {
      const candidate: ChatComposerDraft['attachments'][number] = {
        ...rawAtt,
        id: localId('attachment'),
        ...(rawAtt.type === 'image' && !rawAtt.preview && rawAtt.content
          ? { preview: `data:${rawAtt.mimeType || 'image/png'};base64,${rawAtt.content}` }
          : {}),
      }
      if (!fitsComposerAttachmentBudget([...currentAttachments, ...nextAttachments, candidate])) {
        addToast({ type: 'warning', message: t('chatInput.attachmentBatchLimit', { name: candidate.name }) })
        break
      }
      nextAttachments.push(candidate)
    }
    if (nextAttachments.length > 0) {
      attachments.replace([...currentAttachments, ...nextAttachments])
    }
    if (bundle.quotes.length > 0) {
      const addedQuotes: ComposerQuote[] = bundle.quotes.map((rawQuote) => ({
        ...rawQuote,
        id: localId('quote'),
        createdAt: Date.now(),
      }))
      setQuotes((current) => {
        const merged = [...current, ...addedQuotes]
        quotesRef.current = merged
        return merged
      })
    }
    return nextAttachments.length > 0 || bundle.quotes.length > 0
  }, [addToast, attachments.getCurrent, attachments.replace, setQuotes, t])
  const appendFiles = useCallback((files: readonly File[]) => {
    const scope = scopeRef.current
    const current = () => {
      if (scope.active && scopeRef.current === scope) return true
      if (scopeRef.current.active) addToast({ type: 'info', message: uiText('会话已切换，请在目标会话重新添加刚才的附件。') })
      return false
    }
    const failed = (file: File) => addToast({ type: 'error', message: uiText('无法读取附件 {{name}}，请重新添加。', { name: file.name }) })
    let retaining = Promise.resolve()
    const capture = window.workbench?.captureSelectedChatFile
    const captureDirectory = window.workbench?.captureSelectedChatDirectory
    const tryDirectory = async (file: File): Promise<boolean> => {
      if (!captureDirectory) return false
      try {
        const quote = await captureDirectory(file)
        if (!quote) return false
        if (current()) acceptInsertion({ kind: 'quote', quote })
        return true
      } catch {
        return false
      }
    }
    const retain = (file: File) => {
      const next = retaining.then(async () => {
        if (!current()) return true
        try {
          const attachment = await capture?.(file)
          if (!attachment) return !file.type ? await tryDirectory(file) : false
          if (current()) durable.addLoadedAttachment({ ...attachment, id: localId('attachment'), mimeType: attachment.mimeType ?? '', size: file.size })
          return true
        } catch (error) {
          if (await tryDirectory(file)) return true
          throw error
        }
      })
      retaining = next.then(() => undefined, () => undefined)
      return next
    }
    const inline = async (file: File, image: boolean) => {
      if (!current()) return
      const existing = attachments.getCurrent().filter(attachment => !attachment.storedFile)
      const pending = [...readers.current.values()].filter(read => read.scope === scope)
      const occupied = [...existing, ...pending.map(read => ({ size: read.size, type: read.image ? 'image' : 'file' }))]
      const images = occupied.filter(item => item.type === 'image')
      let limitMessage
      if (image && !IMAGE_TYPES.has(file.type)) {
        limitMessage = 'chatInput.imageFormatUnsupported' as const
      } else if (file.size > (image ? RUNTIME_PROMPT_IMAGE_MAX_BYTES : CHAT_USER_TURN_FILE_MAX_BYTES)) {
        limitMessage = image ? 'chatInput.imageTooLarge' as const : 'chatInput.fileTooLarge' as const
      } else if (image && (images.length >= RUNTIME_PROMPT_IMAGE_MAX_COUNT
        || images.reduce((total, item) => total + item.size, file.size) > RUNTIME_PROMPT_IMAGE_MAX_TOTAL_BYTES)) {
        limitMessage = 'chatInput.imageBatchLimit' as const
      } else if (occupied.reduce((total, item) => total + item.size, file.size) > CHAT_USER_TURN_ATTACHMENTS_MAX_TOTAL_BYTES) {
        limitMessage = 'chatInput.attachmentBatchLimit' as const
      }
      if (limitMessage) {
        const retained = image ? await retain(file) : false
        if (!current()) return
        addToast(retained
          ? { type: 'info', message: t('chatInput.imageRetainedAsFile', { name: file.name }) }
          : { type: 'error', message: t(limitMessage, { name: file.name }) })
        return
      }
      await new Promise<void>(resolve => {
        const reader = new FileReader()
        readers.current.set(reader, { scope, image, size: file.size })
        const done = () => { readers.current.delete(reader); resolve() }
        reader.onload = () => {
          done()
          if (!current()) return
          const result = String(reader.result)
          durable.addLoadedAttachment({ id: localId('attachment'), name: file.name || `clipboard-${Date.now()}`, type: image ? 'image' : 'file', size: file.size, preview: image ? result : undefined, content: result.slice(result.indexOf(',') + 1), mimeType: file.type })
        }
        reader.onerror = () => { done(); failed(file) }
        reader.onabort = done
        reader.readAsDataURL(file)
      })
    }
    for (const file of files) {
      const image = file.type.startsWith('image/')
      if (image || (!capture && (file.type || !captureDirectory))) {
        durable.trackAttachmentRead(inline(file, image).catch(() => failed(file)))
        continue
      }
      durable.trackAttachmentRead(retain(file).then(retained => retained ? undefined : inline(file, false)).catch(() => failed(file)))
    }
  }, [acceptInsertion, durable.trackAttachmentRead, durable.addLoadedAttachment, addToast, attachments.getCurrent, t, uiText])

  const appendDirectories = useCallback(async () => {
    const scope = scopeRef.current
    try {
      const quotesList = await window.workbench?.selectChatDirectories?.()
      if (!quotesList?.length) return
      if (!scope.active || scopeRef.current !== scope) {
        if (scopeRef.current.active) addToast({ type: 'info', message: uiText('会话已切换，请在目标会话重新添加刚才的附件。') })
        return
      }
      for (const quote of quotesList) acceptInsertion({ kind: 'quote', quote })
    } catch (error) {
      addToast({ type: 'error', message: error instanceof Error ? error.message : uiText('无法读取所选文件夹。') })
    }
  }, [acceptInsertion, addToast, uiText])

  const attachWorkspaceEntry = useCallback(async (entry: { workspacePath: string; relativePath: string; isFolder?: boolean }) => {
    const scope = scopeRef.current
    const source = { workspacePath: entry.workspacePath, relativePath: entry.relativePath }
    try {
      if (entry.isFolder) {
        const quote = await window.workbench?.captureWorkspaceDirectoryQuote?.(source)
        if (quote && scope.active && scopeRef.current === scope) acceptInsertion({ kind: 'quote', quote })
        return
      }
      try {
        const attachment = await window.workbench.captureChatFileAttachment(source, undefined, true)
        if (scope.active && scopeRef.current === scope) acceptInsertion({ kind: 'attachment', attachment })
      } catch (fileError) {
        if (entry.isFolder === undefined && window.workbench?.captureWorkspaceDirectoryQuote) {
          const quote = await window.workbench.captureWorkspaceDirectoryQuote(source)
          if (quote && scope.active && scopeRef.current === scope) { acceptInsertion({ kind: 'quote', quote }); return }
        }
        throw fileError
      }
    } catch (error) {
      addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [acceptInsertion, addToast])

  const acceptReferenceItems = useCallback((items: readonly ComposerDropReferenceItem[]) => {
    for (const item of items) {
      if (item.kind === 'workspace-entry') {
        void attachWorkspaceEntry(item)
      } else if (item.kind === 'attachment') {
        acceptInsertion({ kind: 'attachment', attachment: item.attachment })
      } else if (item.kind === 'history-image') {
        const scope = scopeRef.current
        void readComposerHistoryImage(item).then(attachment => {
          if (scope.active && scopeRef.current === scope) acceptInsertion({ kind: 'attachment', attachment })
        }).catch(error => addToast({ type: 'error', message: error instanceof Error ? error.message : String(error) }))
      } else if (item.kind === 'quote') {
        acceptInsertion({ kind: 'quote', quote: item.quote })
      } else if (item.kind === 'web') {
        acceptInsertion({
          kind: 'quote',
          quote: {
            sourceRole: 'user',
            scope: 'selection',
            sourceLabel: item.title || item.url,
            source: { kind: 'web', url: item.url, ...(item.title ? { title: item.title } : {}) },
            text: item.text || item.url,
          },
        })
      }
    }
  }, [acceptInsertion, addToast, attachWorkspaceEntry])

  const acceptDroppedDataTransfer = useCallback((
    dataTransfer: DataTransfer | null | undefined,
    options?: { annotateImage?: boolean; armImageEditor?: () => void },
  ): boolean => {
    if (!dataTransfer) return false
    const references = readComposerDropReferences(dataTransfer)
    if (references.length) {
      acceptReferenceItems(references)
      return true
    }
    if (dataTransfer.files?.length) {
      const files = Array.from(dataTransfer.files)
      if (options?.annotateImage && files.some((file) => file.type.startsWith('image/'))) {
        options.armImageEditor?.()
      }
      appendFiles(files)
      return true
    }
    const urls = readExternalDroppedUrls(dataTransfer)
    if (urls.length) {
      for (const { url } of urls) {
        acceptInsertion({
          kind: 'quote',
          quote: {
            sourceRole: 'user',
            scope: 'selection',
            sourceLabel: url,
            source: { kind: 'web', url },
            text: url,
          },
        })
      }
      return true
    }
    return false
  }, [acceptInsertion, acceptReferenceItems, appendFiles])

  const astraEnabled = !orchestrator.enabled && currentModel?.serviceTierRoute === 'responses' && isAstra63(currentModel.modelId)
  const prepareContextSession = draftScope === 'side' && !sessionId && ensureSessionBeforeSend
    ? async () => await ensureSessionBeforeSend({ content: '', now: Date.now() })
    : undefined
  const preset = useComposerSessionPreset(sessionId, visible && (modelMenuOpen || astraEnabled && rawAttachments.length > 0),
    prepareContextSession, draftScope === 'main', { model: currentModel ?? undefined, thinkingTier })
  const reviewDisabledReason = preset.profile?.tools[mediaReadImplementationKey('openai')] === false
    ? t('prototype.chat.mediaReviewDisabled') : undefined
  const astraKey = JSON.stringify([draftScope, sessionId, selectedModel, durable.state.queueEditId])
  const queuedAstra = durable.state.queueEditId
    ? turnControl.snapshot?.queue.find(item => item.id === durable.state.queueEditId)?.send.astra : undefined
  // A media grant follows the attachment, never another file moved into its slot.
  const astra = useMemo<AstraTurnOptions | undefined>(() => {
    if (!astraEnabled || astraChoice?.key !== astraKey) return
    const { media, persistent } = astraChoice.options
    const index = rawAttachments.findIndex(file => file.id === astraChoice.mediaId)
    if (!media || index < 0) return persistent ? { persistent } : undefined
    return { ...(persistent ? { persistent } : {}), media: { ...media, index } }
  }, [astraChoice, astraEnabled, astraKey, rawAttachments])
  const updateAstra = useCallback((change: AstraTurnOptions) => {
    const options = { ...astra, ...change }
    // Keep an explicit cancellation distinct from a missing edit binding after a model change.
    setAstraChoice(options.persistent || options.media || queuedAstra ? {
      key: astraKey, options, mediaId: change.media ? visibleAttachments[change.media.index]?.id : astraChoice?.mediaId,
    } : undefined)
  }, [astra, astraKey, astraChoice?.mediaId, visibleAttachments, queuedAstra])
  // Only a deliberate pick binds a request. Imported prose, predictions and templates never do.
  const mcpChoice = useRef<{ scope: typeof scopeRef.current; request: ComposerMcpTurnRequest } | null>(null)
  const requestMcp = (request: ComposerMcpTurnRequest) => {
    const previous = mcpChoice.current?.scope === scopeRef.current ? mcpChoice.current.request : undefined
    const body = previous && matchesMcpRequestLine(value, previous) ? value.slice(mcpRequestLine(previous).length + 1) : value
    mcpChoice.current = { scope: scopeRef.current, request }
    setValue(mcpRequestLine(request) + '\n' + body)
  }
  useEffect(() => {
    const choice = mcpChoice.current
    if (choice && (choice.scope !== scopeRef.current || !matchesMcpRequestLine(rawValue, choice.request))) mcpChoice.current = null
  }, [rawValue, sessionId])
  const send = useCallback(async (expandedTemplate?: string): Promise<boolean> => {
    // W18：正在编辑一条已发消息时，这次发送就是替换它（那一轮整段换下来，留作编辑前的版本），不当 /goal 处理
    const edit = readChatMessageEdit(draftScope, sessionId)
    if ((expandedTemplate !== undefined || (!edit && !editingReplacement && !editingQueueId.current))
      && isRetiredComposerCommand(expandedTemplate ?? rawValue)) {
      addToast({ type: 'info', message: t('prototype.chat.retiredCommand') })
      return false
    }
    const command = expandedTemplate === undefined && !edit && !editingReplacement ? parseComposerCommand(rawValue, commandCatalog) : null
    const asCompact = command?.command.id === 'compact' && !edit
    const pill = edit ? null : leadingComposerCommand(command, true)
    // Review a restored Explain draft as plain text before sending. Other scopes own their IDs.
    if (pill?.id === 'skill' && pill.scope === 'system' && pill.selector === 'explain') {
      setValue(t('composer.command.explain.prompt') + '\n' + pill.body)
      return false
    }
    const asGoal = command?.command.id === 'goal' && !edit
    const canonicalText = command && (asCompact || command.command.id === 'skill') ? command.canonicalText : rawValue
    const content = (asGoal ? command.args : expandedTemplate ?? canonicalText).trim()
    const chosen = mcpChoice.current?.scope === scopeRef.current ? mcpChoice.current.request : undefined
    const bound = chosen ?? durable.current().submission?.request.send?.mcpRequest
    const mcpRequest = bound && expandedTemplate === undefined && !asCompact && !asGoal && matchesMcpRequestLine(content, bound) ? bound : undefined
    if (mcpRequest && !turnControl.available) { addToast({ type: 'warning', message: uiText('当前会话无法提交本轮 MCP 请求。') }); return false }
    const rawHasQuoteContent = rawQuotes.some((quote) => quote.text.trim() || quote.annotation?.note.trim())
    const rawCanSend = Boolean((expandedTemplate ?? rawValue).trim() || rawAttachments.length || rawHasQuoteContent)
    if (pill?.id === 'skill' && !pill.body.trim() && !rawAttachments.length && !rawHasQuoteContent) return false
    if (sendForSession(sendsRef.current, sessionId) || !rawCanSend || durable.closing || !durable.state.loaded && !durable.state.error) return false
    // A disabled review must never turn into an unrestricted ordinary send.
    if (!asCompact && queuedAstra && (!astraEnabled || astraChoice?.key !== astraKey)) {
      addToast({ type: 'warning', message: t('prototype.chat.astraEditUnavailable') })
      return false
    }
    if (!asCompact && astra?.media && reviewDisabledReason) {
      addToast({ type: 'warning', message: reviewDisabledReason })
      return false
    }
    if (!asCompact && modelError) {
      if (legacyBackend) addToast({ type: 'warning', message: modelError })
      return false
    }
    if (durable.hasPendingAttachmentReads()) { addToast({ type: 'info', message: t('chatInput.attachmentsLoading') }); return false }
    if (asGoal && !content) { addToast({ type: 'info', message: t('prototype.chat.goalTextRequired') }); return false }
    if (asGoal && !turnControl.available) { addToast({ type: 'info', message: t('prototype.chat.goalUnavailable') }); return false }
    if (edit) {
      if (!turnControl.available) { addToast({ type: 'warning', message: uiText('当前主进程不支持替换已发送的消息。') }); return false }
      if (generating) { addToast({ type: 'info', message: uiText('等这一轮停下来再发送修改。') }); return false }
      if (messages.filter((message) => message.role === 'user').at(-1)?.id !== edit.messageId) {
        addToast({ type: 'warning', message: uiText('这条消息已经不是最后一条，不能再替换。可以取消编辑后另发。') }); return false
      }
    }
    if (rawAttachments.some((attachment) => attachment.content === undefined)) { addToast({ type: 'warning', message: t('chatHistory.attachmentMissing') }); return false }
    if (!asCompact && effectiveThinkingTier === 'off' && reasoning.offMode === 'unsupported') { addToast({ type: 'warning', message: t('thinking.alwaysOnDescription') }); return false }
    if (!asCompact && connectionStatus !== 'connected') { addToast({ type: 'warning', message: t('chatInput.backendDisconnected') }); return false }
    if (generating && !turnControl.available) { addToast({ type: 'warning', message: t('chatInput.interruptNotReady') }); return false }
    if (sessionId) cancelSideSessionInheritance(sessionId)
    const releaseDraftSend = durable.retainSend()
    const scope = scopeRef.current, revision = textRevision.current, now = Date.now()
    const assistantCountBeforeSend = assistantCountRef.current
    const prepare = prepareSessionBeforeSend ?? (!sessionId ? ensureSessionBeforeSend : undefined)
    let targetSessionId = sessionId
    let admittedSubmission: ComposerDraftPendingSubmission | undefined
    const submittedBody = { text: rawValue, quotes: rawQuotes, expandedQuotes: rawExpandedQuotes, attachments: rawAttachments }
    const submittedTextRevision = durable.current().textRevision
    const existingPending = durable.current().submission
    let pendingMessageId = existingPending?.request.send?.userTurn.messageId ?? localId('user')
    const blockedByPendingQueue = Boolean(
      turnControl.snapshot?.queue.some(
        (entry) => entry.status !== 'editing' && (asCompact || !turnControl.snapshot?.pausedReason || entry.force),
      ),
    )
    const compactionActive = Boolean(readManualContextCompactionActivity(sessionId))
    const directCompact = asCompact && !compactionActive && !generating && !turnControl.snapshot?.active && !blockedByPendingQueue && !editingQueueId.current && !existingPending
    const canOptimisticProject = !compactionActive && !generating && !asCompact && !asGoal && !editingQueueId.current && !blockedByPendingQueue
    let notifiedSubmitted = false
    const sendId = Symbol()
    const submission: ComposerSend = { originSessionId: sessionId, sessionId, ...(directCompact || canOptimisticProject || edit
      ? { clear: { revision: submittedTextRevision, quotes: rawQuotes, attachments: rawAttachments } } : {}) }
    updateSend(sendId, submission)
    if (canOptimisticProject) {
      setPendingUserTurn(draftScope, {
        scope: draftScope,
        sessionId,
        originSessionId: sessionId,
        createdAt: now,
        ...(edit ? { replacesMessageId: edit.messageId } : {}),
        message: buildOptimisticUserTurnMessage({
          messageId: pendingMessageId,
          displayContent: content,
          timestamp: now,
          quotes: rawQuotes,
          attachments: rawAttachments,
        }),
      })
      if (content && sessionId) {
        notifiedSubmitted = true
        onMessageSubmittedRef.current?.({ sessionId, content })
      }
    }
    try {
      if (prepare) {
        durable.beginBinding()
        targetSessionId = await prepare({
          content,
          now,
          onSessionReady: (readyId) => {
            updateSend(sendId, { ...submission, sessionId: readyId })
            adoptPendingUserTurnSession(draftScope, pendingMessageId, readyId)
          },
        })
        if (targetSessionId) {
          updateSend(sendId, { ...submission, sessionId: targetSessionId })
          adoptPendingUserTurnSession(draftScope, pendingMessageId, targetSessionId)
          await durable.bind(targetSessionId)
        }
      }
      if (!targetSessionId) {
        clearPendingUserTurn(draftScope, pendingMessageId)
        addToast({ type: 'info', message: t('chatInput.createSessionFirst') })
        return false
      }
      if (targetSessionId !== sessionId) cancelSideSessionInheritance(targetSessionId)
      const conversationContext = getConversationContextBeforeSend?.({ content, rawModelContent: content, sessionId: targetSessionId, now }) ?? null
      const files = rawAttachments.map((attachment) => ({ type: attachment.type, name: attachment.name, content: attachment.content!, ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}), ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}), ...(attachment.source ? { source: attachment.source } : {}), ...(attachment.annotationIds?.length ? { annotationIds: attachment.annotationIds } : {}) }))
      if (directCompact) {
        void runManualContextCompaction(targetSessionId, {
          focusInstruction: command.args.trim(),
          ...(turnControl.available ? { queueIfBusy: {
            type: 'enqueue', sessionId: targetSessionId, mode: 'queue',
            send: { sessionId: targetSessionId, requestId: localId('send'), content, commandAction: 'compact',
              backendType: 'native_agent', thinkingTier, userTurn: queuedUserDraft({ ...submittedBody, text: content }, pendingMessageId) },
          } } : {}),
        }).then(result => {
          const notice = describeManualContextCompactionResult(result)
          if (notice.type !== 'success') addToast({ type: notice.type, message: [t(notice.messageKey, notice.values), notice.detail].filter(Boolean).join(' ') })
        }).catch(error => addToast({ type: 'error', message: String(error) }))
      } else if (asCompact && !turnControl.available) {
        addToast({ type: 'info', message: uiText('正在压缩上下文，请稍候。') })
        return false
      } else if (turnControl.available) {
        let mode = asCompact ? 'queue' as const : turnControl.defaultMode
        if (!asCompact && !asGoal && !turnControl.snapshot && !turnControl.preferencesLoaded) {
          const preference = await turnControl.request({ type: 'preferences' })
          if (!preference.ok || !preference.defaultMode) {
            clearPendingUserTurn(draftScope, pendingMessageId)
            addToast({
              type: 'error',
              message: t('chatInput.sendFailed', { message: preference.ok ? 'chat_turn_control_unavailable' : preference.error }),
            })
            return false
          }
          mode = preference.defaultMode
        }
        // 替换已发消息时，队列里那条「返回编辑」的（如果有）原样留着，不借这次发送
        const replaces = edit?.messageId
        let editId = !replaces && editingQueueId.current?.sessionId === targetSessionId ? editingQueueId.current.id : undefined
        const signatureFiles = files.map(({ content: payload, ...fields }) => ({ ...fields, contentLength: payload?.length }))
        const turnAstra = asCompact ? undefined : astra
        if (turnAstra || mcpRequest) mode = 'queue'
        const speedTier = asCompact ? undefined : readChatModelSpeedTier(currentModel)
        const signatureData = { ...(asCompact ? { commandAction: 'compact' } : {}), content, quotes: rawQuotes, files: signatureFiles, mode: asGoal ? undefined : mode, editId, replaces, selectedModel, thinkingTier, speedTier, astra: turnAstra, mcpRequest, planMode, goalDraft: asGoal }
        let signature = JSON.stringify(signatureData)
        let pending = durable.current().submission
        const pendingFiles = pending?.request.send?.userTurn.attachments ?? []
        if (!pending || pending.signature !== signature || files.some((file, index) => file.content !== pendingFiles[index]?.content)) {
          // A missing old queue item can also mean this exact pending request was
          // accepted with a lost acknowledgement. Preserve its identity on retry.
          if (editId && turnControl.snapshot?.sessionId === targetSessionId && !turnControl.snapshot.queue.some(item => item.id === editId)) {
            editingQueueId.current = null
            durable.setQueueEditId(undefined)
            editId = undefined
            signatureData.editId = undefined
            signature = JSON.stringify(signatureData)
          }
          if (pending) {
            const previousMessageId = pendingMessageId
            pendingMessageId = localId('user')
            if (canOptimisticProject) {
              clearPendingUserTurn(draftScope, previousMessageId)
              setPendingUserTurn(draftScope, {
                scope: draftScope,
                sessionId: targetSessionId,
                originSessionId: sessionId,
                createdAt: now,
                ...(edit ? { replacesMessageId: edit.messageId } : {}),
                message: buildOptimisticUserTurnMessage({
                  messageId: pendingMessageId,
                  displayContent: content,
                  timestamp: now,
                  quotes: rawQuotes,
                  attachments: rawAttachments,
                }),
              })
            }
          }
          const send = { ...(asCompact ? { commandAction: 'compact' as const } : {}), sessionId: targetSessionId, requestId: localId('send'), content, backendType: 'native_agent' as const,
            userTurn: queuedUserDraft({ text: content, quotes: rawQuotes, expandedQuotes: {}, attachments: rawAttachments }, pendingMessageId),
            apiProvider: currentModel?.providerId, model: currentModel?.modelId ?? selectedModel,
            modelLabel: currentModel?.name ?? selectedModel, providerLabel: currentModel?.channelName ?? currentModel?.provider,
            ...(speedTier ? { speedTier } : {}),
            ...(turnAstra ? { astra: turnAstra } : {}),
            ...(mcpRequest ? { mcpRequest } : {}),
            thinkingTier, toolSurfaceContext: createToolSurfaceEntryContext({ planMode }),
            ...(conversationContext ? { capturedContext: conversationContext } : {}),
          }
          pending = { signature, body: submittedBody, textRevision: submittedTextRevision, ...(edit ? { editStash: edit.stash } : {}), request: asGoal
            ? { type: 'goal_create', sessionId: targetSessionId, goalId: localId('goal'), send, ...(editId ? { editId } : {}) }
            : { type: 'enqueue', sessionId: targetSessionId, mode: replaces || asCompact ? 'queue' : mode, send, ...(editId ? { editId } : {}), ...(replaces ? { replaces } : {}) } }
        }
        await durable.prepareSubmission(pending)
        const settledAdmission = await turnControl.request(pending.request).then(
          result => ({ settled: 'resolved' as const, result }),
          failure => ({ settled: 'rejected' as const, failure }),
        )
        if (settledAdmission.settled === 'rejected') throw settledAdmission.failure
        const admission = settledAdmission.result
        if (!admission.ok) {
          clearPendingUserTurn(draftScope, pendingMessageId)
          if (admission.imageAttachmentIndex !== undefined) {
            const attachment = rawAttachments[admission.imageAttachmentIndex]
            durable.clearSubmission()
            if (attachment && attachments.getCurrent().includes(attachment)) {
              setInvalidImage({ id: attachment.id, message: admission.error })
              return false
            }
          }
          if (admission.error === 'chat_turn_control_request_cancelled' || admission.error === 'chat_turn_control_history_changed' || admission.error === 'chat_turn_control_edit_changed') durable.clearSubmission()
          if (admission.error !== 'chat_turn_control_request_cancelled') {
            addToast({
              type: 'error',
              message: t('chatInput.sendFailed', { message: admission.error }),
            })
          }
          return false
        }
        if (turnAstra) setAstraChoice(current => current === astraChoice ? undefined : current)
        admittedSubmission = pending
        if (editingQueueId.current?.sessionId === targetSessionId && editingQueueId.current.id === editId) { editingQueueId.current = null; durable.setQueueEditId(undefined) }
      } else if (!astra && !prepare && activeSessionId === targetSessionId && !rawQuotes.length && !files.length && !conversationContext && !planMode) {
        const admission = await conversationActions.send({ target: { kind: 'session', sessionId: targetSessionId }, text: content })
        if (!admission.ok) {
          clearPendingUserTurn(draftScope, pendingMessageId)
          addToast({ type: 'error', message: t('chatInput.sendFailed', { message: t(frontendErrorTranslationKey(admission.error.code)) }) })
          return false
        }
      } else {
        await sendChatMessage(targetSessionId, content, {
          userTurn: { version: CHAT_USER_TURN_DRAFT_VERSION, messageId: pendingMessageId, displayContent: content,
            ...(rawQuotes.length ? { quotes: rawQuotes.map((quote) => ({ sourceRole: quote.sourceRole, ...(quote.media ? { media: quote.media } : {}), ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}), ...(quote.sourceLabel ? { sourceLabel: quote.sourceLabel } : {}), ...(quote.source ? { source: quote.source } : {}), ...(quote.annotation ? { annotation: quote.annotation } : {}), scope: quote.isSelection ? 'selection' as const : 'message' as const, text: quote.text })) } : {}),
            ...(files.length ? { attachments: files } : {}) },
          backendType: selectedBackendType, apiProvider: currentModel?.providerId, model: currentModel?.modelId ?? selectedModel, modelLabel: currentModel?.name ?? selectedModel, providerLabel: currentModel?.channelName ?? currentModel?.provider, thinkingTier,
          ...(astra ? { astra } : {}),
          toolSurfaceContext: createToolSurfaceEntryContext({ planMode }), conversationContext,
        })
        if (astra) setAstraChoice(current => current === astraChoice ? undefined : current)
      }
      const current = scopeRef.current
      const adopted = Boolean(prepare && scope.sessionId === null && current.sessionId === targetSessionId && current.revision === scope.revision + 1)
      if (admittedSubmission) durable.settleSubmission(admittedSubmission)
      if (current.active && (current === scope || adopted)) {
        // 从发送前记水位线：助手可能先于准入回执完成，不能在回执到达后
        // 把那条已完成消息也算进基线，再等待一条永远不会到来的助手消息。
        // 替换会先把那一轮（连同它的助手消息）换下来，水位线只能数被替换那条之前的
        const priorAssistantCount = edit
          ? messages.slice(0, Math.max(0, messages.findIndex((message) => message.id === edit.messageId))).filter((message) => message.role === 'assistant').length
          : assistantCountBeforeSend
        // 替换或暂停态下的新发送在空闲时都会立刻派发
        if (!asCompact && !asGoal && !generating && !blockedByPendingQueue) {
          setAwaitedTurn({ sessionId: targetSessionId, messageId: pendingMessageId, assistantCount: priorAssistantCount })
        }
        if (!admittedSubmission) {
          if (textRevision.current === revision) setValue((currentValue) => currentValue === rawValue ? '' : currentValue)
          const sentQuotes = new Set(quotesRef.current.filter(quote => rawQuotes.includes(quote)).map(quote => quote.id))
          setQuotes((currentQuotes) => currentQuotes.filter((quote) => !sentQuotes.has(quote.id)))
          setExpandedQuotes((currentExpanded) => Object.fromEntries(Object.entries(currentExpanded).filter(([id]) => !sentQuotes.has(id))))
          for (const attachment of rawAttachments) {
            if (attachments.getCurrent().includes(attachment)) attachments.remove(attachment.id)
          }
        }
        setBig(false); setPreview(false)
      }
      if (!asCompact && content && !notifiedSubmitted) onMessageSubmittedRef.current?.({ sessionId: targetSessionId, content })
      return true
    } catch (error) {
      clearPendingUserTurn(draftScope, pendingMessageId)
      addToast({ type: 'error', message: t('chatInput.sendFailed', { message: error instanceof Error ? error.message : t('frontendError.unavailable') }) })
      return false
    }
    finally {
      updateSend(sendId)
      if (prepare && sessionId === null) durable.cancelBinding()
      releaseDraftSend()
    }
  }, [astra, astraChoice, astraKey, astraEnabled, queuedAstra, reviewDisabledReason, durable, editingReplacement, rawExpandedQuotes, setExpandedQuotes, setQuotes, addToast, attachments.getCurrent, attachments.remove, commandCatalog, connectionStatus, activeSessionId, conversationActions, currentModel, draftScope, effectiveThinkingTier, ensureSessionBeforeSend, generating, getConversationContextBeforeSend, legacyBackend, messages, modelError, planMode, prepareSessionBeforeSend, rawAttachments, rawQuotes, rawValue, reasoning.offMode, selectedBackendType, selectedModel, sessionId, setValue, t, thinkingTier, turnControl, uiText, updateSend])
  const queueDraftRef = useRef<ChatComposerDraft>({ text: value, quotes, expandedQuotes, attachments: attachments.attachments })
  queueDraftRef.current = { text: value, quotes, expandedQuotes, attachments: attachments.attachments }
  const editQueuedMessage = useCallback(async (item: ChatQueuedMessage) => {
    const snapshot = turnControl.snapshot
    if (!sessionId || !snapshot || item.send.sessionId !== sessionId) return
    // 输入器同一时间只有一个在编辑的对象
    if (readChatMessageEdit(draftScope, sessionId)) { addToast({ type: 'info', message: uiText('先完成或取消正在进行的编辑') }); return }
    if (editingQueueId.current?.sessionId === sessionId
      && snapshot.queue.some(entry => entry.id === editingQueueId.current?.id && entry.status === 'editing')) {
      if (editingQueueId.current.id === item.id) textareaRef.current?.focus()
      else addToast({ type: 'info', message: uiText('先完成或取消正在进行的编辑') })
      return
    }
    const scope = scopeRef.current
    const before = queueDraftRef.current
    const hasDraft = Boolean(before.text.trim() || before.quotes.length || before.attachments.length)
    if (before.attachments.some(attachment => attachment.content === undefined)) { addToast({ type: 'warning', message: t('chatHistory.attachmentMissing') }); return }
    const savedDraft = hasDraft ? queuedUserDraft(before) : undefined
    const result = await turnControl.request({ type: 'begin_edit', sessionId, itemId: item.id, expectedRevision: snapshot.revision,
      ...(savedDraft ? { savedDraft } : {}),
    })
    if (!result.ok || scopeRef.current !== scope || !scope.active) return
    const stored = result.snapshot?.queue.find(entry => entry.id === item.id)
    if (!stored) return
    const restored = restoreQueuedUserDraft(stored.send.userTurn)
    // Queue attachments get new local IDs. Resolve the index before merging the two drafts.
    const key = JSON.stringify([draftScope, sessionId, selectedModel, item.id])
    displacedAstra.current = savedDraft && astra && savedDraft.messageId === stored.savedDraft?.messageId
      ? { messageId: savedDraft.messageId, key: astraKey, options: astra } : undefined
    mcpChoice.current = stored.send.mcpRequest ? { scope, request: stored.send.mcpRequest } : null
    setAstraChoice(stored.send.astra ? bindDraftAstra(key, stored.send.astra, restored)
      : astraChoice?.key === astraKey ? { ...astraChoice, key } : undefined)
    if (stored.send.commandAction && restored.text === '/compact') restored.text += ' '
    const current = queueDraftRef.current
    const backup = item.status === 'editing' && stored.savedDraft ? restoreQueuedUserDraft(stored.savedDraft) : null
    const currentUser = queuedUserDraft(current)
    const backupMatchesCurrent = stored.savedDraft && currentUser.displayContent === stored.savedDraft.displayContent
      && JSON.stringify(currentUser.quotes ?? []) === JSON.stringify(stored.savedDraft.quotes ?? [])
      && JSON.stringify(currentUser.attachments ?? []) === JSON.stringify(stored.savedDraft.attachments ?? [])
    const parts = [restored, ...(backup && !backupMatchesCurrent ? [backup] : []), current]
    applyDraft({ text: parts.map(part => part.text).filter(Boolean).join('\n\n'),
      quotes: parts.flatMap(part => part.quotes), attachments: parts.flatMap(part => part.attachments),
      expandedQuotes: Object.assign({}, ...parts.map(part => part.expandedQuotes)),
    })
    editingQueueId.current = { sessionId, id: item.id }
    durable.setQueueEditId(item.id)
  }, [addToast, applyDraft, astra, astraChoice, astraKey, draftScope, selectedModel, sessionId, t, turnControl, uiText])
  const returnQueuedMessage = useCallback(async (item: ChatQueuedMessage) => {
    const snapshot = turnControl.snapshot
    const owner = editingQueueId.current
    if (!snapshot || !owner || owner.sessionId !== sessionId || owner.id !== item.id || item.status !== 'editing') return
    const scope = scopeRef.current
    const result = await turnControl.request({ type: 'queue', sessionId: owner.sessionId, itemId: item.id, expectedRevision: snapshot.revision })
    if (!result.ok || scopeRef.current !== scope || !scope.active || editingQueueId.current?.id !== owner.id) return
    const restored = item.savedDraft ? restoreQueuedUserDraft(item.savedDraft) : { text: '', quotes: [], expandedQuotes: {}, attachments: [] }
    const displaced = displacedAstra.current
    setAstraChoice(displaced && displaced.messageId === item.savedDraft?.messageId
      ? bindDraftAstra(displaced.key, displaced.options, restored) : undefined)
    displacedAstra.current = undefined
    applyDraft(restored)
    editingQueueId.current = null
    durable.setQueueEditId(undefined)
  }, [applyDraft, durable, sessionId, turnControl])
  const stop = useCallback(() => stopBoundConversation({ sessionId, stop: draftScope === 'side' || sessionId !== activeSessionId ? stopSessionConversation : conversationActions.stop, onFailure: (error) => addToast({ type: 'error', message: t('chatInput.stopFailed', { message: t(frontendErrorTranslationKey(error.code)) }) }) }), [addToast, activeSessionId, conversationActions.stop, draftScope, sessionId, t])
  // W18：消息流点编辑 → 这里接住。已有草稿先收起来（不进队列：它不该在替换完成后被自动发出），发送或取消后原样放回
  const beginMessageEdit = useCallback((messageId: string, next: ChatComposerDraft) => {
    if (!sessionId) return
    const existing = readChatMessageEdit(draftScope, sessionId)
    const current = queueDraftRef.current
    // 再点一次编辑时输入器里已经是这条消息，收起来的仍是最初那份草稿
    const stash = existing ? existing.stash
      : current.text.trim() || current.quotes.length || current.attachments.length ? current : null
    durable.setEdit({ messageId, stash })
    setBig(false)
    applyDraft(next)
  }, [applyDraft, draftScope, sessionId])
  const latestUserMessageId = useMemo(
    () => messages.filter((message) => message.role === 'user').at(-1)?.id ?? null,
    [messages],
  )
  const editingStale = Boolean(
    messageEdit && durable.state.loaded && latestUserMessageId !== null && latestUserMessageId !== messageEdit.messageId,
  )
  // 取消：时间线本来就没动，输入器回到点编辑之前的样子，不出提示
  const cancelMessageEdit = useCallback(() => {
    if (!sessionId) return
    const existing = readChatMessageEdit(draftScope, sessionId)
    if (!existing) return
    durable.setEdit(null)
    setBig(false)
    applyDraft(existing.stash ?? EMPTY_DRAFT)
  }, [applyDraft, draftScope, durable, sessionId])
  // 保留当前输入并退出编辑态：原消息已不再是最后一条时，把输入器里的文字当作普通新消息继续编辑/发送，暂存过的旧草稿收入 saved
  const detachMessageEdit = useCallback(() => {
    if (!sessionId || !readChatMessageEdit(draftScope, sessionId)) return
    durable.detachEdit()
    setBig(false)
    if (visible) textareaRef.current?.focus()
  }, [draftScope, durable.detachEdit, sessionId, visible])
  useEffect(() => {
    if (!messageEdit || !durable.state.loaded || sending || durable.state.submission) return
    if (history?.rewindStatus?.markers.some(marker => marker.status === 'committed' && marker.userMessageId === messageEdit.messageId)) {
      durable.detachEdit()
    }
  }, [durable.detachEdit, durable.state.loaded, durable.state.submission, history?.rewindStatus?.markers, messageEdit, sending])
  // 只在会话 / 可见性变化时重新登记（登记会通知消息流），真正的动作每次渲染从 ref 取最新的
  const editHandlers = useRef({ stop, begin: beginMessageEdit, cancel: cancelMessageEdit, editQueued: editQueuedMessage })
  editHandlers.current = { stop, begin: beginMessageEdit, cancel: cancelMessageEdit, editQueued: editQueuedMessage }
  useEffect(() => {
    if (!visible || !sessionId) return
    return registerChatMessageEditComposer(draftScope, sessionId, {
      stop: () => editHandlers.current.stop(),
      begin: (messageId, next) => editHandlers.current.begin(messageId, next),
      cancel: () => editHandlers.current.cancel(),
      editQueued: (item) => editHandlers.current.editQueued(item),
    })
  }, [draftScope, sessionId, visible])
  const selectModel = useCallback(async (modelId: string) => {
    const result = await modelActions.select({ modelId })
    if (!result.ok && result.error.code !== 'cancelled') addToast({ type: 'error', message: t('chatInput.modelSelectFailed', { message: t(frontendErrorTranslationKey(result.error.code)) }) })
    return result.ok
  }, [addToast, modelActions, t])

  return {
    prepareContextSession, preset, reviewDisabledReason, requestMcp,
    invalidImage: invalidImage && visibleAttachments.some(attachment => attachment.id === invalidImage.id) ? invalidImage : null,
    persistenceError: durable.state.error, retryPersistence: durable.retry, closing: durable.closing, hydrating: !durable.state.loaded && !durable.state.error,
    recoveryError: durable.state.recoveryError, retainedRecovery: durable.state.retainedRecovery,
    sessionId, currentSession, readMessages, userPrompts, accountingMessages, visible, draftScope, value, leading, editingReplacement, bodyValue, editValue, setValue, quotes, setQuotes, expandedQuotes, setExpandedQuotes, big, setBig, preview, setPreview, focused, setFocused, sending, submitting: sending || Boolean(awaitingTurn), generating, canSend, connectionStatus,
    textareaRef, fileInputRef, attachments: attachments.attachments, removeAttachment: attachments.remove, replaceAttachments: attachments.replace, reorderAttachments, reorderQuotes, reorderAttachmentsByClusters, appendFiles, appendDirectories, attachWorkspaceEntry, acceptInsertion, acceptReferenceItems, acceptDroppedDataTransfer, appendPastedTextAttachment, expandPastedTextAttachment, pasteComposerClipboardBundle, removeQuote, removeAnnotationAttachment,
    orchestrator, astraEnabled, astra, updateAstra, astraMediaId: astra?.media && astraChoice?.mediaId,
    send, stop, turnControl, editQueuedMessage, returnQueuedMessage, queueEditId: durable.state.queueEditId, goalDraft: goalDraft && !messageEdit, models, currentModel, publicModel, modelUnavailable: Boolean(modelError), sendUnavailableReason, selectModel, reasoning, thinkingTier, effectiveThinkingTier, setThinkingTier, contextBudget, rewind, history, addToast,
    editingMessageId: messageEdit?.messageId ?? null, editingStale, cancelMessageEdit, detachMessageEdit, commandCatalog, commandTyped,
    commandRevision: durable.state.textRevision, readRevision: () => durable.current().textRevision,
    commandExtensions: safeMode ? [] : extensions,
  }
}

export type PrototypeComposerDraft = ReturnType<typeof usePrototypeComposerDraft>
