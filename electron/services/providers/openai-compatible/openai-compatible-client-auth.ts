// SPDX-License-Identifier: MPL-2.0
import type { ClientOptions } from 'openai'

/** Satisfies the SDK constructor only; the Authorization header carrying it is removed below. */
const KEYLESS_SDK_PLACEHOLDER_KEY = 'hbs-keyless-local'

/**
 * Auth options for a Host-owned OpenAI SDK client. Without a key the request carries no
 * Authorization header, and the explicit placeholder keeps the SDK from falling back to
 * OPENAI_API_KEY from the environment.
 */
export function openAICompatibleClientAuth(
  apiKey: string | undefined,
): Pick<ClientOptions, 'apiKey' | 'defaultHeaders'> {
  return apiKey
    ? { apiKey }
    : { apiKey: KEYLESS_SDK_PLACEHOLDER_KEY, defaultHeaders: { Authorization: null } }
}
