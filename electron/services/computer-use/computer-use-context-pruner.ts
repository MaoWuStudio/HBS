// SPDX-License-Identifier: MPL-2.0
import { isDeepStrictEqual } from 'node:util'
import {
  readToolSizedImageHint,
  serializeJson,
  type HarnessContentPart,
  type HarnessModel,
  type HarnessModelMessage,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'

export const MAX_RETAINED_DESKTOP_SEMANTIC_OBSERVATIONS = 2
export const MAX_RETAINED_DESKTOP_VISUAL_CAPTURES = 2
export const DESKTOP_OBSERVATION_FOLD_BATCH_STRIDE = 4
const MIN_ELEMENTS_TEXT_FOLD_CHARS = 180
const MAX_TRACKED_SESSION_PROJECTIONS = 32
const SCRIPT_CU_VISUAL_RE = /(?:\[["'](?:observe|inspect_visual|act|window_manage)["']\]|\.(?:observe|inspect_visual|act|window_manage)\s*\()/u
const SCRIPT_NON_CU_IMAGE_RE = /(?:\[["'](?:read|file_read|view_image|browser|browser_take_screenshot)["']\]|\.(?:read|file_read|view_image|browser|browser_take_screenshot)\s*\()/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Prefer tool-managed images. For older transcripts, infer only desktop-only scripts. */
export function collectDesktopImageScriptResults(
  messages: readonly HarnessModelMessage[],
): ReadonlySet<HarnessModelMessage> {
  const matched = new Set<HarnessModelMessage>()
  const pending = new Set<string>()
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.toolResult?.toolName === 'run_tool_script') {
      const inferred = pending.delete(msg.toolResult.callId)
      if (msg.content.some(part => part.type === 'image' && (readToolSizedImageHint(part) ?? inferred))) matched.add(msg)
    }
    if (msg.role !== 'assistant' || !Array.isArray(msg.toolCalls)) continue
    for (const call of msg.toolCalls) {
      if (call.name !== 'run_tool_script' || !isRecord(call.arguments)) continue
      const code = typeof call.arguments.code === 'string' ? call.arguments.code : ''
      if (code && SCRIPT_CU_VISUAL_RE.test(code) && !SCRIPT_NON_CU_IMAGE_RE.test(code)) {
        pending.add(call.id)
      }
    }
  }
  return matched
}

type ObservationCarrierField = 'self' | 'initial_observation' | 'post_observation'

interface ParsedDesktopToolCandidate {
  readonly messageIndex: number
  readonly hasVisualCapture: boolean
  readonly hasSemanticObservation: boolean
  readonly parsedPayload?: Record<string, unknown>
  readonly carrierField?: ObservationCarrierField
}

function detectObservationCarrierField(
  toolName: string,
  data: Readonly<Record<string, unknown>>,
): ObservationCarrierField | undefined {
  if (toolName === 'observe' && typeof data.elements_text === 'string' && data.elements_text.length > 0) {
    return 'self'
  }
  if (
    toolName === 'window_manage'
    && isRecord(data.initial_observation)
    && typeof data.initial_observation.elements_text === 'string'
    && data.initial_observation.elements_text.length > 0
  ) {
    return 'initial_observation'
  }
  if (
    toolName === 'act'
    && isRecord(data.post_observation)
    && typeof data.post_observation.elements_text === 'string'
    && data.post_observation.elements_text.length > 0
  ) {
    return 'post_observation'
  }
  return undefined
}

function hasUnfoldedFoldableSemanticObservation(
  carrierField: ObservationCarrierField | undefined,
  data: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!carrierField || !data) return false
  const obsRecord = carrierField === 'self' ? data : data[carrierField]
  return (
    isRecord(obsRecord)
    && obsRecord.historical_observation_folded !== true
    && typeof obsRecord.elements_text === 'string'
    && obsRecord.elements_text.length >= MIN_ELEMENTS_TEXT_FOLD_CHARS
  )
}

function hasAnyDesktopObservationCandidate(
  messages: readonly HarnessModelMessage[],
): boolean {
  let sawScriptWithImages = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'tool' || !msg.toolResult) continue
    if (isComputerUseToolName(msg.toolResult.toolName)) return true
    if (msg.toolResult.toolName === 'run_tool_script' && msg.content.some(part => part.type === 'image')) {
      sawScriptWithImages = true
    }
  }
  if (!sawScriptWithImages) return false
  const scriptResults = collectDesktopImageScriptResults(messages)
  if (scriptResults.size === 0) return false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (
      msg.role === 'tool'
      && msg.toolResult?.toolName === 'run_tool_script'
      && scriptResults.has(msg)
      && msg.content.some(part => part.type === 'image')
    ) {
      return true
    }
  }
  return false
}

function formatFoldedObservationText(obs: Readonly<Record<string, unknown>>): string {
  const snapshotId = typeof obs.snapshot_id === 'string' && obs.snapshot_id ? obs.snapshot_id : 'unknown'
  const modeUsed = typeof obs.mode_used === 'string' && obs.mode_used ? `, mode=${obs.mode_used}` : ''
  const elementCount = typeof obs.element_count === 'number' && Number.isFinite(obs.element_count)
    ? `, element_count=${obs.element_count}`
    : ''
  return `[historical desktop observation folded: snapshot_id=${snapshotId}${modeUsed}${elementCount}; superseded by newer desktop observations — call observe if current UI state is needed]`
}

function foldObservationRecord(obs: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const rawText = obs.elements_text
  if (typeof rawText !== 'string' || rawText.length < MIN_ELEMENTS_TEXT_FOLD_CHARS) {
    return null
  }
  if (obs.historical_observation_folded === true) {
    return null
  }
  return {
    ...obs,
    elements_text: formatFoldedObservationText(obs),
    historical_observation_folded: true,
  }
}

/**
 * Projects a read-only copy of `HarnessModelMessage[]` for LLM sampling and token planning
 * where superseded older Computer Use semantic snapshots (`elements_text`) and screenshots/crops
 * beyond the latest 2 observations are folded into concise factual receipts.
 *
 * Durable session storage, UI display payloads, and tool-call/result pairings are never mutated.
 */
export function pruneHistoricalComputerUseObservations(
  messages: readonly HarnessModelMessage[],
): readonly HarnessModelMessage[] {
  // Fast zero-allocation scan for conversations without Computer Use tool results
  let desktopCount = 0
  let sawScriptWithImages = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'tool' || !msg.toolResult) continue
    if (isComputerUseToolName(msg.toolResult.toolName)) {
      desktopCount += 1
    } else if (msg.toolResult.toolName === 'run_tool_script' && msg.content.some(part => part.type === 'image')) {
      sawScriptWithImages = true
    }
  }
  const scriptResults = sawScriptWithImages ? collectDesktopImageScriptResults(messages) : undefined
  if (scriptResults && scriptResults.size > 0) {
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!
      if (
        msg.role === 'tool'
        && msg.toolResult?.toolName === 'run_tool_script'
        && scriptResults.has(msg)
        && msg.content.some(part => part.type === 'image')
      ) {
        desktopCount += 1
      }
    }
  }
  if (desktopCount <= Math.min(MAX_RETAINED_DESKTOP_SEMANTIC_OBSERVATIONS, MAX_RETAINED_DESKTOP_VISUAL_CAPTURES)) {
    return messages
  }

  const candidates: ParsedDesktopToolCandidate[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'tool' || !msg.toolResult) {
      continue
    }
    const isDirectComputerUse = isComputerUseToolName(msg.toolResult.toolName)
    const isComputerUseScript = !isDirectComputerUse
      && msg.toolResult.toolName === 'run_tool_script'
      && Boolean(scriptResults?.has(msg))
    if (!isDirectComputerUse && !isComputerUseScript) {
      continue
    }
    const hasVisualCapture = msg.content.some(part => part.type === 'image')
    let parsedPayload: Record<string, unknown> | undefined
    let carrierField: ObservationCarrierField | undefined
    const firstPart = msg.content[0]
    if (isDirectComputerUse && firstPart?.type === 'text' && firstPart.text.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(firstPart.text)
        if (isRecord(parsed) && isRecord(parsed.data)) {
          parsedPayload = parsed
          carrierField = detectObservationCarrierField(msg.toolResult.toolName, parsed.data)
        }
      } catch {
        // Non-JSON or malformed tool text stays untouched
      }
    }
    const hasSemanticObservation = parsedPayload && isRecord(parsedPayload.data)
      ? hasUnfoldedFoldableSemanticObservation(carrierField, parsedPayload.data)
      : false
    if (hasVisualCapture || hasSemanticObservation) {
      candidates.push({
        messageIndex: i,
        hasVisualCapture,
        hasSemanticObservation,
        ...(parsedPayload ? { parsedPayload } : {}),
        ...(carrierField ? { carrierField } : {}),
      })
    }
  }

  if (candidates.length === 0) {
    return messages
  }

  const retainedSemanticIndices = new Set<number>()
  let keptSemantic = 0
  for (let idx = candidates.length - 1; idx >= 0; idx -= 1) {
    const cand = candidates[idx]!
    if (cand.hasSemanticObservation) {
      if (keptSemantic < MAX_RETAINED_DESKTOP_SEMANTIC_OBSERVATIONS) {
        retainedSemanticIndices.add(cand.messageIndex)
        keptSemantic += 1
      }
    }
  }

  const retainedVisualIndices = new Set<number>()
  let keptVisual = 0
  for (let idx = candidates.length - 1; idx >= 0; idx -= 1) {
    const cand = candidates[idx]!
    if (cand.hasVisualCapture) {
      if (keptVisual < MAX_RETAINED_DESKTOP_VISUAL_CAPTURES) {
        retainedVisualIndices.add(cand.messageIndex)
        keptVisual += 1
      }
    }
  }

  let nextMessages: HarnessModelMessage[] | undefined

  for (const cand of candidates) {
    const shouldFoldSemantic = cand.hasSemanticObservation && !retainedSemanticIndices.has(cand.messageIndex)
    const shouldFoldVisual = cand.hasVisualCapture && !retainedVisualIndices.has(cand.messageIndex)
    if (!shouldFoldSemantic && !shouldFoldVisual) {
      continue
    }

    const original = messages[cand.messageIndex]!
    let payloadChanged = false
    let nextDataRecord: Record<string, unknown> | undefined

    if (cand.parsedPayload && isRecord(cand.parsedPayload.data)) {
      const origData = cand.parsedPayload.data
      if (shouldFoldSemantic && cand.carrierField) {
        if (cand.carrierField === 'self') {
          const folded = foldObservationRecord(origData)
          if (folded) {
            nextDataRecord = folded
            payloadChanged = true
          }
        } else {
          const nested = origData[cand.carrierField]
          if (isRecord(nested)) {
            const foldedNested = foldObservationRecord(nested)
            if (foldedNested) {
              nextDataRecord = {
                ...(nextDataRecord ?? origData),
                [cand.carrierField]: foldedNested,
              }
              payloadChanged = true
            }
          }
        }
      }
      if (shouldFoldVisual && (nextDataRecord ?? origData).historical_image_folded !== true) {
        nextDataRecord = {
          ...(nextDataRecord ?? origData),
          historical_image_folded: true,
        }
        payloadChanged = true
      }
    }

    if (!payloadChanged && !shouldFoldVisual) {
      continue
    }

    const nextParts: HarnessContentPart[] = []
    let replacedFirstJsonPart = false
    for (let pIdx = 0; pIdx < original.content.length; pIdx += 1) {
      const part = original.content[pIdx]!
      if (shouldFoldVisual && part.type === 'image' && readToolSizedImageHint(part) !== false) {
        continue
      }
      if (pIdx === 0 && part.type === 'text' && payloadChanged && cand.parsedPayload && nextDataRecord) {
        const updatedPayload = {
          ...cand.parsedPayload,
          data: nextDataRecord,
        }
        nextParts.push(Object.freeze({
          type: 'text' as const,
          text: serializeJson(updatedPayload as JsonValue),
        }))
        replacedFirstJsonPart = true
        continue
      }
      nextParts.push(part)
    }

    if (nextParts.length === 0) {
      nextParts.push(Object.freeze({
        type: 'text' as const,
        text: '[historical desktop capture folded]',
      }))
    }

    if (!replacedFirstJsonPart && nextParts.length === original.content.length) {
      continue
    }

    nextMessages ??= [...messages]
    nextMessages[cand.messageIndex] = Object.freeze({
      ...original,
      content: Object.freeze(nextParts),
    })
  }

  return nextMessages ? Object.freeze(nextMessages) : messages
}

