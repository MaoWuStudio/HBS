// SPDX-License-Identifier: MPL-2.0
import {
  projectRuntimeCheckpointLedgerResponse,
  projectRuntimeContextLedgerResponse,
  type RendererRuntimeContextLedgerRequest,
  type RuntimeCheckpointLedger,
  type RuntimeContextLedger,
} from '@shared/runtime/runtimeContextLedger'

export const RUNTIME_CONTEXT_LEDGER_INVALID_RESPONSE_ERROR_CODE =
  'runtime_context_ledger_invalid_response' as const

interface RuntimeContextLedgerWorkspaceBinding {
  readonly canonicalPath: string
}

export interface RuntimeContextLedgerReadDependencies {
  getSessionMetadata: (sessionId: string) => Record<string, unknown> | null | undefined
  resolveHostBoundWorkspaceBinding: (
    sessionId: string,
    cwd: undefined,
    metadata: Record<string, unknown> | null | undefined,
  ) => RuntimeContextLedgerWorkspaceBinding | undefined
  resolveRuntimeContextLedger: (input: {
    sessionId: string
    detailLevel: Exclude<RendererRuntimeContextLedgerRequest, { checkpointOnly: true }>['detailLevel']
    workspacePath?: string
  }) => unknown
  resolveRuntimeCheckpointLedger: (input: { sessionId: string }) => unknown
}

export function readMainRuntimeContextLedger(
  request: RendererRuntimeContextLedgerRequest,
  dependencies: RuntimeContextLedgerReadDependencies,
): RuntimeContextLedger | RuntimeCheckpointLedger {
  if ('checkpointOnly' in request) {
    const response = projectRuntimeCheckpointLedgerResponse(
      dependencies.resolveRuntimeCheckpointLedger({ sessionId: request.sessionId }),
      request.sessionId,
    )
    if (!response) throw new Error(RUNTIME_CONTEXT_LEDGER_INVALID_RESPONSE_ERROR_CODE)
    return response
  }

  const metadata = dependencies.getSessionMetadata(request.sessionId) ?? {}
  const workspaceBinding = dependencies.resolveHostBoundWorkspaceBinding(
    request.sessionId,
    undefined,
    metadata,
  )
  const response = projectRuntimeContextLedgerResponse(
    dependencies.resolveRuntimeContextLedger({
      sessionId: request.sessionId,
      detailLevel: request.detailLevel,
      ...(workspaceBinding ? { workspacePath: workspaceBinding.canonicalPath } : {}),
    }),
    request,
  )
  if (!response) throw new Error(RUNTIME_CONTEXT_LEDGER_INVALID_RESPONSE_ERROR_CODE)
  return response
}
