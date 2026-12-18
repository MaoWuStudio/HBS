// SPDX-License-Identifier: MPL-2.0
import type { ModelCapabilityProbe, ModelPromptProfile } from './types'

export function probeFromModelProfile(profile: ModelPromptProfile): ModelCapabilityProbe {
  return {
    hasNativeReasoningField: profile.reasoningMode === 'native-reasoning-field',
    hasHiddenReasoningTokens: profile.reasoningMode === 'hidden-provider',
    acceptsAssistantPrefill: profile.supportsAssistantPrefill,
    acceptsSystemMessages: profile.supportsSystemMessages,
    acceptsNativeTools: profile.toolMode === 'native-tools',
    contextCacheGranularity: profile.contextCacheGranularity ?? inferContextCacheGranularity(profile),
  }
}

export function inferContextCacheGranularity(
  profile: Pick<ModelPromptProfile, 'provider' | 'model' | 'toolMode'>,
): ModelCapabilityProbe['contextCacheGranularity'] {
  if (profile.toolMode === 'cli-adapter') {
    return 'none'
  }
  const provider = profile.provider.toLowerCase()
  const model = profile.model.toLowerCase()
  if (provider.includes('anthropic') || provider.includes('claude') || model.includes('claude')) {
    return 'message-block'
  }
  if (
    provider.includes('deepseek')
    || model.includes('deepseek')
    || provider.includes('google')
    || provider.includes('gemini')
    || model.includes('gemini')
  ) {
    return 'string-prefix'
  }
  return 'none'
}
