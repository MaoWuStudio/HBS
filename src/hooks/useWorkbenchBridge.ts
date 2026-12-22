// SPDX-License-Identifier: MPL-2.0
import { captureSamplingBoundary, restoreSamplingBoundary } from '@shared/chat/samplingAttemptProjection'
import type { SamplingAttemptSignal } from '@shared/chat/workbenchMessageProtocol'
import { advancesProviderRequest, isProviderRequestProgress, projectRequestRecovery, type ProviderRequestProgress } from '@shared/providers/providerRecovery'
import type { RendererToolResultLocator } from '@shared/chat/rendererToolResultReadback'
/** Main renderer bridge hook; parsing and merge helpers live in workbenchBridgeSupport. */

import { onSessionHistoriesRecovered } from '@/features/chat/history/sessionRecoveryProjection'
import { hydrateVoicePersonalPreferencesFromHost } from '@/features/voice/voicePersonalPreferences'
import { clearPendingRetry } from '@/features/chat/turn-control/pendingRetryProjection'
import { useEffect, useRef } from 'react';
import { workbenchConnection } from '@/app/ipcConnection';
import { requestPlanList } from '@/app/workbenchBridge';
import { useWorkbenchStore } from '@/store';
import type { Workspace } from '@/store';
import type { SessionMessageUpdate } from '@/app/workbenchStoreTypes'
import type { CliRuntimeHealth } from '@shared/providers/cliRuntimeHealth'
import { isLocalToolSession } from '@/features/sessions/localToolSessionMetadata';
import type {
  ChatMessage,
  ProtocolMessage,
  SessionIndexUpdatePayload,
} from '@shared/chat/workbenchMessageProtocol';
import type {
  RendererChatErrorEvent,
  RendererChatResponseChunkEvent,
} from '@shared/chat/chatTurnCommand'
import type {
  ChatSessionHistoryCommitEvent,
  ChatSessionHistoryCommitSource,
} from '@shared/chat/chatSessionHistoryCommit'
import { useI18n } from '@/i18n/I18nProvider';
import type { TranslationKey, TranslationParams } from '@shared/i18n/core';
import { applyUiProtocolAction } from '@/features/workbench/uiProtocolActions';
import { buildClarificationResult, normalizeClarificationRequest, type ClarificationRecord, type ClarificationRequest, type ClarificationStatus, } from '@shared/tools/clarification';
import { findPendingClarification, pendingClarificationKey, type PendingClarificationEntry, type PendingClarificationQueue, } from '@/features/chat/turn-control/pendingClarificationQueue';
import { findMessageById } from '@/features/chat/history/messageIdIndex';
import { createPendingMessageMetadataBuffer } from '@/features/chat/turn-control/pendingMessageMetadataBuffer';
import { createRuntimeCapabilityTraceSnapshot, describeRuntimeCapabilityFailure, summarizeRuntimeCapabilityOutput, extractFrozenDisplayFields, } from '@shared/runtime/capabilities/runtimeCapabilityTraceProjection';
import type { RuntimeCapabilityExecutionLiveBridgePayload } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import { buildRuntimeCapabilityModelVisibleResult, type RuntimeCapabilityModelVisibleResult, } from '@shared/providers/runtimeCapabilityResultTranscript'
import { providerToolCallIdentityKey, validateProviderToolCallReference, } from '@shared/providers/providerToolCallReference'
import type { ProviderToolCallReference } from '@shared/providers/providerToolCallReferenceContract'
import { DEEPSEEK_FALLBACK_MODEL, } from '@shared/providers/providerDefaults'
import { routeStreamChunk, hasRoutedContent, buildInitialMessageSegments, mergeMessageMeta, normalizeInitialThinkingChunk, type ChunkRouteResult, } from './streamParser';
import { getCapturedConversationContextFromMessage, isConversationContextMetadata, shouldUseCapturedConversationContextForMessageRole, stripCapturedConversationContextFromMetadata, } from '@/features/chat/context/conversationContext'
import type { RuntimeTaskNotification } from '@/features/runtime/runtimeTaskNotifications'
import { dispatchRuntimeCheckpointBridgeEvent, dispatchRuntimeCommandTaskBridgeEvent, dispatchProviderNeutralCommandTaskBridgeEvent, dispatchRuntimeTaskNotificationBridgeEvent, type RuntimeCheckpointBridgeUpdate, type RuntimeCommandTaskBridgeSnapshot, } from '@/features/runtime/runtimeBridgeEvents'
import { normalizeProviderMessageMetadata, type ProviderMessageMetadata, } from '@shared/providers/messageMetadata'
import { applyProviderStructuredToolsCapabilityToModelOptions, buildProviderStructuredToolsCapabilityProjection, normalizeProviderStructuredToolsCapabilityProjection, } from '@shared/providers/modelCapabilities'

import * as workbenchBridgeSupport from './workbenchBridgeSupport'
import type { PendingStreamPatch, PendingStreamPatchPart, RuntimeCapabilityChatChainItem, RuntimePromptModuleTraceEntry, StreamPatchFlushPriority, StreamPatchPacingState } from './workbenchBridgeSupport'
import { beginManualContextCompactionActivity, finishManualContextCompactionActivity, setAutoContextCompactionActivity, type ManualContextCompactionActivity } from '@/features/chat/context/manualContextCompactionActivity'
import { readToolCallProgress } from '@shared/tools/toolCallProgress'
import { withToolCallProgress } from '@shared/runtime/readback/toolCallDisplay'
import { setLiveImageGenerationPreview } from '@/features/chat/attachments/liveImageGenerationPreviews'
import {
  createWorkbenchBridgeSessionRuntime,
  hydrateWorkbenchBridgeSessionIndexForLifecycle,
} from './workbenchBridgeSessionRuntime'
import { resolveWorkspaceListCurrentWorkspace } from '@/features/workspace/workspaceBootstrap'
import {
  createSessionMessagePageRequestEpochTracker,
  loadRendererMessagePageCoalesced,
} from '@/features/sessions/sessionMessagePageRequests'
import {
  classifyPlanOperationResponse,
  isPlanOperationOwner,
  normalizePlanOperationProjectPath,
  resolveCurrentPlanProjectPath,
} from '@/features/plan/planOperationOwnership'
import {
  buildUpdatedModelCatalog,
  buildWelcomeModelCatalog,
  resolveCatalogSelectedModel,
  type BridgeModelCatalogProjection,
  type WorkbenchModelsUpdatePayload,
  type WorkbenchWelcomePayload,
} from './workbenchBridgeModelCatalog'

