// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { isJsonObject, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import { inheritProviderRequestFailure } from '../protocol/provider-request-failure'
import { OPENAI_CODEX_DEFAULT_BASE_URL, OPENAI_CODEX_MODEL } from '@shared/providers/providerDefaults'

export const OPENAI_CODEX_PROVIDER = 'openai-codex'
export const OPENAI_CODEX_API = 'openai-codex-responses'

export function sameOpenAICodexModelId(left: string, right: string): boolean {
  return left.replace(/^openai-codex\//u, '') === right.replace(/^openai-codex\//u, '')
}

export const OPENAI_CODEX_TURN_STATE_HEADER = 'x-codex-turn-state'

// Cache affinity is shared by independently owned providers for one durable lineage.
// Sockets, previous_response_id and turn state remain owned by the requesting thread.
export function createOpenAICodexWireSessionHeaders(input: Readonly<{
  sessionId: string
  affinitySessionId: string
  credentialId: string
  baseUrl: string
}>) {
  const { sessionId, affinitySessionId, credentialId } = input
  const endpoint = resolveOpenAICodexResponsesBaseUrl(input.baseUrl)
  const idFor = (id: string) => {
    const digest = createHash('sha256').update(JSON.stringify([OPENAI_CODEX_PROVIDER, endpoint, credentialId, id])).digest('hex')
    return `hbs-codex-v2-${digest}`.slice(0, 64)
  }
  const threadId = idFor(sessionId)
  return {
    'session-id': affinitySessionId === sessionId ? threadId : idFor(affinitySessionId),
    'x-client-request-id': threadId,
    ...(affinitySessionId === sessionId ? {} : { 'thread-id': threadId }),
  }
}

function sanitizeCodexHeaderValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/u.test(trimmed)) return undefined
  return trimmed
}

export function isCodexMetadataEvent(type: unknown): boolean {
  return type === 'response.metadata' || type === 'codex.response.metadata'
}

export function extractOpenAICodexTurnStateFromHeaders(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  if (headers instanceof Headers) {
    return sanitizeCodexHeaderValue(headers.get(OPENAI_CODEX_TURN_STATE_HEADER))
  }
  if (Array.isArray(headers)) return undefined
  for (const [name, rawValue] of Object.entries(headers as Record<string, unknown>)) {
    if (name.toLowerCase() !== OPENAI_CODEX_TURN_STATE_HEADER) continue
    if (typeof rawValue === 'string') return sanitizeCodexHeaderValue(rawValue)
    if (Array.isArray(rawValue) && rawValue.length === 1 && typeof rawValue[0] === 'string') {
      return sanitizeCodexHeaderValue(rawValue[0])
    }
    return undefined
  }
  return undefined
}

export function resolveOpenAICodexResponsesBaseUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '')
  if (base.endsWith('/codex/responses')) return base.slice(0, -'/responses'.length)
  return base.endsWith('/codex') ? base : `${base}/codex`
}

export function resolveOpenAICodexRuntimeModel(
  modelId: string | undefined,
  baseUrl?: string,
) {
  const requestedModelId = modelId ?? OPENAI_CODEX_MODEL
  if (
    typeof requestedModelId !== 'string'
    || !requestedModelId
    || requestedModelId !== requestedModelId.trim()
    || /[\0\r\n]/u.test(requestedModelId)
  ) {
    throw new TypeError('The OpenAI Codex model identity is invalid.')
  }
  const normalized = requestedModelId.replace(/^openai-codex\//, '')
  if (!normalized) throw new TypeError('The OpenAI Codex model identity is empty.')
  return { id: normalized, baseUrl: baseUrl?.trim() || OPENAI_CODEX_DEFAULT_BASE_URL }
}

/** Preserve the upstream diagnostic and routing evidence without exposing authentication material. */
export function redactCodexResponseError(event: HarnessModelEvent, secrets: ReadonlySet<string>): HarnessModelEvent {
  if (event.type !== 'error' && (event.type !== 'metadata' || !isJsonObject(event.metadata.providerProtocolError))) {
    return event
  }

  const redact = (detail: string): string => {
    let text = detail
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, '[REDACTED]')
      .replace(/([?&](?:key|api_key|token|access_token|refresh_token|secret)=)[^&\s"']+/giu, '$1[REDACTED]')
    // Match the longest secret first when a rotated token contains an older token.
    for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
      text = text.replaceAll(secret, '[REDACTED]')
    }
    return text
  }
  if (event.type === 'error') {
    return inheritProviderRequestFailure({
      ...event,
      message: redact(event.message),
      ...(event.code === undefined ? {} : { code: redact(event.code) }),
    }, event)
  }
  const details = event.metadata.providerProtocolError
  if (!isJsonObject(details)) return event
  const redacted = Object.fromEntries(Object.entries(details).map(([key, value]) => [
    key, typeof value === 'string' ? redact(value) : value,
  ]))
  return { ...event, metadata: { ...event.metadata, providerProtocolError: redacted } }
}
