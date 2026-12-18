// SPDX-License-Identifier: MPL-2.0
const providerNativeToolPolicyBrand: unique symbol = Symbol('provider-native-tool-policy')

export type HostProviderNativeToolPolicy = Readonly<{
  [providerNativeToolPolicyBrand]: true
  mode: 'disabled'
  scope: 'selection-ai' | 'context-compaction'
}>

const issuedPolicies = new WeakSet<object>()

/** Main-only policy token; a structurally similar renderer object has no authority. */
export function issueSelectionAiProviderNativeToolPolicy(): HostProviderNativeToolPolicy {
  const policy = Object.freeze({
    [providerNativeToolPolicyBrand]: true as const,
    mode: 'disabled' as const,
    scope: 'selection-ai' as const,
  })
  issuedPolicies.add(policy)
  return policy
}

/** Main-only text-only policy for disposable context-compaction turns. */
export function issueContextCompactionProviderNativeToolPolicy(): HostProviderNativeToolPolicy {
  const policy = Object.freeze({
    [providerNativeToolPolicyBrand]: true as const,
    mode: 'disabled' as const,
    scope: 'context-compaction' as const,
  })
  issuedPolicies.add(policy)
  return policy
}

export function isProviderNativeToolsDisabled(
  value: unknown,
): value is HostProviderNativeToolPolicy {
  return typeof value === 'object'
    && value !== null
    && issuedPolicies.has(value)
    && (value as Partial<HostProviderNativeToolPolicy>).mode === 'disabled'
    && (
      (value as Partial<HostProviderNativeToolPolicy>).scope === 'selection-ai'
      || (value as Partial<HostProviderNativeToolPolicy>).scope === 'context-compaction'
    )
}

export function isContextCompactionProviderNativeToolPolicy(
  value: unknown,
): value is HostProviderNativeToolPolicy & Readonly<{ mode: 'disabled'; scope: 'context-compaction' }> {
  return typeof value === 'object'
    && value !== null
    && issuedPolicies.has(value)
    && (value as Partial<HostProviderNativeToolPolicy>).mode === 'disabled'
    && (value as Partial<HostProviderNativeToolPolicy>).scope === 'context-compaction'
}

export function resolveHostPromptCacheKeySessionId(input: Readonly<{
  sessionId?: string
  hostPromptCacheKeySessionId?: string
  hostProviderNativeToolPolicy?: unknown
}>): string | undefined {
  const sessionId = input.sessionId?.trim() || undefined
  const compactionSessionId = input.hostPromptCacheKeySessionId?.trim()
  return compactionSessionId
    && isContextCompactionProviderNativeToolPolicy(input.hostProviderNativeToolPolicy)
    ? compactionSessionId
    : sessionId
}