interface SessionProjectionState {
  readonly ownerIdentity?: string
  readonly rawMessages: readonly HarnessModelMessage[]
  readonly projectedMessages: readonly HarnessModelMessage[]
  readonly pendingSteeringReconciliation: boolean
}

export interface ComputerUseObservationPrunerOptions {
  readonly ownerIdentity?: string
  readonly readOnly?: boolean
  readonly fallbackSessionId?: string
}

const sessionProjectionsByOwner = new WeakMap<object, Map<string, SessionProjectionState>>()

function getSessionProjectionsForOwner(owner: object): Map<string, SessionProjectionState> {
  let map = sessionProjectionsByOwner.get(owner)
  if (!map) {
    map = new Map<string, SessionProjectionState>()
    sessionProjectionsByOwner.set(owner, map)
  }
  return map
}

function sameContentPart(left: HarnessContentPart, right: HarnessContentPart): boolean {
  if (left === right) return true
  if (left.type !== right.type) return false
  if (left.type === 'text' && right.type === 'text') {
    return left.text === right.text
  }
  if (left.type === 'image' && right.type === 'image') {
    if (
      left.detail !== right.detail
      || readToolSizedImageHint(left) !== readToolSizedImageHint(right)
      || left.name !== right.name
      || left.width !== right.width
      || left.height !== right.height
      || left.source.type !== right.source.type
    ) {
      return false
    }
    if (left.source.type === 'base64' && right.source.type === 'base64') {
      return left.source.mediaType === right.source.mediaType && left.source.data === right.source.data
    }
    if (left.source.type === 'url' && right.source.type === 'url') {
      return left.source.mediaType === right.source.mediaType && left.source.url === right.source.url
    }
  }
  if (left.type === 'file' && right.type === 'file') {
    if (
      left.detail !== right.detail
      || left.name !== right.name
      || left.source.type !== right.source.type
      || JSON.stringify(left.slice ?? null) !== JSON.stringify(right.slice ?? null)
    ) {
      return false
    }
    if (left.source.type === 'base64' && right.source.type === 'base64') {
      return left.source.mediaType === right.source.mediaType && left.source.data === right.source.data
    }
    if (left.source.type === 'url' && right.source.type === 'url') {
      return left.source.mediaType === right.source.mediaType && left.source.url === right.source.url
    }
  }
  return false
}

