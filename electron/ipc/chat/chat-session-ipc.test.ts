// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_COMPOSER_DRAFT_CHANNEL, type ComposerDraftResult } from '@shared/chat/chatComposerDraft'
import { CHAT_CONTEXT_RESET_CHANNEL, type ChatContextResetResult } from '@shared/chat/chatContextReset'
import {
  CHAT_HISTORY_REWIND_CHANNELS,
  type SessionHistoryRewindApi,
  type SessionHistoryRewindMutationResult,
  type SessionHistoryRewindStatus,
} from '@shared/chat/chatHistoryRewind'
import { CHAT_TURN_CONTROL_CHANNEL } from '@shared/chat/chatTurnControl'
import type { ContextCompactionCommandService } from '@shared/chat/contextCompactionCommand'
import {
  CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL,
  CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL,
  CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL,
  CHAT_STORED_ATTACHMENT_SAVE_CHANNEL,
} from '@shared/workspace/chatStoredAttachmentPreview'
import { readChatAttachmentPreviewSource } from '@shared/workspace/officeFilePreview'
import { encodeFixture, fixturePixels } from '../../services/providers/assets/test-support/image-fixtures.mts'

const mocks = vi.hoisted(() => ({
  root: '',
  exposed: new Map<string, unknown>(),
  invoke: vi.fn(),
  preloadEvent: undefined as unknown,
  draftRequest: vi.fn(),
  contextReset: vi.fn(),
  turnControl: { read: vi.fn(), enqueue: vi.fn(), act: vi.fn(), preferences: vi.fn() },
  goal: { create: vi.fn(), actAndInterrupt: vi.fn() },
  rewind: { begin: vi.fn(), undo: vi.fn(), read: vi.fn(), archive: vi.fn() },
  attachmentRead: vi.fn(),
  saveDialog: vi.fn(),
  openDialog: vi.fn(),
  clipboardWrite: vi.fn(),
  compactContext: vi.fn(),
  loadRuntime: vi.fn(async () => {}),
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    dialog: {
      showSaveDialog: mocks.saveDialog,
      showOpenDialog: mocks.openDialog,
    },
    clipboard: {
      write: mocks.clipboardWrite,
    },
    nativeImage: {
      createFromBuffer: (buf: Buffer) => ({
        isEmpty: () => buf.length === 0,
        toPNG: () => buf,
      }),
    },
    extra: {
      ipcRenderer: {
        invoke: mocks.invoke,
        on: vi.fn(),
        removeListener: vi.fn(),
      },
      contextBridge: {
        exposeInMainWorld: (name: string, value: unknown) => {
          mocks.exposed.set(name, value)
        },
      },
      webUtils: {
        getPathForFile: vi.fn(() => ''),
      },
      ClipboardItem: class MockClipboardItem {
        readonly items: Record<string, unknown>
        readonly types: string[]
        constructor(items: Record<string, unknown>) {
          this.items = items
          this.types = Object.keys(items)
        }
      },
    },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('../../services/persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => mocks.root,
}))

vi.mock('../../services/persistence/database/session-file-attachments', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/persistence/database/session-file-attachments')>(),
  readSessionFileAttachment: mocks.attachmentRead,
}))

vi.mock('../../services/persistence/database/chat-composer-draft-store', () => ({
  ChatComposerDraftStore: class { request = mocks.draftRequest },
}))

vi.mock('../../services/persistence/database/session-context-reset', () => ({
  resetChatSessionContext: mocks.contextReset,
}))

vi.mock('../../services/harness/sessions/chat-turn-control-service', () => ({
  currentChatTurnControlService: () => mocks.turnControl,
}))

vi.mock('../../services/harness/sessions/chat-goal-controller', () => ({
  currentChatGoalController: () => mocks.goal,
}))

vi.mock('../../services/persistence/database/session-history-rewind', () => ({
  beginSessionHistoryRewind: mocks.rewind.begin,
  undoSessionHistoryRewind: mocks.rewind.undo,
  getSessionHistoryRewindStatus: mocks.rewind.read,
  loadSessionHistoryRewindArchivePage: mocks.rewind.archive,
}))

import '../../preload'
import { registerChatComposerDraftHandler } from './composer/chat-composer-draft-handler'
import { registerChatStoredAttachmentPreviewHandlers } from './composer/chat-stored-attachment-preview-handler'
import { registerChatContextResetHandlers } from './context/chat-context-reset-handler'
import { registerContextCompactionCommandHandlers } from './context/context-compaction-command-handler'
import { registerChatTurnControlHandler } from './dispatch/chat-turn-control-handler'
import { registerSessionHistoryRewindHandlers } from './history/session-history-rewind-handler'
import { retainChatStoredFile } from '../../services/persistence/chat-stored-file'
import { tryAcquireChatSessionOperation } from '../../services/chat/history/chat-session-operation-admission'
import { SessionHistoryRewindError } from '../../services/persistence/database/session-history-rewind-state'
import { OfficeWorkbookPreview, readChatAttachmentOfficePreview } from '../../services/workspace/files/office-file-preview'
import { createWorkbenchMediaProtocolHandler } from '../../services/workspace/media/workbench-media-protocol'

const preloadApi = mocks.exposed.get('workbench') as Pick<Window['workbench'], 'resetChatSessionContext'> & SessionHistoryRewindApi

