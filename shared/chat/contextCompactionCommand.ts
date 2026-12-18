// SPDX-License-Identifier: MPL-2.0
import type { ContextCompactionTelemetryMetadata } from '../providers/messageMetadata'
import type { ChatTurnControlRequest } from './chatTurnControl'

export const CONTEXT_COMPACTION_COMMAND_CHANNEL = 'chat:compact-context' as const

export type ContextCompactionCommandMode = 'preview' | 'commit'

export interface ContextCompactionCommandInput {
  sessionId: string
  focusInstruction?: string
  mode: ContextCompactionCommandMode
}

export type ContextCompactionCommandStatus = 'compacted' | 'not_viable' | 'failed'

export interface ContextCompactionCommandResult {
  status: ContextCompactionCommandStatus
  sourceTokens: number
  replacementTokens: number
  savedTokens: number
  checkpointId?: string
  /** Number of canonical transcript messages covered by the persisted checkpoint. */
  sourceMessageCount?: number
  sourceProjection?: 'tool_results'
  /** Final durable checkpoint summary used by the read-only timeline projection. */
  summary?: string
  /** Stable completed-message anchor used only to place the lifecycle projection. */
  anchorMessageId?: string
  reason?: string
  telemetry?: ContextCompactionTelemetryMetadata
}

export interface ContextCompactionCommandService {
  compactContext(input: ContextCompactionCommandInput): Promise<ContextCompactionCommandResult>
}

/** The composer can submit a queue intent along with an apparently idle commit. */
export interface ContextCompactionSubmissionInput extends ContextCompactionCommandInput {
  readonly queueIfBusy?: Extract<ChatTurnControlRequest, { type: 'enqueue' }>
}

export type ContextCompactionSubmissionResult = ContextCompactionCommandResult | { readonly status: 'queued' }

export function parseContextCompactionCommandInput(
  value: unknown,
): ContextCompactionCommandInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
  const mode = record.mode
  if (!sessionId || (mode !== 'preview' && mode !== 'commit')) {
    return null
  }
  if (record.focusInstruction !== undefined && typeof record.focusInstruction !== 'string') return null
  const focusInstruction = record.focusInstruction?.trim()
  return { sessionId, mode, ...(focusInstruction ? { focusInstruction } : {}) }
}
