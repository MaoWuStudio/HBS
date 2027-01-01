// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessMessage } from '@hongbaoshu/harness-core'
import { SESSION_CACHE_USAGE_READ_CHANNEL } from '@shared/chat/sessionCacheUsage'
import { VOICE_IPC_CHANNELS } from '@shared/contracts/voiceRouting'
import { SESSION_INDEX_PAGE_CHANNEL, SESSION_TEXT_SEARCH_CHANNEL } from '@shared/chat/sessionDiscovery'
import {
  SESSION_ABORT_PROVISIONAL_CHANNEL,
  SESSION_CREATE_BRANCH_CHANNEL,
  SESSION_CREATE_CHANNEL,
  SESSION_FINALIZE_DRAFT_CHANNEL,
  SESSION_PATCH_STATE_CHANNEL,
  SESSION_RENAME_CHANNEL,
} from '@shared/chat/sessionHostCommands'
import { SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL } from '@shared/chat/sessionNavigationOutline'
import { SESSION_IMAGE_PREVIEWS_CHANNEL, SESSION_MESSAGE_PAGE_LOAD_CHANNEL } from '@shared/chat/rendererMessagePage'
import { SESSION_TOOL_RESULT_READ_CHANNEL } from '@shared/chat/rendererToolResultReadback'
import { SESSION_INDEX_LIST_CHANNEL } from '@shared/chat/workbenchMessageProtocol'
import { SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY } from '@shared/selection-ai/selectionAiPersistedRun'
import type { AppConfig } from '../../services/config/config-store'
import { HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY } from '../../services/persistence/database/harness-session-transcript-owner'
import {
  HBS_HARNESS_CORE_SESSION_PROFILE,
  HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY,
} from '../../services/persistence/database/hbs-harness-core-session-profile'
import { projectHarnessTranscriptToHbsDbMessages } from '../../services/persistence/database/hbs-harness-message-codec'
import { migrateSessionWebSearchPreferences } from '../../services/persistence/session-web-search-preferences'
import { completeMainStartupHistoryRecovery, failMainStartupHistoryRecovery } from '../../services/persistence/startup-history-recovery-lifecycle'
import { resolveIssuedSessionImage } from '../../services/workspace/media/session-image-preview-capability'
import {
  allowsHostPagePermission,
  createHostPinnedAppLocation,
  installHostPagePermissions,
  isHostPinnedAppUrl,
  shouldOpenExternalFromHostPinnedApp,
} from './host-pinned-app-trust'

vi.mock('../../services/persistence/session-web-search-preferences', async (original) => ({
  ...await original<typeof import('../../services/persistence/session-web-search-preferences')>(),
  migrateSessionWebSearchPreferences: vi.fn(),
}))

const mocks = vi.hoisted(() => ({
  closing: vi.fn(),
  describeImages: vi.fn(),
  openImage: vi.fn(),
  database: {
    open: true,
    inTransaction: true,
    transaction: vi.fn((work: () => unknown) => () => work()),
  },
  assertHostPinnedMainFrame: vi.fn((): void => {
    throw new Error('runtime_privileged_ipc_sender_untrusted')
  }),
  createMainOwnedSession: vi.fn(),
  loadConfigAsync: vi.fn(),
  createMainOwnedSessionBranch: vi.fn(),
  listSessions: vi.fn(),
  abortEmptyProvisionalSessionCompletely: vi.fn(),
  finalizeMainOwnedSessionDraft: vi.fn(),
  patchRendererSessionState: vi.fn(),
  renameMainOwnedSession: vi.fn(),
  getSessionMetadata: vi.fn(),
  getMessages: vi.fn(),
  getMessagePage: vi.fn(),
  readHbsHarnessCoreSessionMessagePageInDatabase: vi.fn(),
  getSessionHistoryRevision: vi.fn(),
  getSessionByIdFromDatabase: vi.fn(),
  loadContextCompactionSessionSegments: vi.fn(),
  loadHbsHarnessCoreSnapshotInDatabase: vi.fn(),
  resolveHarnessSessionTranscriptOwnerInDatabase: vi.fn(),
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase: vi.fn(),
  editSessionUserMessageAndTruncate: vi.fn(),
  truncateSessionMessagesFrom: vi.fn(),
  editHbsHarnessCoreSessionUserMessageAndTruncate: vi.fn(),
  truncateHbsHarnessCoreSessionMessagesFrom: vi.fn(),
  createHbsHarnessCoreSessionBranchThrough: vi.fn(),
  recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart: vi.fn(async () => [{
    sessionId: 'startup-recovered-session',
  }]),
  startupWindowSend: vi.fn(),
  deleteTrashPermanentTool: vi.fn(),
  restoreTrashToolWithCoreRecovery: vi.fn(),
  liveVideoOwner: vi.fn((_callId?: string) => 'sess-live-video'),
}))

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    screen: {
      getPrimaryDisplay: vi.fn(() => ({
        id: 202,
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
      })),
    },
    extra: {
      desktopCapturer: {
        getSources: vi.fn(async () => []),
      },
    },
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('./host-pinned-app-trust', async (importOriginal) => ({
  ...await importOriginal<typeof import('./host-pinned-app-trust')>(),
  assertHostPinnedMainFrame: mocks.assertHostPinnedMainFrame,
}))

vi.mock('../../services/persistence/database/app-database', () => ({
  onDatabaseClosing: mocks.closing,
  initDatabase: vi.fn(),
  getDb: vi.fn(() => mocks.database),
  closeDatabase: vi.fn(),
  getSessionMetadata: mocks.getSessionMetadata,
  getMessages: mocks.getMessages,
  getMessagesFromDatabase: (_database: unknown, sessionId: string) => mocks.getMessages(sessionId),
  getMessagesByIdsFromDatabase: vi.fn(() => []),
  getMessagePage: mocks.getMessagePage,
  getMessagePageFromDatabase: (_db: unknown, request: unknown) => mocks.getMessagePage(request),
  getSessionHistoryRevision: mocks.getSessionHistoryRevision,
  getSessionHistoryRevisionFromDatabase: (_database: unknown, sessionId: string) => mocks.getSessionHistoryRevision(sessionId),
  getSessionByIdFromDatabase: mocks.getSessionByIdFromDatabase,
  isSessionTrashedMetadata: () => false,
  editSessionUserMessageAndTruncate: mocks.editSessionUserMessageAndTruncate,
  truncateSessionMessagesFrom: mocks.truncateSessionMessagesFrom,
  recoverInterruptedMessagesAfterHostRestart: vi.fn(),
}))

vi.mock('../../services/persistence/session-image-preview-reader', () => ({
  describeSessionImageBatch: mocks.describeImages, openSessionImage: mocks.openImage,
}))

vi.mock('../../services/persistence/database/session-read-model', () => ({
  listLiveSessionIndexFromDatabase: mocks.listSessions,
}))

vi.mock('../../services/persistence/renderer-history-reader', async () => {
  const { readRendererHistoryInDatabase } = await import('../../services/persistence/renderer-history-read-model')
  return { rendererHistoryReader: { read: readRendererHistoryInDatabase } }
})

vi.mock('../../services/persistence/database/hbs-harness-storage', () => ({
  loadHbsHarnessCoreSnapshotInDatabase: mocks.loadHbsHarnessCoreSnapshotInDatabase,
}))

vi.mock('../../services/persistence/database/hbs-harness-core-session-history-read', () => ({
  readHbsHarnessCoreSessionMessagePageInDatabase: mocks.readHbsHarnessCoreSessionMessagePageInDatabase,
}))

vi.mock('../../services/persistence/database/hbs-harness-core-history-operations', () => ({
  editHbsHarnessCoreSessionUserMessageAndTruncate: mocks.editHbsHarnessCoreSessionUserMessageAndTruncate,
  truncateHbsHarnessCoreSessionMessagesFrom: mocks.truncateHbsHarnessCoreSessionMessagesFrom,
}))

vi.mock('../../services/persistence/database/hbs-harness-core-session-branch', () => ({
  createHbsHarnessCoreSessionBranchThrough: mocks.createHbsHarnessCoreSessionBranchThrough,
}))

vi.mock('../../services/persistence/database/harness-session-transcript-owner', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/persistence/database/harness-session-transcript-owner')>(),
  resolveHarnessSessionTranscriptOwnerInDatabase: mocks.resolveHarnessSessionTranscriptOwnerInDatabase,
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase: mocks.assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
}))

vi.mock('../../services/persistence/main-owned-session-service', () => ({
  createMainOwnedSession: mocks.createMainOwnedSession,
  createMainOwnedSessionBranch: mocks.createMainOwnedSessionBranch,
}))

vi.mock('../../services/persistence/main-owned-session-state-service', () => ({
  finalizeMainOwnedSessionDraft: mocks.finalizeMainOwnedSessionDraft,
  patchRendererSessionState: mocks.patchRendererSessionState,
  renameMainOwnedSession: mocks.renameMainOwnedSession,
}))

