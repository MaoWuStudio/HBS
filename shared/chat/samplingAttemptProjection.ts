// SPDX-License-Identifier: MPL-2.0
import type { ContentSegment, ToolCall } from './workbenchMessageProtocol'

type ProjectedCall = Pick<ToolCall, 'id' | 'parentCallId' | 'status' | 'providerToolCallRef'>

export function captureSamplingBoundary<S extends ContentSegment>(
  content: string, thinking: string | undefined, segments: readonly S[], calls: readonly ProjectedCall[],
) {
  const last = segments.at(-1)
  return { content, thinking, segmentCount: segments.length, last: last && { ...last }, toolCount: calls.length }
}

export function restoreSamplingBoundary<S extends ContentSegment, C extends ProjectedCall>(
  boundary: ReturnType<typeof captureSamplingBoundary<S>>, segments: readonly S[], calls: readonly C[], modelTurn: number,
) {
  // Older asynchronous work may settle or report nested calls while this request is sampling.
  const retainedCalls = calls.slice(boundary.toolCount).filter(call => call.parentCallId
    || call.status !== 'pending' && call.status !== 'running'
    || call.providerToolCallRef && call.providerToolCallRef.turnSequence !== modelTurn)
  const retainedSegments = segments.slice(boundary.segmentCount).filter(segment =>
    segment.type === 'runtime-capability' || segment.type === 'context-compaction'
    || segment.type === 'tool' && retainedCalls.some(call => call.id === segment.toolCallId
      && call.providerToolCallRef?.turnSequence === segment.providerToolCallRef?.turnSequence))
  const prefix = segments.slice(0, boundary.segmentCount)
  if (boundary.last && prefix.length) prefix[prefix.length - 1] = boundary.last
  return { content: boundary.content, thinking: boundary.thinking,
    segments: [...prefix, ...retainedSegments], toolCalls: [...calls.slice(0, boundary.toolCount), ...retainedCalls] }
}
