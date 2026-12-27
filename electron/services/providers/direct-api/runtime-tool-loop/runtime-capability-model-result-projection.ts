// SPDX-License-Identifier: MPL-2.0
import { readBrowserPresentationReceipt } from '@shared/browser/browserPresentation'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { projectComputerUseProgramData } from '../../../computer-use/computer-use-program-data'
import { CLARIFICATION_TOOL_NAME } from '@shared/tools/clarification'
import { DELIVER_ARTIFACT_TOOL_NAME, isArtifactDeliveringToolName, readChatArtifactDeliveryResult } from '@shared/chat/chatArtifactDelivery'
import {
  GENERATE_IMAGE_TOOL_NAME,
  TRANSCRIBE_MEDIA_TOOL_NAME,
} from '@shared/contracts/modalityRouting'
import { createNativeBuiltinRuntimeToolName } from '@shared/commands/nativeRuntimeToolNameContract'
import {
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE,
} from '@shared/commands/runtimeCommandPolicyRootRecovery'
import {
  classifyHbsCommandApprovalFailure,
} from '@shared/commands/commandApprovalFailure'
import {
  compactCandidateBackedRuntimeOutputForModel,
  compactRuntimeCapabilityOutputForModel,
  projectCanonicalToolIdentitiesForModel,
  projectRuntimeHarnessToolResultForModel,
  safeRuntimeCapabilityDataForModel,
  safeRuntimeCommandCapabilityDataForModel,
  safeRuntimeTraversalCapabilityDataForModel,
  safeRuntimePackageManagerIntrospectionCapabilityDataForModel,
  safeRuntimeReadOnlyCommandCapabilityDataForModel,
  safeRuntimeTaskOutputCapabilityDataForModel,
  safeRuntimeVerificationCapabilityDataForModel,
  safeRuntimeWebFetchCapabilityDataForModel,
  safeRuntimeWebSearchCapabilityDataForModel,
  safeRuntimeWorkspaceCommandCapabilityDataForModel,
  projectWorkspaceFileOutputForModel,
} from './runtime-capability-provider-projection'
import type {
  RuntimeLifecycleAfterToolResultDecision,
  RuntimeLifecycleAfterToolResultTrace,
  RuntimeLifecycleOnToolFailureDecision,
} from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import { createRuntimeLifecycleOnToolFailureDecision } from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'
import {
  projectToolResultForModel as projectToolResultTaxonomyForModel,
  type ToolResultTaxonomyProjection,
} from '@shared/runtime/tool-results/toolResultTaxonomy'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import {
  getCanonicalToolRegistryEntry,
  resolveCanonicalToolWireName,
} from '@shared/tools/canonicalToolRegistry'

const NATIVE_RUNTIME_TOOL_NAMES_FOR_MODEL_RESULT = {
  fileWrite: getCanonicalToolRegistryEntry('file_write')?.wireName ?? 'write',
  fileEdit: getCanonicalToolRegistryEntry('file_edit')?.wireName ?? 'edit',
  runReadOnlyCommand: createNativeBuiltinRuntimeToolName('run_read_only_command'),
} as const

function ordinaryPathNotFoundResultForModel(result: RuntimeCapabilityExecutionResult) {
  if (result.ok || result.status !== 'failed' || !isRecord(result.output) || !isRecord(result.output.error)) {
    return null
  }
  const code = result.output.error.code
  const message = result.output.error.message
  if (code !== 'path_not_found' || typeof message !== 'string' || !message.trim()) {
    return null
  }
  return {
    ok: false,
    error: message.trim(),
  }
}

/** Select business values only from the already disclosed model projection.
 * These owners use a public {ok, toolName, data} payload; other owners (commands,
 * browser, web, clarification) already project their business value directly.
 * Never peel an arbitrary business field named data or parse tool text as JSON. */
export function runtimeCapabilityProgramDataForModel(capabilityName: string, visibleResult: unknown): unknown {
  if (!isRecord(visibleResult) || !('data' in visibleResult)) return undefined
  const data = visibleResult.data
  switch (capabilityName) {
    case 'file_read': case 'file_write': case 'file_edit': case 'file_rename':
    case 'file_move': case 'file_delete': case 'list_files':
    case 'glob_files': case 'search_files': case 'view_image':
    case DELIVER_ARTIFACT_TOOL_NAME: case GENERATE_IMAGE_TOOL_NAME: case 'generate_video': case 'generate_audio': case 'generate_3d': case 'present_browser':
    case 'todo_write':
      return isRecord(data) && data.toolName === resolveCanonicalToolWireName(capabilityName)
        && typeof data.ok === 'boolean' ? data.data : undefined
    case 'observe':
    case 'window_manage':
    case 'act':
      return projectComputerUseProgramData(capabilityName, data)
    default:
      return data
  }
}

// A completed tool call can still represent a running process or a nonzero exit.
// Only consume normalized command facts. Output text is never a completion signal.
function commandEvidence(data: Record<string, unknown> | undefined) {
  if (!data || !data.chunk_id) return {}
  if (data.process_state === 'unknown' || data.termination === 'unconfirmed' || data.status === 'orphaned_unconfirmed') {
    return { evidence: { process: 'unknown' }, retryable: false }
  }
  if (data.process_state === 'not_started') return { evidence: { process: 'not_started' } }
  if (data.process_state === 'running' || data.status === 'backgrounded' || data.status === 'running') {
    if (data.process_complete || data.process_state === 'exited' || Number.isInteger(data.exit_code)) return { evidence: { process: 'unknown' } }
    return { evidence: { process: 'running', ...(data.session_id !== undefined && {
      poll: { tool: 'control_command', arguments: { session_id: data.session_id, yield_time_ms: 30000 } },
    }) } }
  }
  if (!data.process_complete && data.process_state !== 'exited') return {}
  const process = data.termination === 'confirmed' || data.status === 'killed' ? 'terminated'
    : !Number.isInteger(data.exit_code) ? 'exited' : data.exit_code === 0 && data.status === 'completed' ? 'exit_zero' : 'failed'
  return { evidence: { process, ...(data.has_more_output === true && data.read_output ? { remainingLogs: true } : {}) } }
}

