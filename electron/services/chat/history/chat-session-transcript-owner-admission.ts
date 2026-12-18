// SPDX-License-Identifier: MPL-2.0
import { getDb } from '../../persistence/database/app-database'
import {
  assertHarnessSessionTranscriptOwnerInDatabase,
  type HarnessSessionTranscriptOwner,
} from '../../persistence/database/harness-session-transcript-owner'

export type { HarnessSessionTranscriptOwner }

export class ChatSessionTranscriptOwnerUnavailableError extends Error {
  constructor() {
    super('chat_session_transcript_owner_unavailable')
    this.name = 'ChatSessionTranscriptOwnerUnavailableError'
  }
}

export function assertAdmittedChatSessionTranscriptOwner(
  sessionId: string,
  admittedOwner: HarnessSessionTranscriptOwner,
): void {
  try {
    assertHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId, admittedOwner)
  } catch {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
}
