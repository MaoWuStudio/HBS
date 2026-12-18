// SPDX-License-Identifier: MPL-2.0
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../../services/persistence/database/hbs-harness-storage-schema'
import { projectRendererHistoryMessage } from '../../services/persistence/renderer-message-page-read-model'
import { getMessagesByIds } from '../../services/persistence/database/app-database'
import { registerVoiceDelegation } from '../../services/voice/voice-delegated-turn'
import { checkpointVoiceTranscript, recallVoiceHistory } from '../../services/voice/live-voice-history'
import { suppressedMessages } from '../../services/secretary/secretary-memory-history'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { secretaryAssembly, secretaryStore, receiveSecretaryVoiceAttention, secretaryVoiceHistory } from '../../services/secretary/secretary-runtime'
import { randomUUID } from 'node:crypto'
import { CHAT_USER_TURN_DRAFT_VERSION } from '@shared/chat/chatUserTurnDraft'
import { readVoiceDelegatedTurnMetadata, readStoredLiveVoiceTurnMetadata } from '@shared/contracts/voiceRouting'
import type {
  LiveVoiceDelegatedTaskStatus,
  LiveVoiceSessionAgentRouteHint,
} from '@shared/contracts/voiceRouting'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'
import {
  createSessionExecutionRoute,
  readPreferredSessionExecutionRoute,
} from '@shared/runtime/sessionExecutionRoute'
import { currentAgentTaskService } from '../../services/harness/agents/agent-task-service'
import { hydrateSessionExecutionRoute } from '../../services/harness/chat/chat-route-and-provider-state'
import { currentChatTurnControlService } from '../../services/harness/chat/chat-turn-control-service'
import { subscribeWorkbenchAttention } from '../../services/notifications/workbench-notification-events'
import {
  getDb,
  getMessagePage,
  getSessionById,
  getSessionMetadata,
  type DbMessage,
} from '../../services/persistence/database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../../services/persistence/database/harness-session-transcript-owner'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from '../../services/persistence/database/hbs-harness-core-session-history-read'
import {
  getActiveMainSessionOperationOwner,
  subscribeMainSessionOperationChanges,
} from '../../services/session-operations/main-session-operation-admission'
import type {
  LiveVoiceSessionAgentBridge,
  LiveVoiceSessionUpdate,
} from '../../services/voice/live-voice-session-service'
import {
  normalizeQueuedChatSendRequest,
  projectRendererChatSendParams,
} from '../../services/chat/dispatch/chat-user-turn-admission'
import { pendingClarificationRequests } from '../../services/chat/permissions/clarification'

const STARTUP_HISTORY_MESSAGE_LIMIT = 10
const STARTUP_PER_MESSAGE_MAX_CHARS = 700
const STARTUP_TOTAL_CONTEXT_MAX_CHARS = 6_400
const COMPLETION_SUMMARY_MAX_CHARS = 1_200

function readMetadataString(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function compactMessageTextForVoice(raw: string, maxChars: number): string {
  const stripped = raw
    .replace(/```[\s\S]*?```/gu, '[代码块已省略]')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  if (!stripped || stripped.length <= maxChars) {
    return stripped
  }
  const headBudget = Math.max(120, Math.floor(maxChars * 0.62))
  const tailBudget = Math.max(80, maxChars - headBudget - 20)
  const head = stripped.slice(0, headBudget).trimEnd()
  const tail = stripped.slice(stripped.length - tailBudget).trimStart()
  return `${head}\n…[中间内容已省略]…\n${tail}`
}

export function formatVoiceStartupSessionContext(
  messages: readonly Pick<DbMessage, 'role' | 'content'>[],
): string | undefined {
  const visible = messages
    .filter((msg) => (msg.role === 'user' || msg.role === 'assistant') && Boolean(msg.content?.trim()))
    .slice(-STARTUP_HISTORY_MESSAGE_LIMIT)
  if (visible.length === 0) return undefined

  const lines: string[] = []
  let totalChars = 0
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const entry = visible[i]!
    const speaker = entry.role === 'user' ? 'User' : 'Assistant'
    const compact = compactMessageTextForVoice(entry.content, STARTUP_PER_MESSAGE_MAX_CHARS)
    if (!compact) continue
    const line = `${speaker}: ${compact}`
    if (totalChars + line.length > STARTUP_TOTAL_CONTEXT_MAX_CHARS && lines.length > 0) {
      break
    }
    lines.unshift(line)
    totalChars += line.length + 2
  }
  if (lines.length === 0) return undefined

  return [
    '[SESSION_CONTEXT — Recent history of the bound chat session for background awareness; do not read aloud unless asked]',
    ...lines,
  ].join('\n\n')
}