function createPinnedWindow(origin = 'http://127.0.0.1:5173') {
  const frame = { url: `${origin}/#/chat` }
  const contents = { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false, send: vi.fn() }
  const win = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  const trustedEvent = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const untrustedSender = { sender: {}, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const untrustedSubframe = { sender: contents, senderFrame: { url: frame.url } } as unknown as IpcMainInvokeEvent
  const location = { kind: 'development-origin' as const, origin }
  return { frame, contents, win, trustedEvent, untrustedSender, untrustedSubframe, location }
}

describe('chat composer draft and turn control IPC', () => {
  let pinned: ReturnType<typeof createPinnedWindow>

  beforeEach(() => {
    vi.clearAllMocks()
    electronHarness.resetIpcState()
    pinned = createPinnedWindow('http://localhost:5173')
    registerChatComposerDraftHandler(() => pinned.win, pinned.location)
    registerChatTurnControlHandler(() => pinned.win, pinned.location, mocks.loadRuntime)
  })

  it('checks the pinned sender and exact request before accessing private draft data', () => {
    const call = (raw: unknown, sender = pinned.trustedEvent) =>
      electronHarness.ipcHandlers.get(CHAT_COMPOSER_DRAFT_CHANNEL)!(sender, raw) as ComposerDraftResult
    const request = { type: 'read', key: { scope: 'main', sessionId: 's' } }
    expect(() => call(request, pinned.untrustedSender)).toThrow('sender_untrusted')
    expect(() => call(request, pinned.untrustedSubframe)).toThrow('sender_untrusted')
    expect(call({ ...request, overwrite: true })).toEqual({ ok: false, error: 'composer_draft_invalid_request' })
    expect(mocks.draftRequest).not.toHaveBeenCalled()
    mocks.draftRequest.mockReturnValue({ ok: false, error: 'composer_draft_conflict' })
    expect(call(request)).toEqual({ ok: false, error: 'composer_draft_conflict' })
    expect(mocks.draftRequest).toHaveBeenCalledWith(request)
  })

  it('routes explicit Goal actions to the goal owner only from the pinned app', async () => {
    const call = (request: unknown, sender = pinned.trustedEvent) => electronHarness.ipcHandlers.get(CHAT_TURN_CONTROL_CHANNEL)!(sender, request)
    const create = { type: 'goal_create', sessionId: 's', goalId: 'g', sourceMessageId: 'u' }
    await call(create)
    expect(mocks.goal.create).toHaveBeenCalledWith(create)
    expect(mocks.turnControl.enqueue).not.toHaveBeenCalled()
    const action = { type: 'goal_action', sessionId: 's', goalId: 'g', action: 'resume' }
    await call(action)
    expect(mocks.goal.actAndInterrupt).toHaveBeenCalledWith(action)
    await expect(call(action, pinned.untrustedSender)).rejects.toThrow('sender_untrusted')
    expect(mocks.goal.actAndInterrupt).toHaveBeenCalledTimes(1)
  })

  it('checks the pinned main frame before reading or changing pending messages and rejects forged receipts', async () => {
    const call = (request: unknown, sender = pinned.trustedEvent) => electronHarness.ipcHandlers.get(CHAT_TURN_CONTROL_CHANNEL)!(sender, request)
    await expect(call({ type: 'read', sessionId: 'private' }, pinned.untrustedSender)).rejects.toThrow('sender_untrusted')
    await expect(call({ type: 'read', sessionId: 'private' }, pinned.untrustedSubframe)).rejects.toThrow('sender_untrusted')
    expect(mocks.loadRuntime).not.toHaveBeenCalled()
    expect(mocks.turnControl.read).not.toHaveBeenCalled()

    expect(await call({ type: 'accepted', sessionId: 's', itemId: 'q' })).toEqual({ ok: false, error: 'chat_turn_control_invalid_request' })
    const request = { type: 'cancel', sessionId: 's', itemId: 'q', expectedRevision: 3 }
    mocks.turnControl.act.mockReturnValue({ sessionId: 's', revision: 4 })
    expect(await call(request)).toEqual({ ok: true, snapshot: { sessionId: 's', revision: 4 } })
    expect(mocks.turnControl.act).toHaveBeenCalledWith(request)
    mocks.turnControl.act.mockImplementationOnce(() => { throw new Error('chat_turn_control_already_receiving') })
    expect(await call(request)).toEqual({ ok: false, error: 'chat_turn_control_already_receiving' })
  })
})

describe('context reset named preload and Host boundary', () => {
  const input = { sessionId: 'session-a', requestId: 'clear-request', expectedHistoryRevision: 10 }
  let pinned: ReturnType<typeof createPinnedWindow>

  beforeEach(() => {
    electronHarness.resetIpcState()
    mocks.contextReset.mockReset()
    pinned = createPinnedWindow()
    mocks.preloadEvent = pinned.trustedEvent
    mocks.invoke.mockReset().mockImplementation(async (name: string, value: unknown) => electronHarness.ipcHandlers.get(name)!(mocks.preloadEvent, value))
    registerChatContextResetHandlers(() => pinned.win, pinned.location)
  })

  it('transports the revision-bound request and broadcasts the committed unchanged transcript page', async () => {
    const result: ChatContextResetResult = {
      ok: true,
      value: {
        sessionId: 'session-a', historyRevision: 11, messageCount: 1, changed: true,
        contextReset: { version: 1, requestId: input.requestId, checkpointId: 'context-reset', boundaryMessageId: 'before', anchorMessageId: 'before', boundaryHistorySequence: 1, sourceMessageCount: 1, createdAt: 2 },
        session: { id: 'session-a', title: 'Same session', createdAt: 1, updatedAt: 2, messageCount: 1 },
        messagePage: { historyRevision: 11, hasMore: false, firstHistorySequence: 1, lastHistorySequence: 1, messages: [{ id: 'before', role: 'user', content: 'retained bytes', isComplete: true, historySequence: 1, timestamp: 1 }] },
      },
    }
    mocks.contextReset.mockReturnValue(result)
    expect(await preloadApi.resetChatSessionContext(input)).toEqual(result)
    expect(mocks.invoke).toHaveBeenCalledWith(CHAT_CONTEXT_RESET_CHANNEL, input)
    expect(mocks.contextReset).toHaveBeenCalledExactlyOnceWith(input)
    expect(pinned.contents.send).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      source: 'chat_context_reset', historyRevision: 11, messagePage: result.value.messagePage,
    }))
  })

  it('rejects malformed requests and untrusted frames before touching the context owner', async () => {
    for (const payload of [{ ...input, expectedHistoryRevision: -1 }, { ...input, sessionId: '' }, { ...input, discardMessages: true }]) {
      expect(electronHarness.ipcHandlers.get(CHAT_CONTEXT_RESET_CHANNEL)!(pinned.trustedEvent, payload)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    }
    mocks.preloadEvent = pinned.untrustedSubframe
    await expect(preloadApi.resetChatSessionContext(input)).rejects.toThrow()
    expect(mocks.contextReset).not.toHaveBeenCalled()
    expect(pinned.contents.send).not.toHaveBeenCalled()
  })
})

