// SPDX-License-Identifier: MPL-2.0
import { mergeAuthoritativeSessionHistoryPageMessages } from '@/features/chat/history/sessionRecoveryProjection'
/**
 * useWorkbenchBridge — 工作台桥接钩子
 *
 * 职责:
 *  1. App 挂载时连接桌面桥接
 *  2. 将服务端消息路由到 Zustand store
 *  3. 管理流式消息状态 (stream_start → chunk → end)
 *  4. 卸载时断开连接
 *
 * 使用方式: 在 AppShell 中调用一次即可。
 */

import { useEffect, useRef } from 'react';
import { workbenchConnection } from '@/app/ipcConnection';
import { refreshAvailableModels, requestPlanList } from '@/app/workbenchBridge';
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store';
import type { BackendType, ModelOption } from '@/store';
import type { ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type {
  ContextWindowCapabilityIdentity,
  ContextWindowSource,
  ContextWindowStatus,
} from '@shared/providers/modelCapabilities'
import type { CliRuntimeHealth } from '@shared/providers/cliRuntimeHealth'
import { ensureActiveSessionWorkspace } from '@/features/sessions/sessionWorkspace';
import { isLocalToolSession } from '@/features/sessions/localToolSessionMetadata';
import type { ChatMessage, ProtocolMessage } from '@shared/chat/workbenchMessageProtocol';
import type { ChatSessionHistoryCommitSource } from '@shared/chat/chatSessionHistoryCommit'
import type { RendererHistoryMessage } from '@shared/chat/rendererMessagePage'
import { useI18n } from '@/i18n/I18nProvider';
import type { TranslationKey, TranslationParams } from '@shared/i18n/core';
import { applyUiProtocolAction } from '@/features/workbench/uiProtocolActions';
import {
  buildClarificationResult,
  normalizeClarificationRequest,
  type ClarificationRecord,
  type ClarificationRequest,
  type ClarificationStatus,
} from '@shared/tools/clarification';
import {
  findPendingClarification,
  pendingClarificationKey,
  type PendingClarificationEntry,
  type PendingClarificationQueue,
} from '@/features/chat/turn-control/pendingClarificationQueue';
import {
  createRuntimeCapabilityTraceSnapshot,
  describeRuntimeCapabilityFailure,
  readRuntimeCommandTaskTraceSummary,
  summarizeRuntimeCapabilityOutput,
  extractFrozenDisplayFields,
} from '@/features/runtime/runtimeTraceRecorder';
import {
  buildRuntimeCapabilityModelVisibleResult,
} from '@shared/providers/runtimeCapabilityResultTranscript'
import {
  validateProviderToolCallReference,
} from '@shared/providers/providerToolCallReference'
import { findUniqueProviderToolCallLocation } from '@/features/chat/activity/providerToolCallIdentityIndex'
import {
  isSameBridgeSegment,
  mergeReloadedMessages,
  readRuntimeCapabilityChatChainItems,
  type RuntimeCapabilityChatChainItem,
} from '@/features/chat/history/messageReloadMerge'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  DEEPSEEK_FALLBACK_MODEL,
} from '@shared/providers/providerDefaults'
import {
  filterChatModelSources,
  pickPreferredChatModel,
  resolveLegacyCliChatBackend,
} from '@/features/chat/models/chatModelSourcePolicy'
import type { RuntimePromptSnapshot } from '@shared/runtime/runtimeTrace';
import {
  routeStreamChunk,
  hasRoutedContent,
  appendTextSegment,
  appendThinkingSegment,
  buildInitialMessageSegments,
  mergeMessageMeta,
  normalizeInitialThinkingChunk,
  type ChunkRouteResult,
} from './streamParser';
import type { RuntimeTaskNotification } from '@/features/runtime/runtimeTaskNotifications'
import {
  dispatchRuntimeCheckpointBridgeEvent,
  dispatchRuntimeCommandTaskBridgeEvent,
  dispatchProviderNeutralCommandTaskBridgeEvent,
  dispatchRuntimeTaskNotificationBridgeEvent,
  type RuntimeCheckpointBridgeUpdate,
  type RuntimeCommandTaskBridgeSnapshot,
} from '@/features/runtime/runtimeBridgeEvents'
import {
  normalizeProviderMessageMetadata,
  type ProviderMessageMetadata,
} from '@shared/providers/messageMetadata'
import {
  applyProviderStructuredToolsCapabilityToModelOptions,
  buildProviderStructuredToolsCapabilityProjection,
  fingerprintProviderEndpoint,
  normalizeProviderStructuredToolsCapabilityProjection,
} from '@shared/providers/modelCapabilities'
import type { ProviderStructuredToolsCapabilityProjection } from '@shared/providers/providerStructuredToolsCapability'

export {
  bridgeSegmentKey,
  countPayloadItems,
  hasInFlightToolCall,
  hasRuntimeCapabilityObservability,
  isSameBridgeSegment,
  mergeReloadedMessages,
  mergeRunningToolCallsAcrossReload,
  mergeRuntimeCapabilityItems,
  mergeRuntimeCapabilityMetaAcrossReload,
  mergeRuntimeCapabilityObservabilityAcrossReload,
  mergeRuntimeCapabilitySegmentsAcrossReload,
  mergeTerminalReloadedMessage,
  messagePayloadWeight,
  readRuntimeCapabilityChatChainItems,
} from '@/features/chat/history/messageReloadMerge'
export type { RuntimeCapabilityChatChainItem } from '@/features/chat/history/messageReloadMerge'

