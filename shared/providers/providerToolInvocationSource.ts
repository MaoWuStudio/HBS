// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderToolCallReferenceProtocol,
} from './providerToolCallReferenceContract'

export type PrecommittedProviderAssistantMessageID = string & {
  readonly __precommittedProviderAssistantMessageID: unique symbol
}

/**
 * Identity of a durable Provider assistant message before its tool results
 * settle. This is deliberately not a ProviderToolCallReference (which is
 * replay authority for settled turns) and not a Session message-row ID.
 */
export interface PrecommittedProviderTurnSource {
  readonly messageID: PrecommittedProviderAssistantMessageID
}

export interface ProviderToolInvocationSource {
  readonly type: 'tool'
  readonly messageID: PrecommittedProviderAssistantMessageID
  readonly callID: string
}

const MAX_TRANSCRIPT_KEY_CHARS = 512
const MAX_MESSAGE_ID_CHARS = 1_024

export function createPrecommittedProviderAssistantMessageID(input: {
  readonly protocol: ProviderToolCallReferenceProtocol
  readonly transcriptKey: string
  readonly turnSequence: number
}): PrecommittedProviderAssistantMessageID {
  const transcriptKey = input.transcriptKey.trim()
  if (
    !transcriptKey
    || transcriptKey.length > MAX_TRANSCRIPT_KEY_CHARS
    || /[\0\r\n]/u.test(transcriptKey)
  ) {
    throw new TypeError('Precommitted Provider transcript key is invalid.')
  }
  if (!Number.isSafeInteger(input.turnSequence) || input.turnSequence < 0) {
    throw new TypeError('Precommitted Provider turn sequence is invalid.')
  }
  const messageID = [
    'hbs-provider-turn-v1',
    input.protocol,
    input.turnSequence,
    transcriptKey,
  ].join(':')
  if (messageID.length > MAX_MESSAGE_ID_CHARS) {
    throw new TypeError('Precommitted Provider message identity is too long.')
  }
  return messageID as PrecommittedProviderAssistantMessageID
}

export function createProviderToolInvocationSource(input: {
  readonly turn: PrecommittedProviderTurnSource
  readonly callID: string
}): ProviderToolInvocationSource {
  const callID = input.callID.trim()
  if (!callID || callID.length > 1_024 || /[\0\r\n]/u.test(callID)) {
    throw new TypeError('Provider tool invocation call ID is invalid.')
  }
  return Object.freeze({
    type: 'tool' as const,
    messageID: input.turn.messageID,
    callID,
  })
}