function readRecentSessionMessages(sessionId: string, limit: number): DbMessage[] {
  const normalized = sessionId.trim()
  if (!normalized) return []
  try {
    if (!getSessionById(normalized)) return []
    const database = getDb()
    return database.transaction(() => {
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, normalized)
      if (owner === 'unassigned_v1') {
        assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, normalized)
        return []
      }
      if (owner === 'core_v1') {
        return readHbsHarnessCoreSessionMessagePageInDatabase(database, {
          sessionId: normalized,
          limit,
          beforeMessageId: null,
        }).messages
      }
      return getMessagePage({ sessionId: normalized, limit }).messages
    })()
  } catch {
    return []
  }
}

function readLatestAssistantSummaryForVoice(sessionId: string, maxChars: number, requestId: string): string {
  if (hasSecretaryProfile(getSessionMetadata(sessionId))) {
    const db = secretaryStore().db, turn = 'hbs-core-turn:' + requestId
    // A first turn or legacy conversation can already have IM actions before Core creates its output index.
    const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE)
    const ids = indexed ? db.prepare('SELECT message_id FROM ' + HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE + ' WHERE session_id=? AND turn_id=? ORDER BY output_ordinal')
      .pluck().all(sessionId,turn).filter((id): id is string => typeof id === 'string') : []
    const rows = getMessagesByIds(sessionId, ids.length ? ids : [requestId], {imageRead:'references',degradeCorrupted:true})
    const summaries = db.prepare('SELECT summary FROM secretary_action_receipts WHERE session=? AND turn=? ORDER BY rowid').pluck().all(sessionId, turn)
    const stickers = db.prepare("SELECT json_extract(payload,'$.name') FROM secretary_rich WHERE session=? AND kind='sticker' AND instr(id,?)=1").pluck().all(sessionId,'sticker:'+turn+':')
    for (const sticker of stickers) if (typeof sticker === 'string') summaries.push('已发送表情：' + sticker)
    for (const row of rows) {
      if (row.role !== 'assistant') continue
      const projected = projectRendererHistoryMessage(sessionId,row)
      for (const item of collectChatDeliveredArtifacts(projected.toolCalls ?? [])) summaries.push('已交付文件：' + item.name)
      if (row.content.trim()) summaries.push(row.content.trim())
    }
    return compactMessageTextForVoice([...new Set(summaries)].join('\n'),maxChars)
  }
  const recent = readRecentSessionMessages(sessionId, 6)
  for (let idx = recent.length - 1; idx >= 0; idx -= 1) {
    const msg = recent[idx]!
    if (msg.role === 'assistant' && msg.content?.trim()) {
      return compactMessageTextForVoice(msg.content, maxChars)
    }
  }
  return ''
}

function readPendingClarificationSummary(requestId: string, sessionId: string): string {
  const direct = pendingClarificationRequests.get(requestId)
  const target = direct?.sessionId === sessionId
    ? direct
    : [...pendingClarificationRequests.values()].find((item) => item.sessionId === sessionId)
  if (!target) return ''
  const prompts = target.request.questions
    .map((q) => {
      const opts = q.options.map((o) => o.label).filter(Boolean)
      return opts.length > 0
        ? `${q.prompt}（可选项：${opts.join(' / ')}）`
        : q.prompt
    })
    .filter(Boolean)
  return prompts.join('；')
}

