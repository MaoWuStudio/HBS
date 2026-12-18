// SPDX-License-Identifier: MPL-2.0
import {
  createOpenAIResponsesProviderTranscript,
} from '../../providers/openai-responses-provider-transcript'
import {
  getOpenAIResponsesProviderTranscriptStore,
  OpenAIResponsesProviderTranscriptStore,
  resetOpenAIResponsesProviderTranscriptStoreForTest,
  setOpenAIResponsesProviderTranscriptStoreForTest,
  type OpenAIResponsesProviderTranscriptStorageAdapter,
} from '../../providers/openai-responses-provider-transcript/openai-responses-provider-transcript-store'

/** Test-only probe kept behind the AI owner so tools tests do not cross provider ownership. */
export function installForeignKeyFailingReviewerTranscriptStoreProbe() {
  const stats = { loadCalls: 0, upsertCalls: 0 }
  const adapter: OpenAIResponsesProviderTranscriptStorageAdapter = {
    load: () => {
      stats.loadCalls += 1
      return null
    },
    upsert: () => {
      stats.upsertCalls += 1
      throw Object.assign(
        new Error('FOREIGN KEY constraint failed'),
        { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
      )
    },
    deleteIdentity: () => undefined,
    deleteSession: () => undefined,
  }
  setOpenAIResponsesProviderTranscriptStoreForTest(
    new OpenAIResponsesProviderTranscriptStore(adapter),
  )
  return Object.freeze({
    stats,
    commitOrdinaryTranscript() {
      const identity = {
        sessionId: 'ordinary-durable-session',
        provider: 'xai',
        endpointFingerprint: `sha256:${'1'.repeat(64)}` as const,
        credentialKeyId: `sha256:${'2'.repeat(64)}` as const,
        model: 'grok-4.5',
        profile: 'xai-openai-responses@1',
      }
      getOpenAIResponsesProviderTranscriptStore().commit(
        createOpenAIResponsesProviderTranscript(identity),
      )
    },
  })
}

export function resetReviewerTranscriptStoreProbe() {
  resetOpenAIResponsesProviderTranscriptStoreForTest()
}
