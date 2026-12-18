// SPDX-License-Identifier: MPL-2.0
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'

export function createProviderThinkingProjectionDiagnostic(
  emit: (metadata: ProviderMessageMetadata) => void,
) {
  let chunksReceived = 0
  let charsReceived = 0
  let chunksForwarded = 0
  let emitted = false

  return {
    observe(content: string, forwarded: boolean) {
      if (!content) return
      chunksReceived += 1
      charsReceived += content.length
      if (forwarded) chunksForwarded += 1
    },
    emit() {
      if (emitted || chunksReceived === 0) return
      const projectionForwarded = chunksForwarded > 0
      emitted = true
      emit({
        providerReasoningDiagnostic: {
          source: 'chat_handler',
          stage: 'projection',
          projectionReceived: true,
          projectionForwarded,
          ...(!projectionForwarded
            ? { projectionPolicy: 'raw_provider_thinking_not_forwarded_to_chat' as const }
            : {}),
          thinkingChunkCount: chunksReceived,
          reasoningCharCount: charsReceived,
        },
      })
    },
  }
}
