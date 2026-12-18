// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionBridgePayload,
} from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import {
  DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS,
  projectStructuredPayloadForRenderer,
} from '@shared/runtime/rendererStructuredPayloadProjection'

/**
 * Runtime execution payloads deliberately keep the complete Host result for
 * durable evidence and Provider continuation. The live bridge gets a separate
 * bounded copy so MCP content/media is not cloned into Renderer unchanged.
 */
export function projectRuntimeCapabilityExecutionForRenderer(
  payload: RuntimeCapabilityExecutionBridgePayload,
): RuntimeCapabilityExecutionBridgePayload {
  // Keep fields consumed structurally by the Renderer ahead of potentially
  // enormous output collections so a node budget cannot replace them with a
  // marker object.
  const {
    type,
    sessionId,
    capability_id,
    capability_name,
    capability_kind,
    status,
    ok,
    duration_ms,
    risk,
    source_ref,
    arg_keys,
    input_refs,
    timestamp,
    ...remainingPayload
  } = payload
  const prioritizedPayload = {
    type,
    sessionId,
    capability_id,
    capability_name,
    capability_kind,
    status,
    ok,
    duration_ms,
    risk,
    source_ref,
    arg_keys,
    input_refs,
    timestamp,
    ...remainingPayload,
  }
  const projected = projectStructuredPayloadForRenderer(prioritizedPayload)
  if (
    !projected
    || typeof projected !== 'object'
    || Array.isArray(projected)
    || (projected as Record<string, unknown>).type !== 'runtime_capability_execution'
    || typeof (projected as Record<string, unknown>).capability_id !== 'string'
    || typeof (projected as Record<string, unknown>).capability_name !== 'string'
    || !Array.isArray((projected as Record<string, unknown>).arg_keys)
    || !Array.isArray((projected as Record<string, unknown>).input_refs)
  ) {
    throw new Error('runtime_capability_renderer_projection_invalid')
  }
  return projected as RuntimeCapabilityExecutionBridgePayload
}

export const __runtimeCapabilityExecutionRendererProjectionLimits = Object.freeze({
  maxSerializedBytes: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxSerializedBytes,
})
