// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { HostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'

import type { ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import {
  issueHbsBaselineToolExecutionGrant,
} from '../../tools/permissions/baseline-tool-execution-grant'
import type {
  HbsCommandApprovalRequester,
} from '../../tools/permissions/command-approval-request'
import type {
  HbsTurnPermissionState,
} from '../../tools/permissions/turn-permission-state'
import {
  executeCapability,
} from './runtime-capability-executor'
import {
  isStrictRuntimeCapabilityExecutionResult,
} from './runtime-capability-host-binding'
import {
  digestCanonicalRuntimeJson,
  snapshotCanonicalRuntimeJson,
} from './canonical-runtime-json'
import {
  MainHostDurableExecutionObserverError,
  type MainHostDurableExecutionLease,
  type MainHostDurableExecutionObserver,
  type MainHostDurableExecutionResultBinding,
} from './main-host-durable-execution-observer'

export type MainHostRuntimeCapabilityTransactionRejectionReason =
  | 'capability_not_offered'
  | 'invocation_replayed'
  | 'environment_id_mismatch'
  | 'dispatch_closed'
  | 'baseline_grant_unavailable'
  | 'result_snapshot_invalid'
  | 'result_schema_invalid'
  | 'durable_observer_unavailable'
  | 'durable_execution_intent_diverged'
  | 'durable_execution_in_doubt'
  | 'durable_result_replay_unavailable'
  | 'durable_result_replay_invalid'
  | 'durable_result_settlement_failed'

export interface MainHostRuntimeCapabilityTransactionRejection {
  readonly kind: 'rejected'
  readonly reason: MainHostRuntimeCapabilityTransactionRejectionReason
  readonly executionStage: 'pre_execution' | 'post_execution_validation'
  readonly validationStage?: 'canonical_snapshot' | 'strict_schema'
}

export interface MainHostRuntimeCapabilityExecutionSuccess {
  readonly kind: 'executed'
  readonly result: RuntimeCapabilityExecutionResult
  readonly durableResultBinding?: Readonly<MainHostDurableExecutionResultBinding>
  takeMediaSidecar(): ProviderImageSidecar | null
  disposeMediaSidecar(): void
}

export type MainHostRuntimeCapabilityExecutionOutcome =
  | MainHostRuntimeCapabilityExecutionSuccess
  | MainHostRuntimeCapabilityTransactionRejection

export interface MainHostRuntimeCapabilityExecutionAdmission {
  readonly kind: 'admitted'
  readonly capability: RuntimeCapabilityEntry
  readonly request: RuntimeCapabilityExecutionRequest
  execute(): Promise<MainHostRuntimeCapabilityExecutionOutcome>
}

export type MainHostRuntimeCapabilityExecutionAdmissionOutcome =
  | MainHostRuntimeCapabilityExecutionAdmission
  | MainHostRuntimeCapabilityTransactionRejection

export interface MainHostRuntimeCapabilityInvocation {
  readonly capabilityId: string
  readonly args: Readonly<Record<string, unknown>>
  readonly stableInvocationIdentity: string
}

export type MainHostDurableExecutionObserverResolver = (
) => (
  MainHostDurableExecutionObserver
  | null
  | undefined
  | Promise<MainHostDurableExecutionObserver | null | undefined>
)

export type MainHostDurableResultReplayResolver = (
  binding: Readonly<MainHostDurableExecutionResultBinding>,
) => unknown | null | Promise<unknown | null>

export interface CreateMainHostRuntimeCapabilityExecutionTransactionInput {
  readonly capabilityEntries: readonly RuntimeCapabilityEntry[]
  readonly sessionId: string
  readonly turnPermissionState: Readonly<HbsTurnPermissionState>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly workspacePath: string | undefined
  readonly model?: string
  readonly apiProvider?: string
  readonly imageFeedback?: boolean
  readonly reasoningEffort?: string
  readonly executionSignal: AbortSignal
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  readonly onFileMutationTargetStart?: () => void
  readonly onSearchProgress?: (progress: import('@shared/workspace/workspaceSearchProgress').WorkspaceSearchProgress) => void
  readonly onImageGenerationProgress?: (progress: import('@shared/tools/toolCallProgress').ImageGenerationToolProgress) => void
  readonly videoInvocation?: { callId: string; turnId: string; modelTurn: number } | undefined
  readonly onVideoGenerationProgress?: (progress: import('@shared/tools/toolCallProgress').VideoGenerationToolProgress) => void
  readonly isExecutionOpen: () => boolean
  readonly activeMediaSidecars: Set<ProviderImageSidecar>
  readonly mcpBinding?: HostMcpServerToolBinding
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  readonly resolveDurableResultReplay?: MainHostDurableResultReplayResolver
}

export interface MainHostRuntimeCapabilityExecutionTransaction {
  admit(
    input: Readonly<MainHostRuntimeCapabilityInvocation>,
  ): MainHostRuntimeCapabilityExecutionAdmissionOutcome
}

function rejectTransaction(
  reason: MainHostRuntimeCapabilityTransactionRejectionReason,
  options: Readonly<{
    executionStage?: MainHostRuntimeCapabilityTransactionRejection['executionStage']
    validationStage?: MainHostRuntimeCapabilityTransactionRejection['validationStage']
  }> = {},
): MainHostRuntimeCapabilityTransactionRejection {
  return Object.freeze({
    kind: 'rejected' as const,
    reason,
    executionStage: options.executionStage ?? 'pre_execution',
    ...(options.validationStage ? { validationStage: options.validationStage } : {}),
  })
}

function isDurableFileMutationCapability(
  capability: Readonly<RuntimeCapabilityEntry>,
): boolean {
  return capability.kind !== 'mcp.tool'
    && (capability.name === 'file_write' || capability.name === 'file_edit')
}

function rejectDurableAdmissionFailure(
  error: unknown,
): MainHostRuntimeCapabilityTransactionRejection {
  if (
    error instanceof MainHostDurableExecutionObserverError
    && error.code === 'main_host_durable_execution_intent_diverged'
  ) return rejectTransaction('durable_execution_intent_diverged')
  if (
    error instanceof MainHostDurableExecutionObserverError
    && error.code === 'main_host_durable_execution_state_conflict'
  ) return rejectTransaction('durable_execution_in_doubt')
  return rejectTransaction('durable_observer_unavailable')
}

function replayedExecution(
  result: RuntimeCapabilityExecutionResult,
  binding: Readonly<MainHostDurableExecutionResultBinding>,
): MainHostRuntimeCapabilityExecutionSuccess {
  return Object.freeze({
    kind: 'executed' as const,
    result,
    durableResultBinding: Object.freeze({ ...binding }),
    takeMediaSidecar: () => null,
    disposeMediaSidecar: () => undefined,
  })
}

async function replayDurableResult(input: Readonly<{
  capability: RuntimeCapabilityEntry
  binding: Readonly<MainHostDurableExecutionResultBinding>
  resolve?: CreateMainHostRuntimeCapabilityExecutionTransactionInput[
    'resolveDurableResultReplay'
  ]
}>): Promise<MainHostRuntimeCapabilityExecutionOutcome> {
  if (!input.resolve) return rejectTransaction('durable_result_replay_unavailable')
  let rawResult: unknown | null
  try {
    rawResult = await input.resolve(input.binding)
  } catch {
    return rejectTransaction('durable_result_replay_unavailable')
  }
  if (rawResult === null) return rejectTransaction('durable_result_replay_unavailable')
  const result = snapshotCanonicalRuntimeJson(rawResult)
  if (
    !result
    || !isStrictRuntimeCapabilityExecutionResult(result, input.capability)
    || digestCanonicalRuntimeJson(result)
      !== input.binding.resultDigest
  ) return rejectTransaction('durable_result_replay_invalid')
  return replayedExecution(result, input.binding)
}

function settleAdmittedLeaseUnknown(
  observer: MainHostDurableExecutionObserver | null,
  lease: MainHostDurableExecutionLease | null,
  reasonCode: string,
): void {
  if (!observer || !lease || lease.state !== 'admitted') return
  try {
    observer.settleUnknown(lease, reasonCode)
  } catch {
    // The durable admission remains fail-closed if its terminal transition fails.
  }
}

export function createMainHostRuntimeCapabilityExecutionTransaction(
  input: Readonly<CreateMainHostRuntimeCapabilityExecutionTransactionInput>,
): MainHostRuntimeCapabilityExecutionTransaction {
  const duplicateCapabilityIds = new Set<string>()
  const capabilityById = new Map<string, RuntimeCapabilityEntry>()
  for (const capability of input.capabilityEntries) {
    if (capabilityById.has(capability.id)) {
      capabilityById.delete(capability.id)
      duplicateCapabilityIds.add(capability.id)
    } else if (!duplicateCapabilityIds.has(capability.id)) {
      capabilityById.set(capability.id, capability)
    }
  }
  const consumedInvocationIdentities = new Set<string>()

  return Object.freeze({
    admit(
      invocation: Readonly<MainHostRuntimeCapabilityInvocation>,
    ): MainHostRuntimeCapabilityExecutionAdmissionOutcome {
      const capability = capabilityById.get(invocation.capabilityId)
      if (!capability) {
        return rejectTransaction('capability_not_offered')
      }
      const durableFileMutation = isDurableFileMutationCapability(capability)
      if (
        !durableFileMutation
        && consumedInvocationIdentities.has(invocation.stableInvocationIdentity)
      ) {
        return rejectTransaction('invocation_replayed')
      }
      if (!durableFileMutation) {
        consumedInvocationIdentities.add(invocation.stableInvocationIdentity)
      }

      const normalizedArgs = omitUndefinedPlainObjectFields(invocation.args) as Readonly<Record<string, unknown>>
      const request = Object.freeze({
        capability,
        args: normalizedArgs,
        sessionId: input.sessionId,
        backendType: 'native_agent',
        ...(input.model ? { model: input.model } : {}),
        ...(input.apiProvider && { apiProvider: input.apiProvider }),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        workspacePath: input.workspacePath ?? null,
        emitTrace: true,
      }) as RuntimeCapabilityExecutionRequest
      const unifiedExec = request.args?.unified_exec
      if (
        capability.kind === 'builtin.tool' && capability.name === 'run_command'
        && unifiedExec
        && typeof unifiedExec === 'object'
        && !Array.isArray(unifiedExec)
        && typeof (unifiedExec as Record<string, unknown>).environmentId === 'string'
        && (unifiedExec as Record<string, unknown>).environmentId
          !== input.turnPermissionState.environmentId
      ) {
        return rejectTransaction('environment_id_mismatch')
      }

      let executionAvailable = true
      return Object.freeze({
        kind: 'admitted' as const,
        capability,
        request,
        async execute(): Promise<MainHostRuntimeCapabilityExecutionOutcome> {
          if (!executionAvailable) return rejectTransaction('invocation_replayed')
          executionAvailable = false
          if (!input.isExecutionOpen()) return rejectTransaction('dispatch_closed')

          const continuationOnly = capability.kind === 'builtin.tool' && capability.name === 'task_output'
          const baselineGrant = continuationOnly
            ? null
            : issueHbsBaselineToolExecutionGrant({
                permissionState: input.turnPermissionState,
                providerToolCallIdentity: invocation.stableInvocationIdentity,
                capabilityId: capability.id,
                args: request.args,
              })
          if (!continuationOnly && !baselineGrant) {
            return rejectTransaction('baseline_grant_unavailable')
          }

          let durableObserver: MainHostDurableExecutionObserver | null = null
          let durableLease: MainHostDurableExecutionLease | null = null
          if (durableFileMutation) {
            if (!input.resolveDurableExecutionObserver) {
              return rejectTransaction('durable_observer_unavailable')
            }
            try {
              durableObserver = await input.resolveDurableExecutionObserver() ?? null
            } catch {
              return rejectTransaction('durable_observer_unavailable')
            }
            if (!durableObserver) return rejectTransaction('durable_observer_unavailable')
            if (!input.isExecutionOpen()) return rejectTransaction('dispatch_closed')

            let durableAdmission
            try {
              durableAdmission = durableObserver.admit({
                sessionId: input.sessionId,
                stableInvocationIdentity: invocation.stableInvocationIdentity,
                capability,
                args: normalizedArgs,
                workspaceId: input.turnPermissionState.workspaceId,
                workspaceRoot: input.turnPermissionState.workspaceRoot,
              })
            } catch (error) {
              return rejectDurableAdmissionFailure(error)
            }
            if (durableAdmission.kind === 'result_recorded') {
              return await replayDurableResult({
                capability,
                binding: Object.freeze({
                  invocationId: durableAdmission.invocationId,
                  resultDigest: durableAdmission.resultDigest,
                }),
                resolve: input.resolveDurableResultReplay,
              })
            }
            if (durableAdmission.kind === 'blocked') {
              return rejectTransaction('durable_execution_in_doubt')
            }
            durableLease = durableAdmission.lease
          }

          const pendingMediaSidecar: { current: ProviderImageSidecar | null } = {
            current: null,
          }
          const durableEffectObserver = durableObserver
          let executionCompleted = false
          try {
            const rawResult = await executeCapability(request, {
              ...(input.mcpBinding ? { mcpBinding: input.mcpBinding } : {}),
              signal: input.executionSignal,
              waitForUser: input.waitForUser,
              onFileMutationTargetStart: input.onFileMutationTargetStart,
              onSearchProgress: input.onSearchProgress,
              onImageGenerationProgress: input.onImageGenerationProgress,
              videoInvocation: input.videoInvocation,
              onVideoGenerationProgress: input.onVideoGenerationProgress,
              executionContext: input.executionContext,
              providerToolCallIdentity: invocation.stableInvocationIdentity,
              ...(baselineGrant
                ? {
                    permissionState: input.turnPermissionState,
                    baselineGrant,
                  }
                : {}),
              ...(capability.name === 'generate_image' && input.imageFeedback === false ? {} : { onProviderMediaReady: (sidecar: ProviderImageSidecar) => {
                if (pendingMediaSidecar.current) {
                  sidecar.dispose()
                  return
                }
                pendingMediaSidecar.current = sidecar
                input.activeMediaSidecars.add(sidecar)
              } }),
              ...(input.requestCommandApproval
                ? { requestCommandApproval: input.requestCommandApproval }
                : {}),
              ...(durableEffectObserver
                ? {
                    onFileMutationEffectCommitted: (evidence) => {
                      if (!durableLease) throw new Error('durable_execution_lease_unavailable')
                      durableLease = durableEffectObserver.markEffect(durableLease, evidence)
                    },
                  }
                : {}),
            })
            const result = snapshotCanonicalRuntimeJson(omitUndefinedPlainObjectFields(rawResult))
            if (!result) {
              settleAdmittedLeaseUnknown(
                durableObserver,
                durableLease,
                'host_result_snapshot_invalid_before_effect',
              )
              return rejectTransaction('result_snapshot_invalid', {
                executionStage: 'post_execution_validation',
                validationStage: 'canonical_snapshot',
              })
            }
            if (!isStrictRuntimeCapabilityExecutionResult(result, capability)) {
              settleAdmittedLeaseUnknown(
                durableObserver,
                durableLease,
                'host_result_schema_invalid_before_effect',
              )
              return rejectTransaction('result_schema_invalid', {
                executionStage: 'post_execution_validation',
                validationStage: 'strict_schema',
              })
            }
            let durableResultBinding: MainHostDurableExecutionResultBinding | undefined
            if (durableObserver && durableLease) {
              try {
                durableResultBinding = durableObserver.settleResult(durableLease, result)
              } catch {
                settleAdmittedLeaseUnknown(
                  durableObserver,
                  durableLease,
                  'host_result_settlement_failed_before_effect',
                )
                return rejectTransaction('durable_result_settlement_failed', {
                  executionStage: 'post_execution_validation',
                })
              }
            }
            executionCompleted = true

            let mediaSidecarAvailable = true
            const takeMediaSidecar = () => {
              if (!mediaSidecarAvailable || !pendingMediaSidecar.current) return null
              mediaSidecarAvailable = false
              const sidecar = pendingMediaSidecar.current
              pendingMediaSidecar.current = null
              input.activeMediaSidecars.delete(sidecar)
              return sidecar
            }
            return Object.freeze({
              kind: 'executed' as const,
              result,
              ...(durableResultBinding
                ? { durableResultBinding: Object.freeze({ ...durableResultBinding }) }
                : {}),
              takeMediaSidecar,
              disposeMediaSidecar: () => {
                mediaSidecarAvailable = false
                if (!pendingMediaSidecar.current) return
                input.activeMediaSidecars.delete(pendingMediaSidecar.current)
                pendingMediaSidecar.current.dispose()
                pendingMediaSidecar.current = null
              },
            })
          } catch (error) {
            settleAdmittedLeaseUnknown(
              durableObserver,
              durableLease,
              'host_execution_failed_before_effect',
            )
            throw error
          } finally {
            if (!executionCompleted && pendingMediaSidecar.current) {
              input.activeMediaSidecars.delete(pendingMediaSidecar.current)
              pendingMediaSidecar.current.dispose()
              pendingMediaSidecar.current = null
            }
          }
        },
      })
    },
  })
}

function omitUndefinedPlainObjectFields(
  value: unknown,
  ancestors = new WeakSet<object>(),
): unknown {
  if (!value || typeof value !== 'object') {
    return value
  }
  if (ancestors.has(value)) {
    return value
  }
  if (Array.isArray(value)) {
    if (
      Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== value.length + 1
    ) {
      return value
    }
    const rawElements: unknown[] = new Array(value.length)
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index)
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        return value
      }
      rawElements[index] = descriptor.value
    }
    ancestors.add(value)
    try {
      return Object.freeze(rawElements.map((entry) => omitUndefinedPlainObjectFields(entry, ancestors)))
    } finally {
      ancestors.delete(value)
    }
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    return value
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return value
  }
  const keys = Object.keys(value)
  if (Object.getOwnPropertyNames(value).length !== keys.length) {
    return value
  }
  const descriptors = new Map<string, unknown>()
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) {
      return value
    }
    descriptors.set(key, descriptor.value)
  }
  ancestors.add(value)
  try {
    const sanitized: Record<string, unknown> = prototype === null ? Object.create(null) : {}
    for (const [key, entryValue] of descriptors) {
      if (entryValue === undefined) continue
      const nextValue = omitUndefinedPlainObjectFields(entryValue, ancestors)
      if (key === '__proto__') {
        Object.defineProperty(sanitized, key, {
          value: nextValue,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else {
        sanitized[key] = nextValue
      }
    }
    return Object.freeze(sanitized)
  } finally {
    ancestors.delete(value)
  }
}