/** 生成唯一 ID */
export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export const STREAM_TEXT_UI_FLUSH_MS = 50
export const STREAM_TEXT_PACED_UI_FLUSH_MS = 14
export const STREAM_TEXT_SMOOTHING_HORIZON_MS = 220
export const STREAM_ADAPTIVE_HORIZON_MIN_MS = 160
export const STREAM_ADAPTIVE_HORIZON_MAX_MS = 900
export const STREAM_TAIL_DRAIN_HORIZON_MS = 140
export const STREAM_TAIL_DRAIN_MAX_CHARS = 4_000
export const STREAM_THINKING_UI_FLUSH_MS = 200
export const SESSION_INDEX_REFRESH_MESSAGE_PAGE_SIZE = RENDERER_MESSAGE_PAGE_SIZE

export function resolveApiModelStructuredToolsCapability(input: {
  provider: string
  model: string
  endpoint?: string | null
  capability?: unknown
}) {
  return normalizeProviderStructuredToolsCapabilityProjection(input.capability)
    ?? buildProviderStructuredToolsCapabilityProjection({
      provider: input.provider,
      model: input.model,
      endpoint: input.endpoint,
      structuredToolsAvailability: 'unknown',
    })
}
export type PendingStreamPatch = {
  sessionId: string
  messageId: string
  parts: PendingStreamPatchPart[]
  beforeSegment?: Extract<NonNullable<ChatMessage['segments']>[number], { type: 'tool' | 'provider_activity' }>
  meta?: Record<string, unknown>
}

export type PendingStreamPatchPart =
  | { type: 'text'; content: string }
  | { type: 'thinking'; content: string }

export function createPendingStreamPatchParts(
  routed: ChunkRouteResult,
): PendingStreamPatchPart[] {
  const parts: PendingStreamPatchPart[] = []
  if (routed.thinking) {
    parts.push({ type: 'thinking', content: routed.thinking })
  }
  if (routed.visible) {
    parts.push({ type: 'text', content: routed.visible })
  }
  return parts
}

export function countPendingStreamPatchChars(patch: PendingStreamPatch): number {
  return patch.parts.reduce((sum, part) => sum + part.content.length, 0)
}

export function createPendingStreamPatch(
  sessionId: string,
  messageId: string,
  routed: ChunkRouteResult & { meta?: Record<string, unknown> },
): PendingStreamPatch {
  return {
    sessionId,
    messageId,
    parts: createPendingStreamPatchParts(routed),
    ...(routed.meta ? { meta: routed.meta } : {}),
  }
}

export function mergePendingStreamPatch(
  current: PendingStreamPatch,
  routed: ChunkRouteResult & { meta?: Record<string, unknown> },
): PendingStreamPatch {
  for (const part of createPendingStreamPatchParts(routed)) {
    const previous = current.parts.at(-1)
    if (previous?.type === part.type) {
      previous.content += part.content
    } else {
      current.parts.push(part)
    }
  }
  current.meta = mergeMessageMeta(current.meta, routed.meta)
  return current
}

export type StreamPatchFlushPriority = 'paced_text' | 'text' | 'thinking'

const INLINE_PAIRED_MARKDOWN_MARKERS = new Set(['*', '`', '~', '_'])
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/u

export function snapStreamTextSliceEnd(text: string, rawEnd: number): number {
  if (rawEnd <= 0) return 0
  if (rawEnd >= text.length) return text.length
  let end = rawEnd

  // Only snap constructs whose terminator is already in this bounded window.
  const start = Math.max(0, end - 24)
  const fenceWindow = text.slice(start, end + 25)
  const line = fenceWindow.lastIndexOf('\n', end - start - 1) + 1
  if (start === 0 || line > 0 || text[start - 1] === '\n') {
    const fence = /^(?:`{3,}|~{3,})[^\r\n]*\r?\n/u.exec(fenceWindow.slice(line))
    if (fence && start + line < end && start + line + fence[0].length > end) return start + line + fence[0].length
  }
  const linkWindowStart = Math.max(0, end - 66)
  const opener = text.slice(linkWindowStart, end + 1).lastIndexOf('](')
  if (opener >= 0) {
    let depth = 1
    for (let i = linkWindowStart + opener + 2; i < Math.min(text.length, end + 64); i++) {
      const char = text[i]!
      if (/\s/u.test(char)) break
      if (char === '\\' && /[()\\]/u.test(text[i + 1] ?? '')) i++
      else if (char === '(') depth++
      else if (char === ')' && --depth === 0) {
        if (i >= end) return i + 1
        break
      }
    }
  }

  // Avoid H1 -> H2 -> H3 font-size bounce when a Markdown heading prefix is buffered together.
  if (text[end - 1] === '#' || text[end] === '#') {
    let lineStart = end - 1
    while (lineStart > 0 && text[lineStart - 1] !== '\n') {
      lineStart -= 1
    }
    const prefix = text.slice(lineStart, end)
    if (/^\s*#*$/u.test(prefix)) {
      const limit = Math.min(text.length, end + 6)
      while (end < limit && text[end] === '#') {
        end += 1
      }
      if (end < text.length && text[end] === ' ') {
        end += 1
      }
    }
  }

  // Keep adjacent paired Markdown delimiters (**, ```, ~~, __) intact.
  if (end < text.length) {
    const marker = text[end - 1]!
    if (INLINE_PAIRED_MARKDOWN_MARKERS.has(marker) && text[end] === marker) {
      const limit = Math.min(text.length, end + 4)
      while (end < limit && text[end] === marker) {
        end += 1
      }
    }
  }

  // Snap short ASCII words/identifiers within a bounded lookahead cap so low-budget frames do not jump long identifiers.
  if (end < text.length && ASCII_WORD_CHAR_RE.test(text[end - 1]!) && ASCII_WORD_CHAR_RE.test(text[end]!)) {
    const maxExtra = Math.min(6, Math.max(4, Math.ceil(rawEnd * 0.75)))
    const limit = Math.min(text.length, end + maxExtra)
    let probe = end
    while (probe < limit && ASCII_WORD_CHAR_RE.test(text[probe]!)) {
      probe += 1
    }
    if (probe >= text.length || !ASCII_WORD_CHAR_RE.test(text[probe]!)) {
      end = probe
    }
  }

  if (end < text.length && text.charCodeAt(end - 1) === 0x0d && text.charCodeAt(end) === 0x0a) {
    end += 1
  }
  if (end < text.length) {
    const prevCode = text.charCodeAt(end - 1)
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end += 1
    }
  }
  return Math.min(text.length, end)
}

