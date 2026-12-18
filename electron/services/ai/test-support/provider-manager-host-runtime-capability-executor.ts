// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import {
  createMainHostRuntimeCapabilityExecutionTransaction,
} from '../../harness/runtime-control/main-host-runtime-capability-execution-transaction'
import type {
  MainHostDurableExecutionObserverResolver,
  MainHostDurableResultReplayResolver,
  MainHostRuntimeCapabilityTransactionRejection,
} from '../../harness/runtime-control/main-host-runtime-capability-execution-transaction'
import type {
  MainHostDurableExecutionResultBinding,
} from '../../harness/runtime-control/main-host-durable-execution-observer'
import type { ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import type {
  HbsCommandApprovalRequester,
} from '../../tools/permissions/command-approval-request'
import type {
  HbsTurnPermissionState,
} from '../../tools/permissions/turn-permission-state'
import type { RuntimeCapabilityExecutionReceiptRegistry } from '../runtime-capability-execution-receipt'
import { rejectHostRuntimeCapability } from '../provider-manager-routing'
import type {
  HostRuntimeCapabilityExecutor,
  HostRuntimeCapabilityRejection,
} from '../types'

export interface ProviderManagerHostRuntimeCapabilityDispatchState {
  open: boolean
}

const MAX_TRANSIENT_DURABLE_RESULT_REPLAYS = 64

interface TransientDurableResultReplay {
  readonly resultDigest: string
  readonly result: Readonly<RuntimeCapabilityExecutionResult>
}

export interface CreateProviderManagerHostRuntimeCapabilityExecutorInput {
  readonly dispatchId: string
  readonly dispatchSessionId: string | undefined
  readonly dispatchState: Readonly<ProviderManagerHostRuntimeCapabilityDispatchState>
  readonly dispatchSignal: AbortSignal | undefined
  readonly executionSignal: AbortSignal
  readonly frozenCapabilityEntries: readonly RuntimeCapabilityEntry[] | null
  readonly dispatchTurnPermissionState: Readonly<HbsTurnPermissionState>
  readonly dispatchExecutionContext: Readonly<ToolExecutionContext>
  readonly dispatchWorkspacePath: string | undefined
  readonly model?: string
  readonly reasoningEffort?: string
  readonly runtimeExecutionReceipts: RuntimeCapabilityExecutionReceiptRegistry
  readonly providerMediaSidecars: Set<ProviderImageSidecar>
  readonly requestHbsCommandApproval?: HbsCommandApprovalRequester
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  readonly resolveDurableResultReplay?: MainHostDurableResultReplayResolver
}

function rejectProviderRuntimeCapabilityTransaction(
  rejection: MainHostRuntimeCapabilityTransactionRejection,
): HostRuntimeCapabilityRejection {
  switch (rejection.reason) {
    case 'capability_not_offered':
      return rejectHostRuntimeCapability(
        'direct_api_host_runtime_capability_not_offered',
        'The requested Runtime capability is not uniquely available in the frozen Host tool surface.',
        { disposition: 'denied' },
      )
    case 'invocation_replayed':
      return rejectHostRuntimeCapability(
        'direct_api_host_tool_call_replayed',
        'The Provider tool call was already consumed for this durable turn identity.',
        { disposition: 'denied' },
      )
    case 'environment_id_mismatch':
      return rejectHostRuntimeCapability(
        'exec_command_environment_id_mismatch',
        'The requested exec_command environment does not match the active Host Environment.',
        { disposition: 'denied' },
      )
    case 'dispatch_closed':
      return rejectHostRuntimeCapability(
        'direct_api_host_dispatch_closed',
        'The Host dispatch closed before Runtime execution could start.',
        { retryable: true },
      )
    case 'baseline_grant_unavailable':
      return rejectHostRuntimeCapability(
        'direct_api_host_baseline_grant_unavailable',
        'The Host could not bind this tool call to the active HBS permission profile.',
      )
    case 'result_snapshot_invalid':
      return rejectHostRuntimeCapability(
        'direct_api_host_runtime_result_snapshot_invalid',
        'The Runtime returned, but the Host could not create a canonical result snapshot.',
        {
          executionStage: rejection.executionStage,
          validationStage: rejection.validationStage,
        },
      )
    case 'result_schema_invalid':
      return rejectHostRuntimeCapability(
        'direct_api_host_runtime_result_schema_invalid',
        'The Runtime result did not match the frozen capability and receipt schema.',
        {
          executionStage: rejection.executionStage,
          validationStage: rejection.validationStage,
        },
      )
    case 'durable_observer_unavailable':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_execution_observer_unavailable',
        'The durable Host mutation observer is unavailable, so the file mutation was not started.',
        { retryable: true },
      )
    case 'durable_execution_intent_diverged':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_execution_intent_diverged',
        'This durable tool-call identity was already bound to a different mutation intent.',
        { disposition: 'denied' },
      )
    case 'durable_execution_in_doubt':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_execution_in_doubt',
        'The prior file mutation may have started, so the Host will not execute it again.',
        { retryable: false },
      )
    case 'durable_result_replay_unavailable':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_result_replay_unavailable',
        'The prior mutation result is recorded, but its exact transcript result is unavailable.',
        { retryable: false },
      )
    case 'durable_result_replay_invalid':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_result_replay_invalid',
        'The prior mutation result did not match its durable digest and was not replayed.',
        { retryable: false },
      )
    case 'durable_result_settlement_failed':
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_result_settlement_failed',
        'The file mutation returned, but its durable execution state could not be settled.',
        {
          retryable: false,
          executionStage: rejection.executionStage,
        },
      )
  }
}

