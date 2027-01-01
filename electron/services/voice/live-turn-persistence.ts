// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createHarnessCore, type JsonObject } from '@hongbaoshu/harness-core'
import { LIVE_VOICE_CALL_TURN_METADATA_KEY, readLiveVoiceCallTurnMetadata } from '@shared/contracts/voiceRouting'
import { deriveChatSessionTitle, isDraftSessionTitle, PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { getDb, getSessionById, patchMainSessionMetadataFields, renameSession } from '../persistence/database/app-database'
import { createHbsHarnessCoreAssistantMetadata, createHbsHarnessCoreUserMetadata } from '../persistence/database/hbs-harness-core-presentation'
import { HBS_HARNESS_CORE_SESSION_PROFILE, HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY } from '../persistence/database/hbs-harness-core-session-profile'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { acquireIdleSessionPersistLease } from '../session-operations/idle-session-persist-lease'
import type { PersistLiveVoiceTurnFn } from './live-session-contracts'

const sessionPersistenceQueues = new Map<string, Promise<void>>()

function freezeJsonTree<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    for (const item of value) freezeJsonTree(item)
    return Object.freeze(value)
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    freezeJsonTree(item)
  }
  return Object.freeze(value)
}

export const defaultPersistLiveVoiceTurn: PersistLiveVoiceTurnFn = async (input) => {
  const sessionId = input.sessionId.trim()
  const rawUserText = input.userText.trim()
  const rawAssistantText = input.assistantText.trim()
  const rawValidatedVoiceTurn = readLiveVoiceCallTurnMetadata(input.liveVoiceCallTurn)
  const allowSyntheticUser = Boolean(rawValidatedVoiceTurn?.syntheticUserPlaceholder)
  const allowSyntheticAssistant = Boolean(rawValidatedVoiceTurn?.syntheticAssistantPlaceholder)
  if (!sessionId) return false
  if (!rawUserText && (!allowSyntheticUser || !rawAssistantText)) return false
  if (!rawAssistantText && (!allowSyntheticAssistant || !rawUserText)) return false
  const syntheticUserPlaceholder = !rawUserText && allowSyntheticUser
  const syntheticAssistantPlaceholder = !rawAssistantText && allowSyntheticAssistant
  const userText = rawUserText || '（实时语音播报）'
  const assistantText = rawAssistantText || '（已接收语音）'

  const previous = sessionPersistenceQueues.get(sessionId) ?? Promise.resolve()
  let committed = false
  const next = previous
    .catch(() => {})
    .then(async () => {
      const lease = await acquireIdleSessionPersistLease(sessionId)
      if (!lease) return
      try {
        const existing = getSessionById(sessionId)
        if (!existing) return
        const owner = resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId)
        if (owner !== 'unassigned_v1' && owner !== 'core_v1') return
        patchMainSessionMetadataFields(sessionId, {
          set: {
            [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
          },
          remove: [PROVISIONAL_SESSION_METADATA_KEY],
        })
        if (isDraftSessionTitle(existing.title)) {
          renameSession(sessionId, rawValidatedVoiceTurn?.unverifiedInput ? '实时语音通话'
            : deriveChatSessionTitle(rawUserText) ?? '实时语音通话')
        }
        const userMessageId = `live-user-${randomUUID()}`
        const assistantMessageId = `live-assistant-${randomUUID()}`
        const validatedVoiceTurn = rawValidatedVoiceTurn
          ? {
              ...rawValidatedVoiceTurn,
              ...(syntheticUserPlaceholder ? { syntheticUserPlaceholder: true } : {}),
              ...(syntheticAssistantPlaceholder ? { syntheticAssistantPlaceholder: true } : {}),
            }
          : null
        const userVoiceTurn = validatedVoiceTurn
          ? (() => {
              const { usage: _assistantOnlyUsage, taskResults: _assistantOnlyResults, ...rest } = validatedVoiceTurn
              return rest
            })()
          : null
        const baseUserMeta = createHbsHarnessCoreUserMetadata({
          displayContent: userText,
          userMessageId,
        })
        const baseAssistantMeta = createHbsHarnessCoreAssistantMetadata({
          userMessageId,
          backendType: 'native_agent',
          modelId: input.modelId,
          modelLabel: input.modelId,
          providerLabel: input.providerLabel,
        })
        const core = createHarnessCore({
          storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
          compactor: null,
          model: {
            async *stream() {
              yield { type: 'text_delta', delta: assistantText }
              yield { type: 'done' }
            },
          },
        })
        for await (const event of core.runTurn({
          sessionId,
          message: [{ type: 'text', text: userText }],
          inputMessageId: userMessageId,
          assistantMessageId,
          metadata: userVoiceTurn
            ? Object.freeze({
                ...baseUserMeta,
                [LIVE_VOICE_CALL_TURN_METADATA_KEY]: freezeJsonTree({ ...userVoiceTurn }) as unknown as JsonObject,
              })
            : baseUserMeta,
          assistantMetadata: validatedVoiceTurn
            ? Object.freeze({
                ...baseAssistantMeta,
                [LIVE_VOICE_CALL_TURN_METADATA_KEY]: freezeJsonTree({ ...validatedVoiceTurn }) as unknown as JsonObject,
              })
            : baseAssistantMeta,
        })) {
          if (event.type === 'turn_completed') {
            committed = true
          }
        }
      } finally {
        lease.release()
      }
    })
  sessionPersistenceQueues.set(sessionId, next)
  try {
    await next
  } finally {
    if (sessionPersistenceQueues.get(sessionId) === next) {
      sessionPersistenceQueues.delete(sessionId)
    }
  }
  return committed
}
