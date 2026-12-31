// SPDX-License-Identifier: MPL-2.0
import { ChartQuoteContext } from '@/components/content/ChartBlock'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import { PluginRuntimeActivities } from '@/features/runtime-preview/RuntimeControls'
import { SceneDownloadRetry, SceneReferenceHost } from '../content/ScenePreview'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { Fragment, useContext, lazy, memo, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type RefObject } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { DELIVER_ARTIFACT_TOOL_NAME, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatQueuedMessage } from '@shared/chat/chatTurnControl'
import type { WebSource } from '@shared/runtime/readback/webSources'
import type { SessionHistoryRewindMarker } from '@shared/chat/chatHistoryRewind'
import { CHAT_CONTEXT_RESET_METADATA_KEY, readChatContextReset } from '@shared/chat/chatContextReset'
import { readWebCitationsForContent, type ProviderWebCitations } from '@shared/providers/providerWebCitations'
import { useWorkbenchStore } from '@/store'
import type { ThinkingDisplayMode } from '@/app/workbenchStoreTypes'
import { buildChatRenderParts, isInlineTraceSystemMessage, type ChatRenderPart } from '@/features/chat/activity/chatRenderParts'
import { createArtifactPlacementProjector, createReplyMemberProjector, createReplyTimelineProjector, type ReplyTimelineEntry, collectActivitySources, splitCompactionFolds } from '@/features/chat/activity/chatReplyTimeline'
import { activityItemIdentity, nextActivityPresentationKey } from '@/features/chat/activity/activityDisplayGrouping'
import { ChatReferenceWorkspaceContext } from '@/features/chat/attachments/chatReferenceWorkspace'
import { type TurnArtifactDelivery } from '@/features/chat/attachments/artifactDeliveryPresentation'
import type { ChatEditedFile } from '@/features/chat/attachments/editedFilesProjection'
import type { ChatDeliveredUiArtifact } from '@shared/chat/chatUiArtifactDelivery'
import { placeUiArtifactDeliveries, type TurnUiArtifactDelivery } from '@/features/chat/attachments/uiArtifactDeliveryPresentation'
import { PrototypeEditedFiles } from './PrototypeEditedFiles'
import { PrototypeGenUiCards } from './PrototypeGenUiCards'
import { projectWebCitationsToText, visibleCitationText } from '@/features/chat/attachments/webCitationMarkdown'
import { resolveSessionBoundWorkspace } from '@/features/workspace/workspaceDisplayNames'
import { UserMessageTemplate } from '../templates/UserMessageTemplate'
import { AssistantMessageTemplate } from '../templates/AssistantMessageTemplate'
import { ImagePreparationNotice } from '@/features/chat/message-list/ImagePreparationNotice'
import { resolveRuntimeDisplayMode } from '@/features/chat/activity/runtimeDisplayMode'
import { SecretaryShare } from '@/features/chat/SecretaryShare'
import { MessageToolbarTemplate } from '../templates/MessageToolbarTemplate'
import { PrototypeMarkdown } from '../content/PrototypeMarkdown'
import { GoogleSearchSuggestions } from '../content/GoogleSearchSuggestions'
import { PrototypeSentAttachments } from '../content/PrototypeSentAttachments'
import { PrototypeUserBody } from '../content/PrototypeUserBody'
import { TurnMediaGallery } from '../content/TurnMediaGallery'
import { SessionMediaProvider, ArtifactTurnContext, PrototypeArtifactList, PrototypeArtifacts } from '../content/PrototypeArtifacts'
import { GenerationHistory } from '../content/GenerationDetails'
import { collectEntryImageGenerationItems, PrototypeImageGenerationList, type EntryImageGenerationItem } from '../content/PrototypeImageGeneration'
import { parseToolResultRecord, isRunningToolCall, model3dRecoveryPending } from '@/features/chat/message-list/toolCallPresentation'
import { PrototypeSourceStack } from '../content/PrototypeSources'
import { hydrateRuntimeCapabilityChains } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { MeasuredTranscriptRegion, TranscriptRegionWindowContext, TranscriptSurfaceVisibleContext } from './TranscriptRegionWindow'
import { PrototypeActivityFold, PrototypeActivityPart, PrototypeCompactionFold } from './PrototypeActivity'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PrototypeEditConfirmation } from './PrototypeEditConfirmation'
import {
  readHistoryAttachmentsForEdit,
  ToolCallImageOwnerContext,
  type ToolCallImageOwnerEntry,
} from '@/features/chat/attachments/historyImageReadback'
import { buildMessageEditDraft, chatMessageEditComposer, useChatMessageEditing, type ChatComposerScope } from '@/features/chat/history/chatMessageEditing'
import { buildEditRevisionNoteQuote, collectTurnWriteEffects, type ChatTurnWriteEffects } from '@/features/chat/activity/chatTurnWriteEffects'
import { HistoryBoundaryTemplate } from '../templates/HistoryBoundaryTemplate'
import { PrototypeMessageJumpContext, usePrototypeMessageNavigation } from './PrototypeMessageNavigation'
import { usePrototypeMessageSelection } from './PrototypeMessageSelection'
import { useAutoContextCompactionActivity, useManualContextCompactionActivity } from '@/features/chat/context/manualContextCompactionActivity'
import { describeActivityRun } from '@/features/chat/activity/activityRunSummary'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { APPEARANCE_DEFAULTS } from '@shared/app/productBootstrap'
import { useTheme, type ThemeContextValue } from '@/theme/ThemeProvider'
import { isAssistantActivityInFlight } from '@/features/chat/activity/chatSessionActivity'
import { LiveVoiceTranscriptCard } from '@/features/voice/LiveVoiceTranscriptCard'
import { useActiveLiveVoiceCallIdForSession } from '@/features/voice/liveVoiceController'
import { useLiveVoiceTranscriptMode } from '@/features/voice/liveVoiceTranscriptPreferences'
import { toggleReplySpeech, useReplySpeechStatus } from '@/features/voice/speechPlayback'
import { useDisplayRegexProjection } from '@/features/regex/useDisplayRegexProjection'
import {
  GENERATE_IMAGE_TOOL_NAME,
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readLiveVoiceCallTurnMetadata,
} from '@shared/contracts/modalityRouting'
import { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { PrototypeRunStatus, type RunStatusTasks } from './PrototypeRunStatus'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { formatForkSessionTitle } from '@/features/sessions/forkSessionTitle'
import { History as PredictionHistoryIcon } from 'lucide-react'
import { openPredictionHistory } from '@/features/chat/composer/predictionHistoryActions'
import { clearPendingRetry, usePendingRetry } from '@/features/chat/turn-control/pendingRetryProjection'
import { useChatTurnControl } from '@/features/chat/turn-control/useChatTurnControl'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { PrototypeGoalHistory } from './PrototypeGoalHistory'
import { ProjectMemoryActivity } from './ProjectMemoryActivity'
import { normalizeProjectMemoryState } from '@shared/workspace/projectMemory'
import { ApprovalReviewProvider, readMessageApprovalReviews, useApprovalReviewLookup } from '@/features/chat/message-list/ApprovalReviewContext'
import { interruptionEntryKey, type AnchoredInterruption } from '@/features/chat/turn-control/interruptionTimeline'
import { pendingInterruptionEntries, PrototypeInterruptionCapsule, useInterruptionPlacement, useInterruptionTimeline, type PendingInterruption } from './PrototypeInterruptionTimeline'
import { projectPrototypeMessages, sameRenderedValue, type PrototypeMessageProjection, type PrototypeMessageBlock } from './prototypeMessageProjection'
import { usePrototypeMessageViewport, type PrototypeMessageScrollControls } from './usePrototypeMessageViewport'
import { MessagePresentationScope } from '@/features/chat/activity/messagePresentationState'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { useVideoReceipts } from '@/features/chat/history/useVideoReceipts'
import { useSessionMessageSnapshot } from '@/features/chat/history/useSessionMessageSnapshot'
import { RETAINED_TRANSCRIPT_MESSAGE_COUNT, useSessionTranscriptWindow } from '@/features/chat/history/useSessionTranscriptWindow'
import { peekSessionViewMemory, updateSessionViewMemory } from '@/features/chat/history/sessionViewMemory'
import { countTranscriptVisualUnits, readChatMessageCoalescedVoiceCallId } from '@shared/chat/transcriptVisualUnits'
import {
  buildQueuedImmediateUserTurnMessage,
  clearPendingUserTurn,
  collectInStreamProjectedQueueItems,
  usePendingUserTurn,
} from '@/features/chat/composer/pendingUserTurnProjection'
export type { PrototypeMessageScrollControls } from './usePrototypeMessageViewport'

// 编辑前的版本只在点开时才要，不进 Chat 默认闭包
const PrototypeEditVersions = lazy(() => import('./PrototypeEditVersions').then((module) => ({ default: module.PrototypeEditVersions })))
const ApprovalReviewStop = lazy(() => import('@/features/chat/message-list/ApprovalReviewDetails').then(module => ({ default: module.ApprovalReviewStop })))
const NO_VERSIONS: readonly SessionHistoryRewindMarker[] = []
/** 正在改的那一条：边框换成浅一档的 accent，粗细不变，气泡尺寸与位置不动 */
const EDITING_BORDER = '1px solid color-mix(in srgb,var(--accent) 45%,transparent)'
const NO_SOURCES: readonly WebSource[] = []
const NO_ENTRIES: readonly MemberEntry[] = []
const NO_INTERRUPTION_ANCHORS: readonly AnchoredInterruption[] = []
const NO_PENDING_INTERRUPTIONS: readonly PendingInterruption[] = []
/** 就地交付卡跟在它那一段活动之后，把活动切成两段。 */
const ARTIFACT_INLINE_STYLE = { margin: '4px 0 14px' } as const
const COMPACTING_HINT_STYLE = { padding: '4px 0', fontSize: '12.5px', lineHeight: 1.8, color: 'var(--text-tertiary)' } as const

function useOptionalThemePreferences(): Partial<ThemeContextValue> | null {
  try {
    return useTheme()
  } catch {
    return null
  }
}

function groupByAnchor<T>(items: readonly T[], anchor: (item: T) => string | null | undefined) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const id = anchor(item)
    if (!id) continue
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return groups
}