function resolveEffectiveSendEnvelope(
  sessionId: string,
  requestText: string,
  routeHint?: LiveVoiceSessionAgentRouteHint,
) {
  const metadata = getSessionMetadata(sessionId)
  const persistedRoute = readPreferredSessionExecutionRoute(metadata)
  const hintRoute = !persistedRoute && routeHint
    ? createSessionExecutionRoute({
        backendType: 'native_agent',
        apiProvider: routeHint.apiProvider,
        model: routeHint.model,
        selectionId: routeHint.model,
      })
    : null
  const effectiveRoute = persistedRoute ?? hintRoute
  const modelLabel = readMetadataString(metadata, 'preferredModelLabel')
    ?? readMetadataString(metadata, 'lastExecutionModelLabel')
    ?? routeHint?.modelLabel
  const providerLabel = readMetadataString(metadata, 'preferredProviderLabel')
    ?? readMetadataString(metadata, 'lastExecutionProviderLabel')
    ?? routeHint?.providerLabel
  const thinkingTier = normalizeReasoningTier(
    metadata?.preferredThinkingTier ?? routeHint?.thinkingTier,
    'off',
  )
  const requestId = `voice-delegate-${randomUUID()}`
  const messageId = `voice-user-${randomUUID()}`

  const hydrated = hydrateSessionExecutionRoute(
    {
      sessionId,
      requestId,
      content: requestText,
      backendType: 'native_agent',
      ...(effectiveRoute?.apiProvider ? { apiProvider: effectiveRoute.apiProvider } : {}),
      ...(effectiveRoute?.model ? { model: effectiveRoute.model } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      ...(providerLabel ? { providerLabel } : {}),
      thinkingTier,
      userTurn: {
        version: CHAT_USER_TURN_DRAFT_VERSION,
        messageId,
        displayContent: requestText,
        attachments: [],
        quotes: [],
      },
    },
    metadata,
  )
  return { hydrated, requestId }
}

export function createHostLiveVoiceSessionAgentBridge(): LiveVoiceSessionAgentBridge {
  return {
    readVoicePersona(sessionId) {
      const meta = getSessionMetadata(sessionId)
      if (!meta || !hasSecretaryProfile(meta)) return
      const style = secretaryStore().profile().voiceTaskHabit === 'focused'
        ? '执行事项期间简短应声，保持专注，完成后再详细汇报。' : '执行事项期间可继续自然聊天，收到结果时简要汇报。'
      return [secretaryAssembly(sessionId,meta).persona, style].join('\n')
    },
    receiveAttention(sessionId,deliver) {
      if (hasSecretaryProfile(getSessionMetadata(sessionId))) receiveSecretaryVoiceAttention(sessionId,deliver)
    },
    recallHistory: recallVoiceHistory,
    observeTranscript: checkpointVoiceTranscript,
    readStartupContext(sessionId: string): string | undefined {
      const recent = readRecentSessionMessages(sessionId, STARTUP_HISTORY_MESSAGE_LIMIT + 4)
      const metadata = getSessionMetadata(sessionId)
      const secretary = metadata && hasSecretaryProfile(metadata) ? secretaryAssembly(sessionId, metadata) : undefined
      const blocked = secretary && suppressedMessages(secretaryStore().db,sessionId)
      const visible=recent.filter(row=>{
        if (blocked && blocked.has(row.id)) return false
        const voice=readStoredLiveVoiceTurnMetadata(row.metadata)
        return !(row.role==='user' && (readVoiceDelegatedTurnMetadata(row.metadata) || voice?.syntheticUserPlaceholder) ||
          row.role==='assistant' && voice?.syntheticAssistantPlaceholder || secretary && voice)
      })
      return [formatVoiceStartupSessionContext(visible), secretary && secretaryVoiceHistory(sessionId),secretary?.selfState].filter(Boolean).join('\n\n') || undefined
    },

    getInitialTaskStatus(sessionId: string): LiveVoiceDelegatedTaskStatus {
      const normalized = sessionId.trim()
      if (!normalized) return 'idle'
      for (const pending of pendingClarificationRequests.values()) {
        if (pending.sessionId === normalized) {
          return 'waiting_question'
        }
      }
      try {
        const turnControl = currentChatTurnControlService()
        if (turnControl && turnControl.read(normalized).active) {
          return 'working'
        }
      } catch {
        // Ignore if turn control is not initialized for this session.
      }
      if (getActiveMainSessionOperationOwner(normalized) === 'chat_dispatch') {
        return 'working'
      }
      return 'idle'
    },

    async delegateTask({ sessionId, request, routeHint, callId, deliverToChat }) {
      const normalizedSessionId = sessionId.trim()
      const trimmedRequest = request.trim()
      if (!normalizedSessionId) {
        return { ok: false, error: '当前语音通话未绑定有效会话。' }
      }
      if (!trimmedRequest) {
        return { ok: false, error: '转交执行的任务内容不能为空。' }
      }
      if (!getSessionById(normalizedSessionId)) {
        return { ok: false, error: '目标聊天会话不存在或已被移除。' }
      }

      try {
        const childTask = currentAgentTaskService()?.documentForChild(normalizedSessionId)
        if (childTask) {
          const requestId = `voice-followup-${randomUUID()}`
          const updated=currentAgentTaskService()!.followup(
            childTask.parentSessionId,
            childTask.id,
            requestId,
            trimmedRequest,
          )
          const execution=updated.executions.find(item=>item.requestId===requestId)
          if(execution) registerVoiceDelegation(normalizedSessionId,'agent-input:'+execution.id,trimmedRequest,callId,deliverToChat)
          return {
            ok: true,
            delivery: 'steered',
            requestId,
            summary: '已将语音指令同步给当前子任务会话。',
          }
        }

        const { hydrated, requestId } = resolveEffectiveSendEnvelope(
          normalizedSessionId,
          trimmedRequest,
          routeHint,
        )
        registerVoiceDelegation(normalizedSessionId,hydrated.userTurn.messageId,trimmedRequest,callId,deliverToChat)
        const normalizedSend = normalizeQueuedChatSendRequest(hydrated)
        const turnControl = currentChatTurnControlService()

        if (turnControl) {
          const before = turnControl.read(normalizedSessionId)
          const wasBusy = before.active
          const after = turnControl.enqueue({
            type: 'enqueue',
            sessionId: normalizedSessionId,
            mode: 'steer',
            send: normalizedSend,
          })
          if (wasBusy && after.pausedReason !== null) {
            try {
              turnControl.act({
                type: 'send_now',
                sessionId: normalizedSessionId,
                itemId: requestId,
                expectedRevision: after.revision,
              })
            } catch {
              // Ignore if the active turn already claimed or settled the item.
            }
          }
          return {
            ok: true,
            delivery: wasBusy ? 'steered' : 'started',
            requestId,
            summary: wasBusy
              ? '已将补充要求实时引导至当前正在运行的会话任务。'
              : '已在当前会话启动任务执行。',
          }
        }

        const projected = projectRendererChatSendParams(normalizedSend)
        if (!projected.ok) {
          return {
            ok: false,
            error: projected.message ?? '无法在当前会话启动后台执行。',
          }
        }
        const { beginChatDispatchToSession } = await import('../../services/chat/dispatch/chat-runtime')
        const handle = beginChatDispatchToSession(projected.params)
        const admission = await handle.admission
        if (!admission.ok) {
          return {
            ok: false,
            error: 'errorMessage' in admission && typeof admission.errorMessage === 'string'
              ? admission.errorMessage
              : '无法在当前会话启动后台执行。',
          }
        }
        return {
          ok: true,
          delivery: 'started',
          requestId,
          summary: '已在当前会话启动任务执行。',
        }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },

    async cancelTask({ sessionId }) {
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) {
        return { ok: false, stopped: false, error: '当前语音通话未绑定有效会话。' }
      }
      try {
        let wasActive = getActiveMainSessionOperationOwner(normalizedSessionId) === 'chat_dispatch'
        if (!wasActive) {
          try {
            wasActive = currentChatTurnControlService()?.read(normalizedSessionId).active === true
          } catch {
            wasActive = false
          }
        }
        const { handleChatStop } = await import('../../services/chat/dispatch/chat-runtime')
        await handleChatStop(normalizedSessionId)
        return { ok: true, stopped: wasActive }
      } catch (err) {
        return {
          ok: false,
          stopped: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    },

    subscribeSessionUpdates(
      sessionId: string,
      listener: (update: LiveVoiceSessionUpdate) => void,
    ): () => void {
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) return () => {}

      const seenAttentionIds = new Set<string>()
      let terminalReportedForCurrentRun = false

      const detachOperation = subscribeMainSessionOperationChanges((changedSessionId, owner) => {
        if (changedSessionId !== normalizedSessionId) return
        if (owner === 'chat_dispatch') {
          terminalReportedForCurrentRun = false
          listener({
            kind: 'incomplete',
            status: 'working',
            summary: '',
            triggerVoiceResponse: false,
          })
          return
        }
        if (owner === null && !terminalReportedForCurrentRun) {
          listener({
            kind: 'cancelled',
            status: 'idle',
            summary: '',
            triggerVoiceResponse: false,
          })
        }
      })

      const detachAttention = subscribeWorkbenchAttention((event) => {
        if (event.sessionId !== normalizedSessionId) return
        const dedupeKey = `${event.kind}:${event.id}`
        if (seenAttentionIds.has(dedupeKey)) return
        seenAttentionIds.add(dedupeKey)
        if (seenAttentionIds.size > 128) {
          const oldest = seenAttentionIds.values().next().value
          if (oldest !== undefined) seenAttentionIds.delete(oldest)
        }

        if (event.kind === 'approval') {
          listener({
            kind: 'approval',
            status: 'waiting_approval',
            summary: '当前会话有一项操作正在等待用户在聊天界面点击批准授权。',
            triggerVoiceResponse: true,
          })
          return
        }

        if (event.kind === 'question') {
          const questionDetail = readPendingClarificationSummary(event.id, normalizedSessionId)
          listener({
            kind: 'question',
            status: 'waiting_question',
            summary: questionDetail
              ? `当前会话正在等待用户确认问题：${questionDetail}`
              : '当前会话有一项澄清问题正在等待用户确认。',
            triggerVoiceResponse: true,
          })
          return
        }

        if (event.kind === 'completed') {
          terminalReportedForCurrentRun = true
          const latestAssistant = readLatestAssistantSummaryForVoice(
            normalizedSessionId,
            COMPLETION_SUMMARY_MAX_CHARS, event.assistantMessageId ?? event.id,
          )
          listener({
            kind: 'completed',
            status: 'completed',
            summary: latestAssistant || '当前会话中的任务已经执行完成。',
            triggerVoiceResponse: true,
          })
          return
        }

        if (event.kind === 'failed' || event.kind === 'incomplete') {
          terminalReportedForCurrentRun = true
          const latestAssistant = readLatestAssistantSummaryForVoice(normalizedSessionId, 900, event.assistantMessageId ?? event.id)
          listener({
            kind: event.kind,
            status: 'failed',
            summary: latestAssistant || '当前会话中的任务未能完成，请提醒用户查看聊天界面中的详细原因。',
            triggerVoiceResponse: true,
          })
        }
      })

      return () => {
        detachOperation()
        detachAttention()
      }
    },
  }
}

export const hostLiveVoiceSessionAgentBridge = createHostLiveVoiceSessionAgentBridge()
