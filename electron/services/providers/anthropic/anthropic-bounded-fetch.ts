// SPDX-License-Identifier: MPL-2.0
import { AnthropicMessagesToolTurnLimitError } from '@hongbaoshu/ai'

function declaredContentLength(response: Response): number | null {
  const rawValue = response.headers.get('content-length')?.trim()
  if (!rawValue || !/^\d+$/.test(rawValue)) return null

  const value = Number(rawValue)
  return Number.isSafeInteger(value) ? value : null
}

function cancelBody(
  body: ReadableStream<Uint8Array> | null,
  reason: unknown,
): void {
  if (!body) return
  void body.cancel(reason).catch(() => {
    // The protocol-limit error remains authoritative even if transport cleanup fails.
  })
}

function responseWithBody(response: Response, body: ReadableStream<Uint8Array>): Response {
  const bounded = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
  for (const key of ['url', 'redirected', 'type'] as const) {
    try {
      Object.defineProperty(bounded, key, {
        value: response[key],
        enumerable: false,
        configurable: true,
      })
    } catch {
      // Status, headers, and the bounded body remain authoritative.
    }
  }
  return bounded
}

function rejectedBody(error: Error): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error)
    },
  })
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock()
  } catch {
    // A transport can already have released or invalidated its reader.
  }
}

function boundedResponseBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let observedBytes = 0
  let settled = false

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (settled) return

      try {
        const chunk = await reader.read()
        if (settled) return
        if (chunk.done) {
          settled = true
          releaseReader(reader)
          controller.close()
          return
        }

        if (chunk.value.byteLength > maxBytes - observedBytes) {
          const error = new AnthropicMessagesToolTurnLimitError('response body bytes')
          settled = true
          void reader.cancel(error).catch(() => {
            // Preserve the protocol-limit error when upstream cancellation fails.
          })
          releaseReader(reader)
          controller.error(error)
          return
        }

        observedBytes += chunk.value.byteLength
        controller.enqueue(chunk.value)
      } catch (error) {
        settled = true
        releaseReader(reader)
        controller.error(error)
      }
    },
    cancel(reason) {
      if (settled) return
      settled = true
      void reader.cancel(reason).catch(() => {})
      releaseReader(reader)
    },
  })
}

export function createBoundedAnthropicFetch(
  delegate: typeof fetch,
  maxBytes: number | null = null,
): typeof fetch {
  if (maxBytes === null) return delegate
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('Anthropic response body byte limit must be a positive safe integer.')
  }

  const boundedFetch: typeof fetch = async (input, init) => {
    const response = await delegate(input, init)
    const contentLength = declaredContentLength(response)
    if (contentLength !== null && contentLength > maxBytes) {
      const error = new AnthropicMessagesToolTurnLimitError('response body bytes')
      cancelBody(response.body, error)
      // Resolving the fetch prevents the SDK from classifying this local
      // caller-selected limit as a retryable connection failure. The stream still
      // fails before any response bytes reach the SDK accumulator.
      return responseWithBody(response, rejectedBody(error))
    }
    if (!response.body) return response

    return responseWithBody(response, boundedResponseBody(response.body, maxBytes))
  }

  return boundedFetch
}

export function findAnthropicMessagesToolTurnLimitError(
  value: unknown,
): AnthropicMessagesToolTurnLimitError | null {
  const pending: unknown[] = [value]
  const seen = new Set<object>()
  for (let depth = 0; pending.length > 0 && depth < 16; depth += 1) {
    const candidate = pending.shift()
    if (candidate instanceof AnthropicMessagesToolTurnLimitError) return candidate
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue
    seen.add(candidate)
    const record = candidate as Record<string, unknown>
    for (const key of ['cause', 'error'] as const) {
      if (key in record) pending.push(record[key])
    }
  }
  return null
}
