// SPDX-License-Identifier: MPL-2.0
import type {
  SelectionAiPersistedDirectModelRunRequest,
  SelectionAiPersistedRunSelectionEditPlan,
} from '@shared/selection-ai/selectionAiPersistedRun'

import {
  handleSelectionAiComplete,
  type SelectionAiCompleteParams,
  type SelectionAiCompleteResult,
} from './selection-ai-completion'
import {
  createSelectionAiPersistedOutputEvidence,
  projectSelectionAiPersistedProviderOutput,
} from './selection-ai-persisted-output'
import {
  buildSelectionAiSystemPrompt,
  buildSelectionAiPersistedUserPrompt,
} from './selection-ai-persisted-prompt'

export type SelectionAiPersistedProviderCompletion =
  | Readonly<{
      status: 'completed'
      normalizedResultText: string
      documentEditPlan?: SelectionAiPersistedRunSelectionEditPlan
      rawOutputSha256: string
      rawOutputBytes: number
    }>
  | Readonly<{
      status: 'failed'
      errorCode: string
      errorMessage: string
      retryable: boolean
      rawOutputSha256: string
      rawOutputBytes: number
    }>

type SelectionAiCompletionDispatcher = (
  params: SelectionAiCompleteParams,
) => Promise<SelectionAiCompleteResult>

const PERSISTED_PROVIDER_REQUEST_PREFIX = 'selection-ai-persisted-run:' as const

export function selectionAiPersistedProviderRequestId(requestId: string): string {
  return `${PERSISTED_PROVIDER_REQUEST_PREFIX}${requestId}`
}

function safeProviderFailure(result: SelectionAiCompleteResult): Readonly<{
  errorCode: string
  errorMessage: string
  retryable: boolean
}> {
  switch (result.errorCode) {
    case 'provider_not_configured':
      return {
        errorCode: 'provider_not_configured',
        errorMessage: 'The selected Provider is not configured.',
        retryable: false,
      }
    case 'selection_ai_request_already_active':
      return {
        errorCode: 'selection_ai_request_already_active',
        errorMessage: 'This Selection AI request is already active.',
        retryable: true,
      }
    case 'selection_ai_tool_free_backend_unsupported':
      return {
        errorCode: 'selection_ai_tool_free_backend_unsupported',
        errorMessage: 'The selected backend cannot run a tool-free Selection AI request.',
        retryable: false,
      }
    default:
      return {
        errorCode: 'selection_ai_provider_failed',
        errorMessage: 'Selection AI could not complete this request.',
        retryable: result.recoveryPolicy?.retryable ?? true,
      }
  }
}

/** Runs the tool-free Provider call behind the persisted Main boundary. */
export async function completeSelectionAiPersistedProviderRun(
  request: SelectionAiPersistedDirectModelRunRequest,
  dispatch: SelectionAiCompletionDispatcher = (params) => (
    handleSelectionAiComplete(params, undefined, 'persisted')
  ),
): Promise<SelectionAiPersistedProviderCompletion> {
  const result = await dispatch({
    requestId: selectionAiPersistedProviderRequestId(request.requestId),
    systemPrompt: buildSelectionAiSystemPrompt({
      surface: request.surface,
      outputMode: request.outputMode,
    }),
    userPrompt: buildSelectionAiPersistedUserPrompt(request),
    backendType: request.routeRequest.backendType,
    ...(request.routeRequest.apiProvider
      ? { apiProvider: request.routeRequest.apiProvider }
      : {}),
    ...(request.routeRequest.model ? { model: request.routeRequest.model } : {}),
    thinkingTier: request.routeRequest.thinkingTier,
  })
  const rawOutput = typeof result.assistantResponseText === 'string'
    ? result.assistantResponseText
    : ''
  const outputEvidence = typeof result.rawOutputSha256 === 'string'
    && /^[a-f0-9]{64}$/u.test(result.rawOutputSha256)
    && Number.isSafeInteger(result.rawOutputBytes)
    && Number(result.rawOutputBytes) >= 0
    ? {
        rawOutputSha256: result.rawOutputSha256,
        rawOutputBytes: Number(result.rawOutputBytes),
      }
    : createSelectionAiPersistedOutputEvidence(rawOutput)
  if (result.ok !== true || result.completed !== true) {
    return {
      status: 'failed',
      ...(result.ok === true
        ? {
            errorCode: 'selection_ai_provider_incomplete',
            errorMessage: 'Selection AI ended before the Provider confirmed completion.',
            retryable: true,
          }
        : safeProviderFailure(result)),
      ...outputEvidence,
    }
  }

  const projection = projectSelectionAiPersistedProviderOutput({
    rawOutput,
    outputMode: request.outputMode,
    selectionText: request.selection.text,
    includeDocumentEditPlan: request.surface === 'documents',
  })
  if (projection.status === 'rejected') {
    return {
      status: 'failed',
      errorCode: projection.errorCode,
      errorMessage: projection.errorMessage,
      retryable: false,
      rawOutputSha256: projection.rawOutputSha256,
      rawOutputBytes: projection.rawOutputBytes,
    }
  }
  return {
    status: 'completed',
    normalizedResultText: projection.normalizedResultText,
    ...(projection.documentEditPlan
      ? { documentEditPlan: projection.documentEditPlan }
      : {}),
    rawOutputSha256: projection.rawOutputSha256,
    rawOutputBytes: projection.rawOutputBytes,
  }
}