export function createProviderManagerHostRuntimeCapabilityExecutor(
  input: Readonly<CreateProviderManagerHostRuntimeCapabilityExecutorInput>,
): HostRuntimeCapabilityExecutor {
  const {
    dispatchId,
    dispatchSessionId,
    dispatchState,
    dispatchSignal,
    executionSignal,
    frozenCapabilityEntries,
    dispatchTurnPermissionState,
    dispatchExecutionContext,
    dispatchWorkspacePath,
    model,
    reasoningEffort,
    runtimeExecutionReceipts,
    providerMediaSidecars,
    requestHbsCommandApproval,
    resolveDurableExecutionObserver,
    resolveDurableResultReplay: resolvePersistedDurableResultReplay,
  } = input
  const durableResultReplayCache = new Map<string, TransientDurableResultReplay>()
  const resolveDurableResultReplay = async (
    binding: Readonly<MainHostDurableExecutionResultBinding>,
  ): Promise<unknown | null> => {
    const cached = durableResultReplayCache.get(binding.invocationId)
    if (cached?.resultDigest === binding.resultDigest) return cached.result
    return await resolvePersistedDurableResultReplay?.(binding) ?? null
  }
  const executionTransaction = frozenCapabilityEntries && dispatchSessionId
    ? createMainHostRuntimeCapabilityExecutionTransaction({
        capabilityEntries: frozenCapabilityEntries,
        sessionId: dispatchSessionId,
        turnPermissionState: dispatchTurnPermissionState,
        executionContext: dispatchExecutionContext,
        workspacePath: dispatchWorkspacePath,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        executionSignal,
        isExecutionOpen: () => dispatchState.open && !dispatchSignal?.aborted,
        activeMediaSidecars: providerMediaSidecars,
        ...(resolveDurableExecutionObserver
          ? { resolveDurableExecutionObserver }
          : {}),
        resolveDurableResultReplay,
        ...(requestHbsCommandApproval
          ? { requestCommandApproval: requestHbsCommandApproval }
          : {}),
      })
    : null

  return async (providerIntent) => {
    if (
      !dispatchState.open
      || dispatchSignal?.aborted
      || !frozenCapabilityEntries
      || !dispatchSessionId
      || !executionTransaction
    ) {
      return rejectHostRuntimeCapability(
        'direct_api_host_dispatch_closed',
        'The Host dispatch closed before this capability intent could be admitted.',
        { retryable: true },
      )
    }
    const intent = runtimeExecutionReceipts.snapshot(providerIntent)
    if (
      !intent
      || typeof intent !== 'object'
      || Array.isArray(intent)
      || !Object.hasOwn(intent, 'toolCallId')
      || !Object.hasOwn(intent, 'capabilityId')
      || !Object.hasOwn(intent, 'args')
      || !Object.hasOwn(intent, 'source')
      || typeof intent.toolCallId !== 'string'
      || !intent.toolCallId.trim()
      || typeof intent.capabilityId !== 'string'
      || !intent.capabilityId.trim()
      || !intent.args
      || typeof intent.args !== 'object'
      || Array.isArray(intent.args)
      || (
        !intent.source
        || typeof intent.source !== 'object'
        || Array.isArray(intent.source)
        || intent.source.type !== 'tool'
        || typeof intent.source.messageID !== 'string'
        || !intent.source.messageID.trim()
        || typeof intent.source.callID !== 'string'
        || intent.source.callID !== intent.toolCallId
      )
    ) {
      return rejectHostRuntimeCapability(
        'direct_api_host_runtime_capability_intent_invalid',
        'The Host rejected a malformed Runtime capability intent before execution.',
      )
    }

    const providerToolCallIdentity = JSON.stringify([
      intent.source.messageID,
      intent.source.callID,
    ])
    // Provider-local call ids may repeat in a later OpenAI-compatible turn.
    // The precommitted assistant message identity scopes one-shot suppression
    // to the durable Provider turn. Missing durable identity is rejected above.
    const admission = executionTransaction.admit({
      capabilityId: intent.capabilityId,
      args: intent.args as Readonly<Record<string, unknown>>,
      stableInvocationIdentity: providerToolCallIdentity,
    })
    if (admission.kind === 'rejected') {
      return rejectProviderRuntimeCapabilityTransaction(admission)
    }
    const durableFileMutation = admission.capability.kind !== 'mcp.tool'
      && (
        admission.capability.name === 'file_write'
        || admission.capability.name === 'file_edit'
      )
    if (
      durableFileMutation
      && durableResultReplayCache.size >= MAX_TRANSIENT_DURABLE_RESULT_REPLAYS
    ) {
      return rejectHostRuntimeCapability(
        'direct_api_host_durable_result_replay_capacity_exhausted',
        'The Host retained too many unsettled mutation results to admit another file mutation.',
        { retryable: false },
      )
    }
    const reservation = runtimeExecutionReceipts.reserve({
      dispatchId,
      sessionId: dispatchSessionId,
      capability: admission.capability,
    })
    if (!reservation) {
      return rejectHostRuntimeCapability(
        'direct_api_host_execution_reservation_unavailable',
        'The Host could not reserve an execution receipt for this capability attempt.',
        { retryable: true },
      )
    }

    let reservationSettled = false
    let completedExecution: Awaited<ReturnType<typeof admission.execute>> | null = null
    try {
      const execution = await admission.execute()
      if (execution.kind === 'rejected') {
        return rejectProviderRuntimeCapabilityTransaction(execution)
      }
      completedExecution = execution
      if (execution.durableResultBinding) {
        durableResultReplayCache.set(
          execution.durableResultBinding.invocationId,
          Object.freeze({
            resultDigest: execution.durableResultBinding.resultDigest,
            result: execution.result,
          }),
        )
      }
      if (!runtimeExecutionReceipts.settle({
        receipt: reservation,
        dispatchId,
        request: admission.request,
        result: execution.result,
      })) {
        return rejectHostRuntimeCapability(
          'direct_api_host_execution_receipt_settlement_failed',
          'The Host could not settle the execution receipt for this capability attempt.',
          {
            retryable: false,
            executionStage: 'post_execution_validation',
          },
        )
      }
      reservationSettled = true
      if (execution.durableResultBinding) {
        durableResultReplayCache.delete(execution.durableResultBinding.invocationId)
      }

      let receiptAvailable = true
      let mediaSidecarAvailable = true
      return Object.freeze({
        request: admission.request,
        result: execution.result,
        takeHostExecutionReceipt: () => {
          if (!receiptAvailable) return null
          receiptAvailable = false
          return reservation
        },
        takeProviderMediaSidecar: () => {
          if (!mediaSidecarAvailable) return null
          mediaSidecarAvailable = false
          return execution.takeMediaSidecar()
        },
      })
    } finally {
      if (!reservationSettled) {
        runtimeExecutionReceipts.discard(reservation)
        if (completedExecution?.kind === 'executed') {
          completedExecution.disposeMediaSidecar()
        }
      }
    }
  }
}
