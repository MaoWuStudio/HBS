// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { HeadlessTurnRecovery } from '../../../headless/lifecycle'
import { dispatchChatToSession } from '../../chat/dispatch/chat-runtime'
import type { DispatchChatParams } from '../../chat/dispatch/chat-dispatch-support'
import { projectRendererChatSendParams } from '../../chat/dispatch/chat-user-turn-admission'
import { readHbsHarnessCoreRetryableContinuation } from '../../persistence/database/hbs-harness-core-session-history-read'
import { HBS_DURABLE_SAMPLING_RETRY_POLICY } from '../chat/durable-hbs-harness-core-runtime'

export function createHeadlessChatTurns(
  selection: Pick<DispatchChatParams, 'sessionId' | 'apiProvider' | 'model' | 'thinkingTier'>,
) {
  const dispatchDefaults = { ...selection, backendType: 'native_agent', emitResponses: false }
  let inputMessageId: string | undefined
  let lastRecoveredTurnId: string | undefined
  let attemptsWithoutProgress = 0

  return {
    async run(prompt: string) {
      const messageId = randomUUID()
      const admitted = projectRendererChatSendParams({
        ...dispatchDefaults,
        requestId: randomUUID(),
        content: prompt,
        userTurn: { version: 1, messageId, displayContent: prompt, attachments: [], quotes: [] },
      })
      if (!admitted.ok) throw new Error(admitted.reasonCode ?? 'headless_user_turn_admission_failed')
      inputMessageId = messageId
      lastRecoveredTurnId = undefined
      attemptsWithoutProgress = 0
      return dispatchChatToSession(admitted.params)
    },
    prepareRecovery(): HeadlessTurnRecovery | undefined {
      if (!inputMessageId) return undefined
      const target = readHbsHarnessCoreRetryableContinuation(selection.sessionId, inputMessageId)
      if (!target || target.turnId === lastRecoveredTurnId) return undefined

      // A new retry turn gets a new checkpoint ID even when no tool made progress.
      const attempts = (target.hasCompletedToolSteps ? 0 : attemptsWithoutProgress) + target.samplingAttempts
      if (attempts >= HBS_DURABLE_SAMPLING_RETRY_POLICY.maxAttempts) return { kind: 'exhausted' }

      return {
        kind: 'resume',
        run: () => {
          lastRecoveredTurnId = target.turnId
          attemptsWithoutProgress = attempts
          return dispatchChatToSession({
            ...dispatchDefaults,
            requestId: randomUUID(),
            userMessageId: target.userMessageId,
            content: target.content,
            rawUserContent: target.content,
            ...(target.requestId
              ? { samplingRetry: { requestId: target.requestId, assistantMessageId: target.assistantMessageId } }
              : { interruptedContinuation: { fromTurnId: target.turnId, assistantMessageId: target.assistantMessageId } }),
          })
        },
      }
    },
  }
}