export interface StreamPatchPacingState {
  lastChunkArrivalMs?: number
  chunkCount: number
  interChunkEwmaMs: number
  chunkCharsEwma: number
  throughputCharsPerMs: number
  unmeasuredChars: number
  cruiseRateCharsPerMs: number
  carryChars: number
  lastStepMs?: number
  lastCommitMs?: number
  draining: boolean
  drainRateCharsPerMs?: number
}

export function createStreamPatchPacingState(): StreamPatchPacingState {
  return {
    chunkCount: 0,
    interChunkEwmaMs: STREAM_TEXT_SMOOTHING_HORIZON_MS,
    chunkCharsEwma: 0,
    throughputCharsPerMs: 0,
    unmeasuredChars: 0,
    cruiseRateCharsPerMs: 0,
    carryChars: 0,
    draining: false,
  }
}

export function observeStreamChunkArrival(
  state: StreamPatchPacingState,
  nowMs: number,
  chunkChars = 0,
): void {
  if (chunkChars > 0) {
    state.chunkCharsEwma = state.chunkCharsEwma ? 0.7 * state.chunkCharsEwma + 0.3 * chunkChars : chunkChars
  }
  if (state.lastChunkArrivalMs !== undefined) {
    const deltaMs = nowMs - state.lastChunkArrivalMs
    state.unmeasuredChars += chunkChars
    if (deltaMs >= 8) {
      const clampedDelta = Math.min(1_000, deltaMs)
      const alpha = clampedDelta > state.interChunkEwmaMs ? 0.5 : 0.35
      state.interChunkEwmaMs = state.chunkCount === 1 ? clampedDelta
        : state.interChunkEwmaMs * (1 - alpha) + clampedDelta * alpha
      if (chunkChars > 0) {
        const rate = Math.min(2.2, Math.max(0.04, state.unmeasuredChars / deltaMs))
        state.throughputCharsPerMs = state.throughputCharsPerMs
          ? state.throughputCharsPerMs * 0.7 + rate * 0.3 : rate
      }
      state.unmeasuredChars = 0
      state.lastChunkArrivalMs = nowMs
      state.chunkCount += 1
    }
    return
  }
  state.lastChunkArrivalMs = nowMs
  state.chunkCount = 1
}

export function beginStreamPatchTailDrain(
  state: StreamPatchPacingState,
  pendingChars: number,
  horizonMs = Math.min(280, Math.max(STREAM_TAIL_DRAIN_HORIZON_MS, Math.round(pendingChars * 0.18))),
): void {
  state.draining = true
  state.drainRateCharsPerMs = Math.max(state.drainRateCharsPerMs ?? 0.08, pendingChars / Math.max(40, horizonMs))
}

function isMicroStream(state: StreamPatchPacingState): boolean {
  return state.chunkCount >= 2 && state.chunkCharsEwma > 0 && state.chunkCharsEwma <= 12 && state.interChunkEwmaMs <= 48
}

export function resolveAdaptiveStreamHorizonMs(
  state: StreamPatchPacingState,
  displayedLength = 0,
  pendingChars = 0,
): number {
  if (state.draining) {
    return STREAM_TAIL_DRAIN_HORIZON_MS
  }
  if (isMicroStream(state)) return Math.min(120, Math.max(64, state.interChunkEwmaMs * 2.5))
  let baseHorizonMs = Math.min(STREAM_ADAPTIVE_HORIZON_MAX_MS, Math.max(STREAM_ADAPTIVE_HORIZON_MIN_MS, state.interChunkEwmaMs))
  if (state.chunkCount <= 1) {
    baseHorizonMs = Math.max(pendingChars, state.chunkCharsEwma) >= 32
      ? Math.min(680, Math.max(320, Math.round((pendingChars || state.chunkCharsEwma) * 2)))
      : STREAM_TEXT_SMOOTHING_HORIZON_MS
  }
  return displayedLength > 12_000
    ? Math.max(96, Math.round(baseHorizonMs * 0.55))
    : baseHorizonMs
}