export function runtimeCapabilityResultForModel(
  result: RuntimeCapabilityExecutionResult,
  harnessResult: RuntimeHarnessToolResult | undefined,
  afterToolResultDecision: RuntimeLifecycleAfterToolResultDecision,
  toolFailureDecision: RuntimeLifecycleOnToolFailureDecision,
) {
  const semanticResult = normalizeApprovalReviewerUnavailableResult(result)
  const ordinaryPathError = ordinaryPathNotFoundResultForModel(semanticResult)
  if (ordinaryPathError) {
    return ordinaryPathError
  }
  const taxonomy = projectToolResultTaxonomyForModel({
    kind: 'runtime-capability',
    result: semanticResult,
    source: 'direct-api-native',
    harnessResult,
  })
  const toolResult = harnessResult ? {
    ...projectRuntimeHarnessToolResultForModel(harnessResult),
    ...(taxonomy.retryable !== undefined ? { retryable: taxonomy.retryable } : {}),
  } : undefined
  const delivers = isArtifactDeliveringToolName(semanticResult.capabilityName)
  const baseResult = projectCanonicalToolIdentitiesForModel({
    ...taxonomy,
    ok: semanticResult.ok,
    status: taxonomy.status,
    sourceStatus: semanticResult.status,
    capabilityName: resolveCanonicalToolWireName(semanticResult.capabilityName),
    ...(delivers && { evidence: { delivery: 'unconfirmed' } }),
    toolResult,
    postToolLifecycle: runtimeLifecycleAfterToolResultSummaryForModel(afterToolResultDecision),
    guidance: runtimeCapabilityGuidanceForModel(semanticResult, taxonomy, toolFailureDecision),
    runtimeTrace: summarizeRuntimeTraceForModel(semanticResult),
  })

  if (delivers && semanticResult.ok && semanticResult.status === 'completed') {
    const delivery = readChatArtifactDeliveryResult(semanticResult.output)
    // A delivery's checked target is its public result, not an incidental Host
    // implementation path. Keep this typed contract through live and reload.
    if (delivery) {
      const { id, generation } = delivery.artifact
      // Image receipts also carry the recovery step and partial-output report alongside the artifact.
      const data = semanticResult.capabilityName === GENERATE_IMAGE_TOOL_NAME
        && isRecord(semanticResult.output) && isRecord(semanticResult.output.data)
        ? semanticResult.output.data : delivery
      return { ...baseResult, evidence: { delivery: 'confirmed', artifactId: id,
        ...(generation && { channelId: generation.channelId, model: generation.model }) },
        data: { ok: true, toolName: semanticResult.capabilityName, data } }
    }
  }

  if (isRecord(semanticResult.output) && isRecord(semanticResult.output.data)
    && (semanticResult.capabilityName === GENERATE_IMAGE_TOOL_NAME
      || ((semanticResult.capabilityName === 'generate_video' || semanticResult.capabilityName === 'generate_audio' || semanticResult.capabilityName === 'generate_3d') && semanticResult.output.data.delivery === 'file_only'))) {
    return {
      ...baseResult,
      ...(taxonomy.reason?.code ? { reasonCode: taxonomy.reason.code } : {}),
      evidence: { delivery: semanticResult.ok && semanticResult.status === 'completed' && semanticResult.output.data.delivery === 'file_only'
        ? 'file_only' : 'unconfirmed' },
      data: {
        ok: semanticResult.ok && semanticResult.status === 'completed',
        toolName: semanticResult.capabilityName,
        data: semanticResult.output.data,
      },
    }
  }

  if (
    semanticResult.capabilityName === TRANSCRIBE_MEDIA_TOOL_NAME
    && isRecord(semanticResult.output) && isRecord(semanticResult.output.data)
  ) {
    return {
      ...baseResult,
      ...(taxonomy.reason?.code ? { reasonCode: taxonomy.reason.code } : {}),
      ...(semanticResult.recoveryPolicy ? { guidance: semanticResult.recoveryPolicy.modelInstruction } : {}),
      data: semanticResult.output.data,
    }
  }

  if (semanticResult.capabilityName === 'present_browser' && isRecord(semanticResult.output)) {
    const receipt = readBrowserPresentationReceipt(semanticResult.output.data)
    if (receipt) return { ...baseResult, data: { ok: true, toolName: 'present_browser', data: receipt } }
  }

  if (semanticResult.dispatch?.handler === 'host-computer-use-tool'
      && isComputerUseToolName(semanticResult.capabilityName) && isRecord(semanticResult.output)
      && semanticResult.output.toolName === semanticResult.capabilityName && isRecord(semanticResult.output.data)) {
    const data = semanticResult.output.data
    return {
      ...baseResult,
      data,
      ...(semanticResult.recoveryPolicy ? { guidance: semanticResult.recoveryPolicy.modelInstruction } : {}),
    }
  }

  if (semanticResult.capabilityName === 'browser' && isRecord(semanticResult.output)
      && semanticResult.output.toolName === 'browser' && isRecord(semanticResult.output.data)) {
    const data = semanticResult.output.data
    // These are the Host browser's public tab/interaction/artifact results, including
    // actionable failures. Images travel separately; input file bytes never enter it.
    return {
      ...baseResult, data,
      ...(data.content ? { guidance: 'Use content.text for rendered table columns, labels and recognized icon symbols; use snapshot for current locators. content.pendingVisualTransitions reports finite fade-ins whose DOM text is included before the element is painted; do not infer that the visual transition has finished. content.observation identifies the captured document, time and local time zone. HTTP HTML can contain text absent from the current rendered DOM. When captures disagree, compare their URLs, locale and capture times, and use the relevant DOM or FAQ to verify the requested claim; absence alone does not prove either source is wrong. Unknown icons remain unknown. Both describe the captured state, not content that has not loaded or controls that have not been expanded.' } : {}),
      ...(data.feedback ? { guidance: 'The input completed. feedback reports the observed target before/after and whether visible page text changed; it does not verify the intended business outcome. Unchanged or unavailable feedback is not permission to replay the action. Read a fresh snapshot or wait for the expected content when needed.' } : {}),
      ...(data.documentType === 'pdf' ? { guidance: 'This tab displays a PDF. Use browser screenshot to inspect the rendered page. For document text, download the PDF and use the PDF skill.' } : {}),
      ...(data.outcome === 'pending' ? { guidance: 'Handle the pending dialog or file chooser. Do not repeat the action that opened it.' } : {}),
      // The browser owner distinguishes a failed observation from an uncertain
      // mutating action. Do not replace that policy with a generic outcome guess.
      ...(semanticResult.recoveryPolicy ? { guidance: semanticResult.recoveryPolicy.modelInstruction }
        : data.outcome === 'unknown' ? { retryable: false, guidance: 'The action may already have affected the page. Use tabs or snapshot to observe current state before any distinct follow-up. Do not replay the interrupted action.' } : {}),
    }
  }

  if (semanticResult.destructiveActionCandidate) {
    return {
      ...baseResult,
      data: projectCanonicalToolIdentitiesForModel(
        compactCandidateBackedRuntimeOutputForModel(semanticResult.output),
      ),
    }
  }
  if (semanticResult.capabilityName === 'inspect_destructive_action_coverage') {
    return {
      ...baseResult,
      data: safeRuntimeCapabilityDataForModel(compactRuntimeCapabilityOutputForModel(semanticResult.output)),
    }
  }
  if (semanticResult.capabilityName === 'run_verification_command') {
    const data = safeRuntimeVerificationCapabilityDataForModel(semanticResult.output)
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (semanticResult.capabilityName === 'run_command') {
    const data = safeRuntimeCommandCapabilityDataForModel(semanticResult.output)
    return {
      ...baseResult, ...commandEvidence(data),
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (result.capabilityName === 'task_output') {
    const data = safeRuntimeTaskOutputCapabilityDataForModel(result.output)
    return {
      ...baseResult, ...commandEvidence(data),
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (result.capabilityName === 'run_read_only_command') {
    const data = safeRuntimeReadOnlyCommandCapabilityDataForModel(result.output)
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (result.capabilityName === 'run_workspace_command') {
    const data = safeRuntimeWorkspaceCommandCapabilityDataForModel(result.output)
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  // Persisted v0 result decoder only; this capability is no longer exposed or executable.
  if (result.capabilityName === 'package_manager_introspection') {
    const data = safeRuntimePackageManagerIntrospectionCapabilityDataForModel(result.output)
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (result.capabilityName === 'web_fetch') {
    const data = safeRuntimeWebFetchCapabilityDataForModel(result.output)
    const recovery = data && isRecord(data.browserRecovery) ? data.browserRecovery : undefined
    const recoveryGuidance = recovery ? (recovery.reason === 'empty_html' || recovery.reason === 'client_redirect'
      ? 'Readable page content is missing or client navigation remains unresolved. Continue with the admitted browser on browserRecovery.url and inspect rendered DOM/accessibility information. Use a screenshot only if the needed information is still visual-only. If browser control is unavailable, inspect sourceFetch or report the exact remaining gap; other independent work can continue.'
      : 'Use the extracted text, comparison columns, accessible labels and recognized symbols directly when they answer the question. browserRecovery flags potentially unresolved content; it does not require a browser reread or screenshot of information already present. A completed fetch and hasMore=false describe the saved HTML/text, not completeness of the rendered page. If requested information is absent, recover it before declaring it unverified: inspect sourceFetch for authored content, or open the exact URL with the admitted browser and read its DOM/accessibility snapshot. For scripted or empty regions, wait for the relevant content; for missing disclosure answers, expand the observed relevant control and read a fresh snapshot. Do not infer unknown icon states or absent answers. Do not attribute absent HTML content to extraction loss without checking the source. Use screenshots only for information that remains visual-only. If browser control is unavailable or recovery fails, report that concrete limitation and continue independent work. Read the browser-control skill if needed.') : undefined
    const json = typeof data?.contentType === 'string' && /(?:^|[\s/;+])json(?:\s*;|$)/i.test(data.contentType)
    const guidance = [recoveryGuidance,
      Array.isArray(recovery?.signals) && recovery.signals.includes('loading_shell')
        ? 'loading_shell means the captured HTML contains only a loading placeholder. The HTTP request succeeded, but the page content has not been observed; use the browser and wait for the relevant content.' : undefined,
      data?.observation ? 'observation identifies HTTP response content, not a browser visibility check. Keep HTTP-source claims separate from rendered-DOM claims when they differ. capturedAt/fetchedAt are UTC; use localTime with timeZone for a local report date, or explicitly label a UTC date.' : undefined,
      json ? data?.sourceTruncated === true
        ? 'The JSON response itself was truncated. Saved cursors cannot recover the missing tail; do not treat this excerpt as a complete JSON document.'
        : data?.hasMore === true
          ? 'This excerpt is a JSON text window, not a complete JSON document. Follow nextFetch, concatenate excerpts in order from the same sourceVersion, and call JSON.parse only after hasMore=false. Do not refetch the URL or use regex as a substitute for the missing tail. Error messages quoted inside JSON fields are source data; use the outer tool status and HTTP statusCode to diagnose a fetch failure.'
          : 'Quoted errors inside JSON fields are source data, not a web_fetch failure. Use the outer tool status and HTTP statusCode.' : undefined,
    ].filter(Boolean).join(' ')
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
      ...(guidance ? { guidance } : {}),
    }
  }
  if (result.capabilityName === 'web_search') {
    const data = safeRuntimeWebSearchCapabilityDataForModel(result.output)
    return {
      ...baseResult,
      reasonCode: taxonomy.reason?.code,
      ...(data ? { data } : {}),
    }
  }
  if (result.capabilityName === CLARIFICATION_TOOL_NAME) {
    const data = isRecord(result.output) && isRecord(result.output.data) ? result.output.data : {}
    const status = typeof data.status === 'string' ? data.status : 'unavailable'
    const projection = typeof data.projection === 'string' ? data.projection : ''
    const questionCount = typeof data.questionCount === 'number' ? data.questionCount : 0
    const answeredCount = typeof data.answeredCount === 'number' ? data.answeredCount : 0
    return {
      ...baseResult,
      data: {
        status,
        projection,
        questionCount,
        answeredCount,
        ...(isRecord(data.answers) ? { answers: data.answers } : {}),
      },
    }
  }
  if (result.capabilityName === 'todo_write' && result.ok && result.status === 'completed'
      && isRecord(result.output) && result.output.toolName === 'todo_write' && isRecord(result.output.data)) {
    const rawTodos = Array.isArray(result.output.data.todos) ? result.output.data.todos : undefined
    return {
      ok: true,
      status: taxonomy.status,
      capabilityName: 'todo_write',
      data: {
        ok: true,
        toolName: 'todo_write',
        data: {
          ok: true,
          ...(rawTodos ? { todoCount: rawTodos.length } : {}),
        },
      },
    }
  }
  if (result.capabilityName === 'todo_write' && !result.ok && isRecord(result.output)
      && result.output.toolName === 'todo_write' && isRecord(result.output.data) && result.output.data.ok === false) {
    const data = result.output.data
    const error = typeof data.error === 'string' ? data.error : undefined
    const message = typeof data.message === 'string' ? data.message : undefined
    return {
      ...baseResult,
      ...(error ? { reasonCode: error } : {}),
      data: { ok: false, toolName: 'todo_write', data: { ok: false, ...(error ? { error } : {}), ...(message ? { message } : {}) } },
    }
  }
  if (
    result.ok
    && result.status === 'completed'
    && (
      ['glob_files', 'search_files', 'list_files'].some(name => result.capabilityName === name
        || result.capabilityName === getCanonicalToolRegistryEntry(name)?.wireName)
    )
  ) {
    return {
      ...baseResult,
      data: safeRuntimeTraversalCapabilityDataForModel(result.output),
    }
  }
  if (result.ok && result.status === 'completed') {
    if (result.dispatch?.handler === 'main-owned-workspace-filesystem-authority'
      && ['file_read', 'file_edit', 'file_write'].includes(result.capabilityName)) {
      return { ok: true, status: taxonomy.status, capabilityName: resolveCanonicalToolWireName(result.capabilityName),
        data: projectWorkspaceFileOutputForModel(result.output) }
    }
    return {
      ...baseResult,
      data: safeRuntimeCapabilityDataForModel(compactRuntimeCapabilityOutputForModel(result.output)),
    }
  }
  if (result.dispatch?.handler === 'main-owned-workspace-filesystem-authority' && result.recoveryPolicy) {
    const policy = result.recoveryPolicy
    const output = isRecord(result.output) && isRecord(result.output.data) ? result.output.data : {}
    return {
      ...baseResult,
      reasonCode: policy.code,
      guidance: policy.modelInstruction,
      retryable: policy.retryable,
      data: projectWorkspaceFileOutputForModel({ ok: false, toolName: result.capabilityName, data: {
        ...output, reasonCode: policy.code, message: policy.summary, details: policy.details,
      } }),
    }
  }
  return {
    ...baseResult,
    reasonCode: taxonomy.reason?.code,
  }
}

export function runtimeCapabilityTerminalReason(
  result: RuntimeCapabilityExecutionResult,
  decision: RuntimeLifecycleOnToolFailureDecision,
) {
  if (isRuntimeSandboxPolicyRootAuthorityChanged(result)) {
    // This is a precise pre-launch state race, not loss of the command runtime.
    // Keep the model turn alive so it can explain the fixed recovery truth.
    return undefined
  }
  const toolName = resolveCanonicalToolWireName(result.capabilityName)
  if (classifyHbsCommandApprovalFailure(runtimeCapabilityReasonCode(result)) === 'reviewer_unavailable') {
    return undefined
  }
  if (decision.failureKind === 'unavailable') {
    return `Runtime capability "${toolName}" is unavailable; stop retrying that tool.`
  }
  if (decision.failureKind === 'blocked') {
    const reasonCode = runtimeCapabilityReasonCode(result)
    if (
      result.capabilityName === 'run_command'
      && reasonCode === 'hbs_command_approval_denied'
    ) return undefined
    return `Runtime capability "${toolName}" was blocked; stop retrying that tool.`
  }
  return undefined
}

export function runtimeCapabilityToolFailureDecision(
  afterToolResult: RuntimeLifecycleAfterToolResultDecision,
): RuntimeLifecycleOnToolFailureDecision {
  return createRuntimeLifecycleOnToolFailureDecision({
    source: 'direct-api-runtime-capability-failure-guidance',
    afterToolResult: afterToolResult.trace,
  })
}

export function buildRuntimeLifecycleFinalizationGuidanceLines(
  traces: readonly RuntimeLifecycleAfterToolResultTrace[],
): string[] {
  if (!traces.length) {
    return []
  }
  const lines = [
    '[HongBaoShu Runtime Lifecycle Finalization Guard]',
    'Use the after-tool lifecycle summaries to shape the final answer. Do not quote lifecycle JSON or internal trace fields.',
  ]
  if (traces.some((trace) => trace.taxonomy.status !== 'completed')) {
    lines.push('At least one tool result is not completed. Do not say the operation completed successfully; summarize the failed, timed out, blocked, or unavailable state.')
  }
  if (traces.some((trace) => trace.finalization.reasonCodes.includes('READBACK_NOT_BOUND'))) {
    lines.push('A required readback is missing or not bound. State that the result is unverified or pending readback; do not claim verified completion.')
  }
  if (traces.some((trace) => trace.finalization.reasonCodes.includes('QUALITY_GATE_NOT_PASSED'))) {
    lines.push('A required QualityGate is pending, failed, blocked, or unknown. State the verification status accurately; do not claim fully verified status.')
  }
  if (traces.some((trace) => trace.taxonomy.status === 'failed_retryable')) {
    lines.push('A retryable failure still requires changed conditions or arguments. Do not suggest retrying the same command/tool unchanged.')
  }
  if (traces.some((trace) => trace.taxonomy.status === 'blocked')) {
    lines.push('A tool was blocked. Explain the block and do not claim execution happened.')
  }
  return lines
}

function runtimeLifecycleAfterToolResultSummaryForModel(
  decision: RuntimeLifecycleAfterToolResultDecision,
) {
  const trace = decision.trace
  const summary: Record<string, unknown> = {
    taxonomy: {
      status: trace.taxonomy.status,
      ...(trace.taxonomy.reasonCode ? { reasonCode: trace.taxonomy.reasonCode } : {}),
      nextActionKind: trace.taxonomy.nextActionKind,
    },
    finalization: {
      canClaimCompleted: trace.finalization.canClaimCompleted,
      reasonCodes: trace.finalization.reasonCodes,
    },
  }
  if (shouldProjectRuntimeLifecycleReadbackSummary(trace)) {
    summary.readback = {
      required: trace.readback.required,
      status: trace.readback.status,
      refCount: trace.readback.refCount,
      blockerCount: trace.readback.blockerCount,
    }
  }
  if (shouldProjectRuntimeLifecycleQualityGateSummary(trace)) {
    summary.qualityGate = {
      required: trace.qualityGate.required,
      status: trace.qualityGate.status,
      checkRefCount: trace.qualityGate.checkRefCount,
      evidenceRefCount: trace.qualityGate.evidenceRefCount,
      blockerCount: trace.qualityGate.blockerCount,
    }
  }
  return summary
}

function shouldProjectRuntimeLifecycleReadbackSummary(trace: RuntimeLifecycleAfterToolResultTrace) {
  return trace.readback.required
    || trace.readback.refCount > 0
    || trace.readback.blockerCount > 0
}

function shouldProjectRuntimeLifecycleQualityGateSummary(trace: RuntimeLifecycleAfterToolResultTrace) {
  return trace.qualityGate.required
    || trace.qualityGate.checkRefCount > 0
    || trace.qualityGate.evidenceRefCount > 0
    || trace.qualityGate.blockerCount > 0
}

function runtimeCapabilityReasonCode(result: RuntimeCapabilityExecutionResult): string | undefined {
  if (typeof result.recoveryPolicy?.code === 'string' && result.recoveryPolicy.code) {
    return result.recoveryPolicy.code
  }
  if (!isRecord(result.output)) {
    return undefined
  }
  if (typeof result.output.reasonCode === 'string') {
    return result.output.reasonCode
  }
  if (isRecord(result.output.data) && typeof result.output.data.reasonCode === 'string') {
    return result.output.data.reasonCode
  }
  if (
    isRecord(result.output.data)
    && isRecord(result.output.data.commandExecution)
    && typeof result.output.data.commandExecution.reasonCode === 'string'
  ) {
    return result.output.data.commandExecution.reasonCode
  }
  if (isRecord(result.output.error) && typeof result.output.error.code === 'string') {
    return result.output.error.code
  }
  return undefined
}

function isRuntimeSandboxPolicyRootAuthorityChanged(
  result: RuntimeCapabilityExecutionResult,
): boolean {
  return result.capabilityName === 'run_command'
    && runtimeCapabilityReasonCode(result)
      === RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE
}

function runtimeCapabilityOutputToolName(result: RuntimeCapabilityExecutionResult): string | undefined {
  if (isRecord(result.output) && typeof result.output.toolName === 'string') {
    return result.output.toolName
  }
  if (isRecord(result.output) && isRecord(result.output.data) && typeof result.output.data.toolName === 'string') {
    return result.output.data.toolName
  }
  return undefined
}

function isFileRuntimeCapabilityResult(result: RuntimeCapabilityExecutionResult) {
  return result.capabilityName === 'file_write'
    || result.capabilityName === 'file_edit'
    || runtimeCapabilityOutputToolName(result) === 'file_write'
    || runtimeCapabilityOutputToolName(result) === 'file_edit'
}

const FILE_TOOL_RECOVERY_REASON_CODES = new Set([
  'file_write_content_required',
  'file_write_source_window_required',
  'file_write_mode_unsupported',
  'file_write_append_source_copy_unsupported',
  'file_write_append_content_required',
  'workspace_file_observation_required',
  'stale_write_state',
  'text_match_not_found',
  'text_multiple_matches',
  'file_edit_no_match',
  'file_edit_ambiguous_match',
  'file_edit_old_text_required',
  'file_edit_new_text_required',
])

function shouldUseFileToolRecoveryGuidance(
  result: RuntimeCapabilityExecutionResult,
  reasonCode: string | undefined,
) {
  if (!isFileRuntimeCapabilityResult(result)) {
    return false
  }
  if (result.status !== 'failed' && result.status !== 'blocked') {
    return false
  }
  return typeof reasonCode === 'string' && FILE_TOOL_RECOVERY_REASON_CODES.has(reasonCode)
}

function summarizeRuntimeTraceForModel(result: RuntimeCapabilityExecutionResult) {
  if (!result.auditEvents.length) {
    return undefined
  }
  return {
    phases: result.auditEvents.map((event) => ({
      phase: event.phase,
      severity: event.severity,
    })),
  }
}

function runtimeCapabilityGuidanceForModel(
  result: RuntimeCapabilityExecutionResult,
  taxonomy: ToolResultTaxonomyProjection | undefined,
  toolFailureDecision: RuntimeLifecycleOnToolFailureDecision,
) {
  if (isRuntimeSandboxPolicyRootAuthorityChanged(result)) {
    return RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_MODEL_INSTRUCTION
  }
  const runCommandGovernanceGuidance = runtimeCommandGovernanceGuidanceForModel(result)
  if (
    result.status === 'completed'
    && isRecord(result.output)
    && (result.output.toolName === 'run_command' || result.output.toolName === 'task_output')
    && isRecord(result.output.data)
    && (result.output.data.status === 'backgrounded' || result.output.data.status === 'running')
    && result.output.data.process_state !== 'unknown' && result.output.data.termination !== 'unconfirmed'
    && result.output.data.process_complete !== true
  ) {
    if (typeof result.output.data.session_id === 'number') return 'Process running in background. Use control_command with this session_id and a longer yield_time_ms. A quiet poll is normal. Wait for exit before dependent work. Do not restart or terminate just to check progress.'
    return [
      'The command has been moved to Runtime background supervision.',
      'Use task_output with the returned taskId when this turn needs to observe or wait for the existing command; never rerun the command to check it.',
      'Otherwise end with a concise status and let Runtime report completion or failure through background task notifications.',
      'If Runtime marked the background command as interaction-blocked, say Runtime is watching for an interaction block instead of asking the user to choose now.',
    ].filter(Boolean).join(' ')
  }
  if (
    result.status === 'completed'
    && isRecord(result.output)
    && result.output.toolName === 'run_command'
    && isRecord(result.output.data)
    && result.output.data.status === 'completed'
    && looksLikeGitShortStatusPreview(result.output.data.stdoutPreview)
  ) {
    return [
      'The command output contains Git short-status entries.',
      'Do not describe the worktree as clean when Runtime classified the output as containing modified, staged, deleted, renamed, unmerged, or untracked entries.',
      'Use only the bounded preview fields projected into the model context; do not invent paths or call the worktree clean.',
    ].filter(Boolean).join(' ')
  }
  const lifecycleGuidance = runtimeCapabilityLifecycleFailureGuidanceForModel(result, taxonomy, toolFailureDecision)
  if (lifecycleGuidance) {
    return [runCommandGovernanceGuidance, lifecycleGuidance].filter(Boolean).join(' ')
  }
  if (result.status === 'completed') {
    return undefined
  }
  return [
    runCommandGovernanceGuidance,
    'The tool execution failed. Do not claim success; summarize the failure and only call another tool if it is genuinely a different recovery path.',
  ].filter(Boolean).join(' ')
}

function readRunCommandSpawnState(
  result: RuntimeCapabilityExecutionResult,
): 'not_started' | 'started' | 'unknown' | undefined {
  if (!isRecord(result.output) || !isRecord(result.output.data)) {
    return undefined
  }
  const direct = result.output.data.targetProcessSpawnState
  if (direct === 'not_started' || direct === 'started' || direct === 'unknown') {
    return direct
  }
  const nested = isRecord(result.output.data.commandExecution)
    ? result.output.data.commandExecution.targetProcessSpawnState
    : undefined
  if (nested === 'not_started' || nested === 'started' || nested === 'unknown') {
    return nested
  }
  return undefined
}

function isPerInvocationCommandLaunchFailureCode(reasonCode: string | undefined): boolean {
  if (!reasonCode) return false
  return reasonCode.startsWith('linux_command_')
    || reasonCode.startsWith('linux_pty_')
    || reasonCode === 'command_sandbox_launch_failed'
    || reasonCode === 'command_sandbox_launcher_unavailable'
}

function runtimeCommandGovernanceGuidanceForModel(result: RuntimeCapabilityExecutionResult) {
  if (result.capabilityName === 'run_command') {
    const reasonCode = runtimeCapabilityReasonCode(result)
    if (result.status === 'failed' && result.runtimeDecision?.outcome !== 'blocked'
        && reasonCode === 'hbs_command_approval_policy_mismatch') {
      return 'This call did not execute because its permission override arguments conflict with the current approval policy. Correct the arguments using the current Host permissions. Under policy never, omit sandbox_permissions and additional_permissions for an already-authorized command. This is not a loss of the command tool, and does not authorize bypassing an actual permission denial.'
    }
    if (classifyHbsCommandApprovalFailure(reasonCode) === 'reviewer_unavailable') {
      return [
        'The independent approval Reviewer did not return a decision.',
        'The command did not execute and was blocked fail-closed; this was neither a user denial nor a completed Reviewer risk denial.',
        'Report the Reviewer availability failure and the safe typed reason details without retrying the same request unchanged or suggesting a shell fallback.',
      ].join(' ')
    }
    const spawnState = readRunCommandSpawnState(result)
    if (spawnState === 'unknown') {
      return [
        'The command crossed the Host dispatch boundary before launch or completion could be confirmed; target process start and outcome are unknown.',
        'Inspect workspace or process state before deciding on the next step, do not claim the command definitely did not execute, and do not replay the same command blindly or suggest a shell fallback.',
      ].join(' ')
    }
    switch (result.runtimeDecision?.outcome) {
      case 'blocked':
        return 'The Runtime command decision was blocked. Say the command did not execute and do not suggest a shell fallback.'
      case 'unavailable':
        if (spawnState === 'not_started' && isPerInvocationCommandLaunchFailureCode(reasonCode)) {
          return 'This command invocation could not be started before target process spawn. Say this command did not execute and inspect the structured reasonCode and launch diagnostics before choosing a changed next step; do not claim the entire command tool is permanently disabled for the turn and do not suggest an unmanaged shell fallback.'
        }
        return 'The Runtime command decision was unavailable. Say the command did not execute because the command runtime is unavailable for this turn; do not suggest shell fallback.'
      default:
        break
    }
  }
  if (
    !isRecord(result.output)
    || result.output.toolName !== 'run_command'
    || !isRecord(result.output.data)
  ) {
    return undefined
  }
  return undefined
}

function normalizeApprovalReviewerUnavailableResult(
  result: RuntimeCapabilityExecutionResult,
): RuntimeCapabilityExecutionResult {
  const reasonCode = runtimeCapabilityReasonCode(result)
  if (classifyHbsCommandApprovalFailure(reasonCode) !== 'reviewer_unavailable') {
    return result
  }
  const output = isRecord(result.output) ? result.output : undefined
  const data = output && isRecord(output.data) ? output.data : undefined
  return {
    ...result,
    status: 'failed',
    ...(output
      ? {
          output: {
            ...output,
            status: 'unavailable',
            ...(data ? { data: { ...data, status: 'unavailable' } } : {}),
          },
        }
      : {}),
    runtimeDecision: {
      toolName: 'run_command',
      outcome: 'unavailable',
      ...(reasonCode ? { reasonCode } : {}),
      ...(result.runtimeDecision?.reason ? { reason: result.runtimeDecision.reason } : {}),
    },
  }
}

function looksLikeGitShortStatusPreview(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false
  }
  return value.split(/\r?\n/)
    .some((line) => /^[ MADRCU?!]{2}\s+\S/.test(line) && /[MADRCU?!]/.test(line.slice(0, 2)))
}

function runtimeCapabilityLifecycleFailureGuidanceForModel(
  result: RuntimeCapabilityExecutionResult,
  taxonomy: ToolResultTaxonomyProjection | undefined,
  decision: RuntimeLifecycleOnToolFailureDecision,
) {
  if (decision.failureKind === 'none') {
    return undefined
  }
  const fileToolGuidance = runtimeFileToolRecoveryGuidanceForModel(result, taxonomy)
  if (fileToolGuidance) {
    return fileToolGuidance
  }
  if (
    result.status === 'failed'
    && isRecord(result.output)
    && result.output.toolName === 'run_command'
    && isRecord(result.output.data)
  ) {
    if (result.output.data.status === 'timed_out') {
      return [
        'The command timed out. Do not retry the same command unchanged; summarize the timeout, duration, and exitCode if present.',
        decision.recoveryInstruction,
      ].join(' ')
    }
    if (result.output.data.status === 'failed') {
      return [
        'The command failed. Do not retry the same command unchanged; summarize the nonzero exit or failure reason from the structured status.',
        decision.recoveryInstruction,
      ].join(' ')
    }
  }
  if (result.capabilityName === 'run_command' && readRunCommandSpawnState(result) === 'unknown') {
    const code = result.recoveryPolicy?.code ?? taxonomy?.reason?.code ?? runtimeCapabilityReasonCode(result) ?? 'command_sandbox_launch_failed'
    return [
      `The command reported unconfirmed launch or settlement (${code}).`,
      'Target process start and outcome are unknown; inspect workspace or process state before deciding on a distinct next action and do not replay the same command unchanged.',
    ].join(' ')
  }
  if (result.recoveryPolicy) {
    return [
      `The tool reported ${taxonomy?.status ?? 'a recoverable failure'} (${result.recoveryPolicy.code}).`,
      decision.recoveryInstruction,
      'Do not repeat the same call unchanged; follow the taxonomy nextAction.',
    ].join(' ')
  }
  if (
    result.status === 'failed'
    && isRecord(result.output)
    && isRecord(result.output.recovery)
  ) {
    return [
      'The tool returned a typed recovery condition.',
      decision.recoveryInstruction,
      'Do not repeat the same call unchanged; follow the taxonomy nextAction and ask for missing details if needed.',
    ].join(' ')
  }
  switch (decision.failureKind) {
    case 'blocked':
      return 'The Runtime Gate blocked this tool call. Do not claim success; explain the blocking reason and stop retrying the same call.'
    case 'unavailable':
      if (result.capabilityName === 'run_command') {
        return [
          'This command invocation could not be completed by the Runtime command launcher. Do not retry the identical call unchanged; inspect reasonCode and diagnostics before choosing the next action.',
          decision.recoveryInstruction,
        ].join(' ')
      }
      return [
        'This tool is not supported by the current Runtime dispatcher. Do not retry it; explain the limitation and suggest an available alternative if one is known.',
        decision.recoveryInstruction,
      ].join(' ')
    case 'timeout':
    case 'failed_retryable':
      return [
        'The tool execution failed.',
        decision.recoveryInstruction,
        'Do not claim success; summarize the failure and only call another tool if it is genuinely a changed recovery path.',
      ].join(' ')
    case 'failed_terminal':
    case 'requires_observation':
    case 'requires_input':
    case 'interrupted':
    case 'incomplete':
      return [
        'The tool execution failed.',
        decision.recoveryInstruction,
        'Do not claim success; summarize the failure and only call another tool if it is genuinely a different recovery path.',
      ].join(' ')
  }
}

function runtimeFileToolRecoveryGuidanceForModel(
  result: RuntimeCapabilityExecutionResult,
  taxonomy: ToolResultTaxonomyProjection | undefined,
) {
  const { fileWrite, fileEdit } = NATIVE_RUNTIME_TOOL_NAMES_FOR_MODEL_RESULT
  const reasonCode = taxonomy?.reason?.code ?? runtimeCapabilityReasonCode(result)
  if (!shouldUseFileToolRecoveryGuidance(result, reasonCode)) {
    return undefined
  }
  const toolName = result.capabilityName === 'file_edit' || runtimeCapabilityOutputToolName(result) === 'file_edit'
    ? fileEdit
    : fileWrite
  const reasonText = reasonCode ? ` Reason code: ${reasonCode}.` : ''
  const commonStop = 'Do not claim success. Keep recovery on the file-tool surface; retry only with corrected file-tool arguments or answer with the blocked/precondition state.'

  if (toolName === fileWrite) {
    if (reasonCode === 'file_write_content_required') {
      return [
        '[HongBaoShu File Tool Recovery]',
        `The ${fileWrite} result did not complete.${reasonText}`,
        `Retry ${fileWrite} with path and either full content or source_attachment (plus optional create_only).`,
        commonStop,
      ].join(' ')
    }
    if (reasonCode === 'file_write_source_window_required') {
      return [
        '[HongBaoShu File Tool Recovery]',
        `The ${fileWrite} result did not complete.${reasonText}`,
        `Read the required bounded source range first, then retry ${fileWrite} with path and full content.`,
        commonStop,
      ].join(' ')
    }
    if (
      reasonCode === 'file_write_mode_unsupported'
      || reasonCode === 'file_write_append_source_copy_unsupported'
      || reasonCode === 'file_write_append_content_required'
    ) {
      return [
        '[HongBaoShu File Tool Recovery]',
        `The ${fileWrite} append/write arguments were rejected.${reasonText}`,
        `Use ${fileWrite} with path and full content (or source_attachment) to create or replace the file.`,
        commonStop,
      ].join(' ')
    }
    if (
      reasonCode === 'workspace_file_observation_required'
      || reasonCode === 'stale_write_state'
    ) {
      return [
        '[HongBaoShu File Tool Recovery]',
        `The ${fileWrite} precondition was not satisfied.${reasonText}`,
        `Read or observe the target file in this session, then retry ${fileWrite} with corrected path and full content (or source_attachment).`,
        commonStop,
      ].join(' ')
    }
    return [
      '[HongBaoShu File Tool Recovery]',
      `The ${fileWrite} result did not complete.${reasonText}`,
      `Retry ${fileWrite} with corrected path and full content (or source_attachment, plus optional create_only).`,
      commonStop,
    ].join(' ')
  }

  if (
    reasonCode === 'workspace_file_observation_required'
    || reasonCode === 'text_match_not_found'
    || reasonCode === 'text_multiple_matches'
    || reasonCode === 'file_edit_no_match'
    || reasonCode === 'file_edit_ambiguous_match'
    || reasonCode === 'file_edit_old_text_required'
    || reasonCode === 'file_edit_new_text_required'
  ) {
    return [
      '[HongBaoShu File Tool Recovery]',
      `The ${fileEdit} result did not complete.${reasonText}`,
      `Read or observe the target file if needed, then retry ${fileEdit} with path and a non-empty edits[] of old_string/new_string replacements (with optional replace_all), or pass patch / notebook when using structured patch or notebook cell mode.`,
      commonStop,
    ].join(' ')
  }

  return [
    '[HongBaoShu File Tool Recovery]',
    `The ${fileEdit} result did not complete.${reasonText}`,
    `Retry ${fileEdit} with corrected path and valid edit arguments (a non-empty edits[] of old_string/new_string replacements, patch, or notebook), after observing the target file when needed.`,
    commonStop,
  ].join(' ')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
