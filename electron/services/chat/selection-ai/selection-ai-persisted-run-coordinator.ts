// SPDX-License-Identifier: MPL-2.0
import {
  SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
  isSelectionAiPersistedDirectModelRunRequest,
  parseSelectionAiPersistedRunCancelRequest,
  parseSelectionAiPersistedRunRequest,
  type SelectionAiPersistedDirectModelRunRequest,
  type SelectionAiPersistedRunCommandResult,
  type SelectionAiPersistedRunIdentityResponse,
} from '@shared/selection-ai/selectionAiPersistedRun'
import type { DbSessionHistoryMutationWithSessionResult } from '../../persistence/database/app-database'
import { registerSelectionAiPersistedRunDeletionSettler } from '../../persistence/selection-ai-persisted-run-deletion-lifecycle'
import {
  admitSelectionAiPersistedRun,
  createSelectionAiPersistedRunRequestDigest,
  SelectionAiPersistedRunAdmissionError,
  type SelectionAiPersistedRunAdmissionResult,
} from '../../persistence/database/selection-ai-persisted-run-admission'
import {
  SelectionAiPersistedRunIdentityRegistry,
  type SelectionAiPersistedRunIdentityRegistryOptions,
} from './selection-ai-persisted-run-identity'
import {
  completeSelectionAiPersistedProviderRun,
  selectionAiPersistedProviderRequestId,
  type SelectionAiPersistedProviderCompletion,
} from './selection-ai-persisted-provider-completion'
import { createSelectionAiPersistedOutputEvidence } from './selection-ai-persisted-output'
import {
  readSelectionAiPersistedTerminal,
  recoverInterruptedSelectionAiPersistedRuns,
  SelectionAiPersistedTerminalError,
  settleInterruptedSelectionAiPersistedRun,
  settleSelectionAiPersistedCancellation,
  settleSelectionAiPersistedProviderCompletion,
} from './selection-ai-persisted-terminal'
import { stopPersistedSelectionAiProviderSession } from './selection-ai-provider-session'

export type SelectionAiPersistedHistoryCommitSource =
  | 'selection_ai_admission'
  | 'selection_ai_terminal'

export type SelectionAiPersistedHistoryCommitSink = (
  source: SelectionAiPersistedHistoryCommitSource,
  mutation: Readonly<DbSessionHistoryMutationWithSessionResult>,
) => void

export interface SelectionAiPersistedRunCoordinatorOptions {
  readonly identityRegistryOptions?: SelectionAiPersistedRunIdentityRegistryOptions
  readonly completeProvider?: (
    request: SelectionAiPersistedDirectModelRunRequest,
  ) => Promise<SelectionAiPersistedProviderCompletion>
  readonly onHistoryCommit?: SelectionAiPersistedHistoryCommitSink
  readonly now?: () => number
}

type ActiveSelectionAiPersistedRun = Readonly<{
  executionSessionId: string
  runId: string
  requestDigest: string
  promise: Promise<SelectionAiPersistedRunCommandResult>
}>

function rejected(
  errorCode: string,
  errorMessage: string,
  retryable: boolean,
): SelectionAiPersistedRunCommandResult {
  return {
    schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
    status: 'rejected',
    errorCode,
    errorMessage,
    retryable,
  }
}

function directModelRequired(): SelectionAiPersistedRunCommandResult {
  return rejected(
    'selection_ai_direct_model_required',
    'Selection AI accepts direct model transports only.',
    false,
  )
}

function admissionFailure(error: unknown): SelectionAiPersistedRunCommandResult {
  if (error instanceof SelectionAiPersistedRunAdmissionError) {
    switch (error.code) {
      case 'selection_ai_persisted_run_create_authority_required':
        return rejected(
          'selection_ai_identity_unavailable',
          'The Selection AI run identity is unavailable. Reserve a new run and try again.',
          false,
        )
      case 'selection_ai_persisted_run_replay_diverged':
        return rejected(
          'selection_ai_replay_rejected',
          'The Selection AI retry did not match the admitted request.',
          false,
        )
      case 'selection_ai_persisted_run_invalid_request':
        return rejected(
          'selection_ai_invalid_request',
          'The Selection AI request was rejected.',
          false,
        )
      default:
        return rejected(
          'selection_ai_admission_failed',
          'Selection AI could not create its execution session.',
          true,
        )
    }
  }
  return rejected(
    'selection_ai_admission_failed',
    'Selection AI could not create its execution session.',
    true,
  )
}

