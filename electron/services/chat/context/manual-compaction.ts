// SPDX-License-Identifier: MPL-2.0
import { livePerception } from '../../voice/live-perception-coordinator'
import type { BrowserWindow } from 'electron'
import type {
  ContextCompactionCommandInput,
  ContextCompactionCommandResult,
  ContextCompactionCommandService,
} from '@shared/chat/contextCompactionCommand'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { tryAcquireChatSessionOperation } from '../history/chat-session-operation-admission'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'
import {
  createHarnessCoreContextCompactionFold,
} from '../../harness/compaction/context-compaction-projection'

export function failedCompactionResult(reason: string): ContextCompactionCommandResult {
  return {
    status: 'failed',
    sourceTokens: 0,
    replacementTokens: 0,
    savedTokens: 0,
    reason,
  }
}

function publishManualContextCompactionTelemetry(
  win: BrowserWindow | null,
  sessionId: string,
  result: ContextCompactionCommandResult,
): void {
  if (!win) return
  let contextCompactionFold
  if (result.status === 'compacted' && result.checkpointId && result.summary) {
    try {
      contextCompactionFold = createHarnessCoreContextCompactionFold({
        checkpointId: result.checkpointId,
        summary: result.summary,
        trigger: 'manual',
        createdAt: new Date().toISOString(),
        sourceTokens: result.sourceTokens,
        sourceMessageCount: result.sourceMessageCount,
        sourceProjection: result.sourceProjection,
        replacementTokens: result.replacementTokens,
        durationMs: result.telemetry?.durationMs,
      })
    } catch (error) {
      console.warn(
        '[ContextCompactionCommand] Persisted summary projection was rejected:',
        error,
      )
    }
  }
  const meta = normalizeProviderMessageMetadata({
    ...(result.telemetry ? { contextCompactionTelemetry: result.telemetry } : {}),
    ...(contextCompactionFold ? { contextCompactionFold } : {}),
  })
  if (!meta) return
  emitProtocolMessage(win, {
    type: 'message_metadata',
    meta,
    projectionOnly: true,
    ...(result.anchorMessageId ? { messageId: result.anchorMessageId } : {}),
    isComplete: false,
    sessionId,
  })
}

export async function executeManualCompaction(
  windowGetter: () => BrowserWindow | null,
  contextCompactionCommandService: ContextCompactionCommandService,
  input: ContextCompactionCommandInput,
) {
  const operationAdmission = tryAcquireChatSessionOperation({
    sessionId: input.sessionId,
    owner: 'manual_context_compaction',
  })
  if (!operationAdmission.ok) {
    return failedCompactionResult(
      operationAdmission.activeOwner === 'manual_context_compaction'
        ? 'compaction_already_in_progress'
        : operationAdmission.activeOwner === 'history_mutation'
          ? 'session_history_mutation_in_progress'
          : 'chat_session_dispatch_in_progress',
    )
  }

  const project = (send: (win: BrowserWindow) => void) => {
    try {
      const win = windowGetter()
      if (win) send(win)
    } catch (error) { console.warn('[ContextCompactionCommand] Could not project compaction activity:', error) }
  }
  const phase = (running: boolean) => project(win => emitProtocolMessage(win, {
    type: 'manual_compaction_activity', sessionId: input.sessionId, payload: running,
  }))
  const finishLiveCompaction = input.mode === 'commit' ? livePerception.startCompaction(input.sessionId) : undefined
  let compacted = false
  try {
    if (input.mode === 'commit') phase(true)
    const result = await contextCompactionCommandService.compactContext(input)
    compacted = result.status === 'compacted'
    project(win => publishManualContextCompactionTelemetry(win, input.sessionId, result))
    return result
  } catch (error) {
    console.error('[ContextCompactionCommand] command failed:', error)
    return failedCompactionResult('context_compaction_service_failed')
  } finally {
    finishLiveCompaction?.(compacted)
    operationAdmission.lease.release()
    if (input.mode === 'commit') phase(false)
  }
}
