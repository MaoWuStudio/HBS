// SPDX-License-Identifier: MPL-2.0

const MODERN_OPENAI_GPT_MODEL_RE = /^gpt-(?:[6-9]|\d{2,})(?:[.-]|$)/u
const EXPLICIT_OPENAI_PREFIX_CACHE_NAMED_MODEL_RE = /^gpt-daybreak(?:[.-]|$)/u
const NATIVE_APPLY_PATCH_MODEL_RE = /^(?:gpt-(?:[5-9]|\d{2,})(?:[.-]|$)|gpt-daybreak-|codex-auto-review$)/u
const UNSUPPORTED_APPLY_PATCH_VARIANT_RE = /(?:^|-)chat-latest$|(?:^|-)oss(?:$|-)/u
const LEGACY_NON_PATCH_OPENAI_MODEL_RE = /^(?:(?:chat)?gpt-[1-4](?:[.-]|o(?:[.-]|$)|$)|o[1-4](?:[.-]|$))/u
const NON_OPENAI_MODEL_FAMILY_RE = /^(?:claude(?:[.-]|$)|gemini(?:[.-]|$)|gemma(?:[.-]|$)|nano-banana(?:[.-]|$)|learnlm(?:[.-]|$)|genie(?:[.-]|$)|deepseek(?:[.-]|$)|qwen|qwq(?:[.-]|$)|kimi(?:[.-]|$)|glm(?:[.-]|$)|minimax(?:[.-]|$)|grok(?:[.-]|$)|llama|mistral|mixtral|pixtral|command-r|nova-|ernie|doubao|step-|hunyuan|yi-)/u

/**
 * Strips HBS synthetic channel prefixes (`api_<provider>::`) and any leading
 * gateway/vendor path segments (`opencode/`, `openrouter/openai/`,
 * `publishers/anthropic/models/`, etc.), while preserving original casing and
 * trailing routing/version modifiers (`:free`, `:8b`, `@default`) for display
 * and exact pattern matching.
 */
export function stripModelNamespacePrefix(model: string | null | undefined): string {
  const trimmed = (model ?? '').trim()
  if (!trimmed) return ''
  const withoutChannelPrefix = trimmed.replace(/^api_[^:]+::/iu, '')
  const slash = withoutChannelPrefix.lastIndexOf('/')
  if (slash >= 0 && slash < withoutChannelPrefix.length - 1) {
    return withoutChannelPrefix.slice(slash + 1).trim()
  }
  return withoutChannelPrefix
}

/**
 * Produces the lowercased canonical bare model slug for capability, family,
 * and protocol classification by removing leading namespace prefixes and
 * trailing routing/version tags (`:free`, `:nitro`, `@default`, `@20250929`).
 */
export function normalizeCanonicalModelSlug(model: string | null | undefined): string {
  const bare = stripModelNamespacePrefix(model).toLowerCase()
  if (!bare) return ''
  const fineTunedBase = /^ft:([^:@\s]+)(?::|$)/u.exec(bare)
  if (fineTunedBase?.[1]) return fineTunedBase[1].trim()
  const suffixIndex = bare.search(/[@:]/u)
  return suffixIndex > 0 ? bare.slice(0, suffixIndex).trim() : bare
}

export function isModernOpenAIGptModel(model: string | null | undefined): boolean {
  const slug = normalizeCanonicalModelSlug(model)
  return Boolean(slug) && MODERN_OPENAI_GPT_MODEL_RE.test(slug)
}

/**
 * OpenAI models that support GPT-5.6+ explicit prefix breakpoints (`developer`
 * message placement, `prompt_cache_breakpoint`, and `prompt_cache_options`).
 */
export function supportsExplicitOpenAIPrefixCachingModel(model: string | null | undefined): boolean {
  const slug = normalizeCanonicalModelSlug(model)
  if (!slug) return false
  if (EXPLICIT_OPENAI_PREFIX_CACHE_NAMED_MODEL_RE.test(slug)) return true
  const version = /^gpt-(\d+)(?:\.(\d+))?(?:[.-]|$)/u.exec(slug)
  if (!version) return false
  const major = Number(version[1])
  const minor = Number(version[2] ?? 0)
  return major > 5 || (major === 5 && minor >= 6)
}

/**
 * Models aligned on OpenAI's `apply_patch` patch-envelope format (GPT-5+,
 * GPT-6+, GPT-Daybreak, and `codex-auto-review`), excluding chat-only and
 * open-weight variants that were not trained for this grammar.
 */
export function supportsNativeApplyPatchModel(model: string | null | undefined): boolean {
  const slug = normalizeCanonicalModelSlug(model)
  if (!slug || UNSUPPORTED_APPLY_PATCH_VARIANT_RE.test(slug)) return false
  return NATIVE_APPLY_PATCH_MODEL_RE.test(slug)
}

/**
 * Recognizable non-OpenAI model families by canonical bare slug.
 */
export function isNonOpenAIModelFamily(model: string | null | undefined): boolean {
  const slug = normalizeCanonicalModelSlug(model)
  return Boolean(slug) && NON_OPENAI_MODEL_FAMILY_RE.test(slug)
}

/**
 * Recognizable models that should not inherit OpenAI channel `apply_patch`
 * defaults even when routed through an OpenAI-named channel (e.g. a relay
 * configured on the OpenAI preset, or legacy/non-patch OpenAI models).
 */
export function isExplicitNonPatchModel(model: string | null | undefined): boolean {
  const slug = normalizeCanonicalModelSlug(model)
  if (!slug) return false
  return UNSUPPORTED_APPLY_PATCH_VARIANT_RE.test(slug)
    || LEGACY_NON_PATCH_OPENAI_MODEL_RE.test(slug)
    || NON_OPENAI_MODEL_FAMILY_RE.test(slug)
}
