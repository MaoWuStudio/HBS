// SPDX-License-Identifier: MPL-2.0
import type { RuntimeToolSurfaceCompilerResult } from '../../tools/runtimeToolSurfaceCompiler'
import {
  TOOL_RESULT_TAXONOMY_STATUSES,
  assertNoUnsafeToolResultProjectionKeys,
  projectToolResultForModel,
  type ToolResultNextActionKind,
  type ToolResultTaxonomyProjection,
  type ToolResultTaxonomyProjectionInput,
  type ToolResultTaxonomyStatus,
} from '../tool-results/toolResultTaxonomy'
import type { RuntimeLongTaskContinuationSnapshot } from '../long-tasks/runtimeLongTaskContinuationSnapshot'
import {
  createToolSurfaceRoutingSnapshot,
  projectToolSurfaceRoutingTrace,
  type ToolSurfaceAllowedToolsSource,
  type ToolSurfaceRoutingReason,
  type ToolSurfaceRoutingSnapshot,
  type ToolSurfaceRoutingSnapshotInput,
  type ToolSurfaceRoutingTrace,
} from '../../tools/toolSurfaceRoutingSnapshot'

export const RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION = '2026-06-18.runtime-lifecycle-spine.v0' as const

const TOOL_RESULT_NEXT_ACTION_KINDS = [
  'answer',
  'ask_user',
  'observe',
  'create_candidate',
  'retry_different_args',
  'stop',
] as const satisfies readonly ToolResultNextActionKind[]

export type RuntimeLifecyclePhase =
  | 'beforeToolCall'
  | 'afterToolResult'
  | 'beforeResume'
  | 'onToolFailure'

export interface RuntimeLifecycleBeforeToolCallInput extends ToolSurfaceRoutingSnapshotInput {
  traceSource?: string
  tracePreviewLimit?: number
}

export interface RuntimeLifecycleBeforeToolCallDecision {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'beforeToolCall'
  source: string
  requestedAllowedToolsSource: ToolSurfaceAllowedToolsSource
  droppedRequestedAllowedTools: boolean
  reasons: ToolSurfaceRoutingReason[]
  routingSnapshot: ToolSurfaceRoutingSnapshot
  compiledSurface: RuntimeToolSurfaceCompilerResult
  effectiveAllowedTools: string[]
  visibleToolNames: string[]
  executableToolNames: string[]
  trace: ToolSurfaceRoutingTrace
}

export type RuntimeLifecycleBindingStatus =
  | 'not_applicable'
  | 'not_required'
  | 'pending'
  | 'bound'
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'unknown'

export interface RuntimeLifecyclePostToolBindingInput {
  status?: RuntimeLifecycleBindingStatus
  required?: boolean
  refs?: readonly string[]
  blockers?: readonly string[]
}

export interface RuntimeLifecycleQualityGateInput {
  status?: Exclude<RuntimeLifecycleBindingStatus, 'not_applicable' | 'bound'>
  required?: boolean
  checkRefs?: readonly string[]
  evidenceRefs?: readonly string[]
  blockers?: readonly string[]
}

export interface RuntimeLifecyclePostToolBindingTrace {
  status: RuntimeLifecycleBindingStatus
  required: boolean
  refCount: number
  refsPreview: string[]
  blockerCount: number
  blockersPreview: string[]
}

export interface RuntimeLifecycleQualityGateTrace {
  status: Exclude<RuntimeLifecycleBindingStatus, 'not_applicable' | 'bound'>
  required: boolean
  checkRefCount: number
  checkRefsPreview: string[]
  evidenceRefCount: number
  evidenceRefsPreview: string[]
  blockerCount: number
  blockersPreview: string[]
}

export interface RuntimeLifecycleAfterToolResultTrace {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'afterToolResult'
  source: string
  taxonomy: {
    ok: boolean
    status: ToolResultTaxonomyStatus
    source: ToolResultTaxonomyProjection['source']
    toolName?: string
    capabilityName?: string
    sourceStatus?: string
    executed?: boolean
    retryable?: boolean
    userActionRequired?: boolean
    reasonCode?: string
    reasonKind?: string
    nextActionKind: ToolResultNextActionKind
  }
  readback: RuntimeLifecyclePostToolBindingTrace
  qualityGate: RuntimeLifecycleQualityGateTrace
  finalization: {
    canClaimCompleted: boolean
    reasonCodes: string[]
  }
}