export function stepStreamPatchPacingBudget(
  state: StreamPatchPacingState,
  input: {
    pendingChars: number
    nowMs: number
    displayedLength?: number
    minCommitIntervalMs?: number
    forceInitialChar?: boolean
  },
): number {
  if (input.pendingChars <= 0) {
    state.carryChars = 0
    state.lastStepMs = input.nowMs
    return 0
  }
  const dtMs = state.lastStepMs === undefined
    ? STREAM_TEXT_PACED_UI_FLUSH_MS
    : Math.min(64, Math.max(0, input.nowMs - state.lastStepMs))
  state.lastStepMs = input.nowMs

  if (state.draining && input.pendingChars <= 3) {
    return input.pendingChars
  }

  let ratePerMs: number
  if (state.draining) {
    ratePerMs = state.drainRateCharsPerMs ?? input.pendingChars / STREAM_TAIL_DRAIN_HORIZON_MS
  } else {
    const horizonMs = resolveAdaptiveStreamHorizonMs(state, input.displayedLength, input.pendingChars)
    const packetChars = state.chunkCharsEwma || input.pendingChars
    const initialRate = Math.min(0.28, 0.12 + packetChars / 2_000)
    const baseRate = state.throughputCharsPerMs > 0 ? 0.95 * state.throughputCharsPerMs
      : Math.min(initialRate, Math.max(0.12, input.pendingChars / horizonMs))
    const highWater = baseRate * horizonMs * 1.35
    let targetRate = baseRate
    if (state.chunkCount > 1 && input.pendingChars > highWater) {
      targetRate += (input.pendingChars - highWater) / (horizonMs * 0.85)
    } else if (input.pendingChars < baseRate * horizonMs * 0.30) {
      targetRate = Math.max(0.04, baseRate * 0.55)
    }
    state.cruiseRateCharsPerMs = state.cruiseRateCharsPerMs
      ? 0.7 * state.cruiseRateCharsPerMs + 0.3 * targetRate : baseRate
    ratePerMs = state.cruiseRateCharsPerMs
  }

  state.carryChars = Math.min(input.pendingChars, state.carryChars + ratePerMs * dtMs)
  if (!state.draining && isMicroStream(state) && input.pendingChars <= 12) state.carryChars = input.pendingChars
  if (input.forceInitialChar && state.carryChars < 1) {
    state.carryChars = 1
  }

  const minCommitMs = input.minCommitIntervalMs ?? STREAM_TEXT_PACED_UI_FLUSH_MS
  const sinceLastCommit = state.lastCommitMs === undefined
    ? Number.POSITIVE_INFINITY
    : input.nowMs - state.lastCommitMs
  if (!input.forceInitialChar && sinceLastCommit + 0.5 < minCommitMs) {
    return 0
  }

  const wholeChars = Math.floor(state.carryChars)
  if (wholeChars < 1) {
    return 0
  }
  return Math.min(input.pendingChars, wholeChars)
}

export function commitStreamPatchPacingStep(
  state: StreamPatchPacingState,
  emittedChars: number,
  nowMs: number,
  hasRemainder: boolean,
): void {
  state.lastCommitMs = nowMs
  state.carryChars = hasRemainder
    ? Math.max(-2, state.carryChars - emittedChars)
    : 0
}

