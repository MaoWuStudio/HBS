// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { beginModalityUsage, captureUsageContext } from '../persistence/agent-usage-observer'
import { getDb, hasInitializedDatabase } from '../persistence/database/app-database'

/** No transcript, audio, request payload or synthetic token totals in the ledger. */
export function beginAsrAttempt(purpose: 'batch' | 'stream' | 'retranscribe', input: {
  provider?: string | undefined
  model?: string | undefined
  sessionId?: string | null | undefined
  installationId?: string | undefined
  secretary?: boolean
}) {
  const runId = randomUUID()
  const owner = input.secretary ? 'secretary' : input.installationId ? 'plugin' : 'chat'
  const context = captureUsageContext(() => hasInitializedDatabase() ? {
    database: getDb(), runId, rootRunId: runId, sessionId: input.sessionId ?? undefined,
    installationId: input.installationId, trigger: 'voice', mode: 'foreground',
    origin: owner, executor: owner, operation: 'dictation_' + purpose,
  } : undefined)
  const end = beginModalityUsage(context, {
    capability: 'speech.transcribe', provider: input.provider, model: input.model,
  })
  return (status: string) => end?.(status)
}