vi.mock('../../services/session-operations/session-deletion', () => ({
  abortEmptyProvisionalSessionCompletely: mocks.abortEmptyProvisionalSessionCompletely,
}))

vi.mock('../../services/harness/compaction/context-compaction-session-store', () => ({
  loadContextCompactionSessionSegments: mocks.loadContextCompactionSessionSegments,
  readContextCompactionSegmentsInDatabase: (_db: unknown, sessionId: string) => mocks.loadContextCompactionSessionSegments(sessionId),
}))

vi.mock('../../services/persistence/startup-history-recovery-lifecycle', () => ({
  beginMainStartupHistoryRecovery: vi.fn(),
  completeMainStartupHistoryRecovery: vi.fn(),
  failMainStartupHistoryRecovery: vi.fn(),
}))

vi.mock('../../services/persistence/database/hbs-harness-core-startup-recovery', () => ({
  recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart: mocks.recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart,
}))

vi.mock('../../services/config/config-store', () => ({
  loadConfig: vi.fn(() => ({ newSessionPermissionMode: 'request' })),
  loadConfigAsync: mocks.loadConfigAsync,
  loadTrashSettings: vi.fn(),
  saveTrashSettings: vi.fn(),
}))

vi.mock('../../services/trash/trash-tool-handler', () => ({
  deleteTrashPermanentTool: mocks.deleteTrashPermanentTool,
  deleteTemporarySessionsPermanentTool: vi.fn(),
  listTrashTool: vi.fn(),
  restoreTrashToolWithCoreRecovery: mocks.restoreTrashToolWithCoreRecovery,
  trashSessionTool: vi.fn(),
}))

const liveVideoTab = vi.hoisted(() => vi.fn())
vi.mock('../../services/browser/browser-workbench-service', () => ({
  getBrowserWorkbenchHost: () => ({ liveVideoTab }),
}))

vi.mock('../../services/secretary/secretary-calls', () => ({ cancelSecretaryAttempt: () => false }))
vi.mock('../../services/voice/runtime-voice-service', () => ({}))
vi.mock('../../services/voice/dictation-recording-store', () => ({}))
vi.mock('../../services/voice/live-watch', () => ({}))
vi.mock('../../services/voice/live-session-context-bridge', () => ({
  liveOwner: vi.fn(), hostLiveVoiceSessionAgentBridge: {},
}))
vi.mock('../../services/voice/live-voice-session-service', () => ({
  liveVoiceSessionManager: {
    videoOwner: (callId: string) => mocks.liveVideoOwner(callId),
    canStreamPlayback: vi.fn(() => true),
    startSession: vi.fn(),
    stopSession: vi.fn(),
  },
}))

const windowGetter = () => ({
  isDestroyed: () => false,
  webContents: {
    isDestroyed: () => false,
    send: mocks.startupWindowSend,
  },
}) as never
const hostPinnedAppLocation = {
  kind: 'development-origin' as const,
  origin: 'http://127.0.0.1:5173',
}

function handler(channel: string) {
  const registered = electronHarness.ipcHandlers.get(channel)
  if (!registered) throw new Error(`Missing IPC handler: ${channel}`)
  return registered
}