export function takePacedStreamPatchSlice(
  patch: PendingStreamPatch,
  options?: {
    budgetChars?: number
    elapsedMs?: number
    horizonMs?: number
    displayedLength?: number
    draining?: boolean
  },
): { emitted: PendingStreamPatch; remainder: PendingStreamPatch | null; emittedChars: number } {
  const totalPendingChars = countPendingStreamPatchChars(patch)
  if (totalPendingChars <= 0) {
    return { emitted: patch, remainder: null, emittedChars: 0 }
  }
  if (options?.draining && totalPendingChars <= 3) {
    return { emitted: patch, remainder: null, emittedChars: totalPendingChars }
  }

  let rawBudget: number
  if (options?.budgetChars !== undefined) {
    rawBudget = Math.max(1, Math.floor(options.budgetChars))
  } else {
    const elapsedMs = Math.min(64, Math.max(8, options?.elapsedMs ?? 16))
    const baseHorizonMs = options?.horizonMs ?? STREAM_TEXT_SMOOTHING_HORIZON_MS
    const horizonMs = options?.draining
      ? STREAM_TAIL_DRAIN_HORIZON_MS
      : (options?.displayedLength ?? 0) > 12_000
        ? Math.max(96, Math.round(baseHorizonMs * 0.55))
        : baseHorizonMs
    const minRatePerMs = options?.draining ? 0.08 : 0.035
    const ratePerMs = Math.max(minRatePerMs, totalPendingChars / horizonMs)
    rawBudget = Math.max(1, Math.round(ratePerMs * elapsedMs))
  }

  let remainingBudget = Math.min(totalPendingChars, rawBudget)
  const emittedParts: PendingStreamPatchPart[] = []
  const remainderParts: PendingStreamPatchPart[] = []
  let emittedChars = 0

  for (let index = 0; index < patch.parts.length; index += 1) {
    const part = patch.parts[index]!
    if (!part.content) {
      continue
    }
    if (remainingBudget <= 0) {
      remainderParts.push(part)
      continue
    }
    if (remainingBudget >= part.content.length) {
      emittedParts.push(part)
      emittedChars += part.content.length
      remainingBudget -= part.content.length
      if (!options?.draining && index + 1 < patch.parts.length && patch.parts[index + 1]!.type !== part.type) {
        remainingBudget = 0
      }
      continue
    }

    const sliceEnd = snapStreamTextSliceEnd(part.content, remainingBudget)
    emittedParts.push({ type: part.type, content: part.content.slice(0, sliceEnd) })
    emittedChars += sliceEnd
    if (sliceEnd < part.content.length) {
      remainderParts.push({ type: part.type, content: part.content.slice(sliceEnd) })
    }
    remainingBudget = 0
  }

  if (remainderParts.length === 0) {
    return { emitted: patch, remainder: null, emittedChars: totalPendingChars }
  }
  return {
    emitted: {
      ...patch,
      parts: emittedParts,
    },
    remainder: {
      sessionId: patch.sessionId,
      messageId: patch.messageId,
      parts: remainderParts,
      beforeSegment: patch.beforeSegment,
    },
    emittedChars,
  }
}

export function createStreamPatchFlushScheduler(input: {
  flush: (timestampMs?: number) => void
  setTimer: (callback: () => void, delayMs: number) => number
  clearTimer: (timer: number) => void
  requestFrame?: (callback: (timestamp: number) => void) => number
  cancelFrame?: (handle: number) => void
  now?: () => number
  pacedTextDelayMs?: number
  textDelayMs?: number
  thinkingDelayMs?: number
}) {
  const pacedTextDelayMs = input.pacedTextDelayMs ?? STREAM_TEXT_PACED_UI_FLUSH_MS
  const textDelayMs = input.textDelayMs ?? STREAM_TEXT_UI_FLUSH_MS
  const thinkingDelayMs = input.thinkingDelayMs ?? STREAM_THINKING_UI_FLUSH_MS
  const now = input.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  let timer: number | undefined
  let frameHandle: number | undefined
  let scheduledDelayMs: number | undefined
  let paced = false
  let watchdog: number | undefined
  let lastFlushAtMs: number | undefined

  const cancel = () => {
    if (timer !== undefined) {
      input.clearTimer(timer)
    }
    if (frameHandle !== undefined && input.cancelFrame) {
      input.cancelFrame(frameHandle)
    }
    if (watchdog !== undefined) input.clearTimer(watchdog)
    watchdog = undefined
    paced = false
    timer = undefined
    frameHandle = undefined
    scheduledDelayMs = undefined
  }

  const runFlush = (timestampMs?: number) => {
    cancel()
    const currentMs = timestampMs ?? now()
    lastFlushAtMs = currentMs
    input.flush(currentMs)
  }

  const scheduleNextFrame = () => {
    timer = undefined
    frameHandle = input.requestFrame!(() => {
      frameHandle = undefined
      const currentMs = now()
      const elapsed = lastFlushAtMs === undefined ? Number.POSITIVE_INFINITY : currentMs - lastFlushAtMs
      if (elapsed + 0.5 < pacedTextDelayMs) {
        const remaining = pacedTextDelayMs - elapsed
        if (remaining > 8) timer = input.setTimer(scheduleNextFrame, remaining)
        else scheduleNextFrame()
        return
      }
      runFlush(currentMs)
    })
  }

  const schedule = (priority: StreamPatchFlushPriority) => {
    const nextDelayMs = priority === 'paced_text'
      ? pacedTextDelayMs
      : priority === 'text'
        ? textDelayMs
        : thinkingDelayMs
    if (priority === 'paced_text' && input.requestFrame && input.cancelFrame) {
      if (paced) {
        return
      }
      if (timer !== undefined) {
        cancel()
      }
      scheduledDelayMs = nextDelayMs
      paced = true
      watchdog = input.setTimer(() => runFlush(), Math.max(100, pacedTextDelayMs * 4))
      scheduleNextFrame()
      return
    }
    if (timer !== undefined || frameHandle !== undefined) {
      if (!paced && (scheduledDelayMs ?? nextDelayMs) <= nextDelayMs) {
        return
      }
      // Visible text should not wait behind an existing low-frequency thinking timer.
      cancel()
    }
    scheduledDelayMs = nextDelayMs
    timer = input.setTimer(() => {
      runFlush()
    }, nextDelayMs)
  }

  const flushNow = () => {
    cancel()
    const currentMs = now()
    lastFlushAtMs = currentMs
    input.flush(currentMs)
  }

  return {
    cancel,
    flushNow,
    schedule,
    getScheduledDelayMs: () => scheduledDelayMs,
    getLastFlushAtMs: () => lastFlushAtMs,
  }
}

