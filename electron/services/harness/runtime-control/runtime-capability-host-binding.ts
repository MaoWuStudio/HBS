// SPDX-License-Identifier: MPL-2.0
import { isCanonicalRuntimeJson } from './canonical-runtime-json'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import {
  projectHbsCommandApprovalEvidence,
  sameHbsCommandApprovalEvidence,
} from '@shared/permissions/commandApprovalEvidence'

const EXECUTION_RESULT_KEYS = new Set([
  'ok',
  'status',
  'capabilityId',
  'capabilityName',
  'startedAt',
  'completedAt',
  'durationMs',
  'output',
  'error',
  'recoveryPolicy',
  'issueExplanation',
  'destructiveActionCandidate',
  'runtimeDecision',
  'approvalEvidence',
  'dispatch',
  'auditEvents',
])
const EXECUTION_STATUSES = new Set([
  'completed',
  'blocked',
  'failed',
  'unsupported',
])
const AUDIT_EVENT_KEYS = new Set([
  'id',
  'capabilityId',
  'capabilityName',
  'phase',
  'timestamp',
  'severity',
  'reason',
  'data',
])
const AUDIT_PHASES = new Set([
  'requested',
  'gate.blocked',
  'tool.started',
  'tool.completed',
  'tool.failed',
])
const AUDIT_SEVERITIES = new Set(['info', 'warn', 'error'])
const DISPATCH_KEYS = new Set([
  'target',
  'handler',
  'command',
  'toolName',
  'serverId',
  'workspacePath',
])
const DISPATCH_TARGETS = new Set([
  'local-workspace',
  'runtime-host',
  'mcp-managed-runtime',
  'unsupported',
])
const RECOVERY_POLICY_KEYS = new Set([
  'version',
  'code',
  'kind',
  'scope',
  'severity',
  'retryable',
  'action',
  'title',
  'summary',
  'modelInstruction',
  'userMessage',
  'ui',
  'suggestedTools',
  'suggestedArgs',
  'suggestions',
  'destructive',
  'details',
])
const RECOVERY_UI_KEYS = new Set(['tone', 'title', 'summary', 'nextStep'])
const RECOVERY_SUGGESTED_TOOL_KEYS = new Set(['toolName', 'args'])
const ISSUE_EXPLANATION_KEYS = new Set([
  'schemaVersion',
  'source',
  'issueKey',
  'severity',
  'title',
  'message',
  'suggestedActions',
  'canRetry',
  'needsUserDecision',
  'needsWait',
  'debugRefs',
])
const ISSUE_ACTION_KEYS = new Set(['kind', 'label'])
const DESTRUCTIVE_CANDIDATE_KEYS = new Set([
  'schemaVersion',
  'candidateRef',
  'actionKind',
  'risk',
  'reversibility',
  'freshness',
  'targetKind',
  'targetPresent',
  'targetHash',
  'targetRefPresent',
  'targetRefHash',
  'destinationPresent',
  'destinationHash',
  'destinationRefPresent',
  'destinationRefHash',
  'includedTargetCount',
  'excludedTargetCount',
  'evidence',
])
const DESTRUCTIVE_EVIDENCE_KEYS = new Set([
  'source',
  'summaryPresent',
  'summaryHash',
  'sizeBytes',
  'mtimeMs',
  'observedAt',
])
const RUNTIME_DECISION_KEYS = new Set(['toolName', 'outcome', 'reasonCode', 'reason'])
const RECOVERY_KINDS = new Set([
  'file_not_found',
  'file_window_required',
  'workspace_file_observation_required',
  'text_match_not_found',
  'text_multiple_matches',
  'text_no_change',
  'workspace_save_conflict',
  'stale_write_state',
  'command_failed',
  'command_interactive_stall',
  'command_timeout',
  'command_output_limit',
  'encoding_corruption',
  'context_overflow',
  'checkpoint_stale',
  'checkpoint_conflict',
  'model_unavailable',
  'model_configuration_invalid',
  'provider_auth_required',
  'provider_rate_limited',
  'provider_quota_exceeded',
  'provider_content_blocked',
  'provider_network_unstable',
  'provider_error',
  'tool_precondition_failed',
  'vcr_replay_mismatch',
  'workbench_projection_unavailable',
  'unknown',
])
const RECOVERY_SCOPES = new Set(['filesystem', 'command', 'context', 'model', 'tool', 'vcr', 'runtime'])
const RECOVERY_SEVERITIES = new Set(['info', 'warning', 'error', 'blocked'])
const RECOVERY_UI_TONES = new Set(['info', 'warning', 'error'])
const ISSUE_SEVERITIES = new Set(['info', 'waiting', 'needs_user', 'blocked', 'failed'])
const ISSUE_ACTION_KINDS = new Set([
  'wait',
  'retry',
  'refresh',
  'switch_mode',
  'check_tool_settings',
  'open_debug_details',
  'stop_task',
  'review_changes',
  'run_tests',
])