describe('context compaction command IPC handler', () => {
  let pinned: ReturnType<typeof createPinnedWindow>

  function handler() {
    const registered = electronHarness.ipcHandlers.get('chat:compact-context')
    if (!registered) throw new Error('context compaction handler was not registered')
    return registered
  }

  beforeEach(() => {
    electronHarness.resetIpcState()
    mocks.compactContext.mockReset()
    mocks.turnControl.enqueue.mockReset()
    mocks.loadRuntime.mockReset().mockResolvedValue(undefined)
    pinned = createPinnedWindow()
    registerContextCompactionCommandHandlers(
      () => pinned.win,
      pinned.location,
      { compactContext: mocks.compactContext } as ContextCompactionCommandService,
      mocks.loadRuntime,
    )
  })

  it('hands a contended composer submission to its own session queue before starting a summary', async () => {
    const queueIfBusy = {
      type: 'enqueue', mode: 'queue', sessionId: 's',
      send: { sessionId: 's', requestId: 'shrink', commandAction: 'compact', userTurn: { version: 1, messageId: 'user-shrink', displayContent: '/compact API' } },
    }
    const input = { sessionId: 's', mode: 'commit', focusInstruction: ' API ', queueIfBusy }
    mocks.turnControl.enqueue.mockReturnValue({ queue: [] })
    await expect(handler()(pinned.trustedEvent, input)).resolves.toEqual({ status: 'queued' })
    expect(mocks.loadRuntime).toHaveBeenCalledOnce()
    expect(mocks.turnControl.enqueue).toHaveBeenCalledExactlyOnceWith(queueIfBusy, { compactIfIdle: 'API' })
    expect(mocks.compactContext).not.toHaveBeenCalled()
    await expect(handler()(pinned.trustedEvent, { ...input, sessionId: 'other' })).resolves.toMatchObject({ status: 'failed', reason: 'invalid_request' })
    mocks.turnControl.enqueue.mockReturnValue(null)
    mocks.compactContext.mockResolvedValue({ status: 'not_viable' })
    await expect(handler()(pinned.trustedEvent, input)).resolves.toMatchObject({ status: 'not_viable' })
    expect(mocks.compactContext).toHaveBeenCalledExactlyOnceWith({ sessionId: 's', mode: 'commit', focusInstruction: 'API' })
  })

  it('trust-checks the sender, validates input, and forwards a normalized command to the service', async () => {
    await expect(handler()(pinned.untrustedSender, { sessionId: 'session-1', mode: 'commit' }))
      .rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    expect(mocks.compactContext).not.toHaveBeenCalled()

    await expect(handler()(pinned.trustedEvent, { sessionId: ' ', mode: 'replace-everything' })).resolves.toEqual({
      status: 'failed', sourceTokens: 0, replacementTokens: 0, savedTokens: 0, reason: 'invalid_request',
    })
    expect(mocks.compactContext).not.toHaveBeenCalled()

    const expected = { status: 'compacted' as const, sourceTokens: 4_000, replacementTokens: 900, savedTokens: 3_100, checkpointId: 'checkpoint-1' }
    mocks.compactContext.mockResolvedValue(expected)
    await expect(handler()(pinned.trustedEvent, { sessionId: '  session-1  ', mode: 'commit', focusInstruction: '  API  ' })).resolves.toEqual(expected)
    expect(mocks.compactContext).toHaveBeenCalledWith({ sessionId: 'session-1', focusInstruction: 'API', mode: 'commit' })
  })

  it('rejects manual compaction while active chat owns the session and holds its lease until settled', async () => {
    const activeChat = tryAcquireChatSessionOperation({ sessionId: 'session-active', owner: 'chat_dispatch' })
    expect(activeChat.ok).toBe(true)
    if (!activeChat.ok) throw new Error('failed to arrange active chat admission')
    try {
      await expect(handler()(pinned.trustedEvent, { sessionId: 'session-active', mode: 'commit' })).resolves.toEqual({
        status: 'failed', sourceTokens: 0, replacementTokens: 0, savedTokens: 0, reason: 'chat_session_dispatch_in_progress',
      })
      expect(mocks.compactContext).not.toHaveBeenCalled()
    } finally { activeChat.lease.release() }

    const expected = { status: 'compacted' as const, sourceTokens: 2_000, replacementTokens: 500, savedTokens: 1_500 }
    let finishCompaction!: (result: typeof expected) => void
    mocks.compactContext.mockImplementationOnce(async () => await new Promise((resolve) => { finishCompaction = resolve }))

    const compacting = handler()(pinned.trustedEvent, { sessionId: 'session-compacting', mode: 'commit' })
    expect(mocks.compactContext).toHaveBeenCalledOnce()
    expect(tryAcquireChatSessionOperation({ sessionId: 'session-compacting', owner: 'chat_dispatch' })).toEqual({
      ok: false, activeOwner: 'manual_context_compaction',
    })

    finishCompaction(expected)
    await expect(compacting).resolves.toEqual(expected)
    const afterSettlement = tryAcquireChatSessionOperation({ sessionId: 'session-compacting', owner: 'chat_dispatch' })
    expect(afterSettlement.ok).toBe(true)
    if (afterSettlement.ok) afterSettlement.lease.release()
  })

  it('returns an explicit failure when the service throws and allows subsequent recovery', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      mocks.compactContext.mockRejectedValueOnce(new Error('database unavailable'))
      await expect(handler()(pinned.trustedEvent, { sessionId: 'session-1', mode: 'preview' })).resolves.toEqual({
        status: 'failed', sourceTokens: 0, replacementTokens: 0, savedTokens: 0, reason: 'context_compaction_service_failed',
      })

      const recovered = { status: 'compacted' as const, sourceTokens: 2_000, replacementTokens: 500, savedTokens: 1_500 }
      mocks.compactContext.mockResolvedValueOnce(recovered)
      await expect(handler()(pinned.trustedEvent, { sessionId: 'session-1', mode: 'preview' })).resolves.toEqual(recovered)
      expect(mocks.compactContext).toHaveBeenCalledTimes(2)
    } finally { errorSpy.mockRestore() }
  })

  it('publishes typed manual telemetry to the owning session', async () => {
    const summary = ` ${'x'.repeat(70_000)}\0tail `
    const telemetry = {
      attemptId: 'manual-attempt-1',
      segmentId: 'checkpoint-1',
      trigger: 'manual' as const,
      outcome: 'succeeded' as const,
      checkpointStatus: 'persisted' as const,
      summaryUsage: { inputTokens: 120, outputTokens: 30, usageEventSemantics: 'cumulative_snapshot' as const },
    }
    mocks.compactContext.mockResolvedValue({
      status: 'compacted', sourceTokens: 4_000, replacementTokens: 900, savedTokens: 3_100,
      checkpointId: 'checkpoint-1', anchorMessageId: 'assistant-1', sourceMessageCount: 2, summary, telemetry,
    })

    await handler()(pinned.trustedEvent, { sessionId: 'session-1', mode: 'commit' })

    const phases = pinned.contents.send.mock.calls.map((call) => call[1]).filter((message) => message.type === 'manual_compaction_activity')
    expect(phases.map((message) => [message.sessionId, message.payload])).toEqual([['session-1', true], ['session-1', false]])
    expect(pinned.contents.send).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      type: 'message_metadata',
      projectionOnly: true,
      sessionId: 'session-1',
      messageId: 'assistant-1',
      isComplete: false,
      meta: {
        contextCompactionTelemetry: telemetry,
        contextCompactionFold: expect.objectContaining({
          id: 'harness-core-context-compaction:checkpoint-1',
          summary,
          trigger: 'manual',
          sourceTokens: 4_000,
          replacementTokens: 900,
          sourceMessageCount: 2,
          savedTokens: 3_100,
          refs: ['harness-core:checkpoint-1'],
        }),
      },
      timestamp: expect.any(Number),
    }))
  })
})

