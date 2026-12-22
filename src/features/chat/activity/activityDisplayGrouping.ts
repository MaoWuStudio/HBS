// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { DELIVER_ARTIFACT_TOOL_NAME, readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import { GENERATE_IMAGE_TOOL_NAME } from '@shared/contracts/modalityRouting'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'
import { readToolCallApprovalReview, readToolCallProjectMemory } from '@shared/runtime/readback/toolCallDisplay'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { isBrowserTool } from '@/features/browser/browserToolPresentation'
import { browserRecordingReceipt, extractRecordingAttachmentId, isRecordingActionCall, parseToolResultRecord, isRunningToolCall, unwrapCatalogInvocationCall } from '@/features/chat/message-list/toolCallPresentation'
import { mcpActivityIdentity } from './mcpActivityIdentity'
import type { ActivityTimelineItem } from './chatRenderParts'
import { isToolResultRecord, readCompletedToolData } from './toolResultReadback'

const mergedCallsByRoot = new WeakMap<ToolCall, readonly ToolCall[]>()
const inheritedTurnSequenceByCall = new WeakMap<ToolCall, number>()

function isAccessToolCatalogCall(call: ToolCall): boolean {
  return call.name === 'access_tool_catalog' || resolveBuiltinToolLogicalName(call.name) === 'access_tool_catalog'
}

function getSamplingTurnSequence(call: ToolCall): number | undefined {
  return call.providerToolCallRef?.turnSequence ?? inheritedTurnSequenceByCall.get(call)
}

function parseCommandSessionIdFromResult(call: ToolCall): number | null {
  const completed = readCompletedToolData(call)
  if (completed && typeof completed.data.session_id === 'number' && Number.isSafeInteger(completed.data.session_id) && completed.data.session_id > 0) {
    return completed.data.session_id
  }
  const parsed = parseToolResultRecord(call)
  if (!parsed) return null
  const data = isToolResultRecord(parsed.data) ? parsed.data : parsed
  if (typeof data.session_id === 'number' && Number.isSafeInteger(data.session_id) && data.session_id > 0) return data.session_id
  return null
}

function isCommandSessionStarter(call: ToolCall): boolean {
  const logical = resolveBuiltinToolLogicalName(call.name)
  const lower = call.name.toLowerCase()
  return logical === 'run_command' || lower === 'exec_command' || lower === 'run_command'
}

function readPureCommandPollSessionId(call: ToolCall): number | null {
  const logical = resolveBuiltinToolLogicalName(call.name)
  const lower = call.name.toLowerCase()
  if (logical !== 'task_output' && lower !== 'control_command' && lower !== 'write_stdin') {
    return null
  }
  if (readToolCallApprovalReview(call.displayJson)) return null
  const args = call.arguments ?? {}
  if (args.terminate === true || args.kill === true) return null
  if (typeof args.chars === 'string' && args.chars.length > 0) return null
  const rawSession = args.session_id
  if (typeof rawSession === 'number' && Number.isSafeInteger(rawSession) && rawSession > 0) {
    return rawSession
  }
  if (typeof rawSession === 'string' && /^\d+$/u.test(rawSession.trim())) {
    const num = Number(rawSession.trim())
    return Number.isSafeInteger(num) && num > 0 ? num : null
  }
  return null
}

/**
 * Coalesce pure output-polling `control_command` / `write_stdin` calls into the
 * originating `exec_command` / `run_command` of the same `session_id` within an
 * activity run, so 1 command + N polls reports as 1 logical command and retains
 * concatenated output for structured readback.
 */