export function runtimeCapabilityIdentityMatches(
  host: unknown,
  candidate: unknown,
): boolean {
  try {
    if (!isRecord(host) || !isRecord(candidate)) return false
    const hostSourceRef = readOwnEnumerableDataProperty(host, 'sourceRef')
    const candidateSourceRef = readOwnEnumerableDataProperty(candidate, 'sourceRef')
    if (!isRecord(hostSourceRef) || !isRecord(candidateSourceRef)) return false
    const identityFields = [
      readOwnEnumerableDataProperty(host, 'id'),
      readOwnEnumerableDataProperty(host, 'name'),
      readOwnEnumerableDataProperty(host, 'kind'),
      readOwnEnumerableDataProperty(hostSourceRef, 'kind'),
      readOwnEnumerableDataProperty(hostSourceRef, 'id'),
      readOwnEnumerableDataProperty(candidate, 'id'),
      readOwnEnumerableDataProperty(candidate, 'name'),
      readOwnEnumerableDataProperty(candidate, 'kind'),
      readOwnEnumerableDataProperty(candidateSourceRef, 'kind'),
      readOwnEnumerableDataProperty(candidateSourceRef, 'id'),
    ]
    if (identityFields.some((value) => typeof value !== 'string' || !value.trim())) {
      return false
    }
    return identityFields[0] === identityFields[5]
      && identityFields[1] === identityFields[6]
      && identityFields[2] === identityFields[7]
      && identityFields[3] === identityFields[8]
      && identityFields[4] === identityFields[9]
  } catch {
    return false
  }
}

export function bindRuntimeCapabilityExecutionRequestToHost(
  request: unknown,
  hostEntries: unknown,
): RuntimeCapabilityExecutionRequest | null {
  try {
    if (!isRecord(request) || !Array.isArray(hostEntries) || !isCanonicalRuntimeJson(request)) {
      return null
    }
    const candidateCapability = readOwnEnumerableDataProperty(request, 'capability')
    if (!isRecord(candidateCapability)) return null
    const hostCapability = hostEntries.find((entry) => (
      runtimeCapabilityIdentityMatches(entry, candidateCapability)
    )) as RuntimeCapabilityEntry | undefined
    if (!hostCapability) return null
    const safeRequest = copyEnumerableDataRecord(request)
    if (!safeRequest) return null
    delete safeRequest.executionContext
    safeRequest.capability = hostCapability
    return safeRequest as unknown as RuntimeCapabilityExecutionRequest
  } catch {
    return null
  }
}

export function bindRuntimeCapabilityExecutionToHost(input: {
  request: unknown
  result: unknown
  hostEntries: unknown
  currentSessionId: unknown
}): {
  request: RuntimeCapabilityExecutionRequest
  result: RuntimeCapabilityExecutionResult
} | null {
  try {
    if (!isNonEmptyString(input.currentSessionId)) {
      return null
    }
    const request = bindRuntimeCapabilityExecutionRequestToHost(input.request, input.hostEntries)
    if (!request || !isNonEmptyString(request.sessionId) || request.sessionId !== input.currentSessionId) {
      return null
    }
    if (!isCanonicalRuntimeJson(request)) {
      return null
    }
    if (!isStrictRuntimeCapabilityExecutionResult(input.result, request.capability)) {
      return null
    }
    return {
      request,
      result: input.result,
    }
  } catch {
    return null
  }
}

export function isStrictRuntimeCapabilityExecutionResult(
  value: unknown,
  capability: Pick<RuntimeCapabilityEntry, 'id' | 'name'>,
): value is RuntimeCapabilityExecutionResult {
  try {
    return isStrictRuntimeCapabilityExecutionResultInternal(value, capability)
  } catch {
    return false
  }
}

