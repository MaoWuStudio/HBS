// SPDX-License-Identifier: MPL-2.0
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'

/** Raw future values remain intact; resolution into a supported enum is a separate operation. */
export function inheritSessionImageGenerationExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.imageGenerationExecution !== undefined) return metadata.imageGenerationExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.imageGenerationExecution !== undefined
    ? profile.imageGenerationExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionSpeechToTextExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.speechToTextExecution !== undefined) return metadata.speechToTextExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.speechToTextExecution !== undefined
    ? profile.speechToTextExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionTextToSpeechExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.textToSpeechExecution !== undefined) return metadata.textToSpeechExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.textToSpeechExecution !== undefined
    ? profile.textToSpeechExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionLiveVoiceExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.liveVoiceExecution !== undefined) return metadata.liveVoiceExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.liveVoiceExecution !== undefined
    ? profile.liveVoiceExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}