function mergeDeliveredArtifacts(deliveries: readonly TurnArtifactDelivery[]): ChatDeliveredArtifact[] {
  const seen = new Set<string>()
  const merged: ChatDeliveredArtifact[] = []
  for (const delivery of deliveries) {
    for (const artifact of delivery.artifacts) {
      if (seen.has(artifact.id)) continue
      seen.add(artifact.id)
      merged.push(artifact)
    }
  }
  return merged
}

// Only this leaf needs the router state. Changing pages should neither project
// the retained transcript again nor replace every row's branch handler.
function MessageRouteSync({ searchSessionId, jump, openBranchRoute }: {
  searchSessionId: string | null
  jump: ReturnType<typeof usePrototypeMessageNavigation>['jump']
  openBranchRoute: RefObject<((id: string) => void) | null>
}) {
  const navigate = useNavigate()
  useImperativeHandle(openBranchRoute, () => (id: string) => {
    navigate('/', { state: { hbsSessionId: id } })
  }, [navigate])
  const location = useLocation()
  const lastSearchJump = useRef<string | null>(null)
  useEffect(() => {
    const target: unknown = location.state
    if (lastSearchJump.current === location.key || !searchSessionId
      || !target || typeof target !== 'object' || !('hbsSessionId' in target) || target.hbsSessionId !== searchSessionId
      || !('hbsMessageId' in target) || typeof target.hbsMessageId !== 'string') return
    const id = target.hbsMessageId
    const frame = requestAnimationFrame(() => {
      lastSearchJump.current = location.key
      jump(id)
    })
    return () => cancelAnimationFrame(frame)
  }, [jump, location, searchSessionId])
  return null
}