export function coalesceCommandPollTimelineItems(
  items: readonly ActivityTimelineItem[],
): ActivityTimelineItem[] {
  const callsById = new Map<string, ToolCall>()
  const childrenByParentId = new Map<string, ToolCall[]>()
  const recordedAttachmentIds = new Set<string>()
  let hasRecordingSettlement = false
  for (const item of items) {
    const itemCalls = item.type === 'tool-call'
      ? [item.toolCall]
      : item.type === 'tool-group' || item.type === 'plan-tool-chain'
        ? item.toolCalls
        : []
    for (const call of itemCalls) {
      if (!callsById.has(call.id)) callsById.set(call.id, call)
      if (call.parentCallId) {
        const children = childrenByParentId.get(call.parentCallId)
        if (children) children.push(call)
        else childrenByParentId.set(call.parentCallId, [call])
      }
      const receipt = browserRecordingReceipt(call)
      if (receipt) {
        recordedAttachmentIds.add(receipt.attachmentId)
        hasRecordingSettlement = true
      } else if (call.status === 'completed') {
        const inner = unwrapCatalogInvocationCall(call) ?? call
        const logical = resolveBuiltinToolLogicalName(inner.name)
        const action = inner.arguments?.action ?? readCompletedToolData(inner)?.data?.action
        if ((logical === 'browser' || logical === 'inspect_visual')
          && (action === 'record_checkpoint' || action === 'record_stop' || action === 'record_clip')) {
          hasRecordingSettlement = true
        }
      }
    }
  }
  const replacementByCatalogParent = new WeakMap<ToolCall, ToolCall>()
  const consumedCatalogChildren = new WeakSet<ToolCall>()
  for (const [parentId, children] of childrenByParentId) {
    const parent = callsById.get(parentId)
    const parentTurnSeq = parent ? getSamplingTurnSequence(parent) : undefined
    if (parent && isAccessToolCatalogCall(parent) && children.length === 1 && !readToolCallApprovalReview(parent.displayJson)) {
      const child = children[0]!
      const promoted: ToolCall = { ...child }
      delete promoted.parentCallId
      if (parentTurnSeq !== undefined && promoted.providerToolCallRef?.turnSequence === undefined) {
        inheritedTurnSequenceByCall.set(promoted, parentTurnSeq)
      }
      replacementByCatalogParent.set(parent, promoted)
      consumedCatalogChildren.add(child)
    } else if (parentTurnSeq !== undefined) {
      for (const child of children) {
        if (child.providerToolCallRef?.turnSequence === undefined) {
          inheritedTurnSequenceByCall.set(child, parentTurnSeq)
        }
      }
    }
  }

  const rootsBySession = new Map<number, { root: ToolCall; calls: ToolCall[] }>()
  const output: ActivityTimelineItem[] = []

  const processCall = (rawCall: ToolCall): ToolCall | null => {
    if (consumedCatalogChildren.has(rawCall)) return null
    let call = replacementByCatalogParent.get(rawCall) ?? rawCall
    if (call === rawCall && isAccessToolCatalogCall(call) && isRunningToolCall(call) && !readToolCallApprovalReview(call.displayJson)) {
      const unwrapped = unwrapCatalogInvocationCall(call)
      if (unwrapped) call = unwrapped
    }
    if (call.status === 'completed' && !readToolCallApprovalReview(call.displayJson)) {
      const inner = unwrapCatalogInvocationCall(call) ?? call
      const logical = resolveBuiltinToolLogicalName(inner.name)
      const action = inner.arguments?.action ?? readCompletedToolData(inner)?.data?.action
      if (hasRecordingSettlement && (logical === 'browser' || logical === 'inspect_visual') && action === 'record_start') {
        return null
      }
      if (recordedAttachmentIds.size > 0 && (logical === 'media_read' || logical === 'extract_keyframes' || logical === 'file_read' || inner.name.toLowerCase() === 'read')) {
        const rawPath = inner.arguments?.path ?? inner.arguments?.file_path ?? inner.arguments?.filePath ?? inner.arguments?.uri ?? inner.arguments?.attachmentUri
        const recId = typeof rawPath === 'string' ? extractRecordingAttachmentId(rawPath) : undefined
        if (recId && recordedAttachmentIds.has(recId)) {
          return null
        }
      }
    }
    const pollSessionId = readPureCommandPollSessionId(call)
    if (pollSessionId !== null) {
      const active = rootsBySession.get(pollSessionId)
      if (active) {
        active.calls.push(call)
        if (call.status === 'running' || call.status === 'pending') {
          active.root.status = 'running'
        } else if (call.status === 'failed') {
          active.root.status = 'failed'
        } else if (active.root.status === 'running') {
          active.root.status = 'completed'
        }
        return null
      }
    }

    if (isCommandSessionStarter(call)) {
      const sessionId = parseCommandSessionIdFromResult(call)
      if (sessionId !== null) {
        const existingCalls = mergedCallsByRoot.get(call)
        const clonedRoot: ToolCall = { ...call }
        const calls: ToolCall[] = existingCalls ? [...existingCalls] : [call]
        mergedCallsByRoot.set(clonedRoot, calls)
        rootsBySession.set(sessionId, { root: clonedRoot, calls })
        return clonedRoot
      }
    }

    return call
  }

  for (const item of items) {
    if (item.type === 'tool-call') {
      const nextCall = processCall(item.toolCall)
      if (nextCall) {
        output.push(nextCall === item.toolCall ? item : { ...item, toolCall: nextCall })
      }
      continue
    }
    if (item.type === 'tool-group' || item.type === 'plan-tool-chain') {
      let changed = false
      const kept: ToolCall[] = []
      for (const call of item.toolCalls) {
        const nextCall = processCall(call)
        if (!nextCall) {
          changed = true
          continue
        }
        if (nextCall !== call) changed = true
        kept.push(nextCall)
      }
      if (kept.length === 0) continue
      if (changed && item.type === 'tool-group' && kept.length === 1) {
        output.push({ type: 'tool-call', key: item.key, toolCall: kept[0]! })
      } else {
        output.push(changed ? { ...item, toolCalls: kept } : item)
      }
      continue
    }
    output.push(item)
  }

  return output
}