function isStrictRuntimeCapabilityExecutionResultInternal(
  value: unknown,
  capability: Pick<RuntimeCapabilityEntry, 'id' | 'name'>,
): value is RuntimeCapabilityExecutionResult {
  if (!isRecord(value) || !isCanonicalRuntimeJson(value) || !hasOnlyKeys(value, EXECUTION_RESULT_KEYS)) return false
  if (
    typeof value.ok !== 'boolean'
    || !isEnumString(value.status, EXECUTION_STATUSES)
    || value.capabilityId !== capability.id
    || value.capabilityName !== capability.name
    || !isIsoTimestamp(value.startedAt)
    || !isIsoTimestamp(value.completedAt)
    || !Number.isSafeInteger(value.durationMs)
    || (value.durationMs as number) < 0
    || !Array.isArray(value.auditEvents)
    || value.auditEvents.length === 0
  ) {
    return false
  }
  if (value.ok !== (value.status === 'completed')) {
    return false
  }
  if (!value.auditEvents.every((event) => isStrictAuditEvent(event, capability))) {
    return false
  }
  const expectedTerminalPhase = terminalAuditPhaseForStatus(value.status as string)
  const terminalAuditEvent = value.auditEvents[value.auditEvents.length - 1] as Record<string, unknown>
  if (terminalAuditEvent.phase !== expectedTerminalPhase) {
    return false
  }
  if (hasOwn(value, 'error') && typeof value.error !== 'string') {
    return false
  }
  if (hasOwn(value, 'dispatch') && !isStrictDispatch(value.dispatch)) {
    return false
  }
  if (hasOwn(value, 'recoveryPolicy') && !isStrictRecoveryPolicy(value.recoveryPolicy)) {
    return false
  }
  if (hasOwn(value, 'issueExplanation') && !isStrictIssueExplanation(value.issueExplanation)) {
    return false
  }
  if (
    hasOwn(value, 'destructiveActionCandidate')
    && !isStrictDestructiveCandidate(value.destructiveActionCandidate)
  ) {
    return false
  }
  if (hasOwn(value, 'runtimeDecision') && !isStrictRuntimeDecision(value.runtimeDecision)) {
    return false
  }
  const output = isRecord(value.output) ? value.output : null
  const outputData = output && isRecord(output.data) ? output.data : null
  const outputHasApprovalEvidence = Boolean(
    outputData && hasOwn(outputData, 'approvalEvidence'),
  )
  if (hasOwn(value, 'approvalEvidence')) {
    const approvalEvidence = projectHbsCommandApprovalEvidence(value.approvalEvidence)
    if (
      !approvalEvidence
      || capability.name !== 'run_command'
      || output?.toolName !== 'run_command'
      || !outputHasApprovalEvidence
      || !sameHbsCommandApprovalEvidence(
        approvalEvidence,
        outputData!.approvalEvidence,
      )
    ) return false
  } else if (outputHasApprovalEvidence) {
    return false
  }
  return true
}

function isStrictAuditEvent(
  value: unknown,
  capability: Pick<RuntimeCapabilityEntry, 'id' | 'name'>,
): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, AUDIT_EVENT_KEYS)) {
    return false
  }
  if (
    !isNonEmptyString(value.id)
    || value.capabilityId !== capability.id
    || value.capabilityName !== capability.name
    || !isEnumString(value.phase, AUDIT_PHASES)
    || !isIsoTimestamp(value.timestamp)
    || !isEnumString(value.severity, AUDIT_SEVERITIES)
  ) {
    return false
  }
  if (hasOwn(value, 'reason') && typeof value.reason !== 'string') {
    return false
  }
  if (hasOwn(value, 'data') && !isRecord(value.data)) {
    return false
  }
  return true
}

function isStrictDispatch(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, DISPATCH_KEYS)) {
    return false
  }
  if (!isEnumString(value.target, DISPATCH_TARGETS) || !isNonEmptyString(value.handler)) {
    return false
  }
  return ['command', 'toolName', 'serverId', 'workspacePath'].every((key) => (
    !hasOwn(value, key) || typeof value[key] === 'string'
  ))
}

function isStrictRecoveryPolicy(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, RECOVERY_POLICY_KEYS)) {
    return false
  }
  const ui = value.ui
  if (
    value.version !== 1
    || !['code', 'action', 'title', 'summary', 'modelInstruction', 'userMessage'].every((key) => isNonEmptyString(value[key]))
    || !isEnumString(value.kind, RECOVERY_KINDS)
    || !isEnumString(value.scope, RECOVERY_SCOPES)
    || !isEnumString(value.severity, RECOVERY_SEVERITIES)
    || typeof value.retryable !== 'boolean'
    || !isRecord(ui)
    || !hasOnlyKeys(ui, RECOVERY_UI_KEYS)
    || !isEnumString(ui.tone, RECOVERY_UI_TONES)
    || !['title', 'summary'].every((key) => isNonEmptyString(ui[key]))
    || (hasOwn(ui, 'nextStep') && typeof ui.nextStep !== 'string')
  ) {
    return false
  }
  if (
    hasOwn(value, 'suggestedTools')
    && (
      !Array.isArray(value.suggestedTools)
      || !value.suggestedTools.every((tool) => (
        isRecord(tool)
        && hasOnlyKeys(tool, RECOVERY_SUGGESTED_TOOL_KEYS)
        && isNonEmptyString(tool.toolName)
        && isRecord(tool.args)
      ))
    )
  ) {
    return false
  }
  if (hasOwn(value, 'suggestedArgs') && !isRecord(value.suggestedArgs)) return false
  if (hasOwn(value, 'details') && !isRecord(value.details)) return false
  if (hasOwn(value, 'suggestions') && !isStringArray(value.suggestions)) return false
  if (hasOwn(value, 'destructive') && typeof value.destructive !== 'boolean') return false
  return true
}

