// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityActionKind } from '@shared/runtime/runtimeCapability'
import {
  isRuntimeCapabilityRevisionRefAuthoritative,
} from './runtime-capability-harness-adapter'
import type {
  RuntimeCapabilityRevisionRefContext,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'

export type RuntimeCapabilityObjectStaleGateVerdict =
  | 'not_applicable'
  | 'observed'
  | 'current'
  | 'needs_observation'
  | 'stale'

export type RuntimeCapabilityObjectStaleGateReason =
  | 'non_write_action'
  | 'authoritative_observation_present'
  | 'authoritative_current_match'
  | 'missing_authoritative_observation'
  | 'missing_authoritative_current'
  | 'revision_mismatch'

export interface RuntimeCapabilityObjectStaleGateResult {
  verdict: RuntimeCapabilityObjectStaleGateVerdict
  reason: RuntimeCapabilityObjectStaleGateReason
  expectedRevisionRef?: string | null
  currentRevisionRef?: string | null
  expectedQuality?: RuntimeCapabilityRevisionRefContext['quality']
  currentQuality?: RuntimeCapabilityRevisionRefContext['quality']
}

export function evaluateRuntimeCapabilityObjectStaleGate(input: {
  actionKind: RuntimeCapabilityActionKind
  expectedRevisionContext: RuntimeCapabilityRevisionRefContext
  currentRevisionContext?: RuntimeCapabilityRevisionRefContext | null
}): RuntimeCapabilityObjectStaleGateResult {
  if (input.actionKind !== 'write') {
    return {
      verdict: 'not_applicable',
      reason: 'non_write_action',
      expectedRevisionRef: input.expectedRevisionContext.revisionRef,
      expectedQuality: input.expectedRevisionContext.quality,
    }
  }

  if (!isRuntimeCapabilityRevisionRefAuthoritative(input.expectedRevisionContext)) {
    return {
      verdict: 'needs_observation',
      reason: 'missing_authoritative_observation',
      expectedRevisionRef: input.expectedRevisionContext.revisionRef,
      expectedQuality: input.expectedRevisionContext.quality,
    }
  }

  if (!input.currentRevisionContext) {
    return {
      verdict: 'observed',
      reason: 'authoritative_observation_present',
      expectedRevisionRef: input.expectedRevisionContext.revisionRef,
      expectedQuality: input.expectedRevisionContext.quality,
    }
  }

  if (!isRuntimeCapabilityRevisionRefAuthoritative(input.currentRevisionContext)) {
    return {
      verdict: 'needs_observation',
      reason: 'missing_authoritative_current',
      expectedRevisionRef: input.expectedRevisionContext.revisionRef,
      currentRevisionRef: input.currentRevisionContext.revisionRef,
      expectedQuality: input.expectedRevisionContext.quality,
      currentQuality: input.currentRevisionContext.quality,
    }
  }

  if (input.currentRevisionContext.revisionRef !== input.expectedRevisionContext.revisionRef) {
    return {
      verdict: 'stale',
      reason: 'revision_mismatch',
      expectedRevisionRef: input.expectedRevisionContext.revisionRef,
      currentRevisionRef: input.currentRevisionContext.revisionRef,
      expectedQuality: input.expectedRevisionContext.quality,
      currentQuality: input.currentRevisionContext.quality,
    }
  }

  return {
    verdict: 'current',
    reason: 'authoritative_current_match',
    expectedRevisionRef: input.expectedRevisionContext.revisionRef,
    currentRevisionRef: input.currentRevisionContext.revisionRef,
    expectedQuality: input.expectedRevisionContext.quality,
    currentQuality: input.currentRevisionContext.quality,
  }
}
