// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import type { RuntimePromptSnapshot } from '../runtimeTrace'
import type {
  RuntimeCapabilityDiagnosticOrderAnchor,
  RuntimeCapabilityExecutionBridgePayload,
} from './runtimeCapabilityExecutionBridgePayload'
import { buildRuntimeCapabilityModelVisibleResult } from '../../providers/runtimeCapabilityResultTranscript'
import {
  createRuntimeCapabilityTraceSnapshot,
  describeRuntimeCapabilityFailure,
  extractFrozenDisplayFields,
  readRuntimeCommandTaskTraceSummary,
  summarizeRuntimeCapabilityOutput,
} from './runtimeCapabilityTraceProjection'

export interface RuntimeCapabilitySystemDiagnosticInput {
  readonly payload: RuntimeCapabilityExecutionBridgePayload
  readonly messageId: string
  readonly attachedToMessageId?: string
  readonly promptSnapshot?: RuntimePromptSnapshot
  readonly orderAnchor?: RuntimeCapabilityDiagnosticOrderAnchor
}

export type RuntimeCapabilitySystemDiagnosticMessage = Pick<
  ChatMessage,
  'id' | 'role' | 'content' | 'timestamp' | 'isComplete' | 'meta'
>

function normalizeTimestampMs(value: RuntimeCapabilityExecutionBridgePayload['timestamp']): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  throw new Error('runtime_capability_diagnostic_timestamp_invalid')
}

/**
 * Builds the canonical persisted diagnostic from the same Host-created payload
 * that is projected live to the Renderer. No Renderer labels or timestamps are
 * accepted at this boundary.
 */
export function buildRuntimeCapabilitySystemDiagnostic(
  input: RuntimeCapabilitySystemDiagnosticInput,
): RuntimeCapabilitySystemDiagnosticMessage {
  const { payload } = input
  const timestamp = normalizeTimestampMs(payload.timestamp)
  const baseOutputSummary = summarizeRuntimeCapabilityOutput(payload.output)
  const frozenDisplayFields = extractFrozenDisplayFields(payload.output)
  const displayCommand = typeof payload.display_input?.command === 'string'
    && payload.display_input.command.trim()
    ? payload.display_input.command.trim()
    : undefined
  const displayInputFields = payload.capability_name === 'run_command' && displayCommand
    ? { displayCommand }
    : {}
  const outputSummary = baseOutputSummary
    || Object.keys(frozenDisplayFields).length > 0
    || Object.keys(displayInputFields).length > 0
    ? { ...(baseOutputSummary ?? {}), ...frozenDisplayFields, ...displayInputFields }
    : undefined
  const commandTask = readRuntimeCommandTaskTraceSummary(outputSummary)
  const isBackgroundTaskHandoff = commandTask?.backgrounded === true
    || commandTask?.taskStatus === 'backgrounded'
    || commandTask?.taskStatus === 'running'
  const statusLabel = isBackgroundTaskHandoff
    ? '后台托管'
    : payload.ok
      ? '完成'
      : '失败'
  const content = isBackgroundTaskHandoff
    ? `Runtime capability 已转入后台任务：${payload.capability_name}${commandTask?.taskId ? `（${commandTask.taskId}）` : ''}`
    : payload.ok
      ? `Runtime capability 执行完成：${payload.capability_name}`
      : `Runtime capability ${statusLabel}：${payload.capability_name}${payload.error ? `。${payload.error}` : ''}`
  const diagnostic = describeRuntimeCapabilityFailure(payload)
  let modelVisibleResult
  if (input.attachedToMessageId) {
    try {
      modelVisibleResult = buildRuntimeCapabilityModelVisibleResult({
        messageId: input.attachedToMessageId,
        chainItemId: input.messageId,
        capabilityId: payload.capability_id,
        capabilityName: payload.capability_name,
        capabilityKind: payload.capability_kind,
        status: payload.status,
        ok: payload.ok,
        recordedAt: timestamp,
        output: payload.output,
      })
    } catch {
      modelVisibleResult = undefined
    }
  }
  const runtimeTraceSnapshot = {
    ...createRuntimeCapabilityTraceSnapshot(payload),
    ...(input.promptSnapshot ? { prompt: input.promptSnapshot } : {}),
  }

  return {
    id: input.messageId,
    role: 'system',
    content,
    timestamp,
    isComplete: true,
    meta: {
      runtimeCapabilityExecution: {
        id: input.messageId,
        attachmentState: input.attachedToMessageId ? 'assistant' : 'standalone',
        ...(input.attachedToMessageId
          ? { attachedToMessageId: input.attachedToMessageId }
          : {}),
        ...(input.orderAnchor ? { orderAnchor: input.orderAnchor } : {}),
        capabilityId: payload.capability_id,
        capabilityName: payload.capability_name,
        capabilityKind: payload.capability_kind,
        status: payload.status,
        ok: payload.ok,
        durationMs: payload.duration_ms,
        error: payload.error,
        recoveryPolicy: payload.recovery_policy,
        runtimeEventDraft: payload.runtime_event_draft,
        auditEvents: payload.audit_events,
        dispatch: payload.dispatch,
        outputSummary,
        ...(modelVisibleResult ? { modelVisibleResult } : {}),
        ...(payload.provider_tool_call_ref
          ? { providerToolCallRef: payload.provider_tool_call_ref }
          : {}),
        diagnostic,
      },
      runtimeTraceSnapshot,
    },
  }
}