describe('Host-pinned document permissions and external window boundary', () => {
  it.each(['did-start-navigation', 'render-process-gone', 'destroyed'])(
    'releases only the media owned by the outgoing document on %s', async reason => {
      const { bindLiveMediaWindow, armVoiceVideo, takeVoiceVideo, allowLiveCamera } = await import('./live-video-grant')
      const { registerVoiceHandlers } = await import('./voice-handler')
      const { liveVoiceSessionManager: manager } = await import('../../services/voice/live-voice-session-service')
      const sender = Object.assign(new EventEmitter(), { executeJavaScript: vi.fn(async () => true), isDestroyed: () => false })
      const owner = sender as unknown as Electron.WebContents
      const lost = vi.fn()
      bindLiveMediaWindow(owner, lost)
      registerVoiceHandlers(windowGetter, hostPinnedAppLocation)
      mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
      const stop = vi.mocked(manager.stopSession).mockResolvedValue(true)
      const start = vi.mocked(manager.startSession).mockResolvedValueOnce({ ok: true, callId: 'first' })
        .mockResolvedValueOnce({ ok: true, callId: 'next' })
      const dial = handler(VOICE_IPC_CHANNELS.liveStart)
      try {
        await dial({ sender }, { sessionId: 'voice' })
        const emit = start.mock.calls.at(-1)?.[1]?.onEvent
        const token = armVoiceVideo(owner, 'first', { action: 'share_camera' })
        const { handleVoiceMediaPermissions } = await import('./live-media-permissions')
        await handleVoiceMediaPermissions(owner, { action: 'arm-camera-preview' })
        expect(allowLiveCamera(owner, false)).toBe(true)
        sender.emit('blur')
        sender.emit('minimize')
        sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
        sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
        expect(lost).not.toHaveBeenCalled()
        expect(stop).not.toHaveBeenCalled()
        sender.emit(reason, { isMainFrame: true, isSameDocument: false })
        expect(stop).toHaveBeenCalledExactlyOnceWith('first', 'renderer_lost')
        expect(lost).toHaveBeenCalledOnce()
        expect(allowLiveCamera(owner, false)).toBe(false)
        expect(takeVoiceVideo(owner, 'first', token)).toBeUndefined()
        if (reason !== 'destroyed') {
          await dial({ sender }, { callAttemptId: 'second', sessionId: 'voice' })
          mocks.startupWindowSend.mockClear()
          emit?.({ type: 'audio_out', callId: 'first', pcmBase64: 'AAAA', sampleRate: 16000 })
          expect(mocks.startupWindowSend).not.toHaveBeenCalled()
          sender.emit('destroyed')
          expect(stop.mock.calls).toEqual([['first', 'renderer_lost'], ['next', 'renderer_lost']])
        }
      } finally {
        sender.emit('destroyed')
        start.mockReset()
        stop.mockReset()
        mocks.assertHostPinnedMainFrame.mockReset()
      }
    },
  )

  it('discards a late grant and closes a successful late dial even without an attempt ID', async () => {
    const { bindLiveMediaWindow, allowLiveCamera } = await import('./live-video-grant')
    const { handleVoiceMediaPermissions } = await import('./live-media-permissions')
    const { registerVoiceHandlers } = await import('./voice-handler')
    const { liveVoiceSessionManager: manager } = await import('../../services/voice/live-voice-session-service')
    const sender = Object.assign(new EventEmitter(), { executeJavaScript: async () => true })
    const owner = sender as unknown as Electron.WebContents
    bindLiveMediaWindow(owner, vi.fn())
    registerVoiceHandlers(windowGetter, hostPinnedAppLocation)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const stop = vi.mocked(manager.stopSession).mockResolvedValue(true)
    const start = vi.mocked(manager.startSession).mockResolvedValue({ ok: true, callId: 'late' })
    try {
      const pending = handler(VOICE_IPC_CHANNELS.liveStart)({ sender }, { mode: 'dictation' })
      const preview = handleVoiceMediaPermissions(owner, { action: 'arm-camera-preview' })
      sender.emit('render-process-gone')
      await expect(preview).rejects.toThrow()
      expect(allowLiveCamera(owner, false)).toBe(false)
      expect(await pending).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(stop).toHaveBeenCalledExactlyOnceWith('late', 'renderer_lost')
    } finally {
      sender.emit('destroyed')
      start.mockReset()
      stop.mockReset()
      mocks.assertHostPinnedMainFrame.mockReset()
    }
  })

  it('cancels only the matching pending voice request and releases its IPC listeners', async () => {
    const { registerVoiceHandlers } = await import('./voice-handler')
    const { liveVoiceSessionManager: manager } = await import('../../services/voice/live-voice-session-service')
    const event = { sender: new EventEmitter() }
    registerVoiceHandlers(windowGetter, hostPinnedAppLocation)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const signals: AbortSignal[] = []
    vi.mocked(manager.startSession).mockImplementation((_request, deps) => new Promise(resolve => {
      const signal = deps!.signal!
      signals.push(signal)
      signal.addEventListener('abort', () => resolve({ ok: false, reasonCode: 'call_cancelled' }), { once: true })
    }))
    const start = handler(VOICE_IPC_CHANNELS.liveStart), stop = handler(VOICE_IPC_CHANNELS.liveStop)
    try {
      const one = start(event, { callAttemptId: 'one' })
      const two = start(event, { callAttemptId: 'two' })
      expect(await stop(event, { callId: 'one' })).toBe(true)
      await expect(one).resolves.toMatchObject({ reasonCode: 'call_cancelled' })
      expect(signals.map(signal => signal.aborted)).toEqual([true, false])
      expect(manager.stopSession).not.toHaveBeenCalled()
      event.sender.emit('destroyed')
      await expect(two).resolves.toMatchObject({ reasonCode: 'call_cancelled' })
      expect(event.sender.listenerCount('destroyed')).toBe(0)
      expect(event.sender.listenerCount('did-start-loading')).toBe(0)
    } finally {
      event.sender.emit('destroyed')
      vi.mocked(manager.startSession).mockReset()
      mocks.assertHostPinnedMainFrame.mockReset()
    }
  })

  it('releases the legacy IPC playback latch after turn_sealed so subsequent replies use MessagePort', async () => {
    const { registerVoiceHandlers } = await import('./voice-handler')
    const { liveVoiceSessionManager: manager } = await import('../../services/voice/live-voice-session-service')
    electronHarness.ipcListeners.delete(VOICE_IPC_CHANNELS.livePlayback)
    registerVoiceHandlers(windowGetter, hostPinnedAppLocation)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.startupWindowSend.mockClear()
    let emit: ((event: unknown) => void) | undefined
    vi.mocked(manager.startSession).mockImplementation(async (_request, deps) => {
      emit = deps?.onEvent as ((event: unknown) => void) | undefined
      return { ok: true, callId: 'call-port-release' }
    })
    const port = Object.assign(new EventEmitter(), {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
    })
    try {
      await handler(VOICE_IPC_CHANNELS.liveStart)({ sender: new EventEmitter() }, {})
      const playbackListener = electronHarness.ipcListeners.get(VOICE_IPC_CHANNELS.livePlayback)?.at(-1)
      expect(playbackListener).toBeTypeOf('function')
      playbackListener!({ ports: [port] }, 'call-port-release')

      // Greeting audio arrives before the MessagePort signals ready -> falls back to legacy IPC
      emit!({ type: 'audio_out', callId: 'call-port-release', pcmBase64: Buffer.from([1, 2, 3, 4]).toString('base64'), sampleRate: 24_000 })
      expect(port.postMessage).not.toHaveBeenCalled()
      expect(mocks.startupWindowSend).toHaveBeenCalledWith(VOICE_IPC_CHANNELS.liveEvent, expect.objectContaining({ type: 'audio_out' }))

      // Port becomes ready mid-greeting -> still stays on legacy IPC until the greeting turn seals
      port.emit('message', { data: 'ready' })
      emit!({ type: 'audio_out', callId: 'call-port-release', pcmBase64: Buffer.from([5, 6, 7, 8]).toString('base64'), sampleRate: 24_000 })
      expect(port.postMessage).not.toHaveBeenCalled()

      // Turn seals -> legacy latch clears so the next reply streams directly over MessagePort
      emit!({ type: 'turn_sealed', callId: 'call-port-release', turnIndex: 0, userText: '', assistantText: 'hi' })
      mocks.startupWindowSend.mockClear()
      emit!({ type: 'audio_out', callId: 'call-port-release', pcmBase64: Buffer.from([9, 10, 11, 12]).toString('base64'), sampleRate: 24_000 })
      expect(port.postMessage).toHaveBeenCalledTimes(1)
      expect(mocks.startupWindowSend).not.toHaveBeenCalled()
    } finally {
      emit?.({ type: 'status', callId: 'call-port-release', status: 'ended', endedAt: Date.now() })
      vi.mocked(manager.startSession).mockReset()
      mocks.assertHostPinnedMainFrame.mockReset()
    }
  })

  it('accepts only top-level microphone capture at the pinned packaged entry', () => {
    const url = 'file:///C:/HBS/index.html'
    const location = { kind: 'packaged-file', url } as const
    for (const mediaType of [undefined, 'audio']) {
      expect(allowsHostPagePermission(location, `${url}#/apps/secretary`, 'media', 'check', { isMainFrame: true, mediaType })).toBe(true)
    }
    expect(allowsHostPagePermission(location, url, 'audioCapture', 'check', { isMainFrame: true })).toBe(true)
    expect(allowsHostPagePermission(location, url, 'media', 'request', { isMainFrame: true, mediaTypes: ['audio'] })).toBe(true)
    for (const mediaTypes of [undefined, [], ['video'], ['audio', 'video']]) {
      expect(allowsHostPagePermission(location, url, 'media', 'request', { isMainFrame: true, mediaTypes })).toBe(false)
    }
    expect(allowsHostPagePermission(location, url, 'media', 'check', { isMainFrame: true, mediaType: 'video' })).toBe(false)
    for (const phase of ['check', 'request'] as const) {
      for (const source of [url, 'hbs-ext://one', 'hbs-gen-ui://two', 'hbs-extension://three', 'https://example.org']) {
        for (const permission of ['media', 'clipboard-sanitized-write', 'audioCapture', 'fullscreen']) {
          expect(allowsHostPagePermission(location, source, permission, phase, { isMainFrame: false, mediaTypes: ['audio'] })).toBe(false)
          if (source !== url) {
            expect(allowsHostPagePermission(location, source, permission, phase, { isMainFrame: true, mediaTypes: ['audio'] })).toBe(false)
          }
        }
      }
    }
  })

  it('allows fullscreen only for the pinned main window and keeps automatic fullscreen disabled', () => {
    const location = { kind: 'packaged-file', url: 'file:///C:/HBS/index.html' } as const
    const details = { isMainFrame: true, requestingUrl: location.url + '#/chat' }
    const main = { webContents: { getURL: () => details.requestingUrl } }
    const session = { setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn() }
    installHostPagePermissions(session as never, () => main as never, location)
    const check = session.setPermissionCheckHandler.mock.calls[0][0]
    const request = session.setPermissionRequestHandler.mock.calls[0][0]
    for (const sender of [main.webContents, { ...main.webContents }]) {
      for (const permission of ['fullscreen', 'automatic-fullscreen']) {
        const expected = sender === main.webContents && permission === 'fullscreen'
        expect(check(sender, permission, 'file://', details)).toBe(expected)
        const respond = vi.fn()
        request(sender, permission, respond, details)
        expect(respond).toHaveBeenCalledWith(expected)
      }
    }
  })

  it('allows explicit external schemes only while both sender URLs remain pinned', () => {
    const location = createHostPinnedAppLocation({
      devServerUrl: 'http://127.0.0.1:5173',
      packagedEntryPath: 'D:\\unused\\index.html',
    })
    expect(shouldOpenExternalFromHostPinnedApp({
      targetUrl: 'https://example.com/docs',
      senderUrl: 'http://127.0.0.1:5173/#/chat',
      senderMainFrameUrl: 'http://127.0.0.1:5173/#/chat',
      location,
    })).toBe(true)
    expect(shouldOpenExternalFromHostPinnedApp({
      targetUrl: 'https://example.com/docs',
      senderUrl: 'https://attacker.example/',
      senderMainFrameUrl: 'https://attacker.example/',
      location,
    })).toBe(false)
    for (const targetUrl of ['file:///C:/secret.txt', 'javascript:alert(1)', 'hbs-media://preview/secret', 'not a url']) {
      expect(shouldOpenExternalFromHostPinnedApp({
        targetUrl,
        senderUrl: 'http://127.0.0.1:5173/',
        senderMainFrameUrl: 'http://127.0.0.1:5173/',
        location,
      })).toBe(false)
    }
  })

  it('normalizes Windows drive-letter casing for packaged file URLs while rejecting queries and sibling paths', () => {
    const location = { kind: 'packaged-file', url: 'file:///F:/SampleProject/dist/index.html' } as const
    expect(isHostPinnedAppUrl('file:///f:/SampleProject/dist/index.html#/', location)).toBe(true)
    expect(isHostPinnedAppUrl('file:///F:/SampleProject/dist/index.html#/settings', location)).toBe(true)
    expect(isHostPinnedAppUrl('file:///f:/SampleProject/dist/index.html?x=1', location)).toBe(false)
    expect(isHostPinnedAppUrl('file:///f:/SampleProject/dist/other.html', location)).toBe(false)
  })

  it('consumes a voice activation once for the same owner, call and source only while explicitly enabled', async () => {
    const { armVoiceVideo, pendingVideoGrant } = await import('./live-video-grant')
    const { liveSources } = await import('./live-video-sources')
    const { livePerception } = await import('../../services/voice/live-perception-coordinator')
    const config = await import('../../services/config/config-store')
    const settings = vi.mocked(config.loadConfig)
    const saved = settings.getMockImplementation()
    const owner = { executeJavaScript: vi.fn(async () => false), isDestroyed: () => false,
      session: { setDisplayMediaRequestHandler: vi.fn() } } as never
    const callId = 'voice-camera'
    const source = { kind: 'camera', id: 'default' }
    const issue = () => armVoiceVideo(owner, callId, { action: 'share_camera' })
    const read = (voiceToken: unknown, id = callId) => liveSources(owner, { callId: id, source, voiceToken })
    const active = vi.spyOn(livePerception, 'activeCall', 'get')
      .mockReturnValue({ callId } as NonNullable<typeof livePerception.activeCall>)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      settings.mockReturnValue({ voiceSettings: { live: { videoSharePolicy: 'always_allow' } } } as ReturnType<typeof settings>)
      await expect(read(issue())).rejects.toThrow('activation')
      settings.mockReturnValue({ voiceSettings: { live: { voiceAutoStartVideo: true } } } as ReturnType<typeof settings>)
      const token = issue()
      await expect(read(token, 'other')).rejects.toThrow('activation')
      await expect(liveSources({} as never, { callId, source, voiceToken: token })).rejects.toThrow('activation')
      await expect(read(token)).resolves.toEqual([])
      expect(pendingVideoGrant.get(owner)?.kind).toBe('camera')
      await expect(liveSources(owner, { callId: 'previous-call', source: null })).resolves.toEqual([])
      expect(pendingVideoGrant.get(owner)?.callId).toBe(callId)
      await expect(liveSources(owner, { callId, source: null })).resolves.toEqual([])
      await expect(liveSources(owner, { callId, source: null })).resolves.toEqual([])
      expect(pendingVideoGrant.has(owner)).toBe(false)
      await expect(read(token)).rejects.toThrow('activation')
      const desktop = (electronHarness.electronMock as unknown as { desktopCapturer: { getSources: ReturnType<typeof vi.fn> } }).desktopCapturer
      const primary = { id: 'screen:1:0', name: '主屏', display_id: '202' }
      const secondary = { id: 'screen:2:0', name: '副屏', display_id: '101' }
      desktop.getSources.mockResolvedValue([primary, secondary])
      const begin = (id: string) => liveSources(owner, { callId, source: { kind: 'screen', id },
        voiceToken: armVoiceVideo(owner, callId, { action: 'share_screen' }) })
      await expect(begin(secondary.id)).rejects.toThrow('live_source_invalid')
      await expect(begin(primary.id)).resolves.toEqual([])
      const fallback = { callId, source: { kind: 'screen', id: primary.id }, desktopFallback: true, voiceToken: pendingVideoGrant.get(owner)?.voiceToken }
      await expect(liveSources(owner, fallback)).resolves.toEqual([])
      const { allowLiveCamera } = await import('./live-video-grant')
      expect(allowLiveCamera(owner, true)).toBe(true)
      expect(allowLiveCamera(owner, true)).toBe(false)
      await expect(liveSources(owner, fallback)).rejects.toThrow('activation')
      const expired = issue()
      clock.mockReturnValue(11_001)
      await expect(read(expired)).rejects.toThrow('activation')
      expect(pendingVideoGrant.has(owner)).toBe(false)
    } finally {
      clock.mockRestore()
      active.mockRestore()
      if (saved) settings.mockImplementation(saved)
    }
  })

  it.each(['manual', 'new request', 'stop'] as const)('invalidates an automatic display lookup on %s and retains the newer grant', async mode => {
    const { armVoiceVideo, pendingVideoGrant, allowLiveDisplayCapture } = await import('./live-video-grant')
    const { liveSources } = await import('./live-video-sources')
    const { livePerception } = await import('../../services/voice/live-perception-coordinator')
    const config = await import('../../services/config/config-store')
    const settings = vi.mocked(config.loadConfig)
    const saved = settings.getMockImplementation()
    const setDisplayMediaRequestHandler = vi.fn()
    const mainFrame = {}
    const owner = { isDestroyed: () => false, mainFrame, executeJavaScript: async () => true,
      session: { setDisplayMediaRequestHandler } } as unknown as Electron.WebContents
    const callId = 'changing-source'
    const active = vi.spyOn(livePerception, 'activeCall', 'get')
      .mockReturnValue({ callId } as NonNullable<typeof livePerception.activeCall>)
    const authorize = vi.spyOn(livePerception, 'authorizeSource').mockImplementation(() => {})
    const desktop = (electronHarness.electronMock as unknown as { desktopCapturer: { getSources: ReturnType<typeof vi.fn> } }).desktopCapturer
    const display = { id: 'screen:1:0', name: 'Primary', display_id: '202' }
    const manual = { id: 'window:9:0', kind: 'window' }
    const source = { id: display.id, kind: 'screen' }
    const issue = () => armVoiceVideo(owner, callId, { action: 'share_screen' })
    const select = (voiceToken: unknown) => liveSources(owner, { callId, source, voiceToken })
    try {
      settings.mockReturnValue({ voiceSettings: { live: { voiceAutoStartVideo: true } } } as ReturnType<typeof settings>)
      desktop.getSources.mockResolvedValue([display])
      const token = issue()
      await select(token)
      const old = setDisplayMediaRequestHandler.mock.calls.at(-1)![0]
      let release!: () => void
      desktop.getSources.mockReturnValueOnce(new Promise(resolve => { release = () => resolve([display]) }))
      const response = new Promise<unknown>(resolve => old({ frame: mainFrame, videoRequested: true }, resolve))
      if (mode === 'manual') await liveSources(owner, { callId, source: manual })
      else if (mode === 'new request') await select(issue())
      else armVoiceVideo(owner, callId)
      release()
      expect(await response).toBeNull()
      expect(authorize).not.toHaveBeenCalled()
      await expect(select(token)).rejects.toThrow('activation')
      const expected = mode === 'new request' ? display.id : mode === 'manual' ? manual.id : undefined
      expect(pendingVideoGrant.get(owner)?.id).toBe(expected)
      expect(allowLiveDisplayCapture(owner)).toBe(mode !== 'stop')
      if (mode === 'manual') {
        // The renderer was still enumerating when the user picked a window.
        const unconsumed = issue()
        await liveSources(owner, { callId, source: manual })
        await expect(select(unconsumed)).rejects.toThrow('activation')
        expect(pendingVideoGrant.get(owner)?.id).toBe(manual.id)
      }
      const newer = issue()
      await liveSources(owner, { callId, source: null })
      await expect(select(newer)).resolves.toEqual([])
      expect(allowLiveDisplayCapture(owner)).toBe(true)
      armVoiceVideo(owner, callId)
      expect(setDisplayMediaRequestHandler).toHaveBeenLastCalledWith(null)
      expect(allowLiveDisplayCapture(owner)).toBe(false)
    } finally {
      armVoiceVideo(owner, callId)
      authorize.mockRestore()
      active.mockRestore()
      if (saved) settings.mockImplementation(saved)
    }
  })

  it('retires the old display callback and in-flight selection without consuming a reloaded document grant', async () => {
    const { bindLiveMediaWindow, allowLiveDisplayCapture } = await import('./live-video-grant')
    const { liveSources } = await import('./live-video-sources')
    const setDisplayMediaRequestHandler = vi.fn()
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: {}, isDestroyed: () => false, session: { setDisplayMediaRequestHandler }, executeJavaScript: async () => true,
    })
    const owner = sender as unknown as Electron.WebContents
    bindLiveMediaWindow(owner, vi.fn())
    const source = { kind: 'window', id: 'window:9:0' }
    const reload = () => sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    const late = liveSources(owner, { callId: 'original', source })
    reload()
    await expect(late).rejects.toThrow()
    expect(allowLiveDisplayCapture(owner)).toBe(false)
    await liveSources(owner, { callId: 'second', source })
    const old = setDisplayMediaRequestHandler.mock.calls.at(-1)![0]
    reload()
    expect(setDisplayMediaRequestHandler).toHaveBeenLastCalledWith(null)
    await liveSources(owner, { callId: 'third', source })
    const answer = vi.fn()
    old({ frame: sender.mainFrame, videoRequested: true }, answer)
    expect(answer).toHaveBeenCalledExactlyOnceWith(null)
    expect(allowLiveDisplayCapture(owner)).toBe(true)
    sender.emit('destroyed')
    expect(allowLiveDisplayCapture(owner)).toBe(false)
  })

  it('permits videoCapture checks only while live camera grant is armed and supports screen sources without req.userGesture', async () => {
    const { pendingVideoGrant } = await import('./live-video-grant')
    const { liveSources } = await import('./live-video-sources')
    mocks.liveVideoOwner.mockReturnValue('sess-live-video')

    const location = { kind: 'packaged-file', url: 'file:///C:/HBS/index.html' } as const
    const details = { isMainFrame: true, requestingUrl: location.url + '#/chat' }
    const setDisplayMediaRequestHandler = vi.fn()
    const mainFrame = { url: details.requestingUrl }
    const ownerContents = {
      mainFrame,
      isDestroyed: () => false,
      getURL: () => details.requestingUrl,
      executeJavaScript: vi.fn(async () => true),
      session: {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setDisplayMediaRequestHandler,
      },
    }
    try {
      installHostPagePermissions(ownerContents.session as never, () => ({ webContents: ownerContents }) as never, location)
      const check = ownerContents.session.setPermissionCheckHandler.mock.calls[0]![0]
      const request = ownerContents.session.setPermissionRequestHandler.mock.calls[0]![0]
      expect(check(ownerContents, 'videoCapture', 'file://', details)).toBe(false)
      expect(check(ownerContents, 'display-capture', 'file://', details)).toBe(false)
      pendingVideoGrant.set(ownerContents as never, { callId: 'c1', kind: 'camera', id: 'default', check: () => {} })
      expect(check(ownerContents, 'videoCapture', 'file://', details)).toBe(true)
      expect(check(ownerContents, 'display-capture', 'file://', details)).toBe(false)
      pendingVideoGrant.delete(ownerContents as never)
      expect(check(ownerContents, 'videoCapture', 'file://', details)).toBe(false)

      const mockSources = [
        { id: 'screen:1:0', name: 'Secondary Display', display_id: '101' },
        { id: 'screen:2:0', name: 'Primary Display', display_id: '202' },
        { id: 'window:9:0', name: 'Editor Window', display_id: '' },
      ]
      const getSources = (electronHarness.electronMock as unknown as { desktopCapturer: { getSources: ReturnType<typeof vi.fn> } }).desktopCapturer.getSources
      getSources.mockResolvedValue(mockSources)

      const listed = await liveSources(ownerContents as never, { callId: 'c1' })
      expect(listed).toEqual([
        { kind: 'screen', id: 'screen:2:0', name: 'Primary Display', primary: true },
        { kind: 'screen', id: 'screen:1:0', name: 'Secondary Display', primary: false },
        { kind: 'window', id: 'window:9:0', name: 'Editor Window' },
      ])

      await liveSources(ownerContents as never, {
        callId: 'c1',
        source: { kind: 'screen', id: 'screen:2:0', name: 'Primary Display', primary: true },
      })
      // Armed screen grant permits display-capture in both check and request handlers
      expect(check(ownerContents, 'display-capture', 'file://', details)).toBe(true)
      const displayPermissionRespond = vi.fn()
      request(ownerContents, 'display-capture', displayPermissionRespond, details)
      expect(displayPermissionRespond).toHaveBeenCalledWith(true)

      const displayHandler = setDisplayMediaRequestHandler.mock.calls.at(-1)?.[0]
      expect(displayHandler).toBeTypeOf('function')
      const responded = await new Promise<unknown>((resolve) => {
        displayHandler(
          { frame: mainFrame, audioRequested: false, videoRequested: true, userGesture: false },
          (value: unknown) => resolve(value),
        )
      })
      expect(responded).toEqual({ video: mockSources[1] })
      const tabFrame = { url: 'about:blank' }
      liveVideoTab.mockReturnValue({ id: 'tab-1', name: '视频', frame: tabFrame })
      await liveSources(ownerContents as never, { callId: 'c1', source: { kind: 'browser', id: 'tab-1' } })
      const capture = setDisplayMediaRequestHandler.mock.calls.at(-1)?.[0]
      const display = (audioRequested: boolean) => new Promise<unknown>(resolve => {
        capture({ frame: mainFrame, audioRequested, videoRequested: true }, resolve)
      })
      expect(await display(true)).toEqual({ video: tabFrame, audio: tabFrame, enableLocalEcho: true })
      expect(await display(false)).toEqual({ video: tabFrame })
      expect(await display(false)).toBeNull()
      liveVideoTab.mockReset()
      expect(check(ownerContents, 'display-capture', 'file://', details)).toBe(false)

      const { handleVoiceMediaPermissions } = await import('./live-media-permissions')
      const status = await handleVoiceMediaPermissions(ownerContents as never, { action: 'status' })
      expect(status).toMatchObject({ microphone: 'granted', camera: 'granted', screen: 'granted' })
      await handleVoiceMediaPermissions(ownerContents as never, { action: 'arm-camera-preview' })
      expect(check(ownerContents, 'videoCapture', 'file://', details)).toBe(true)
      pendingVideoGrant.delete(ownerContents as never)

      const openExternal = (electronHarness.electronMock as unknown as { shell: { openExternal: ReturnType<typeof vi.fn> } }).shell.openExternal
      openExternal.mockClear()
      await handleVoiceMediaPermissions(ownerContents as never, { action: 'open-system-settings', media: 'camera' })
      if (process.platform === 'win32') {
        expect(openExternal).toHaveBeenCalledWith('ms-settings:privacy-webcam')
      } else if (process.platform === 'darwin') {
        expect(openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_Camera')
      }
    } finally {
      pendingVideoGrant.delete(ownerContents as never)
    }
  })
})

