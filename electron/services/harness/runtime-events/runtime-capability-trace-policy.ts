// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { classifyRuntimeCapabilityActionKind } from '@shared/tools/runtimeCapabilityActionClassifier'

interface RuntimeCapabilityTracePolicyRequest {
  capability: RuntimeCapabilityEntry
  sessionId?: string
  emitTrace?: boolean
}

export function requiresRuntimeCapabilityExecutionTrace(
  request: Pick<RuntimeCapabilityTracePolicyRequest, 'capability'>,
): boolean {
  return classifyRuntimeCapabilityActionKind(request.capability) === 'command'
    && request.capability.risk === 'high'
}

export function shouldPersistRuntimeCapabilityExecution(
  request: RuntimeCapabilityTracePolicyRequest,
): boolean {
  if (!request.sessionId) return false
  return requiresRuntimeCapabilityExecutionTrace(request) || request.emitTrace === true
}

export function shouldEmitRuntimeCapabilityExecutionBridge(
  request: RuntimeCapabilityTracePolicyRequest,
): boolean {
  return Boolean(request.sessionId) && request.emitTrace === true
}