describe('history rewind IPC and typed preload consumer', () => {
  const beginInput = { sessionId: 'session-a', userMessageId: 'user-3', requestId: 'request-1', expectedHistoryRevision: 10 }
  const undoInput = { sessionId: 'session-a', rewindId: 'rewind-1', expectedHistoryRevision: 11 }
  const archiveInput = { sessionId: 'session-a', rewindId: 'rewind-1', beforeMessageId: 'assistant-4' }
  let pinned: ReturnType<typeof createPinnedWindow>

  function snapshot(pending = true): SessionHistoryRewindMutationResult {
    const marker = { rewindId: 'rewind-1', userMessageId: 'user-3', prefixAnchorMessageId: 'assistant-2', archivedTurnCount: 2, createdAt: 100, status: 'pending' as const }
    const rewindStatus: SessionHistoryRewindStatus = pending
      ? { pending: { ...marker, requestId: 'request-1', draft: { messageId: 'user-3', content: 'original user text', attachments: [] } }, markers: [marker] }
      : { pending: null, markers: [] }
    return {
      sessionId: 'session-a', historyRevision: pending ? 11 : 12, messageCount: 2,
      session: { id: 'session-a', title: 'Session A', createdAt: 1, updatedAt: 100, messageCount: 2 },
      messagePage: {
        messages: [{ id: 'user-1', role: 'user', content: 'kept', timestamp: 1, historySequence: 1, isComplete: true }],
        hasMore: false, historyRevision: pending ? 11 : 12, firstHistorySequence: 1, lastHistorySequence: 1, rewindStatus,
      },
      rewindStatus,
    }
  }

  beforeEach(() => {
    electronHarness.resetIpcState()
    for (const owner of [mocks.rewind.begin, mocks.rewind.undo, mocks.rewind.read, mocks.rewind.archive]) owner.mockReset()
    pinned = createPinnedWindow()
    mocks.preloadEvent = pinned.trustedEvent
    mocks.invoke.mockReset().mockImplementation(async (channel: string, input: unknown) => {
      const handler = electronHarness.ipcHandlers.get(channel)
      if (!handler) throw new Error(`Unregistered test channel: ${channel}`)
      return handler(mocks.preloadEvent, input)
    })
    registerSessionHistoryRewindHandlers(() => pinned.win, pinned.location)
  })

  it('transports begin and undo through their registered channels and broadcasts the exact committed snapshot', async () => {
    const began = snapshot()
    const restored = snapshot(false)
    mocks.rewind.begin.mockReturnValue(began)
    mocks.rewind.undo.mockReturnValue(restored)
    expect(await preloadApi.beginSessionHistoryRewind(beginInput)).toEqual({ ok: true, value: began })
    expect(mocks.invoke).toHaveBeenCalledWith(CHAT_HISTORY_REWIND_CHANNELS.begin, beginInput)
    expect(mocks.rewind.begin).toHaveBeenCalledExactlyOnceWith(beginInput)
    expect(pinned.contents.send).toHaveBeenLastCalledWith('bridge:message', expect.objectContaining({
      type: 'session_history_commit', source: 'chat_history_rewind', sessionId: began.sessionId,
      messagePage: began.messagePage, historyRevision: began.historyRevision, session: began.session,
    }))
    expect(pinned.contents.send.mock.calls[0][1].messagePage).toBe(began.messagePage)

    expect(await preloadApi.undoSessionHistoryRewind(undoInput)).toEqual({ ok: true, value: restored })
    expect(mocks.invoke).toHaveBeenCalledWith(CHAT_HISTORY_REWIND_CHANNELS.undo, undoInput)
    expect(mocks.rewind.undo).toHaveBeenCalledExactlyOnceWith(undoInput)
    expect(pinned.contents.send).toHaveBeenLastCalledWith('bridge:message', expect.objectContaining({ source: 'chat_history_rewind_undo', messagePage: restored.messagePage }))
    expect(mocks.rewind.read).not.toHaveBeenCalled()
    expect(mocks.rewind.archive).not.toHaveBeenCalled()
  })

  it('keeps status and archive reads read-only and never caches pending across a later read', async () => {
    const first = { sessionId: 'session-a', historyRevision: 11, rewindStatus: snapshot().rewindStatus }
    const second = { sessionId: 'session-a', historyRevision: 12, rewindStatus: snapshot(false).rewindStatus }
    mocks.rewind.read.mockReturnValueOnce(first).mockReturnValueOnce(second)
    const archive = { sessionId: 'session-a', rewindId: 'rewind-1', messagePage: snapshot().messagePage }
    mocks.rewind.archive.mockReturnValue(archive)
    expect(await preloadApi.getSessionHistoryRewindStatus({ sessionId: 'session-a' })).toEqual({ ok: true, value: first })
    expect(await preloadApi.getSessionHistoryRewindStatus({ sessionId: 'session-a' })).toEqual({ ok: true, value: second })
    expect(mocks.rewind.read).toHaveBeenCalledTimes(2)
    expect(mocks.rewind.read).toHaveBeenLastCalledWith('session-a')
    expect(await preloadApi.loadSessionHistoryRewindArchivePage(archiveInput)).toEqual({ ok: true, value: archive })
    expect(mocks.rewind.archive).toHaveBeenCalledExactlyOnceWith(archiveInput)
    expect(mocks.invoke).toHaveBeenLastCalledWith(CHAT_HISTORY_REWIND_CHANNELS.archivePage, archiveInput)
    expect(mocks.rewind.begin).not.toHaveBeenCalled()
    expect(mocks.rewind.undo).not.toHaveBeenCalled()
    expect(pinned.contents.send).not.toHaveBeenCalled()
  })

  it.each([
    [CHAT_HISTORY_REWIND_CHANNELS.begin, beginInput],
    [CHAT_HISTORY_REWIND_CHANNELS.undo, undoInput],
    [CHAT_HISTORY_REWIND_CHANNELS.read, { sessionId: 'session-a' }],
    [CHAT_HISTORY_REWIND_CHANNELS.archivePage, archiveInput],
  ])('rejects foreign windows, subframes and navigated main frames on %s before reaching the owner', async (channel, input) => {
    mocks.preloadEvent = pinned.untrustedSender
    await expect(mocks.invoke(channel, input)).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    mocks.preloadEvent = pinned.untrustedSubframe
    await expect(mocks.invoke(channel, input)).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    mocks.preloadEvent = pinned.trustedEvent
    pinned.frame.url = 'https://untrusted.invalid/'
    await expect(mocks.invoke(channel, input)).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    for (const owner of [mocks.rewind.begin, mocks.rewind.undo, mocks.rewind.read, mocks.rewind.archive]) expect(owner).not.toHaveBeenCalled()
    expect(pinned.contents.send).not.toHaveBeenCalled()
  })

  it.each([
    [CHAT_HISTORY_REWIND_CHANNELS.begin, null],
    [CHAT_HISTORY_REWIND_CHANNELS.begin, { ...beginInput, expectedHistoryRevision: -1 }],
    [CHAT_HISTORY_REWIND_CHANNELS.begin, { ...beginInput, expectedHistoryRevision: 1.5 }],
    [CHAT_HISTORY_REWIND_CHANNELS.begin, { ...beginInput, requestId: '' }],
    [CHAT_HISTORY_REWIND_CHANNELS.undo, { ...undoInput, rewindId: 12 }],
    [CHAT_HISTORY_REWIND_CHANNELS.read, { sessionId: [] }],
    [CHAT_HISTORY_REWIND_CHANNELS.archivePage, { ...archiveInput, beforeMessageId: {} }],
  ])('rejects malformed input to %s at the IPC boundary', async (channel, input) => {
    expect(await mocks.invoke(channel, input)).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    for (const owner of [mocks.rewind.begin, mocks.rewind.undo, mocks.rewind.read, mocks.rewind.archive]) expect(owner).not.toHaveBeenCalled()
    expect(pinned.contents.send).not.toHaveBeenCalled()
  })

  it('forwards only declared history selectors, preserves owner errors, and returns committed snapshots on event send failure', async () => {
    mocks.rewind.begin.mockReturnValue(snapshot())
    await mocks.invoke(CHAT_HISTORY_REWIND_CHANNELS.begin, {
      ...beginInput, permissionProfile: ':danger-full-access', draft: { content: 'forged replacement' },
      messagePage: { messages: [] }, source: 'chat_user_admission',
    })
    expect(mocks.rewind.begin).toHaveBeenCalledExactlyOnceWith(beginInput)
    expect(pinned.contents.send).toHaveBeenLastCalledWith('bridge:message', expect.objectContaining({ source: 'chat_history_rewind' }))

    pinned.contents.send.mockReset()
    for (const code of ['busy', 'conflict', 'not_editable'] as const) {
      mocks.rewind.begin.mockImplementationOnce(() => { throw new SessionHistoryRewindError(code, 'History has not changed.') })
      expect(await preloadApi.beginSessionHistoryRewind(beginInput)).toEqual({ ok: false, error: { code, message: 'History has not changed.' } })
    }
    expect(pinned.contents.send).not.toHaveBeenCalled()

    const committed = snapshot()
    mocks.rewind.begin.mockReturnValueOnce(committed)
    pinned.contents.send.mockImplementationOnce(() => { throw new Error('Window transport closed') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await preloadApi.beginSessionHistoryRewind(beginInput)).toEqual({ ok: true, value: committed })
    } finally { warn.mockRestore() }
  })
})

