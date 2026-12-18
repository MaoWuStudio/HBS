// SPDX-License-Identifier: MPL-2.0
export interface ProviderPromptPayload<TPromptEnvelopeSnapshot = unknown> {
  /** Model-visible provider system prompt text. */
  systemPrompt?: string
  /** UTF-16 length of the contiguous reusable system prefix; the rest stays authoritative. */
  systemPromptCachePrefixLength?: number
  /**
   * Text-free diagnostic/readback metadata for the main dispatch PromptEnvelope.
   * Provider adapters must keep using `systemPrompt` for model-visible text and
   * must not serialize this snapshot into provider requests or conversation
   * messages unless a future provider explicitly accepts a typed envelope.
   */
  promptEnvelopeSnapshot?: TPromptEnvelopeSnapshot
}

export function projectProviderPromptPayload<TPromptEnvelopeSnapshot>(
  input: ProviderPromptPayload<TPromptEnvelopeSnapshot> & { systemPrompt: string },
): ProviderPromptPayload<TPromptEnvelopeSnapshot> & { systemPrompt: string }
export function projectProviderPromptPayload<TPromptEnvelopeSnapshot>(
  input: ProviderPromptPayload<TPromptEnvelopeSnapshot>,
): ProviderPromptPayload<TPromptEnvelopeSnapshot>
export function projectProviderPromptPayload<TPromptEnvelopeSnapshot>(
  input: ProviderPromptPayload<TPromptEnvelopeSnapshot>,
): ProviderPromptPayload<TPromptEnvelopeSnapshot> {
  return {
    systemPrompt: input.systemPrompt,
    ...(input.systemPromptCachePrefixLength === undefined
      ? {} : { systemPromptCachePrefixLength: input.systemPromptCachePrefixLength }),
    ...(input.promptEnvelopeSnapshot ? { promptEnvelopeSnapshot: input.promptEnvelopeSnapshot } : {}),
  }
}