describe('Host-pinned business IPC boundaries', () => {
  let registerHandlers: () => Promise<void>

  beforeAll(async () => {
    const { registerDbHandlers } = await import('../system/db-handler')
    const { registerTrashHandlers } = await import('../system/trash-handler')
    const { registerClarificationRequestHandlers } = await import('../chat/permissions/clarification-request-handler')

    registerHandlers = async () => {
      await registerDbHandlers(windowGetter, hostPinnedAppLocation)
      registerTrashHandlers(windowGetter, hostPinnedAppLocation)
      registerClarificationRequestHandlers(windowGetter, hostPinnedAppLocation)
    }
  })

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.assertHostPinnedMainFrame.mockReset().mockImplementation(() => {
      throw new Error('runtime_privileged_ipc_sender_untrusted')
    })
    mocks.loadConfigAsync.mockReset().mockResolvedValue({ newSessionPermissionMode: 'request' })
    mocks.getSessionMetadata.mockReset()
    mocks.renameMainOwnedSession.mockReset()
    mocks.getSessionByIdFromDatabase.mockReset().mockImplementation((_database: unknown, sessionId: string) => ({
      id: sessionId,
      title: 'Session',
      createdAt: 1,
      updatedAt: 1,
      lastMessageAt: null,
      messageCount: 0,
      metadata: { [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' } },
    }))
    mocks.loadContextCompactionSessionSegments.mockReset().mockReturnValue([])
    mocks.loadHbsHarnessCoreSnapshotInDatabase.mockReset().mockReturnValue({ revision: 0, turns: [] })
    mocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReset().mockReturnValue('legacy')
    mocks.restoreTrashToolWithCoreRecovery.mockReset()
    await registerHandlers()
  })

  it('does not publish startup recovery to the pre-React shell and tolerates search-preference migration failures', async () => {
    expect(mocks.recoverInterruptedHbsHarnessCoreSessionsAfterHostRestart).toHaveBeenCalledTimes(1)
    expect(mocks.startupWindowSend).not.toHaveBeenCalled()

    electronHarness.resetIpcState()
    vi.mocked(completeMainStartupHistoryRecovery).mockClear()
    vi.mocked(failMainStartupHistoryRecovery).mockClear()
    vi.mocked(migrateSessionWebSearchPreferences).mockImplementationOnce(() => {
      throw new Error('legacy preference cannot be migrated')
    })

    await registerHandlers()

    expect(completeMainStartupHistoryRecovery).toHaveBeenCalledOnce()
    expect(failMainStartupHistoryRecovery).not.toHaveBeenCalled()
    expect(electronHarness.ipcHandlers.has(SESSION_CREATE_CHANNEL)).toBe(true)
    expect(electronHarness.ipcHandlers.has(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)).toBe(true)
    expect(electronHarness.ipcHandlers.has(SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL)).toBe(true)
    expect(electronHarness.ipcHandlers.has(SESSION_CACHE_USAGE_READ_CHANNEL)).toBe(true)
  })

  it.each([
    [SESSION_INDEX_PAGE_CHANNEL, [{}], mocks.database.transaction],
    [SESSION_TEXT_SEARCH_CHANNEL, [{}], mocks.database.transaction],
    [SESSION_CREATE_CHANNEL, [{ title: 'Session', provisional: false }], mocks.createMainOwnedSession],
    [SESSION_PATCH_STATE_CHANNEL, [{ sessionId: 'session-1', patch: { set: { rendererOwned: true } }, touchUpdatedAt: true }], mocks.patchRendererSessionState],
    [SESSION_FINALIZE_DRAFT_CHANNEL, [{ sessionId: 'session-1', provisionalOwnerToken: 'owner-token', title: 'Session', taskDescription: 'Task' }], mocks.finalizeMainOwnedSessionDraft],
    [SESSION_RENAME_CHANNEL, [{ sessionId: 'session-1', title: 'Renamed' }], mocks.renameMainOwnedSession],
    [SESSION_ABORT_PROVISIONAL_CHANNEL, [{ sessionId: 'session-1', ownerToken: 'owner-token' }], mocks.abortEmptyProvisionalSessionCompletely],
    [SESSION_CREATE_BRANCH_CHANNEL, [{ sourceSessionId: 'source-session', throughMessageId: 'message-1', title: 'Branch' }], mocks.createMainOwnedSessionBranch],
    [SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL, [{ sessionId: 'session-1' }], mocks.resolveHarnessSessionTranscriptOwnerInDatabase],
    [SESSION_CACHE_USAGE_READ_CHANNEL, [{ sessionId: 'session-1' }], mocks.resolveHarnessSessionTranscriptOwnerInDatabase],
    ['trash:delete-permanent', [{ itemId: 'trash-1' }], mocks.deleteTrashPermanentTool],
    ['session:change-archives', [{ operation: 'restore', entries: [] }], mocks.restoreTrashToolWithCoreRecovery],
    ['clarification:respond', [{ requestId: 'request-1', status: 'submitted' }], mocks.createMainOwnedSession],
  ] as const)(
    'rejects an untrusted sender before %s can reach business logic',
    (channel, args, sideEffect) => {
      const event = { sender: 'untrusted-renderer' }
      expect(() => handler(channel)(event, ...args)).toThrow('runtime_privileged_ipc_sender_untrusted')
      expect(mocks.assertHostPinnedMainFrame).toHaveBeenCalledWith(event, windowGetter, hostPinnedAppLocation)
      expect(sideEffect).not.toHaveBeenCalled()
    },
  )

  it('authorizes batch previews per message and revokes grants on navigation and database close', async () => {
    const previews = handler(SESSION_IMAGE_PREVIEWS_CHANNEL)
    const event = { sender: new EventEmitter() }
    const input = { sessionId: 's', messageIds: ['a', 'b'] }
    await expect(previews(event, input)).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    await expect(previews(event, { ...input, messageIds: ['a', 4] })).rejects.toThrow('invalid_session_image_request')
    expect(mocks.describeImages).not.toHaveBeenCalled()
    mocks.closing.mockReturnValue(vi.fn())
    const image = { digest: 'd'.repeat(64), index: 0, name: 'a.png', mimeType: 'image/png', byteLength: 7 }
    mocks.describeImages.mockResolvedValue([[image], [image]])
    const [[one], [two]] = await previews(event, input) as [[{ src: string }], [{ src: string }]]
    expect(one.src).not.toBe(two.src)
    await resolveIssuedSessionImage(two.src)!.open()
    expect(mocks.openImage).toHaveBeenCalledWith(mocks.database, 's', 'b', image.digest, 'original')
    event.sender.emit('did-navigate')
    expect(resolveIssuedSessionImage(one.src)).toBeUndefined()
    expect(resolveIssuedSessionImage(two.src)).toBeUndefined()
    const [[fresh]] = await previews(event, input) as [[{ src: string }]]
    mocks.closing.mock.lastCall![1]()
    expect(resolveIssuedSessionImage(fresh.src)).toBeUndefined()
  })

  it('delegates session creation with scoped defaults, rechecks delayed trust, and propagates write failures', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const request = { title: 'Session 1', initialMetadata: { rendererOwned: true }, provisional: true } as const
    const result = {
      id: 'main-issued-session', title: 'Session 1', createdAt: 10, updatedAt: 10,
      metadata: { rendererOwned: true }, provisional: true, provisionalOwnerToken: 'main-issued-owner-token',
    } as const
    mocks.createMainOwnedSession.mockReturnValueOnce(result)
    await expect(handler(SESSION_CREATE_CHANNEL)({}, request)).resolves.toBe(result)
    expect(mocks.createMainOwnedSession).toHaveBeenCalledWith(request, {
      permissionModeSeed: 'request',
      webSearchExecutionSeed: 'auto',
      imageGenerationExecutionSeed: 'auto',
      generationDefaults: { image: 'auto', video: 'auto', model3d: 'auto', audio: 'auto', parameters: { image: [], video: [] } },
      speechToTextExecutionSeed: 'auto',
      textToSpeechExecutionSeed: 'auto',
      liveVoiceExecutionSeed: 'auto',
    })

    mocks.createMainOwnedSession.mockReset()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    mocks.loadConfigAsync.mockImplementationOnce(() => pending.then(() => ({
      workspaces: [{ id: 'workspace-a', name: 'A', path: 'F:/workspace-a', branch: 'main' }],
      webSearchSettings: { execution: 'host' },
      imageGenerationSettings: { execution: 'google' },
      voiceSettings: { speechToText: { execution: 'deepseek' }, textToSpeech: { execution: 'google' }, live: { execution: 'openai' } },
      workspacePermissionDefaults: { 'workspace-a': { newSessionPermissionMode: 'approve_for_me' } },
    } satisfies Partial<AppConfig>)))
    const scopedRequest = { title: 'New', provisional: true, initialMetadata: { preferredWorkspaceId: 'workspace-a' } }
    const operation = handler(SESSION_CREATE_CHANNEL)({}, scopedRequest)
    expect(mocks.createMainOwnedSession).not.toHaveBeenCalled()
    release()
    await operation
    expect(mocks.createMainOwnedSession).toHaveBeenCalledWith(scopedRequest, {
      permissionModeSeed: 'approve_for_me',
      webSearchExecutionSeed: 'host',
      imageGenerationExecutionSeed: 'google',
      generationDefaults: { image: { channelId: 'google', model: 'gemini-nano-banana-3' }, video: 'auto', model3d: 'auto', audio: 'auto',
        parameters: { image: [{ channelId: 'google', model: 'gemini-nano-banana-3', values: {} }], video: [] } },
      speechToTextExecutionSeed: 'deepseek',
      textToSpeechExecutionSeed: 'google',
      liveVoiceExecutionSeed: 'openai',
    })

    mocks.createMainOwnedSession.mockReset()
    let releaseUntrusted!: () => void
    const pendingUntrusted = new Promise<void>(resolve => { releaseUntrusted = resolve })
    mocks.loadConfigAsync.mockImplementationOnce(() => pendingUntrusted.then(() => ({ newSessionPermissionMode: 'request' })))
    const delayed = handler(SESSION_CREATE_CHANNEL)({}, { title: 'New', provisional: true })
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    releaseUntrusted()
    await expect(delayed).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    expect(mocks.createMainOwnedSession).not.toHaveBeenCalled()

    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.createMainOwnedSession.mockImplementationOnce(() => { throw new Error('session_database_write_failed') })
    await expect(handler(SESSION_CREATE_CHANNEL)({}, { title: 'Session 1', provisional: false })).rejects.toThrow('session_database_write_failed')
  })

  it('keeps Main-only permission and runtime metadata inside Main on list and metadata reads', () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const storedMetadata = {
      rendererOwned: 'visible',
      codexPermissionProfileV1: { schemaVersion: 4, profileId: ':workspace' },
      codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'approve_for_me' },
      permissionWorkspaceRootIds: ['workspace-1'],
      providerSessionState: { provider: 'claude', resumeToken: 'main-only' },
      providerRuntimeStateV1: { provider: 'claude', resumeToken: 'main-only' },
      runtimeTurnCheckpoint: { schemaVersion: 1, turnId: 'main-only' },
      sessionExecutionRouteV1: { version: 1, backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash', selectionId: 'api_deepseek::deepseek-v4-flash' },
      lastExecutionBackendType: 'native_agent',
      lastExecutionApiProvider: 'deepseek',
      lastExecutionModel: 'deepseek-v4-flash',
      lastExecutionPreferredModelId: 'api_deepseek::deepseek-v4-flash',
      lastExecutionModelLabel: 'DeepSeek V4 Flash',
      lastExecutionProviderLabel: 'DeepSeek API',
      [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1', requestDigest: `sha256:${'a'.repeat(64)}` },
      [HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY]: { schemaVersion: 1, owner: 'core_v1' },
      [HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]: HBS_HARNESS_CORE_SESSION_PROFILE,
    }
    const storedSession = { id: 'session-1', title: 'Session 1', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: storedMetadata }
    mocks.listSessions.mockReturnValue([storedSession])
    mocks.getSessionMetadata.mockReturnValue(storedMetadata)

    expect(handler(SESSION_INDEX_LIST_CHANNEL)({})).toEqual([{
      id: 'session-1', title: 'Session 1', createdAt: 1, updatedAt: 1, messageCount: 0, sessionKind: 'conversation',
    }])
    expect(handler('db:sessions:get-metadata')({}, 'session-1')).toEqual({ rendererOwned: 'visible' })
    expect(storedSession.metadata).toBe(storedMetadata)
    expect(storedMetadata).toHaveProperty('codexPermissionProfileV1')
    expect(storedMetadata).toHaveProperty('providerRuntimeStateV1')
    expect(storedMetadata).toHaveProperty(SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY)
    expect(storedMetadata).toHaveProperty(HARNESS_SESSION_TRANSCRIPT_OWNER_METADATA_KEY)
    expect(storedMetadata).toHaveProperty(HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY)
  })

  it('orders metadata and index reads after earlier patches and checks the sender again after waiting', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const event = {}
    let commit!: () => void
    const pending = new Promise<void>(resolve => { commit = resolve })
    mocks.patchRendererSessionState.mockReturnValueOnce(pending)
    const write = handler(SESSION_PATCH_STATE_CHANNEL)(event, { sessionId: 's', patch: { set: { pinned: true } } })
    const read = handler('db:sessions:get-metadata')(event, 's')
    const list = handler(SESSION_INDEX_LIST_CHANNEL)(event)
    expect(mocks.getSessionMetadata).not.toHaveBeenCalled()
    expect(mocks.listSessions).not.toHaveBeenCalled()
    mocks.getSessionMetadata.mockReturnValueOnce({ unrelated: true })
    expect(handler('db:sessions:get-metadata')(event, 'other')).toEqual({ unrelated: true })
    mocks.getSessionMetadata.mockClear()
    mocks.getSessionMetadata.mockReturnValue({ pinned: true })
    mocks.listSessions.mockReturnValue([])
    commit()
    await write
    await expect(read).resolves.toEqual({ pinned: true })
    await expect(list).resolves.toEqual([])

    mocks.patchRendererSessionState.mockResolvedValueOnce({})
    const next = handler(SESSION_PATCH_STATE_CHANNEL)(event, { sessionId: 's', patch: {} })
    const stale = handler('db:sessions:get-metadata')(event, 's')
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    await expect(stale).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    await next
    expect(mocks.getSessionMetadata).toHaveBeenCalledOnce()
  })

  it('defers dependent session mutations until earlier patches settle and rechecks the sender', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const event = {}
    let commit!: () => void
    mocks.patchRendererSessionState.mockReturnValueOnce(new Promise<void>(resolve => { commit = resolve }))
    const write = handler(SESSION_PATCH_STATE_CHANNEL)(event, { sessionId: 's', patch: { set: { pinned: true } } })
    const rename = handler(SESSION_RENAME_CHANNEL)(event, { sessionId: 's', title: 'Updated' })
    const finalize = handler(SESSION_FINALIZE_DRAFT_CHANNEL)(event, { sessionId: 's', provisionalOwnerToken: 'owner', title: 'Ready' })
    expect(mocks.renameMainOwnedSession).not.toHaveBeenCalled()
    expect(mocks.finalizeMainOwnedSessionDraft).not.toHaveBeenCalled()
    commit()
    await Promise.all([write, rename, finalize])
    expect(mocks.renameMainOwnedSession).toHaveBeenCalledOnce()
    expect(mocks.finalizeMainOwnedSessionDraft).toHaveBeenCalledOnce()

    mocks.patchRendererSessionState.mockResolvedValueOnce({})
    const next = handler(SESSION_PATCH_STATE_CHANNEL)(event, { sessionId: 's', patch: {} })
    const branch = handler(SESSION_CREATE_BRANCH_CHANNEL)(event, { sourceSessionId: 's', title: 'Child' })
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('runtime_privileged_ipc_sender_untrusted') })
    await expect(branch).rejects.toThrow('runtime_privileged_ipc_sender_untrusted')
    await next
    expect(mocks.createMainOwnedSessionBranch).not.toHaveBeenCalled()
  })

  it('delegates state patches, draft finalization, rename, and provisional abort commands', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const patchRequest = { sessionId: 'session-1', patch: { set: { rendererOwned: 'next' }, remove: ['staleRendererField'] }, touchUpdatedAt: true } as const
    const patchResult = { sessionId: 'session-1', updatedAt: 20, metadata: { rendererOwned: 'next' } } as const
    const finalizeRequest = { sessionId: 'session-1', provisionalOwnerToken: 'owner-token', title: 'Final title', taskDescription: 'Final task' } as const
    const finalizeResult = { sessionId: 'session-1', title: 'Final title', updatedAt: 21, taskDescription: 'Final task', metadata: { rendererOwned: 'next' } } as const
    const abortRequest = { sessionId: 'session-1', ownerToken: 'owner-token' }
    const abortResult = { aborted: false, reason: 'adopted' } as const
    const renameRequest = { sessionId: 'session-1', title: 'Renamed' }
    const renameResult = { ...renameRequest, updatedAt: 22 }
    mocks.patchRendererSessionState.mockResolvedValue(patchResult)
    mocks.finalizeMainOwnedSessionDraft.mockReturnValue(finalizeResult)
    mocks.abortEmptyProvisionalSessionCompletely.mockResolvedValue(abortResult)
    mocks.renameMainOwnedSession.mockReturnValue(renameResult)

    await expect(handler(SESSION_PATCH_STATE_CHANNEL)({}, patchRequest)).resolves.toBe(patchResult)
    expect(handler(SESSION_FINALIZE_DRAFT_CHANNEL)({}, finalizeRequest)).toBe(finalizeResult)
    expect(handler(SESSION_RENAME_CHANNEL)({}, renameRequest)).toBe(renameResult)
    await expect(handler(SESSION_ABORT_PROVISIONAL_CHANNEL)({}, abortRequest)).resolves.toBe(abortResult)
    expect(mocks.patchRendererSessionState).toHaveBeenCalledWith(patchRequest)
    expect(mocks.finalizeMainOwnedSessionDraft).toHaveBeenCalledWith(finalizeRequest)
    expect(mocks.renameMainOwnedSession).toHaveBeenCalledWith(renameRequest)
    expect(mocks.abortEmptyProvisionalSessionCompletely).toHaveBeenCalledWith(abortRequest)
  })

  it.each([
    ['db:messages:edit-user-and-truncate', { sessionId: 's', messageId: 'm', content: 1 }],
    ['db:messages:truncate-from', { sessionId: 's', messageId: 'm', prepareReplayUser: 'no' }],
    [SESSION_CREATE_BRANCH_CHANNEL, { sourceSessionId: [], title: 'Fork' }],
    [SESSION_INDEX_PAGE_CHANNEL, { cursor: { sessionId: 's', activityAt: NaN } }],
    [SESSION_INDEX_PAGE_CHANNEL, { includeSessionIds: ['s', 2] }],
    [SESSION_TEXT_SEARCH_CHANNEL, { sessionIds: ['s'], query: 4 }],
    [SESSION_TEXT_SEARCH_CHANNEL, { sessionIds: ['s'], query: 'test', cursor: { sessionId: 'outside', sequence: 1 } }],
  ] as const)('rejects malformed history payloads before accessing a session on %s', (channel, payload) => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    expect(() => handler(channel)({}, payload)).toThrow(TypeError)
    expect(mocks.database.transaction).not.toHaveBeenCalled()
  })

  it('fails closed for generic mutations of a Main-owned Selection AI session while keeping pagination readable', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.getSessionMetadata.mockReturnValue({
      [SELECTION_AI_PERSISTED_RUN_ADMISSION_METADATA_KEY]: { schemaVersion: '2026-08-28.selection-ai-persisted-run.v1' },
    })
    mocks.getSessionByIdFromDatabase.mockReturnValue({ metadata: mocks.getSessionMetadata() })
    mocks.renameMainOwnedSession.mockImplementation(() => { throw new Error('selection_ai_persisted_run_renderer_mutation_forbidden') })

    const attempts: Array<Readonly<{ channel: string; args: unknown[]; sideEffect?: ReturnType<typeof vi.fn> }>> = [
      { channel: SESSION_ABORT_PROVISIONAL_CHANNEL, args: [{ sessionId: 'selection-ai-1', ownerToken: 'owner-token' }], sideEffect: mocks.abortEmptyProvisionalSessionCompletely },
      { channel: SESSION_RENAME_CHANNEL, args: [{ sessionId: 'selection-ai-1', title: 'Renamed' }] },
      { channel: 'db:messages:edit-user-and-truncate', args: [{ sessionId: 'selection-ai-1', messageId: 'user-1', content: 'forged' }], sideEffect: mocks.editSessionUserMessageAndTruncate },
      { channel: 'db:messages:truncate-from', args: [{ sessionId: 'selection-ai-1', messageId: 'assistant-1' }], sideEffect: mocks.truncateSessionMessagesFrom },
      { channel: SESSION_CREATE_BRANCH_CHANNEL, args: [{ sourceSessionId: 'selection-ai-1', throughMessageId: 'assistant-1', title: 'Branch' }], sideEffect: mocks.createMainOwnedSessionBranch },
    ]
    for (const attempt of attempts) {
      await expect(Promise.resolve().then(() => handler(attempt.channel)({}, ...attempt.args))).rejects.toThrow(
        'selection_ai_persisted_run_renderer_mutation_forbidden',
      )
      if (attempt.sideEffect) expect(attempt.sideEffect).not.toHaveBeenCalled()
    }
    expect(electronHarness.ipcHandlers.has('db:messages:upsert')).toBe(false)

    mocks.getSessionMetadata.mockClear()
    mocks.getMessagePage.mockReturnValue({
      messages: [{ id: 'selection-ai-user', sessionId: 'selection-ai-1', role: 'user', content: 'selection input', timestamp: 1, isComplete: true }],
      hasMore: false, historyRevision: 1, firstHistorySequence: 1, lastHistorySequence: 1,
    })
    expect(handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'selection-ai-1', limit: 20 })).toMatchObject({
      messages: [{ id: 'selection-ai-user', role: 'user', content: 'selection input', timestamp: 1, isComplete: true }],
    })
    expect(mocks.getSessionMetadata).not.toHaveBeenCalled()
  })

  it('handles unassigned, polluted, Core, and legacy session message pagination boundaries', () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue('unassigned_v1')
    expect(handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'unassigned-session', limit: 20 })).toEqual({
      messages: [], hasMore: false, historyRevision: 0, firstHistorySequence: null, lastHistorySequence: null,
    })
    expect(mocks.assertEmptyUnassignedHarnessSessionTranscriptInDatabase).toHaveBeenCalledWith(mocks.database, 'unassigned-session')

    mocks.assertEmptyUnassignedHarnessSessionTranscriptInDatabase.mockImplementationOnce(() => {
      throw new Error('harness_session_unassigned_transcript_not_empty')
    })
    expect(() => handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'polluted-session' }))
      .toThrow('harness_session_unassigned_transcript_not_empty')

    mocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue('core_v1')
    mocks.loadContextCompactionSessionSegments.mockImplementation(() => {
      throw new Error('legacy_context_compaction_projection_must_not_read_core_session')
    })
    const transcript: readonly HarnessMessage[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'one' }], createdAt: 1 },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'calling' }], createdAt: 2, toolCalls: [{ id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' }] },
      { id: 't1', role: 'tool', content: [{ type: 'text', text: 'done' }], createdAt: 3, toolResult: { callId: 'call-1', toolName: 'lookup', status: 'completed', isError: false } },
      { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'two' }], createdAt: 4 },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'three' }], createdAt: 5 },
      { id: 'a3', role: 'assistant', content: [{ type: 'text', text: 'four' }], createdAt: 6 },
    ]
    const projected = projectHarnessTranscriptToHbsDbMessages('core-session', transcript).map((row, index) => ({
      ...row, historySequence: index + 1, isComplete: true,
    }))
    mocks.readHbsHarnessCoreSessionMessagePageInDatabase.mockReturnValueOnce({
      messages: projected.filter((row) => row.id === 'a1' || row.id === 'a2'),
      hasMore: true, historyRevision: 9, firstHistorySequence: 2, lastHistorySequence: 4,
    })
    const corePage = handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'core-session', limit: 2, beforeMessageId: 'u2' })
    expect(corePage).toMatchObject({
      messages: [{ id: 'a1', historySequence: 2 }, { id: 'a2', historySequence: 4 }],
      hasMore: true, historyRevision: 9, firstHistorySequence: 2, lastHistorySequence: 4,
    })
    expect((corePage as { messages: Array<{ toolCalls: unknown[] }> }).messages[0]!.toolCalls).toEqual([
      expect.objectContaining({ id: 'call-1', status: 'completed', result: 'done' }),
    ])
    expect(mocks.loadContextCompactionSessionSegments).not.toHaveBeenCalled()

    mocks.readHbsHarnessCoreSessionMessagePageInDatabase.mockReturnValueOnce({
      messages: [], hasMore: false, historyRevision: 2, firstHistorySequence: null, lastHistorySequence: null,
    })
    handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'core-session', deferLargeToolResults: true })
    expect(mocks.readHbsHarnessCoreSessionMessagePageInDatabase).toHaveBeenLastCalledWith(mocks.database, {
      sessionId: 'core-session', beforeMessageId: null, limit: undefined, deferLargeToolResults: true,
    })

    mocks.readHbsHarnessCoreSessionMessagePageInDatabase.mockImplementationOnce(() => {
      throw new TypeError('Harness Core message metadata is invalid.')
    })
    expect(() => handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'core-session', limit: 20 })).toThrow(TypeError)

    mocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue('legacy')
    mocks.loadContextCompactionSessionSegments.mockReturnValue([])
    mocks.getMessagePage.mockReturnValueOnce({
      messages: [{ id: 'legacy-user', sessionId: 'legacy-session', role: 'user', content: 'legacy', timestamp: 1, historySequence: 1, isComplete: true }],
      hasMore: false, historyRevision: 3, firstHistorySequence: 1, lastHistorySequence: 1,
    })
    expect(handler(SESSION_MESSAGE_PAGE_LOAD_CHANNEL)({}, { sessionId: 'legacy-session', limit: 20 })).toMatchObject({
      messages: [{ id: 'legacy-user' }], historyRevision: 3,
    })

    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('untrusted') })
    expect(() => handler(SESSION_TOOL_RESULT_READ_CHANNEL)({}, {})).toThrow('untrusted')
  })

  it('routes Core branch, edit, and truncate mutations and projects authoritative branch results', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    mocks.getSessionMetadata.mockReturnValue(null)
    mocks.createMainOwnedSessionBranch.mockReturnValueOnce({
      sessionId: 'branch-session',
      sourceSessionId: 'source-session',
      throughMessageId: 'message-1',
      messageCount: 1,
      historyRevision: 1,
      messagePage: { messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null },
      session: {
        id: 'branch-session', title: 'Branch', createdAt: 1, updatedAt: 2, messageCount: 1,
        metadata: {
          rendererOwned: 'visible',
          codexPermissionModeSeedV1: { schemaVersion: 1, modeId: 'request' },
          providerRuntimeStateV1: { provider: 'claude', resumeToken: 'main-only' },
        },
      },
    })
    const legacyBranchRequest = { sourceSessionId: 'source-session', throughMessageId: 'message-1', title: 'Branch', initialMetadata: { rendererOwned: 'visible' } }
    const legacyBranch = handler(SESSION_CREATE_BRANCH_CHANNEL)({}, legacyBranchRequest) as { session: { metadata: Record<string, unknown> } }
    expect(mocks.createMainOwnedSessionBranch).toHaveBeenCalledWith(legacyBranchRequest, { permissionModeSeed: 'request' })
    expect(legacyBranch.session.metadata).toEqual({ rendererOwned: 'visible' })

    mocks.resolveHarnessSessionTranscriptOwnerInDatabase.mockReturnValue('core_v1')
    const mutation = {
      sessionId: 'core-session', messageCount: 1, historyRevision: 2,
      messagePage: { messages: [], hasMore: false, historyRevision: 2, firstHistorySequence: null, lastHistorySequence: null },
    }
    mocks.editHbsHarnessCoreSessionUserMessageAndTruncate.mockResolvedValue(mutation)
    mocks.truncateHbsHarnessCoreSessionMessagesFrom.mockResolvedValue({
      ...mutation,
      replayUser: { id: 'user-1', content: 'visible', modelContent: 'provider-visible', attachments: null },
    })
    const editPayload = { sessionId: 'core-session', messageId: 'user-1', content: 'edited', timestamp: 10 }
    const truncatePayload = { sessionId: 'core-session', messageId: 'assistant-1', timestamp: 11, prepareReplayUser: true }
    await expect(handler('db:messages:edit-user-and-truncate')({}, editPayload)).resolves.toMatchObject(mutation)
    await expect(handler('db:messages:truncate-from')({}, truncatePayload)).resolves.toMatchObject({
      ...mutation,
      replayUser: { id: 'user-1', content: 'visible', modelContent: 'provider-visible' },
    })
    expect(mocks.editSessionUserMessageAndTruncate).not.toHaveBeenCalled()
    expect(mocks.truncateSessionMessagesFrom).not.toHaveBeenCalled()

    mocks.createMainOwnedSessionBranch.mockReturnValueOnce({
      sessionId: 'core-branch', sourceSessionId: 'core-source', throughMessageId: 'assistant-1', messageCount: 2, historyRevision: 1,
      messagePage: { messages: [], hasMore: false, historyRevision: 1, firstHistorySequence: null, lastHistorySequence: null },
      session: { id: 'core-branch', title: 'Core branch', createdAt: 1, updatedAt: 1, messageCount: 2, metadata: null },
    })
    const coreBranchRequest = { sourceSessionId: 'core-source', throughMessageId: 'assistant-1', title: 'Core branch' }
    handler(SESSION_CREATE_BRANCH_CHANNEL)({}, coreBranchRequest)
    expect(mocks.createMainOwnedSessionBranch).toHaveBeenLastCalledWith(coreBranchRequest, {
      permissionModeSeed: 'request',
      persist: mocks.createHbsHarnessCoreSessionBranchThrough,
    })
  })

  it('publishes authoritative Core history recovered during trash restore', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => undefined)
    const coreHistory = {
      sessionId: 'core-restored',
      messageCount: 2,
      historyRevision: 3,
      messagePage: {
        messages: [{ id: 'assistant-recovered', sessionId: 'core-restored', role: 'assistant', content: '', timestamp: 20, isComplete: 1 }],
        hasMore: false, historyRevision: 3, firstHistorySequence: 2, lastHistorySequence: 2,
      },
      session: { id: 'core-restored', title: 'Restored Core session', createdAt: 1, updatedAt: 20, messageCount: 2 },
    }
    mocks.restoreTrashToolWithCoreRecovery.mockResolvedValueOnce({ result: { item: null, items: [] }, coreHistory })

    await expect(handler('trash:restore')({}, { kind: 'session', itemId: 'session:core-restored' }))
      .resolves.toEqual({ item: null, items: [] })
    expect(mocks.startupWindowSend).toHaveBeenCalledWith('bridge:message', {
      type: 'session_history_commit',
      source: 'trash_restore_recovery',
      timestamp: expect.any(Number),
      sessionId: 'core-restored',
      messageCount: 2,
      historyRevision: 3,
      messagePage: {
        messages: [{ id: 'assistant-recovered', role: 'assistant', content: '', timestamp: 20, isComplete: true }],
        hasMore: false, historyRevision: 3, firstHistorySequence: 2, lastHistorySequence: 2,
      },
      session: { ...coreHistory.session, sessionKind: 'conversation' },
    })
  })
})
