// SPDX-License-Identifier: MPL-2.0
import { notifyBrowserUserWait } from '../../browser/browser-workbench-service'
import { notifyComputerUseUserWait } from '../../computer-use/computer-use-service'
import { createHash } from 'node:crypto'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import { normalizeRuntimeTodoUpdateToolInput } from '@shared/runtime/runtimeTodos'
import {
  answeredQuestionCount,
  buildClarificationRequestFromToolArgs,
  buildClarificationResult,
  CLARIFICATION_TOOL_NAME,
  type ClarificationRequest,
  type ClarificationResult,
} from '@shared/tools/clarification'
import type { HbsHarnessToolExecutionPort, HbsHarnessToolHostOutcome } from './tool-resolver'
import {
  type AdmittedRuntimeTool,
  type WorkspaceRuntimeToolSnapshot,
  currentAuthorityFailure,
} from './workspace-tool-admission'
import {
  isToolReasonCode,
  cancelledOutcome,
  failedOutcome,
  postExecutionUnknownOutcome,
  isRecord,
  projectRuntimeExecutionOutcome,
  recordRuntimeExecution,
} from './workspace-tool-outcomes'

function createHostRuntimeExecutionRequest(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  args: Readonly<Record<string, unknown>>,
): RuntimeCapabilityExecutionRequest {
  return Object.freeze({
    capability: tool.capability,
    args,
    sessionId: snapshot.sessionId,
    backendType: 'native_agent',
    ...(snapshot.model ? { model: snapshot.model } : {}),
    ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
    workspacePath: snapshot.workspacePath,
    emitTrace: true,
  })
}

function clarificationRequestId(invocationId: string): string {
  return `hbs-core-clarify-${createHash('sha256').update(invocationId).digest('hex')}`
}

function normalizeClarificationResult(
  request: Readonly<ClarificationRequest>,
  value: unknown,
): ClarificationResult | null {
  if (
    !isRecord(value)
    || value.id !== request.id
    || (
      value.status !== 'submitted'
      && value.status !== 'skipped'
      && value.status !== 'dismissed'
      && value.status !== 'unavailable'
    )
    || !isRecord(value.answers)
    || !Number.isSafeInteger(value.decidedAt)
    || Number(value.decidedAt) < 0
  ) return null
  const answers: Record<string, { optionIds?: string[]; otherText?: string }> = {}
  for (const question of request.questions) {
    const raw = value.answers[question.key]
    if (raw === undefined) continue
    if (!isRecord(raw)) return null
    if (
      raw.optionIds !== undefined
      && (!Array.isArray(raw.optionIds) || raw.optionIds.some((id) => typeof id !== 'string'))
    ) return null
    if (raw.otherText !== undefined && typeof raw.otherText !== 'string') return null
    answers[question.key] = {
      ...(raw.optionIds === undefined ? {} : { optionIds: [...raw.optionIds] }),
      ...(raw.otherText === undefined ? {} : { otherText: raw.otherText }),
    }
  }
  return buildClarificationResult({
    request,
    status: value.status,
    answers,
    now: Number(value.decidedAt),
  })
}

function clarificationExecutionResult(input: Readonly<{
  request: RuntimeCapabilityExecutionRequest
  startedAt: Date
  completedAt: Date
  clarificationRequest: ClarificationRequest
  clarification: ClarificationResult
}>): RuntimeCapabilityExecutionResult {
  const startedAt = input.startedAt.toISOString()
  const completedAt = input.completedAt.toISOString()
  return Object.freeze({
    ok: true,
    status: 'completed' as const,
    capabilityId: input.request.capability.id,
    capabilityName: input.request.capability.name,
    startedAt,
    completedAt,
    durationMs: Math.max(0, input.completedAt.getTime() - input.startedAt.getTime()),
    output: Object.freeze({
      ok: true,
      toolName: CLARIFICATION_TOOL_NAME,
      data: Object.freeze({
        status: input.clarification.status,
        projection: input.clarification.projection,
        questionCount: input.clarificationRequest.questions.length,
        answeredCount: answeredQuestionCount({
          request: input.clarificationRequest,
          result: input.clarification,
        }),
        ...(input.clarification.answers ? { answers: input.clarification.answers } : {}),
      }),
    }),
    auditEvents: [Object.freeze({
      id: `cap-event-${input.completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(input.clarificationRequest.id).digest('hex').slice(0, 8)}`,
      capabilityId: input.request.capability.id,
      capabilityName: input.request.capability.name,
      phase: 'tool.completed' as const,
      timestamp: completedAt,
      severity: 'info' as const,
      reason: `Clarification ${input.clarification.status}.`,
    })],
  })
}

