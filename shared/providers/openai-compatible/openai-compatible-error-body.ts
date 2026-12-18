// SPDX-License-Identifier: MPL-2.0
import { parseProviderErrorBody, providerErrorEnvelope } from '../provider-error-body'

/**
 * Google's OpenAI-compatible endpoint returns error bodies as a JSON array
 * (`[{"error":{...}}]`). The OpenAI SDK only reads a top-level `error` object
 * and otherwise reports "<status> status code (no body)", hiding the server's
 * reason. This transport shim rewrites such bodies before the SDK parses them.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

interface ErrorBodyResponse {
  readonly ok: boolean
  readonly status: number
  readonly statusText: string
  readonly body: unknown
  readonly headers: unknown
  text(): Promise<string>
}

interface ErrorBodyHeaders {
  delete(name: string): void
}

interface ErrorBodyResponseRuntime<Response extends ErrorBodyResponse> {
  Headers: new(headers: Response['headers']) => ErrorBodyHeaders
  Response: new(body: string, init: { status: number; statusText: string; headers: ErrorBodyHeaders }) => Response
}

/** Returns a replacement body, or undefined when the SDK can already read it. */
export function normalizeOpenAICompatibleErrorBody(text: string): string | undefined {
  const parsed = parseProviderErrorBody(text)
  if (parsed === undefined) return undefined
  const candidate = providerErrorEnvelope(parsed)
  if (!isRecord(candidate)) {
    return JSON.stringify({ error: { message: text.trim() || `${parsed}` } })
  }
  if (candidate.error !== undefined && candidate.error !== null) {
    return text.trimStart().startsWith('{') && !Array.isArray(parsed) ? undefined : JSON.stringify(candidate)
  }
  return JSON.stringify({ error: candidate })
}

/** Wraps a fetch so every HTTP error response carries an SDK-readable `error` object. */
export function withOpenAICompatibleErrorBodyNormalization<Input, Init, Response extends ErrorBodyResponse>(
  fetchImpl: (input: Input, init?: Init) => Promise<Response>,
): (input: Input, init?: Init) => Promise<Response> {
  return async (input, init) => {
    const response = await fetchImpl(input, init)
    if (response.ok || response.status < 400 || response.status > 599 || !response.body) return response
    let text: string
    try {
      text = await response.text()
    } catch {
      return response
    }
    const runtime = globalThis as typeof globalThis & ErrorBodyResponseRuntime<Response>
    const headers = new runtime.Headers(response.headers)
    headers.delete('content-length')
    return new runtime.Response(normalizeOpenAICompatibleErrorBody(text) ?? text, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}