export interface RuntimeLifecycleAfterToolResultInput {
  source?: string
  toolResult: ToolResultTaxonomyProjectionInput
  readback?: RuntimeLifecyclePostToolBindingInput
  qualityGate?: RuntimeLifecycleQualityGateInput
  tracePreviewLimit?: number
}

export interface RuntimeLifecycleAfterToolResultDecision {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'afterToolResult'
  source: string
  taxonomyProjection: ToolResultTaxonomyProjection
  readback: RuntimeLifecyclePostToolBindingTrace
  qualityGate: RuntimeLifecycleQualityGateTrace
  finalization: RuntimeLifecycleAfterToolResultTrace['finalization']
  trace: RuntimeLifecycleAfterToolResultTrace
}

export type RuntimeLifecycleBeforeResumeAction =
  | 'auto_continue'
  | 'refresh_state_required'
  | 'verification_required'
  | 'side_effect_review_required'
  | 'blocked_recovery_required'
  | 'manual_intervention_required'

export interface RuntimeLifecycleBeforeResumeTrace {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'beforeResume'
  source: string
  snapshot: {
    id: string
    reason: RuntimeLongTaskContinuationSnapshot['reason']
    taskState: RuntimeLongTaskContinuationSnapshot['taskState']
    verificationState: RuntimeLongTaskContinuationSnapshot['verificationState']
  }
  safety: RuntimeLongTaskContinuationSnapshot['safety']
  refs: {
    checkpointCount: number
    toolResultCount: number
    changedFileCount: number
    verificationCount: number
    blockedCount: number
    doNotRepeatSideEffectCount: number
    doNotRepeatSideEffectRefsPreview: string[]
  }
  nextSteps: {
    count: number
    preview: string[]
  }
  decision: {
    action: RuntimeLifecycleBeforeResumeAction
    canAutoContinue: boolean
    reasonCodes: string[]
    requiredActions: string[]
  }
}

export interface RuntimeLifecycleBeforeResumeInput {
  source?: string
  continuationSnapshot: RuntimeLongTaskContinuationSnapshot
  tracePreviewLimit?: number
}

export interface RuntimeLifecycleBeforeResumeDecision {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'beforeResume'
  source: string
  snapshotRef: string
  action: RuntimeLifecycleBeforeResumeAction
  canAutoContinue: boolean
  reasonCodes: string[]
  requiredActions: string[]
  trace: RuntimeLifecycleBeforeResumeTrace
}

export type RuntimeLifecycleToolFailureKind =
  | 'none'
  | 'blocked'
  | 'unavailable'
  | 'timeout'
  | 'failed_retryable'
  | 'failed_terminal'
  | 'requires_observation'
  | 'requires_input'
  | 'interrupted'
  | 'incomplete'

export type RuntimeLifecycleOnToolFailureAction =
  | 'none'
  | 'summarize_blocked'
  | 'summarize_unavailable'
  | 'summarize_timeout'
  | 'summarize_failure'
  | 'refresh_state'
  | 'ask_user'
  | 'retry_with_changed_conditions'

export interface RuntimeLifecycleOnToolFailureTrace {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'onToolFailure'
  source: string
  tool: {
    status: ToolResultTaxonomyStatus
    toolName?: string
    capabilityName?: string
    sourceStatus?: string
    reasonCode?: string
    reasonKind?: string
    nextActionKind: ToolResultNextActionKind
  }
  failure: {
    present: boolean
    kind: RuntimeLifecycleToolFailureKind
    timeout: boolean
    retryable: boolean
    userActionRequired: boolean
  }
  decision: {
    action: RuntimeLifecycleOnToolFailureAction
    canRetryUnchanged: boolean
    canRetryWithChangedArgs: boolean
    mustSummarize: boolean
    reasonCodes: string[]
    requiredActions: string[]
    recoveryInstruction: string
  }
}

export interface RuntimeLifecycleOnToolFailureInput {
  source?: string
  afterToolResult: RuntimeLifecycleAfterToolResultTrace
  tracePreviewLimit?: number
}