export const PrototypeMessageStream = memo(function PrototypeMessageStream({ sessionId, messages: supplied, visible = true, compact = false, readOnly = false, virtualizeReadOnly = false, findActive = false, generating, taskActivity, composerScope = 'main', scrollControlsRef, onScrolledUpChange }: { sessionId: string | null; messages?: readonly ChatMessage[]; compact?: boolean; visible?: boolean; readOnly?: boolean; virtualizeReadOnly?: boolean; findActive?: boolean; generating?: boolean; taskActivity?: RunStatusTasks; composerScope?: ChatComposerScope; scrollControlsRef?: RefObject<PrototypeMessageScrollControls | null>; onScrolledUpChange?: (up: boolean) => void }) {
  const uiText = usePrototypeText()
  const { notify } = usePrototypeUi()
  const openBranchRoute = useRef<((id: string) => void) | null>(null)
  const control = useChatTurnControl(sessionId, visible && !readOnly)
  const goals = useMemo(() => {
    const history = control.snapshot?.goalHistory ?? []
    const current = control.snapshot?.goal
    return (current && !history.some(goal => goal.id === current.id) ? [...history, current] : history).map(goal => ({
      ...goal, anchorMessageId: goal.status === 'achieved' || goal.status === 'ended' ? goal.anchorMessageId ?? goal.sourceMessageId : goal.sourceMessageId,
    }))
  }, [control.snapshot?.goal, control.snapshot?.goalHistory])
  const { messages: historyMessages, history } = useSessionMessageSnapshot(sessionId, visible, supplied)
  const sourceMessages = useVideoReceipts(sessionId, historyMessages, visible)
  const transcriptWindow = useSessionTranscriptWindow({ sessionId, scope: composerScope, visible, enabled: !readOnly && !supplied, messages: sourceMessages, history })
  const pendingTurn = usePendingUserTurn(composerScope, visible && !readOnly && !supplied ? sessionId : null)
  const pendingRetry = usePendingRetry(visible && !readOnly ? sessionId : null)
  const projectedQueueItems = useMemo(() => {
    if (!visible || readOnly || supplied || !sessionId || control.snapshot?.sessionId !== sessionId) return []
    return collectInStreamProjectedQueueItems(control.snapshot).filter(
      item => !sourceMessages.some(message => message.id === item.send.userTurn.messageId),
    )
  }, [control.snapshot, readOnly, sessionId, sourceMessages, supplied, visible])
  const pendingTurnMatched = useMemo(
    () => Boolean(
      pendingTurn && (
        sourceMessages.some(
          message => message.id === pendingTurn.message.id
            || (message.role === 'user' && message.timestamp >= pendingTurn.createdAt && message.content === pendingTurn.message.content),
        )
        || projectedQueueItems.some(item => item.send.userTurn.messageId === pendingTurn.message.id)
      ),
    ),
    [pendingTurn, projectedQueueItems, sourceMessages],
  )
  const optimisticTurns = useMemo(() => {
    if (!visible || readOnly || supplied) return []
    const turns: Array<{
      readonly message: ChatMessage
      readonly replacesMessageId?: string
      readonly queuedSteerItem?: ChatQueuedMessage
    }> = projectedQueueItems.map(item => ({
      message: buildQueuedImmediateUserTurnMessage({ createdAt: item.createdAt, userTurn: item.send.userTurn }),
      ...(item.replaces ? { replacesMessageId: item.replaces } : {}),
      ...(item.status === 'queued' && item.mode === 'steer' ? { queuedSteerItem: item } : {}),
    }))
    if (pendingTurn && !pendingTurnMatched) {
      turns.push({
        message: pendingTurn.message,
        ...(pendingTurn.replacesMessageId ? { replacesMessageId: pendingTurn.replacesMessageId } : {}),
      })
    }
    return turns
  }, [pendingTurn, pendingTurnMatched, projectedQueueItems, readOnly, supplied, visible])
  const optimisticIds = useMemo(() => new Set(optimisticTurns.map(turn => turn.message.id)), [optimisticTurns])
  const queuedSteerByMessageId = useMemo(() => {
    const map = new Map<string, ChatQueuedMessage>()
    for (const turn of optimisticTurns) {
      if (turn.queuedSteerItem) map.set(turn.message.id, turn.queuedSteerItem)
    }
    return map
  }, [optimisticTurns])
  useEffect(() => {
    if (pendingTurn && sourceMessages.some(
      message => message.id === pendingTurn.message.id
        || (message.role === 'user' && message.timestamp >= pendingTurn.createdAt && message.content === pendingTurn.message.content),
    )) {
      clearPendingUserTurn(composerScope, pendingTurn.message.id)
    }
  }, [composerScope, pendingTurn, sourceMessages])
  const effectiveSourceMessages = useMemo(() => {
    if (optimisticTurns.length === 0 || transcriptWindow.hasNewer) return transcriptWindow.messages
    const firstReplaceId = optimisticTurns[0]?.replacesMessageId
    const base = firstReplaceId
      ? (() => {
          const replaceIndex = transcriptWindow.messages.findIndex(message => message.id === firstReplaceId)
          return replaceIndex >= 0 ? transcriptWindow.messages.slice(0, replaceIndex) : transcriptWindow.messages
        })()
      : transcriptWindow.messages
    return [...base, ...optimisticTurns.map(turn => turn.message)]
  }, [optimisticTurns, transcriptWindow.hasNewer, transcriptWindow.messages])
  const messages = useMemo(() => {
    try {
      return hydrateRuntimeCapabilityChains(effectiveSourceMessages)
    } catch {
      return effectiveSourceMessages
    }
  }, [effectiveSourceMessages])
  const currentMessages = useRef(messages); currentMessages.current = messages
  const getMessages = useCallback(() => currentMessages.current, [])
  const session = useWorkbenchStore((state) => selectSessionById(state, sessionId))
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const worktrees = useWorkbenchStore((state) => state.sessionWorktrees)
  const workspace = session ? resolveSessionBoundWorkspace(session, workspaces, session.metadata?.preferredUseWorktree === false ? {} : worktrees)?.path ?? session.workspacePath : undefined
  const visibleMessages = useMemo(() => messages.filter((message) => !isInlineTraceSystemMessage(message)), [messages])
  // W19 编辑前的版本：每次替换都记着「是哪条新消息换下了它」（committedMessageId），沿这条链往回串，早 → 晚。
  // 时间线里不再有回退标记行，入口只在替换过别的版本的那条消息的工具条上
  const versionsByMessage = useMemo(() => {
    const result = new Map<string, SessionHistoryRewindMarker[]>()
    if (readOnly) return result
    const byReplacement = new Map<string, SessionHistoryRewindMarker>()
    for (const marker of history?.rewindStatus?.markers ?? []) if (marker.status === 'committed' && marker.committedMessageId) byReplacement.set(marker.committedMessageId, marker)
    for (const messageId of byReplacement.keys()) {
      const chain: SessionHistoryRewindMarker[] = []
      for (let marker = byReplacement.get(messageId); marker && !chain.includes(marker); marker = byReplacement.get(marker.userMessageId)) chain.unshift(marker)
      if (chain.length) result.set(messageId, chain)
    }
    return result
  }, [history?.rewindStatus?.markers, readOnly])
  // 同一轮里连续的 assistant 消息拼成一条回复；清空上下文的分界线之后另起一条。
  const goalAnchors = useMemo(() => new Set(goals.map(goal => goal.anchorMessageId)), [goals])
  const breakAfter = useCallback((message: ChatMessage) => goalAnchors.has(message.id) || Boolean(readChatContextReset(message.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY])), [goalAnchors])
  const hasVoiceCallMessages = useMemo(
    () => messages.some((message) => Boolean(readLiveVoiceCallTurnMetadata(message.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]))),
    [messages],
  )
  const voiceTranscriptMode = useLiveVoiceTranscriptMode(hasVoiceCallMessages)
  const activeVoiceCallId = useActiveLiveVoiceCallIdForSession(readOnly ? null : sessionId)
  const previousProjection = useRef<PrototypeMessageProjection | undefined>(undefined)
  const projection = useMemo(() => {
    const cachedPrevious = !readOnly && !supplied && sessionId
      ? peekSessionViewMemory(composerScope, sessionId)?.projection
      : previousProjection.current
    const next = projectPrototypeMessages(messages, breakAfter, cachedPrevious, {
      voiceTranscriptMode,
      activeVoiceCallId,
      boundaryAnchors: goalAnchors,
    })
    previousProjection.current = next
    if (!readOnly && !supplied && sessionId) {
      updateSessionViewMemory(composerScope, sessionId, { projection: next })
    }
    return next
  }, [activeVoiceCallId, breakAfter, composerScope, goalAnchors, messages, readOnly, sessionId, supplied, voiceTranscriptMode])
  const blocks = projection.blocks
  const rawLiveMessages = transcriptWindow.detached || transcriptWindow.settling ? sourceMessages : messages
  const liveMessages = useMemo(
    () => queuedSteerByMessageId.size ? rawLiveMessages.filter(message => !queuedSteerByMessageId.has(message.id)) : rawLiveMessages,
    [queuedSteerByMessageId, rawLiveMessages],
  )
  const generatingTurn = generating ?? liveMessages.some(isAssistantActivityInFlight)
  const viewport = usePrototypeMessageViewport({ sessionId, composerScope, persistMemory: !readOnly && !supplied, projection, visible, readOnly, virtualizeReadOnly, findActive, scrollControlsRef, onScrolledUpChange,
    historyWindow: transcriptWindow.enabled ? transcriptWindow : undefined })
  const anchor = useRef<HTMLSpanElement>(null)
  const openBranch = useCallback(async (branchId: string, rendererHydrated: boolean) => {
    // A late save should not pull the user back after leaving this conversation.
    if (anchor.current?.dataset.hbsLiveConversation !== sessionId) return
    const current = useWorkbenchStore.getState()
    if (composerScope === 'side') {
      if ((current.workbenchPanel.sessionId ?? current.currentSessionId) !== sessionId) return
      current.setWorkbenchPanelSession(branchId)
      if (!rendererHydrated) notify(uiText('分叉已保存，列表仍在同步。'), 'warning')
      return
    }
    if (current.currentSessionId !== sessionId || current.activeView !== 'chat') return
    const outcome = await current.switchSession(branchId, { preserveActiveView: true }).catch(() => 'unavailable' as const)
    const latest = useWorkbenchStore.getState()
    if (outcome === 'unavailable' && latest.currentSessionId === sessionId) {
      notify(uiText('分叉已保存，暂时无法自动打开。'), 'warning')
    } else if (outcome === 'activated' && latest.currentSessionId === branchId && latest.activeView === 'chat') {
      openBranchRoute.current?.(branchId)
    }
  }, [composerScope, notify, sessionId, uiText])
  const navigation = usePrototypeMessageNavigation({ anchor, sessionId, visible, compact, readOnly, blocks, viewport,
    seekMessage: transcriptWindow.enabled ? transcriptWindow.around : undefined,
    hasOlderPage: transcriptWindow.enabled ? transcriptWindow.hasOlder : undefined })
  const selection = usePrototypeMessageSelection({ anchor, sessionId, visible, compact, readOnly })
  const lastAutoUnderfillCursor = useRef<string | null>(null)
  useEffect(() => {
    if (!visible || !sessionId || supplied || readOnly) return
    if (!history) {
      void useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
      return
    }
    if (!history.hasMore || history.loading || transcriptWindow.detached || transcriptWindow.loading || !viewport.underfilled) return
    if (countTranscriptVisualUnits(sourceMessages, readChatMessageCoalescedVoiceCallId) >= RETAINED_TRANSCRIPT_MESSAGE_COUNT) return
    const cursorKey = `${sessionId}:${history.historyRevision ?? -1}:${history.oldestMessageId ?? ''}`
    if (lastAutoUnderfillCursor.current === cursorKey) return
    lastAutoUnderfillCursor.current = cursorKey
    void useWorkbenchStore.getState().loadOlderMessagesForSession(sessionId)
  }, [history, readOnly, sessionId, sourceMessages, supplied, transcriptWindow.detached, transcriptWindow.loading, viewport.underfilled, visible])
  const running = liveMessages.some((message) => message.role === 'assistant' && message.isComplete === false)
  // 手动压缩是一次要等几秒的模型调用；进行中只在活的消息流尾部占一行，完成后由 Core 落下的压缩摘要接替。
  const manualCompacting = useManualContextCompactionActivity(readOnly ? null : sessionId)
  const autoCompacting = useAutoContextCompactionActivity(readOnly ? null : sessionId)
  const compacting = Boolean(manualCompacting || autoCompacting)
  const interruptions = useSessionConversationInterruptions(readOnly ? null : sessionId)
  const pending = useMemo(() => pendingInterruptionEntries(interruptions.approvals.current, interruptions.clarifications), [interruptions.approvals.current, interruptions.clarifications])
  const pendingInterruptions = pending.length ? pending : NO_PENDING_INTERRUPTIONS
  const anchored = useInterruptionTimeline(sessionId, visibleMessages, pendingInterruptions, visible && !readOnly)
  const interruptionAnchors = anchored.length ? anchored : NO_INTERRUPTION_ANCHORS
  const anchorsByMessage = useMemo(() => groupByAnchor(interruptionAnchors, request => request.anchor.messageId), [interruptionAnchors])
  const goalsByMessage = useMemo(() => groupByAnchor(goals, goal => goal.anchorMessageId), [goals])
  const renderPending = useCallback((id: string, standalone = false) => {
    const request = pendingInterruptions.find(request => request.id === id)
    return request ? <PrototypeInterruptionCapsule key={id} request={request} peers={pendingInterruptions.map(entry => entry.id)} standalone={standalone} /> : null
  }, [pendingInterruptions])
  const retryingTurn = Boolean(pendingRetry)
  const observedBusyRetry = useRef<typeof pendingRetry>(null)
  useEffect(() => {
    if (!sessionId || !pendingRetry || pendingRetry.phase === 'requesting') return
    const targetIndex = sourceMessages.findIndex((message) => message.id === pendingRetry.targetMessageId)
    const supersededBySettledMessage = targetIndex >= 0 && sourceMessages.slice(targetIndex + 1).some((message) => message.isComplete !== false)
    if (generatingTurn || control.snapshot?.active) observedBusyRetry.current = pendingRetry
    if (supersededBySettledMessage || (observedBusyRetry.current === pendingRetry && !generatingTurn && !control.snapshot?.active)) {
      clearPendingRetry(sessionId, pendingRetry.targetMessageId)
    }
  }, [control.snapshot?.active, generatingTurn, pendingRetry, sessionId, sourceMessages])
  const activeTasks = taskActivity?.sessionId === sessionId && taskActivity.tasks.some((task) => task.section === 'active')
  const controlActive = Boolean(control.snapshot?.sessionId === sessionId && control.snapshot?.active)
  const turnActive = generatingTurn || controlActive || retryingTurn || activeTasks || Boolean(interruptions.approvals.current || interruptions.clarifications.current)
  let latestUserIndex = liveMessages.length - 1
  while (latestUserIndex >= 0 && liveMessages[latestUserIndex].role !== 'user') latestUserIndex--
  const currentTurnIds = new Set(liveMessages.slice(latestUserIndex + 1).map((message) => message.id))
  // W18：只有时间线里最后一条用户消息能编辑（更早的不出编辑钮，想改就从回复上分叉）；没有输入器接得住编辑的地方也不出
  const editing = useChatMessageEditing(composerScope, readOnly ? null : sessionId)
  const editableId = !readOnly && editing.available && queuedSteerByMessageId.size === 0 ? liveMessages[latestUserIndex]?.id : undefined
  const renderGoal = useCallback((goal: typeof goals[number]) => <PrototypeGoalHistory key={goal.id} goal={goal} pending={control.pending}
    {...!readOnly && control.available && goal.status !== 'achieved' && goal.status !== 'ended' ? { onMarkAchieved: () => control.request({ type: 'goal_action', action: 'achieved', sessionId: goal.sessionId, goalId: goal.id, expectedIntentRevision: goal.intentRevision }) } : {}} />, [control.available, control.pending, control.request, readOnly])
  const trailing = useCallback((message: ChatMessage) => {
    const reset = readChatContextReset(message.meta?.[CHAT_CONTEXT_RESET_METADATA_KEY])
    return <>{message.role !== 'assistant' && anchorsByMessage.get(message.id)?.map(request => renderPending(request.id, true))}{goalsByMessage.get(message.id)?.map(renderGoal)}{reset && <HistoryBoundaryTemplate id={`context-reset:${reset.checkpointId}`} label={uiText('上下文已清空 · 此前历史保留')} />}</>
  }, [anchorsByMessage, goalsByMessage, renderGoal, renderPending, uiText])
  const footer = visible && !readOnly ? <PrototypeRunStatus sessionId={sessionId} messages={liveMessages} running={generatingTurn || controlActive} compacting={compacting} taskActivity={taskActivity} /> : null
  const pageLoading = transcriptWindow.loading || Boolean(history?.loading)
  const pageEdge = (direction: 'older' | 'newer') => pageLoading
    ? <div className="hbs-transcript-page-edge hbs-transcript-page-edge--loading" data-hbs-transcript-page={direction} data-loading="1" role="status" aria-live="polite" aria-label={uiText(direction === 'older' ? '正在加载更早的消息' : '正在加载较新的消息')}><span className="hbs-transcript-edge-dots" aria-hidden="true"><i /><i /><i /></span></div>
    : <div className="hbs-transcript-page-edge" data-hbs-transcript-page={direction} aria-hidden="true" />
  const firstIndex = viewport.indexes[0] ?? 0
  let previousEnd = firstIndex
  return <ApprovalReviewProvider sessionId={sessionId} messages={messages} live={visible && !readOnly}><PrototypeMessageJumpContext.Provider value={navigation.jump}><TranscriptSurfaceVisibleContext.Provider value={visible}><TranscriptRegionWindowContext.Provider value={viewport.windowLongReplies}><SessionMediaProvider blocks={blocks} scope={composerScope} sessionId={sessionId} readOnly={readOnly}>
    <MessageRouteSync searchSessionId={visible && !compact && !readOnly && !supplied ? sessionId : null} jump={navigation.jump} openBranchRoute={openBranchRoute} />
    {visible && <SceneReferenceHost key={sessionId} target={{ sessionId, scope: composerScope }} readOnly={readOnly} />}
    <span ref={anchor} hidden data-hbs-message-stream={sessionId ?? ''} data-hbs-live-conversation={visible && !readOnly ? sessionId : undefined} />{interruptionAnchors.filter(request => !request.anchor.messageId).map(request => renderPending(request.id, true))}{transcriptWindow.enabled && transcriptWindow.hasOlder && pageEdge('older')}<div ref={viewport.root} data-hbs-message-viewport="" data-hbs-transcript-first-message={messages[0]?.id} data-hbs-transcript-message-count={messages.length} style={{ overflowAnchor: 'none' }}>{viewport.offsets[firstIndex] > 0 && <div aria-hidden="true" style={{ height: viewport.offsets[firstIndex] }} />}{viewport.indexes.map((index) => {
    const row = blocks[index]
    const spacer = viewport.offsets[index] - viewport.offsets[previousEnd]
    previousEnd = index + 1
    const pendingSteerItem = !readOnly ? queuedSteerByMessageId.get(row.last.id) : undefined
    return <Fragment key={JSON.stringify([sessionId, readOnly, row.id])}>{spacer > 0 && <div aria-hidden="true" style={{ height: spacer }} />}
      <TranscriptBlock row={row} mount={viewport.mount} presentation={viewport.presentation} optimistic={optimisticIds.has(row.id)}
        visible={visible} workspace={workspace} sessionId={sessionId} composerScope={composerScope} readOnly={readOnly}
        currentTurn={currentTurnIds.has(row.last.id)} latestRow={liveMessages.at(-1)?.id === row.last.id} running={running}
        turnActive={turnActive} generatingTurn={generatingTurn} retryingTurn={retryingTurn} openBranch={openBranch}
        interruptionAnchors={interruptionAnchors} pendingInterruptions={pendingInterruptions} trailing={trailing} getMessages={getMessages}
        pendingSteerItem={pendingSteerItem} editable={Boolean(pendingSteerItem && editing.available) || row.last.id === editableId} editing={editing.edit?.messageId === row.last.id} versions={versionsByMessage.get(row.last.id) ?? NO_VERSIONS} />
    </Fragment>
  })}{viewport.offsets[blocks.length] - viewport.offsets[previousEnd] > 0 && <div aria-hidden="true" style={{ height: viewport.offsets[blocks.length] - viewport.offsets[previousEnd] }} />}</div>{manualCompacting && <div data-hbs-compacting={sessionId ?? ''}><AssistantMessageTemplate values={{ replyId: `compacting:${manualCompacting.operationId}`, sessionId: sessionId ?? undefined }} slots={{ Body: <PrototypeActivityFold title={uiText('正在压缩上下文…')} icon="context"><div style={COMPACTING_HINT_STYLE}>{uiText('压缩是一次额外的模型调用，完成后这里会换成压缩摘要。')}</div></PrototypeActivityFold> }} /></div>}
    {!transcriptWindow.hasNewer && goals.filter(goal => goal.status !== 'achieved' && goal.status !== 'ended' && !visibleMessages.some(message => message.id === goal.anchorMessageId)).map(renderGoal)}
    {interruptionAnchors.filter(request => request.anchor.messageId && !visibleMessages.some(message => message.id === request.anchor.messageId)).map(request => renderPending(request.id, true))}
    {transcriptWindow.hasNewer && pageEdge('newer')}
    {visible && !readOnly && <PluginRuntimeActivities sessionId={sessionId} scope={composerScope} />}
    {footer}
    {navigation.rail}{selection.toolbar}</SessionMediaProvider></TranscriptRegionWindowContext.Provider></TranscriptSurfaceVisibleContext.Provider></PrototypeMessageJumpContext.Provider></ApprovalReviewProvider>
})