export async function executeClarificationRuntimeTool(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  signal: AbortSignal,
): Promise<HbsHarnessToolHostOutcome> {
  const runtimeRequest = createHostRuntimeExecutionRequest(snapshot, tool, request.arguments)
  const startedAt = new Date()
  const requestId = clarificationRequestId(request.invocationId)
  const built = buildClarificationRequestFromToolArgs(
    requestId,
    request.arguments,
    'clarify',
  )
  if (!built.ok) return failedOutcome(`hbs_workspace_runtime_clarification_${built.reason}`)
  const clarificationRequest: ClarificationRequest = { ...built.request, ...(request.async ? { async: true } : {}) }
  let clarification = buildClarificationResult({
    request: clarificationRequest,
    status: 'unavailable',
  })
  if (snapshot.clarificationRequestHandler) {
    const answer = async () => {
      notifyComputerUseUserWait(snapshot.sessionId, true)
      notifyBrowserUserWait(snapshot.sessionId, true)
      try {
        return await snapshot.clarificationRequestHandler!(clarificationRequest, { signal })
      } finally {
        notifyBrowserUserWait(snapshot.sessionId, false)
        notifyComputerUseUserWait(snapshot.sessionId, false)
      }
    }
    request.reportTargetState?.('not_started')
    const rawResult = request.waitForUser ? await request.waitForUser(answer) : await answer()
    const authorityFailure = currentAuthorityFailure(snapshot, signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    const normalized = normalizeClarificationResult(built.request, rawResult)
    if (!normalized) {
      return failedOutcome('hbs_workspace_runtime_clarification_result_invalid')
    }
    clarification = normalized
  }
  const execution = Object.freeze({
    request: runtimeRequest,
    result: clarificationExecutionResult({
      request: runtimeRequest,
      startedAt,
      completedAt: new Date(),
      clarificationRequest,
      clarification,
    }),
  })
  recordRuntimeExecution(snapshot, execution)
  return projectRuntimeExecutionOutcome(tool, request, execution)
}

export async function executeRuntimeTodoTool(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  signal: AbortSignal,
): Promise<HbsHarnessToolHostOutcome> {
  const runtimeRequest = createHostRuntimeExecutionRequest(snapshot, tool, request.arguments)
  const startedAt = new Date()
  const result = await snapshot.updateRuntimeTodos({
    sessionId: snapshot.sessionId,
    ...normalizeRuntimeTodoUpdateToolInput(TODO_WRITE_TOOL_NAME, request.arguments),
    source: 'native_agent_tool',
  })
  const completedAt = new Date()
  const ok = isRecord(result) && result.ok === true
  const failure = !ok && isRecord(result) ? result : undefined
  const reasonCode = isToolReasonCode(failure?.error) ? failure.error : undefined
  const executionResult: RuntimeCapabilityExecutionResult = {
    ok,
    status: ok ? 'completed' : 'failed',
    capabilityId: runtimeRequest.capability.id,
    capabilityName: runtimeRequest.capability.name,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
    output: {
      ok,
      toolName: TODO_WRITE_TOOL_NAME,
      ...(reasonCode ? { reasonCode } : {}),
      data: result,
    },
    ...(!ok ? { error: typeof failure?.message === 'string' ? failure.message : 'The HBS session todo mutation did not complete.' } : {}),
    auditEvents: [{
      id: `cap-event-${completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(request.invocationId).digest('hex').slice(0, 8)}`,
      capabilityId: runtimeRequest.capability.id,
      capabilityName: runtimeRequest.capability.name,
      phase: ok ? 'tool.completed' : 'tool.failed',
      timestamp: completedAt.toISOString(),
      severity: ok ? 'info' : 'warn',
      reason: ok
        ? 'HBS session todo mutation completed.'
        : 'HBS session todo mutation failed.',
    }],
  }
  const authorityFailureAfterMutation = currentAuthorityFailure(snapshot, signal)
  if (authorityFailureAfterMutation) {
    executionResult.auditEvents.push({
      id: `cap-event-${completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(`${request.invocationId}:authority`).digest('hex').slice(0, 8)}`,
      capabilityId: runtimeRequest.capability.id,
      capabilityName: runtimeRequest.capability.name,
      phase: 'tool.failed',
      timestamp: completedAt.toISOString(),
      severity: 'warn',
      reason: 'Runtime authority changed after the HBS todo mutation effect.',
      data: { reasonCode: authorityFailureAfterMutation },
    })
  }
  const execution = Object.freeze({ request: runtimeRequest, result: executionResult })
  recordRuntimeExecution(snapshot, execution)
  const authorityFailure = authorityFailureAfterMutation
    ?? currentAuthorityFailure(snapshot, signal)
  if (authorityFailure) {
    return postExecutionUnknownOutcome(
      'hbs_workspace_runtime_todo_authority_changed_after_mutation',
    )
  }
  return projectRuntimeExecutionOutcome(tool, request, execution)
}