export interface RuntimeLifecycleOnToolFailureDecision {
  schemaVersion: typeof RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION
  phase: 'onToolFailure'
  source: string
  failureKind: RuntimeLifecycleToolFailureKind
  action: RuntimeLifecycleOnToolFailureAction
  canRetryUnchanged: boolean
  canRetryWithChangedArgs: boolean
  mustSummarize: boolean
  reasonCodes: string[]
  requiredActions: string[]
  recoveryInstruction: string
  trace: RuntimeLifecycleOnToolFailureTrace
}

export function createRuntimeLifecycleBeforeToolCallDecision(
  input: RuntimeLifecycleBeforeToolCallInput,
): RuntimeLifecycleBeforeToolCallDecision {
  const source = input.source ?? 'runtime-lifecycle-before-tool-call'
  const routingSnapshot = createToolSurfaceRoutingSnapshot({
    ...input,
    source,
  })
  const compiledSurface = routingSnapshot.compiledSurface
  return {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'beforeToolCall',
    source,
    requestedAllowedToolsSource: routingSnapshot.requestedAllowedToolsSource,
    droppedRequestedAllowedTools: routingSnapshot.droppedRequestedAllowedTools,
    reasons: routingSnapshot.reasons.map((reason) => ({ ...reason })),
    routingSnapshot,
    compiledSurface,
    effectiveAllowedTools: [...compiledSurface.allowedTools],
    visibleToolNames: [...compiledSurface.visibleToolNames],
    executableToolNames: [...compiledSurface.executableToolNames],
    trace: projectToolSurfaceRoutingTrace(routingSnapshot, {
      source: input.traceSource ?? source,
      compiledSurface,
      previewLimit: input.tracePreviewLimit,
    }),
  }
}

export function projectRuntimeLifecycleBeforeToolCallTrace(
  decision: RuntimeLifecycleBeforeToolCallDecision,
  options: {
    source?: string
    compiledSurface?: RuntimeToolSurfaceCompilerResult
    previewLimit?: number
  } = {},
): ToolSurfaceRoutingTrace {
  return projectToolSurfaceRoutingTrace(decision.routingSnapshot, {
    source: options.source ?? decision.source,
    compiledSurface: options.compiledSurface ?? decision.compiledSurface,
    previewLimit: options.previewLimit,
  })
}

export function createRuntimeLifecycleAfterToolResultDecision(
  input: RuntimeLifecycleAfterToolResultInput,
): RuntimeLifecycleAfterToolResultDecision {
  const source = input.source ?? 'runtime-lifecycle-after-tool-result'
  const taxonomyProjection = projectToolResultForModel(input.toolResult)
  assertNoUnsafeToolResultProjectionKeys(taxonomyProjection)
  const readback = normalizePostToolBinding(input.readback, input.tracePreviewLimit)
  const qualityGate = normalizeQualityGate(input.qualityGate, input.tracePreviewLimit)
  const finalization = resolvePostToolFinalizationReadiness(taxonomyProjection, readback, qualityGate)
  const trace: RuntimeLifecycleAfterToolResultTrace = {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'afterToolResult',
    source,
    taxonomy: {
      ok: taxonomyProjection.ok,
      status: taxonomyProjection.status,
      source: taxonomyProjection.source,
      toolName: taxonomyProjection.toolName,
      capabilityName: taxonomyProjection.capabilityName,
      sourceStatus: taxonomyProjection.sourceStatus,
      executed: taxonomyProjection.executed,
      retryable: taxonomyProjection.retryable,
      userActionRequired: taxonomyProjection.userActionRequired,
      reasonCode: taxonomyProjection.reason?.code,
      reasonKind: taxonomyProjection.reason?.kind,
      nextActionKind: taxonomyProjection.nextAction.kind,
    },
    readback,
    qualityGate,
    finalization,
  }
  assertNoUnsafeToolResultProjectionKeys(trace)
  return {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'afterToolResult',
    source,
    taxonomyProjection,
    readback,
    qualityGate,
    finalization,
    trace,
  }
}