function sameModelMessage(left: HarnessModelMessage, right: HarnessModelMessage): boolean {
  if (left === right) return true
  if (left.role !== right.role || left.content.length !== right.content.length) return false
  if ((left.toolResult === undefined) !== (right.toolResult === undefined)) return false
  if (left.toolResult && right.toolResult) {
    if (
      left.toolResult.callId !== right.toolResult.callId
      || left.toolResult.toolName !== right.toolResult.toolName
      || left.toolResult.status !== right.toolResult.status
      || left.toolResult.isError !== right.toolResult.isError
    ) {
      return false
    }
  }
  const leftCalls = left.toolCalls
  const rightCalls = right.toolCalls
  if ((leftCalls?.length ?? 0) !== (rightCalls?.length ?? 0)) return false
  if (leftCalls && rightCalls) {
    for (let i = 0; i < leftCalls.length; i += 1) {
      const lc = leftCalls[i]!
      const rc = rightCalls[i]!
      if (lc === rc) continue
      if (
        lc.id !== rc.id
        || lc.name !== rc.name
        || lc.async !== rc.async
        || lc.argumentsJson !== rc.argumentsJson
      ) {
        return false
      }
      if (lc.arguments !== rc.arguments && !isDeepStrictEqual(lc.arguments, rc.arguments)) {
        return false
      }
    }
  }
  if ((left.providerContinuation === undefined) !== (right.providerContinuation === undefined)) return false
  if (
    left.providerContinuation
    && right.providerContinuation
    && left.providerContinuation !== right.providerContinuation
    && (
      left.providerContinuation.provider !== right.providerContinuation.provider
      || !isDeepStrictEqual(left.providerContinuation.data, right.providerContinuation.data)
    )
  ) {
    return false
  }
  for (let i = 0; i < left.content.length; i += 1) {
    if (!sameContentPart(left.content[i]!, right.content[i]!)) {
      return false
    }
  }
  return true
}