describe('chat stored attachment preview and export IPC', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 0 }
  const handlers = new Map<string, (event: IpcMainInvokeEvent, payload: unknown) => unknown>()
  const assertCurrent = vi.fn()
  const invoke = (channel: string, input: unknown = source) => handlers.get(channel)!({ sender: { id: 1 } } as IpcMainInvokeEvent, input)

  beforeEach(async () => {
    await fs.mkdir(parent, { recursive: true })
    mocks.root = await fs.mkdtemp(path.join(parent, 'stored-attachment-preview-'))
    mocks.attachmentRead.mockReset()
    mocks.saveDialog.mockReset()
    mocks.openDialog.mockReset()
    mocks.clipboardWrite.mockReset()
    assertCurrent.mockReset()
    handlers.clear()
    registerChatStoredAttachmentPreviewHandlers({
      handle: (channel, listener) => handlers.set(channel, listener),
      window: () => ({}) as never,
      assertCurrent,
    })
  })

  afterEach(async () => {
    if (path.dirname(mocks.root) === parent) {
      await fs.rm(mocks.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
    }
  })

  async function retain(name: string, content: string | Buffer, mimeType: string, delivery?: 'audio' | 'video') {
    const filename = path.join(mocks.root, name)
    await fs.writeFile(filename, content)
    const handle = await fs.open(filename, 'r')
    try {
      const storedFile = await retainChatStoredFile(handle.fd, Buffer.byteLength(content), undefined, delivery)
      mocks.attachmentRead.mockImplementation((sessionId: string, input: unknown) => {
        if (sessionId !== source.sessionId || JSON.stringify(input) !== JSON.stringify(source)) throw new Error('not in history')
        return { name, mimeType, content: '', storedFile }
      })
      return storedFile
    } finally { await handle.close() }
  }

  function makeTestZip(entries: ReadonlyArray<{ path: string; size: number }>): Buffer {
    const centralParts: Buffer[] = []
    for (const entry of entries) {
      const nameBytes = Buffer.from(entry.path, 'utf8')
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0)
      header.writeUInt32LE(entry.size, 24)
      header.writeUInt16LE(nameBytes.length, 28)
      centralParts.push(header, nameBytes)
    }
    const cdBuffer = Buffer.concat(centralParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(cdBuffer.length, 12)
    eocd.writeUInt32LE(0, 16)
    return Buffer.concat([cdBuffer, eocd])
  }

  it('serves an opaque PDF range only while the original remains visible in that session', async () => {
    const pdf = '%PDF-1.7\nretained original'
    await retain('original.pdf', pdf, 'application/pdf')
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, { ...source, sessionId: 'other' })).rejects.toThrow('not in history')
    const { url } = await invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL) as { url: string }
    const serve = createWorkbenchMediaProtocolHandler()
    const range = await serve(new Request(url, { headers: { Range: 'bytes=0-7' } }))
    expect(range.status).toBe(206)
    expect(range.headers.get('content-type')).toBe('application/pdf')
    expect(await range.text()).toBe(pdf.slice(0, 8))
    mocks.attachmentRead.mockImplementation(() => { throw new Error('history rewound') })
    expect((await serve(new Request(url))).ok).toBe(false)
  })

  it('previews a bounded character window, saves the complete original, and cleans up temp copy if authority is lost', async () => {
    const original = `${'a'.repeat(65_535)}😀余下原文`
    await retain('original.txt', original, 'text/plain')
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL)).resolves.toEqual({ kind: 'text', text: `${'a'.repeat(65_535)}😀`, truncated: true })
    const destination = path.join(mocks.root, 'copy.txt')
    mocks.saveDialog.mockResolvedValue({ canceled: false, filePath: destination })
    await expect(invoke(CHAT_STORED_ATTACHMENT_SAVE_CHANNEL)).resolves.toEqual({ path: destination })
    expect(await fs.readFile(destination, 'utf8')).toBe(original)
    expect(assertCurrent).toHaveBeenCalledTimes(2)
    expect((await fs.readdir(mocks.root)).some((name) => name.startsWith('.hbs-attachment-'))).toBe(false)

    await fs.writeFile(destination, 'at selection')
    assertCurrent.mockReset().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw new Error('window changed while saving')
    })
    await expect(invoke(CHAT_STORED_ATTACHMENT_SAVE_CHANNEL)).rejects.toThrow('window changed while saving')
    expect(await fs.readFile(destination, 'utf8')).toBe('at selection')
    expect((await fs.readdir(mocks.root)).some((name) => name.startsWith('.hbs-attachment-'))).toBe(false)
  })

  it('serves HTTP 206 Byte-Range streams for media, keeps SVG out of raster preview URLs, and invalidates replaced deliveries', async () => {
    const serve = createWorkbenchMediaProtocolHandler()
    for (const [name, mimeType, kind] of [
      ['clip.mp4', 'video/mp4', 'video'],
      ['voice.mp3', 'audio/mpeg', 'audio'],
      ['photo.webp', 'image/webp', 'image'],
    ] as const) {
      await retain(name, `payload-${kind}`, mimeType)
      const result = await invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL) as { kind: string; url: string; mimeType: string }
      expect(result).toMatchObject({ kind, mimeType })
      const range = await serve(new Request(result.url, { headers: { Range: 'bytes=0-6' } }))
      expect(range.status).toBe(206)
      expect(range.headers.get('content-type')).toBe(mimeType)
      expect(await range.text()).toBe('payload')
    }

    await retain('diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image/svg+xml')
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL)).resolves.toMatchObject({ kind: 'text' })

    const original = await retain('clip.mp4', 'original', 'video/mp4', 'video')
    const preview = await invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL) as { url: string; revision: string }
    expect(preview.revision).toEqual(original.sha256)
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, { ...source, sessionId: 'other' })).rejects.toThrow()
    expect(await (await serve(new Request(preview.url))).text()).toBe('original')
    const update = await retain('clip.mp4', 'replaced', 'video/mp4', 'video')
    expect(update.sha256).not.toEqual(original.sha256)
    expect((await serve(new Request(preview.url))).ok).toBe(false)
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL)).resolves.toMatchObject({ revision: update.sha256 })
  })

  it('reads ZIP Central Directory manifests without decompression and previews verified draftStoredFile receipts before send', async () => {
    const zipBytes = makeTestZip([{ path: 'docs/', size: 0 }, { path: 'docs/guide.md', size: 128 }])
    await retain('bundle.zip', zipBytes, 'application/zip')
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL)).resolves.toEqual({
      kind: 'archive',
      totalEntries: 2,
      truncated: false,
      entries: [
        { path: 'docs/', byteLength: 0, directory: true },
        { path: 'docs/guide.md', byteLength: 128, directory: false },
      ],
    })

    const draftStoredFile = await retain('draft-video.mp4', 'draft-video-bytes', 'video/mp4')
    mocks.attachmentRead.mockImplementation(() => { throw new Error('must not query session DB for draft preview') })
    const draftPreview = await invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, {
      draftStoredFile, name: 'draft-video.mp4', mimeType: 'video/mp4',
    }) as { kind: string; url: string; mimeType: string }
    expect(draftPreview).toMatchObject({ kind: 'video', mimeType: 'video/mp4' })
    await expect(invoke(CHAT_STORED_ATTACHMENT_PREVIEW_CHANNEL, {
      draftStoredFile: { ...draftStoredFile, sha256: `sha256:${'0'.repeat(64)}` },
      name: 'draft-video.mp4', mimeType: 'video/mp4',
    })).rejects.toThrow()
  })

  it('exports single and batch composer attachments with collision-safe names and copies payloads to OS clipboard', async () => {
    const originalPng = await encodeFixture({ create: { width: 2, height: 1, channels: 4, background: 'red' } })
    const storedShot = await retain('shot.png', originalPng, 'image/png')
    const exportDir = path.join(mocks.root, 'exported')
    await fs.mkdir(exportDir, { recursive: true })
    await fs.writeFile(path.join(exportDir, 'shot.png'), 'existing')

    mocks.openDialog.mockResolvedValue({ canceled: false, filePaths: [exportDir] })
    const batchResult = await invoke(CHAT_COMPOSER_ATTACHMENT_EXPORT_CHANNEL, {
      items: [
        { kind: 'stored', name: 'shot.png', storedFile: storedShot },
        { kind: 'base64', name: 'shot.png', base64Content: Buffer.from('second').toString('base64') },
        { kind: 'text', name: 'snippet.md', textContent: '# Title\nBody' },
      ],
    })
    expect(batchResult).toEqual({ savedCount: 3, targetPath: exportDir })
    expect(await fs.readFile(path.join(exportDir, 'shot.png'), 'utf8')).toBe('existing')
    expect(await fs.readFile(path.join(exportDir, 'shot (2).png'))).toEqual(originalPng)
    expect(await fs.readFile(path.join(exportDir, 'shot (3).png'), 'utf8')).toBe('second')
    expect(await fs.readFile(path.join(exportDir, 'snippet.md'), 'utf8')).toBe('# Title\nBody')

    await expect(invoke(CHAT_COMPOSER_ATTACHMENT_CLIPBOARD_CHANNEL, {
      text: 'hello',
      html: '<div data-hbs-clipboard-bundle="00000000-0000-0000-0000-000000000000"></div>',
      imageStoredFile: storedShot,
    })).resolves.toEqual({ ok: true })
    expect(mocks.clipboardWrite).toHaveBeenCalledTimes(1)
    const writtenItems = mocks.clipboardWrite.mock.calls[0]?.[0] as Array<{ items: Record<string, unknown>; types: string[] }>
    expect(writtenItems).toHaveLength(1)
    expect(writtenItems[0]?.types).toEqual(['text/plain', 'text/html', 'image/png'])
    expect(writtenItems[0]?.items['text/plain']).toBe('hello')
    const imageBlob = writtenItems[0]?.items['image/png'] as Blob
    expect((await fixturePixels(Buffer.from(await imageBlob.arrayBuffer()))).data).toEqual((await fixturePixels(originalPng)).data)
  })

  it('reads inline base64 draft CSV attachments without SQLite and validates/invalidates workbook caches', async () => {
    const csvBase64 = Buffer.from('metric,value\nlatency_ms,42\n', 'utf8').toString('base64')
    const parsed = readChatAttachmentPreviewSource({ draftInlineContent: csvBase64, name: 'metrics.csv', mimeType: 'text/csv' })
    expect(parsed).toEqual({ draftInlineContent: csvBase64, name: 'metrics.csv', mimeType: 'text/csv' })
    expect(() => readChatAttachmentPreviewSource({ draftInlineContent: 'not valid base64!!!', name: 'metrics.csv' })).toThrow()
    const inlineSheet = await readChatAttachmentOfficePreview(parsed, { requestId: 'req-inline-csv', rowLimit: 20, columnLimit: 10 }, new AbortController().signal)
    expect(inlineSheet.kind).toBe('sheet')
    if (inlineSheet.kind === 'sheet') {
      expect(inlineSheet.cells.map((c) => c.text)).toContain('latency_ms')
      expect(inlineSheet.cells.map((c) => c.text)).toContain('42')
    }
    expect(mocks.attachmentRead).not.toHaveBeenCalled()

    const saved = await retain('book.csv', 'header,value\nfirst,1\nsecond,2', 'text/csv')
    const readOriginal = mocks.attachmentRead.getMockImplementation()!
    const preview = new OfficeWorkbookPreview()
    const page = (rowOffset = 0) => readChatAttachmentOfficePreview(source, { requestId: 'workbook-page', rowOffset, rowLimit: 1 }, new AbortController().signal, preview)
    try {
      expect(await page()).toMatchObject({ revision: saved.sha256.slice(7), cells: [expect.objectContaining({ text: 'header' }), expect.anything()] })
      expect(await page(2)).toMatchObject({ cells: [expect.objectContaining({ text: 'second' }), expect.anything()] })
      mocks.attachmentRead.mockImplementationOnce(readOriginal).mockImplementationOnce(() => { throw new Error('rewound') })
      await expect(page(1)).rejects.toThrow('rewound')
      await fs.appendFile(path.join(mocks.root, 'chat-original-files', saved.id), 'changed')
      await expect(page(1)).rejects.toThrow('chat_attachment_original_unavailable')
    } finally { preview.close() }

    const receiptSaved = await retain('book2.csv', 'header,value\nfirst,1', 'text/csv')
    const receiptPath = path.join(mocks.root, 'chat-original-files', receiptSaved.id + '.json')
    const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'))
    const inconsistent = { ...receiptSaved, sha256: 'sha256:' + '0'.repeat(64) }
    await fs.writeFile(receiptPath, JSON.stringify({ ...receipt, file: inconsistent }))
    mocks.attachmentRead.mockReturnValue({ name: 'book2.csv', content: '', storedFile: inconsistent })
    const tamperedPreview = new OfficeWorkbookPreview()
    try {
      await expect(readChatAttachmentOfficePreview(source, { requestId: 'first' }, new AbortController().signal, tamperedPreview))
        .rejects.toThrow('chat_attachment_original_unavailable')
    } finally { tamperedPreview.close() }

    const inlinePreview = new OfficeWorkbookPreview()
    const send = (text: string) => mocks.attachmentRead.mockReturnValue({ name: 'book.csv', content: Buffer.from(text).toString('base64') })
    const inlinePage = (expectedRevision?: string) => readChatAttachmentOfficePreview(source, { requestId: 'inline-page', mode: 'text', expectedRevision }, new AbortController().signal, inlinePreview)
    try {
      send('a,b')
      const first = await inlinePage()
      expect(await inlinePage(first.revision)).toMatchObject({ text: 'a\tb', revision: first.revision })
      send('c,d')
      await expect(inlinePage(first.revision)).rejects.toThrow('文件已发生变化')
      expect(await inlinePage()).toMatchObject({ text: 'c\td', revision: expect.not.stringMatching(first.revision) })
    } finally { inlinePreview.close() }
  })
})