const TranscriptBlock = memo(function TranscriptBlock({ row, mount, presentation, optimistic, visible, workspace, sessionId, composerScope,
  readOnly, currentTurn, latestRow, running, turnActive, generatingTurn, retryingTurn, openBranch, interruptionAnchors, pendingInterruptions,
  trailing, getMessages, pendingSteerItem, editable, editing, versions }: {
  row: PrototypeMessageBlock; mount: ReturnType<typeof usePrototypeMessageViewport>['mount']; presentation: Map<string, unknown>
  optimistic: boolean; visible: boolean; workspace?: string; sessionId: string | null; composerScope: ChatComposerScope
  readOnly: boolean; currentTurn: boolean; latestRow: boolean; running: boolean; turnActive: boolean; generatingTurn: boolean; retryingTurn: boolean
  openBranch: (id: string, hydrated: boolean) => Promise<void>; interruptionAnchors: readonly AnchoredInterruption[]
  pendingInterruptions: readonly PendingInterruption[]; trailing: (message: ChatMessage) => React.ReactNode
  getMessages: () => readonly ChatMessage[]; pendingSteerItem?: ChatQueuedMessage; editable: boolean; editing: boolean; versions: readonly SessionHistoryRewindMarker[]
}) {
  const uiText = usePrototypeText()
  const block = row.block
  const body = (() => {
    if (block.kind === 'voice-call') {
      return <><LiveVoiceTranscriptCard sessionId={sessionId} callId={block.callId} callStartedAt={block.callStartedAt} channelBadge={block.channelBadge} messages={block.messages} turns={block.turns} />{trailing(row.last)}</>
    }
    if (block.kind === 'reply') {
      const last = block.members[block.members.length - 1]
      const retryingReply = !readOnly && currentTurn && (retryingTurn || (generatingTurn && last.isComplete !== false))
      return <><ReplyGroup interruptionAnchors={interruptionAnchors} pendingInterruptions={pendingInterruptions} members={block.members} sessionId={sessionId} workspace={workspace} bound={row.bound} artifacts={row.artifacts} deliveries={row.deliveries} uiDeliveries={row.uiDeliveries ?? []} editedFiles={row.editedFiles ?? []} sources={row.sources} readOnly={readOnly} surfaceVisible={visible} composerScope={composerScope} active={!readOnly && (block.members.some(isAssistantActivityInFlight) || turnActive && currentTurn)} retrying={retryingReply} canRetry={!running && !retryingReply && latestRow} openBranch={openBranch} />{trailing(last)}</>
    }
    const message = block.message
    return <><ChatReferenceWorkspaceContext.Provider value={row.bound.get(message.id) ?? workspace}><Message visible={visible} optimistic={optimistic} message={message} sessionId={sessionId} workspaceRoot={row.bound.get(message.id) ?? workspace} summary={row.summary} getMessages={getMessages} readOnly={readOnly}
      composerScope={composerScope} pendingSteerItem={pendingSteerItem} editable={editable} editing={editing} generating={generatingTurn} versions={versions} /></ChatReferenceWorkspaceContext.Provider>{trailing(message)}</>
  })()
  return <MeasuredMessageBlock id={row.id} optimistic={optimistic} mount={mount}><MessagePresentationScope values={presentation} name={row.id}><WorkbenchErrorBoundary boundaryName={`message-block:${row.id}`} resetKeys={[row.id, row.last.content, row.last.isComplete]} fallbackRender={({ error, reset }) => <div role="alert" data-hbs-message-error={row.id} style={{ padding: '10px 12px', margin: '6px 0', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--surface-2)', color: 'var(--text-secondary)', fontSize: 12.5, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}><span>{uiText('此条消息渲染异常，已单独隔离')}{error.message ? `：${error.message}` : ''}</span><button type="button" onClick={reset} style={{ flex: 'none', padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'transparent', color: 'var(--text-primary)', cursor: 'pointer', fontSize: 12 }}>{uiText('重试')}</button></div>}>{body}</WorkbenchErrorBoundary></MessagePresentationScope></MeasuredMessageBlock>
})

function MeasuredMessageBlock({ id, optimistic, mount, children }: {
  id: string; optimistic: boolean; mount: (id: string, element: HTMLDivElement | null) => void; children: React.ReactNode
}) {
  const attach = useCallback((element: HTMLDivElement | null) => mount(id, element), [id, mount])
  return <div ref={attach} data-hbs-message-block={id} data-hbs-optimistic-turn={optimistic ? '1' : undefined} style={{ display: 'flow-root', contain: 'layout style' }}>{children}</div>
}

const Message = memo(function Message({ visible, optimistic, message, sessionId, workspaceRoot, summary, getMessages, readOnly, composerScope = 'main', pendingSteerItem, editable = false, editing = false, generating = false, versions = NO_VERSIONS }: { visible: boolean; optimistic: boolean; message: ChatMessage; sessionId: string | null; workspaceRoot?: string; summary: string; getMessages: () => readonly ChatMessage[]; readOnly: boolean; composerScope?: ChatComposerScope; pendingSteerItem?: ChatQueuedMessage; editable?: boolean; editing?: boolean; generating?: boolean; versions?: readonly SessionHistoryRewindMarker[] }) {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const busy = useRef(false)
  const [pending, setPending] = useState(false)
  const [confirmation, setConfirmation] = useState<ChatTurnWriteEffects | null>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const parts = useMemo(() => buildChatRenderParts(message), [message])
  const text = message.content?.trim() ? message.content : ''
  const { copied, copy } = useCopyFeedback(text)
  const closeVersions = useCallback(() => setVersionsOpen(false), [])
  // 最后一个版本删掉后入口随之消失，浮层也不能在下一次有版本时自己弹回来
  useEffect(() => { if (!versions.length) setVersionsOpen(false) }, [versions.length])
  if (message.role !== 'user') return parts.length ? <AssistantMessageTemplate values={{ replyId: message.id, sessionId: sessionId ?? undefined }} slots={{ Body: <PrototypeActivityFold title={uiText('会话记录')}>{parts.map((part) => <MessagePresentationScope key={part.key} name={part.key}><Part cacheSyntax={message.isComplete !== false} part={part} workspaceRoot={workspaceRoot} sessionId={sessionId ?? undefined} /></MessagePresentationScope>)}</PrototypeActivityFold> }} /> : null
  const run = async (operation: () => Promise<unknown>) => {
    if (busy.current) return
    busy.current = true; setPending(true)
    try { await operation() } catch (failure) { ui.notify(failure instanceof Error ? failure.message : String(failure), 'error') }
    finally { busy.current = false; setPending(false) }
  }
  // W18 编辑 = 发送时替换：这里只把内容放回输入器，时间线不动。正在生成时先停止（和输入器的停止钮同一个动作）；
  // 这一轮自己写过文件或执行过命令，就先确认一次
  const edit = () => { if (!sessionId) return; void run(async () => {
    const composer = chatMessageEditComposer(composerScope, sessionId)
    if (!composer) return
    if (pendingSteerItem) {
      await composer.editQueued?.(pendingSteerItem)
      return
    }
    if (generating) await composer.stop()
    const state = useWorkbenchStore.getState()
    const latest = sessionId === state.currentSessionId ? state.messages : state.messagesBySession[sessionId] ?? getMessages()
    const effects = collectTurnWriteEffects(hydrateRuntimeCapabilityChains(latest), message.id)
    if (effects.files.length || effects.commands.length) setConfirmation(effects)
    else {
      const attachments = await readHistoryAttachmentsForEdit(sessionId, message.id, message.attachments)
      if (chatMessageEditComposer(composerScope, sessionId) === composer) composer.begin(message.id, buildMessageEditDraft({ ...message, attachments }))
    }
  }) }
  const confirmEdit = (note: boolean) => {
    const effects = confirmation
    setConfirmation(null)
    const composer = sessionId ? chatMessageEditComposer(composerScope, sessionId) : undefined
    if (!effects || !composer || !sessionId) return
    void run(async () => {
      const attachments = await readHistoryAttachmentsForEdit(sessionId, message.id, message.attachments)
      if (chatMessageEditComposer(composerScope, sessionId) === composer) {
        composer.begin(message.id, buildMessageEditDraft({ ...message, attachments }, note ? [buildEditRevisionNoteQuote(effects, message.id, uiText)] : []))
      }
    })
  }
  const timestamp = new Date(message.timestamp).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const tooltip = ui.tip(new Date(message.timestamp).toLocaleString())
  const editTip = ui.tip(uiText(pendingSteerItem ? '取回输入框编辑' : '停止并编辑'))
  const versionsTip = ui.tip(uiText('编辑前的版本 · {{count}} 个', { count: versions.length }))
  const toolbar = <MessageToolbarTemplate slots={{followUp: !readOnly && !optimistic && !pendingSteerItem && !editing && sessionId ? <SecretaryShare sessionId={sessionId} messageId={message.id} /> : null}} values={{ show: true, isUser: true, mode: 'hover', hasAt: true, at: timestamp, tipEnter: tooltip.enter, tipLeave: tooltip.leave, copied, copy: () => { void copy(() => navigator.clipboard.writeText(text)).catch(failure => ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')) },
    // 点下去这颗钮就换成「编辑中 ×」，悬停提示得在点击时先收
    editOn: editable && !pending, edit: () => { editTip.leave(); edit() }, ...(pendingSteerItem || generating ? { editEnter: editTip.enter, editLeave: editTip.leave } : {}),
    editing, cancelEdit: () => { if (sessionId) chatMessageEditComposer(composerScope, sessionId)?.cancel() },
    versions: readOnly ? 0 : versions.length, openVersions: () => { versionsTip.leave(); setVersionsOpen(true) }, versionsEnter: versionsTip.enter, versionsLeave: versionsTip.leave,
  }} />
  const displayUserText = useDisplayRegexProjection(text, { workspaceRoot })
  return <><UserMessageTemplate values={{ turnId: message.id, sessionId: sessionId ?? undefined, turnLabel: text || uiText('附件与引用'), turnSummary: summary, bubbleBg: 'var(--bubble)', bubbleBorder: editing ? EDITING_BORDER : '1px solid transparent' }} slots={{ Attachments: <PrototypeSentAttachments deliveryContext={{ scope: composerScope, visible, readOnly, pending: optimistic || Boolean(pendingSteerItem) }} message={message} sessionId={sessionId ?? ''} workspaceRoot={workspaceRoot} />, Body: text ? <PrototypeUserBody text={displayUserText} fade="var(--bubble)" sessionId={sessionId ?? undefined} /> : null, Toolbar: toolbar }} />
    {confirmation && <PrototypeEditConfirmation effects={confirmation} onCancel={() => setConfirmation(null)} onConfirm={confirmEdit} />}
    {versionsOpen && sessionId && versions.length > 0 && <Suspense fallback={null}><PrototypeEditVersions sessionId={sessionId} versions={versions} onClose={closeVersions} renderMessages={(archived) => <PrototypeMessageStream sessionId={sessionId} messages={archived} readOnly compact />} /></Suspense>}
  </>
})

function buildReplyCopyText(inline: readonly ReplyTimelineEntry[], t: ReturnType<typeof useI18n>['t']): string {
  const textParts = inline.flatMap((entry) => entry.part.type === 'text' && entry.part.content.trim() ? [visibleCitationText(entry.part.content).text] : [])
  if (textParts.length === 1) return textParts[0]
  if (textParts.length > 1) return textParts.map((content) => content.trim()).join('\n\n')
  return inline.flatMap((entry) => {
    if (entry.part.type === 'turn-error') return [entry.part.error.message]
    if (entry.part.type === 'provider-incomplete') return [entry.part.incomplete.message ?? entry.part.incomplete.reason]
    if (entry.part.type === 'activity-timeline') return [describeActivityRun(entry.part.items, t).title]
    return []
  }).map((content) => content.trim()).filter(Boolean).join('\n\n')
}

function timelineEntryHasFileEdit(entry: ReplyTimelineEntry): boolean {
  if (entry.part.type !== 'activity-timeline') return false
  for (const item of entry.part.items) {
    if (item.type === 'runtime-capability-chain') {
      if (item.items.some((chainItem) => {
        if (!chainItem.ok || chainItem.status !== 'completed') return false
        const logical = resolveBuiltinToolLogicalName(chainItem.capabilityName)
        return logical === 'file_edit' || logical === 'file_write' || chainItem.capabilityName === 'file_edit' || chainItem.capabilityName === 'file_write'
      })) return true
      continue
    }
    const calls = item.type === 'tool-call' ? [item.toolCall] : item.type === 'tool-group' || item.type === 'plan-tool-chain' ? item.toolCalls : []
    for (const call of calls) {
      if (call.status !== 'completed') continue
      const logical = resolveBuiltinToolLogicalName(call.name)
      const lower = call.name.toLowerCase()
      if (logical === 'file_edit' || logical === 'file_write' || lower === 'file_edit' || lower === 'file_write') return true
    }
  }
  return false
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function extractToolResultData(call: ToolCall): Record<string, unknown> | null {
  let record = parseToolResultRecord(call)
  for (let depth = 0; record && depth < 2 && isPlainRecord(record.data); depth += 1) record = record.data
  return record
}

function buildViewImageTargetKey(
  call: NonNullable<ChatMessage['toolCalls']>[number],
  data: Record<string, unknown> | null,
): string | null {
  const args = isPlainRecord(call.arguments) ? call.arguments : {}
  let rawPath = ''
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) {
      rawPath = value.trim()
      break
    }
  }
  if (!rawPath) return null
  const normalizedPath = rawPath.replace(/\\/gu, '/').replace(/^\.\//u, '').toLowerCase()
  const rawCrop = isPlainRecord(data?.crop) ? data.crop : isPlainRecord(args.crop) ? args.crop : null
  const cropSig = rawCrop
    && typeof rawCrop.x === 'number'
    && typeof rawCrop.y === 'number'
    && typeof rawCrop.width === 'number'
    && typeof rawCrop.height === 'number'
    ? `${rawCrop.unit === 'px' ? 'px' : 'norm'}:${rawCrop.x},${rawCrop.y},${rawCrop.width},${rawCrop.height}`
    : 'full'
  return `${normalizedPath}#${cropSig}`
}

// A text delta replaces the active message, while completed ToolCall objects
// remain immutable. Keep only image fields, never the parsed tool response.
const imageFactsByCall = new WeakMap<ToolCall, ReturnType<typeof projectImageFacts>>()
function projectImageFacts(call: ToolCall) {
  const data = extractToolResultData(call)
  const logical = resolveBuiltinToolLogicalName(call.name) ?? call.name
  const artifact = isPlainRecord(data?.artifact) ? data.artifact : null
  const keyframeCount = logical === 'extract_keyframes' && data?.timesOnly !== true && Array.isArray(data?.frames)
    ? data.frames.filter(isPlainRecord).length
    : 0
  return {
    result: call.result,
    targetKey: logical === 'view_image' ? buildViewImageTargetKey(call, data) : null,
    byteLength: typeof data?.byteLength === 'number' && data.byteLength > 0 ? data.byteLength : undefined,
    imageAvailable: data?.imageAvailable === true,
    keyframeCount,
    generated: call.name === GENERATE_IMAGE_TOOL_NAME || logical === 'generate_image',
    artifactIsImage: artifact?.kind === 'image',
    artifactPath: typeof artifact?.path === 'string' ? artifact.path : '',
    mimeType: typeof data?.mimeType === 'string' ? data.mimeType.trim().toLowerCase() : '',
  }
}

function imageFacts(call: ToolCall) {
  const existing = imageFactsByCall.get(call)
  if (existing && existing.result === call.result) return existing
  const facts = projectImageFacts(call)
  imageFactsByCall.set(call, facts)
  return facts
}

function buildReplyToolCallImageOwners(
  members: readonly ChatMessage[],
  imageDeliveriesByCallId: ReadonlyMap<string, ChatDeliveredArtifact>,
): ReadonlyMap<string, ToolCallImageOwnerEntry> {
  const byteLengthsByViewTarget = new Map<string, Set<number>>()
  const parentCallIdsByMember = new WeakMap<ChatMessage, ReadonlySet<string>>()

  for (const member of members) {
    const parentCallIdsWithChildren = new Set<string>()
    for (const call of member.toolCalls ?? []) {
      if (call.parentCallId) parentCallIdsWithChildren.add(call.parentCallId)
    }
    parentCallIdsByMember.set(member, parentCallIdsWithChildren)
    for (const call of member.toolCalls ?? []) {
      if (call.status !== 'completed' || parentCallIdsWithChildren.has(call.id)) continue
      const { targetKey, byteLength } = imageFacts(call)
      if (!targetKey || byteLength === undefined) continue
      let bucket = byteLengthsByViewTarget.get(targetKey)
      if (!bucket) {
        bucket = new Set<number>()
        byteLengthsByViewTarget.set(targetKey, bucket)
      }
      bucket.add(byteLength)
    }
  }

  const owners = new Map<string, ToolCallImageOwnerEntry>()
  for (const member of members) {
    const parentCallIdsWithChildren = parentCallIdsByMember.get(member)
    let ordinal = 0
    for (const call of member.toolCalls ?? []) {
      if (call.status !== 'completed' || parentCallIdsWithChildren?.has(call.id)) continue
      const facts = imageFacts(call)
      const deliveredImage = imageDeliveriesByCallId.get(call.id)
      const generatedImagePath = deliveredImage?.path ?? facts.artifactPath
      const isGeneratedRasterImage = facts.generated && (Boolean(deliveredImage) || facts.artifactIsImage)
        && facts.mimeType !== 'image/svg+xml'
        && !generatedImagePath.toLowerCase().endsWith('.svg')
      const imageCount = facts.keyframeCount > 0 ? facts.keyframeCount : (facts.imageAvailable || isGeneratedRasterImage ? 1 : 0)
      if (imageCount === 0) continue
      const targetKey = facts.targetKey
      const hasMultipleRevisionsForTarget = Boolean(
        targetKey && (byteLengthsByViewTarget.get(targetKey)?.size ?? 0) > 1,
      )
      const liveUnpersisted = member.historySequence === undefined && member.isComplete === false
      owners.set(call.id, {
        messageId: member.id,
        imageCallOrdinal: ordinal,
        ...(hasMultipleRevisionsForTarget ? { hasMultipleRevisionsForTarget: true } : {}),
        ...(liveUnpersisted ? { liveUnpersisted: true } : {}),
      })
      ordinal += imageCount
    }
  }
  return owners
}

/**
 * 一轮里的所有 assistant 消息渲染成一条回复：Core 每次模型迭代都追加一条消息，
 * 这里把它们的片段接成一条时间线，工具条、产出物与来源只在回复末尾出现一次，看起来像无缝续接。
 */
const ReplyGroup = memo(function ReplyGroup({ members, sessionId, workspace, bound, artifacts, deliveries, uiDeliveries = [], editedFiles = [], sources, readOnly, surfaceVisible = true, composerScope, active, retrying = false, canRetry, interruptionAnchors, pendingInterruptions, openBranch }: { interruptionAnchors: readonly AnchoredInterruption[]; pendingInterruptions: readonly PendingInterruption[]; members: readonly ChatMessage[]; sessionId: string | null; workspace?: string; bound: ReadonlyMap<string, string | undefined>; artifacts: readonly ChatDeliveredArtifact[]; deliveries: readonly TurnArtifactDelivery[]; uiDeliveries?: readonly TurnUiArtifactDelivery[]; editedFiles?: readonly ChatEditedFile[]; sources: readonly WebSource[]; readOnly: boolean; surfaceVisible?: boolean; composerScope: ChatComposerScope; active: boolean; retrying?: boolean; canRetry: boolean; openBranch: (branchId: string, rendererHydrated: boolean) => Promise<void> }) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const busy = useRef(false)
  const last = members[members.length - 1]
  const supersession = useMemo(() => (retrying ? { trailingIncompleteSuperseded: true } : undefined), [retrying])
  const projectMembers = useMemo(createReplyMemberProjector, [])
  const { activeMembers, toolMembers } = useMemo(() => projectMembers(members, supersession), [members, supersession, projectMembers])
  const showDebugImageNotice = useWorkbenchStore(state => resolveRuntimeDisplayMode(sessionId ? selectSessionById(state, sessionId) : null) === 'debug')
  const debugImagePreparation = useMemo(
    () => showDebugImageNotice ? [...activeMembers].reverse().map(member => member.meta?.imagePreparation).find(Boolean) : undefined,
    [activeMembers, showDebugImageNotice],
  )
  const memory = activeMembers.map(member => normalizeProjectMemoryState(member.meta?.projectMemory)).find(Boolean)
  const memoryUnavailable = memory?.status === 'unavailable'
  const projectTimeline = useMemo(createReplyTimelineProjector, [])
  const rawTimeline = useMemo(() => projectTimeline(members, supersession), [projectTimeline, members, supersession])
  const { entries: timeline, after: interruptionsAfter } = useInterruptionPlacement(rawTimeline, interruptionAnchors.filter(request => members.some(member => member.id === request.anchor.messageId)))
  const reviewFor = useApprovalReviewLookup()
  const stoppedByReviewer = activeMembers.some(message => readMessageApprovalReviews(message).some(event => event.review.circuit) || message.toolCalls?.some(call => reviewFor(call)?.circuit))
  // 压缩折叠自己占一行：跑在最前的（压缩发生在这条回复之前）放回复上方，拖在最后的放下方；夹在中间的原位保留。
  const { leading, inline, trailing } = useMemo(() => splitCompactionFolds(timeline), [timeline])
  // 每段联网活动只认领自己搜到 / 读到的来源，叠在那一行尾部；没被任何活动认领的（比如 Provider 原生引用）才回落到回复底部。
  const activitySources = useMemo(() => collectActivitySources(inline), [inline])
  const { imageDeliveriesByCallId, explicitImageDeliveries, imageGenCallIds } = useMemo(() => {
    const callById = new Map<string, ToolCall>()
    const imageGenCallIds = new Set<string>()
    for (const member of toolMembers) {
      for (const call of member.toolCalls ?? []) {
        callById.set(call.id, call)
        if (call.name === GENERATE_IMAGE_TOOL_NAME) {
          imageGenCallIds.add(call.id)
        }
      }
    }
    const imageByCallId = new Map<string, ChatDeliveredArtifact>()
    const explicitImages: Array<{
      readonly delivery: TurnArtifactDelivery
      readonly call: ToolCall | undefined
      readonly artifact: ChatDeliveredArtifact
    }> = []
    for (const delivery of deliveries) {
      const firstArtifact = delivery.artifacts[0]
      if (
        imageGenCallIds.has(delivery.toolCallId)
        && delivery.artifacts.length === 1
        && firstArtifact?.kind === 'image'
      ) {
        imageByCallId.set(delivery.toolCallId, firstArtifact)
        continue
      }
      for (const artifact of delivery.artifacts) {
        if (artifact.kind === 'image') {
          explicitImages.push({
            delivery,
            call: callById.get(delivery.toolCallId),
            artifact,
          })
        }
      }
    }

    return { imageDeliveriesByCallId: imageByCallId, explicitImageDeliveries: explicitImages, imageGenCallIds }
  }, [toolMembers, deliveries])
  const projectPlacement = useMemo(createArtifactPlacementProjector, [])
  const placement = useMemo(() => projectPlacement(inline, deliveries), [projectPlacement, inline, deliveries])
  const generatedMedia = useMemo(() => deliveries.flatMap(delivery =>
    delivery.generatedAudio || delivery.generatedVideo || delivery.generatedScene ? delivery.artifacts : []), [deliveries])
  const interruptedScenes = useMemo(() => toolMembers.flatMap(member => (member.toolCalls ?? []).flatMap(call =>
    model3dRecoveryPending(call) && call.arguments?.delivery !== 'file_only' ? [{ messageId: member.id, call }] : [])), [toolMembers])
  const { placedArtifactsByEntry, compactDeliveriesByEntry, unplacedArtifacts } = useMemo(() => {
    const { byEntryKey, unplaced } = placement
    const retainNonImageDelivery = (delivery: TurnArtifactDelivery): TurnArtifactDelivery | null => {
      if (delivery.generatedAudio || delivery.generatedVideo || delivery.generatedScene) return null
      if (
        imageGenCallIds.has(delivery.toolCallId)
        && delivery.artifacts.length === 1
        && delivery.artifacts[0]?.kind === 'image'
      ) {
        return null
      }
      const nonImage = delivery.artifacts.filter((artifact) => artifact.kind !== 'image')
      return nonImage.length > 0 ? { ...delivery, artifacts: nonImage } : null
    }

    const placed = new Map<string, readonly ChatDeliveredArtifact[]>()
    const compactPlaced = new Map<string, readonly ChatDeliveredArtifact[]>()
    for (const [key, group] of byEntryKey) {
      const merged = mergeDeliveredArtifacts(group)
      if (merged.length) placed.set(key, merged)
      const compactGroup: TurnArtifactDelivery[] = []
      for (const delivery of group) {
        const remaining = retainNonImageDelivery(delivery)
        if (remaining) compactGroup.push(remaining)
      }
      const mergedCompact = mergeDeliveredArtifacts(compactGroup)
      if (mergedCompact.length) compactPlaced.set(key, mergedCompact)
    }

    const remainingUnplaced: TurnArtifactDelivery[] = []
    for (const delivery of unplaced) {
      const remaining = retainNonImageDelivery(delivery)
      if (remaining) remainingUnplaced.push(remaining)
    }
    return {
      placedArtifactsByEntry: placed,
      compactDeliveriesByEntry: compactPlaced,
      unplacedArtifacts: deliveries.length === 0 ? artifacts : mergeDeliveredArtifacts(remainingUnplaced),
    }
  }, [imageGenCallIds, artifacts, deliveries, placement])
  const ownerMessageIdByCallId = useMemo(() => {
    const map = new Map<string, string>()
    for (const member of toolMembers) {
      for (const call of member.toolCalls ?? []) {
        map.set(call.id, member.id)
      }
    }
    return map
  }, [toolMembers])
  const toolCallOwners = useMemo(
    () => buildReplyToolCallImageOwners(toolMembers, imageDeliveriesByCallId),
    [toolMembers, imageDeliveriesByCallId],
  )
  const { turnImageItems, settledTurnImageItems, inFlightImageAnchorPartKey } = useMemo(() => {
    const seen = new Set<string>()
    const generatedItems: EntryImageGenerationItem[] = []
    let lastRunningPartKey: string | null = null
    for (const entry of inline) {
      const entryItems = collectEntryImageGenerationItems(entry.part, imageDeliveriesByCallId, ownerMessageIdByCallId)
      if (!entryItems.length) continue
      if (entryItems.some((candidate) => isRunningToolCall(candidate.call) && !candidate.artifact)) {
        lastRunningPartKey = entry.part.key
      }
      for (const candidate of entryItems) {
        if (seen.has(candidate.call.id)) continue
        seen.add(candidate.call.id)
        generatedItems.push({ ...candidate, deliveryOrigin: 'generate_image' })
      }
    }

    const generatedByNormalizedPath = new Map<string, EntryImageGenerationItem>()
    for (const item of generatedItems) {
      if (!item.artifact) continue
      const normPath = item.artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
      if (normPath) generatedByNormalizedPath.set(normPath, item)
    }

    const explicitItems: EntryImageGenerationItem[] = []
    const explicitIndexByPath = new Map<string, number>()
    for (const { delivery, call, artifact } of explicitImageDeliveries) {
      const normPath = artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
      const matchedGen = normPath ? generatedByNormalizedPath.get(normPath) : undefined
      const sameBytesAsGen = Boolean(
        matchedGen?.artifact
        && (
          (matchedGen.artifact.revision && artifact.revision && matchedGen.artifact.revision === artifact.revision)
          || (
            matchedGen.artifact.byteLength !== undefined
            && artifact.byteLength !== undefined
            && matchedGen.artifact.byteLength === artifact.byteLength
          )
        ),
      )
      const syntheticCall: ToolCall = call ?? {
        id: delivery.toolCallId,
        name: DELIVER_ARTIFACT_TOOL_NAME,
        arguments: { path: artifact.path, name: artifact.name },
        status: 'completed',
      }
      const nextItem: EntryImageGenerationItem = {
        call: syntheticCall,
        artifact,
        deliveryOrigin: 'deliver_artifact',
        ...(sameBytesAsGen && matchedGen?.messageId
          ? { messageId: matchedGen.messageId, ownerCallId: matchedGen.call.id }
          : { messageId: delivery.messageId }),
      }
      if (normPath && explicitIndexByPath.has(normPath)) {
        explicitItems[explicitIndexByPath.get(normPath)!] = nextItem
      } else {
        if (normPath) explicitIndexByPath.set(normPath, explicitItems.length)
        explicitItems.push(nextItem)
      }
    }

    // B1: explicit deliver_artifact(image) items lead the settled turn gallery and dedupe
    // identical-path generate_image outputs; remaining distinct-path generated images follow
    // so kept disk outputs stay visible while archived intermediate drafts are filtered out.
    const settled: EntryImageGenerationItem[] = [...explicitItems]
    for (const item of generatedItems) {
      if (!item.artifact) continue
      const normPath = item.artifact.path.replace(/\\/gu, '/').trim().toLowerCase()
      if (normPath && explicitIndexByPath.has(normPath)) continue
      settled.push(item)
    }

    return {
      turnImageItems: generatedItems,
      settledTurnImageItems: settled,
      inFlightImageAnchorPartKey: lastRunningPartKey,
    }
  }, [explicitImageDeliveries, imageDeliveriesByCallId, inline, ownerMessageIdByCallId])
  const { placedUiByEntry, unplacedUiArtifacts } = useMemo(() => {
    const { byEntryKey, unplaced } = placeUiArtifactDeliveries(inline, uiDeliveries)
    return { placedUiByEntry: byEntryKey, unplacedUiArtifacts: unplaced }
  }, [inline, uiDeliveries])
  const entriesByMember = useMemo(() => {
    const result = new Map<string, MemberEntry[]>()
    const activityOccurrences = new Map<string, number>()
    const tailPinnedStart = Math.max(0, inline.length - 6)
    for (let inlineIndex = 0; inlineIndex < inline.length; inlineIndex += 1) {
      const { messageId, part } = inline[inlineIndex]!
      const presentationKey = part.type === 'activity-timeline' && part.items[0]
        ? `activity:${nextActivityPresentationKey(activityItemIdentity(part.items[0]), activityOccurrences)}`
        : JSON.stringify([messageId, part.key])
      const entry: MemberEntry = {
        part,
        presentationKey,
        ...(inlineIndex >= tailPinnedStart ? { tailPinned: true } : {}),
        sources: activitySources.get(part.key),
        delivered: compactDeliveriesByEntry.get(part.key),
        deliveredUi: placedUiByEntry.get(part.key),
        images: inFlightImageAnchorPartKey === part.key ? turnImageItems : undefined,
        interruptions: interruptionsAfter.get(interruptionEntryKey(messageId, part.key)),
      }
      const group = result.get(messageId)
      if (group) group.push(entry)
      else result.set(messageId, [entry])
    }
    return result
  }, [activitySources, compactDeliveriesByEntry, inFlightImageAnchorPartKey, inline, interruptionsAfter, placedUiByEntry, turnImageItems])
  const leftoverSources = useMemo(() => {
    const claimed = new Set([...activitySources.values()].flat().map((source) => source.id))
    return sources.filter((source) => !claimed.has(source.id))
  }, [activitySources, sources])
  const text = useMemo(() => buildReplyCopyText(inline, t), [inline, t])
  const { copied, copy } = useCopyFeedback(text)
  const run = async (operation: () => Promise<unknown>) => {
    if (busy.current) return
    busy.current = true
    try { await operation() } catch (failure) { ui.notify(failure instanceof Error ? failure.message : String(failure), 'error') }
    finally { busy.current = false }
  }
  const forkWithDraft = async (candidateId?: string, candidateText?: string) => {
    if (!sessionId) return
    const state = useWorkbenchStore.getState(), session = selectSessionById(state, sessionId)
    const preferences = Object.fromEntries(Object.entries(session?.metadata ?? {}).filter(([key]) => key.startsWith('preferred') || key === 'workContext' || key === 'extensionAssistantApp' || key === 'workspaceSlot'))
    const result = await state.cloneMessagesToBranch(sessionId, { title: formatForkSessionTitle(session?.title, uiText('会话'), (baseTitle) => uiText('{{title}} · 分叉', { title: baseTitle })), backendType: session?.backendType, model: session?.model, parentSessionId: sessionId, metadata: { ...preferences, parentSessionId: sessionId, branchedFromMessageId: last.id } }, last.id, candidateId)
    if (candidateText) insertComposerReference({ kind: 'text', text: candidateText }, { sessionId: result.session.id, scope: composerScope })
    await openBranch(result.session.id, result.rendererHydrated === true)
  }
  const fork = () => { void run(() => forkWithDraft()) }
  const showPredictions = () => {
    if (sessionId && !openPredictionHistory(sessionId, composerScope, { messageId: last.id, branch: forkWithDraft })) {
      ui.notify(uiText('当前会话没有可用的预测历史。'), 'info')
    }
  }
  const speechStatus = useReplySpeechStatus(last.id)
  const liveVoiceTurn = useMemo(
    () => readLiveVoiceCallTurnMetadata(last.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]),
    [last.meta],
  )
  const canSpeak = Boolean(text.trim()) && typeof window !== 'undefined' && (
    typeof window.workbench?.synthesizeSpeech === 'function'
    || (Boolean(liveVoiceTurn) && typeof window.workbench?.loadLiveVoiceRecording === 'function')
  )
  const speak = () => {
    void toggleReplySpeech({
      replyId: last.id,
      text,
      sessionId,
      liveVoiceTurn,
      onError: (msg) => ui.notify(msg, 'error'),
    })
  }
  const timestamp = new Date(last.timestamp).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const tooltip = ui.tip(new Date(last.timestamp).toLocaleString())
  const toolbar = <MessageToolbarTemplate slots={{followUp: !readOnly && sessionId ? <><SecretaryShare sessionId={sessionId} messageId={last.id} />{typeof window.workbench?.predictionHistory === 'function' && <button type="button" className="hbs-history-entry" onClick={showPredictions} aria-label={uiText('查看这条回复的预测')} data-hbs-tooltip={uiText('预测历史')}><PredictionHistoryIcon size={14} /></button>}</> : null}} values={{ show: !active, isAssistant: true, mode: 'hover', hasAt: true, at: timestamp, tipEnter: tooltip.enter, tipLeave: tooltip.leave, copied, copy: () => { void copy(() => navigator.clipboard.writeText(text)).catch(failure => ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')) }, hasFork: !readOnly && Boolean(sessionId), fork, hasSpeak: canSpeak, speaking: speechStatus === 'playing', synthesizing: speechStatus === 'synthesizing', speak }} />
  const streaming = last.isComplete === false
  const foldRow = (entry: ReplyTimelineEntry, position: 'before' | 'after') => entry.part.type === 'context-compaction-fold'
    ? <MessagePresentationScope key={entry.part.key} name={`fold:${entry.messageId}:${entry.part.key}`}><div data-hbs-compaction={entry.part.fold.id ?? entry.part.key} style={position === 'before' ? { margin: '0 0 16px' } : { margin: '-12px 0 20px' }}><PrototypeCompactionFold fold={entry.part.fold} workspaceRoot={bound.get(entry.messageId) ?? workspace} sessionId={sessionId ?? undefined} /></div>{interruptionsAfter.get(interruptionEntryKey(entry.messageId, entry.part.key))?.map(id => { const request = pendingInterruptions.find(request => request.id === id); return request ? <PrototypeInterruptionCapsule key={id} request={request} peers={pendingInterruptions.map(entry => entry.id)} /> : null })}</MessagePresentationScope>
    : null
  const surfacePriority = composerScope === 'side' ? 0 : 1
  const artifactTurn = useMemo(() => ({
    group: deliveries.length ? mergeDeliveredArtifacts(deliveries) : artifacts,
    sessionId: sessionId ?? undefined,
    scope: composerScope,
    readOnly, visible: surfaceVisible,
  }), [artifacts, deliveries, composerScope, readOnly, surfaceVisible, sessionId])
  // 已就地交付的产物只在末尾显示汇总入口，图片由画廊负责。
  const summaryArtifacts = compactDeliveriesByEntry.size >= 2
    ? [...compactDeliveriesByEntry.values(), ...(unplacedArtifacts.length ? [unplacedArtifacts] : [])].flat()
    : null
  const themeContext = useOptionalThemePreferences()
  const showTurnEditedFilesSummary = themeContext?.showTurnEditedFilesSummary ?? APPEARANCE_DEFAULTS.showTurnEditedFilesSummary
  // 关闭外观汇总开关、进行中、异常中断末尾、或整轮仅有一处编辑且它已经在回复最末尾时，不在底部重复挂累计编辑汇总行。
  const showEditedFilesRow = useMemo(() => {
    if (!showTurnEditedFilesSummary || editedFiles.length === 0 || active) return false
    const tailPart = inline.at(-1)?.part
    if (tailPart?.type === 'provider-incomplete' || tailPart?.type === 'turn-error') return false
    const editEntries = inline.filter(timelineEntryHasFileEdit)
    if (
      editEntries.length === 1
      && inline.at(-1) === editEntries[0]
      && !placedArtifactsByEntry.has(editEntries[0].part.key)
      && !placedUiByEntry.has(editEntries[0].part.key)
      && turnImageItems.length === 0
      && settledTurnImageItems.length === 0
    ) {
      return false
    }
    return true
  }, [active, editedFiles.length, inline, placedArtifactsByEntry, placedUiByEntry, settledTurnImageItems.length, showTurnEditedFilesSummary, turnImageItems.length])
  const editedFilesRow = showEditedFilesRow
    ? <MessagePresentationScope name="edited-files"><PrototypeEditedFiles files={editedFiles} workspaceRoot={bound.get(last.id) ?? workspace} /></MessagePresentationScope>
    : null
  const bottomFileArtifacts = summaryArtifacts
    ? <MessagePresentationScope name="delivered-artifacts"><PrototypeActivityFold icon="fileVer" title={uiText('本轮 {{count}} 项交付', { count: summaryArtifacts.length })}><PrototypeArtifactList artifacts={summaryArtifacts} workspaceRoot={bound.get(last.id) ?? workspace} sessionId={sessionId ?? undefined} /></PrototypeActivityFold></MessagePresentationScope>
    : unplacedArtifacts.length ? <PrototypeArtifacts artifacts={unplacedArtifacts} workspaceRoot={bound.get(last.id) ?? workspace} sessionId={sessionId ?? undefined} /> : null
  const settledMedia = !active && generatedMedia.length > 0
    ? <PrototypeArtifacts artifacts={generatedMedia} workspaceRoot={bound.get(last.id) ?? workspace} sessionId={sessionId ?? undefined} />
    : null
  const pendingFiles = !active && !readOnly && sessionId && interruptedScenes.length > 0 && typeof window.workbench?.retryModel3dDownload === 'function'
    ? interruptedScenes.map(({ messageId, call }) => <SceneDownloadRetry key={JSON.stringify([sessionId, messageId, call.id])}
        sessionId={sessionId} messageId={messageId} callId={call.id} outputPath={call.arguments?.outputPath} />)
    : null
  const bottomArtifacts = editedFilesRow || bottomFileArtifacts || settledMedia || pendingFiles || unplacedUiArtifacts.length
    ? <>{settledMedia}{pendingFiles}{editedFilesRow}{bottomFileArtifacts}{unplacedUiArtifacts.length > 0 && <PrototypeGenUiCards artifacts={unplacedUiArtifacts} sessionId={sessionId} messageId={last.id} readOnly={readOnly} surfaceVisible={surfaceVisible} surfacePriority={surfacePriority} />}</>
    : null
  const settledImageGallery = !active && inFlightImageAnchorPartKey === null && settledTurnImageItems.length > 0
    ? <PrototypeImageGenerationList items={settledTurnImageItems} workspaceRoot={bound.get(last.id) ?? workspace} sessionId={sessionId ?? undefined} />
    : null
  const onlyFolds = inline.length === 0 && leading.length + trailing.length > 0
  const emptyRetryingShell = retrying && inline.length === 0 && !memoryUnavailable && debugImagePreparation === undefined && !stoppedByReviewer && !bottomArtifacts && !leftoverSources.length
  return <ArtifactTurnContext.Provider value={artifactTurn}><TurnMediaGallery key={JSON.stringify([composerScope, sessionId])} visible={surfaceVisible} readOnly={readOnly}>
    <GenerationHistory messages={toolMembers} sessionId={sessionId} scope={composerScope} visible={surfaceVisible} readOnly={readOnly}>
    <ToolCallImageOwnerContext.Provider value={toolCallOwners}>{leading.map((entry) => foldRow(entry, 'before'))}{(!onlyFolds || memoryUnavailable) && !emptyRetryingShell && <AssistantMessageTemplate values={{ replyId: last.id, sessionId: sessionId ?? undefined }} slots={{
    Body: <>{memoryUnavailable && <ProjectMemoryActivity value={memory} />}{debugImagePreparation !== undefined && <ImagePreparationNotice value={debugImagePreparation} />}{members.map((member, index) => <ReplyMember windowParts={inline.length >= 40} pendingInterruptions={pendingInterruptions} key={member.id} message={member} entries={entriesByMember.get(member.id) ?? NO_ENTRIES} isLast={index === members.length - 1} streaming={streaming && index === members.length - 1} sessionId={sessionId ?? undefined} workspaceRoot={bound.get(member.id) ?? workspace} turnActive={active} readOnly={readOnly} surfaceVisible={surfaceVisible} surfacePriority={surfacePriority} canRetry={canRetry && !readOnly && !streaming && index === members.length - 1} />)}{settledImageGallery}{stoppedByReviewer && <Suspense fallback={null}><ApprovalReviewStop messages={activeMembers} /></Suspense>}</>,
    Artifacts: bottomArtifacts,
    Sources: leftoverSources.length ? <div style={{ display: 'flex', marginTop: '10px' }}><PrototypeSourceStack sources={leftoverSources} sessionId={sessionId ?? undefined} /></div> : null,
    Toolbar: toolbar,
  }} />}{trailing.map((entry) => foldRow(entry, 'after'))}</ToolCallImageOwnerContext.Provider>
    </GenerationHistory>
  </TurnMediaGallery></ArtifactTurnContext.Provider>
})

interface MemberEntry {
  part: ChatRenderPart
  presentationKey: string
  tailPinned?: boolean
  sources?: readonly WebSource[]
  delivered?: readonly ChatDeliveredArtifact[]
  deliveredUi?: readonly ChatDeliveredUiArtifact[]
  images?: readonly EntryImageGenerationItem[]
  interruptions?: readonly string[]
}

// Grouped activities can span two messages. Compare their projected values as
// well as the owning message, so a tool settling in the next member is visible.
const ReplyMember = memo(function ReplyMember({ message, entries, windowParts, isLast, streaming, sessionId, workspaceRoot,
  turnActive, readOnly, surfaceVisible = true, surfacePriority = 1, canRetry, pendingInterruptions }: {
  pendingInterruptions: readonly PendingInterruption[]; message: ChatMessage; entries: readonly MemberEntry[]; windowParts: boolean; isLast: boolean; streaming: boolean
  sessionId?: string; workspaceRoot?: string; turnActive: boolean; readOnly: boolean; surfaceVisible?: boolean; surfacePriority?: number; canRetry: boolean
}) {
  const turn = useContext(ArtifactTurnContext)
  const chartQuote = useCallback((text: string) => {
    if (!sessionId || !turn?.visible || turn.readOnly || readOnly) return
    insertComposerReference({ kind: 'quote', quote: { sourceRole: 'assistant', scope: 'selection',
      sourceMessageId: message.id, text } }, { scope: turn.scope, sessionId })
  }, [message.id, sessionId, turn, readOnly])
  const citations = useMemo(() => readWebCitationsForContent(message.meta?.providerWebCitations, message.content), [message])
  const citationSourceOrder = useMemo(() => citations?.citations.map((citation) => citation.source) ?? NO_SOURCES, [citations])
  // 最后一个成员的 id 由回复根节点承载（AssistantMessageTemplate 的 data-message-id），其余成员各自挂 id 供跳转 / 引用定位。
  return <ChatReferenceWorkspaceContext.Provider value={workspaceRoot}>
    <ChartQuoteContext.Provider value={sessionId && turn?.visible && !turn.readOnly && !readOnly ? chartQuote : null}>
    <div data-message-id={isLast ? undefined : message.id} data-hbs-reply-member={message.id}>
      {entries.map(({ part, presentationKey, tailPinned, sources, delivered, deliveredUi, images, interruptions }, index) => {
        const content = () => <>
          <Part cacheSyntax={message.isComplete !== false} part={part} workspaceRoot={workspaceRoot} sessionId={sessionId} citations={citations} citationSourceOrder={citationSourceOrder} fullContent={message.content} streaming={streaming && index === entries.length - 1} sources={sources} canRetry={canRetry} />
          {interruptions?.map(id => { const request = pendingInterruptions.find(request => request.id === id); return request ? <PrototypeInterruptionCapsule key={id} request={request} peers={pendingInterruptions.map(entry => entry.id)} /> : null })}
          {images && <PrototypeImageGenerationList items={images} turnInFlight={turnActive} workspaceRoot={workspaceRoot} sessionId={sessionId} />}
          {delivered && <div style={ARTIFACT_INLINE_STYLE}><PrototypeArtifacts artifacts={delivered} workspaceRoot={workspaceRoot} sessionId={sessionId} /></div>}
          {deliveredUi && <PrototypeGenUiCards artifacts={deliveredUi} sessionId={sessionId} messageId={message.id} readOnly={readOnly} surfaceVisible={surfaceVisible} surfacePriority={surfacePriority} />}
        </>
        const settled = !streaming || index < entries.length - 1
        const defer = windowParts && settled && !tailPinned && (part.type === 'text' || part.type === 'activity-timeline')
          && !interruptions?.length && !images?.length && !deliveredUi?.length
        return <MessagePresentationScope key={presentationKey} name={presentationKey}>
          {defer ? <MeasuredTranscriptRegion name="part" estimate={part.type === 'text' ? 72 : 32}>
            {content}
          </MeasuredTranscriptRegion> : content()}
        </MessagePresentationScope>
      })}
      {citations?.googleSearchSuggestions?.map(html => <GoogleSearchSuggestions key={html} html={html} sessionId={sessionId} />)}
    </div>
    </ChartQuoteContext.Provider>
  </ChatReferenceWorkspaceContext.Provider>
}, (before, after) => before.message === after.message && before.message.isComplete === true
  && (Object.keys(before) as Array<keyof typeof before>).every(key =>
    key === 'entries' ? sameRenderedValue(before.entries, after.entries) : Object.is(before[key], after[key])))

const Part = memo(function Part({ part, cacheSyntax, workspaceRoot, sessionId, citations, citationSourceOrder, fullContent, streaming = false, sources, canRetry = false }: { part: ChatRenderPart; cacheSyntax?: boolean; workspaceRoot?: string; sessionId?: string; citations?: ProviderWebCitations; citationSourceOrder?: readonly WebSource[]; fullContent?: string; streaming?: boolean; sources?: readonly WebSource[]; canRetry?: boolean }) {
  const thinkingDisplayMode = useWorkbenchStore((state): ThinkingDisplayMode => {
    if (!sessionId || sessionId === state.currentSessionId) return state.thinkingDisplayMode
    const preferred = selectSessionById(state, sessionId)?.metadata?.preferredThinkingDisplayMode
    return preferred === 'hidden' || preferred === 'expanded' || preferred === 'collapsed' ? preferred : state.thinkingDisplayMode
  })
  const rawText = part.type === 'text' ? part.content : ''
  const displayContent = useDisplayRegexProjection(rawText, { workspaceRoot, enabled: part.type === 'text' })
  if (part.type === 'text') {
    const projectedCitations = displayContent === part.content
      ? projectWebCitationsToText(citations, fullContent ?? part.content, part.content)
      : undefined
    const visible = visibleCitationText(displayContent, projectedCitations)
    return <PrototypeMarkdown cacheSyntax={cacheSyntax} content={visible.text} workspaceRoot={workspaceRoot} sessionId={sessionId} citations={visible.citations} citationSourceOrder={citationSourceOrder} />
  }
  return <PrototypeActivityPart part={part} workspaceRoot={workspaceRoot} sessionId={sessionId} thinkingDisplayMode={thinkingDisplayMode} streaming={streaming} sources={sources} canRetry={canRetry} />
})
