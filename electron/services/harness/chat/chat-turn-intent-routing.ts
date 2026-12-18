// SPDX-License-Identifier: MPL-2.0
import {
  createRuntimeLifecycleBeforeToolCallDecision,
  type RuntimeLifecycleBeforeToolCallDecision,
} from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import type { ToolSurfaceAllowedToolsSource } from '@shared/tools/toolSurfaceRoutingSnapshot'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'

export function resolveRequestedAllowedToolsSourceForChatTurn(params: {
  allowedTools?: string[]
}): ToolSurfaceAllowedToolsSource {
  if (!Array.isArray(params.allowedTools)) {
    return 'unknown'
  }
  return 'explicit-caller'
}

export function resolveEffectiveToolSurfaceLifecycleDecision(params: {
  backendType?: string
  allowedTools?: string[]
  capabilityEntries?: RuntimeCapabilityEntry[]
}): RuntimeLifecycleBeforeToolCallDecision | null {
  if (params.backendType && params.backendType !== 'native_agent') {
    return null
  }
  return createRuntimeLifecycleBeforeToolCallDecision({
    requestedAllowedTools: params.allowedTools,
    requestedAllowedToolsSource: resolveRequestedAllowedToolsSourceForChatTurn(params),
    capabilityEntries: params.capabilityEntries,
    source: 'chat-effective-allowed-tools',
  })
}