export function createRuntimeLifecycleBeforeResumeDecision(
  input: RuntimeLifecycleBeforeResumeInput,
): RuntimeLifecycleBeforeResumeDecision {
  const source = input.source ?? 'runtime-lifecycle-before-resume'
  const snapshot = input.continuationSnapshot
  const reasonCodes = resolveBeforeResumeReasonCodes(snapshot)
  const action = selectBeforeResumeAction(snapshot, reasonCodes)
  const requiredActions = resolveBeforeResumeRequiredActions(reasonCodes)
  const canAutoContinue = action === 'auto_continue' && snapshot.safety.canAutoContinue === true
  const previewLimit = normalizePreviewLimit(input.tracePreviewLimit)
  const snapshotRef = sanitizeLifecycleTraceValue(snapshot.id, 'ref')
  const trace: RuntimeLifecycleBeforeResumeTrace = {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'beforeResume',
    source,
    snapshot: {
      id: snapshotRef,
      reason: snapshot.reason,
      taskState: snapshot.taskState,
      verificationState: snapshot.verificationState,
    },
    safety: {
      inputAccepted: snapshot.safety.inputAccepted,
      canAutoContinue: snapshot.safety.canAutoContinue,
      requiresReobserve: snapshot.safety.requiresReobserve,
      requiresVerification: snapshot.safety.requiresVerification,
      mustNotRepeatSideEffects: snapshot.safety.mustNotRepeatSideEffects,
    },
    refs: {
      checkpointCount: snapshot.refs.checkpointRefs.length,
      toolResultCount: snapshot.refs.toolResultRefs.length,
      changedFileCount: snapshot.refs.changedFileRefs.length,
      verificationCount: snapshot.refs.verificationRefs.length,
      blockedCount: snapshot.refs.blockedRefs.length,
      doNotRepeatSideEffectCount: snapshot.refs.doNotRepeatSideEffectRefs.length,
      doNotRepeatSideEffectRefsPreview: snapshot.refs.doNotRepeatSideEffectRefs
        .slice(0, previewLimit)
        .map((ref) => sanitizeLifecycleTraceValue(ref, 'ref')),
    },
    nextSteps: {
      count: snapshot.nextSteps.length,
      preview: snapshot.nextSteps
        .slice(0, previewLimit)
        .map((step) => sanitizeLifecycleTraceValue(step, 'message')),
    },
    decision: {
      action,
      canAutoContinue,
      reasonCodes,
      requiredActions,
    },
  }
  assertNoUnsafeToolResultProjectionKeys(trace)
  return {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'beforeResume',
    source,
    snapshotRef,
    action,
    canAutoContinue,
    reasonCodes,
    requiredActions,
    trace,
  }
}

export function createRuntimeLifecycleOnToolFailureDecision(
  input: RuntimeLifecycleOnToolFailureInput,
): RuntimeLifecycleOnToolFailureDecision {
  const source = input.source ?? 'runtime-lifecycle-on-tool-failure'
  const taxonomyStatus = normalizeToolResultTaxonomyStatus(input.afterToolResult.taxonomy.status)
  const nextActionKind = normalizeToolResultNextActionKind(input.afterToolResult.taxonomy.nextActionKind)
  const failureKind = classifyToolFailureKind(input.afterToolResult, taxonomyStatus)
  const action = selectOnToolFailureAction(failureKind)
  const canRetryUnchanged = false
  const canRetryWithChangedArgs = canRetryToolFailureWithChangedArgs(failureKind)
  const mustSummarize = failureKind !== 'none'
  const reasonCodes = resolveOnToolFailureReasonCodes(input.afterToolResult, failureKind, input.tracePreviewLimit)
  const requiredActions = resolveOnToolFailureRequiredActions(failureKind)
  const recoveryInstruction = recoveryInstructionForToolFailure(failureKind)
  const trace: RuntimeLifecycleOnToolFailureTrace = {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'onToolFailure',
    source,
    tool: {
      status: taxonomyStatus,
      toolName: safeLifecycleIdentifier(input.afterToolResult.taxonomy.toolName, { allowCommandWord: true }),
      capabilityName: safeLifecycleIdentifier(input.afterToolResult.taxonomy.capabilityName, { allowCommandWord: true }),
      sourceStatus: safeLifecycleIdentifier(input.afterToolResult.taxonomy.sourceStatus),
      reasonCode: input.afterToolResult.taxonomy.reasonCode
        ? safeReasonCode(input.afterToolResult.taxonomy.reasonCode)
        : undefined,
      reasonKind: safeLifecycleIdentifier(input.afterToolResult.taxonomy.reasonKind, { allowCommandWord: true }),
      nextActionKind,
    },
    failure: {
      present: failureKind !== 'none',
      kind: failureKind,
      timeout: failureKind === 'timeout',
      retryable: canRetryWithChangedArgs,
      userActionRequired: input.afterToolResult.taxonomy.userActionRequired === true,
    },
    decision: {
      action,
      canRetryUnchanged,
      canRetryWithChangedArgs,
      mustSummarize,
      reasonCodes,
      requiredActions,
      recoveryInstruction,
    },
  }
  assertNoUnsafeToolResultProjectionKeys(trace)
  return {
    schemaVersion: RUNTIME_LIFECYCLE_SPINE_SCHEMA_VERSION,
    phase: 'onToolFailure',
    source,
    failureKind,
    action,
    canRetryUnchanged,
    canRetryWithChangedArgs,
    mustSummarize,
    reasonCodes,
    requiredActions,
    recoveryInstruction,
    trace,
  }
}