function isStrictIssueExplanation(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, ISSUE_EXPLANATION_KEYS)) {
    return false
  }
  return value.schemaVersion === '2026-06-08.runtime-issue-explanation.v0'
    && value.source === 'runtime-issue-explanation'
    && ['issueKey', 'title', 'message'].every((key) => isNonEmptyString(value[key]))
    && isEnumString(value.severity, ISSUE_SEVERITIES)
    && Array.isArray(value.suggestedActions)
    && value.suggestedActions.every((action) => (
      isRecord(action)
      && hasOnlyKeys(action, ISSUE_ACTION_KEYS)
      && isEnumString(action.kind, ISSUE_ACTION_KINDS)
      && isNonEmptyString(action.label)
    ))
    && typeof value.canRetry === 'boolean'
    && typeof value.needsUserDecision === 'boolean'
    && typeof value.needsWait === 'boolean'
    && isStringArray(value.debugRefs)
}

function isStrictDestructiveCandidate(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, DESTRUCTIVE_CANDIDATE_KEYS)) {
    return false
  }
  if (
    value.schemaVersion !== '2026-06-09.destructive-action-candidate-readback.v1'
    || !isNonEmptyString(value.candidateRef)
    || !isEnumString(value.freshness, new Set(['fresh', 'stale', 'not-evaluated']))
    || !Array.isArray(value.evidence)
  ) {
    return false
  }
  for (const key of ['actionKind', 'risk', 'reversibility', 'targetKind', 'targetHash', 'targetRefHash', 'destinationHash', 'destinationRefHash']) {
    if (hasOwn(value, key) && typeof value[key] !== 'string') return false
  }
  for (const key of ['targetPresent', 'targetRefPresent', 'destinationPresent', 'destinationRefPresent']) {
    if (hasOwn(value, key) && typeof value[key] !== 'boolean') return false
  }
  for (const key of ['includedTargetCount', 'excludedTargetCount']) {
    if (hasOwn(value, key) && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)) return false
  }
  return value.evidence.every((evidence) => {
    if (!isRecord(evidence) || !hasOnlyKeys(evidence, DESTRUCTIVE_EVIDENCE_KEYS)) return false
    for (const key of ['source', 'summaryHash', 'observedAt']) {
      if (hasOwn(evidence, key) && typeof evidence[key] !== 'string') return false
    }
    if (hasOwn(evidence, 'summaryPresent') && typeof evidence.summaryPresent !== 'boolean') return false
    for (const key of ['sizeBytes', 'mtimeMs']) {
      if (hasOwn(evidence, key) && (typeof evidence[key] !== 'number' || !Number.isFinite(evidence[key]))) return false
    }
    return true
  })
}

function isStrictRuntimeDecision(value: unknown): boolean {
  if (!isRecord(value) || !hasOnlyKeys(value, RUNTIME_DECISION_KEYS)) {
    return false
  }
  return value.toolName === 'run_command'
    && isEnumString(value.outcome, new Set(['blocked', 'unavailable']))
    && (!hasOwn(value, 'reasonCode') || typeof value.reasonCode === 'string')
    && (!hasOwn(value, 'reason') || typeof value.reason === 'string')
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}


function terminalAuditPhaseForStatus(status: string): string {
  switch (status) {
    case 'completed':
      return 'tool.completed'
    case 'failed':
    case 'unsupported':
      return 'tool.failed'
    case 'blocked':
    case 'denied':
      return 'gate.blocked'
    default:
      return ''
  }
}


const MISSING_DATA_PROPERTY = Symbol('missing-data-property')

function readOwnEnumerableDataProperty(
  value: Record<string, unknown>,
  key: string,
): unknown | typeof MISSING_DATA_PROPERTY {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && descriptor.enumerable && 'value' in descriptor
    ? descriptor.value
    : MISSING_DATA_PROPERTY
}

function copyEnumerableDataRecord(value: Record<string, unknown>): Record<string, unknown> | null {
  try {
    const copy: Record<string, unknown> = {}
    const keys = Reflect.ownKeys(value)
    if (keys.some((key) => typeof key !== 'string')) return null
    for (const key of keys as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      Object.defineProperty(copy, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return copy
  } catch {
    return null
  }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => {
    if (allowed.has(key)) return true
    const prop = readOwnEnumerableDataProperty(value, key)
    return prop === MISSING_DATA_PROPERTY || prop === undefined
  })
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  const prop = readOwnEnumerableDataProperty(value, key)
  return prop !== MISSING_DATA_PROPERTY && prop !== undefined
}

function isEnumString(value: unknown, allowed: ReadonlySet<string>): value is string {
  return typeof value === 'string' && allowed.has(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim())
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    return false
  }
  return Number.isFinite(Date.parse(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
