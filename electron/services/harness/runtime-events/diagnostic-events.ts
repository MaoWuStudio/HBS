// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { diagnosticBoundary } from '@shared/contracts/diagnostics'
import { normalizeReasoningTierChange } from '@shared/providers/messageMetadata'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'

const kinds = [
  'boot', 'startup_failed', 'renderer', 'chat_error', 'turn_started', 'model_started', 'steering', 'response_receipt', 'response_disconnect',
  'first_output', 'provider_timing', 'desktop_timing', 'retry_scheduled', 'usage', 'context_compacted', 'tool_call', 'tool_result', 'skill_resolved',
  'turn_completed', 'turn_failed', 'turn_incomplete', 'turn_cancelled', 'records_lost',
  'voice_delegation', 'voice_video', 'image_estimate_fallback', 'vertex_request_id', 'reasoning_tier_change',
] as const
const codes = new Set([
  'process_start', 'app_ready', 'storage_root', 'secret_store_init', 'db_init', 'db_legacy_archived_retrying',
  'db_ready', 'bundled_packages', 'create_window', 'startup_ready', 'process_init',
  'selector_missing', 'skill_disabled', 'skill_unavailable', 'selector_ambiguous', 'scope_mismatch',
  'inventory_incomplete', 'skill_discovery_failed', 'mcp_completion_unknown', 'mcp_cancelled', 'mcp_call_failed',
  'hbs_workspace_runtime_tool_failed', 'hbs_workspace_runtime_tool_interrupted', 'computer_use_side_effect_unknown',
  'invalid_tool_arguments', 'browser_action_target_unavailable', 'tool_execution_outcome_unknown',
  'chat_dispatch_runtime_shutting_down', 'chat_dispatch_history_recovery_unavailable', 'chat_dispatch_invalid_request',
  'chat_dispatch_direct_model_required', 'chat_dispatch_internal_error', 'chat_session_dispatch_in_progress',
  'chat_session_dispatch_replay_diverged', 'chat_session_transcript_owner_unavailable', 'chat_session_core_route_unsupported',
  'assistant_turn_terminal_commit_failed', 'provider_auth_required', 'provider_quota_exceeded', 'provider_rate_limited',
  'model_unavailable', 'context_length_exceeded', 'storage_write_failed', 'network_error', 'timeout',
  'provider_not_configured', 'provider_stream_ended_without_terminal_chunk', 'internal_error', 'provider_error',
  'chat_continuation_unavailable', 'terminal_assistant_metadata_failed', 'turn_error_corrupted', 'interrupted_turn_recovered',
  'hbs_command_approval_denied', 'hbs_mcp_tool_approval_denied', 'builtin_tool_approval_denied', 'builtin_tool_approval_rejected',
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError',
  'AbortError', 'DOMException', 'UnknownError',
])
const scopes = ['system', 'workspace', 'profile'] as const
const selectors = ['hbs-computer-use', 'hbs-browser-control', 'computer-use', 'browser-control',
  'extension:hbs.computer-use:computer-use', 'extension:hbs.browser-control:browser-control',
  'extension_id', 'other'] as const
const protocols = ['openai-compatible', 'openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generate-content', 'google-interactions'] as const
const serviceTiers = ['standard', 'default', 'auto', 'flex', 'priority', 'fast', 'ultrafast', 'scale', 'batch', 'standard_only'] as const
export interface SpeedDiagnostics {
  requestedSpeedTier?: string
  wireServiceTier?: string
  observedServiceTier?: string
}

export interface TurnPrepDiagnostics {
  voiceDelegated?: boolean
  steerInput?: string
  thinkingTier?: string
  queueWaitMs?: number
  dispatchPrepMs?: number
  assemblyMs?: number
  mcpDiscoveryMs?: number
  promptPrepMs?: number
  durableTurnMs?: number
}

export interface VoiceDelegationTimingDiagnostics {
  speechEagerness?: 'low' | 'medium' | 'high'
  screenReplies?: boolean
  speechDurationMs?: number
  micIdleMs?: number
  inputLagMs?: number
  delegationLagMs?: number
  ipcMs?: number
  rtcRttMs?: number
}

export function diagnosticServiceTier(value: unknown) {
  return oneOf(value, serviceTiers)
}

