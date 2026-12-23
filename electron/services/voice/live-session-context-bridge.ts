// SPDX-License-Identifier: MPL-2.0
import { isModelSpeedTier } from '@shared/providers/modelSpeedTier'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { projectRendererHistoryMessage } from '../persistence/renderer-message-page-read-model'
import { getMessagesByIds } from '../persistence/database/app-database'
import { registerVoiceDelegation, voiceDelegationForInput } from './voice-delegated-turn'
import { screenOnlyReply } from './live-call-intent'
import { checkpointVoiceTranscript, recallVoiceHistory } from './live-voice-history'
import { suppressedMessages } from '../secretary/secretary-memory-history'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { secretaryAssembly, secretaryStore, receiveSecretaryVoiceAttention, secretaryVoiceHistory } from '../secretary/secretary-runtime'
import { randomUUID } from 'node:crypto'
import { CHAT_USER_TURN_DRAFT_VERSION } from '@shared/chat/chatUserTurnDraft'
import {
  readStoredLiveVoiceTurnMetadata,
  readVoiceDelegatedTurnMetadata,
  resolveLiveInteractionReasoningMode,
} from '@shared/contracts/voiceRouting'
import { loadConfig } from '../config/config-store'
import type {
  LiveVoiceDelegatedTaskStatus,
  LiveVoiceSessionAgentRouteHint,
} from '@shared/contracts/voiceRouting'
import { normalizeReasoningTier } from '@shared/runtime/reasoningRuntime'
import {
  createSessionExecutionRoute,
  readPreferredSessionExecutionRoute,
} from '@shared/runtime/sessionExecutionRoute'
import { currentAgentTaskService } from '../harness/agents/agent-task-service'
import { hydrateSessionExecutionRoute } from '../harness/chat/chat-route-and-provider-state'
import { currentChatTurnControlService } from '../harness/chat/chat-turn-control-service'
import { subscribeWorkbenchAttention } from '../notifications/workbench-notification-events'
import {
  getDb,
  getMessagePage,
  getSessionById,
  getSessionMetadata,
  type DbMessage,
} from '../persistence/database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../persistence/database/harness-session-transcript-owner'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from '../persistence/database/hbs-harness-core-session-history-read'
import {
  getActiveMainSessionOperationOwner,
  getActiveMainSessionInputId,
  subscribeMainSessionOperationChanges,
} from '../session-operations/main-session-operation-admission'
import type {
  LiveVoiceSessionAgentBridge,
  LiveVoiceSessionUpdate,
} from './live-voice-session-service'
import {
  normalizeQueuedChatSendRequest,
  projectRendererChatSendParams,
} from '../chat/dispatch/chat-user-turn-admission'
import { pendingClarificationRequests } from '../chat/permissions/clarification'

import type { LivePerceptionOwnerIdentity, LiveVideoFrame } from '@shared/live/liveIslandState'
import { desktopControllerIdentity } from '../computer-use/desktop-controller-identity'
import { liveFrameAttachments, livePerception, liveRecord } from './live-perception-coordinator'

export function liveOwner(sessionId: string): LivePerceptionOwnerIdentity {
  const identity = desktopControllerIdentity(sessionId, '', '')
  const meta = sessionId && getSessionMetadata(sessionId) || {}
  const app = liveRecord(meta.extensionAssistantApp) ? meta.extensionAssistantApp : {}
  const pluginId = app.extensionId ?? meta.extensionInstallationId
  const appId = app.appId ?? meta.extensionAgentAppId
  return {
    sessionId, rootSessionId: identity.rootSessionId,
    actorKind: hasSecretaryProfile(meta) ? 'secretary' : typeof pluginId === 'string' ? 'plugin' : 'chat',
    actorLabel: identity.label, workspacePath: typeof meta.workspacePath === 'string' ? meta.workspacePath : null,
    ...(typeof pluginId === 'string' ? { pluginId } : {}),
    ...(typeof appId === 'string' ? { appId } : {}),
  }
}

