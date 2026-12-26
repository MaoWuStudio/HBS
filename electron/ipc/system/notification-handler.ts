// SPDX-License-Identifier: MPL-2.0
import { liveVoiceSessionManager } from '../../services/voice/live-voice-session-service'
import { app, BrowserWindow, ipcMain, Notification, shell, WebContentsView, type View, type WebContents } from 'electron'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { readStoredLiveVoiceTurnMetadata, readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../runtime/host-pinned-app-trust'
import { pendingClarificationRequests } from '../../services/chat/permissions/clarification'
import { loadConfig, updateConfig } from '../../services/config/config-store'
import {
  getDb,
  getMessagePage,
  getMessagesByIds,
  getSessionById,
  getSessionMetadata,
  onDatabaseClosing,
  type DbMessage,
} from '../../services/persistence/database/app-database'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from '../../services/persistence/database/harness-session-transcript-owner'
import { readHbsHarnessCoreSessionMessagePageInDatabase } from '../../services/persistence/database/hbs-harness-core-session-history-read'
import { HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../../services/persistence/database/hbs-harness-storage-schema'
import { projectRendererHistoryMessage } from '../../services/persistence/renderer-message-page-read-model'
import { monitorUsage } from '../../services/persistence/agent-usage-governance'
import { findUsageNotice } from '../../services/persistence/agent-usage-notice'
import { secretaryStore } from '../../services/secretary/secretary-runtime'
import { usageGovernanceChannels } from '@shared/agents/usageGovernance'
import {
  compactNotificationPreview,
  inQuietHours,
  WorkbenchNotificationService,
  type WorkbenchNotificationEventContext,
} from '../../services/notifications/workbench-notification-service'
import {
  subscribeWorkbenchAttention,
  subscribeSubagentCompletion,
  type WorkbenchAttentionEvent,
} from '../../services/notifications/workbench-notification-events'
import { WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL, WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, WORKBENCH_NOTIFICATION_OPEN_CHANNEL } from '@shared/contracts/workbenchNotifications'
import { getMainTranslator } from '../../i18n/main-locale'

function readRecentNotificationMessages(sessionId: string, limit: number): DbMessage[] {
  const database = getDb()
  return database.transaction(() => {
    const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
    if (owner === 'unassigned_v1') {
      assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
      return []
    }
    if (owner === 'core_v1') {
      return readHbsHarnessCoreSessionMessagePageInDatabase(database, {
        sessionId,
        limit,
        beforeMessageId: null,
      }).messages
    }
    return getMessagePage({ sessionId, limit }).messages
  })()
}

function readPendingQuestionPrompt(requestId: string, sessionId: string): string {
  const direct = pendingClarificationRequests.get(requestId)
  const target = direct?.sessionId === sessionId
    ? direct
    : [...pendingClarificationRequests.values()].find((item) => item.sessionId === sessionId)
  if (!target) return ''
  return target.request.questions
    .map((q) => {
      const opts = q.options.map((o) => o.label).filter(Boolean)
      return opts.length > 0 ? `${q.prompt}（${opts.slice(0, 3).join(' / ')}）` : q.prompt
    })
    .filter(Boolean)
    .join('；')
}

function describeWorkbenchNotificationEvent(event: WorkbenchAttentionEvent): WorkbenchNotificationEventContext {
  const session = getSessionById(event.sessionId)
  const metadata = getSessionMetadata(event.sessionId)
  const isSecretary = hasSecretaryProfile(metadata)
  let contactName: string | undefined
  if (isSecretary) {
    if (typeof metadata?.secretarySpecialist === 'string' && session?.title?.trim()) {
      contactName = session.title.trim()
    } else {
      try {
        contactName = secretaryStore().profile().nickname?.trim() || session?.title?.trim() || getMainTranslator()('electronUi.secretaryDefaultName')
      } catch {
        contactName = session?.title?.trim() || getMainTranslator()('electronUi.secretaryDefaultName')
      }
    }
  }

  let topicHint: string | undefined
  const recent = readRecentNotificationMessages(event.sessionId, 8)
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const row = recent[i]!
    if (row.role !== 'user') continue
    const delegated = readVoiceDelegatedTurnMetadata(row.metadata)
    const voiceTurn = readStoredLiveVoiceTurnMetadata(row.metadata)
    if (voiceTurn?.syntheticUserPlaceholder) continue
    const candidate = compactNotificationPreview(delegated?.spokenRequest || row.content, 32)
    if (candidate) {
      topicHint = candidate
      break
    }
  }

  if (event.kind === 'question') {
    return {
      contactName,
      topicHint,
      detail: readPendingQuestionPrompt(event.id, event.sessionId) || event.detail,
    }
  }
  if (event.kind === 'approval' || event.kind === 'subagent_completed' || event.kind === 'failed') {
    return { contactName, topicHint, detail: event.detail }
  }

  const summaries: string[] = []
  if (isSecretary) {
    const db = secretaryStore().db
    const turnKey = `hbs-core-turn:${event.id}`
    const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE)
    const outputIds = indexed
      ? db.prepare(`SELECT message_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} WHERE session_id=? AND turn_id=? ORDER BY output_ordinal`)
          .pluck()
          .all(event.sessionId, turnKey)
          .filter((id): id is string => typeof id === 'string')
      : []
    const lookupIds = outputIds.length
      ? outputIds
      : [event.assistantMessageId, event.id].filter((id): id is string => typeof id === 'string' && id.length > 0)
    const rows = lookupIds.length
      ? getMessagesByIds(event.sessionId, lookupIds, { imageRead: 'references', degradeCorrupted: true })
      : []
    const receipts = db.prepare('SELECT summary FROM secretary_action_receipts WHERE session=? AND turn=? ORDER BY rowid')
      .pluck()
      .all(event.sessionId, turnKey)
      .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    const stickers = db.prepare("SELECT json_extract(payload,'$.name') FROM secretary_rich WHERE session=? AND kind='sticker' AND instr(id,?)=1")
      .pluck()
      .all(event.sessionId, `sticker:${turnKey}:`)
      .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    for (const row of rows) {
      if (row.role !== 'assistant') continue
      if (row.content.trim()) summaries.push(compactNotificationPreview(row.content, 110))
      const projected = projectRendererHistoryMessage(event.sessionId, row)
      for (const item of collectChatDeliveredArtifacts(projected.toolCalls ?? [])) {
        summaries.push(getMainTranslator()('electronUi.deliveredFile', { name: item.name }))
      }
    }
    for (const receipt of receipts) summaries.push(receipt.trim())
    for (const sticker of stickers) summaries.push(getMainTranslator()('electronUi.sentSticker', { name: sticker }))
  }

  if (!summaries.length) {
    const directRows = event.assistantMessageId
      ? getMessagesByIds(event.sessionId, [event.assistantMessageId], { imageRead: 'references', degradeCorrupted: true })
      : []
    const targetAssistant = directRows.find((row) => row.role === 'assistant')
      ?? [...recent].reverse().find((row) => row.role === 'assistant' && !readStoredLiveVoiceTurnMetadata(row.metadata)?.syntheticAssistantPlaceholder)
    if (targetAssistant) {
      if (targetAssistant.content.trim()) {
        summaries.push(compactNotificationPreview(targetAssistant.content, 110))
      }
      const projected = projectRendererHistoryMessage(event.sessionId, targetAssistant)
      const files = collectChatDeliveredArtifacts(projected.toolCalls ?? []).map((item) => item.name)
      if (files.length && !summaries.length) {
        summaries.push(getMainTranslator()('electronUi.generatedFiles', { names: files.slice(0, 3).join(', ') }))
      }
    }
  }

  const detail = compactNotificationPreview([...new Set(summaries.filter(Boolean))].join(' '), 110) || event.detail
  return { contactName, topicHint, detail }
}