export const __useWorkbenchBridgeStreamPatchTestHooks = {
  beginStreamPatchTailDrain,
  commitStreamPatchPacingStep,
  countPendingStreamPatchChars,
  createPendingStreamPatch,
  createStreamPatchFlushScheduler,
  createStreamPatchPacingState,
  mergePendingStreamPatch,
  observeStreamChunkArrival,
  resolveAdaptiveStreamHorizonMs,
  snapStreamTextSliceEnd,
  stepStreamPatchPacingBudget,
  takePacedStreamPatchSlice,
  pacedTextFlushDelayMs: STREAM_TEXT_PACED_UI_FLUSH_MS,
  tailDrainHorizonMs: STREAM_TAIL_DRAIN_HORIZON_MS,
  tailDrainMaxChars: STREAM_TAIL_DRAIN_MAX_CHARS,
  textFlushDelayMs: STREAM_TEXT_UI_FLUSH_MS,
  thinkingFlushDelayMs: STREAM_THINKING_UI_FLUSH_MS,
}

export function buildStreamMessageUpdate(
  currentMsg: ChatMessage,
  patch: PendingStreamPatch,
): Partial<ChatMessage> {
  const updates: Partial<ChatMessage> = {}
  let nextContent = currentMsg.content
  let nextThinking = currentMsg.thinking ?? ''
  let nextSegments = currentMsg.segments
  const anchor = patch.beforeSegment
  const anchorIndex = anchor && nextSegments
    ? nextSegments.findIndex(segment => segment.type === anchor.type && isSameBridgeSegment(segment, anchor)) : -1
  const followingSegments = anchorIndex >= 0 ? nextSegments!.slice(anchorIndex) : undefined
  if (followingSegments) nextSegments = nextSegments!.slice(0, anchorIndex)
  let didUpdateContent = false
  let didUpdateThinking = false
  for (const part of patch.parts) {
    if (part.type === 'text') {
      nextContent += part.content
      nextSegments = appendTextSegment(nextSegments, part.content)
      didUpdateContent = true
      continue
    }
    const normalizedThinking = normalizeInitialThinkingChunk(nextThinking, part.content)
    if (!normalizedThinking) {
      continue
    }
    nextThinking += normalizedThinking
    nextSegments = appendThinkingSegment(nextSegments, normalizedThinking)
    didUpdateThinking = true
  }
  if (didUpdateContent) {
    updates.content = nextContent
  }
  if (didUpdateThinking) {
    updates.thinking = nextThinking
  }
  if (didUpdateContent || didUpdateThinking) {
    updates.segments = followingSegments ? [...(nextSegments ?? []), ...followingSegments] : nextSegments
  }
  if (patch.meta) {
    updates.meta = mergeMessageMeta(currentMsg.meta, patch.meta)
  }
  return updates
}

export function isBridgeRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function buildProviderFinishReasonMeta(finishReason: unknown) {
  return normalizeProviderMessageMetadata({
    providerReasoningDiagnostic: {
      source: 'chat_handler',
      stage: 'response',
      finishReason,
      ...(finishReason === 'length' ? { truncated: true } : {}),
    },
  })
}

export function normalizeProviderVisibleToolResultJson(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined
  }
  try {
    return isBridgeRecord(JSON.parse(value)) ? value : undefined
  } catch {
    return undefined
  }
}

export function readBridgeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function readBridgeStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
}

export type RuntimePromptModuleTraceEntry = NonNullable<RuntimePromptSnapshot['resolvedPromptModules']>[number]

export function normalizeRuntimePromptModuleTraceEntry(value: unknown): RuntimePromptModuleTraceEntry | null {
  if (!isBridgeRecord(value)) return null
  const id = readBridgeString(value.id)
  if (!id) return null
  const originPackage = readBridgeString(value.originPackage)
  const contentHash = readBridgeString(value.contentHash)
  return {
    id,
    name: readBridgeString(value.name) ?? id,
    source: readBridgeString(value.source) ?? 'unknown',
    scope: readBridgeString(value.scope) ?? 'unknown',
    ...(originPackage ? { originPackage } : {}),
    ...(contentHash ? { contentHash } : {}),
  }
}

