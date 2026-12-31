// SPDX-License-Identifier: MPL-2.0
import { localRealtimeUrl, readLocalLiveRoute, type localLiveProfile } from '@shared/contracts/localLiveVoice'

const chatPath = '/api/chat'

/** The service hosts one model per endpoint. Never put a model ID, system message or key on the query string. */
export function moshiEndpoint(profile: ReturnType<typeof localLiveProfile>) {
  const query = profile.mode === 'personaplex' ? '?' + new URLSearchParams({
    voice_prompt: profile.personaVoice!, text_prompt: profile.personaPrompt!,
  }).toString() : ''
  return (base: string) => {
    if (localRealtimeUrl(base.replace(/^ws(s?):/u, 'http$1:')) !== base) throw new Error('live_voice_endpoint_invalid')
    return base.slice(0, -'/v1/realtime'.length) + chatPath + query
  }
}

export function isMoshiEndpoint(url: string) {
  const [address, query, extra] = url.split('?')
  if (extra !== undefined || !address.endsWith(chatPath)) return false
  const root = address.slice(0, -chatPath.length)
  if (localRealtimeUrl(root.replace(/^ws(s?):/u, 'http$1:')) !== root + '/v1/realtime') return false
  if (query === undefined) return true
  const params = new URLSearchParams(query)
  const voice = params.get('voice_prompt')
  const prompt = params.get('text_prompt')
  return !!voice?.trim() && prompt !== null
    && !!readLocalLiveRoute({ model: 'personaplex', personaVoice: voice, personaPrompt: prompt })
    && query === new URLSearchParams({ voice_prompt: voice, text_prompt: prompt }).toString()
}
