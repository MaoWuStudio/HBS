// SPDX-License-Identifier: MPL-2.0
import type { SessionLocalRates } from '@shared/providers/providerRateLimits'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { isOfficialGoogleGenerateContentBaseUrl, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { tryReadGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { isGooglePublisherModel, stripGoogleModelPrefix } from '../google-generate-content/endpoint'

type Scope = { provider: string; model?: string; baseUrl?: string; credentialId?: string; sessionId: string }
type Event = { at: number; input?: number }
type Window = { events: Set<Event>; timer?: ReturnType<typeof setTimeout> }
type Route = Pick<SessionLocalRates, 'provider' | 'model' | 'endpointFingerprint' | 'credentialId'>

/** Counts outgoing model requests by start time. Streaming usage is cumulative
 * per request; subsequent chunks replace the known count, never add to it. */
export class GoogleLocalRates {
  private readonly windows = new Map<string, Window>()
  private readonly routes = new Map<string, { key: string; route: Route }>()
  constructor(private readonly changed: (id: string) => void) {}

  begin(scope: Scope, studioProject?: string) {
    const { provider, model, credentialId, sessionId } = scope
    if (!model || !credentialId || !sessionId || (provider !== 'google' && provider !== 'google-vertex')) return
    const endpoint = scope.baseUrl || resolveProviderRouteBaseUrl(provider, undefined)
    const vertex = provider === 'google-vertex' && tryReadGoogleVertexEndpoint(endpoint)
    if (provider === 'google' ? !isOfficialGoogleGenerateContentBaseUrl(endpoint) : !vertex || !isGooglePublisherModel(model)) return
    const key = JSON.stringify([provider, vertex ? ['project', vertex.projectId] : studioProject ? ['project', studioProject] : ['key', credentialId], stripGoogleModelPrefix(model)])
    const route = { provider, model, credentialId, endpointFingerprint: fingerprintProviderEndpoint(endpoint) } as const
    this.routes.set(sessionId, { key, route })
    const window = this.windows.get(key) ?? { events: new Set<Event>() }
    const event: Event = { at: Date.now() }
    window.events.add(event); this.windows.set(key, window)
    if (!window.timer) this.schedule(key, window)
    this.notify(key)
    return (input: unknown) => {
      if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0 || input === event.input || !window.events.has(event)) return
      event.input = input; this.notify(key)
    }
  }
  private notify(key: string) {
    for (const [id, session] of this.routes) if (session.key === key) this.changed(id)
  }
  private schedule(key: string, window: Window) {
    const oldest = window.events.values().next().value
    if (!oldest) { this.windows.delete(key); return }
    window.timer = setTimeout(() => {
      const cutoff = Date.now() - 60_000
      for (const event of window.events) if (event.at <= cutoff) window.events.delete(event)
      this.schedule(key, window); this.notify(key)
    }, Math.max(0, oldest.at + 60_000 - Date.now()))
    window.timer.unref?.()
  }
  read(sessionId: string, model?: string): SessionLocalRates | undefined {
    const session = this.routes.get(sessionId)
    if (!session || model && model !== session.route.model) return
    const events = [...(this.windows.get(session.key)?.events ?? [])].filter(event => event.at > Date.now() - 60_000)
    const known = events.filter(event => event.input !== undefined)
    return { ...session.route, requests: events.length, incomplete: known.length !== events.length,
      inputTokens: known.length || !events.length ? known.reduce((total, event) => total + event.input!, 0) : undefined }
  }
  detach(sessionId: string) { this.routes.delete(sessionId) }
}