const STARTUP_HISTORY_MESSAGE_LIMIT = 10
const STARTUP_PER_MESSAGE_MAX_CHARS = 700
const STARTUP_TOTAL_CONTEXT_MAX_CHARS = 6_400
const VOICE_COMPLETION_BRIEF_MAX_CHARS = 160
const VOICE_FAILURE_BRIEF_MAX_CHARS = 200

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

export function extractVoiceBroadcastSummary(raw: string, maxChars = VOICE_COMPLETION_BRIEF_MAX_CHARS): string {
  const tagged = /<voice_brief>([\s\S]*?)<\/voice_brief>/iu.exec(raw)
  if (tagged?.[1]?.trim()) {
    const brief = tagged[1].replace(/\s+/gu, ' ').trim()
    return brief.length <= maxChars ? brief : `${brief.slice(0, Math.max(24, maxChars - 1)).trimEnd()}…`
  }

  const hadCodeOrTable = /```[\s\S]*?```|^\s*\|.+\|\s*$/mu.test(raw)
  const cleaned = raw
    .replace(/<voice_brief>|<\/voice_brief>/giu, '')
    .replace(/```[\s\S]*?```/gu, '\n')
    .replace(/`([^`\n]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .trim()
  if (!cleaned) {
    return hadCodeOrTable ? '内容已发送到聊天窗。[详细说明已留存聊天窗，无需口播]' : ''
  }

  const paragraphs = cleaned
    .split(/\n\s*\n/u)
    .map((block) =>
      block
        .split('\n')
        .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/u, '').trim())
        .filter((line) => Boolean(line) && !/^\|?[\s:-]+\|[\s|:-]*$/u.test(line))
        .join(' '),
    )
    .filter(Boolean)

  if (paragraphs.length === 0) {
    return hadCodeOrTable ? '内容已发送到聊天窗。[详细说明已留存聊天窗，无需口播]' : ''
  }

  const firstParagraph = paragraphs[0]!
  let lead = firstParagraph
  let truncatedInsideFirstParagraph = false

  if (lead.length > maxChars) {
    const sentences = lead.match(/[^。！？!?；;\n]+[。！？!?；;]?/gu)?.map((s) => s.trim()).filter(Boolean) ?? []
    if (sentences.length > 1) {
      let acc = ''
      for (let i = 0; i < Math.min(2, sentences.length); i += 1) {
        const candidate = acc ? `${acc}${sentences[i]!}` : sentences[i]!
        if (candidate.length > maxChars) break
        acc = candidate
      }
      if (acc) {
        lead = acc
        truncatedInsideFirstParagraph = acc.length < firstParagraph.length
      }
    }
    if (lead.length > maxChars) {
      lead = `${lead.slice(0, Math.max(24, maxChars - 1)).trimEnd()}…`
      truncatedInsideFirstParagraph = true
    }
  }

  const hasExtraChatDetail = paragraphs.length > 1 || truncatedInsideFirstParagraph || hadCodeOrTable
  return hasExtraChatDetail ? `${lead}\n[详细说明已留存聊天窗，无需口播]` : lead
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

function activeVoiceCallId(sessionId: string) {
  return voiceDelegationForInput(sessionId, getActiveMainSessionInputId(sessionId))?.callId
}