export function getMergedCommandCalls(call: ToolCall): readonly ToolCall[] {
  return mergedCallsByRoot.get(call) ?? [call]
}

/** Gives repeated legacy identities and thinking-only runs a distinct, reply-local disclosure. */
export function nextActivityPresentationKey(identity: string, occurrences: Map<string, number>): string {
  const occurrence = occurrences.get(identity) ?? 0
  occurrences.set(identity, occurrence + 1)
  return JSON.stringify([identity, occurrence])
}

export function activityItemIdentity(item: ActivityTimelineItem): string {
  if (item.type === 'thinking') return item.type
  if (item.type === 'provider_activity') return JSON.stringify([item.type, item.activity.id])
  if (item.type === 'context-compaction') return JSON.stringify([item.type, item.fold.id ?? item.fold.segmentId])
  if (item.type === 'runtime-capability-chain') return JSON.stringify([item.type, item.items[0]?.id])
  const first = item.type === 'tool-call' ? item.toolCall : item.toolCalls[0]
  return first ? providerToolCallIdentityKey(first.id, first.providerToolCallRef) : item.type
}

export type GroupedActivityRenderStep =
  | { readonly kind: 'single'; readonly call: ToolCall }
  | {
      readonly kind:
        | 'read-batch'
        | 'list-batch'
        | 'mcp-batch'
        | 'image-batch'
        | 'generate-image-batch'
        | 'delivery-batch'
        | 'browser-batch'
        | 'computer-use-batch'
      readonly calls: readonly ToolCall[]
    }

function classifyBatchableKind(
  call: ToolCall,
): 'read-batch' | 'list-batch' | 'image-batch' | 'mcp-batch' | 'generate-image-batch' | 'delivery-batch' | 'browser-batch' | 'computer-use-batch' | null {
  const review = readToolCallApprovalReview(call.displayJson)
  if (readToolCallProjectMemory(call.displayJson) || review && (review.state !== 'allowed' || review.circuit)) return null
  if (call.status === 'completed' && mcpActivityIdentity(call)) return 'mcp-batch'
  if (review) return null
  if (browserRecordingReceipt(call) || isRecordingActionCall(call)) return null
  const logical = resolveBuiltinToolLogicalName(call.name)
  const lower = call.name.toLowerCase()
  if ((logical === 'view_image' || lower === 'view_image') && call.status !== 'failed') {
    return 'image-batch'
  }
  if ((call.name === GENERATE_IMAGE_TOOL_NAME || logical === 'generate_image' || lower === 'generate_image') && call.status !== 'failed' && call.arguments?.delivery !== 'file_only') {
    if (isRunningToolCall(call) || readChatArtifactDeliveryResult(parseToolResultRecord(call)) !== null) {
      return 'generate-image-batch'
    }
    return null
  }
  if ((call.name === DELIVER_ARTIFACT_TOOL_NAME || logical === 'deliver_artifact' || lower === 'deliver_artifact') && call.status !== 'failed') {
    if (isRunningToolCall(call) || readChatArtifactDeliveryResult(parseToolResultRecord(call)) !== null) {
      return 'delivery-batch'
    }
    return null
  }
  if (call.status !== 'completed') return null
  if (isComputerUseToolName(logical)) {
    return 'computer-use-batch'
  }
  if (isBrowserTool(call.name, call.displayJson) && call.name !== 'present_browser') {
    return 'browser-batch'
  }
  if (logical === 'file_read' || lower === 'read' || lower === 'read_file' || lower === 'file_read') {
    return 'read-batch'
  }
  if (logical === 'glob' || lower === 'glob' || lower === 'glob_files' || lower === 'list_files') {
    return 'list-batch'
  }
  return null
}