function matchesRawPrefix(
  previousRaw: readonly HarnessModelMessage[],
  currentRaw: readonly HarnessModelMessage[],
): boolean {
  if (currentRaw.length < previousRaw.length) {
    return false
  }
  for (let i = 0; i < previousRaw.length; i += 1) {
    if (!sameModelMessage(previousRaw[i]!, currentRaw[i]!)) {
      return false
    }
  }
  return true
}

function countUnfoldedDesktopObservations(
  messages: readonly HarnessModelMessage[],
): Readonly<{ semanticCount: number; visualCount: number }> {
  let sawDesktopTool = false
  let sawScriptWithImages = false
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'tool' || !msg.toolResult) continue
    if (isComputerUseToolName(msg.toolResult.toolName)) {
      sawDesktopTool = true
    } else if (msg.toolResult.toolName === 'run_tool_script' && msg.content.some(part => part.type === 'image')) {
      sawScriptWithImages = true
    }
  }
  if (!sawDesktopTool && !sawScriptWithImages) {
    return { semanticCount: 0, visualCount: 0 }
  }
  const scriptResults = sawScriptWithImages ? collectDesktopImageScriptResults(messages) : undefined
  let semanticCount = 0
  let visualCount = 0
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!
    if (msg.role !== 'tool' || !msg.toolResult) continue
    const isDirectComputerUse = isComputerUseToolName(msg.toolResult.toolName)
    const isComputerUseScript = !isDirectComputerUse
      && msg.toolResult.toolName === 'run_tool_script'
      && Boolean(scriptResults?.has(msg))
    if (!isDirectComputerUse && !isComputerUseScript) continue
    if (msg.content.some(part => part.type === 'image')) {
      visualCount += 1
    }
    const firstPart = msg.content[0]
    if (isDirectComputerUse && firstPart?.type === 'text' && firstPart.text.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(firstPart.text)
        if (isRecord(parsed) && isRecord(parsed.data)) {
          const carrierField = detectObservationCarrierField(msg.toolResult.toolName, parsed.data)
          if (carrierField) {
            const obsRecord = carrierField === 'self' ? parsed.data : parsed.data[carrierField]
            if (
              isRecord(obsRecord)
              && obsRecord.historical_observation_folded !== true
              && typeof obsRecord.elements_text === 'string'
              && obsRecord.elements_text.length >= MIN_ELEMENTS_TEXT_FOLD_CHARS
            ) {
              semanticCount += 1
            }
          }
        }
      } catch {
        // Non-JSON or malformed tool text stays untouched
      }
    }
  }
  return { semanticCount, visualCount }
}