const states = ['completed', 'failed', 'cancelled', 'indeterminate', 'incomplete'] as const
const steeringStates = ['queued', 'preparing', 'prepared', 'sent', 'accepted', 'pending', 'applied', 'failed', 'unknown', 'retained', 'cancelled', 'requeued', 'deferred', 'boundary', 'recovered'] as const
const cacheReasons = ['model_changed', 'prompt_cache_key_changed', 'service_tier_changed', 'tools_changed', 'text_format_changed',
  'reasoning_effort_changed', 'verbosity_changed', 'context_compacted', 'input_changed', 'comparison_response_not_found'] as const
const faultOrigins = ['lifecycle', 'policy', 'model_args', 'target', 'provider', 'host'] as const
const sources = ['boundary', 'error', 'rejection'] as const
const families = ['deepseek', 'gpt', 'claude', 'gemini', 'qwen', 'glm', 'llama', 'grok', 'kimi', 'minimax', 'mistral'] as const

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T) ? value as T : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function rate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function statusFromCode(value: unknown): number | undefined {
  const status = typeof value === 'string' ? Number(/(?:^|_http_)([45]\d\d)$/u.exec(value)?.[1]) : count(value)
  return status && status >= 400 && status <= 599 ? status : undefined
}

export function diagnosticTool(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const tool = getCanonicalToolRegistryEntryByWireName(value) ?? getCanonicalToolRegistryEntry(value)
  return tool?.wireName ?? (value.startsWith('mcp_') || value === 'mcp' ? 'mcp' : 'external_tool')
}