function terminalFailure(error: unknown): SelectionAiPersistedRunCommandResult {
  if (error instanceof SelectionAiPersistedTerminalError) {
    return rejected(
      error.code === 'selection_ai_persisted_terminal_missing_admission'
        ? 'selection_ai_run_not_admitted'
        : 'selection_ai_terminal_rejected',
      error.code === 'selection_ai_persisted_terminal_missing_admission'
        ? 'The Selection AI run has not been admitted.'
        : 'The Selection AI terminal state could not be reconciled.',
      false,
    )
  }
  return rejected(
    'selection_ai_terminal_failed',
    'Selection AI could not persist its terminal state.',
    true,
  )
}

export class SelectionAiPersistedRunCoordinator {
  private readonly identities: SelectionAiPersistedRunIdentityRegistry
  private readonly completeProvider: NonNullable<
    SelectionAiPersistedRunCoordinatorOptions['completeProvider']
  >
  private readonly onHistoryCommit?: SelectionAiPersistedHistoryCommitSink
  private readonly now: () => number
  private readonly activeByRequestId = new Map<string, ActiveSelectionAiPersistedRun>()
  private readonly forcedTerminalByRequestId = new Map<
    string,
    SelectionAiPersistedRunCommandResult
  >()
  private shuttingDown = false

  constructor(options: Readonly<SelectionAiPersistedRunCoordinatorOptions> = {}) {
    this.identities = new SelectionAiPersistedRunIdentityRegistry(
      options.identityRegistryOptions,
    )
    this.completeProvider = options.completeProvider
      ?? completeSelectionAiPersistedProviderRun
    this.onHistoryCommit = options.onHistoryCommit
    this.now = options.now ?? Date.now
    for (const mutation of recoverInterruptedSelectionAiPersistedRuns()) {
      this.emitHistoryCommit('selection_ai_terminal', mutation)
    }
    registerSelectionAiPersistedRunDeletionSettler((request) => {
      const result = this.cancel({
        schemaVersion: SELECTION_AI_PERSISTED_RUN_SCHEMA_VERSION,
        ...request,
      })
      const active = this.activeByRequestId.get(request.requestId)
      if (
        result.status !== 'rejected'
        && active?.executionSessionId === request.executionSessionId
        && active.runId === request.runId
      ) {
        this.forcedTerminalByRequestId.set(request.requestId, result)
      }
      return result.status === 'cancelled'
        || result.status === 'completed'
        || result.status === 'failed'
    })
  }

  reserve(): Readonly<SelectionAiPersistedRunIdentityResponse> | null {
    return this.shuttingDown ? null : this.identities.issue()
  }

  shutdown(): number {
    if (this.shuttingDown) return 0
    this.shuttingDown = true
    let stopped = 0
    for (const [requestId, active] of this.activeByRequestId) {
      try {
        const settlement = settleSelectionAiPersistedCancellation({
          requestId,
          executionSessionId: active.executionSessionId,
          runId: active.runId,
          now: this.now,
        })
        this.forcedTerminalByRequestId.set(requestId, settlement.terminalResult)
        if (settlement.mutation) {
          this.emitHistoryCommit('selection_ai_terminal', settlement.mutation)
        }
      } catch (error) {
        this.forcedTerminalByRequestId.set(requestId, terminalFailure(error))
      }
      try {
        if (stopPersistedSelectionAiProviderSession(selectionAiPersistedProviderRequestId(requestId))) {
          stopped += 1
        }
      } catch (error) {
        console.warn('[SelectionAiPersistedRun] Failed to stop Provider during shutdown:', error)
      }
    }
    return stopped
  }

