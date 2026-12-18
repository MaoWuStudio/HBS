// SPDX-License-Identifier: MPL-2.0
import type { ToolResultPayload } from '@shared/chat/workbenchMessageProtocol'
import type { ChatChunk } from '../../ai/types'
import {
  DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS,
  RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES,
  projectSerializedPayloadForRenderer,
  projectStructuredPayloadForRenderer,
} from '@shared/runtime/rendererStructuredPayloadProjection'
import { utf8ByteLength } from '@shared/runtime/utf8'
import { projectToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { committedToolResult, type CommittedToolResult } from '../../persistence/renderer-tool-result-text'

type ProviderToolResultChunk = Extract<ChatChunk, { type: 'tool_result' }> & { [committedToolResult]?: CommittedToolResult }

const MAX_PROVIDER_TOOL_ERROR_CHARACTERS = 4_096

function parseProviderVisibleResultJson(value: unknown): Record<string, unknown> | undefined {
  if (
    typeof value !== 'string'
    || value.length === 0
    || utf8ByteLength(value) > RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES
  ) return undefined
  try {
    const parsed = JSON.parse(value)
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function boundedError(value: string | undefined) {
  if (value === undefined || value.length <= MAX_PROVIDER_TOOL_ERROR_CHARACTERS) return value
  return `${value.slice(0, MAX_PROVIDER_TOOL_ERROR_CHARACTERS - 1)}…`
}

/** 展示载荷独立于 result 走：它是内嵌图片，别让结构化投影去截断 base64。 */
function projectDisplay(chunk: ProviderToolResultChunk): Pick<ToolResultPayload, 'displayJson'> {
  const displayJson = projectToolCallDisplayJson(chunk.displayJson)
  return displayJson ? { displayJson } : {}
}

function projectResult(chunk: ProviderToolResultChunk): Pick<ToolResultPayload, 'result' | 'resultJson'> {
  const parsedResultJson = parseProviderVisibleResultJson(chunk.resultJson)
  let source: unknown
  let providerVisibleJson = false
  if (parsedResultJson) {
    source = parsedResultJson
    providerVisibleJson = true
  } else if (chunk.result !== undefined) {
    source = chunk.result
  } else if (typeof chunk.resultJson === 'string') {
    const originalBytes = utf8ByteLength(chunk.resultJson)
    source = originalBytes <= RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES
      ? chunk.resultJson
      : Object.freeze({
          rendererProjectionOmitted: 'source_limit',
          originalBytes,
        })
  } else {
    return {}
  }

  if (typeof source === 'string') {
    return { result: projectSerializedPayloadForRenderer(source) }
  }
  const projected = projectStructuredPayloadForRenderer(source)
  if (typeof projected === 'string') return { result: projected }
  const serialized = JSON.stringify(projected)
  if (
    providerVisibleJson
    || (projected && typeof projected === 'object' && !Array.isArray(projected))
  ) {
    return { resultJson: serialized }
  }
  return { result: serialized }
}

/**
 * Builds the renderer bridge payload without carrying two equivalent result
 * representations or raw media bodies across Electron IPC. The Provider and
 * durable transcript retain their canonical result; Renderer receives only a
 * bounded display projection.
 */
export function projectProviderToolResultBridgePayload(
  chunk: ProviderToolResultChunk,
): ToolResultPayload {
  const receipt = chunk[committedToolResult]
  return {
    callId: chunk.callId,
    success: chunk.success,
    ...(receipt && chunk.success && chunk.parentCallId === undefined && receipt.locator.toolCallId === chunk.callId
      ? { result: projectSerializedPayloadForRenderer(receipt.preview), resultReadback: receipt.locator }
      : projectResult(chunk)),
    ...projectDisplay(chunk),
    ...(chunk.error === undefined ? {} : { error: boundedError(chunk.error) }),
    ...(chunk.providerToolCallRef === undefined
      ? {}
      : { providerToolCallRef: chunk.providerToolCallRef }),
    ...(chunk.parentCallId === undefined ? {} : { parentCallId: chunk.parentCallId }),
    ...(chunk.executionProvenance === undefined
      ? {}
      : { executionProvenance: chunk.executionProvenance }),
    ...(chunk.providerName === undefined ? {} : { providerName: chunk.providerName }),
  }
}

export const __providerToolResultBridgePayloadLimits = Object.freeze({
  maxSerializedBytes: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxSerializedBytes,
  maxSourceBytes: RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES,
})
