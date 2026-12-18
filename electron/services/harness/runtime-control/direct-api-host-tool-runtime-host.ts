// SPDX-License-Identifier: MPL-2.0
import { evaluateRuntimeCapabilityObjectStaleGate } from './runtime-capability-object-stale-gate'
import {
  runtimeCapabilityGuardAction,
  runtimeCapabilityGuardRepeatPolicy,
} from './runtime-capability-recovery-guard-policy'
import { resolveElectronRuntimeCapabilityCurrentRevisionContext } from './runtime-capability-current-revision-host'
import type { DirectApiHostToolRuntimePort } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { projectRuntimeCommandOutputPreview } from '../../tools/runtime-command/runtime-command-output-preview'
import { projectRuntimeHarnessToolResult } from './runtime-capability-harness-adapter'

export function createDirectApiHostToolRuntimeHost(): DirectApiHostToolRuntimePort {
  return {
    resolveCurrentRevision: resolveElectronRuntimeCapabilityCurrentRevisionContext,
    shouldIgnorePreviousObservationFailure(input) {
      const staleGate = evaluateRuntimeCapabilityObjectStaleGate({
        actionKind: input.actionKind,
        expectedRevisionContext: input.revisionContext,
        currentRevisionContext: input.currentRevisionContext,
      })
      const previousStatus = input.previousResult?.status
      return (previousStatus === 'needs_observation' || previousStatus === 'stale')
        && staleGate.verdict === 'current'
        && input.revisionContext.quality === 'strong'
        && Boolean(input.revisionContext.revisionRef)
    },
    projectRuntimeHarnessToolResult,
    runtimeCapabilityRecoveryGuardPolicy(capability) {
      return {
        action: runtimeCapabilityGuardAction(capability),
        repeatPolicy: runtimeCapabilityGuardRepeatPolicy(capability),
      }
    },
    projectRuntimeCommandOutputPreview,
  }
}