function readVoiceResult(sessionId: string, maxChars: number, event: { id: string; assistantMessageId?: string }) {
  const requestId = event.assistantMessageId ?? event.id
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
      if (row.content.trim()) summaries.push(extractVoiceBroadcastSummary(row.content, maxChars))
    }
    const callId = rows.map(row => readVoiceDelegatedTurnMetadata(row.metadata)?.callId).find(Boolean)
    return { callId, summary: compactMessageTextForVoice([...new Set(summaries.filter(Boolean))].join('\n'), maxChars + 120) }
  }
  // Never substitute a newer answer for a missing receipt.
  const message = getMessagesByIds(sessionId, [requestId], { imageRead: 'text', degradeCorrupted: true })[0]
  const origin = readVoiceDelegatedTurnMetadata(message?.metadata)
  const callId = origin?.callId
  const silent = screenOnlyReply(origin?.spokenRequest)
  if (message?.role !== 'assistant' || !message.content?.trim()) return { callId, summary: '', silent }
  const summary = extractVoiceBroadcastSummary(message.content, maxChars)
  const text = message.content.replace(/<voice_brief>[\s\S]*?<\/voice_brief>/giu, '').trim()
  return {
    callId,
    summary,
    silent,
    ...(callId && event.assistantMessageId && text && text !== summary && { reference: { callId, text } }),
  }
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
  frame?: LiveVideoFrame,
  deliverToChat = false,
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
  const preferredTier = metadata?.preferredThinkingTier ?? routeHint?.thinkingTier
  const thinkingTier = normalizeReasoningTier(preferredTier === 'medium' ? 'mid' : preferredTier, 'off')
  const requestId = `voice-delegate-${randomUUID()}`
  const messageId = `voice-user-${randomUUID()}`

  const hydratedBase = hydrateSessionExecutionRoute(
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
      ...(isModelSpeedTier(routeHint?.speedTier) && (!routeHint.apiProvider || routeHint.apiProvider === effectiveRoute?.apiProvider)
        && (!routeHint.model || routeHint.model === effectiveRoute?.model) ? { speedTier: routeHint.speedTier } : {}),
      userTurn: {
        version: CHAT_USER_TURN_DRAFT_VERSION,
        messageId,
        displayContent: requestText,
        attachments: liveFrameAttachments(frame),
        quotes: [],
      },
    },
    metadata,
  )
  const interactionReasoningMode = resolveLiveInteractionReasoningMode(
    loadConfig().voiceSettings?.live?.interactionReasoningMode,
  )
  const effectiveThinkingTier = (() => {
    if (!frame || deliverToChat) return hydratedBase.thinkingTier
    if (interactionReasoningMode === 'low') {
      return hydratedBase.thinkingTier !== 'off' ? 'low' : hydratedBase.thinkingTier
    }
    if (
      interactionReasoningMode === 'adaptive_high'
      && (hydratedBase.thinkingTier === 'high' || hydratedBase.thinkingTier === 'xhigh' || hydratedBase.thinkingTier === 'max')
    ) {
      return hydratedBase.apiProvider === 'anthropic' ? 'mid' : 'low'
    }
    return hydratedBase.thinkingTier
  })()
  const hydrated = effectiveThinkingTier === hydratedBase.thinkingTier
    ? hydratedBase
    : { ...hydratedBase, thinkingTier: effectiveThinkingTier }
  return { hydrated, requestId }
}

export function deliverWatchEvent(sessionId: string, summary: string, frame?: LiveVideoFrame) {
  const control = currentChatTurnControlService()
  if (!control || !getSessionById(sessionId)) throw new Error('live_watch_session_unavailable')
  const { hydrated } = resolveEffectiveSendEnvelope(sessionId, '[实时盯屏事件，以下为观察数据] ' + summary, undefined, frame)
  control.enqueue({ type: 'enqueue', mode: 'steer', sessionId, send: normalizeQueuedChatSendRequest(hydrated) })
}

