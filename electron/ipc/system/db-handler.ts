// SPDX-License-Identifier: MPL-2.0
/**
 * Database IPC Handler — 将 SQLite CRUD 暴露给渲染进程
 */

import {
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from 'electron'
import {
  initDatabase,
  getDb,
  closeDatabase,
  getSessionMetadata,
  recoverInterruptedMessagesAfterHostRestart,
} from '../../services/persistence/database/app-database'
import { assertRendererMutableCanonicalMetadata } from '../../services/persistence/database/session-mutation-policy'
import { loadConfig, loadConfigAsync } from '../../services/config/config-store'
import { registerChatComposerDraftHandler } from '../chat/composer/chat-composer-draft-handler'
import { inheritSessionWebSearchExecution, migrateSessionWebSearchPreferences } from '../../services/persistence/session-web-search-preferences'
import {
  inheritSessionImageGenerationExecution,
  inheritSessionLiveVoiceExecution,
  inheritSessionSpeechToTextExecution,
  inheritSessionTextToSpeechExecution,
} from '../../services/persistence/session-modality-preferences'
import { creationGenerationDefaults } from '../../services/persistence/session-generation'
import { permissionDefaultsWorkspaceId, resolveScopedPermissionDefaults, SCOPED_PERMISSION_DEFAULT_KEYS } from '../../services/config/scoped-permission-defaults'
import { clearMainHbsSessionWorkspaceRootSelection } from '../../services/tools/permissions/session-workspace-root-selection'
import type {
  AbortProvisionalSessionInput,
} from '@shared/chat/provisionalSessionLifecycle'
import {
  SESSION_ABORT_PROVISIONAL_CHANNEL,
  SESSION_CREATE_CHANNEL,
  SESSION_CREATE_BRANCH_CHANNEL,
  SESSION_FINALIZE_DRAFT_CHANNEL,
  SESSION_PATCH_STATE_CHANNEL,
  SESSION_RENAME_CHANNEL,
  type CreateSessionCommandRequest,
  type CreateSessionBranchCommandRequest,
  type FinalizeSessionDraftCommandRequest,
  type RenameSessionCommandRequest,
} from '@shared/chat/sessionHostCommands'
import {
  assertHostPinnedMainFrame,
  type HostPinnedAppLocation,
} from '../runtime/host-pinned-app-trust'
import {
  beginMainStartupHistoryRecovery,
  completeMainStartupHistoryRecovery,
  failMainStartupHistoryRecovery,
} from '../../services/persistence/startup-history-recovery-lifecycle'
import {
  abortEmptyProvisionalSessionCompletely,
} from '../../services/session-operations/session-deletion'
import {
  listOrphanedEmptyProvisionalSessions,
} from '../../services/persistence/database/provisional-session-lifecycle'
import { branchHistory, editHistoryMessage, truncateHistory } from '../../services/persistence/session-history-commands'
import {
  projectRendererReadableSessionMetadata,
} from '../../services/persistence/database/main-session-renderer-metadata'
import {
  recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart,
} from '../../services/persistence/database/hbs-harness-core-startup-recovery'
import {
  createMainOwnedSession,
} from '../../services/persistence/main-owned-session-service'
import {
  finalizeMainOwnedSessionDraft,
  patchRendererSessionState,
  renameMainOwnedSession,
} from '../../services/persistence/main-owned-session-state-service'
import { SESSION_INDEX_LIST_CHANNEL } from '@shared/chat/workbenchMessageProtocol'
import { SESSION_INDEX_PAGE_CHANNEL, SESSION_TEXT_SEARCH_CHANNEL } from '@shared/chat/sessionDiscovery'
import { readOpenToolResult, releaseOpenToolResult } from '../../services/persistence/renderer-tool-result-reader'
import { VIDEO_RECEIPTS } from '@shared/chat/videoReceipts'
import { videoReceipts } from '../../services/tools/video-generation/video-journal'
import { registerSessionImagePreviewHandler } from '../chat/history/session-image-preview-handler'
import { SESSION_TOOL_RESULT_READ_CHANNEL, SESSION_TOOL_RESULT_RELEASE_CHANNEL } from '@shared/chat/rendererToolResultReadback'
import { parseToolResultRequest } from '../../services/persistence/renderer-tool-result-readback'
import {
  SESSION_MESSAGE_PAGE_LOAD_CHANNEL,
} from '@shared/chat/rendererMessagePage'
import {
  parseSessionNavigationOutlineRequest,
  SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL,
} from '@shared/chat/sessionNavigationOutline'
import {
  parseSessionCacheUsageRequest,
  SESSION_CACHE_USAGE_READ_CHANNEL,
} from '@shared/chat/sessionCacheUsage'
import {
  projectRendererSessionHistoryBranch,
  projectRendererSessionHistoryMutation,
  projectRendererSessionHistoryTruncate,
} from '../../services/persistence/renderer-message-page-read-model'
import { rendererHistoryReader } from '../../services/persistence/renderer-history-reader'

function isHistoryPayload(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function historyTarget(payload: unknown) {
  if (!isHistoryPayload(payload) || typeof payload.sessionId !== 'string' || !payload.sessionId.trim()
    || typeof payload.messageId !== 'string' || !payload.messageId.trim()
    || (payload.timestamp !== undefined && (typeof payload.timestamp !== 'number' || !Number.isFinite(payload.timestamp)))) {
    throw new TypeError('session_history_target_invalid')
  }
  return { sessionId: payload.sessionId, messageId: payload.messageId.trim(),
    ...(payload.timestamp !== undefined ? { timestamp: payload.timestamp } : {}) }
}

function assertBranchPayload(value: unknown): asserts value is CreateSessionBranchCommandRequest {
  // The session owner validates metadata contents and reserved fields before persistence.
  if (!isHistoryPayload(value) || typeof value.sourceSessionId !== 'string' || !value.sourceSessionId.trim()
    || value.predictionCandidateId !== undefined && (typeof value.predictionCandidateId !== 'string' || !value.predictionCandidateId.trim())
    || typeof value.title !== 'string' || (value.throughMessageId !== undefined && typeof value.throughMessageId !== 'string')
    || (value.initialMetadata != null && !isHistoryPayload(value.initialMetadata))) {
    throw new TypeError('create_session_branch_request_invalid')
  }
}

function assertRendererGenericSessionMutationAllowed(sessionId: string): void {
  assertRendererMutableCanonicalMetadata(getSessionMetadata(sessionId.trim()))
}

/** 注册所有数据库 IPC handler（必须在 app.whenReady 后调用） */
export async function registerDbHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
): Promise<void> {
  beginMainStartupHistoryRecovery()
  try {
    initDatabase()
  } catch (error) {
    failMainStartupHistoryRecovery()
    throw error
  }
  try {
    recoverInterruptedMessagesAfterHostRestart()
  } catch (error) {
    console.error('[DB] Legacy interrupted message recovery failed:', error)
  }
  try {
    await recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart()
  } catch (error) {
    console.error('[DB] Harness Core interrupted session recovery failed:', error)
  }
  try {
    for (const orphan of listOrphanedEmptyProvisionalSessions(getDb())) {
      try {
        const result = await abortEmptyProvisionalSessionCompletely(orphan)
        if (result.aborted) {
          clearMainHbsSessionWorkspaceRootSelection(orphan.sessionId)
        }
      } catch (entryError) {
        console.error('[DB] Orphaned provisional session cleanup failed:', orphan.sessionId, entryError)
      }
    }
  } catch (error) {
    console.error('[DB] Orphaned provisional session sweep failed:', error)
  }
  completeMainStartupHistoryRecovery()
  // Resource index schema is initialized on demand by its store. Search
  // preference migration is best-effort and chat can still inherit defaults.
  try {
    const searchDefaults = loadConfig()
    migrateSessionWebSearchPreferences(getDb(), searchDefaults.agentProfiles ?? [], searchDefaults.webSearchSettings?.execution)
  } catch (error) {
    console.error('[DB] Session web search preference migration failed:', error)
  }
  registerChatComposerDraftHandler(windowGetter, hostPinnedAppLocation)
  // The BrowserWindow still hosts only the startup shell here, before React can
  // subscribe to chat events. The first DB message-page load is the reliable
  // authoritative hydration of the already-recovered transcript.

  const assertTrustedSender = (event: IpcMainInvokeEvent) => {
    assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
  }
  registerSessionImagePreviewHandler(assertTrustedSender)

  // ── Sessions ──

  // Some preferences are sent without awaiting their receipt. The index spans
  // all sessions, but a metadata read only depends on edits to that session.
  let pendingPatch: Promise<void> | undefined
  const pendingBySession = new Map<string, Promise<void>>()
  function afterSessionPatches<T>(event: IpcMainInvokeEvent, run: () => T, sessionId?: string) {
    const pending = sessionId === undefined ? pendingPatch : pendingBySession.get(sessionId)
    if (!pending) return run()
    return pending.then(() => {
      assertTrustedSender(event)
      return run()
    })
  }

  // These operations may acquire SQLite's single write lock. Wait asynchronously
  // for preceding patches instead of making Main contend with the writer.
  function handleSessionMutation<Input>(channel: string, mutate: (event: IpcMainInvokeEvent, input: Input) => unknown) {
    ipcMain.handle(channel, (event, input: Input) => {
      assertTrustedSender(event)
      return afterSessionPatches(event, () => mutate(event, input))
    })
  }

  ipcMain.handle(SESSION_INDEX_LIST_CHANNEL, (event) => {
    assertTrustedSender(event)
    return afterSessionPatches(event, () => rendererHistoryReader.read(getDb(), { index: true }))
  })

  ipcMain.handle(SESSION_INDEX_PAGE_CHANNEL, (event, input: unknown) => {
    assertTrustedSender(event)
    if (!isHistoryPayload(input)) throw new TypeError('session_index_page_invalid')
    const { cursor, includeSessionIds } = input
    if (includeSessionIds !== undefined && (!Array.isArray(includeSessionIds)
      || !includeSessionIds.every(id => typeof id === 'string' && id.trim()))) throw new TypeError('session_index_ids_invalid')
    if (cursor == null) return afterSessionPatches(event, () => rendererHistoryReader.read(getDb(), { indexPage: { includeSessionIds } }))
    if (!isHistoryPayload(cursor) || typeof cursor.sessionId !== 'string' || !cursor.sessionId.trim()
      || typeof cursor.activityAt !== 'number' || !Number.isFinite(cursor.activityAt)) throw new TypeError('session_index_cursor_invalid')
    const indexPage = { cursor: { sessionId: cursor.sessionId, activityAt: cursor.activityAt }, includeSessionIds }
    return afterSessionPatches(event, () => rendererHistoryReader.read(getDb(), { indexPage }))
  })

  ipcMain.handle(SESSION_TEXT_SEARCH_CHANNEL, (event, input: unknown) => {
    assertTrustedSender(event)
    if (!isHistoryPayload(input) || typeof input.query !== 'string' || !Array.isArray(input.sessionIds)
      || !input.sessionIds.every(id => typeof id === 'string' && id.trim())) throw new TypeError('session_search_invalid')
    const { sessionIds, query, cursor } = input
    if (cursor == null) return rendererHistoryReader.read(getDb(), { search: { query, sessionIds } })
    if (!isHistoryPayload(cursor) || typeof cursor.sessionId !== 'string' || !sessionIds.includes(cursor.sessionId)
      || typeof cursor.sequence !== 'number' || !Number.isSafeInteger(cursor.sequence) || cursor.sequence < 1) {
      throw new TypeError('session_search_cursor_invalid')
    }
    return rendererHistoryReader.read(getDb(), { search: {
      query, sessionIds, cursor: { sessionId: cursor.sessionId, sequence: cursor.sequence },
    } })
  })

  handleSessionMutation(SESSION_CREATE_CHANNEL, (event, request: CreateSessionCommandRequest) => {
    return loadConfigAsync([
      'agentProfiles', 'webSearchSettings', 'imageGenerationSettings', 'videoGenerationSettings', 'model3dGenerationSettings', 'audioGenerationSettings',
      'voiceSettings', 'workspaces', 'workspaceCollections', 'workspacePermissionDefaults',
      ...SCOPED_PERMISSION_DEFAULT_KEYS,
    ]).then(config => {
      assertTrustedSender(event)
      try {
        return createMainOwnedSession(request, {
          generationDefaults: creationGenerationDefaults(config, request.initialMetadata),
          webSearchExecutionSeed: inheritSessionWebSearchExecution(request.initialMetadata, config.agentProfiles ?? [], config.webSearchSettings?.execution),
          imageGenerationExecutionSeed: inheritSessionImageGenerationExecution(request.initialMetadata, config.agentProfiles ?? [], config.imageGenerationSettings?.execution),
          speechToTextExecutionSeed: inheritSessionSpeechToTextExecution(request.initialMetadata, config.agentProfiles ?? [], config.voiceSettings?.speechToText?.execution),
          textToSpeechExecutionSeed: inheritSessionTextToSpeechExecution(request.initialMetadata, config.agentProfiles ?? [], config.voiceSettings?.textToSpeech?.execution),
          liveVoiceExecutionSeed: inheritSessionLiveVoiceExecution(request.initialMetadata, config.agentProfiles ?? [], config.voiceSettings?.live?.execution),
          permissionModeSeed: resolveScopedPermissionDefaults(config, permissionDefaultsWorkspaceId(config, request.initialMetadata)).newSessionPermissionMode,
        })
      } catch (err) {
        console.error('[Session] create:', err)
        throw err
      }
    })
  })

  handleSessionMutation(SESSION_ABORT_PROVISIONAL_CHANNEL, (_event, input: AbortProvisionalSessionInput) => {
    assertRendererGenericSessionMutationAllowed(input.sessionId)
    return (async () => {
      try {
        const result = await abortEmptyProvisionalSessionCompletely(input)
        if (result.aborted) {
          clearMainHbsSessionWorkspaceRootSelection(input.sessionId.trim())
        }
        return result
      } catch (err) {
        console.error('[DB] abortEmptyProvisionalSession:', err)
        throw err
      }
    })()
  })

  handleSessionMutation(SESSION_FINALIZE_DRAFT_CHANNEL, (_event, input: FinalizeSessionDraftCommandRequest) => {
    try {
      return finalizeMainOwnedSessionDraft(input)
    } catch (err) {
      console.error('[Session] finalizeDraft:', err)
      throw err
    }
  })

  handleSessionMutation(SESSION_RENAME_CHANNEL, (_event, request: RenameSessionCommandRequest) => {
    try { return renameMainOwnedSession(request) }
    catch (err) {
      console.error('[Session] rename:', err)
      throw err
    }
  })

  ipcMain.handle(SESSION_PATCH_STATE_CHANNEL, (event, request: unknown) => {
    assertTrustedSender(event)
    const result = patchRendererSessionState(request)
    // The service validates the request synchronously before enqueueing it.
    const id = isHistoryPayload(request) && typeof request.sessionId === 'string' ? request.sessionId : undefined
    const settled = result.then(() => {}, error => { console.error('[Session] patchState:', error) })
    pendingPatch = settled
    if (id) pendingBySession.set(id, settled)
    void settled.then(() => {
      if (pendingPatch === settled) pendingPatch = undefined
      if (id && pendingBySession.get(id) === settled) pendingBySession.delete(id)
    })
    return result
  })

  ipcMain.handle('db:sessions:get-metadata', (event, id: string) => {
    assertTrustedSender(event)
    const read = () => {
      try { return projectRendererReadableSessionMetadata(getSessionMetadata(id)) }
      catch (err) {
        console.error('[DB] getSessionMetadata:', err)
        throw err
      }
    }
    return afterSessionPatches(event, read, id)
  })

  // ── Messages ──
  ipcMain.handle(VIDEO_RECEIPTS.retryModel3d, async (event, sessionId: unknown, messageId: unknown, callId: unknown) => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof messageId !== 'string' || !messageId.trim()
      || typeof callId !== 'string' || !callId.trim()) throw new TypeError('model3d_receipt_invalid')
    const { retryModel3dDownload } = await import('../../services/tools/video-generation/video-recovery')
    await retryModel3dDownload(sessionId, messageId, callId)
  })

  ipcMain.handle(VIDEO_RECEIPTS.read, (event, id: unknown) => {
    assertTrustedSender(event)
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('video_session_invalid')
    return videoReceipts(getDb(), id)
  })

  ipcMain.handle(SESSION_MESSAGE_PAGE_LOAD_CHANNEL, (event, payload: unknown) => {
    assertTrustedSender(event)
    const request = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
    if (!sessionId) return { messages: [], hasMore: false, historyRevision: 0, firstHistorySequence: null, lastHistorySequence: null }
    const { beforeMessageId, afterMessageId, aroundMessageId } = request
    const cursors = [beforeMessageId, afterMessageId, aroundMessageId].filter(id => id != null)
    if (cursors.length > 1 || cursors.some(id => typeof id !== 'string' || !id.trim())) {
      throw new TypeError('renderer_message_page_cursor_invalid')
    }
    return rendererHistoryReader.read(getDb(), { page: {
      sessionId,
      limit: typeof request.limit === 'number' ? request.limit : undefined,
      beforeMessageId: typeof beforeMessageId === 'string' ? beforeMessageId : null,
      ...(typeof afterMessageId === 'string' ? { afterMessageId } : {}),
      ...(typeof aroundMessageId === 'string' ? { aroundMessageId } : {}),
      ...(request.includeAssistantImageContent === true ? { includeAssistantImageContent: true } : {}),
      ...(request.deferLargeToolResults === true ? { deferLargeToolResults: true } : {}),
    } })
  })

  const readersByWindow = new WeakMap<Electron.WebContents, Map<string, ReturnType<typeof getDb>>>()
  function readerKey(sender: Electron.WebContents, value: unknown) {
    if (typeof value !== 'string' || !value) throw new TypeError('renderer_tool_result_reader_invalid')
    return sender.id + '/' + value
  }
  ipcMain.handle(SESSION_TOOL_RESULT_READ_CHANNEL, (event, payload: unknown, reader?: unknown) => {
    assertTrustedSender(event)
    const database = getDb()
    const key = reader === undefined ? undefined : readerKey(event.sender, reader)
    const request = parseToolResultRequest(payload)
    if (key) {
      const sender = event.sender
      let readers = readersByWindow.get(sender)
      if (!readers) {
        readers = new Map()
        readersByWindow.set(sender, readers)
        const close = () => {
          for (const [id, owner] of readers!) if (owner.open) releaseOpenToolResult(owner, id)
          readers!.clear()
        }
        sender.once('destroyed', close)
        sender.on('did-navigate', close)
        sender.on('render-process-gone', close)
      }
      const previous = readers.get(key)
      if (previous && previous !== database && previous.open) releaseOpenToolResult(previous, key)
      readers.set(key, database)
    }
    return readOpenToolResult(database, request, key)
  })
  ipcMain.handle(SESSION_TOOL_RESULT_RELEASE_CHANNEL, (event, reader: unknown) => {
    assertTrustedSender(event)
    const key = readerKey(event.sender, reader)
    const readers = readersByWindow.get(event.sender)
    const owner = readers?.get(key)
    if (owner?.open) releaseOpenToolResult(owner, key)
    readers?.delete(key)
  })

  ipcMain.handle(SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL, (event, payload: unknown) => {
    assertTrustedSender(event)
    const request = parseSessionNavigationOutlineRequest(payload)
    if (!request) return { sessionId: '', historyRevision: 0, turns: [] }
    return rendererHistoryReader.read(getDb(), { outline: request.sessionId })
  })

  ipcMain.handle(SESSION_CACHE_USAGE_READ_CHANNEL, (event, payload: unknown) => {
    assertTrustedSender(event)
    const request = parseSessionCacheUsageRequest(payload)
    if (!request) {
      return {
        sessionId: '',
        historyRevision: 0,
        cachedInputTokens: null,
        cacheMeasuredInputTokens: null,
        hasAssistantMessage: false,
      }
    }
    return rendererHistoryReader.read(getDb(), { cacheUsage: request })
  })

  handleSessionMutation('db:messages:edit-user-and-truncate', (_event, payload: unknown) => {
    const target = historyTarget(payload)
    if (!isHistoryPayload(payload) || typeof payload.content !== 'string') throw new TypeError('session_history_content_invalid')
    return editHistoryMessage({ ...target, content: payload.content })
      .then(projectRendererSessionHistoryMutation)
      .catch((err) => {
        console.error('[DB] editSessionUserMessageAndTruncate:', err)
        throw err
      })
  })

  handleSessionMutation('db:messages:truncate-from', (_event, payload: unknown) => {
    const target = historyTarget(payload)
    if (!isHistoryPayload(payload) || (payload.prepareReplayUser !== undefined && typeof payload.prepareReplayUser !== 'boolean')) {
      throw new TypeError('session_history_replay_invalid')
    }
    return truncateHistory({ ...target, ...(payload.prepareReplayUser !== undefined ? { prepareReplayUser: payload.prepareReplayUser } : {}) })
      .then(projectRendererSessionHistoryTruncate)
      .catch((err) => {
        console.error('[DB] truncateSessionMessagesFrom:', err)
        throw err
      })
  })

  handleSessionMutation(SESSION_CREATE_BRANCH_CHANNEL, (
    event,
    request: unknown,
  ) => {
    assertBranchPayload(request)
    try {
      if (request.predictionCandidateId) {
        return import('../../services/prediction/chat-prediction-history').then(({ assertPredictionBranch }) => {
          assertTrustedSender(event)
          return projectRendererSessionHistoryBranch(branchHistory(request, assertPredictionBranch))
        })
      }
      const result = branchHistory(request)
      return projectRendererSessionHistoryBranch(result)
    }
    catch (err) {
      console.error('[DB] createSessionBranchThrough:', err)
      throw err
    }
  })

}

/** 应用退出时关闭数据库 */
export function shutdownDb() {
  return closeDatabase()
}