  async complete(rawRequest: unknown): Promise<SelectionAiPersistedRunCommandResult> {
    if (this.shuttingDown) {
      return rejected(
        'selection_ai_host_shutting_down',
        'Selection AI is unavailable while the application is shutting down.',
        true,
      )
    }
    const request = parseSelectionAiPersistedRunRequest(rawRequest)
    if (!request) {
      return rejected(
        'selection_ai_invalid_request',
        'The Selection AI request was rejected.',
        false,
      )
    }
    const directModelRequest = isSelectionAiPersistedDirectModelRunRequest(request)
    let requestDigest: string
    try {
      requestDigest = createSelectionAiPersistedRunRequestDigest(request)
    } catch (error) {
      return admissionFailure(error)
    }
    const active = this.activeByRequestId.get(request.requestId)
    if (active) {
      return active.runId === request.runId && active.requestDigest === requestDigest
        ? active.promise
        : rejected(
            'selection_ai_request_already_active',
            'A different Selection AI request already owns this run identity.',
            false,
          )
    }

    const identity = directModelRequest
      ? this.identities.consume({
          requestId: request.requestId,
          newSessionId: request.newSessionId,
        })
      : null
    let admission: SelectionAiPersistedRunAdmissionResult
    try {
      admission = admitSelectionAiPersistedRun({
        request,
        ...(identity && (identity.status === 'claimed' || identity.status === 'consumed')
          ? { createAuthority: identity.claim }
          : {}),
      }, { now: this.now })
    } catch (error) {
      if (
        !directModelRequest
        && error instanceof SelectionAiPersistedRunAdmissionError
        && error.code === 'selection_ai_persisted_run_create_authority_required'
      ) {
        return directModelRequired()
      }
      return admissionFailure(error)
    }
    if (admission.status === 'fresh') {
      this.emitHistoryCommit('selection_ai_admission', admission)
    }

    try {
      const terminal = readSelectionAiPersistedTerminal({
        requestId: request.requestId,
        executionSessionId: request.newSessionId,
        runId: request.runId,
        request,
      })
      if (terminal) {
        this.emitHistoryCommit('selection_ai_admission', admission)
        return terminal
      }
    } catch (error) {
      return terminalFailure(error)
    }

    if (admission.status === 'exact_replay') {
      try {
        const settlement = settleInterruptedSelectionAiPersistedRun({
          requestId: request.requestId,
          executionSessionId: request.newSessionId,
          runId: request.runId,
          now: this.now,
        })
        this.emitHistoryCommit('selection_ai_admission', admission)
        if (settlement.mutation) {
          this.emitHistoryCommit('selection_ai_terminal', settlement.mutation)
        }
        return settlement.terminalResult
      } catch (error) {
        return terminalFailure(error)
      }
    }

    if (!directModelRequest) {
      return directModelRequired()
    }

    const promise = this.runAdmitted(request, admission)
    this.activeByRequestId.set(request.requestId, {
      executionSessionId: request.newSessionId,
      runId: request.runId,
      requestDigest,
      promise,
    })
    return promise
  }

  cancel(rawRequest: unknown): SelectionAiPersistedRunCommandResult {
    const request = parseSelectionAiPersistedRunCancelRequest(rawRequest)
    if (!request) {
      return rejected(
        'selection_ai_invalid_cancel_request',
        'The Selection AI cancellation request was rejected.',
        false,
      )
    }
    try {
      const settlement = settleSelectionAiPersistedCancellation({
        requestId: request.requestId,
        executionSessionId: request.executionSessionId,
        runId: request.runId,
        now: this.now,
      })
      if (settlement.mutation) {
        this.emitHistoryCommit('selection_ai_terminal', settlement.mutation)
      }
      const active = this.activeByRequestId.get(request.requestId)
      if (
        settlement.terminalResult.status === 'cancelled'
        && active?.executionSessionId === request.executionSessionId
        && active.runId === request.runId
      ) {
        try {
          stopPersistedSelectionAiProviderSession(
            selectionAiPersistedProviderRequestId(request.requestId),
          )
        } catch (error) {
          console.warn('[SelectionAiPersistedRun] Failed to stop cancelled Provider session:', error)
        }
      }
      return settlement.terminalResult
    } catch (error) {
      return terminalFailure(error)
    }
  }

  private async runAdmitted(
    request: SelectionAiPersistedDirectModelRunRequest,
    admission: Readonly<SelectionAiPersistedRunAdmissionResult>,
  ): Promise<SelectionAiPersistedRunCommandResult> {
    try {
      let outcome: SelectionAiPersistedProviderCompletion
      try {
        outcome = await this.completeProvider(request)
      } catch {
        outcome = {
          status: 'failed',
          errorCode: 'selection_ai_internal_error',
          errorMessage: 'Selection AI could not complete this request.',
          retryable: true,
          ...createSelectionAiPersistedOutputEvidence(''),
        }
      }
      const forcedTerminal = this.forcedTerminalByRequestId.get(request.requestId)
      if (forcedTerminal) return forcedTerminal
      const settlement = settleSelectionAiPersistedProviderCompletion({
        request,
        admission,
        outcome,
        now: this.now,
      })
      if (settlement.mutation) {
        this.emitHistoryCommit('selection_ai_terminal', settlement.mutation)
      }
      return settlement.terminalResult
    } catch (error) {
      return terminalFailure(error)
    } finally {
      const active = this.activeByRequestId.get(request.requestId)
      if (
        active?.executionSessionId === request.newSessionId
        && active.runId === request.runId
      ) {
        this.activeByRequestId.delete(request.requestId)
        this.forcedTerminalByRequestId.delete(request.requestId)
      }
    }
  }

  private emitHistoryCommit(
    source: SelectionAiPersistedHistoryCommitSource,
    mutation: Readonly<DbSessionHistoryMutationWithSessionResult>,
  ): void {
    try {
      this.onHistoryCommit?.(source, mutation)
    } catch (error) {
      console.warn('[SelectionAiPersistedRun] Failed to publish history commit:', error)
    }
  }
}