function normalizePostToolBinding(
  input: RuntimeLifecyclePostToolBindingInput | undefined,
  previewLimitInput: number | undefined,
): RuntimeLifecyclePostToolBindingTrace {
  const previewLimit = normalizePreviewLimit(previewLimitInput)
  const refs = uniqueNonEmptyStrings(input?.refs ?? [])
  const blockers = uniqueNonEmptyStrings(input?.blockers ?? [])
  return {
    status: input?.status ?? 'not_applicable',
    required: input?.required === true,
    refCount: refs.length,
    refsPreview: refs.slice(0, previewLimit).map((ref) => sanitizeLifecycleTraceValue(ref, 'ref')),
    blockerCount: blockers.length,
    blockersPreview: blockers.slice(0, previewLimit).map((blocker) => sanitizeLifecycleTraceValue(blocker, 'message')),
  }
}

function normalizeQualityGate(
  input: RuntimeLifecycleQualityGateInput | undefined,
  previewLimitInput: number | undefined,
): RuntimeLifecycleQualityGateTrace {
  const previewLimit = normalizePreviewLimit(previewLimitInput)
  const checkRefs = uniqueNonEmptyStrings(input?.checkRefs ?? [])
  const evidenceRefs = uniqueNonEmptyStrings(input?.evidenceRefs ?? [])
  const blockers = uniqueNonEmptyStrings(input?.blockers ?? [])
  return {
    status: input?.status ?? 'unknown',
    required: input?.required === true,
    checkRefCount: checkRefs.length,
    checkRefsPreview: checkRefs.slice(0, previewLimit).map((ref) => sanitizeLifecycleTraceValue(ref, 'ref')),
    evidenceRefCount: evidenceRefs.length,
    evidenceRefsPreview: evidenceRefs.slice(0, previewLimit).map((ref) => sanitizeLifecycleTraceValue(ref, 'ref')),
    blockerCount: blockers.length,
    blockersPreview: blockers.slice(0, previewLimit).map((blocker) => sanitizeLifecycleTraceValue(blocker, 'message')),
  }
}

function resolvePostToolFinalizationReadiness(
  taxonomyProjection: ToolResultTaxonomyProjection,
  readback: RuntimeLifecyclePostToolBindingTrace,
  qualityGate: RuntimeLifecycleQualityGateTrace,
): RuntimeLifecycleAfterToolResultTrace['finalization'] {
  const reasonCodes: string[] = []
  if (taxonomyProjection.status !== 'completed') {
    reasonCodes.push('TOOL_RESULT_NOT_COMPLETED')
  }
  if (readback.required && !isSatisfiedPostToolBindingStatus(readback.status)) {
    reasonCodes.push('READBACK_NOT_BOUND')
  }
  if (qualityGate.required && !isSatisfiedQualityGateStatus(qualityGate.status)) {
    reasonCodes.push('QUALITY_GATE_NOT_PASSED')
  }
  return {
    canClaimCompleted: reasonCodes.length === 0,
    reasonCodes,
  }
}

function isSatisfiedPostToolBindingStatus(status: RuntimeLifecycleBindingStatus): boolean {
  return status === 'not_required' || status === 'bound' || status === 'passed'
}

function isSatisfiedQualityGateStatus(
  status: RuntimeLifecycleQualityGateTrace['status'],
): boolean {
  return status === 'not_required' || status === 'passed'
}

