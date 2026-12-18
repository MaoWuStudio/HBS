// SPDX-License-Identifier: MPL-2.0
import { resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import SdkOpenAI, { type ClientOptions } from 'openai'
import { inferenceFetchWithoutDeadline, NO_SDK_INFERENCE_DEADLINE } from './inference-sdk-deadline'

/** Keep the SDK's class-derived wire User-Agent. Buffered calls use readOpenAIBufferedInference. */
class OpenAI extends SdkOpenAI {
  private readonly transport: NonNullable<ClientOptions['fetch']>

  constructor(options: ClientOptions & { fetch: NonNullable<ClientOptions['fetch']> }) {
    super({
      ...options,
      ...(resolveOfficialOpenAIEndpoint(options.baseURL) ? {} : { organization: null, project: null }),
      timeout: options.timeout ?? NO_SDK_INFERENCE_DEADLINE,
    })
    this.transport = options.fetch
  }

  override async fetchWithTimeout(...args: Parameters<SdkOpenAI['fetchWithTimeout']>): Promise<Response> {
    const [url, init, timeout, controller] = args
    if (timeout !== NO_SDK_INFERENCE_DEADLINE) return await super.fetchWithTimeout(...args)
    return await this.transport.call(undefined, url, inferenceFetchWithoutDeadline(init, controller))
  }
}
export { OpenAI as OpenAIInferenceClient }

/** The SDK's public raw response retains its status errors and retry policy. */
export async function readOpenAIBufferedInference<T>(
  client: SdkOpenAI,
  pending: PromiseLike<T> & { asResponse(): Promise<Response> },
  options: Readonly<{ signal?: AbortSignal; timeout?: number }> = {},
): Promise<T> {
  if (!(client instanceof OpenAI) || (options.timeout ?? client.timeout) !== NO_SDK_INFERENCE_DEADLINE) return await pending
  const { signal } = options
  const response = await pending.asResponse()
  if (signal?.aborted) throw new OpenAI.APIUserAbortError()
  if (response.status === 204) return null as T

  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const json = mediaType?.includes('application/json') || mediaType?.endsWith('+json')
  if (json && response.headers.get('content-length') === '0') return undefined as T

  let abort: (() => void) | undefined
  let text: string
  try {
    text = signal ? await new Promise<string>((resolve, reject) => {
      abort = () => reject(new OpenAI.APIUserAbortError())
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      void response.text().then(resolve, reject)
    }) : await response.text()
  } finally {
    if (abort) signal?.removeEventListener('abort', abort)
  }
  if (!text) return undefined as T
  if (!json) {
    const trimmed = text.trimStart()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text as T
    try {
      const fallbackValue: unknown = JSON.parse(text)
      if (fallbackValue && typeof fallbackValue === 'object' && !Array.isArray(fallbackValue)) {
        Object.defineProperty(fallbackValue, '_request_id', { value: response.headers.get('x-request-id'), enumerable: false })
      }
      return fallbackValue as T
    } catch {
      return text as T
    }
  }
  const value: unknown = JSON.parse(text)
  // Match the SDK's buffered decoder and non-enumerable request metadata.
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    Object.defineProperty(value, '_request_id', { value: response.headers.get('x-request-id'), enumerable: false })
  }
  return value as T
}
