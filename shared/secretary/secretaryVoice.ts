// SPDX-License-Identifier: MPL-2.0
import type { VoiceProviderId } from '../contracts/voiceRouting'

/** Provider-qualified choices coexist with previously saved, unqualified voice IDs. */
export function secretaryVoiceChoice(provider: VoiceProviderId, id: string) {
  return 'hbs-voice/' + provider + '/' + id
}

export function readCallVoice(value: unknown) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const match = /^hbs-voice\/(google|openai|deepseek|xiaomi_mimo|minimax)\/(.+)$/u.exec(raw)
  const family = match?.[1]
  return { family, forProvider: (provider: VoiceProviderId) => family
    ? family === provider ? match?.[2] : undefined
    : raw || undefined }
}