export function normalizeRuntimePromptSnapshot(value: unknown): RuntimePromptSnapshot | null {
  if (!isBridgeRecord(value)) return null
  const hashRecord = isBridgeRecord(value.hashes) ? value.hashes : {}
  const resolvedPromptModules = Array.isArray(value.resolvedPromptModules)
    ? value.resolvedPromptModules
        .map(normalizeRuntimePromptModuleTraceEntry)
        .filter((item): item is RuntimePromptModuleTraceEntry => item !== null)
    : []
  const resolvedPromptModuleIds = readBridgeStringArray(value.resolvedPromptModuleIds)
  const fallbackIds = resolvedPromptModules.map((item) => item.id)
  const normalizedIds = resolvedPromptModuleIds.length > 0 ? resolvedPromptModuleIds : fallbackIds
  const profileId = readBridgeString(value.profileId)
  const profileName = readBridgeString(value.profileName)
  const baseSystemPromptHash = readBridgeString(value.baseSystemPromptHash) ?? readBridgeString(hashRecord.baseSystemPromptHash)
  const promptModuleContentHash = readBridgeString(value.promptModuleContentHash) ?? readBridgeString(hashRecord.promptModuleContentHash)
  const compiledSystemPromptHash = readBridgeString(value.compiledSystemPromptHash) ?? readBridgeString(hashRecord.compiledSystemPromptHash)

  if (
    !profileId
    && !profileName
    && normalizedIds.length === 0
    && !baseSystemPromptHash
    && !promptModuleContentHash
    && !compiledSystemPromptHash
  ) {
    return null
  }

  return {
    ...(profileId ? { profileId } : {}),
    ...(profileName ? { profileName } : {}),
    resolvedPromptModuleIds: normalizedIds,
    ...(resolvedPromptModules.length > 0 ? { resolvedPromptModules } : {}),
    unresolvedPromptModuleIds: readBridgeStringArray(value.unresolvedPromptModuleIds),
    disabledPromptModuleIds: readBridgeStringArray(value.disabledPromptModuleIds),
    filteredPromptModuleIds: readBridgeStringArray(value.filteredPromptModuleIds),
    ...(baseSystemPromptHash ? { baseSystemPromptHash } : {}),
    ...(promptModuleContentHash ? { promptModuleContentHash } : {}),
    ...(compiledSystemPromptHash ? { compiledSystemPromptHash } : {}),
  }
}

/**
 * Merge a live session-index refresh without applying restart recovery.
 *
 * `session_index_update` is also emitted by tools such as todo_write while the
 * current Provider turn is still active. Treating an incomplete persisted row
 * as an interrupted restart artifact here prematurely closes the live
 * assistant message and makes the composer show its send state while the Host
 * is still working. Restart recovery remains owned by the initial persisted
 * session load in the store.
 */
export function mergeLiveSessionIndexMessages(
  current: ChatMessage[],
  rows: readonly RendererHistoryMessage[],
  page?: {
    hasMore?: boolean
    firstHistorySequence?: number | null
    lastHistorySequence?: number | null
  },
  terminal = false,
) {
  const restored = [...rows]
  const firstHistorySequence = Number.isSafeInteger(page?.firstHistorySequence)
    && page!.firstHistorySequence! > 0
    ? page!.firstHistorySequence!
    : null
  const lastHistorySequence = Number.isSafeInteger(page?.lastHistorySequence)
    && page!.lastHistorySequence! > 0
    ? page!.lastHistorySequence!
    : null
  if (!page || (firstHistorySequence === null && lastHistorySequence === null && restored.length > 0)) {
    return mergeReloadedMessages(current, restored, terminal)
  }

  const restoredIds = new Set(restored.map((message) => message.id))
  const mergeableCurrent = current.filter((message) => {
    if (restoredIds.has(message.id)) return true
    if (!Number.isSafeInteger(message.historySequence) || message.historySequence! < 1) {
      // Renderer-only optimistic and in-flight rows have no Main sequence yet.
      return true
    }
    if (
      page.hasMore
      && firstHistorySequence !== null
      && message.historySequence! < firstHistorySequence
    ) {
      // The latest page does not cover an already-loaded older prefix.
      return true
    }
    // A latest-page response is authoritative for its suffix. Missing durable
    // rows in or after that range were deleted by a Main-owned history rewrite.
    return false
  })
  return mergeReloadedMessages(mergeableCurrent, restored, terminal)
}

export { mergeAuthoritativeSessionHistoryPageMessages }

export function mergeSessionHistoryCommitMessages(
  source: ChatSessionHistoryCommitSource,
  current: ChatMessage[],
  rows: readonly RendererHistoryMessage[],
  page?: {
    hasMore?: boolean
    firstHistorySequence?: number | null
    lastHistorySequence?: number | null
  },
): ChatMessage[] {
  if (source === 'startup_recovery' || source === 'trash_restore_recovery'
    || source === 'chat_history_rewind' || source === 'chat_history_rewind_undo') {
    return mergeAuthoritativeSessionHistoryPageMessages(current, rows, page)
  }
  const terminal = source === 'chat_assistant_terminal' || source === 'chat_stop'
  const merged = mergeLiveSessionIndexMessages(current, rows, page, terminal)
  if (!terminal) return merged
  const restored = new Set(rows.map(row => row.id))
  return merged.filter(message => message.role !== 'assistant' || message.isComplete !== false
    || Number.isSafeInteger(message.historySequence) || restored.has(message.id))
}

export function resolveSessionHistoryCommitRevision(
  eventRevision: unknown,
  pageRevision: unknown,
): number | null {
  return Number.isSafeInteger(eventRevision)
    && Number(eventRevision) >= 0
    && eventRevision === pageRevision
    ? Number(eventRevision)
    : null
}

export function mergeRuntimeCapabilityChatChainItem(
  meta: Record<string, unknown> | undefined,
  item: RuntimeCapabilityChatChainItem,
): Record<string, unknown> {
  const currentItems = readRuntimeCapabilityChatChainItems(meta)
  const nextItems = [
    ...currentItems.filter((current) => current.id !== item.id && (!item.traceId || current.traceId !== item.traceId)),
    item,
  ].sort((a, b) => a.timestamp - b.timestamp)

  return {
    ...(meta ?? {}),
    runtimeCapabilityChain: {
      items: nextItems,
    },
  }
}