export function diagnosticKey(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function reference(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined
}

// Reconstruct on both ingress and readback. Never copy free text, content, metadata or extra fields.
export function projectDiagnostic(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  const kind = oneOf(v.kind, kinds)
  const time = count(v.time)
  if (!kind || !time || time > 8640000000000000) return
  const reasoningTierChange = kind === 'reasoning_tier_change' ? normalizeReasoningTierChange(v.reasoningTierChange) : undefined
  if (kind === 'reasoning_tier_change' && (!reasoningTierChange || !reference(v.session) || !reference(v.turn) || !reference(v.request))) return
  const cacheInput = count(v.cacheInput)
  const cacheRead = count(v.cacheRead)
  const paired = !reasoningTierChange || (cacheRead !== undefined && cacheInput !== undefined && cacheRead <= cacheInput
    && (v.inputTokens === undefined || cacheInput <= (count(v.inputTokens) ?? -1)))
  return {
    time, kind,
    session: reference(v.session), turn: reference(v.turn), call: reference(v.call), transcript: reference(v.transcript),
    tool: diagnosticTool(v.tool), protocol: oneOf(v.protocol, protocols), state: oneOf(v.state, states),
    faultOrigin: oneOf(v.faultOrigin, faultOrigins),
    recoveredInTurn: typeof v.recoveredInTurn === 'boolean' ? v.recoveredInTurn : undefined,
    modelFamily: oneOf(v.modelFamily, families),
    code: typeof v.code === 'string' && codes.has(v.code) ? v.code : undefined,
    scope: oneOf(v.scope, scopes), selector: oneOf(v.selector, selectors)
      ?? (typeof v.selector === 'string' ? (v.selector.startsWith('extension:') ? 'extension_id' : 'other') : undefined),
    resource: typeof v.resource === 'boolean' ? v.resource : undefined,
    alias: typeof v.alias === 'boolean' ? v.alias : undefined,
    targetStarted: typeof v.targetStarted === 'boolean' ? v.targetStarted : undefined,
    retryable: typeof v.retryable === 'boolean' ? v.retryable : undefined,
    source: oneOf(v.source, sources), boundary: diagnosticBoundary(v.boundary), line: count(v.line), column: count(v.column),
    modelTurn: count(v.modelTurn), attempt: count(v.attempt), httpStatus: statusFromCode(v.httpStatus),
    wire: count(v.wire), transport: oneOf(v.transport, ['http', 'websocket'] as const),
    requestedSpeedTier: oneOf(v.requestedSpeedTier, ['standard', 'flex', 'fast', 'ultrafast'] as const),
    wireServiceTier: diagnosticServiceTier(v.wireServiceTier), observedServiceTier: diagnosticServiceTier(v.observedServiceTier),
    firstChunkMs: count(v.firstChunkMs), streamMs: count(v.streamMs),
    requestToSendMs: count(v.requestToSendMs), localPrepMs: count(v.localPrepMs), afterStreamMs: count(v.afterStreamMs),
    hostedToolCount: count(v.hostedToolCount),
    firstReasoningMs: count(v.firstReasoningMs), reasoningStreamMs: count(v.reasoningStreamMs),
    firstOutputMs: count(v.firstOutputMs), preOutputWaitMs: count(v.preOutputWaitMs), outputStreamMs: count(v.outputStreamMs),
    networkAndGatewayMs: count(v.networkAndGatewayMs),
    outputKind: oneOf(v.outputKind, ['reasoning', 'text', 'tool_call'] as const),
    imageInputMs: count(v.imageInputMs), projectionMs: count(v.projectionMs), manifestMs: count(v.manifestMs),
    socketMode: oneOf(v.socketMode, ['new', 'prepared', 'reused'] as const),
    socketOpenMs: count(v.socketOpenMs), socketWaitMs: count(v.socketWaitMs),
    serializeMs: count(v.serializeMs), socketSendMs: count(v.socketSendMs),
    engineTtftMs: count(v.engineTtftMs), engineGenerationMs: count(v.engineGenerationMs),
    engineServiceTtftMs: count(v.engineServiceTtftMs), engineServiceSamplingMs: count(v.engineServiceSamplingMs),
    queueWaitMs: count(v.queueWaitMs), dispatchPrepMs: count(v.dispatchPrepMs),
    assemblyMs: count(v.assemblyMs), mcpDiscoveryMs: count(v.mcpDiscoveryMs),
    promptPrepMs: count(v.promptPrepMs), durableTurnMs: count(v.durableTurnMs),
    speechEagerness: oneOf(v.speechEagerness, ['low', 'medium', 'high'] as const),
    screenReplies: typeof v.screenReplies === 'boolean' ? v.screenReplies : undefined,
    speechDurationMs: count(v.speechDurationMs), micIdleMs: count(v.micIdleMs),
    inputLagMs: count(v.inputLagMs), delegationLagMs: count(v.delegationLagMs),
    ipcMs: count(v.ipcMs), rtcRttMs: count(v.rtcRttMs),
    ...(kind === 'voice_video' && {
      videoStage: oneOf(v.videoStage, ['sample', 'final'] as const),
      videoWire: oneOf(v.videoWire, ['jpeg', 'duplex', 'map', 'rtc'] as const),
      framesSent: count(v.framesSent), framesReused: count(v.framesReused), changeSheetsSent: count(v.changeSheetsSent),
      freshFramesSent: count(v.freshFramesSent), videoFreshLimitFps: rate(v.videoFreshLimitFps), videoFreshFps: rate(v.videoFreshFps),
      videoIntervalMs: count(v.videoIntervalMs), videoIntervalFrames: count(v.videoIntervalFrames),
      videoLimitFps: rate(v.videoLimitFps), videoTargetFps: rate(v.videoTargetFps), videoMeasuredFps: rate(v.videoMeasuredFps),
      videoFirstAt: count(v.videoFirstAt), videoLastAt: count(v.videoLastAt), videoFrameAttempts: count(v.videoFrameAttempts),
    }),
    imagePrepareMs: count(v.imagePrepareMs), imageResolveMs: count(v.imageResolveMs), imageToSendMs: count(v.imageToSendMs),
    filePreparationMs: count(v.filePreparationMs), inlineImages: count(v.inlineImages), fileImages: count(v.fileImages),
    missingImageDimensions: count(v.missingImageDimensions), estimatedImageTokens: count(v.estimatedImageTokens),
    closeCode: count(v.closeCode), steerBytes: count(v.steerBytes),
    steerState: oneOf(v.steerState, steeringStates),
    request: reference(v.request), connection: reference(v.connection), steerInput: reference(v.steerInput),
    steerFrame: reference(v.steerFrame), steerId: reference(v.steerId), response: reference(v.response),
    parentResponse: reference(v.parentResponse), comparisonResponse: reference(v.comparisonResponse),
    steerImages: count(v.steerImages), steerItems: count(v.steerItems),
    voiceDelegated: typeof v.voiceDelegated === 'boolean' ? v.voiceDelegated : undefined,
    thinkingTier: oneOf(v.thinkingTier, ['off', 'low', 'mid', 'high', 'xhigh', 'max'] as const),
    reasoningEffort: oneOf(v.reasoningEffort, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const),
    voiceStage: oneOf(v.voiceStage, ['utterance', 'requested', 'invalid_arguments', 'accepted', 'rejected',
      'ack_requested', 'ack_silent', 'conversation', 'listening',
      'interrupted', 'exception', 'result', 'feedback_spoken', 'feedback_requested', 'feedback_silent', 'assistant_caption',
      'stale_input', 'source_changed', 'window_ready', 'window_stale', 'correction_pending',
      'desktop_hold', 'visual_prepared', 'named_buttons', 'desktop_bound', 'input_bound', 'frame_refresh',
      'prewarm_started', 'prewarm_completed',
      'cancel_requested', 'cancel_result'] as const),
    frameRefresh: kind === 'voice_delegation' && v.voiceStage === 'frame_refresh'
      ? oneOf(v.frameRefresh, ['updated', 'unchanged', 'timeout', 'cancelled', 'delivery_failed'] as const) : undefined,
    voiceDelivery: oneOf(v.voiceDelivery, ['started', 'steered', 'queued', 'already_in_progress', 'hangup_requested', 'pause', 'resume', 'gesture', 'conversation'] as const),
    referenceChars: count(v.referenceChars),
    responseMode: oneOf(v.responseMode, ['full', 'delta', 'automatic'] as const),
    responseReason: oneOf(v.responseReason, ['no_previous_response', 'options_changed', 'history_changed', 'context_changed', 'matched', 'steered'] as const),
    responseStatus: oneOf(v.responseStatus, ['completed', 'failed', 'incomplete'] as const),
    incompleteReason: oneOf(v.incompleteReason, ['steered', 'interrupted', 'max_output_tokens', 'content_filter', 'reasoning_deadline_exceeded'] as const),
    cacheStatus: oneOf(v.cacheStatus, ['cache_hit', 'cache_miss', 'unavailable', 'comparison_response_not_found'] as const),
    cacheReason: oneOf(v.cacheReason, cacheReasons),
    reasoningTierChange,
    cacheRead: paired ? cacheRead : undefined, cacheWrite: count(v.cacheWrite), cacheWrite30m: count(v.cacheWrite30m), cacheWrite12h: count(v.cacheWrite12h),
    receiptInput: count(v.receiptInput), receiptOutput: count(v.receiptOutput),
    cacheInput: paired ? cacheInput : undefined,
    cacheWriteEvidence: oneOf(v.cacheWriteEvidence, ['reported', 'missing', 'invalid'] as const),
    geminiWriteMode: oneOf(v.geminiWriteMode, ['auto', 'off'] as const),
    geminiWriteRate: oneOf(v.geminiWriteRate, ['base', 'disabled', '1.25x'] as const),
    vertexIdSource: oneOf(v.vertexIdSource, ['x-goog-request-id', 'responseId'] as const),
    declared_wait_ms: count(v.declared_wait_ms), pointer_anim_ms: count(v.pointer_anim_ms),
    input_dwell_ms: count(v.input_dwell_ms), post_settle_ms: count(v.post_settle_ms),
    capture_readback_ms: count(v.capture_readback_ms), resize_encode_ms: count(v.resize_encode_ms),
    host_ipc_and_persist_ms: count(v.host_ipc_and_persist_ms),
    desktop_host_ms: count(v.desktop_host_ms), desktop_plugin_ms: count(v.desktop_plugin_ms),
    desktop_elevation_ms: count(v.desktop_elevation_ms), desktop_approval_ms: count(v.desktop_approval_ms),
    desktop_queue_ms: count(v.desktop_queue_ms), desktop_lease_ms: count(v.desktop_lease_ms),
    desktop_pause_ms: count(v.desktop_pause_ms), desktop_wait_ms: count(v.desktop_wait_ms),
    sidecar_dispatch_ms: count(v.sidecar_dispatch_ms), sidecar_response_ms: count(v.sidecar_response_ms),
    guide_present_ms: count(v.guide_present_ms), first_argument_ms: count(v.first_argument_ms),
    annotationCount: count(v.annotationCount),
    durationMs: count(v.durationMs), delayMs: count(v.delayMs), inputTokens: count(v.inputTokens),
    outputTokens: count(v.outputTokens), reasoningTokens: count(v.reasoningTokens), lost: count(v.lost),
  }
}

export type DiagnosticEvent = NonNullable<ReturnType<typeof projectDiagnostic>>
export type DiagnosticInput = { kind: DiagnosticEvent['kind']; vertexSupportId?: unknown }
  & Partial<Record<Exclude<keyof DiagnosticEvent, 'time' | 'kind'>, unknown>>
