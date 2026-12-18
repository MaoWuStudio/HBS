// SPDX-License-Identifier: MPL-2.0
export const PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION = 1 as const

export type ProviderToolCallReferenceProtocol =
  | 'openai-compatible'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generate-content'

/**
 * Opaque pointer to one Host-owned Provider transcript transaction.
 *
 * Arguments and results deliberately do not cross this boundary. The Main
 * process resolves the pointer against the canonical transcript before a
 * Provider request is built.
 */
export interface ProviderToolCallReference {
  schemaVersion: typeof PROVIDER_TOOL_CALL_REFERENCE_SCHEMA_VERSION
  authority: 'host-provider-transcript'
  protocol: ProviderToolCallReferenceProtocol
  transcriptKey: string
  turnSequence: number
  toolCallId: string
}
