// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import type { HarnessContextCheckpoint } from '@hongbaoshu/harness-core'
import type { ContextCompactionFold } from '@shared/chat/workbenchMessageProtocol'
import {
  createHarnessCoreContextCompactionFoldFromCheckpoint,
  findHarnessCoreContextCompactionAssistantAnchor,
} from '../../harness/compaction/context-compaction-projection'
import { getDb } from '../../persistence/database/app-database'
import { emitMessageMetadataChunk } from '../dispatch/chat-dispatch-support'

function resolvePersistedContextCompactionAnchor(
  sessionId: string,
  checkpoint: HarnessContextCheckpoint,
): string | undefined {
  const database = getDb()
  return database.transaction(() => {
    const assistants = database.prepare(`SELECT id, role FROM messages WHERE session_id = ?
      AND role = 'assistant' AND is_complete = 1 ORDER BY history_sequence`).all(sessionId) as { id: string; role: 'assistant' }[]
    return findHarnessCoreContextCompactionAssistantAnchor(checkpoint, assistants)
  })()
}

export function projectHarnessCoreContextCompactionFold(
  checkpoint: HarnessContextCheckpoint,
): ContextCompactionFold {
  return createHarnessCoreContextCompactionFoldFromCheckpoint(checkpoint)
}

export function createHarnessCoreContextCompactionObserver(input: Readonly<{
  win: BrowserWindow | null
  sessionId: string
  responseRoutingMeta: Record<string, unknown>
  emitResponses: boolean
  resolveAnchorMessageId?: (checkpoint: HarnessContextCheckpoint) => string | undefined
}>): (checkpoint: HarnessContextCheckpoint) => void {
  return (checkpoint) => {
    try {
      const anchorMessageId = input.resolveAnchorMessageId
        ? input.resolveAnchorMessageId(checkpoint)
        : resolvePersistedContextCompactionAnchor(input.sessionId, checkpoint)
      emitMessageMetadataChunk(input.win, {
        sessionId: input.sessionId,
        responseRoutingMeta: {
          ...input.responseRoutingMeta,
          ...(anchorMessageId ? { messageId: anchorMessageId } : {}),
        },
        emitResponses: input.emitResponses,
        projectionOnly: true,
        meta: {
          contextCompactionFold: projectHarnessCoreContextCompactionFold(checkpoint),
        },
      })
    } catch (error) {
      console.warn('[ChatHandler] Failed to project Harness Core context compaction:', error)
    }
  }
}