export { __useWorkbenchBridgeStreamPatchTestHooks, appendRuntimeCapabilityLiveSegment, findUniqueProviderToolCallLocation, mergeLiveSessionIndexMessages, mergeReloadedMessages, mergeSessionHistoryCommitMessages, normalizeProviderClarificationRequest, resolveClarificationRequestResolution, resolveSessionHistoryCommitRevision } from './workbenchBridgeSupport'
import { mergeToolCallDisplayJson, projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { normalizeProviderActivities, normalizeProviderActivity } from '@shared/providers/providerActivity'

const { __useWorkbenchBridgeStreamPatchTestHooks, appendRuntimeCapabilityLiveSegment, beginStreamPatchTailDrain, bridgeSegmentKey, buildProviderFinishReasonMeta, buildStreamMessageUpdate, commitStreamPatchPacingStep, countPayloadItems, countPendingStreamPatchChars, createPendingStreamPatch, createPendingStreamPatchParts, createStreamPatchFlushScheduler, createStreamPatchPacingState, hasInFlightToolCall, hasRuntimeCapabilityObservability, isBridgeRecord, isClarificationStatus, isSameBridgeSegment, mergeLiveSessionIndexMessages, mergePendingStreamPatch, mergeReloadedMessages, mergeRunningToolCallsAcrossReload, mergeRuntimeCapabilityChatChainItem, mergeRuntimeCapabilityItems, mergeRuntimeCapabilityMetaAcrossReload, mergeRuntimeCapabilityObservabilityAcrossReload, mergeRuntimeCapabilitySegmentsAcrossReload, mergeSessionHistoryCommitMessages, mergeTerminalReloadedMessage, messagePayloadWeight, normalizeProviderClarificationRequest, normalizeProviderVisibleToolResultJson, normalizeRuntimePromptModuleTraceEntry, observeStreamChunkArrival, providerDisplayName, providerNameMap, readBridgeString, readBridgeStringArray, readRuntimeCapabilityChatChainItems, resolveClarificationRequestResolution, resolveCurrentLegacyCliChatBackend, resolveSessionHistoryCommitRevision, SESSION_INDEX_REFRESH_MESSAGE_PAGE_SIZE, STREAM_TAIL_DRAIN_MAX_CHARS, STREAM_TEXT_PACED_UI_FLUSH_MS, STREAM_TEXT_UI_FLUSH_MS, STREAM_THINKING_UI_FLUSH_MS, stepStreamPatchPacingBudget, takePacedStreamPatchSlice, uid } = workbenchBridgeSupport

function readLiveToolReceipt(value: unknown, sessionId: string, toolCallId: string): RendererToolResultLocator | undefined {
  if (!isBridgeRecord(value) || value.sessionId !== sessionId || value.toolCallId !== toolCallId
      || typeof value.messageId !== 'string' || !value.messageId.trim()
      || typeof value.historySequence !== 'number' || !Number.isSafeInteger(value.historySequence) || value.historySequence < 1
      || typeof value.resultVersion !== 'string' || !/^[a-f0-9]{64}$/u.test(value.resultVersion)) return
  return { sessionId, toolCallId, messageId: value.messageId, historySequence: value.historySequence, resultVersion: value.resultVersion }
}

function interruptedToolDraftUpdates(message: Readonly<ChatMessage>, reason: string): Partial<ChatMessage> {
  return message.toolCalls?.some((call) => call.status === 'pending')
    ? { toolCalls: message.toolCalls.map((call) => call.status === 'pending'
      ? { ...call, status: 'failed', result: reason } : call) }
    : {};
}

export function shouldClearAssistantStreamingForSessionHistoryCommit(
  source: ChatSessionHistoryCommitSource,
) {
  return source === 'chat_stop'
    || source === 'chat_context_reset'
    || source === 'chat_history_rewind'
    || source === 'chat_history_rewind_undo'
    || source === 'chat_assistant_terminal'
    || source === 'selection_ai_terminal'
    || source === 'startup_recovery'
    || source === 'trash_restore_recovery'
}

export function isSupportedSessionHistoryCommitSource(
  source: unknown,
): source is ChatSessionHistoryCommitSource {
  return source === 'chat_stop' || source === 'chat_user_admission' || source === 'chat_context_reset'
    || source === 'chat_history_rewind'
    || source === 'chat_history_rewind_undo'
    || source === 'chat_assistant_terminal'
    || source === 'runtime_capability_diagnostic'
    || source === 'selection_ai_admission'
    || source === 'selection_ai_terminal'
    || source === 'startup_recovery'
    || source === 'trash_restore_recovery'
}

export function resolveSessionHistoryCommitSession(
  targetSessionId: string,
  session: ChatSessionHistoryCommitEvent['session'] | null | undefined,
) {
  return session?.id === targetSessionId ? session : null
}

export function shouldRefreshSessionIndexMessages(
  payload: Pick<SessionIndexUpdatePayload, 'changedSessionIds' | 'messagesChanged'>,
  currentSessionId: string | null,
): boolean {
  if (!currentSessionId || payload.messagesChanged === false) return false
  return Array.isArray(payload.changedSessionIds)
    && payload.changedSessionIds.some((sessionId) => (
      typeof sessionId === 'string' && sessionId.trim() === currentSessionId
    ))
}

export function applyAuthoritativeModelCatalogProjection(
  target: {
    setModelCatalog: (models: BridgeModelCatalogProjection['modelCatalog']) => void
    setAvailableModels: (models: BridgeModelCatalogProjection['availableModels']) => void
  },
  projection: BridgeModelCatalogProjection,
) {
  target.setModelCatalog(projection.modelCatalog)
  target.setAvailableModels(projection.availableModels)
}

export function useWorkbenchBridge() {
  const { t } = useI18n()
  const tRef = useRef(t)

  useEffect(() => {
    tRef.current = t
  }, [t])

  // 按 session 追踪流式消息 ID，支持多 session 在工作台内并行流转。
  const streamingMessageIdsRef = useRef<Record<string, string>>({});
  const sessionIndexRefreshEpochTrackerRef = useRef<
    ReturnType<typeof createSessionMessagePageRequestEpochTracker> | null
  >(null)
  if (!sessionIndexRefreshEpochTrackerRef.current) {
    sessionIndexRefreshEpochTrackerRef.current = createSessionMessagePageRequestEpochTracker()
  }

  useEffect(() => {
    let bridgeEffectActive = true
    const sessionIndexRefreshEpochTracker = sessionIndexRefreshEpochTrackerRef.current!
    const tr = (key: TranslationKey, params?: TranslationParams) => tRef.current(key, params)

    const {
      findLatestAssistantForMessageMetadata,
      findToolCallLocation,
      getSessionMessages,
      getStreamingMessageId,
      refreshWorkspaceGitStatus,
      resolveRuntimePromptSnapshotForSession,
      resolveTargetSessionId,
      setStreamingMessageId: writeStreamingMessageId,
    } = createWorkbenchBridgeSessionRuntime(streamingMessageIdsRef)

    const store = useWorkbenchStore.getState;
    const manualCompactions = new Map<string, ManualContextCompactionActivity>()
    const pendingStreamPatches = new Map<string, PendingStreamPatch>();
    // Continue an admitted argument stream only while its immutable collections
    // still match. A restored/merged message or a different call rebuilds once.
    const argumentPositions = new WeakMap<object, { identity: string; index: number; segments: object }>();
    const streamPacingStates = new Map<string, StreamPatchPacingState>();
    const getPendingStreamPatchKey = (sessionId: string, messageId: string) => `${sessionId}\0${messageId}`;
    const samplingBoundaries = new Map<string, { messageId: string; modelTurn: number; attempt: number;
      requestId?: string; progress?: ProviderRequestProgress; reset?: boolean;
      snapshot: ReturnType<typeof captureSamplingBoundary> }>();
    const setStreamingMessageId: typeof writeStreamingMessageId = (sessionId, messageId) => {
      if (messageId !== samplingBoundaries.get(sessionId)?.messageId) samplingBoundaries.delete(sessionId);
      const previousId = getStreamingMessageId(sessionId);
      if (previousId && previousId !== messageId) {
        const key = getPendingStreamPatchKey(sessionId, previousId);
        if (!pendingStreamPatches.has(key)) streamPacingStates.delete(key);
      }
      writeStreamingMessageId(sessionId, messageId);
    };
    type PendingTerminalSettlement = {
      sessionId: string;
      messageId: string;
      partialUpdates?: Partial<ChatMessage>;
      terminalMessage?: ChatMessage;
    };
    const pendingTerminalSettlements = new Map<string, PendingTerminalSettlement>();
    const pendingMessageMetadata = createPendingMessageMetadataBuffer();

    const getNowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

    const ensurePacingState = (key: string): StreamPatchPacingState => {
      let state = streamPacingStates.get(key);
      if (!state) {
        state = createStreamPatchPacingState();
        streamPacingStates.set(key, state);
      }
      return state;
    };

    const findDrainingMessageIdForSession = (sessionId: string): string | null => {
      const prefix = `${sessionId}\0`;
      for (const [key, settlement] of pendingTerminalSettlements.entries()) {
        if (key.startsWith(prefix) && pendingStreamPatches.has(key)) {
          return settlement.messageId;
        }
      }
      return null;
    };

    const clearPendingStreamStateForMessage = (sessionId: string, messageId: string) => {
      const key = getPendingStreamPatchKey(sessionId, messageId);
      pendingStreamPatches.delete(key);
      streamPacingStates.delete(key);
      pendingTerminalSettlements.delete(key);
    };

    const clearPendingStreamStateForSession = (sessionId: string) => {
      samplingBoundaries.delete(sessionId);
      const prefix = `${sessionId}\0`;
      for (const key of [...pendingStreamPatches.keys()]) {
        if (key.startsWith(prefix)) pendingStreamPatches.delete(key);
      }
      for (const key of [...streamPacingStates.keys()]) {
        if (key.startsWith(prefix)) streamPacingStates.delete(key);
      }
      for (const key of [...pendingTerminalSettlements.keys()]) {
        if (key.startsWith(prefix)) pendingTerminalSettlements.delete(key);
      }
    };

    const mergeMessageMetadataIntoAssistant = (
      sessionId: string,
      messageId: string,
      meta: ProviderMessageMetadata,
      projectionOnly = false,
    ) => {
      const latestState = store();
      const currentMsg = findMessageById(getSessionMessages(latestState, sessionId), messageId);
      if (!currentMsg || currentMsg.role !== 'assistant') {
        return false;
      }
      const key = getPendingStreamPatchKey(sessionId, messageId);
      const pendingSettlement = pendingTerminalSettlements.get(key);
      if (pendingSettlement && !projectionOnly) {
        pendingSettlement.partialUpdates = {
          ...pendingSettlement.partialUpdates,
          meta: mergeMessageMeta(pendingSettlement.partialUpdates?.meta, meta),
        };
      }
      latestState.updateMessageInSession(sessionId, messageId, {
        meta: mergeMessageMeta(currentMsg.meta, meta),
      }, projectionOnly
        ? { deferProjection: true, ephemeral: true }
        : { scheduleProjection: true, ephemeral: true });
      return true;
    };

    const shouldSmoothActiveStreamText = () => {
      if (typeof document !== 'undefined') {
        if (document.hidden) {
          return false;
        }
        const docMotion = document.documentElement?.dataset?.hbsReducedMotion;
        if (docMotion === 'reduce') {
          return false;
        }
        if (docMotion === 'no-preference') {
          return typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
        }
      }
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        try {
          if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return false;
          }
        } catch {
          // Ignore matchMedia errors in non-standard environments.
        }
      }
      return typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
    };

    const resolvePendingFlushPriority = (
      currentSessionId: string | null,
      smoothActiveStream: boolean,
    ): StreamPatchFlushPriority => {
      let hasAnyVisibleText = false;
      for (const patch of pendingStreamPatches.values()) {
        if (patch.parts.length === 0) {
          continue;
        }
        if (smoothActiveStream && patch.sessionId === currentSessionId) {
          return 'paced_text';
        }
        if (patch.parts.some((part) => part.type === 'text')) {
          hasAnyVisibleText = true;
        }
      }
      return hasAnyVisibleText ? 'text' : 'thinking';
    };

    const buildSettledMessagePartial = (
      currentMsg: ChatMessage,
      streamUpdates: Partial<ChatMessage>,
      settlement: PendingTerminalSettlement,
    ): Partial<ChatMessage> => {
      if (settlement.terminalMessage) {
        const terminal = settlement.terminalMessage;
        const mergedMeta = mergeMessageMeta(
          mergeMessageMeta(streamUpdates.meta ?? currentMsg.meta, settlement.partialUpdates?.meta),
          terminal.meta,
        );
        return {
          ...terminal,
          ...(settlement.partialUpdates?.toolCalls ? { toolCalls: settlement.partialUpdates.toolCalls } : {}),
          ...(mergedMeta ? { meta: mergedMeta } : {}),
          isComplete: true,
        };
      }
      const partial = settlement.partialUpdates ?? {};
      const mergedMeta = mergeMessageMeta(streamUpdates.meta ?? currentMsg.meta, partial.meta);
      return {
        ...streamUpdates,
        ...partial,
        ...(partial.content !== undefined ? { content: partial.content } : {}),
        ...(mergedMeta ? { meta: mergedMeta } : {}),
        isComplete: true,
      };
    };

    const flushPendingStreamPatches = (
      sessionId?: string,
      messageId?: string,
      options?: { paced?: boolean; timestampMs?: number; forceInitialChar?: boolean },
    ) => {
      const paced = options?.paced === true;
      const nowMs = options?.timestampMs ?? getNowMs();
      const keys = sessionId && messageId
        ? [getPendingStreamPatchKey(sessionId, messageId)]
        : [...new Set([
            ...pendingStreamPatches.keys(),
            ...(paced ? [] : pendingTerminalSettlements.keys()),
          ])];
      const latestState = store();
      const smoothActiveStream = paced && shouldSmoothActiveStreamText();
      const batch: SessionMessageUpdate[] = [];
      let settledTerminalInBatch = false;

      for (const key of keys) {
        const patch = pendingStreamPatches.get(key);
        const settlement = pendingTerminalSettlements.get(key);
        if (!patch && !settlement) {
          continue;
        }
        const targetSid = patch?.sessionId ?? settlement!.sessionId;
        const targetMid = patch?.messageId ?? settlement!.messageId;
        const currentMsg = findMessageById(getSessionMessages(latestState, targetSid), targetMid);
        if (!currentMsg) {
          pendingStreamPatches.delete(key);
          streamPacingStates.delete(key);
          pendingTerminalSettlements.delete(key);
          continue;
        }

        let updates: Partial<ChatMessage> = {};
        if (patch) {
          let effectivePatch = patch;
          if (smoothActiveStream && patch.sessionId === latestState.currentSessionId) {
            const pacingState = ensurePacingState(key);
            const pendingChars = countPendingStreamPatchChars(patch);
            const displayedLength = currentMsg.content.length + (currentMsg.thinking?.length ?? 0);
            const budgetChars = stepStreamPatchPacingBudget(pacingState, {
              pendingChars,
              nowMs,
              displayedLength,
              forceInitialChar: options?.forceInitialChar,
            });
            if (budgetChars <= 0) {
              continue;
            }
            const sliced = takePacedStreamPatchSlice(patch, {
              budgetChars,
              displayedLength,
              draining: pacingState.draining,
            });
            commitStreamPatchPacingStep(
              pacingState,
              sliced.emittedChars,
              nowMs,
              Boolean(sliced.remainder),
            );
            effectivePatch = sliced.emitted;
            if (sliced.remainder) {
              pendingStreamPatches.set(key, sliced.remainder);
            } else {
              pendingStreamPatches.delete(key);
              // Keep arrival measurements across empty queues in the same live stream.
              if (pacingState.draining) streamPacingStates.delete(key);
            }
          } else {
            pendingStreamPatches.delete(key);
            streamPacingStates.delete(key);
          }
          updates = buildStreamMessageUpdate(currentMsg, effectivePatch);
        }

        if (!pendingStreamPatches.has(key) && settlement) {
          pendingTerminalSettlements.delete(key);
          streamPacingStates.delete(key);
          settledTerminalInBatch = true;
          updates = buildSettledMessagePartial(currentMsg, updates, settlement);
        }

        if (Object.keys(updates).length > 0) {
          batch.push({ sessionId: targetSid, id: targetMid, partial: updates });
        }
      }
      if (batch.length) {
        latestState.updateMessagesInSessions(
          batch,
          settledTerminalInBatch
            ? { scheduleProjection: true, ephemeral: true }
            : { deferProjection: true, ephemeral: true },
        );
      }
    };

    const streamPatchFlushScheduler = createStreamPatchFlushScheduler({
      flush: (timestampMs) => {
        flushPendingStreamPatches(undefined, undefined, { paced: true, timestampMs });
        if (pendingStreamPatches.size > 0) {
          streamPatchFlushScheduler.schedule(
            resolvePendingFlushPriority(store().currentSessionId, shouldSmoothActiveStreamText()),
          );
        }
      },
      now: getNowMs,
      setTimer: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimer: (timer) => window.clearTimeout(timer),
      requestFrame: typeof window.requestAnimationFrame === 'function'
        ? (callback) => window.requestAnimationFrame(callback)
        : undefined,
      cancelFrame: typeof window.cancelAnimationFrame === 'function'
        ? (handle) => window.cancelAnimationFrame(handle)
        : undefined,
    });

    const forceFlushPendingStreamPatches = (sessionId?: string, messageId?: string) => {
      // Targeted activity must not restart another session's existing deadline.
      if (!sessionId || !messageId) streamPatchFlushScheduler.cancel();
      flushPendingStreamPatches(sessionId, messageId, { paced: false });
      if (sessionId && messageId) streamPacingStates.delete(getPendingStreamPatchKey(sessionId, messageId));
      if (pendingStreamPatches.size > 0) {
        streamPatchFlushScheduler.schedule(
          resolvePendingFlushPriority(store().currentSessionId, shouldSmoothActiveStreamText()),
        );
      } else streamPatchFlushScheduler.cancel();
    };

    const forceFlushSessionStreamPatches = (sessionId: string) => {
      const prefix = `${sessionId}\0`;
      const matchingKeys = new Set<string>();
      for (const key of pendingStreamPatches.keys()) {
        if (key.startsWith(prefix)) matchingKeys.add(key);
      }
      for (const key of pendingTerminalSettlements.keys()) {
        if (key.startsWith(prefix)) matchingKeys.add(key);
      }
      for (const key of matchingKeys) {
        const sepIndex = key.indexOf('\0');
        const mid = sepIndex >= 0 ? key.slice(sepIndex + 1) : '';
        if (mid) flushPendingStreamPatches(sessionId, mid, { paced: false });
      }
      if (pendingStreamPatches.size === 0) {
        streamPatchFlushScheduler.cancel();
      }
    };

    const messageBeforeActivity = (
      sessionId: string, messageId: string, segment: NonNullable<PendingStreamPatch['beforeSegment']>,
    ) => {
      const key = getPendingStreamPatchKey(sessionId, messageId);
      const readMessage = () => findMessageById(getSessionMessages(store(), sessionId), messageId);
      const current = readMessage();
      const patch = pendingStreamPatches.get(key);
      const terminal = pendingTerminalSettlements.has(key);
      if (!patch && !terminal) return current;
      if (patch && current && !current.isComplete && !terminal
        && sessionId === store().currentSessionId && shouldSmoothActiveStreamText()) {
        if (patch.beforeSegment || current.segments?.some(item => item.type === segment.type && isSameBridgeSegment(item, segment))) {
          return current;
        }
        const chars = countPendingStreamPatchChars(patch);
        if (chars > 16 && chars <= STREAM_TAIL_DRAIN_MAX_CHARS) {
          patch.beforeSegment = segment;
          beginStreamPatchTailDrain(ensurePacingState(key), chars, Math.min(200, Math.max(110, Math.round(chars * 0.35))));
          streamPatchFlushScheduler.schedule('paced_text');
          return current;
        }
      }
      forceFlushPendingStreamPatches(sessionId, messageId);
      return readMessage();
    };

    const appendStreamPatch = (sessionId: string, messageId: string, routed: ChunkRouteResult) => {
      const key = getPendingStreamPatchKey(sessionId, messageId);
      let current = pendingStreamPatches.get(key);
      if (current?.beforeSegment) {
        // A later chunk belongs after the activity. Finish only its predecessor,
        // keeping any authoritative terminal snapshot for the new tail.
        const settlement = pendingTerminalSettlements.get(key);
        pendingTerminalSettlements.delete(key);
        forceFlushPendingStreamPatches(sessionId, messageId);
        if (settlement) pendingTerminalSettlements.set(key, settlement);
        current = undefined;
      }
      const patch = current ? mergePendingStreamPatch(current, routed) : createPendingStreamPatch(sessionId, messageId, routed);
      pendingStreamPatches.set(key, patch);
      return patch;
    };

    const queueStreamMessagePatch = (
      sessionId: string,
      messageId: string,
      routed: ChunkRouteResult,
    ) => {
      const key = getPendingStreamPatchKey(sessionId, messageId);
      appendStreamPatch(sessionId, messageId, routed);
      const nowMs = getNowMs();
      const pacingState = ensurePacingState(key);
      observeStreamChunkArrival(pacingState, nowMs, routed.visible.length + routed.thinking.length);

      const state = store();
      const smoothActiveStream = shouldSmoothActiveStreamText();
      if (state.currentSessionId === sessionId) {
        const currentMsg = findMessageById(getSessionMessages(state, sessionId), messageId);
        const tailSeg = currentMsg?.segments?.at(-1);
        const isInitialVisibleInSegment = Boolean(
          routed.visible
          && /\S/u.test(routed.visible)
          && currentMsg
          && (!/\S/u.test(currentMsg.content) || (tailSeg !== undefined && tailSeg.type !== 'text')),
        );
        const isInitialThinkingInSegment = Boolean(
          !routed.visible
          && routed.thinking
          && /\S/u.test(routed.thinking)
          && currentMsg
          && (!/\S/u.test(currentMsg.thinking ?? '') || (tailSeg !== undefined && tailSeg.type !== 'thinking')),
        );
        if (isInitialVisibleInSegment || isInitialThinkingInSegment) {
          if (smoothActiveStream) {
            flushPendingStreamPatches(sessionId, messageId, {
              paced: true,
              timestampMs: nowMs,
              forceInitialChar: true,
            });
            if (pendingStreamPatches.size > 0) {
              streamPatchFlushScheduler.schedule(
                resolvePendingFlushPriority(state.currentSessionId, true),
              );
            } else {
              streamPatchFlushScheduler.cancel();
            }
          } else {
            forceFlushPendingStreamPatches(sessionId, messageId);
          }
          return;
        }
        if (smoothActiveStream) {
          streamPatchFlushScheduler.schedule('paced_text');
          return;
        }
      }
      streamPatchFlushScheduler.schedule(routed.visible ? 'text' : 'thinking');
    };

    void hydrateWorkbenchBridgeSessionIndexForLifecycle({
      hydrateSessionIndex: () => store().hydrateSessionIndex({ preserveActiveView: true }),
      isActive: () => bridgeEffectActive,
      isConnected: () => workbenchConnection.status === 'connected',
      getCurrentSessionId: () => useWorkbenchStore.getState().currentSessionId,
      requestPlanList,
    });

    const applyProviderStructuredToolsCapability = (rawCapability: unknown) => {
      const capability = normalizeProviderStructuredToolsCapabilityProjection(rawCapability);
      if (!capability) return;
      const current = store();
      const nextAvailableModels = applyProviderStructuredToolsCapabilityToModelOptions(
        current.availableModels,
        capability,
      );
      const nextModelCatalog = applyProviderStructuredToolsCapabilityToModelOptions(
        current.modelCatalog,
        capability,
      );
      if (nextAvailableModels !== current.availableModels) {
        current.setAvailableModels(nextAvailableModels);
      }
      if (nextModelCatalog !== current.modelCatalog) {
        current.setModelCatalog(nextModelCatalog);
      }
    };

    // ─── 状态变更回调 ───
    workbenchConnection.onStatusChange = (status) => {
      store().updateConnectionStatus(status);
    };

    // ─── 重连次数回调 ───
    workbenchConnection.onReconnectAttemptChange = (attempt) => {
      store().updateReconnectAttempt(attempt);
    };

    // ─── 消息路由 ───
    workbenchConnection.onMessage = (msg: ProtocolMessage) => {
      const s = store();

      switch (msg.type) {
        // ── 连接握手 — 解析 Provider / Backend 状态快照 + 动态模型列表 ──
        case 'welcome': {
          const welcome = msg as unknown as WorkbenchWelcomePayload;

          console.info('[Bridge] workbench welcome:', welcome.version);

          // 存储 Backend 状态
          if (welcome.backends) {
            s.setBackendStatus({
              backends: welcome.backends,
              defaultBackend: welcome.defaultBackend ?? null,
            });
            console.info(
              '[Bridge] Backend:',
              welcome.backends.map((b) => `${b.name}(${b.available ? '✓' : '✗'})`).join(', '),
              '| 默认:', welcome.defaultBackend,
            );
          }

          const { availableModels, modelCatalog } = buildWelcomeModelCatalog(welcome);
          if (welcome.providers) {
            console.info(
              '[Bridge] 可用 Provider:',
              welcome.providers.filter((p) => p.configured).map((p) => p.name).join(', '),
            );
          }

          // 更新模型列表
          // A successful empty catalog is authoritative. Keeping the previous
          // arrays here would leave removed Providers and models selectable.
          s.setModelCatalog(modelCatalog);
          s.setAvailableModels(availableModels);

          if (availableModels.length > 0) {
            if (!resolveCurrentLegacyCliChatBackend(s)) {
              const nextSelectedModel = resolveCatalogSelectedModel(
                availableModels,
                s.selectedModel,
                s.selectedBackendType,
                s.currentSessionId ? undefined : welcome.providers,
              );
              if (nextSelectedModel) {
                s.selectModel(nextSelectedModel);
              }
            }

            console.info(
              '[Bridge] 模型列表:',
              availableModels.filter((m) => m.available).length, '可用 /',
              availableModels.length, '总计',
            );
          }

          // 连接就绪后加载当前 session 的 Plan 列表
          const sid = s.currentSessionId;
          if (sid) {
            requestPlanList(sid);
          }

          break;
        }

        // ── 模型列表增量更新（不重走 welcome 全流程，避免覆盖 backendStatus）──
        case 'models_update': {
          console.time('[Bridge] models_update处理');
          const payload = msg as unknown as WorkbenchModelsUpdatePayload;
          const { availableModels, modelCatalog } = buildUpdatedModelCatalog(
            payload,
            s.backendStatus?.backends,
            s.availableModels,
            s.selectedModel,
          );

          applyAuthoritativeModelCatalogProjection(s, { modelCatalog, availableModels });
          // Discovery refreshes never switch the user's current model or channel.

          console.info(
            '[Bridge] 模型增量更新:',
            availableModels.filter((m) => m.available).length, '可用 /',
            availableModels.length, '总计',
          );

          console.timeEnd('[Bridge] models_update处理');
          break;
        }

        // ── 响应消息（流式 chunk 或完整响应） ──
        // 服务器对流式内容发送多个 ResponseMessage(chunk, false)，最后发一个 ResponseMessage("", true)
        // 我们需要将所有 chunk 合并到同一条消息气泡中
        case 'response': {
          const payload = msg as RendererChatResponseChunkEvent;
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const responseMessageId = typeof payload.messageId === 'string' && payload.messageId.trim()
            ? payload.messageId.trim()
            : '';
          const continuationMessageId = typeof payload.continuationMessageId === 'string'
            ? payload.continuationMessageId.trim()
            : '';
          if (continuationMessageId && getStreamingMessageId(targetSessionId) !== continuationMessageId) {
            const targetMessage = findMessageById(getSessionMessages(s, targetSessionId), continuationMessageId);
            if (targetMessage) {
              setStreamingMessageId(targetSessionId, continuationMessageId);
              if (targetMessage.isComplete !== false) {
                const mergedMeta = pendingMessageMetadata.take(targetSessionId, continuationMessageId, targetMessage.meta);
                s.updateMessageInSession(targetSessionId, continuationMessageId, {
                  isComplete: false,
                  meta: mergeMessageMeta(mergedMeta, {
                    continuation: { status: 'running', startedAt: Date.now() },
                  }),
                }, { ephemeral: true });
              }
            }
          }

          // Route display text only. Tool facts and host metadata use typed protocol fields.
          const routed = routeStreamChunk(typeof payload.content === 'string' ? payload.content : '');
          const typedThinking = typeof payload.thinking === 'string' ? payload.thinking : '';
          const visible = routed.visible;
          const thinking = routed.thinking + typedThinking;

          if (payload.isComplete) {
            setAutoContextCompactionActivity(targetSessionId, false);
            // ── 流式结束信号 ──
            const isMaxTokensCut = typeof payload.finishReason === 'string'
              && /^(?:length|max_tokens|max_output_tokens)$/iu.test(payload.finishReason.trim());
            const isCancelled = typeof payload.finishReason === 'string'
              && payload.finishReason.trim().toLowerCase() === 'cancelled';
            const interruptedDraftLabel = t(
              isMaxTokensCut ? 'chat.tools.argumentsTruncatedByMaxTokens' : 'chat.tools.argumentsInterrupted',
            );
            const streamingMessageId = getStreamingMessageId(targetSessionId);
            const activeDrainingId = !streamingMessageId && responseMessageId
              && pendingTerminalSettlements.has(getPendingStreamPatchKey(targetSessionId, responseMessageId))
              ? responseMessageId
              : null;

            if (activeDrainingId) {
              const drainKey = getPendingStreamPatchKey(targetSessionId, activeDrainingId);
              const existingSettlement = pendingTerminalSettlements.get(drainKey);
              if (existingSettlement && !isCancelled) {
                const finishReasonMeta = buildProviderFinishReasonMeta(payload.finishReason);
                let nextPartialMeta = existingSettlement.partialUpdates?.meta;
                if (continuationMessageId) {
                  nextPartialMeta = mergeMessageMeta(nextPartialMeta, {
                    continuation: { status: 'completed', completedAt: Date.now() },
                  });
                }
                if (finishReasonMeta) {
                  nextPartialMeta = mergeMessageMeta(nextPartialMeta, finishReasonMeta);
                }
                nextPartialMeta = pendingMessageMetadata.take(
                  targetSessionId,
                  activeDrainingId,
                  nextPartialMeta,
                );
                existingSettlement.partialUpdates = {
                  ...existingSettlement.partialUpdates,
                  ...(nextPartialMeta ? { meta: nextPartialMeta } : {}),
                  isComplete: true,
                };
                if (hasRoutedContent({ visible, thinking })) {
                  const tail = appendStreamPatch(targetSessionId, activeDrainingId, { visible, thinking });
                  const chars = countPendingStreamPatchChars(tail);
                  if (chars <= STREAM_TAIL_DRAIN_MAX_CHARS && targetSessionId === store().currentSessionId && shouldSmoothActiveStreamText()) {
                    beginStreamPatchTailDrain(ensurePacingState(drainKey), chars);
                    streamPatchFlushScheduler.schedule('paced_text');
                  } else forceFlushPendingStreamPatches(targetSessionId, activeDrainingId);
                }
              } else {
                forceFlushPendingStreamPatches(targetSessionId, activeDrainingId);
              }
            } else if (streamingMessageId) {
              const key = getPendingStreamPatchKey(targetSessionId, streamingMessageId);
              if (hasRoutedContent({ visible, thinking })) appendStreamPatch(targetSessionId, streamingMessageId, { visible, thinking });
              const latestState = store();
              const currentMsg = findMessageById(getSessionMessages(latestState, targetSessionId), streamingMessageId);
              const pendingPatch = pendingStreamPatches.get(key);
              const remainingChars = pendingPatch ? countPendingStreamPatchChars(pendingPatch) : 0;
              const hasPendingToolDraft = Boolean(currentMsg?.toolCalls?.some((call) => call.status === 'pending'));
              const hasErrorOrIncomplete = Boolean(currentMsg?.meta?.turnError || currentMsg?.meta?.turnOutcome);
              const canGracefullyDrain = Boolean(
                currentMsg
                && !isCancelled
                && !hasPendingToolDraft
                && !hasErrorOrIncomplete
                && targetSessionId === latestState.currentSessionId
                && shouldSmoothActiveStreamText()
                && remainingChars > 0
                && remainingChars <= STREAM_TAIL_DRAIN_MAX_CHARS,
              );

              if (canGracefullyDrain && currentMsg) {
                let partialMeta: Record<string, unknown> | undefined;
                if (continuationMessageId) {
                  partialMeta = mergeMessageMeta(partialMeta, {
                    continuation: { status: 'completed', completedAt: Date.now() },
                  });
                }
                const finishReasonMeta = buildProviderFinishReasonMeta(payload.finishReason);
                if (finishReasonMeta) {
                  partialMeta = mergeMessageMeta(partialMeta, finishReasonMeta);
                }
                partialMeta = pendingMessageMetadata.take(
                  targetSessionId,
                  streamingMessageId,
                  partialMeta,
                );
                const existingSettlement = pendingTerminalSettlements.get(key);
                pendingTerminalSettlements.set(key, {
                  ...existingSettlement,
                  sessionId: targetSessionId,
                  messageId: streamingMessageId,
                  partialUpdates: {
                    ...existingSettlement?.partialUpdates,
                    ...(partialMeta
                      ? { meta: mergeMessageMeta(existingSettlement?.partialUpdates?.meta, partialMeta) }
                      : {}),
                    isComplete: true,
                  },
                });
                const pacingState = ensurePacingState(key);
                beginStreamPatchTailDrain(pacingState, remainingChars);
                setStreamingMessageId(targetSessionId, null);
                streamPatchFlushScheduler.schedule('paced_text');
              } else {
                forceFlushPendingStreamPatches(targetSessionId, streamingMessageId);
                const freshState = store();
                const freshMsg = findMessageById(getSessionMessages(freshState, targetSessionId), streamingMessageId);
                const updates: Partial<import('@shared/chat/workbenchMessageProtocol').ChatMessage> = { isComplete: true };
                if (freshMsg) {
                  Object.assign(updates, interruptedToolDraftUpdates(freshMsg, interruptedDraftLabel));
                  if (continuationMessageId) {
                    updates.meta = mergeMessageMeta(updates.meta ?? freshMsg.meta, {
                      continuation: { status: 'completed', completedAt: Date.now() },
                    });
                  }
                  const finishReasonMeta = buildProviderFinishReasonMeta(payload.finishReason);
                  if (finishReasonMeta) {
                    updates.meta = mergeMessageMeta(updates.meta ?? freshMsg.meta, finishReasonMeta);
                  }
                  updates.meta = pendingMessageMetadata.take(
                    targetSessionId,
                    streamingMessageId,
                    updates.meta ?? freshMsg.meta,
                  );
                }
                freshState.updateMessageInSession(targetSessionId, streamingMessageId, updates, {
                  scheduleProjection: true, ephemeral: true,
                });
                setStreamingMessageId(targetSessionId, null);
              }
            } else if (hasRoutedContent({
              visible,
              thinking,
            })) {
              // 非流式完整响应（可能包含文本和/或工具调用）
              const msgId = responseMessageId || uid();
              const finishReasonMeta = buildProviderFinishReasonMeta(payload.finishReason);
              const newMsg: import('@shared/chat/workbenchMessageProtocol').ChatMessage = {
                id: msgId,
                role: 'assistant',
                content: visible,
                backendType: payload.backendType ?? undefined,
                modelId: payload.model ?? undefined,
                modelLabel: payload.modelLabel ?? undefined,
                providerLabel: payload.providerLabel ?? undefined,
                timestamp: msg.timestamp ?? Date.now(),
                isComplete: true,
                agentName: payload.agent,
                thinking: thinking ? normalizeInitialThinkingChunk(undefined, thinking) || undefined : undefined,
                segments: buildInitialMessageSegments(
                  visible,
                  thinking ? normalizeInitialThinkingChunk(undefined, thinking) : '',
                ),
                meta: pendingMessageMetadata.take(targetSessionId, msgId, finishReasonMeta),
              };
              s.addMessageToSession(targetSessionId, newMsg, {
                scheduleProjection: true, ephemeral: true,
              });
            } else if (responseMessageId) {
              const latestState = store();
              const existingMsg = findMessageById(getSessionMessages(latestState, targetSessionId), responseMessageId);
              if (existingMsg) {
                const updates: Partial<import('@shared/chat/workbenchMessageProtocol').ChatMessage> = {
                  ...(existingMsg.isComplete === true ? {} : { isComplete: true }),
                  ...interruptedToolDraftUpdates(existingMsg, interruptedDraftLabel),
                };
                const finishReasonMeta = buildProviderFinishReasonMeta(payload.finishReason);
                const nextMeta = pendingMessageMetadata.take(
                  targetSessionId,
                  responseMessageId,
                  finishReasonMeta ? mergeMessageMeta(existingMsg.meta, finishReasonMeta) : existingMsg.meta,
                );
                if (nextMeta !== existingMsg.meta) {
                  updates.meta = nextMeta;
                }
                if (Object.keys(updates).length > 0) {
                  latestState.updateMessageInSession(targetSessionId, responseMessageId, updates, {
                    scheduleProjection: true, ephemeral: true,
                  });
                }
              }
            }
            pendingMessageMetadata.clearSession(targetSessionId);
          } else {
            setAutoContextCompactionActivity(targetSessionId, false);
            // ── 流式 chunk（isComplete = false）──
            // 纯思考 chunk 也需要追加到 thinking 字段（不跳过）
            const hasContent = hasRoutedContent({
              visible,
              thinking,
            });
            if (!hasContent) break;

            const streamingMessageId = getStreamingMessageId(targetSessionId);
            if (streamingMessageId) {
              queueStreamMessagePatch(targetSessionId, streamingMessageId, {
                visible,
                thinking,
              });
            } else {
              // 首个流式 chunk — 创建新消息气泡
              const msgId = responseMessageId || uid();
              setStreamingMessageId(targetSessionId, msgId);
              const smoothNewBubble = targetSessionId === s.currentSessionId
                && shouldSmoothActiveStreamText()
                && visible.length + thinking.length > 1;
              if (smoothNewBubble) {
                const newMsg: import('@shared/chat/workbenchMessageProtocol').ChatMessage = {
                  id: msgId,
                  role: 'assistant',
                  content: '',
                  backendType: payload.backendType ?? undefined,
                  modelId: payload.model ?? undefined,
                  modelLabel: payload.modelLabel ?? undefined,
                  providerLabel: payload.providerLabel ?? undefined,
                  timestamp: msg.timestamp ?? Date.now(),
                  isComplete: false,
                  agentName: payload.agent,
                  segments: [],
                  meta: pendingMessageMetadata.take(targetSessionId, msgId),
                };
                s.addMessageToSession(targetSessionId, newMsg, {
                  deferProjection: true, ephemeral: true,
                });
                queueStreamMessagePatch(targetSessionId, msgId, {
                  visible,
                  thinking,
                });
              } else {
                const newMsg: import('@shared/chat/workbenchMessageProtocol').ChatMessage = {
                  id: msgId,
                  role: 'assistant',
                  content: visible,
                  backendType: payload.backendType ?? undefined,
                  modelId: payload.model ?? undefined,
                  modelLabel: payload.modelLabel ?? undefined,
                  providerLabel: payload.providerLabel ?? undefined,
                  timestamp: msg.timestamp ?? Date.now(),
                  isComplete: false,
                  agentName: payload.agent,
                  thinking: thinking ? normalizeInitialThinkingChunk(undefined, thinking) || undefined : undefined,
                  segments: buildInitialMessageSegments(
                    visible,
                    thinking ? normalizeInitialThinkingChunk(undefined, thinking) : '',
                  ),
                  meta: pendingMessageMetadata.take(targetSessionId, msgId),
                };
                s.addMessageToSession(targetSessionId, newMsg, {
                  deferProjection: true, ephemeral: true,
                });
              }
            }
          }
          break;
        }

        case 'session_history_commit': {
          const payload = msg as unknown as ChatSessionHistoryCommitEvent;
          const targetSessionId = typeof payload.sessionId === 'string'
            ? payload.sessionId.trim()
            : '';
          const page = payload.messagePage;
          const pageRevision = resolveSessionHistoryCommitRevision(
            payload.historyRevision,
            page?.historyRevision,
          );
          const supportedSource = isSupportedSessionHistoryCommitSource(payload.source);
          const authoritativeSession = resolveSessionHistoryCommitSession(
            targetSessionId,
            payload.session,
          );
          if (
            !supportedSource
            || !targetSessionId
            || !page
            || !Array.isArray(page.messages)
            || pageRevision === null
            || !authoritativeSession
          ) {
            break;
          }
          const latestState = store();
          const currentHistory = latestState.messageHistoryBySession[targetSessionId];
          if (
            currentHistory?.historyRevision !== undefined
            && pageRevision < currentHistory.historyRevision
          ) {
            break;
          }
          const clearStreaming = shouldClearAssistantStreamingForSessionHistoryCommit(payload.source);
          const terminatedStreamingId = clearStreaming ? getStreamingMessageId(targetSessionId) : null;
          const existingDrainingId = clearStreaming ? findDrainingMessageIdForSession(targetSessionId) : null;
          const candidateTailDrainId = payload.source === 'chat_assistant_terminal'
            ? (terminatedStreamingId ?? existingDrainingId)
            : null;
          const candidateDrainKey = candidateTailDrainId
            ? getPendingStreamPatchKey(targetSessionId, candidateTailDrainId)
            : null;
          const candidateDrainPatch = candidateDrainKey ? pendingStreamPatches.get(candidateDrainKey) : undefined;
          const candidateDrainChars = candidateDrainPatch ? countPendingStreamPatchChars(candidateDrainPatch) : 0;

          const rawCurrentMessages = getSessionMessages(latestState, targetSessionId);
          const completedRestoredIds = clearStreaming
            ? new Set(page.messages.filter((message) => message.isComplete === true).map((message) => message.id))
            : null;
          const interruptedDraftReason = clearStreaming ? t('chat.tools.argumentsInterrupted') : '';
          const currentMessages = clearStreaming
            ? rawCurrentMessages.map((message) => (
              message.role === 'assistant'
              && (message.id === terminatedStreamingId || completedRestoredIds?.has(message.id))
              && message.toolCalls?.some((call) => call.status === 'pending')
                ? { ...message, ...interruptedToolDraftUpdates(message, interruptedDraftReason) }
                : message
            ))
            : rawCurrentMessages;
          const committedMessages = mergeSessionHistoryCommitMessages(
            payload.source,
            currentMessages,
            page.messages,
            {
              hasMore: page.hasMore === true,
              firstHistorySequence: Number.isSafeInteger(page.firstHistorySequence)
                ? page.firstHistorySequence as number
                : null,
              lastHistorySequence: Number.isSafeInteger(page.lastHistorySequence)
                ? page.lastHistorySequence as number
                : null,
            },
          );

          let effectiveCommittedMessages = committedMessages;
          let preservedTailDrain = false;
          if (
            candidateTailDrainId
            && candidateDrainKey
            && candidateDrainChars > 0
            && candidateDrainChars <= STREAM_TAIL_DRAIN_MAX_CHARS
            && targetSessionId === latestState.currentSessionId
            && shouldSmoothActiveStreamText()
          ) {
            const liveMsg = findMessageById(rawCurrentMessages, candidateTailDrainId);
            const committedTarget = committedMessages.find((message) => message.id === candidateTailDrainId);
            const hasErrorOrIncomplete = Boolean(
              committedTarget?.meta?.turnError
              || committedTarget?.meta?.turnOutcome
              || liveMsg?.toolCalls?.some((call) => call.status === 'pending'),
            );
            if (
              liveMsg
              && committedTarget
              && committedTarget.isComplete === true
              && !hasErrorOrIncomplete
              && committedTarget.content.startsWith(liveMsg.content)
            ) {
              preservedTailDrain = true;
              const existingSettlement = pendingTerminalSettlements.get(candidateDrainKey);
              pendingTerminalSettlements.set(candidateDrainKey, {
                ...existingSettlement,
                sessionId: targetSessionId,
                messageId: candidateTailDrainId,
                terminalMessage: committedTarget,
              });
              const pacingState = ensurePacingState(candidateDrainKey);
              beginStreamPatchTailDrain(pacingState, candidateDrainChars);
              effectiveCommittedMessages = committedMessages.map((message) => (
                message.id === candidateTailDrainId
                  ? {
                      ...committedTarget,
                      content: liveMsg.content,
                      thinking: liveMsg.thinking,
                      segments: liveMsg.segments,
                      isComplete: false,
                    }
                  : message
              ));
            }
          }

          if (clearStreaming) {
            clearPendingRetry(targetSessionId)
            setAutoContextCompactionActivity(targetSessionId, false);
            if (!preservedTailDrain) {
              clearPendingStreamStateForSession(targetSessionId);
              if (pendingStreamPatches.size === 0) {
                streamPatchFlushScheduler.cancel();
              }
            }
            pendingMessageMetadata.clearSession(targetSessionId);
            setStreamingMessageId(targetSessionId, null);
          }

          latestState.setMessagesForSession(targetSessionId, effectiveCommittedMessages, {
            hasMore: payload.source === 'chat_context_reset' && currentHistory ? currentHistory.hasMore : page.hasMore === true,
            ...(page.hasMore && page.messages[0] ? { latestPageStartId: page.messages[0].id } : {}),
            loading: false,
            oldestMessageId: effectiveCommittedMessages[0]?.id ?? null,
            historyRevision: pageRevision,
            ...(page.rewindStatus !== undefined ? { rewindStatus: page.rewindStatus } : {}),
            firstHistorySequence: payload.source === 'chat_context_reset' && currentHistory
              ? currentHistory.firstHistorySequence ?? null
              : Number.isSafeInteger(page.firstHistorySequence) ? page.firstHistorySequence as number : null,
            lastHistorySequence: Number.isSafeInteger(page.lastHistorySequence)
              ? page.lastHistorySequence as number
              : null,
          }, { deferProjectionSync: true });
          latestState.mergeSessionIndex([authoritativeSession]);
          if (preservedTailDrain) {
            streamPatchFlushScheduler.schedule('paced_text');
          }
          break;
        }

        case 'user_message_metadata': {
          const payload = msg as unknown as import('@shared/chat/workbenchMessageProtocol').UserMessageMetadataPayload;
          const messageId = typeof payload.messageId === 'string' ? payload.messageId.trim() : '';
          if (!messageId || !isBridgeRecord(payload.meta) || typeof payload.meta.modelContent !== 'string') {
            break;
          }
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const latestState = store();
          const currentMsg = findMessageById(getSessionMessages(latestState, targetSessionId), messageId);
          if (!currentMsg || currentMsg.role !== 'user') {
            break;
          }
          latestState.updateMessageInSession(targetSessionId, messageId, {
            meta: mergeMessageMeta(currentMsg.meta, {
              modelContent: payload.meta.modelContent,
            }),
          }, { scheduleProjection: true, ephemeral: true });
          break;
        }

        case 'manual_compaction_activity': {
          if (!msg.sessionId || typeof msg.payload !== 'boolean') break
          const current = manualCompactions.get(msg.sessionId)
          if (msg.payload && !current) manualCompactions.set(msg.sessionId, beginManualContextCompactionActivity(msg.sessionId))
          if (!msg.payload && current) {
            finishManualContextCompactionActivity(current)
            manualCompactions.delete(msg.sessionId)
          }
          break
        }
        case 'message_metadata': {
          const payload = msg as unknown as import('@shared/chat/workbenchMessageProtocol').MessageMetadataPayload & {
            sessionId?: string;
          };
          if (!isBridgeRecord(payload.meta)) {
            break;
          }
          const normalizedMeta = normalizeProviderMessageMetadata(payload.meta);
          if (!normalizedMeta) {
            break;
          }
          applyProviderStructuredToolsCapability(
            normalizedMeta.providerStructuredToolsCapability,
          );
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          if (normalizedMeta.providerStats?.source === 'hbs-context-compaction') {
            setAutoContextCompactionActivity(
              targetSessionId,
              normalizedMeta.providerStats.status === 'running',
            );
          } else if (
            normalizedMeta.contextCompactionTelemetry
            || normalizedMeta.contextCompactionFold
            || normalizedMeta.contextCompactionFolds
          ) {
            setAutoContextCompactionActivity(targetSessionId, false);
          }
          const projectionOnly = payload.projectionOnly === true;
          const targetMessageId = (
            typeof payload.messageId === 'string' && payload.messageId.trim()
              ? payload.messageId.trim()
              : typeof payload.continuationMessageId === 'string'
                ? payload.continuationMessageId.trim()
                : ''
          );
          if (targetMessageId) {
            if (!mergeMessageMetadataIntoAssistant(
              targetSessionId,
              targetMessageId,
              normalizedMeta,
              projectionOnly,
            ) && !projectionOnly) {
              pendingMessageMetadata.queue(targetSessionId, normalizedMeta, targetMessageId);
            }
            break;
          }
          const existingStreamId = getStreamingMessageId(targetSessionId);
          if (existingStreamId) {
            if (mergeMessageMetadataIntoAssistant(
              targetSessionId,
              existingStreamId,
              normalizedMeta,
              projectionOnly,
            )) {
              break;
            }
          }

          const latestState = store();
          const latestAssistant = findLatestAssistantForMessageMetadata(latestState, targetSessionId);
          if (latestAssistant) {
            latestState.updateMessageInSession(targetSessionId, latestAssistant.id, {
              meta: mergeMessageMeta(latestAssistant.meta, normalizedMeta),
            }, projectionOnly
              ? { deferProjection: true, ephemeral: true }
              : { scheduleProjection: true, ephemeral: true });
            break;
          }
          if (!projectionOnly) {
            pendingMessageMetadata.queue(targetSessionId, normalizedMeta);
          }
          break;
        }

        // ── 流式消息开始 ──
        case 'attempt_progress': {
          const { progress, sessionId, messageId, continuationMessageId } = msg as {
            progress?: unknown; sessionId?: string; messageId?: string; continuationMessageId?: string;
          };
          const id = continuationMessageId ?? messageId;
          if (!sessionId || !id || !isProviderRequestProgress(progress) || getStreamingMessageId(sessionId) !== id) break;
          const boundary = samplingBoundaries.get(sessionId);
          if (!boundary || boundary.reset || boundary.messageId !== id || boundary.requestId !== progress.requestId
              || boundary.modelTurn !== progress.turnSequence || boundary.attempt !== progress.attempt
              || !advancesProviderRequest(boundary.progress, progress)
              || pendingTerminalSettlements.has(getPendingStreamPatchKey(sessionId, id))) break;
          const message = findMessageById(getSessionMessages(store(), sessionId), id);
          if (message?.isComplete !== false) break;
          boundary.progress = progress;
          const providerRecovery = projectRequestRecovery(progress, message.meta?.providerRecovery);
          if (providerRecovery || message.meta?.providerRecovery || progress.thinkingTitle || message.meta?.providerThinkingTitle) {
            mergeMessageMetadataIntoAssistant(sessionId, id, {
              providerRecovery, providerThinkingTitle: progress.thinkingTitle ?? null,
            }, true);
          }
          break;
        }
        case 'attempt_started':
        case 'attempt_reset': {
          const signal = msg as unknown as SamplingAttemptSignal & { sessionId: string; messageId?: string; continuationMessageId?: string };
          const sessionId = signal.sessionId;
          const messageId = signal.continuationMessageId ?? signal.messageId;
          if (!messageId || messageId !== getStreamingMessageId(sessionId)) break;
          const previous = samplingBoundaries.get(sessionId);
          if (signal.type === 'attempt_started' && previous?.messageId === messageId
              && (signal.modelTurn < previous.modelTurn || signal.modelTurn === previous.modelTurn && signal.attempt <= previous.attempt)) break;
          if (signal.type === 'attempt_started') forceFlushPendingStreamPatches(sessionId, messageId);
          const message = findMessageById(getSessionMessages(store(), sessionId), messageId);
          if (!message || message.isComplete || message.role !== 'assistant') break;
          if (message.meta?.providerThinkingTitle) {
            mergeMessageMetadataIntoAssistant(sessionId, messageId, { providerThinkingTitle: null }, true);
          }
          if (signal.type === 'attempt_started') {
            let segments = message.segments ?? [];
            let toolCalls = message.toolCalls ?? [];
            if (previous?.messageId === messageId && previous.modelTurn < signal.modelTurn) {
              // A delta with no following tool_call never entered Host execution.
              const drafts = new Set(toolCalls.slice(previous.snapshot.toolCount).filter(call => call.status === 'pending'
                && !call.parentCallId && (call.providerToolCallRef?.turnSequence ?? previous.modelTurn) === previous.modelTurn)
                .map(call => providerToolCallIdentityKey(call.id, call.providerToolCallRef)));
              if (drafts.size) {
                toolCalls = toolCalls.filter(call => !drafts.has(providerToolCallIdentityKey(call.id, call.providerToolCallRef)));
                segments = segments.filter(segment => segment.type !== 'tool' || !drafts.has(providerToolCallIdentityKey(segment.toolCallId, segment.providerToolCallRef)));
                store().updateMessageInSession(sessionId, messageId, { segments, toolCalls }, { scheduleProjection: true, ephemeral: true });
              }
            }
            samplingBoundaries.set(sessionId, { ...signal, messageId,
              snapshot: captureSamplingBoundary(message.content, message.thinking, segments, toolCalls) });
          } else {
            const boundary = samplingBoundaries.get(sessionId);
            if (boundary?.messageId !== messageId || boundary.reset || boundary.requestId !== signal.requestId
                || boundary.attempt !== signal.attempt || boundary.modelTurn !== signal.modelTurn) break;
            clearPendingStreamStateForMessage(sessionId, messageId);
            const restored = restoreSamplingBoundary(boundary.snapshot, message.segments ?? [], message.toolCalls ?? [], signal.modelTurn);
            store().updateMessageInSession(sessionId, messageId, restored, { scheduleProjection: true, ephemeral: true });
            boundary.reset = true;
          }
          break;
        }
        case 'stream_start': {
          const payload = msg as unknown as {
            sessionId?: string;
            messageId?: string;
            agent?: string;
            backendType?: import('@/store').BackendType | null;
            model?: string;
            modelLabel?: string;
            providerLabel?: string;
            provider?: string;
          };
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const msgId = typeof payload.messageId === 'string' && payload.messageId.trim()
            ? payload.messageId.trim()
            : uid();
          const priorDrainingId = findDrainingMessageIdForSession(targetSessionId);
          if (priorDrainingId && priorDrainingId !== msgId) {
            forceFlushPendingStreamPatches(targetSessionId, priorDrainingId);
          }
          const existingMessage = findMessageById(getSessionMessages(store(), targetSessionId), msgId);
          if (existingMessage) {
            // Core commits a failed first sampling (and broadcasts its
            // chat_assistant_terminal history page) before the dispatch loop
            // emits this stream_start. A second row for the same id would never
            // complete and would keep the composer in its stop state, so only a
            // still-open row adopts the live stream here.
            if (existingMessage.isComplete !== true) setStreamingMessageId(targetSessionId, msgId);
            break;
          }
          setStreamingMessageId(targetSessionId, msgId);
          const streamStartMeta = payload.backendType === 'native_agent'
            ? {
              providerStats: {
                source: payload.provider ?? 'native_agent',
                phase: '准备模型请求',
                runtimeTransport: 'OpenAI-compatible API',
              },
            }
            : undefined;
          s.addMessageToSession(targetSessionId, {
            id: msgId,
            role: 'assistant',
            content: '',
            timestamp: msg.timestamp ?? Date.now(),
            isComplete: false,
            agentName: payload.agent,
            backendType: payload.backendType ?? undefined,
            modelId: payload.model ?? undefined,
            modelLabel: payload.modelLabel ?? undefined,
            providerLabel: payload.providerLabel ?? undefined,
            segments: [],
            meta: pendingMessageMetadata.take(targetSessionId, msgId, streamStartMeta),
          }, {
            deferProjection: true,
            // stream_start is emitted before Provider sampling. Persisting this
            // empty placeholder would mutate canonical history and race Main's
            // revision-bound commits. Main owns the terminal assistant row too;
            // Renderer keeps every intermediate projection in memory only.
            ephemeral: true,
          });
          break;
        }

        // ── 流式文本块 ──
        case 'stream_chunk': {
          const payload = msg as unknown as { sessionId?: string; content: string };
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          setAutoContextCompactionActivity(targetSessionId, false);
          const streamId = getStreamingMessageId(targetSessionId);
          if (streamId && payload.content) {
            // Route display-only stream content. Tool facts arrive through typed tool_call/tool_result events.
            const {
              visible: chunkVisible,
              thinking: chunkThinking,
            } = routeStreamChunk(payload.content);
            const hasChunkContent = hasRoutedContent({
              visible: chunkVisible,
              thinking: chunkThinking,
            });
            if (!hasChunkContent) break;

            queueStreamMessagePatch(targetSessionId, streamId, {
              visible: chunkVisible,
              thinking: chunkThinking,
            });
          }
          break;
        }

        // ── 流式结束 ──
        case 'stream_end': {
          const payload = msg as unknown as { sessionId?: string; content?: string };
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          setAutoContextCompactionActivity(targetSessionId, false);
          const streamId = getStreamingMessageId(targetSessionId);
          if (streamId) {
            const key = getPendingStreamPatchKey(targetSessionId, streamId);
            const latestState = store();
            const currentMsg = findMessageById(getSessionMessages(latestState, targetSessionId), streamId);
            let pendingPatch = pendingStreamPatches.get(key);
            if (payload.content && currentMsg && payload.content.length > currentMsg.content.length) {
              // stream_end can contain the full response including a final, previously unseen suffix.
              const queuedText = pendingPatch?.parts.filter(part => part.type === 'text').map(part => part.content).join('') ?? '';
              const knownLength = currentMsg.content.length + queuedText.length;
              if (payload.content.length > knownLength && payload.content.startsWith(currentMsg.content)
                  && payload.content.startsWith(queuedText, currentMsg.content.length)) {
                pendingPatch = appendStreamPatch(targetSessionId, streamId, { visible: payload.content.slice(knownLength), thinking: '' });
              }
            }
            const remainingChars = pendingPatch ? countPendingStreamPatchChars(pendingPatch) : 0;
            const hasPendingToolDraft = Boolean(currentMsg?.toolCalls?.some((call) => call.status === 'pending'));
            if (
              currentMsg
              && !hasPendingToolDraft
              && targetSessionId === latestState.currentSessionId
              && shouldSmoothActiveStreamText()
              && remainingChars > 0
              && remainingChars <= STREAM_TAIL_DRAIN_MAX_CHARS
            ) {
              const existingSettlement = pendingTerminalSettlements.get(key);
              pendingTerminalSettlements.set(key, {
                ...existingSettlement,
                sessionId: targetSessionId,
                messageId: streamId,
                partialUpdates: {
                  ...existingSettlement?.partialUpdates,
                  ...(payload.content ? { content: payload.content } : {}),
                  isComplete: true,
                },
              });
              const pacingState = ensurePacingState(key);
              beginStreamPatchTailDrain(pacingState, remainingChars);
              setStreamingMessageId(targetSessionId, null);
              streamPatchFlushScheduler.schedule('paced_text');
            } else {
              forceFlushPendingStreamPatches(targetSessionId, streamId);
              const freshMsg = findMessageById(getSessionMessages(store(), targetSessionId), streamId);
              const updates: Partial<ChatMessage> = {
                isComplete: true,
                ...(freshMsg ? interruptedToolDraftUpdates(freshMsg, t('chat.tools.argumentsInterrupted')) : {}),
              };
              // stream_end 可能携带最终完整内容
              if (payload.content) {
                updates.content = payload.content;
              }
              s.updateMessageInSession(targetSessionId, streamId, updates, {
                scheduleProjection: true, ephemeral: true,
              });
              setStreamingMessageId(targetSessionId, null);
            }
          }
          pendingMessageMetadata.clearSession(targetSessionId);
          break;
        }

        case 'provider_activity': {
          const payload = msg as import('@shared/chat/workbenchMessageProtocol').ProviderActivityPayload;
          const activity = normalizeProviderActivity(payload.providerActivity);
          if (!activity || typeof payload.sessionId !== 'string') break;
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const targetMessageId = payload.messageId ?? payload.continuationMessageId ?? getStreamingMessageId(targetSessionId);
          if (!targetMessageId) break;
          const activitySegment = { type: 'provider_activity' as const, activityId: activity.id };
          const currentMsg = messageBeforeActivity(targetSessionId, targetMessageId, activitySegment);
          if (!currentMsg || currentMsg.role !== 'assistant') break;
          const activities = normalizeProviderActivities(currentMsg.meta?.providerActivities) ?? [];
          const previous = activities.find((value) => value.id === activity.id);
          // A delayed progress event cannot reopen a terminal snapshot received
          // through the authoritative history commit or already queued for tail-drain settlement.
          if ((currentMsg.isComplete || pendingTerminalSettlements.has(getPendingStreamPatchKey(targetSessionId, currentMsg.id))) && previous
            && previous.status !== 'running' && previous.status !== 'waiting_for_continuation'
            && (activity.status === 'running' || activity.status === 'waiting_for_continuation')) break;
          const merged = new Map(activities.map((value) => [value.id, value]));
          merged.set(activity.id, activity);
          const segments = currentMsg.segments ?? buildInitialMessageSegments(currentMsg.content, currentMsg.thinking ?? '');
          store().updateMessageInSession(targetSessionId, currentMsg.id, {
            meta: mergeMessageMeta(currentMsg.meta, { providerActivities: [...merged.values()] }),
            segments: segments.some((segment) => segment.type === 'provider_activity' && segment.activityId === activity.id)
              ? segments : [...segments, activitySegment],
          }, { scheduleProjection: true, ephemeral: true });
          break;
        }

        // ── 工具调用 ──
        case 'tool_call_delta':
        case 'tool_call': {
          const generatingArguments = msg.type === 'tool_call_delta';
          const payload = msg as unknown as {
            sessionId?: string;
            messageId?: string;
            callId: string;
            toolName: string;
            arguments: Record<string, unknown> | null;
            argumentsJson?: string;
            argumentsDelta?: string;
            displayJson?: string;
            providerToolCallRef?: unknown;
            agent?: string;
            backendType?: import('@/store').BackendType | null;
            model?: string;
            modelLabel?: string;
            providerLabel?: string;
            executionProvenance?: import('@shared/tools/toolExecutionProvenance').ToolExecutionProvenance;
            providerName?: string;
            parentCallId?: string;
          };
          if (generatingArguments && (
            typeof payload.callId !== 'string' || !payload.callId
            || typeof payload.argumentsDelta !== 'string'
            || (payload.toolName !== undefined && typeof payload.toolName !== 'string')
          )) break;
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const referenceValidation = validateProviderToolCallReference(
            payload.providerToolCallRef,
            {
              fieldPresent: Object.prototype.hasOwnProperty.call(
                payload,
                'providerToolCallRef',
              ),
              toolCallId: payload.callId,
            },
          );
          if (referenceValidation.status === 'invalid') {
            break;
          }
          const providerToolCallRef = referenceValidation.status === 'valid'
            ? referenceValidation.reference
            : undefined;
          const toolCallIdentity = providerToolCallIdentityKey(
            payload.callId,
            providerToolCallRef,
          );
          // 澄清提问工具由 Main 随后发出的 authoritative clarification_request 入列，
          // 此处只隐藏常规 tool chip，绝不基于 Provider-local callId 创建第二张卡。
          const normalized = (payload.toolName ?? '').toLowerCase().replace(/[_-]/g, '');
          const isClarificationTool = normalized === 'askuserquestion';
          let streamId = getStreamingMessageId(targetSessionId);
          if (streamId && isClarificationTool) {
            forceFlushPendingStreamPatches(targetSessionId, streamId);
            const latestState = store();
            const currentMsg = findMessageById(getSessionMessages(latestState, targetSessionId), streamId);
            const provisional = currentMsg?.toolCalls?.find((call) => call.status === 'pending'
              && providerToolCallIdentityKey(call.id, call.providerToolCallRef) === toolCallIdentity);
            if (currentMsg && provisional) {
              latestState.updateMessageInSession(targetSessionId, streamId, {
                toolCalls: currentMsg.toolCalls!.filter((call) => call !== provisional),
                segments: currentMsg.segments?.filter((segment) => segment.type !== 'tool'
                  || providerToolCallIdentityKey(segment.toolCallId, segment.providerToolCallRef) !== toolCallIdentity),
              }, { scheduleProjection: true, ephemeral: true });
            }
          }
          const explicitMessageId = typeof payload.messageId === 'string'
            ? payload.messageId.trim()
            : '';
          if (!streamId && !isClarificationTool) {
            const existingMessage = explicitMessageId
              ? findMessageById(getSessionMessages(store(), targetSessionId), explicitMessageId)
              : undefined;
            if (existingMessage) {
              if (existingMessage.isComplete === true && generatingArguments) break;
              streamId = existingMessage.id;
              if (existingMessage.isComplete !== true) setStreamingMessageId(targetSessionId, streamId);
            } else {
              streamId = explicitMessageId || uid();
              setStreamingMessageId(targetSessionId, streamId);
              s.addMessageToSession(targetSessionId, {
                id: streamId,
                role: 'assistant',
                content: '',
                timestamp: msg.timestamp ?? Date.now(),
                isComplete: false,
                agentName: payload.agent,
                backendType: payload.backendType ?? undefined,
                modelId: payload.model ?? undefined,
                modelLabel: payload.modelLabel ?? undefined,
                providerLabel: payload.providerLabel ?? undefined,
                segments: [],
              }, {
                deferProjection: true,
                ephemeral: true,
              });
            }
          }
          if (streamId && !isClarificationTool) {
            const toolSegment = { type: 'tool' as const, toolCallId: payload.callId,
              ...(providerToolCallRef ? { providerToolCallRef } : {}) };
            const currentMsg = messageBeforeActivity(targetSessionId, streamId, toolSegment);
            if (currentMsg) {
              const currentTurnSequence = providerToolCallRef?.turnSequence;
              const interruptedReason = currentTurnSequence !== undefined ? t('chat.tools.argumentsInterrupted') : '';
              const previousPosition = currentMsg.toolCalls && argumentPositions.get(currentMsg.toolCalls);
              const position = previousPosition?.identity === toolCallIdentity ? previousPosition : undefined;
              const toolCalls = position ? [...currentMsg.toolCalls!] : (currentMsg.toolCalls ?? []).map((call) => (
                currentTurnSequence !== undefined
                && call.status === 'pending'
                && call.providerToolCallRef?.turnSequence !== undefined
                && call.providerToolCallRef.turnSequence < currentTurnSequence
                  ? { ...call, status: 'failed' as const, result: interruptedReason }
                  : call
              ));
              const existingIndex = position?.index ?? toolCalls.findIndex((toolCall) => (
                providerToolCallIdentityKey(
                  toolCall.id,
                  toolCall.providerToolCallRef,
                  Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
                )
                  === toolCallIdentity
              ));
              const existing = toolCalls[existingIndex];
              if (!existing || existing.status === 'pending') {
                const nextCall = {
                  id: payload.callId,
                  ...(typeof payload.parentCallId === 'string' ? { parentCallId: payload.parentCallId } : {}),
                  displayJson: mergeToolCallDisplayJson(
                    !payload.toolName || payload.toolName === existing?.name ? existing?.displayJson : undefined,
                    projectToolCallDisplayJson(payload.displayJson),
                  ),
                  name: payload.toolName ?? existing?.name ?? '',
                  arguments: generatingArguments ? {} : payload.arguments,
                  ...(generatingArguments
                    ? { argumentsJson: (existing?.argumentsJson ?? '') + payload.argumentsDelta }
                    : typeof payload.argumentsJson === 'string' ? { argumentsJson: payload.argumentsJson } : {}),
                  ...(providerToolCallRef ? { providerToolCallRef } : {}),
                  ...(payload.executionProvenance ? { executionProvenance: payload.executionProvenance } : {}),
                  ...(payload.providerName ? { providerName: payload.providerName } : {}),
                  status: generatingArguments ? 'pending' as const : 'running' as const,
                };
                if (existingIndex < 0) toolCalls.push(nextCall);
                else toolCalls[existingIndex] = nextCall;
              }
              // 在 segments 中记录工具调用的时序位置
              let segments = currentMsg.segments ?? [];
              if (position?.segments !== segments && !segments.some((segment) => (
                segment.type === 'tool'
                && providerToolCallIdentityKey(
                  segment.toolCallId,
                  segment.providerToolCallRef,
                  Object.prototype.hasOwnProperty.call(segment, 'providerToolCallRef'),
                ) === toolCallIdentity
              ))) {
                segments = [...segments, toolSegment];
              }
              argumentPositions.set(toolCalls, { identity: toolCallIdentity, index: existingIndex < 0 ? toolCalls.length - 1 : existingIndex, segments });
              store().updateMessageInSession(targetSessionId, streamId, { toolCalls, segments }, generatingArguments
                ? { deferProjection: true, ephemeral: true }
                : { scheduleProjection: true, ephemeral: true });
            }
          }
          break;
        }

        case 'tool_progress': {
          const payload = msg as unknown as { callId: string; sessionId?: string; progress?: unknown; providerToolCallRef?: unknown }
          const progress = readToolCallProgress(payload.progress)
          const validation = validateProviderToolCallReference(payload.providerToolCallRef, {
            fieldPresent: Object.prototype.hasOwnProperty.call(payload, 'providerToolCallRef'), toolCallId: payload.callId,
          })
          if (!progress || validation.status === 'invalid' || (progress.kind === 'codex_mcp' && !payload.sessionId)) break
          const reference = validation.status === 'valid' ? validation.reference : undefined
          const located = findToolCallLocation(store(), payload.callId, reference, payload.sessionId)
          if (!located?.message.toolCalls) break
          const identity = providerToolCallIdentityKey(payload.callId, reference)
          let changed = false
          const toolCalls = located.message.toolCalls.map(call => {
            if (
              providerToolCallIdentityKey(call.id, call.providerToolCallRef) === identity
              && (call.status === 'pending' || call.status === 'running')
              && (progress.kind !== 'codex_mcp' || (call.executionProvenance === 'provider_observed' && call.providerName === 'codex_cli'))
            ) {
              if (progress.kind === 'image_generation' && progress.previewDataUrl) {
                setLiveImageGenerationPreview(located.sessionId, call.id, progress.previewDataUrl)
              }
              const nextDisplayJson = withToolCallProgress(call.displayJson, progress)
              if (nextDisplayJson !== call.displayJson) {
                changed = true
                return { ...call, displayJson: nextDisplayJson }
              }
            }
            return call
          })
          if (changed) {
            store().updateMessageInSession(located.sessionId, located.message.id, { toolCalls }, { scheduleProjection: true, ephemeral: true })
          }
          break
        }

        // ── 工具结果 — 更新对应 tool call 状态 ──
        case 'tool_result': {
          const payload = msg as unknown as {
            sessionId?: string;
            messageId?: string;
            callId: string;
            success: boolean;
            parentCallId?: string;
            result?: unknown;
            resultJson?: string;
            resultReadback?: unknown;
            displayJson?: string;
            providerToolCallRef?: unknown;
            executionProvenance?: import('@shared/tools/toolExecutionProvenance').ToolExecutionProvenance;
            providerName?: string;
          };
          const referenceValidation = validateProviderToolCallReference(
            payload.providerToolCallRef,
            {
              fieldPresent: Object.prototype.hasOwnProperty.call(
                payload,
                'providerToolCallRef',
              ),
              toolCallId: payload.callId,
            },
          )
          if (referenceValidation.status === 'invalid') {
            break
          }
          const providerToolCallRef = referenceValidation.status === 'valid'
            ? referenceValidation.reference
            : undefined
          const targetIdentity = providerToolCallIdentityKey(
            payload.callId,
            providerToolCallRef,
          )
          const located = findToolCallLocation(
            store(),
            payload.callId,
            providerToolCallRef,
            payload.sessionId,
          )
          const resultJson = normalizeProviderVisibleToolResultJson(payload.resultJson)
          const displayJson = projectToolCallDisplayJson(payload.displayJson)
          if (located?.message.toolCalls) {
            // A result settles this call's owner, not every concurrently streaming
            // conversation. Read the owner again after flushing its queued text.
            forceFlushPendingStreamPatches(located.sessionId, located.message.id)
            const latestState = store()
            const current = findMessageById(getSessionMessages(latestState, located.sessionId), located.message.id)
            if (!current?.toolCalls) break
            const resultReadback = payload.success && payload.parentCallId === undefined && payload.sessionId === located.sessionId
              ? readLiveToolReceipt(payload.resultReadback, located.sessionId, payload.callId) : undefined
            const updated = current.toolCalls.map((toolCall) =>
              providerToolCallIdentityKey(
                toolCall.id,
                toolCall.providerToolCallRef,
                Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
              )
                === targetIdentity
                ? {
                    ...toolCall,
                    status: payload.success
                      ? ('completed' as const)
                      : ('failed' as const),
                    result:
                      resultJson
                        ? resultJson
                        : typeof payload.result === 'string'
                          ? payload.result
                          : JSON.stringify(payload.result),
                    ...(resultReadback || toolCall.resultReadback ? { resultReadback } : {}),
                    ...(displayJson ? { displayJson: mergeToolCallDisplayJson(toolCall.displayJson, displayJson) } : {}),
                    ...(payload.executionProvenance
                      ? { executionProvenance: payload.executionProvenance }
                      : {}),
                    ...(payload.providerName ? { providerName: payload.providerName } : {}),
                  }
                : toolCall,
            )
            const boundary = samplingBoundaries.get(located.sessionId)
            if (boundary?.messageId === located.message.id && !payload.parentCallId
                && providerToolCallRef?.turnSequence === boundary.modelTurn) {
              boundary.snapshot = captureSamplingBoundary(current.content, current.thinking, current.segments ?? [], updated)
            }
            latestState.updateMessageInSession(located.sessionId, located.message.id, { toolCalls: updated }, {
              scheduleProjection: true,
              ephemeral: true,
            })
          }
          break;
        }

        // ── Plan 更新 ──
        case 'plan_update': {
          const payload = msg as unknown as import('@shared/chat/workbenchProtocol').PlanUpdatePayload;
          if (isPlanOperationOwner(payload.operationOwner)) {
            const disposition = classifyPlanOperationResponse(payload.operationOwner, store())
            if (disposition === 'stale') break
            s.updatePlanFromServer(payload, payload.operationOwner);
            break
          }

          const activeState = store()
          const metadataSessionId = payload.metadata?.sessionId ?? null
          const metadataProjectPath = payload.metadata?.projectPath ?? null
          if (metadataSessionId && metadataSessionId !== activeState.currentSessionId) break
          if (
            metadataProjectPath
            && normalizePlanOperationProjectPath(metadataProjectPath)
              !== normalizePlanOperationProjectPath(resolveCurrentPlanProjectPath(activeState))
          ) break
          // An unowned empty update cannot prove which mounted Plan it may clear.
          const updateSteps = Array.isArray(payload.steps) ? payload.steps : []
          if (updateSteps.length === 0 && !payload.metadata) break
          s.updatePlanFromServer({
            ...payload,
            steps: updateSteps,
          });
          break;
        }

        case 'ui_action': {
          applyUiProtocolAction(s, msg as import('@shared/chat/workbenchMessageProtocol').UiActionPayload)
          break
        }

        // ── Plan 审批请求 ──
        case 'plan_approval': {
          const payload = msg as unknown as import('@shared/chat/workbenchProtocol').PlanApprovalPayload;
          const approvalMetadata = payload?.metadata;
          const approvalSteps = Array.isArray(payload?.steps) ? payload.steps : [];
          if (isPlanOperationOwner(payload?.operationOwner)) {
            if (classifyPlanOperationResponse(payload.operationOwner, store()) !== 'active') break
          } else {
            const activeState = store()
            if (approvalMetadata?.sessionId && approvalMetadata.sessionId !== activeState.currentSessionId) break
            if (
              approvalMetadata?.projectPath
              && normalizePlanOperationProjectPath(approvalMetadata.projectPath)
                !== normalizePlanOperationProjectPath(resolveCurrentPlanProjectPath(activeState))
            ) break
          }
          if (!approvalMetadata && approvalSteps.length === 0) break
          s.updatePlanFromServer({
            steps: approvalSteps,
            metadata: approvalMetadata,
            context: payload.context,
            successCriteria: payload.successCriteria,
          });
          s.setPendingPlanApproval({
            ...payload,
            steps: approvalSteps,
          });
          s.addToast({
            message: tr('bridge.planApprovalRequired', { title: approvalMetadata?.title ?? '' }),
            type: 'info',
          });
          break;
        }

        // ── Plan 管理操作结果 ──
        case 'plan_manage_result': {
          const payload = msg as unknown as import('@shared/chat/workbenchProtocol').PlanManageResultPayload;
          if (!isPlanOperationOwner(payload.operationOwner)) break
          if (classifyPlanOperationResponse(payload.operationOwner, store()) !== 'active') break
          s.addToast({
            message: payload.message ?? (
              payload.success
                ? tr('bridge.planManageSuccess', { action: payload.action })
                : tr('bridge.planManageFailed', { action: payload.action })
            ),
            type: payload.success ? 'success' : 'error',
          });
          break;
        }

        // ── Plan 列表响应 ──
        case 'plan_list': {
          const payload = msg as unknown as import('@shared/chat/workbenchProtocol').PlanListPayload;
          if (isPlanOperationOwner(payload.operationOwner)) {
            if (classifyPlanOperationResponse(payload.operationOwner, store()) !== 'active') break
          } else if (payload.source === 'ui_request') {
            // All renderer-issued requests carry an owner. A legacy unowned
            // response cannot safely select or clear the active Plan list.
            break
          }
          const sourceSession = payload.sessionId
            ? useWorkbenchStore.getState().sessions.find((session) => session.id === payload.sessionId) ?? null
            : null
          if (sourceSession && isLocalToolSession(sourceSession)) {
            break
          }
          if (payload.source === 'tool_result' || (payload.sessionId && payload.source !== 'ui_request')) {
            break
          }
          s.setPlanList(payload.plans);
          break;
        }

        case 'session_index_update': {
          const payload = msg as unknown as import('@shared/chat/workbenchMessageProtocol').SessionIndexUpdatePayload;
          if (Array.isArray(payload.sessions)) {
            s.mergeSessionIndex(payload.sessions);
          }
          const currentSessionId = useWorkbenchStore.getState().currentSessionId
          const targetSessionId = currentSessionId?.trim() || null
          const messagePageLoader = (window as unknown as {
            workbench?: Window['workbench']
          }).workbench
          if (
            targetSessionId
            && shouldRefreshSessionIndexMessages(payload, targetSessionId)
            && messagePageLoader
          ) {
            sessionIndexRefreshEpochTracker.retainOnly(new Set([targetSessionId]))
            const refreshEpoch = sessionIndexRefreshEpochTracker.begin(targetSessionId)
            const loadChangedMessages = loadRendererMessagePageCoalesced(messagePageLoader, {
              sessionId: targetSessionId,
              limit: SESSION_INDEX_REFRESH_MESSAGE_PAGE_SIZE,
            })

            void loadChangedMessages
              .then((page) => {
                const latestState = useWorkbenchStore.getState()
                if (
                  !bridgeEffectActive
                  || !sessionIndexRefreshEpochTracker.isCurrent(targetSessionId, refreshEpoch)
                  || latestState.currentSessionId !== targetSessionId
                ) {
                  return
                }
                const previousHistory = latestState.messageHistoryBySession[targetSessionId]
                const rawPageHistoryRevision = page.historyRevision
                const pageHistoryRevision = typeof rawPageHistoryRevision === 'number'
                  && Number.isSafeInteger(rawPageHistoryRevision)
                  && rawPageHistoryRevision >= 0
                  ? rawPageHistoryRevision
                  : undefined
                if (
                  pageHistoryRevision !== undefined
                  && previousHistory?.historyRevision !== undefined
                  && pageHistoryRevision < previousHistory.historyRevision
                ) {
                  return
                }
                const currentMessages = getSessionMessages(latestState, targetSessionId)
                let nextMessages = mergeLiveSessionIndexMessages(
                  currentMessages,
                  Array.isArray(page.messages) ? page.messages : [],
                  page,
                )
                const drainingMessageId = findDrainingMessageIdForSession(targetSessionId)
                if (drainingMessageId) {
                  const drainKey = getPendingStreamPatchKey(targetSessionId, drainingMessageId)
                  const settlement = pendingTerminalSettlements.get(drainKey)
                  const liveMsg = findMessageById(currentMessages, drainingMessageId)
                  const canonicalIdx = nextMessages.findIndex((candidate) => candidate.id === drainingMessageId)
                  if (settlement && liveMsg && canonicalIdx >= 0 && nextMessages[canonicalIdx]!.isComplete === true) {
                    const canonicalTerminal = nextMessages[canonicalIdx]!
                    pendingTerminalSettlements.set(drainKey, {
                      ...settlement,
                      terminalMessage: canonicalTerminal,
                    })
                    nextMessages = nextMessages.map((candidate, idx) => (
                      idx === canonicalIdx
                        ? {
                            ...canonicalTerminal,
                            content: liveMsg.content,
                            thinking: liveMsg.thinking,
                            segments: liveMsg.segments,
                            isComplete: false,
                          }
                        : candidate
                    ))
                  }
                }
                const restored = Array.isArray(page.messages)
                  ? page.messages
                  : []
                const refreshPageOldestId = restored[0]?.id ?? null
                const nextOldestId = nextMessages[0]?.id ?? null
                const alreadyLoadedOlderThanRefreshPage = Boolean(
                  previousHistory?.hasMore === false
                  && refreshPageOldestId
                  && nextOldestId
                  && refreshPageOldestId !== nextOldestId,
                )
                latestState.setMessagesForSession(targetSessionId, nextMessages, {
                  hasMore: Boolean(page.hasMore) && !alreadyLoadedOlderThanRefreshPage,
                  ...(page.hasMore && refreshPageOldestId ? { latestPageStartId: refreshPageOldestId } : {}),
                  loading: false,
                  oldestMessageId: nextMessages[0]?.id ?? null,
                  ...(pageHistoryRevision !== undefined
                    ? { historyRevision: pageHistoryRevision }
                    : {}),
                  ...(page.rewindStatus !== undefined ? { rewindStatus: page.rewindStatus } : {}),
                  firstHistorySequence: Number.isSafeInteger(nextMessages[0]?.historySequence)
                    ? nextMessages[0]!.historySequence!
                    : null,
                  lastHistorySequence: Number.isSafeInteger(nextMessages.at(-1)?.historySequence)
                    ? nextMessages.at(-1)!.historySequence!
                    : null,
                }, { deferProjectionSync: true })
              })
              .catch((error: unknown) => {
                if (bridgeEffectActive) {
                  console.warn('[Bridge] Failed to refresh changed session messages:', error)
                }
              })
              .finally(() => {
                sessionIndexRefreshEpochTracker.settle(targetSessionId, refreshEpoch)
              })
          }
          break;
        }

        // ── 上下文更新 (文件变更) ──
        case 'context_update': {
          const payload = msg as unknown as {
            files: Array<{
              filePath: string;
              state: string;
              linesAdded: number;
              linesDeleted: number;
              hasFullDiff: boolean;
            }>;
            totalStats: {
              linesAdded: number;
              linesDeleted: number;
              filesChanged: number;
            };
          };
          s.setContextFiles(payload.files as any);
          s.setContextStats(payload.totalStats);
          refreshWorkspaceGitStatus();
          break;
        }

        // ── API 配置确认 ──
        case 'config_ack': {
          const payload = msg as unknown as {
            success: boolean;
            message: string;
          };
          console.info('[Bridge] config_ack:', payload.success, payload.message);
          if (payload.success) void hydrateVoicePersonalPreferencesFromHost(true)
          if (!payload.success) {
            s.addToast({
              message: payload.message || tr('bridge.apiConfigFailed'),
              type: 'error',
            });
          }
          break;
        }

        // ── CLI 后端状态响应 ──
        case 'claude_code_status': {
          const payload = msg as unknown as {
            isInstalled: boolean;
            version?: string;
            authType: string;
            authStatus: string;
            userEmail?: string;
            subscriptionType?: string;
            runtimeHealth?: CliRuntimeHealth;
            healthMessage?: string;
            credentialPresent?: boolean;
            errorMessage?: string;
          };
          console.info('[Bridge] Claude Code 状态:', payload.authStatus);
          // 更新 backendStatus 中对应后端
          const current = s.backendStatus;
          if (current) {
            const backends = current.backends.map((b) =>
              b.id === 'claude_code'
                ? {
                    ...b,
                    installed: payload.isInstalled,
                    available: payload.runtimeHealth
                      ? payload.runtimeHealth === 'ready'
                      : payload.isInstalled && (payload.authStatus === 'logged_in' || payload.authStatus === 'api_key'),
                    version: payload.version ?? b.version,
                    authType: payload.authType,
                    authStatus: payload.authStatus,
                    subscriptionType: payload.subscriptionType ?? b.subscriptionType,
                    runtimeHealth: payload.runtimeHealth,
                    healthMessage: payload.healthMessage,
                    credentialPresent: payload.credentialPresent,
                  }
                : b,
            );
            s.setBackendStatus({ ...current, backends });
          }
          break;
        }

        case 'codex_status': {
          const payload = msg as unknown as {
            isInstalled: boolean;
            version?: string;
            authType: string;
            authStatus: string;
            subscriptionType?: string;
            runtimeHealth?: CliRuntimeHealth;
            healthMessage?: string;
            credentialPresent?: boolean;
          };
          console.info('[Bridge] Codex 状态:', payload.authStatus);
          const current = s.backendStatus;
          if (current) {
            const backends = current.backends.map((b) =>
              b.id === 'codex'
                ? {
                    ...b,
                    installed: payload.isInstalled,
                    available: payload.runtimeHealth
                      ? payload.runtimeHealth === 'ready'
                      : payload.isInstalled && (payload.authStatus === 'logged_in' || payload.authStatus === 'api_key'),
                    version: payload.version ?? b.version,
                    authType: payload.authType,
                    authStatus: payload.authStatus,
                    subscriptionType: payload.subscriptionType ?? b.subscriptionType,
                    runtimeHealth: payload.runtimeHealth,
                    healthMessage: payload.healthMessage,
                    credentialPresent: payload.credentialPresent,
                  }
                : b,
            );
            s.setBackendStatus({ ...current, backends });
          }
          break;
        }

        case 'grok_build_status': {
          const payload = msg as unknown as {
            isInstalled: boolean;
            version?: string;
            authType: string;
            authStatus: string;
            subscriptionType?: string;
            runtimeHealth?: CliRuntimeHealth;
            healthMessage?: string;
            credentialPresent?: boolean;
          };
          console.info('[Bridge] Grok Build status:', payload.authStatus);
          const current = s.backendStatus;
          if (current) {
            const backends = current.backends.map((b) =>
              b.id === 'grok_build'
                ? {
                    ...b,
                    installed: payload.isInstalled,
                    available: payload.runtimeHealth
                      ? payload.runtimeHealth === 'ready'
                      : payload.isInstalled && (payload.authStatus === 'logged_in' || payload.authStatus === 'api_key'),
                    version: payload.version ?? b.version,
                    authType: payload.authType,
                    authStatus: payload.authStatus,
                    subscriptionType: payload.subscriptionType ?? b.subscriptionType,
                    runtimeHealth: payload.runtimeHealth,
                    healthMessage: payload.healthMessage,
                    credentialPresent: payload.credentialPresent,
                  }
                : b,
            );
            s.setBackendStatus({ ...current, backends });
          }
          break;
        }

        // ── CLI 登录结果 ──
        case 'claude_code_login_result': {
          const payload = msg as unknown as {
            success: boolean;
            message: string;
            userEmail?: string;
          };
          console.info('[Bridge] Claude Code 登录:', payload.success, payload.message);
          s.addToast({
            message: payload.message || (
              payload.success
                ? tr('bridge.cliLoginSuccess', { backend: 'Claude Code' })
                : tr('bridge.cliLoginFailed', { backend: 'Claude Code' })
            ),
            type: payload.success ? 'success' : 'error',
          });
          // 登录成功后自动刷新状态
          if (payload.success) {
            // 状态更新会通过后续的 claude_code_status 消息到达
          }
          break;
        }

        case 'codex_login_result': {
          const payload = msg as unknown as {
            success: boolean;
            message: string;
          };
          console.info('[Bridge] Codex 登录:', payload.success, payload.message);
          s.addToast({
            message: payload.message || (
              payload.success
                ? tr('bridge.cliLoginSuccess', { backend: 'Codex' })
                : tr('bridge.cliLoginFailed', { backend: 'Codex' })
            ),
            type: payload.success ? 'success' : 'error',
          });
          break;
        }

        // ── 工作区消息 ──
        case 'workspace_list': {
          const payload = msg as unknown as {
            workspaces?: Workspace[];
            activeProjectPath?: string | null;
          };
          const workspaces = payload.workspaces ?? s.workspaces;
          if (workspaces.length && (payload.workspaces || payload.activeProjectPath)) {
            const restoredWorkspace = resolveWorkspaceListCurrentWorkspace({
              workspaces,
              activeProjectPath: payload.activeProjectPath,
              currentWorkspace: s.currentWorkspace,
              hasActiveSession: Boolean(s.currentSessionId),
            });
            if (payload.workspaces) {
              const fallback = s.filesWorksurface.fallbackWorkspace;
              const fallbackKey = fallback?.path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase();
              const mergedWorkspaces = fallback && fallbackKey && !payload.workspaces.some(
                (entry) => entry.path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase() === fallbackKey,
              )
                ? [...payload.workspaces, fallback]
                : payload.workspaces;
              s.setWorkspaces(mergedWorkspaces);
            }
            if (restoredWorkspace !== s.currentWorkspace) {
              s.setCurrentWorkspace(restoredWorkspace, {
                persistSessionPreference: false,
              });
            }
            if (payload.workspaces) console.info('[Bridge] 加载工作区列表:', payload.workspaces.length, '个');
          }
          break;
        }

        // ── 互动澄清请求 — 后端已脱敏的 ClarificationRequest，弹出 input rail 卡片 ──
        case 'clarification_request': {
          const payload = msg as unknown as {
            sessionId?: string;
            request_id: string;
            request?: ClarificationRequest;
          };
          const request = payload.request;
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          if (
            request
            && request.id
            && !store().clarificationResults[pendingClarificationKey(targetSessionId, request.id)]
          ) {
            const streamId = getStreamingMessageId(targetSessionId);
            if (streamId) forceFlushPendingStreamPatches(targetSessionId, streamId);
            s.enqueuePendingUserQuestion(targetSessionId, request);
          }
          break;
        }

        case 'clarification_request_resolved': {
          const payload = msg as unknown as {
            sessionId?: unknown;
            request_id?: unknown;
            status?: unknown;
          };
          const resolution = resolveClarificationRequestResolution(
            s.pendingUserQuestionQueue,
            payload.sessionId,
            payload.request_id,
            payload.status,
          );
          if (!resolution) break;
          const { entry, record } = resolution;
          const resultKey = pendingClarificationKey(entry.sessionId, record.request.id);
          if (!s.clarificationResults[resultKey]) {
            s.recordClarificationResult(entry.sessionId, record);
          }
          s.removePendingUserQuestion(entry.sessionId, entry.request.id);
          break;
        }

        case 'runtime_capability_execution': {
          const payload = msg as unknown as RuntimeCapabilityExecutionLiveBridgePayload;
          const lineageMessageId = typeof payload.lineage_message_id === 'string'
            ? payload.lineage_message_id.trim()
            : '';
          const attachedToMessageId = typeof payload.attached_to_message_id === 'string'
            ? payload.attached_to_message_id.trim()
            : '';
          if (!lineageMessageId || !attachedToMessageId) {
            break;
          }
          const providerReferenceValidation = validateProviderToolCallReference(
            payload.provider_tool_call_ref,
            {
              fieldPresent: Object.prototype.hasOwnProperty.call(
                payload,
                'provider_tool_call_ref',
              ),
            },
          );
          if (providerReferenceValidation.status === 'invalid') {
            break;
          }
          const providerToolCallRef = providerReferenceValidation.status === 'valid'
            ? providerReferenceValidation.reference
            : undefined;
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          const rawExecutionTimestamp = payload.execution_timestamp ?? payload.timestamp;
          const parsedExecutionTimestamp = rawExecutionTimestamp instanceof Date
            ? rawExecutionTimestamp.getTime()
            : typeof rawExecutionTimestamp === 'number'
              ? rawExecutionTimestamp
              : Date.parse(rawExecutionTimestamp);
          if (!Number.isFinite(parsedExecutionTimestamp)) {
            break;
          }
          const timestamp = Math.floor(parsedExecutionTimestamp);
          forceFlushPendingStreamPatches(targetSessionId, attachedToMessageId);
          const latestState = store();
          const currentAssistantMessage = findMessageById(getSessionMessages(latestState, targetSessionId), attachedToMessageId);
          if (!currentAssistantMessage || currentAssistantMessage.role !== 'assistant') {
            break;
          }
          const baseOutputSummary = summarizeRuntimeCapabilityOutput(payload.output);
          const frozenDisplayFields = extractFrozenDisplayFields(payload.output);
          const displayCommand = typeof payload.display_input?.command === 'string'
            && payload.display_input.command.trim()
            ? payload.display_input.command.trim()
            : undefined;
          const displayInputFields = payload.capability_name === 'run_command' && displayCommand
            ? { displayCommand }
            : {};
          const outputSummary = baseOutputSummary
            || Object.keys(frozenDisplayFields).length > 0
            || Object.keys(displayInputFields).length > 0
            ? { ...(baseOutputSummary ?? {}), ...frozenDisplayFields, ...displayInputFields }
            : undefined;
          const diagnostic = describeRuntimeCapabilityFailure(payload);
          const promptSnapshot = resolveRuntimePromptSnapshotForSession(latestState, targetSessionId);
          const runtimeTraceSnapshot = {
            ...createRuntimeCapabilityTraceSnapshot({
              ...payload,
              sessionId: targetSessionId,
              timestamp,
            }),
            ...(promptSnapshot ? { prompt: promptSnapshot } : {}),
          };
          let modelVisibleResult: RuntimeCapabilityModelVisibleResult | undefined;
          try {
            modelVisibleResult = buildRuntimeCapabilityModelVisibleResult({
              messageId: attachedToMessageId,
              chainItemId: lineageMessageId,
              capabilityId: payload.capability_id,
              capabilityName: payload.capability_name,
              capabilityKind: payload.capability_kind,
              status: payload.status,
              ok: payload.ok,
              recordedAt: timestamp,
              output: payload.output,
            });
          } catch {
            modelVisibleResult = undefined;
          }
          const chainItem: RuntimeCapabilityChatChainItem = {
            id: lineageMessageId,
            traceId: runtimeTraceSnapshot.traceId,
            capabilityId: payload.capability_id,
            capabilityName: payload.capability_name,
            capabilityKind: payload.capability_kind,
            status: payload.status,
            ok: payload.ok,
            durationMs: payload.duration_ms,
            error: payload.error,
            recoveryPolicy: payload.recovery_policy,
            dispatch: payload.dispatch,
            outputSummary,
            modelVisibleResult,
            ...(providerToolCallRef ? { providerToolCallRef } : {}),
            ...(payload.order_anchor ? { orderAnchor: payload.order_anchor } : {}),
            diagnostic,
            timestamp,
          };
          latestState.updateMessageInSession(targetSessionId, attachedToMessageId, {
            meta: mergeRuntimeCapabilityChatChainItem(currentAssistantMessage.meta, chainItem),
            segments: appendRuntimeCapabilityLiveSegment(
              currentAssistantMessage.segments,
              lineageMessageId,
            ),
          }, {
            deferProjection: true,
            ephemeral: true,
          });
          break;
        }

        // ── 错误 ──
        case 'runtime_task_notification': {
          // Runtime task notifications are shown by lightweight toasts and Runtime debug panels.
          // They are still injected into future chat turns through the notification queue, so
          // adding a visible system message here only makes the conversation noisy.
          const notification = msg as unknown as RuntimeTaskNotification
          dispatchRuntimeTaskNotificationBridgeEvent(notification)
          break;
        }

        case 'runtime_command_task_update': {
          const task = (msg as unknown as { task?: unknown }).task
          if (task && typeof task === 'object') {
            dispatchRuntimeCommandTaskBridgeEvent(task as RuntimeCommandTaskBridgeSnapshot)
          }
          break;
        }

        case 'provider_neutral_command_task_update': {
          const update = msg as unknown as {
            sessionId?: unknown
            workspacePath?: unknown
            task?: unknown
            timestamp?: unknown
          }
          if (
            typeof update.sessionId === 'string'
            && typeof update.workspacePath === 'string'
            && update.task
            && typeof update.task === 'object'
          ) {
            dispatchProviderNeutralCommandTaskBridgeEvent({
              sessionId: update.sessionId,
              workspacePath: update.workspacePath,
              task: update.task as import('@shared/runtime/runtimeCommandTask').ProviderNeutralCommandTaskLifecycleSnapshot,
              ...(typeof update.timestamp === 'number' ? { timestamp: update.timestamp } : {}),
            })
          }
          break;
        }

        case 'runtime_checkpoint_update': {
          const update = msg as unknown as RuntimeCheckpointBridgeUpdate
          if (update.checkpoint && typeof update.checkpoint === 'object') {
            dispatchRuntimeCheckpointBridgeEvent(update)
          }
          break;
        }

        case 'error': {
          const payload = msg as RendererChatErrorEvent;
          console.error('[Bridge] bridge error:', payload.code, payload.message);
          const targetSessionId = resolveTargetSessionId(payload.sessionId);
          if (targetSessionId) clearPendingRetry(targetSessionId)
          setAutoContextCompactionActivity(targetSessionId, false);
          applyProviderStructuredToolsCapability(payload.modelCapability);
          const occurredAt = typeof payload.timestamp === 'number' ? payload.timestamp : Date.now();
          const recoveryPolicy = payload.recoveryPolicy;
          const requestId = typeof payload.requestId === 'string'
            ? payload.requestId.trim()
            : '';
          const userMessageId = typeof payload.userMessageId === 'string'
            ? payload.userMessageId.trim()
            : '';
          const turnError = {
            source: 'bridge' as const,
            code: payload.code,
            message: payload.message,
            occurredAt,
            ...(requestId ? { requestId } : {}),
            ...(userMessageId ? { userMessageId } : {}),
            ...(recoveryPolicy !== undefined ? { recoveryPolicy } : {}),
          };
          const continuationMessageId = typeof payload.continuationMessageId === 'string'
            ? payload.continuationMessageId.trim()
            : '';
          const responseMessageId = typeof payload.messageId === 'string'
            ? payload.messageId.trim()
            : '';
          const drainingMessageId = findDrainingMessageIdForSession(targetSessionId);
          if (
            drainingMessageId
            && drainingMessageId !== continuationMessageId
            && drainingMessageId !== responseMessageId
          ) {
            forceFlushPendingStreamPatches(targetSessionId, drainingMessageId);
          }
          let attachedToMessage = false;
          if (continuationMessageId) {
            forceFlushPendingStreamPatches(targetSessionId, continuationMessageId);
            const targetMessage = getSessionMessages(s, targetSessionId).find((m) => m.id === continuationMessageId);
            if (targetMessage) {
              s.updateMessageInSession(targetSessionId, continuationMessageId, {
                isComplete: true,
                ...interruptedToolDraftUpdates(targetMessage, t('chat.tools.argumentsInterrupted')),
                meta: mergeMessageMeta(targetMessage.meta, {
                  ...(targetMessage.meta?.turnError ? {} : { turnError }),
                  continuation: {
                    status: 'failed',
                    completedAt: occurredAt,
                    errorCode: payload.code,
                    errorMessage: payload.message,
                    recoveryPolicy,
                  },
                }),
              }, {
                scheduleProjection: true,
                ephemeral: true,
              });
              attachedToMessage = true;
            }
            if (getStreamingMessageId(targetSessionId) === continuationMessageId) {
              setStreamingMessageId(targetSessionId, null);
            }
          } else {
            const targetMessageId = responseMessageId;
            if (targetMessageId) {
              forceFlushPendingStreamPatches(targetSessionId, targetMessageId);
              const targetMessage = getSessionMessages(s, targetSessionId).find((m) => m.id === targetMessageId);
              if (targetMessage) {
                s.updateMessageInSession(targetSessionId, targetMessageId, {
                  isComplete: true,
                  ...interruptedToolDraftUpdates(targetMessage, t('chat.tools.argumentsInterrupted')),
                  meta: mergeMessageMeta(targetMessage.meta, {
                    turnError,
                    runtimeActivity: {
                      status: 'failed',
                      completedAt: occurredAt,
                      errorCode: payload.code,
                      recoveryPolicy,
                    },
                  }),
                }, {
                  scheduleProjection: true,
                  ephemeral: true,
                });
                attachedToMessage = true;
              }
              if (getStreamingMessageId(targetSessionId) === targetMessageId) {
                setStreamingMessageId(targetSessionId, null);
              }
            }
          }
          if (!attachedToMessage) {
            forceFlushSessionStreamPatches(targetSessionId);
            clearPendingStreamStateForSession(targetSessionId);
            s.addMessageToSession(targetSessionId, {
              id: responseMessageId || uid(),
              role: 'assistant',
              content: '',
              timestamp: occurredAt,
              isComplete: true,
              backendType: payload.backendType ?? undefined,
              modelId: payload.model,
              modelLabel: payload.modelLabel,
              providerLabel: payload.providerLabel,
              segments: [],
              meta: { turnError },
            }, {
              deferProjection: false,
              ephemeral: true,
            });
          }
          if (!continuationMessageId && !responseMessageId) {
            setStreamingMessageId(targetSessionId, null);
          }
          pendingMessageMetadata.clearSession(targetSessionId);
          break;
        }

        // ── 未处理的消息类型 ──
        default: {
          console.debug('[Bridge] 未处理消息类型:', msg.type, msg);
        }
      }
    };

    const releaseRecoveredHistories = onSessionHistoriesRecovered(ids => {
      for (const id of ids) {
        clearPendingRetry(id)
        setAutoContextCompactionActivity(id, false)
        clearPendingStreamStateForSession(id)
        pendingMessageMetadata.clearSession(id)
        setStreamingMessageId(id, null)
      }
      if (!pendingStreamPatches.size) streamPatchFlushScheduler.cancel()
    })

    const releaseSteering = window.workbench?.onChatSteeringAccepted?.((event) => {
      if (!bridgeEffectActive || event.sessionId !== event.history.sessionId) return
      const state = store()
      const history = state.messageHistoryBySession[event.sessionId]
      if ((history?.historyRevision ?? -1) > event.history.historyRevision) return
      clearPendingStreamStateForMessage(event.sessionId, event.assistantMessageId)
      setAutoContextCompactionActivity(event.sessionId, false)
      pendingMessageMetadata.clearSession(event.sessionId)
      setStreamingMessageId(event.sessionId, null)
      state.setMessagesForSession(event.sessionId, getSessionMessages(state, event.sessionId)
        .filter(message => message.id !== event.assistantMessageId), history)
      workbenchConnection.onMessage?.({ ...event.history })
      // Keep the still-running turn visible after the newly committed user row.
      store().addMessageToSession(event.sessionId, {
        id: event.assistantMessageId, role: 'assistant', content: '', timestamp: Date.now(), isComplete: false, segments: [],
      }, { deferProjection: false, ephemeral: true })
      setStreamingMessageId(event.sessionId, event.assistantMessageId)
    })

    const unsubscribeSessionSwitch = useWorkbenchStore.subscribe((state, prevState) => {
      if (prevState.currentSessionId && state.currentSessionId !== prevState.currentSessionId) {
        forceFlushSessionStreamPatches(prevState.currentSessionId)
      }
    })

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        forceFlushPendingStreamPatches()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    // ─── 发起连接 ───
    workbenchConnection.connect();

    // ─── 清理 ───
    return () => {
      bridgeEffectActive = false;
      for (const activity of manualCompactions.values()) finishManualContextCompactionActivity(activity)
      releaseRecoveredHistories()
      releaseSteering?.()
      unsubscribeSessionSwitch()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      sessionIndexRefreshEpochTracker.reset();
      streamPatchFlushScheduler.cancel();
      flushPendingStreamPatches();
      pendingStreamPatches.clear();
      streamPacingStates.clear();
      pendingTerminalSettlements.clear();
      pendingMessageMetadata.clear();
      workbenchConnection.onMessage = null;
      workbenchConnection.onStatusChange = null;
      workbenchConnection.onReconnectAttemptChange = null;
      workbenchConnection.disconnect();
    };
  }, []);
}