function resolveBeforeResumeReasonCodes(
  snapshot: RuntimeLongTaskContinuationSnapshot,
): string[] {
  const reasonCodes: string[] = []
  if (!snapshot.safety.inputAccepted) {
    reasonCodes.push('RESUME_SNAPSHOT_INPUT_REJECTED')
  }
  if (snapshot.taskState === 'blocked') {
    reasonCodes.push('RESUME_TASK_BLOCKED')
  }
  if (snapshot.verificationState === 'failed') {
    reasonCodes.push('RESUME_VERIFICATION_FAILED')
  }
  if (snapshot.verificationState === 'blocked') {
    reasonCodes.push('RESUME_VERIFICATION_BLOCKED')
  }
  if (snapshot.refs.blockedRefs.length > 0) {
    reasonCodes.push('RESUME_BLOCKED_REFS_PRESENT')
  }
  if (snapshot.safety.requiresReobserve) {
    reasonCodes.push('RESUME_REOBSERVE_REQUIRED')
  }
  if (snapshot.safety.requiresVerification) {
    reasonCodes.push('RESUME_VERIFICATION_REQUIRED')
  }
  if (snapshot.safety.mustNotRepeatSideEffects) {
    reasonCodes.push('RESUME_DO_NOT_REPEAT_SIDE_EFFECTS')
  }
  if (!snapshot.safety.canAutoContinue) {
    reasonCodes.push('RESUME_AUTO_CONTINUE_NOT_ALLOWED')
  }
  return [...new Set(reasonCodes)]
}

function selectBeforeResumeAction(
  snapshot: RuntimeLongTaskContinuationSnapshot,
  reasonCodes: readonly string[],
): RuntimeLifecycleBeforeResumeAction {
  if (reasonCodes.includes('RESUME_SNAPSHOT_INPUT_REJECTED')) {
    return 'manual_intervention_required'
  }
  if (
    reasonCodes.includes('RESUME_TASK_BLOCKED')
    || reasonCodes.includes('RESUME_VERIFICATION_FAILED')
    || reasonCodes.includes('RESUME_VERIFICATION_BLOCKED')
    || reasonCodes.includes('RESUME_BLOCKED_REFS_PRESENT')
  ) {
    return 'blocked_recovery_required'
  }
  if (reasonCodes.includes('RESUME_REOBSERVE_REQUIRED')) {
    return 'refresh_state_required'
  }
  if (reasonCodes.includes('RESUME_VERIFICATION_REQUIRED')) {
    return 'verification_required'
  }
  if (reasonCodes.includes('RESUME_DO_NOT_REPEAT_SIDE_EFFECTS')) {
    return 'side_effect_review_required'
  }
  return snapshot.safety.canAutoContinue ? 'auto_continue' : 'manual_intervention_required'
}

function resolveBeforeResumeRequiredActions(reasonCodes: readonly string[]): string[] {
  const actions: string[] = []
  if (reasonCodes.includes('RESUME_SNAPSHOT_INPUT_REJECTED')) {
    actions.push('resume.must_rebuild_snapshot_from_safe_state')
  }
  if (reasonCodes.includes('RESUME_REOBSERVE_REQUIRED')) {
    actions.push('resume.must_refresh_current_state')
  }
  if (reasonCodes.includes('RESUME_VERIFICATION_REQUIRED')) {
    actions.push('resume.must_verify_before_completion')
  }
  if (reasonCodes.includes('RESUME_DO_NOT_REPEAT_SIDE_EFFECTS')) {
    actions.push('resume.must_not_repeat_side_effects')
  }
  if (
    reasonCodes.includes('RESUME_TASK_BLOCKED')
    || reasonCodes.includes('RESUME_VERIFICATION_FAILED')
    || reasonCodes.includes('RESUME_VERIFICATION_BLOCKED')
    || reasonCodes.includes('RESUME_BLOCKED_REFS_PRESENT')
  ) {
    actions.push('resume.must_summarize_blocked_state')
  }
  if (reasonCodes.includes('RESUME_AUTO_CONTINUE_NOT_ALLOWED') && actions.length === 0) {
    actions.push('resume.must_wait_for_user_or_fresh_context')
  }
  return [...new Set(actions)].sort()
}

