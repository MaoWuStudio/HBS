// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../../runtime/runtimeUrl'

export interface GoogleVertexEndpoint {
  origin: string
  baseUrl: string
  projectId: string
  location: string
}

function vertexHost(location: string) {
  if (location === 'global') return 'aiplatform.googleapis.com'
  if (location === 'us' || location === 'eu') return `aiplatform.${location}.rep.googleapis.com`
  return `${location}-aiplatform.googleapis.com`
}

/** A Cloud credential must never be sent to the AI Studio endpoint or a relay. */
export function readGoogleVertexEndpoint(value: string | undefined): GoogleVertexEndpoint {
  const url = parseRuntimeUrl(value ?? '')
  if (!url) throw new Error('google_vertex_endpoint_invalid')
  const resource = /^\/v1(?:beta1)?\/projects\/([^/]+)\/locations\/([^/]+)\/endpoints\/openapi\/?$/.exec(url.pathname)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || (url.port && url.port !== '443')
    || !resource || !resource[1] || !resource[2] || !/^[a-z0-9-]+$/u.test(resource[2])) {
    throw new Error('google_vertex_endpoint_invalid')
  }
  const location = resource[2]
  // Retain explicitly saved pre-REP addresses in their own location. Never
  // redirect a credential to a different host when parsing an existing URL.
  const legacy = (location === 'us' || location === 'eu') && url.hostname === `${location}-aiplatform.googleapis.com`
  if (!legacy && url.hostname !== vertexHost(location)) {
    throw new Error('google_vertex_endpoint_invalid')
  }
  return {
    origin: `${url.protocol}//${url.hostname}`,
    baseUrl: url.toString().replace(/\/$/, ''),
    projectId: resource[1],
    location,
  }
}

export function tryReadGoogleVertexEndpoint(value: string | undefined): GoogleVertexEndpoint | undefined {
  if (!value?.trim()) return undefined
  try { return readGoogleVertexEndpoint(value.trim()) } catch { return undefined }
}

export function googleVertexBaseUrl(projectId: string, location = 'global'): string {
  return `https://${vertexHost(location)}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/endpoints/openapi`
}

/** Vertex serves publisher-qualified Claude IDs alongside Google's own models. */
export function stripGoogleVertexAnthropicModelPrefix(model: string): string {
  return model.trim().replace(/^(?:publishers\/anthropic\/models\/|anthropic\/)/iu, '')
}

export function isGoogleVertexAnthropicModel(model: string | null | undefined): boolean {
  const trimmed = model?.trim()
  if (!trimmed) return false
  if (/^(?:publishers\/anthropic\/models\/|anthropic\/)/iu.test(trimmed)) {
    const bare = stripGoogleVertexAnthropicModelPrefix(trimmed)
    return Boolean(bare) && !bare.includes('/')
  }
  return !trimmed.includes('/') && /^claude-/iu.test(trimmed)
}
