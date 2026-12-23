// SPDX-License-Identifier: MPL-2.0
import { projectSessionIndexNavigationFields } from '@shared/chat/sessionIndexProjection'
import type { LiveVoiceResponseUsageMetadata } from '@shared/contracts/voiceRouting'
import { agentUsageGeneration, writeAgentUsageFact } from '../persistence/agent-usage-ledger'
import { getDb, hasInitializedDatabase } from '../persistence/database/app-database'
import { liveRecord } from './live-perception-coordinator'

/** Capture the ledger generation before the call. Clearing usage invalidates outstanding receipts. */
export function createLiveUsageRecorder(
  sessionId: string | undefined,
  callId: string,
  provider: 'openai' | 'google' | 'google-vertex' | 'qwen' | 'xai' | 'doubao_voice',
) {
  try {
    if (!sessionId || !hasInitializedDatabase()) return
    const db = getDb()
    const generation = agentUsageGeneration(db)
    const session = db.prepare('SELECT metadata FROM sessions WHERE id=?').pluck()
    const rootRunId = JSON.stringify(['voice.live', callId])
    return (model: string, snapshot: LiveVoiceResponseUsageMetadata & { durationMs?: number; finalDuration?: boolean }) => {
      const observedAt = Date.now()
      queueMicrotask(() => {
        try {
          const raw: unknown = session.get(sessionId)
          if (raw === undefined) return
          const metadata: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
          if (metadata !== null && !liveRecord(metadata)) return
          const nav = projectSessionIndexNavigationFields(metadata)
          if (nav.sessionKind === 'ephemeral' || nav.sessionKind === 'local_temporary') return
          const { connectionSequence, responseSequence, inputTokens, outputTokens, cachedInputTokens, reasoningTokens } = snapshot
          // The provider may supply a response ID only on a later update to the same receipt.
          const runId = JSON.stringify([rootRunId, connectionSequence, responseSequence])
          writeAgentUsageFact(db, generation, {
            id: runId, runId, rootRunId, sessionId, workspacePath: nav.workspacePath ?? null,
            kind: 'modality', capability: 'voice.live', executor: 'chat', origin: 'chat',
            trigger: 'unknown', mode: 'unknown', evidence: 'observed',
            status: snapshot.durationMs !== undefined && !snapshot.finalDuration ? 'incomplete' : 'completed',
            ...(snapshot.durationMs === undefined ? {} : { output: { durationMs: snapshot.durationMs } }),
            provider, model, startedAt: observedAt, finishedAt: observedAt,
            usage: {
              ...(inputTokens !== undefined && { inputTokens }),
              ...(inputTokens !== undefined && cachedInputTokens !== undefined && cachedInputTokens <= inputTokens
                && { cacheMeasuredInputTokens: inputTokens }),
              ...(outputTokens !== undefined && { outputTokens }),
              ...(cachedInputTokens !== undefined && { cacheReadInputTokens: cachedInputTokens }),
              ...(reasoningTokens !== undefined && { reasoningTokens }),
            },
          })
        } catch { /* The call can outlive its session or database. */ }
      })
    }
  } catch { /* Accounting is optional when storage is unavailable. */ }
}
