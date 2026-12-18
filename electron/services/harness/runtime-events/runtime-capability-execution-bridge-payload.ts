// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { validateProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import {
  mapRuntimeCapabilityExecutionToHarnessToolResult,
  projectRuntimeHarnessToolResult,
  resolveRuntimeCapabilityGuardRevisionContext,
} from '../runtime-control/runtime-capability-harness-adapter'
import type {
  RuntimeCapabilityRevisionRefInput,
} from '@shared/runtime/capabilities/runtimeCapabilityHarnessAdapter'
import type {
  RuntimeCapabilityExecutionBridgePayload,
} from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import { attachRuntimeIssueExplanationToCapabilityResult } from '../runtime-control/runtime-issue-explanation'
import { projectRuntimeCommandExecutionEventFacts } from '@shared/commands/runtimeCommandExecutionEventFacts'
import {
  buildRuntimeCommandInvocationDisplayCommand,
  normalizeRuntimeCommandInvocation,
} from '../../tools/runtime-command/runtime-command-invocation'
import { createRuntimeCapabilityExecutionEventDraft } from './runtime-event-draft-builder'
import { projectRuntimeEventDraft } from '@shared/runtime/runtimeEventEnvelope'

export interface RuntimeCapabilityExecutionBridgePayloadInput {
  request: RuntimeCapabilityExecutionRequest
  result: RuntimeCapabilityExecutionResult
  providerToolCallRef?: unknown
  revisionRef?: RuntimeCapabilityRevisionRefInput
  timestamp?: number | string | Date
}

export class RuntimeCapabilityExecutionProviderReferenceError extends Error {
  readonly code = 'runtime_capability_execution_provider_reference_invalid' as const

  constructor() {
    super('Runtime capability execution bridge received a malformed Provider tool-call reference.')
    this.name = 'RuntimeCapabilityExecutionProviderReferenceError'
  }
}

const DISPLAY_COMMAND_MAX_CHARS = 500
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeDisplayCommand(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return undefined
  }
  return normalized.length > DISPLAY_COMMAND_MAX_CHARS
    ? `${normalized.slice(0, DISPLAY_COMMAND_MAX_CHARS - 1)}…`
    : normalized
}

function buildDisplayInput(request: RuntimeCapabilityExecutionRequest): RuntimeCapabilityExecutionBridgePayload['display_input'] {
  if (request.capability.name !== 'run_command') {
    return undefined
  }
  // Provider Command text may legitimately contain PowerShell operators that
  // the legacy direct-command parser rejects. Prefer the exact public field;
  // retain the invocation fallback only for Host-internal argv calls.
  const directCommand = normalizeDisplayCommand(request.args?.command)
  if (directCommand) return { command: directCommand }
  const normalized = normalizeRuntimeCommandInvocation(request.args ?? {})
  const command = normalized.status === 'normalized'
    ? normalizeDisplayCommand(buildRuntimeCommandInvocationDisplayCommand(normalized.invocation))
    : undefined
  return command ? { command } : undefined
}

export function buildRuntimeCapabilityExecutionBridgePayload(
  input: RuntimeCapabilityExecutionBridgePayloadInput,
): RuntimeCapabilityExecutionBridgePayload {
  const explainedResult = attachRuntimeIssueExplanationToCapabilityResult(input.result)
  const timestamp = input.timestamp ?? Date.now()
  const revisionRef = resolveRuntimeCapabilityGuardRevisionContext(input.request, {
    revisionRef: input.revisionRef,
  })
  const harnessResult = mapRuntimeCapabilityExecutionToHarnessToolResult({
    request: input.request,
    result: explainedResult,
    revisionRef,
  })
  const commandExecution = projectRuntimeCommandExecutionEventFacts({
    capabilityName: explainedResult.capabilityName,
    output: explainedResult.output,
  })
  const runtimeEventDraft = createRuntimeCapabilityExecutionEventDraft({
    request: input.request,
    toolResult: harnessResult,
    commandExecution,
    ...(explainedResult.approvalEvidence
      ? { approvalEvidence: explainedResult.approvalEvidence }
      : {}),
    revisionRef,
    timestamp,
  })
  const providerReferenceValidation = validateProviderToolCallReference(
    input.providerToolCallRef,
    {
      fieldPresent: Object.prototype.hasOwnProperty.call(input, 'providerToolCallRef'),
    },
  )
  if (providerReferenceValidation.status === 'invalid') {
    throw new RuntimeCapabilityExecutionProviderReferenceError()
  }
  const providerToolCallRef = providerReferenceValidation.status === 'valid'
    ? providerReferenceValidation.reference
    : undefined

  return {
    type: 'runtime_capability_execution',
    sessionId: input.request.sessionId,
    capability_id: input.request.capability.id,
    capability_name: input.request.capability.name,
    capability_kind: input.request.capability.kind,
    status: explainedResult.status,
    ok: explainedResult.ok,
    duration_ms: explainedResult.durationMs,
    error: explainedResult.error,
    audit_events: explainedResult.auditEvents,
    output: explainedResult.output,
    dispatch: explainedResult.dispatch,
    recovery_policy: explainedResult.recoveryPolicy,
    issue_explanation: explainedResult.issueExplanation,
    approval_evidence: explainedResult.approvalEvidence,
    harness_tool_result: projectRuntimeHarnessToolResult(harnessResult),
    runtime_event_draft: projectRuntimeEventDraft(runtimeEventDraft),
    risk: input.request.capability.risk,
    source_ref: input.request.capability.sourceRef,
    arg_keys: Object.keys(input.request.args ?? {}).sort(),
    display_input: buildDisplayInput(input.request),
    input_refs: buildRuntimeCapabilityInputRefs(input.request),
    ...(providerToolCallRef ? { provider_tool_call_ref: providerToolCallRef } : {}),
    timestamp,
  }
}

function buildRuntimeCapabilityInputRefs(request: RuntimeCapabilityExecutionRequest) {
  const refs: Array<{ kind: 'tool' | 'mcp-server'; id: string; label?: string }> = []
  if (request.capability.kind === 'mcp.tool') {
    refs.push({
      kind: 'mcp-server',
      id: request.capability.sourceRef.id,
      label: request.capability.sourceRef.name,
    })
  }
  if (typeof request.args?.path === 'string' && request.args.path.trim()) {
    refs.push({
      kind: 'tool',
      id: `${request.capability.name}:path`,
      label: request.args.path.trim(),
    })
  }
  return refs
}