function contentsFocused(contents: WebContents): boolean {
  try {
    return !contents.isDestroyed() && (contents.isFocused() || contents.isDevToolsFocused())
  } catch { return false }
}

function viewFocused(view: View): boolean {
  try {
    if (!view.getVisible()) return false
    return (view instanceof WebContentsView && contentsFocused(view.webContents)) || view.children.some(viewFocused)
  } catch { return false } // Removing one view must not mask a focused sibling.
}

function workbenchFocused(main: BrowserWindow): boolean {
  // Traverse mounted views only. Hidden tabs and non-focusable overlays can outlive their host focus.
  const focused = (window: BrowserWindow) => {
    try {
      if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || !window.isFocusable()) return false
      return window.isFocused() || contentsFocused(window.webContents) || window.contentView.children.some(viewFocused)
    } catch {
      return false // A window may close during enumeration.
    }
  }
  return focused(main) || BrowserWindow.getAllWindows().some(window => window !== main && focused(window))
}

export function registerNotificationHandlers(getWindow: () => BrowserWindow | null, location: HostPinnedAppLocation) {
  const active = new Set<Notification>()
  const service = new WorkbenchNotificationService({
    isWindowFocused: workbenchFocused,
    isSessionInLiveVoiceCall: sessionId => liveVoiceSessionManager.hasSessionCall(sessionId),
    readStored: () => loadConfig().workbenchNotifications,
    writeStored: (value) => { updateConfig({ workbenchNotifications: value }) },
    desktopSupported: () => Notification.isSupported(),
    sessionTitle: (id) => getSessionById(id)?.title ?? null,
    describeEvent: (event) => describeWorkbenchNotificationEvent(event),
    desktop: (window, value, silent) => {
      const notification = new Notification({ title: value.title, body: value.body, silent })
      active.add(notification)
      notification.on('click', () => {
        if (window.isDestroyed()) return
        if (window.isMinimized()) window.restore()
        window.show(); window.focus()
        window.webContents.send(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, { sessionId: value.sessionId })
      })
      notification.on('close', () => active.delete(notification))
      notification.on('failed', (_event, error) => { active.delete(notification); console.warn('[notifications] System notification failed:', error) })
      notification.show()
    },
    sound: () => shell.beep(),
  })
  const unsubscribe = subscribeWorkbenchAttention((event) => { if (event.window === getWindow() && !event.window.isDestroyed()) service.observe(event) })
  const unsubscribeSubagents = subscribeSubagentCompletion((event) => { const window = getWindow(); if (window && !window.isDestroyed()) service.observe({ ...event, window, kind: 'subagent_completed' }) })
  ipcMain.handle(WORKBENCH_NOTIFICATION_SETTINGS_CHANNEL, (event) => { assertHostPinnedMainFrame(event, getWindow, location); return service.read() })
  ipcMain.handle(WORKBENCH_NOTIFICATION_UPDATE_CHANNEL, (event, payload: unknown) => { assertHostPinnedMainFrame(event, getWindow, location); return service.update(payload) })
  const db = getDb()
  const stop = monitorUsage(db, {
    quiet: now => inQuietHours(service.read().preferences.quietHours, new Date(now)),
    changed: () => {
      const window = getWindow()
      if (window && !window.isDestroyed()) window.webContents.send(usageGovernanceChannels.changed)
    },
    desktop: (id, body) => {
      const { preferences, desktopSupported } = service.read()
      if (!preferences.system || !desktopSupported) return false
      const notification = new Notification({ title: getMainTranslator()('electronUi.usageReminder'), body, silent: !preferences.sound })
      active.add(notification)
      notification.on('click', () => {
        const window = getWindow()
        if (!window || window.isDestroyed() || !db.open || !findUsageNotice(db, id)) return
        if (window.isMinimized()) window.restore()
        window.show()
        window.focus()
        window.webContents.send(usageGovernanceChannels.open, id)
      })
      notification.on('close', () => active.delete(notification))
      notification.on('failed', () => {
        active.delete(notification)
        if (db.open) db.prepare("UPDATE agent_usage_incidents SET delivery='unavailable',sentAt=NULL WHERE id=?").run(id)
      })
      notification.show()
      return true
    },
  })
  onDatabaseClosing(db, stop)
  app.once('will-quit', stop)
  app.once('will-quit', () => { unsubscribe(); unsubscribeSubagents(); active.clear() })
}
