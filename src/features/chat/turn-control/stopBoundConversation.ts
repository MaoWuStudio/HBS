// SPDX-License-Identifier: MPL-2.0
import type {
  HbsConversationResource,
  HbsFrontendError,
} from '@hongbaoshu/frontend-api/experimental'

export async function stopBoundConversation(input: Readonly<{
  sessionId: string | null
  stop: HbsConversationResource['stop']
  onFailure(error: HbsFrontendError): void
}>): Promise<void> {
  if (!input.sessionId) return

  const result = await input.stop({ sessionId: input.sessionId })
  if (
    !result.ok
    && result.error.code !== 'cancelled'
    && result.error.code !== 'not_ready'
  ) {
    input.onFailure(result.error)
  }
}
