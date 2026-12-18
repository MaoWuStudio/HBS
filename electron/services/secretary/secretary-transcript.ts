// SPDX-License-Identifier: MPL-2.0
import type { AgentMessageEnvelope } from '@shared/contracts/agentMessageEnvelope'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import { commitCanonicalAssistantTurnTerminal } from '../persistence/database/canonical-assistant-turn-commit'
import { getDb, getMessagesByIds } from '../persistence/database/app-database'
import { HbsHarnessStorage } from '../persistence/database/hbs-harness-storage'
import { acquireIdleSessionPersistLease } from '../session-operations/idle-session-persist-lease'

export async function persistSecretaryReport(report: AgentMessageEnvelope, assertTarget?: () => void) {
  const sessionId = report.toSessionId
  const lease = await acquireIdleSessionPersistLease(sessionId)
  if (!lease) throw new Error('秘书会话已移除。')
  try {
    assertTarget?.()
    const id = 'secretary-report:' + report.id
    if (resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), sessionId) === 'legacy') {
      if (!getMessagesByIds(sessionId, [id]).length) commitCanonicalAssistantTurnTerminal({ sessionId, assistantMessageId: id,
        settlement: 'normal', content: report.text, timestamp: report.createdAt, agentName: '秘书', metadata: { secretaryReport: { ...report } } })
      return
    }
    const storage = new HbsHarnessStorage({ resolveDatabase: getDb })
    const prior = await storage.load(sessionId)
    if (prior?.messages.some(message => message.id === id)) return
    const message = { id, role: 'assistant' as const, createdAt: report.createdAt, content: [{ type: 'text' as const, text: report.text }],
      metadata: { secretaryReport: { ...report } } }
    assertTarget?.()
    await storage.save({ ...(prior ?? { id: sessionId, schemaVersion: 1, createdAt: report.createdAt, turns: [], contextCheckpoints: [] }),
      revision: (prior?.revision ?? -1) + 1, updatedAt: Date.now(), messages: [...prior?.messages ?? [], message] }, prior?.revision ?? null)
  } finally { lease.release() }
}
