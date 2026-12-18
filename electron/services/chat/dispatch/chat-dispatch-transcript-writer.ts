// SPDX-License-Identifier: MPL-2.0
import type { HarnessCoreMigrationScope } from '@shared/providers/executionRoute'

import type { HarnessSessionTranscriptOwner } from '../history/chat-session-transcript-owner-admission'
import type { AdmittedChatTranscriptLifecycle } from './chat-dispatch-transcript-lifecycle'

export type ChatDispatchTranscriptWriter = 'harness_core' | 'legacy'

export class ChatSessionCoreRouteUnsupportedError extends Error {
  readonly code = 'chat_session_core_route_unsupported' as const

  constructor() {
    super('chat_session_core_route_unsupported')
    this.name = 'ChatSessionCoreRouteUnsupportedError'
  }
}

/**
 * Selects the one transcript writer for a turn without mutating either store.
 * Compatibility owners are sticky. Native-model legacy sessions fail closed;
 * selecting a writer never reconstructs or imports their historical transcript.
 */
export function selectChatDispatchTranscriptWriter(input: Readonly<{
  observedOwner: HarnessSessionTranscriptOwner
  eligibleForHarnessCore: boolean
  allowUnassignedCoreClaim: boolean
  migrationScope: HarnessCoreMigrationScope
}>): ChatDispatchTranscriptWriter {
  if (input.observedOwner === 'legacy') {
    if (input.migrationScope === 'legacy_compatibility') return 'legacy'
    throw new ChatSessionCoreRouteUnsupportedError()
  }
  if (input.observedOwner === 'core_v1') {
    if (input.migrationScope === 'core_required' && input.eligibleForHarnessCore) {
      return 'harness_core'
    }
    throw new ChatSessionCoreRouteUnsupportedError()
  }
  if (input.migrationScope === 'legacy_compatibility') return 'legacy'
  if (input.eligibleForHarnessCore && input.allowUnassignedCoreClaim) {
    return 'harness_core'
  }
  // A newly admitted native-model session must not permanently fall through
  // to the legacy transcript when one Core precondition is absent. Keeping it
  // unassigned makes the failure retryable after the capability is supported.
  throw new ChatSessionCoreRouteUnsupportedError()
}

export interface AdmittedChatTranscriptWriterSelection {
  select(eligibleForHarnessCore: boolean): ChatDispatchTranscriptWriter
  selectForProductMutation(): 'selected' | 'core_route_unsupported'
}

/** Keeps one dispatch's current owner and selected writer on a single seam. */
export function createAdmittedChatTranscriptWriterSelection(input: Readonly<{
  transcriptLifecycle: AdmittedChatTranscriptLifecycle
  allowUnassignedCoreClaim: boolean
  migrationScope: HarnessCoreMigrationScope
}>): Readonly<AdmittedChatTranscriptWriterSelection> {
  const select = (eligibleForHarnessCore: boolean) => {
    if (input.transcriptLifecycle.selectedWriter) {
      return input.transcriptLifecycle.selectedWriter
    }
    const writer = selectChatDispatchTranscriptWriter({
      observedOwner: input.transcriptLifecycle.observedOwner,
      eligibleForHarnessCore,
      allowUnassignedCoreClaim: input.allowUnassignedCoreClaim,
      migrationScope: input.migrationScope,
    })
    if (writer === 'legacy') input.transcriptLifecycle.selectLegacyWriter()
    return writer
  }
  return Object.freeze({
    select,
    selectForProductMutation() {
      try {
        select(false)
        return 'selected'
      } catch (error) {
        if (error instanceof ChatSessionCoreRouteUnsupportedError) {
          return 'core_route_unsupported'
        }
        throw error
      }
    },
  })
}