export function appendRuntimeCapabilityLiveSegment(
  segments: ChatMessage['segments'],
  lineageMessageId: string,
): NonNullable<ChatMessage['segments']> {
  const current = segments ?? []
  return current.some((segment) => (
    segment.type === 'runtime-capability' && segment.itemId === lineageMessageId
  ))
    ? current
    : [
        ...current,
        { type: 'runtime-capability', itemId: lineageMessageId },
      ]
}

export function resolveCurrentLegacyCliChatBackend(state: {
  currentSessionId: string | null
  selectedBackendType: BackendType
  sessions: ReadonlyArray<{
    id: string
    backendType?: unknown
    metadata?: unknown
  }>
}) {
  const currentSession = state.currentSessionId
    ? state.sessions.find((session) => session.id === state.currentSessionId)
    : undefined
  const metadata = isBridgeRecord(currentSession?.metadata)
    ? currentSession.metadata
    : undefined
  const agentConfig = isBridgeRecord(metadata?.agentConfig)
    ? metadata.agentConfig
    : undefined

  return resolveLegacyCliChatBackend(
    metadata?.preferredBackendType,
    metadata?.backendType,
    currentSession?.backendType,
    agentConfig?.backendType,
    state.selectedBackendType,
  )
}

// ── 映射常量（welcome 和 models_update 共用）──

export const backendTypeMap: Record<string, BackendType> = {
  claude_code: 'claude_code',
  codex: 'codex',
  grok_build: 'grok_build',
};

export const backendProviderMap: Record<string, string> = {
  claude_code: 'Anthropic',
  codex: 'OpenAI',
  grok_build: 'xAI',
};

/** backend id → provider key */
export const backendToProviderKey: Record<string, string> = {
  claude_code: 'anthropic',
  codex: 'openai',
  grok_build: 'xai',
};

export const providerDisplayName: Record<string, string> = {
  anthropic: 'Anthropic API',
  openai: 'OpenAI API',
  'openai-codex': 'ChatGPT 订阅额度通道',
  xai: 'xAI API / 订阅通道',
  google: 'Google API',
  deepseek: 'DeepSeek API',
};

export const providerNameMap: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI',
  xai: 'xAI',
  google: 'Google',
  deepseek: 'DeepSeek',
};

export function normalizeBridgeModelAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const deduped = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const modelId = entry.trim();
    if (!modelId) continue;
    if (modelId === 'deepseek-chat' || modelId === 'deepseek-reasoner') {
      deduped.add(DEEPSEEK_FALLBACK_MODEL);
    }
    deduped.add(modelId);
  }
  return [...deduped];
}

export function isBridgeModelAllowed(modelId: string, allowlist: string[]): boolean {
  return allowlist.length === 0 || allowlist.includes(modelId);
}

export function resolveApiProviderLabel(providerName: string, displayName?: string): string {
  const trimmedDisplayName = displayName?.trim();
  if (providerName === 'openai-codex' && (!trimmedDisplayName || trimmedDisplayName === 'OpenAI Codex OAuth')) {
    return providerNameMap[providerName] ?? providerName;
  }
  if (trimmedDisplayName && trimmedDisplayName !== providerName) {
    return trimmedDisplayName;
  }
  return providerNameMap[providerName] ?? providerName;
}

export function resolveApiChannelName(providerName: string, displayName?: string): string {
  const trimmedDisplayName = displayName?.trim();
  if (providerName === 'openai-codex') {
    return (!trimmedDisplayName || trimmedDisplayName === 'OpenAI Codex OAuth')
      ? providerDisplayName[providerName]
      : trimmedDisplayName;
  }
  if (trimmedDisplayName && trimmedDisplayName !== providerName) {
    return `${trimmedDisplayName} API`;
  }
  return providerDisplayName[providerName] ?? `${providerName} API`;
}

export { findUniqueProviderToolCallLocation }

export function normalizeProviderClarificationRequest(
  sessionId: string,
  callId: string,
  rawArguments: unknown,
  providerToolCallIdentity: string,
): ClarificationRequest | null {
  const request = normalizeClarificationRequest(callId, rawArguments)
  return request
    ? {
        ...request,
        id: JSON.stringify(['provider-clarification', sessionId, providerToolCallIdentity]),
        responseRequestId: callId,
      }
    : null
}

export function isClarificationStatus(value: unknown): value is ClarificationStatus {
  return value === 'submitted'
    || value === 'skipped'
    || value === 'dismissed'
    || value === 'unavailable'
}

export function resolveClarificationRequestResolution(
  queue: PendingClarificationQueue,
  sessionId: unknown,
  requestId: unknown,
  status: unknown,
): { entry: PendingClarificationEntry; record: ClarificationRecord } | null {
  if (
    typeof sessionId !== 'string'
    || typeof requestId !== 'string'
    || !isClarificationStatus(status)
  ) return null
  const entry = findPendingClarification(queue, sessionId, requestId)
  if (!entry) return null
  return {
    entry,
    record: {
      request: entry.request,
      result: buildClarificationResult({ request: entry.request, status }),
    },
  }
}

/**
 * 在组件树顶层调用一次，建立 WebSocket ↔ Store 桥接。
 */
