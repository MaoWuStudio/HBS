// SPDX-License-Identifier: MPL-2.0
import type {
  HarnessCoreTurnCancelledEvent,
  HarnessCoreTurnCompletedEvent,
  HarnessCoreTurnFailedEvent,
  HarnessCoreTurnStartedEvent,
} from '../../harness/model-adapters/harness-model-adapter'
import type { RuntimePromptImage } from '@shared/runtime/context/runtimePromptImage'
import type { ChatUserTurnDraftAttachment, ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import {
  ChatSessionTranscriptOwnerUnavailableError,
  type HarnessSessionTranscriptOwner,
} from '../history/chat-session-transcript-owner-admission'

export interface AdmittedChatPendingUserTurn {
  readonly messageId: string
  readonly displayContent: string
  readonly modelContent: string
  readonly quotes?: readonly ChatUserTurnDraftQuote[]
  readonly attachments?: readonly ChatUserTurnDraftAttachment[]
  readonly images: readonly RuntimePromptImage[]
  readonly hasUnsupportedAttachments: boolean
}

export function assertAdmittedChatCoreTurnStartedAllowed(input: Readonly<{
  observedOwner: HarnessSessionTranscriptOwner
  selectedWriter: 'harness_core' | 'legacy' | undefined
}>): void {
  if (input.selectedWriter === 'legacy' || input.observedOwner === 'legacy') {
    throw new ChatSessionTranscriptOwnerUnavailableError()
  }
}

export interface AdmittedChatTranscriptLifecycle {
  readonly observedOwner: HarnessSessionTranscriptOwner
  readonly selectedWriter: 'harness_core' | 'legacy' | undefined
  readonly coreTerminalCommitted?: boolean
  readonly pendingUserTurn: Readonly<AdmittedChatPendingUserTurn> | undefined
  selectLegacyWriter(): void
  acceptCoreTurnStarted(event: HarnessCoreTurnStartedEvent): void | Promise<void>
  acceptCoreTurnTerminal(event:
    | HarnessCoreTurnCompletedEvent
    | HarnessCoreTurnFailedEvent
    | HarnessCoreTurnCancelledEvent
  ): void | Promise<void>
}