function crossStepRailMergeKey(call: ToolCall): string | undefined {
  const mcp = call.status === 'completed' ? mcpActivityIdentity(call) : undefined
  if (mcp) return `mcp:${mcp.serverId}:${mcp.toolName}`
  const batchKind = classifyBatchableKind(call)
  if (batchKind === 'delivery-batch') return `delivery:${call.parentCallId ?? ''}`
  if (batchKind === 'generate-image-batch') return `generate-image:${call.parentCallId ?? ''}`
  if (batchKind === 'browser-batch') return `browser:${call.parentCallId ?? ''}`
  if (batchKind === 'computer-use-batch') return `cu:${call.parentCallId ?? ''}`
  return undefined
}

export function groupCallsBySamplingStep(calls: readonly ToolCall[]): readonly (readonly ToolCall[])[] {
  if (calls.length === 0) return []
  const groups: (readonly ToolCall[])[] = []
  let start = 0
  for (let i = 1; i < calls.length; i += 1) {
    const previousCall = calls[i - 1]!
    const currentCall = calls[i]!
    const previous = getSamplingTurnSequence(previousCall)
    const current = getSamplingTurnSequence(currentCall)
    if (previous !== undefined && current !== undefined && current !== previous) {
      const mergeKey = crossStepRailMergeKey(previousCall)
      if (!mergeKey || mergeKey !== crossStepRailMergeKey(currentCall)) {
        groups.push(calls.slice(start, i))
        start = i
      }
    }
  }
  groups.push(start === 0 ? calls : calls.slice(start))
  return groups
}

function groupCallsWithinStep(
  calls: readonly ToolCall[],
  shouldKeepStandalone?: (call: ToolCall) => boolean,
): GroupedActivityRenderStep[] {
  const result: GroupedActivityRenderStep[] = []
  let index = 0
  while (index < calls.length) {
    const current = calls[index]!
    const batchKind = shouldKeepStandalone?.(current) ? null : classifyBatchableKind(current)
    if (!batchKind) {
      result.push({ kind: 'single', call: current })
      index += 1
      continue
    }
    const mcp = batchKind === 'mcp-batch' ? mcpActivityIdentity(current) : undefined
    let end = index + 1
    while (end < calls.length) {
      const next = calls[end]!
      const nextKind = shouldKeepStandalone?.(next) ? null : classifyBatchableKind(next)
      if (nextKind !== batchKind || next.parentCallId !== current.parentCallId) break
      if (mcp) {
        const identity = mcpActivityIdentity(next)
        if (identity?.serverId !== mcp.serverId || identity.toolName !== mcp.toolName) break
      }
      end += 1
    }
    const run = calls.slice(index, end)
    const minBatchSize =
      batchKind === 'image-batch'
      || batchKind === 'generate-image-batch'
      || batchKind === 'delivery-batch'
        ? 1
        : batchKind === 'mcp-batch'
          || batchKind === 'browser-batch'
          || batchKind === 'computer-use-batch'
          ? 2
          : 3
    if (run.length >= minBatchSize) {
      result.push({
        kind: batchKind,
        calls: run,
      })
    } else {
      for (const item of run) {
        result.push({ kind: 'single', call: item })
      }
    }
    index = end
  }
  return result
}

/** Group adjacent calls of the same kind within one sampling step. */
export function groupActivityRenderSteps(
  calls: readonly ToolCall[],
  shouldKeepStandalone?: (call: ToolCall) => boolean,
): GroupedActivityRenderStep[] {
  return groupCallsBySamplingStep(calls).flatMap(group => groupCallsWithinStep(group, shouldKeepStandalone))
}

/** A sampling boundary can split adjacent calls into separate timeline items. */
export function consecutiveMcpRailItems(items: readonly ActivityTimelineItem[]): ActivityTimelineItem[] {
  const output: ActivityTimelineItem[] = []
  let merged: Extract<ActivityTimelineItem, { type: 'tool-group' }> | undefined
  let previousKey: string | undefined
  for (const item of items) {
    if (item.type !== 'tool-call' && item.type !== 'tool-group') {
      previousKey = undefined
      merged = undefined
      output.push(item)
      continue
    }
    const calls = item.type === 'tool-call' ? [item.toolCall] : item.toolCalls
    const firstKey = calls[0] ? crossStepRailMergeKey(calls[0]) : undefined
    const previous = output.at(-1)
    if (firstKey && previousKey === firstKey
      && (previous?.type === 'tool-call' || previous?.type === 'tool-group')) {
      merged ??= { type: 'tool-group', key: previous.key, toolCalls: previous.type === 'tool-call' ? [previous.toolCall] : [...previous.toolCalls] }
      merged.toolCalls.push(...calls)
      output[output.length - 1] = merged
    } else {
      merged = undefined
      output.push(item)
    }
    previousKey = calls.length ? crossStepRailMergeKey(calls[calls.length - 1]!) : undefined
  }
  return output
}