function classifyToolFailureKind(
  trace: RuntimeLifecycleAfterToolResultTrace,
  normalizedStatus?: ToolResultTaxonomyStatus,
): RuntimeLifecycleToolFailureKind {
  const status = normalizedStatus ?? normalizeToolResultTaxonomyStatus(trace.taxonomy.status)
  if (status === 'completed') {
    return 'none'
  }
  if (isTimeoutToolFailure(trace)) {
    return 'timeout'
  }
  switch (status) {
    case 'blocked':
      return 'blocked'
    case 'unavailable':
      return 'unavailable'
    case 'failed_retryable':
      return 'failed_retryable'
    case 'failed_terminal':
      return 'failed_terminal'
    case 'requires_observation':
    case 'stale':
      return 'requires_observation'
    case 'requires_target':
    case 'requires_candidate':
      return 'requires_input'
    case 'interrupted':
      return 'interrupted'
    case 'partial':
      return 'incomplete'
  }
}

function normalizeToolResultTaxonomyStatus(value: unknown): ToolResultTaxonomyStatus {
  return typeof value === 'string' && (TOOL_RESULT_TAXONOMY_STATUSES as readonly string[]).includes(value)
    ? value as ToolResultTaxonomyStatus
    : 'failed_terminal'
}

function normalizeToolResultNextActionKind(value: unknown): ToolResultNextActionKind {
  return typeof value === 'string' && (TOOL_RESULT_NEXT_ACTION_KINDS as readonly string[]).includes(value)
    ? value as ToolResultNextActionKind
    : 'stop'
}

function isTimeoutToolFailure(trace: RuntimeLifecycleAfterToolResultTrace): boolean {
  const values = [
    trace.taxonomy.reasonCode,
    trace.taxonomy.reasonKind,
    trace.taxonomy.sourceStatus,
  ].map((value) => value?.toLowerCase() ?? '')
  return values.some((value) => value === 'timeout' || value === 'timed_out' || value.includes('timed_out'))
}

function selectOnToolFailureAction(
  failureKind: RuntimeLifecycleToolFailureKind,
): RuntimeLifecycleOnToolFailureAction {
  switch (failureKind) {
    case 'none':
      return 'none'
    case 'blocked':
      return 'summarize_blocked'
    case 'unavailable':
      return 'summarize_unavailable'
    case 'timeout':
      return 'summarize_timeout'
    case 'failed_retryable':
      return 'retry_with_changed_conditions'
    case 'failed_terminal':
      return 'summarize_failure'
    case 'requires_observation':
      return 'refresh_state'
    case 'requires_input':
    case 'interrupted':
    case 'incomplete':
      return 'ask_user'
  }
}

function canRetryToolFailureWithChangedArgs(failureKind: RuntimeLifecycleToolFailureKind): boolean {
  return failureKind === 'timeout'
    || failureKind === 'failed_retryable'
    || failureKind === 'requires_observation'
    || failureKind === 'requires_input'
}

function resolveOnToolFailureReasonCodes(
  trace: RuntimeLifecycleAfterToolResultTrace,
  failureKind: RuntimeLifecycleToolFailureKind,
  previewLimitInput: number | undefined,
): string[] {
  if (failureKind === 'none') {
    return []
  }
  const reasonCodes = [
    `TOOL_FAILURE_${failureKind.toUpperCase()}`,
    'TOOL_FAILURE_NO_UNCHANGED_RETRY',
  ]
  if (trace.taxonomy.reasonCode) {
    reasonCodes.push(safeReasonCode(trace.taxonomy.reasonCode))
  }
  return [...new Set(reasonCodes)].slice(0, normalizePreviewLimit(previewLimitInput))
}

function resolveOnToolFailureRequiredActions(
  failureKind: RuntimeLifecycleToolFailureKind,
): string[] {
  if (failureKind === 'none') {
    return []
  }
  const actions = [
    'tool_failure.must_summarize_result',
    'tool_failure.must_not_retry_unchanged',
  ]
  switch (failureKind) {
    case 'blocked':
      actions.push('tool_failure.must_explain_blocked_state')
      break
    case 'unavailable':
      actions.push('tool_failure.must_not_use_broader_fallback')
      break
    case 'timeout':
    case 'failed_retryable':
      actions.push('tool_failure.retry_requires_changed_conditions')
      break
    case 'failed_terminal':
      actions.push('tool_failure.must_stop_or_choose_recovery')
      break
    case 'requires_observation':
      actions.push('tool_failure.must_refresh_state_before_retry')
      break
    case 'requires_input':
      actions.push('tool_failure.must_collect_required_input')
      break
    case 'interrupted':
      actions.push('tool_failure.must_explain_interruption')
      break
    case 'incomplete':
      actions.push('tool_failure.must_explain_partial_or_incomplete_result')
      break
  }
  return [...new Set(actions)].sort()
}