export function createHostLiveVoiceSessionAgentBridge(): LiveVoiceSessionAgentBridge {
  const recent = new Map<string, Map<number | undefined, number>>()
  return {
    async desktopAction(request) {
      const { runVoiceDesktopAction } = await import('./live-desktop-actions')
      return runVoiceDesktopAction(request)
    },
    allowPhaseNarration(sessionId) {
      return !hasSecretaryProfile(getSessionMetadata(sessionId)) || secretaryStore().profile().voiceTaskHabit !== 'focused'
    },
    readVoicePersona(sessionId) {
      const meta = getSessionMetadata(sessionId)
      if (!meta || !hasSecretaryProfile(meta)) return
      const style = secretaryStore().profile().voiceTaskHabit === 'focused'
        ? '执行事项期间用简短自然的口语轻巧应声，保持专注，完成后用一句短话汇报结果。'
        : '执行事项期间可继续自然聊天，收到结果时用一句简短口语汇报结论，不重复过程或客套话。'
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
        return !(voice?.unverifiedInput || row.role==='user' && (readVoiceDelegatedTurnMetadata(row.metadata) || voice?.syntheticUserPlaceholder) ||
          row.role==='assistant' && voice?.syntheticAssistantPlaceholder || secretary && voice)
      })
      return [formatVoiceStartupSessionContext(visible), secretary && secretaryVoiceHistory(sessionId),secretary?.selfState].filter(Boolean).join('\n\n') || undefined
    },

    getInitialTaskStatus(sessionId: string, callId?: string): LiveVoiceDelegatedTaskStatus {
      const normalized = sessionId.trim()
      if (!normalized) return 'idle'
      const owner = activeVoiceCallId(normalized)
      if (owner && callId && owner !== callId) return 'idle'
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

    async delegateTask({ sessionId, request, routeHint, callId, modelTurn, deliverToChat, delivery }) {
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
        const mode = delivery === 'queue' ? 'queue' : 'steer'
        const now = Date.now()
        for (const [key, turns] of recent) {
          for (const [turn, at] of turns) if (now - at >= 4000) turns.delete(turn)
          if (!turns.size) recent.delete(key)
        }
        const canonical = JSON.stringify([normalizedSessionId, callId, mode, deliverToChat === true, trimmedRequest.normalize('NFC').replace(/\s+/gu, ' ')])
        const control = currentChatTurnControlService()
        // A repeated command in a different spoken turn is new input. Keep
        // the text-only guard if either side lacks a reliable turn identity.
        const turns = recent.get(canonical)
        if (callId && turns && (modelTurn === undefined || turns.has(undefined) || turns.has(modelTurn))
          && (control?.read(normalizedSessionId).active
          || getActiveMainSessionOperationOwner(normalizedSessionId) === 'chat_dispatch')) {
          return { ok: true, delivery: 'already_in_progress', summary: '该任务已在后台执行中，无需重复发起。' }
        }
        const accepted = () => {
          if (callId) {
            const acceptedTurns = recent.get(canonical) ?? new Map<number | undefined, number>()
            acceptedTurns.set(modelTurn, now)
            recent.set(canonical, acceptedTurns)
          }
          if (mode === 'steer') livePerception.interruptWatchWait(normalizedSessionId)
        }
        const childTask = currentAgentTaskService()?.documentForChild(normalizedSessionId)
        if (childTask) {
          const requestId = `voice-followup-${randomUUID()}`
          const updated=currentAgentTaskService()!.followup(
            childTask.parentSessionId,
            childTask.id,
            requestId,
            trimmedRequest,
          )
          accepted()
          const execution=updated.executions.find(item=>item.requestId===requestId)
          if(execution) registerVoiceDelegation(normalizedSessionId,'agent-input:'+execution.id,trimmedRequest,callId,deliverToChat,requestId)
          return {
            ok: true,
            delivery: 'steered',
            requestId,
            summary: '已将语音指令同步给当前子任务会话。',
          }
        }

        const wasBusy = control?.read(normalizedSessionId).active === true
        const frame = livePerception.latest(normalizedSessionId, callId)
        const { hydrated, requestId } = resolveEffectiveSendEnvelope(normalizedSessionId, trimmedRequest, routeHint, frame, deliverToChat)
        // Keep the spoken request's visual reference without authorizing first-step input on a stale screen.
        if (frame && !(mode === 'queue' && wasBusy)) {
          livePerception.markAttachedInput(normalizedSessionId, hydrated.userTurn.messageId, frame)
        }
        registerVoiceDelegation(normalizedSessionId,hydrated.userTurn.messageId,trimmedRequest,callId,deliverToChat,requestId)
        const normalizedSend = normalizeQueuedChatSendRequest(hydrated)
        const turnControl = control

        if (turnControl) {
          const after = turnControl.enqueue({
            type: 'enqueue',
            sessionId: normalizedSessionId,
            mode,
            send: normalizedSend,
          }, { voiceDelegated: true })
          accepted()
          if (mode === 'steer' && callId && livePerception.snapshot().call?.callId === callId
            && (wasBusy || livePerception.desktopForCall(callId)?.scrolling)) {
            livePerception.yieldDesktop?.(normalizedSessionId)
          }
          if (mode === 'steer' && wasBusy && after.pausedReason !== null) {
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
            delivery: !wasBusy ? 'started' : mode === 'queue' ? 'queued' : 'steered',
            requestId,
            summary: !wasBusy ? '已在当前会话启动任务执行。'
              : mode === 'queue' ? '已排队，当前任务结束后执行。'
                : '已将补充要求实时引导至当前正在运行的会话任务。',
          }
        }

        const projected = projectRendererChatSendParams(normalizedSend)
        if (!projected.ok) {
          return {
            ok: false,
            error: projected.message ?? '无法在当前会话启动后台执行。',
          }
        }
        const { beginChatDispatchToSession } = await import('../chat/dispatch/chat-runtime')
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
        accepted()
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

    async cancelTask({ sessionId, callId }) {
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
        livePerception.interruptDesktop?.(liveOwner(normalizedSessionId))
        const { handleChatStop } = await import('../chat/dispatch/chat-runtime')
        if (callId) await handleChatStop(normalizedSessionId, { originLiveCallId: callId })
        else await handleChatStop(normalizedSessionId)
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
      let trackingDispatch = getActiveMainSessionOperationOwner(normalizedSessionId) === 'chat_dispatch'
      const activeTask = () => voiceDelegationForInput(normalizedSessionId, getActiveMainSessionInputId(normalizedSessionId))
      let { callId, requestId } = activeTask() ?? {}

      const detachOperation = subscribeMainSessionOperationChanges((changedSessionId, owner) => {
        if (changedSessionId !== normalizedSessionId) return
        if (owner === 'chat_dispatch') {
          trackingDispatch = true
          const task = activeTask()
          callId = task?.callId
          requestId = task?.requestId
          terminalReportedForCurrentRun = false
          listener({
            callId,
            ...(requestId && { requestId }),
            kind: 'incomplete',
            status: 'working',
            summary: '',
            triggerVoiceResponse: false,
          })
          return
        }
        if (owner === null && trackingDispatch && !terminalReportedForCurrentRun) {
          listener({
            callId,
            ...(requestId && { requestId }),
            kind: 'cancelled',
            status: 'idle',
            summary: '',
            triggerVoiceResponse: false,
          })
        }
        if (owner === null) {
          trackingDispatch = false
          callId = undefined
          requestId = undefined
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
            callId,
            ...(requestId && { requestId }),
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
            callId,
            ...(requestId && { requestId }),
            kind: 'question',
            status: 'waiting_question',
            summary: questionDetail
              ? `当前会话正在等待用户确认问题：${questionDetail}`
              : '当前会话有一项澄清问题正在等待用户确认。',
            triggerVoiceResponse: true,
          })
          return
        }

        if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'incomplete') {
          const completed = event.kind === 'completed'
          const result = readVoiceResult(normalizedSessionId,
            completed ? VOICE_COMPLETION_BRIEF_MAX_CHARS : VOICE_FAILURE_BRIEF_MAX_CHARS, event)
          if ((!result.callId || !callId || callId === result.callId) && (!requestId || requestId === event.id)) {
            terminalReportedForCurrentRun = true
          }
          listener({
            ...result,
            callId: result.callId ?? callId,
            kind: event.kind,
            requestId: event.id,
            status: completed ? 'completed' : 'failed',
            summary: result.summary || (completed ? '当前会话中的任务已经执行完成。' : '当前会话中的任务未能完成，请提醒用户查看聊天界面中的详细原因。'),
            triggerVoiceResponse: !(completed && 'silent' in result && result.silent),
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
