// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import type {
  RuntimeHarnessToolResult,
  RuntimeHarnessToolResultProjection,
} from '@shared/runtime/runtimeHarnessToolResult'
import type {
  RuntimeCapabilityRevisionRefContext,
  RuntimeCapabilityRevisionRefInput,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type {
  RuntimeRecoveryGuardAction,
  RuntimeRecoveryGuardRepeatPolicy,
} from '@shared/runtime/recovery/runtimeRecoveryGuard'
import type { RuntimeCapabilityActionKind } from '@shared/tools/runtimeCapabilityActionClassifier'

export type DirectApiRuntimeCapabilityGuardRequest = RuntimeCapabilityExecutionRequest & {
  recoveryGuard?: {
    currentRevisionRef?: RuntimeCapabilityRevisionRefInput
  } | null
}

export type DirectApiRuntimeCapabilityCurrentRevision =
  | { state: 'not_applicable' }
  | {
      state: 'resolved' | 'needs_observation'
      currentRevisionContext: RuntimeCapabilityRevisionRefContext
    }

export interface DirectApiRuntimeCommandOutputPreviewInput {
  maxOutputPreviewBytes: number
  stdout?: string
  stderr?: string
  outputTail?: string
  stdoutSourceTruncated?: boolean
  stderrSourceTruncated?: boolean
  outputTailSourceTruncated?: boolean
}

export interface DirectApiRuntimeCommandOutputPreviewProjection {
  maxOutputPreviewBytes: number
  outputPreviewBytes: number
  outputPreviewTruncated: boolean
  stdoutPreview?: string
  stderrPreview?: string
  outputTailPreview?: string
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
}

export interface DirectApiHostToolRuntimePort {
  resolveCurrentRevision(
    request: DirectApiRuntimeCapabilityGuardRequest,
  ): DirectApiRuntimeCapabilityCurrentRevision
  shouldIgnorePreviousObservationFailure(input: {
    previousResult: RuntimeHarnessToolResult
    revisionContext: RuntimeCapabilityRevisionRefContext
    currentRevisionContext: RuntimeCapabilityRevisionRefContext
    actionKind: RuntimeCapabilityActionKind
  }): boolean
  projectRuntimeHarnessToolResult(
    result: RuntimeHarnessToolResult,
  ): RuntimeHarnessToolResultProjection
  runtimeCapabilityRecoveryGuardPolicy(
    capability: RuntimeCapabilityEntry,
  ): {
    action: RuntimeRecoveryGuardAction
    repeatPolicy: RuntimeRecoveryGuardRepeatPolicy
  }
  projectRuntimeCommandOutputPreview(
    input: DirectApiRuntimeCommandOutputPreviewInput,
  ): DirectApiRuntimeCommandOutputPreviewProjection
}

let installedHostToolRuntimePort: DirectApiHostToolRuntimePort | undefined

export function installDirectApiHostToolRuntimePort(port: DirectApiHostToolRuntimePort): void {
  installedHostToolRuntimePort = port
}

export function requireDirectApiHostToolRuntimePort(): DirectApiHostToolRuntimePort {
  if (!installedHostToolRuntimePort) {
    throw new Error('Direct API Host tool runtime port is not installed')
  }
  return installedHostToolRuntimePort
}
