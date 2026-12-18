// SPDX-License-Identifier: MPL-2.0
export const PROVIDER_INPUT_TOKEN_COUNT_SOURCES = Object.freeze([
  'provider_usage',
  'provider_count_api',
  'utf8_approximation',
  'gemini_local_estimate',
  'claude_local_estimate',
  // Historical Codex counts remain readable.
  'codex_utf8_approximation',
] as const)

/** Provenance of one provider-visible input token count or estimate. */
export type ProviderInputTokenCountSource =
  (typeof PROVIDER_INPUT_TOKEN_COUNT_SOURCES)[number]
