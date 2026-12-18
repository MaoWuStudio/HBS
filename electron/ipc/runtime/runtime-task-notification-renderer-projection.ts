// SPDX-License-Identifier: MPL-2.0
import type { RuntimeTaskNotification } from '../../services/tools/runtime-command/runtime-task-notification-queue'
import {
  DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS,
  projectStructuredPayloadForRenderer,
} from '@shared/runtime/rendererStructuredPayloadProjection'

/**
 * Builds the disposable notification copy sent to Renderer. The canonical
 * queue item is deliberately never mutated, so reservations, evidence, and
 * later model-facing projections retain the complete structured result.
 */
export function projectRuntimeTaskNotificationForRenderer(
  notification: RuntimeTaskNotification,
): RuntimeTaskNotification {
  const projected = projectStructuredPayloadForRenderer(notification)
  if (
    projected
    && typeof projected === 'object'
    && !Array.isArray(projected)
    && typeof (projected as Record<string, unknown>).id === 'string'
    && typeof (projected as Record<string, unknown>).createdAt === 'string'
  ) {
    return projected as RuntimeTaskNotification
  }
  return {
    priority: notification.priority,
    kind: notification.kind.slice(0, 1_024),
    id: notification.id,
    createdAt: notification.createdAt,
    data: { rendererProjectionOmitted: 'limit' },
  }
}

export const __runtimeTaskNotificationRendererProjectionLimits = Object.freeze({
  maxArrayItems: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxArrayItems,
  maxDepth: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxDepth,
  maxNodes: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxNodes,
  maxObjectKeys: DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxObjectKeys,
  maxSerializedBytes:
    DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxSerializedBytes,
})
