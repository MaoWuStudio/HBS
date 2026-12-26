// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { RuntimeContextOriginalPage, RuntimeContextOriginalRequest } from '@shared/runtime/runtimeContextOriginal'
import { getDb, getMessagesFromDatabase } from '../../persistence/database/app-database'
import { loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../../persistence/database/harness-session-transcript-owner'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { readObservedProjectMemory } from '../memory/project-memory-context'

/** Selects retained content only. Runtime leases, provider references and message envelopes remain Main-owned. */
export function readRuntimeContextOriginal(input: RuntimeContextOriginalRequest): RuntimeContextOriginalPage {
  let original: Pick<RuntimeContextOriginalPage, 'content' | 'title' | 'format' | 'sourceKind'>
  if (input.kind === 'tool-definition') {
    const tool = getCapabilityBroker().getHarnessCoreRequestPrefix(input.sessionId)?.tools.find((entry) => entry.name === input.name)
    if (!tool) throw new Error('最近一次模型请求没有保留这项工具的完整定义。')
    original = { title: tool.name, content: JSON.stringify(tool, null, 2), format: 'json', sourceKind: 'current-tool-definition' }
  } else if (input.kind === 'project-memory') {
    const retained = readObservedProjectMemory(input.sessionId, input.turnId)
    if (retained?.content === undefined) throw new Error('该轮项目记忆原文尚未保留或已不可用。')
    original = { title: retained.ledger.relativePath, content: retained.content, format: 'text', sourceKind: 'retained-project-memory' }
  } else {
    const database = getDb()
    const { snapshot, legacyMessage } = database.transaction(() => {
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, input.sessionId)
      const snapshot = owner === 'legacy' ? null : loadHbsHarnessCoreSnapshotInDatabase(database, input.sessionId)
      return { snapshot, legacyMessage: snapshot ? undefined : getMessagesFromDatabase(database, input.sessionId).find((message) => message.id === input.messageId) }
    }).deferred()
    if (snapshot) {
      const assistantIndex = snapshot.messages.findIndex((message) => message.id === input.messageId && message.role === 'assistant' && message.toolCalls?.some((call) => call.id === input.toolCallId))
      const turn = snapshot.turns.find((turn) => turn.assistantMessageId === input.messageId || turn.outputMessageIds.includes(input.messageId))
      const nextMessageIndex = assistantIndex >= 0 ? snapshot.messages.findIndex((message, index) => index > assistantIndex && message.role !== 'tool') : -1
      const candidates = assistantIndex >= 0
        ? snapshot.messages.slice(assistantIndex + 1, nextMessageIndex < 0 ? undefined : nextMessageIndex)
        : turn ? snapshot.messages.filter((message) => turn.outputMessageIds.includes(message.id)) : []
      const results = candidates.filter((message) => message.role === 'tool' && message.toolResult?.callId === input.toolCallId)
      if (results.length !== 1) throw new Error(results.length ? '这项工具标识在该回合重复，无法唯一定位原文。' : '该工具的原始返回内容尚未保留或已不可用。')
      const result = results[0]
      original = { title: result.toolResult!.toolName, content: JSON.stringify(result.content, null, 2), format: 'json', sourceKind: 'canonical-tool-result' }
    } else {
      const calls: unknown = legacyMessage?.toolCalls ? JSON.parse(legacyMessage.toolCalls) : null
      const call = Array.isArray(calls) ? calls.find((value: unknown) => value && typeof value === 'object' && 'id' in value && value.id === input.toolCallId) as Record<string, unknown> | undefined : undefined
      if (!call || typeof call.result !== 'string') throw new Error('这条历史记录没有保留工具结果原文。')
      original = { title: typeof call.name === 'string' ? call.name : input.toolCallId, content: call.result, format: 'text', sourceKind: 'legacy-result-preview' }
    }
  }
  const revision = createHash('sha256').update(`${original.sourceKind}\0${original.title}\0${original.content}`).digest('hex')
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) throw new Error('原文在读取期间已变化，请重新打开。')
  const offset = input.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > original.content.length) throw new Error('runtime_context_original_offset_invalid')
  const end = Math.min(original.content.length, offset + 64 * 1024)
  return { ...original, revision, offset, nextOffset: end < original.content.length ? end : null, totalLength: original.content.length, content: original.content.slice(offset, end) }
}