function recoveryInstructionForToolFailure(
  failureKind: RuntimeLifecycleToolFailureKind,
): string {
  switch (failureKind) {
    case 'none':
      return 'No tool failure recovery is required.'
    case 'blocked':
      return 'Summarize the blocked state and do not retry the same call unless the blocking condition changes.'
    case 'unavailable':
      return 'State that the tool is unavailable and do not substitute a broader fallback surface.'
    case 'timeout':
      return 'Summarize the timeout and retry only with changed timeout or execution conditions.'
    case 'failed_retryable':
      return 'Summarize the failure and retry only with changed arguments or changed state.'
    case 'failed_terminal':
      return 'Summarize the terminal failure and stop unless the user chooses a different recovery path.'
    case 'requires_observation':
      return 'Refresh the current state before attempting a changed follow-up call.'
    case 'requires_input':
      return 'Ask for or derive the missing target or candidate before attempting a changed follow-up call.'
    case 'interrupted':
      return 'Summarize the interruption and wait for a safe resume or user direction.'
    case 'incomplete':
      return 'Summarize the incomplete result and explain what evidence is still missing.'
  }
}

function safeReasonCodeList(values: readonly string[]): string[] {
  return values.map(safeReasonCode)
}

function safeReasonCode(value: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 128 || isUnsafeReasonCodeValue(normalized)) {
    return 'redacted.reason_code'
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(normalized)) {
    return normalized
  }
  if (/^[a-z][a-z0-9_]*(?:[.:_-][a-z0-9_]+)*$/.test(normalized)) {
    return normalized
  }
  return 'redacted.reason_code'
}

function safeLifecycleIdentifier(
  value: string | undefined,
  _options: { allowCommandWord?: boolean } = {},
): string | undefined {
  const normalized = value?.trim()
  if (!normalized || normalized.length > 256) {
    return undefined
  }
  if (!/^[A-Za-z0-9_.:-]+$/.test(normalized)) {
    return undefined
  }
  if (isUnsafeLifecycleTraceValue(normalized)) {
    return undefined
  }
  return normalized
}

function isUnsafeReasonCodeValue(value: string): boolean {
  return /(?:^|[._:-])(?:secret|password|apikey|api_key|bearer|authorization)(?:$|[._:-])/i.test(value)
    || isUnsafeLifecycleTraceValue(value)
}

function normalizePreviewLimit(value: number | undefined): number {
  return typeof value === 'number' && value > 0
    ? Math.min(Math.floor(value), 50)
    : 20
}

function sanitizeLifecycleTraceValue(
  value: string,
  kind: 'ref' | 'message',
): string {
  const normalized = value.trim()
  if (!normalized) {
    return kind === 'ref' ? '[redacted-ref]' : '[redacted-message]'
  }
  if (isUnsafeLifecycleTraceValue(normalized)) {
    return kind === 'ref' ? '[redacted-ref]' : '[redacted-message]'
  }
  return normalized.length > 160
    ? `${normalized.slice(0, 157)}...`
    : normalized
}

function isUnsafeLifecycleTraceValue(value: string): boolean {
  if (value.length > 500) return true
  if (/(^|[^a-zA-Z])[a-zA-Z]:[\\/][^\s"'<>|`]+/.test(value)) return true
  if (/(?:^|[^A-Za-z0-9_.\\/-])(?:\\\\|\/\/)[^\\/]+[\\/][^\s"'<>|`]+/.test(value)) return true
  if (/\b(?:file|https?):\/\/[^\s"'<>|`]+/i.test(value)) return true
  if (/[\\/](?:Users|Documents|AppData|Temp|tmp|workspace|workspaces|HongBaoShu|node_modules)[\\/]/i.test(value)) return true
  if (/\b(?:PowerShell|cmd(?:\.exe)?\s+\/c|cmd\.exe|bash|pwsh|node\s+-e|curl|wget|gh\s+|stderr|stdout|stack trace|host error|workspacePath|normalizedCommand|spawnPlan)\b/i.test(value)) return true
  if (/[;&|`]|(?:^|\s)(?:2?>|>>|>|<)\S*/.test(value)) return true
  return false
}

function uniqueNonEmptyStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = typeof value === 'string' ? value.trim() : ''
    if (!normalized || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}