function exceedsDesktopFoldWatermark(messages: readonly HarnessModelMessage[]): boolean {
  const { semanticCount, visualCount } = countUnfoldedDesktopObservations(messages)
  return semanticCount >= MAX_RETAINED_DESKTOP_SEMANTIC_OBSERVATIONS + DESKTOP_OBSERVATION_FOLD_BATCH_STRIDE
    || visualCount >= MAX_RETAINED_DESKTOP_VISUAL_CAPTURES + DESKTOP_OBSERVATION_FOLD_BATCH_STRIDE
}

export function withPrunedHistoricalComputerUseObservations(
  model: HarnessModel,
  stateOwner: object = model,
  prunerOptions?: Readonly<ComputerUseObservationPrunerOptions>,
): HarnessModel {
  const sessionProjections = getSessionProjectionsForOwner(stateOwner)
  const matchesOwnerIdentity = (state: SessionProjectionState | undefined): state is SessionProjectionState => (
    state !== undefined
    && (prunerOptions?.ownerIdentity === undefined || state.ownerIdentity === prunerOptions.ownerIdentity)
  )
  const rememberSession = (sessionId: string, state: SessionProjectionState): void => {
    sessionProjections.delete(sessionId)
    if (sessionProjections.size >= MAX_TRACKED_SESSION_PROJECTIONS) {
      const oldest = sessionProjections.keys().next().value
      if (oldest !== undefined) {
        sessionProjections.delete(oldest)
      }
    }
    sessionProjections.set(sessionId, state)
  }

  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    releaseTurn: (sessionId: string, turnId: string) => {
      if (!prunerOptions?.readOnly) {
        const existing = sessionProjections.get(sessionId)
        if (matchesOwnerIdentity(existing) && existing.pendingSteeringReconciliation) {
          rememberSession(sessionId, {
            ...existing,
            pendingSteeringReconciliation: false,
          })
        }
      }
      model.releaseTurn?.(sessionId, turnId)
    },
    async *stream(request: Parameters<HarnessModel['stream']>[0]) {
      const directPrior = sessionProjections.get(request.sessionId)
      const fallbackPrior = !directPrior && prunerOptions?.fallbackSessionId
        ? sessionProjections.get(prunerOptions.fallbackSessionId)
        : undefined
      const prior = matchesOwnerIdentity(directPrior)
        ? directPrior
        : matchesOwnerIdentity(fallbackPrior)
          ? fallbackPrior
          : undefined
      let prunedMessages: readonly HarnessModelMessage[]
      if (!hasAnyDesktopObservationCandidate(request.messages)) {
        prunedMessages = request.messages
      } else if (prunerOptions?.readOnly && prior && matchesRawPrefix(request.messages, prior.rawMessages)) {
        prunedMessages = prior.projectedMessages === prior.rawMessages
          ? request.messages
          : Object.freeze(prior.projectedMessages.slice(0, request.messages.length))
      } else if (prior && matchesRawPrefix(prior.rawMessages, request.messages)) {
        const appendedProjected = request.messages.length === prior.rawMessages.length
          ? prior.projectedMessages
          : prior.projectedMessages === prior.rawMessages
            ? request.messages
            : Object.freeze([
                ...prior.projectedMessages,
                ...request.messages.slice(prior.rawMessages.length),
              ])
        if (!prunerOptions?.readOnly && !prior.pendingSteeringReconciliation && exceedsDesktopFoldWatermark(appendedProjected)) {
          prunedMessages = pruneHistoricalComputerUseObservations(request.messages)
        } else {
          prunedMessages = appendedProjected
        }
      } else if (prior && prior === fallbackPrior) {
        let commonLength = 0
        const maxLength = Math.min(prior.rawMessages.length, request.messages.length)
        while (commonLength < maxLength && sameModelMessage(prior.rawMessages[commonLength]!, request.messages[commonLength]!)) {
          commonLength += 1
        }
        const branchedProjected = commonLength === 0 || prior.projectedMessages === prior.rawMessages
          ? request.messages
          : Object.freeze([
              ...prior.projectedMessages.slice(0, commonLength),
              ...request.messages.slice(commonLength),
            ])
        prunedMessages = !prunerOptions?.readOnly && exceedsDesktopFoldWatermark(branchedProjected)
          ? pruneHistoricalComputerUseObservations(request.messages)
          : branchedProjected
      } else {
        prunedMessages = pruneHistoricalComputerUseObservations(request.messages)
      }
      const effectiveRequest = prunedMessages === request.messages
        ? request
        : Object.freeze({
            ...request,
            messages: prunedMessages,
          })
      let acceptedSteeringCount = prior === directPrior && prior?.pendingSteeringReconciliation ? 1 : 0
      let providerContinuationPending = false
      try {
        for await (const event of model.stream(effectiveRequest)) {
          if (event.type === 'steering') {
            if (event.status === 'accepted') {
              acceptedSteeringCount += 1
            } else if (event.status === 'applied' || event.status === 'unknown') {
              acceptedSteeringCount = 0
            } else if (event.status === 'failed') {
              acceptedSteeringCount = Math.max(0, acceptedSteeringCount - 1)
            }
          } else if (event.type === 'done') {
            providerContinuationPending = event.nextAction === 'provider_continuation'
          }
          yield event
        }
      } finally {
        if (!prunerOptions?.readOnly) {
          rememberSession(request.sessionId, {
            ...(prunerOptions?.ownerIdentity === undefined ? {} : { ownerIdentity: prunerOptions.ownerIdentity }),
            rawMessages: request.messages,
            projectedMessages: prunedMessages,
            pendingSteeringReconciliation: acceptedSteeringCount > 0 || providerContinuationPending,
          })
        }
      }
    },
  })
}
