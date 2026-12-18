// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import { prepareSelectionAiPersistedRunForDeletion } from '../selection-ai-persisted-run-deletion-lifecycle'
import { materializeSessionHistoryRollout } from './session-history-lineage'

type SessionMetadata = Record<string, unknown> | null

export function assertSelectionAiPersistedRunGenericDeletionAllowed(input: Readonly<{
  database: Database.Database
  sessionIds: readonly string[]
  readMetadata: (sessionId: string) => SessionMetadata
}>): void {
  const active: Array<{
    requestId: string
    executionSessionId: string
    runId: string
  }> = []
  for (const sessionId of input.sessionIds) {
    const marker = input.readMetadata(sessionId)?.[
      SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY
    ]
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) continue
    const assistantMessageId = (marker as { assistantMessageId?: unknown }).assistantMessageId
    const terminal = typeof assistantMessageId === 'string'
      ? materializeSessionHistoryRollout(input.database, { sessionId })
        .find((message) => message.id === assistantMessageId)
      : undefined
    if (terminal?.role === 'assistant' && terminal.isComplete) continue
    const requestId = (marker as { requestId?: unknown }).requestId
    const runId = (marker as { runId?: unknown }).runId
    const admittedSessionId = (marker as { sessionId?: unknown }).sessionId
    if (
      typeof requestId !== 'string'
      || requestId === sessionId
      || admittedSessionId !== sessionId
      || typeof runId !== 'string'
      || !runId.trim()
    ) {
      throw new Error('selection_ai_persisted_run_active_deletion_forbidden')
    }
    active.push({ requestId, executionSessionId: sessionId, runId })
  }
  if (active.some((request) => !prepareSelectionAiPersistedRunForDeletion({
    requestId: request.requestId,
    executionSessionId: request.executionSessionId,
    runId: request.runId,
  }))) {
    throw new Error('selection_ai_persisted_run_active_deletion_forbidden')
  }
  for (const request of active) {
    const marker = input.readMetadata(request.executionSessionId)?.[
      SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY
    ] as { assistantMessageId?: unknown } | undefined
    const terminal = typeof marker?.assistantMessageId === 'string'
      ? materializeSessionHistoryRollout(input.database, {
          sessionId: request.executionSessionId,
        })
        .find((message) => message.id === marker.assistantMessageId)
      : undefined
    if (!terminal || terminal.role !== 'assistant' || !terminal.isComplete) {
      throw new Error('selection_ai_persisted_run_active_deletion_forbidden')
    }
  }
}

export function assertSelectionAiPersistedRunGenericHistoryRewriteAllowed(
  metadata: SessionMetadata,
): void {
  if (metadata && Object.prototype.hasOwnProperty.call(
    metadata,
    SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY,
  )) throw new Error('selection_ai_persisted_run_generic_history_rewrite_forbidden')
}
