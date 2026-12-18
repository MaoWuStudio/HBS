// SPDX-License-Identifier: MPL-2.0
import { APIError, type OpenAI } from 'openai'
import type { OpenAIResponsesRequestBody, OpenAIResponsesStreamEvent } from './types'

export function isExplicitSizeFallbackHttpRejection(status: number | undefined): boolean {
  // A gateway failure can arrive after the origin accepted the request.
  return status !== undefined && [400, 401, 402, 403, 404, 405, 413, 415, 422, 429].includes(status)
}

export async function createSizeFallbackResponsesStream(
  client: OpenAI,
  request: Readonly<OpenAIResponsesRequestBody>,
  signal: AbortSignal,
  onStatus?: (status: number) => void,
  decode?: (response: Response) => AsyncIterable<OpenAIResponsesStreamEvent>,
): Promise<AsyncIterable<OpenAIResponsesStreamEvent>> {
  try {
    const pending = client.responses.create(request, {
      signal,
      maxRetries: 0,
      fetchOptions: { redirect: 'error' },
    })
    if (decode) {
      const response = await pending.asResponse()
      onStatus?.(response.status)
      return decode(response)
    }
    const { data, response } = await pending.withResponse()
    onStatus?.(response.status)
    return data
  } catch (error) {
    if (error instanceof APIError && error.status !== undefined) onStatus?.(error.status)
    throw error
  }
}
