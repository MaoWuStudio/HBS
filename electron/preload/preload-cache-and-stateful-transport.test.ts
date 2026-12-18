// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SKILL_PRESENTATION_CHANNELS } from '@shared/assets/skillCatalog'
import { APP_SHUTDOWN_CHANNELS } from '@shared/app/appShutdown'
import {
  CHAT_COMPOSER_DRAFT_CHANNEL,
  CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL,
  CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL,
  CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL,
  CHAT_COMPOSER_DRAFT_READY_CHANNEL,
} from '@shared/chat/chatComposerDraft'
import {
  CHAT_TURN_CONTROL_CHANGED_CHANNEL,
  CHAT_TURN_CONTROL_CHANNEL,
  type ChatTurnControlChange,
  type ChatTurnControlSnapshot,
} from '@shared/chat/chatTurnControl'
import { SESSION_IMAGE_PREVIEWS_CHANNEL } from '@shared/chat/rendererMessagePage'
import { AGENT_MANAGEMENT_CHANGED_CHANNEL } from '@shared/contracts/agentManagement'
import { EXTENSION_CHANNELS } from '@shared/extensions/extensionContracts'
import { createBrowserTerminalPreloadApi } from './api-browser-terminal'
import { CoalescedInvokeCache } from './preload-invoke-cache'
import { loadPreloadBridge, type PreloadBridgeHarness } from './test-support/preload-bridge-harness'

describe('CoalescedInvokeCache', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces concurrent requests for one key', async () => {
    let resolve!: (value: string) => void
    const factory = vi.fn(() => new Promise<string>((done) => { resolve = done }))
    const cache = new CoalescedInvokeCache({ maxSettledEntries: 2 })

    const first = cache.invoke('session-a', 100, factory)
    const second = cache.invoke('session-a', 100, factory)
    resolve('ready')

    await expect(Promise.all([first, second])).resolves.toEqual(['ready', 'ready'])
    expect(factory).toHaveBeenCalledTimes(1)
    cache.clear()
  })

  it('bounds settled entries without evicting a recently read entry', async () => {
    const cache = new CoalescedInvokeCache({ maxSettledEntries: 2 })
    const factory = vi.fn(async (value: string) => value)
    await cache.invoke('first', 100, () => factory('first'))
    await cache.invoke('second', 100, () => factory('second'))
    await cache.invoke('first', 100, () => factory('unexpected'))
    await cache.invoke('third', 100, () => factory('third'))

    await expect(cache.invoke('second', 100, () => factory('second-again'))).resolves.toBe('second-again')
    expect(factory).toHaveBeenCalledTimes(4)
    cache.clear()
  })

  it('globally prunes expired entries and clears process state on restart', async () => {
    let now = 10
    const cache = new CoalescedInvokeCache({ maxSettledEntries: 2, now: () => now })
    const factory = vi.fn(async (value: string) => value)
    await cache.invoke('channel:a', 5, () => factory('a'))
    now = 15
    await cache.invoke('channel:b', 5, () => factory('b'))
    await cache.invoke('channel:a', 5, () => factory('a-again'))
    cache.clear()
    await cache.invoke('channel:b', 5, () => factory('b-after-restart'))

    expect(factory).toHaveBeenCalledTimes(4)
    cache.clear()
  })

  it('releases settled payloads when TTL expires without requiring another invoke', async () => {
    vi.useFakeTimers()
    const cache = new CoalescedInvokeCache({ maxSettledEntries: 2 })
    await cache.invoke('large-payload', 100, async () => ({
      content: 'x'.repeat(1_000_000),
    }))
    expect(cache.snapshotCountsForTests()).toEqual({
      entries: 1,
      inflightEntries: 0,
      settledEntries: 1,
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(cache.snapshotCountsForTests()).toEqual({
      entries: 0,
      inflightEntries: 0,
      settledEntries: 0,
    })
  })

  it('bounds retained in-flight keys while preserving uncached request behavior', () => {
    const cache = new CoalescedInvokeCache({
      maxSettledEntries: 4,
      maxInflightEntries: 4,
    })
    const factory = vi.fn(() => new Promise<string>(() => {}))

    for (let index = 0; index < 300; index += 1) {
      void cache.invoke(`session-${index}`, 100, factory)
    }

    expect(factory).toHaveBeenCalledTimes(300)
    expect(cache.snapshotCountsForTests()).toEqual({
      entries: 4,
      inflightEntries: 4,
      settledEntries: 0,
    })
  })

  it('does not let an invalidated in-flight result repopulate its channel cache', async () => {
    let resolve!: (value: string) => void
    const factory = vi.fn(() => new Promise<string>((done) => { resolve = done }))
    const cache = new CoalescedInvokeCache({ maxSettledEntries: 4 })

    const staleRequest = cache.invoke('runtime:list:session-a', 100, factory)
    cache.clearMatchingPrefix('runtime:list:')
    resolve('stale')
    await expect(staleRequest).resolves.toBe('stale')
    expect(cache.snapshotCountsForTests().entries).toBe(0)

    await expect(cache.invoke(
      'runtime:list:session-a',
      100,
      async () => 'fresh',
    )).resolves.toBe('fresh')
    expect(factory).toHaveBeenCalledOnce()
    cache.clear()
  })
})

describe('preload cache invalidation', () => {
  let bridge: PreloadBridgeHarness

  beforeEach(async () => {
    bridge = await loadPreloadBridge()
  })

  afterEach(() => {
    bridge.emit(SKILL_PRESENTATION_CHANNELS.changed)
    const dispose = bridge.api.onAgentConfigurationChanged(() => {})
    bridge.emit(AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'profile' })
    dispose()
  })

  it('invalidates cached agent profiles before notifying the open UI and removes its subscription', async () => {
    bridge.invoke.mockResolvedValueOnce([{ id: 'old' }]).mockResolvedValueOnce([{ id: 'new' }])
    expect(await bridge.api.loadAgentProfiles()).toEqual([{ id: 'old' }])
    expect(await bridge.api.loadAgentProfiles()).toEqual([{ id: 'old' }])

    const observed: unknown[] = []
    const dispose = bridge.api.onAgentConfigurationChanged(() => {
      observed.push(bridge.api.loadAgentProfiles())
    })
    bridge.emit(AGENT_MANAGEMENT_CHANGED_CHANNEL, { target: 'profile' })
    expect(await Promise.all(observed)).toEqual([[{ id: 'new' }]])
    expect(bridge.invoke).toHaveBeenCalledTimes(2)
    dispose()
    expect(bridge.getListeners(AGENT_MANAGEMENT_CHANGED_CHANNEL)).toEqual([])
  })

  it('invalidates cached asset inventory before skill and extension events, even without a mounted subscriber', async () => {
    const scope = { kinds: ['skill' as const], workspacePath: '/workspace', sessionId: 'session-worktree' }
    bridge.invoke
      .mockResolvedValueOnce({ generation: 1 })
      .mockResolvedValueOnce({ generation: 2 })
      .mockResolvedValueOnce({ generation: 3 })

    await expect(bridge.api.listAssetManifests(scope)).resolves.toEqual({ generation: 1 })
    await expect(bridge.api.listAssetManifests(scope)).resolves.toEqual({ generation: 1 })
    expect(bridge.invoke).toHaveBeenCalledTimes(1)

    bridge.emit(SKILL_PRESENTATION_CHANNELS.changed)
    await expect(bridge.api.listAssetManifests(scope)).resolves.toEqual({ generation: 2 })

    const refreshed: unknown[] = []
    const unsubscribe = bridge.api.onSkillPresentationChanged(() => {
      void bridge.api.listAssetManifests(scope).then((value) => refreshed.push(value))
    })
    bridge.emit(EXTENSION_CHANNELS.changed)
    bridge.emit(SKILL_PRESENTATION_CHANNELS.changed)
    await vi.waitFor(() => expect(refreshed).toEqual([{ generation: 3 }]))
    expect(bridge.invoke).toHaveBeenLastCalledWith('assets:list-manifests', scope)
    unsubscribe()
  })

  it('clears a settled asset inventory cache after a skill presentation mutation saves', async () => {
    const scope = { kinds: ['skill' as const], workspacePath: '/worktree', sessionId: 'session' }
    bridge.invoke
      .mockResolvedValueOnce({ before: true })
      .mockResolvedValueOnce({ saved: true })
      .mockResolvedValueOnce({ after: true })

    await bridge.api.listAssetManifests(scope)
    const input = {
      workspacePath: scope.workspacePath,
      sessionId: scope.sessionId,
      mutation: { action: 'set-skill' as const, skillId: 'review', slots: ['chat.composer' as const] },
    }
    await expect(bridge.api.updateSkillPresentation(input)).resolves.toEqual({ saved: true })
    expect(bridge.invoke).toHaveBeenCalledWith(SKILL_PRESENTATION_CHANNELS.update, input)
    await expect(bridge.api.listAssetManifests(scope)).resolves.toEqual({ after: true })
  })
})

describe('stateful preload transport', () => {
  let bridge: PreloadBridgeHarness

  beforeEach(async () => {
    bridge = await loadPreloadBridge()
  })

  it('batches history image preview reads per session and isolates missing rows and duplicates', async () => {
    bridge.invoke.mockResolvedValueOnce([[{ src: 'first' }], null, [{ src: 'last' }]]).mockResolvedValueOnce([[]])
    const read = (messageId: string, sessionId = 's') => bridge.api.readHistoryImagePreviews({ sessionId, messageId })
    const rows = await Promise.allSettled([read('a'), read('b'), read('a'), read('c'), read('a', 'other')])
    expect(rows.map((row) => (row.status === 'fulfilled' ? row.value : null))).toEqual([
      [{ src: 'first' }],
      null,
      [{ src: 'first' }],
      [{ src: 'last' }],
      [],
    ])
    expect(bridge.invoke.mock.calls).toEqual([
      [SESSION_IMAGE_PREVIEWS_CHANNEL, { sessionId: 's', messageIds: ['a', 'b', 'c'] }],
      [SESSION_IMAGE_PREVIEWS_CHANNEL, { sessionId: 'other', messageIds: ['a'] }],
    ])
  })

  it('restores repeated queue image broadcasts and coalesces full reads after a late subscription', async () => {
    const receive = vi.fn()
    let release = bridge.api.onChatTurnControlChanged(receive)
    const listener = () => bridge.on.mock.calls.filter(([channel]) => channel === CHAT_TURN_CONTROL_CHANGED_CHANNEL).at(-1)![1]
    const snapshot = (content: string, revision: number): ChatTurnControlSnapshot => ({
      version: 1,
      sessionId: 's',
      revision,
      active: false,
      pausedReason: null,
      defaultMode: 'queue',
      queue: [{
        id: 'r',
        createdAt: 1,
        delivery: 'immediate',
        mode: 'queue',
        status: 'receiving',
        send: {
          backendType: 'native_agent',
          sessionId: 's',
          requestId: 'r',
          content: 'go',
          thinkingTier: 'off',
          userTurn: {
            version: 1,
            messageId: 'u',
            displayContent: 'go',
            attachments: [{ type: 'image', name: 'sample.png', mimeType: 'image/png', content }],
          },
        },
      }],
    })
    const original = snapshot('aGVsbG8=', 1)
    const repeated: ChatTurnControlChange = { ...snapshot('', 2), reusedImageContents: ['r'] }
    try {
      listener()({}, original)
      listener()({}, repeated)
      expect(receive.mock.lastCall?.[0]).toEqual({ ...original, revision: 2 })
      expect(bridge.invoke).not.toHaveBeenCalled()
      release()
      release = bridge.api.onChatTurnControlChanged(receive)
      bridge.invoke.mockResolvedValueOnce({ ok: true, snapshot: original })
      listener()({}, repeated)
      listener()({}, { ...repeated, active: true })
      await vi.waitFor(() => expect(receive.mock.lastCall?.[0]).toEqual({ ...original, revision: 2, active: true }))
      expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(CHAT_TURN_CONTROL_CHANNEL, { type: 'read', sessionId: 's' })
      bridge.invoke.mockResolvedValueOnce({ ok: true, snapshot: repeated })
      const receipt = await bridge.api.chatTurnControl({ type: 'enqueue', sessionId: 's', mode: 'queue', send: original.queue[0]!.send })
      expect(receipt).toEqual({ ok: true, snapshot: { ...original, revision: 2 } })
    } finally {
      release()
    }
  })

  it('forwards shutdown choices with the displayed revision and detaches the state listener', async () => {
    const changed = vi.fn()
    const stop = bridge.api.onAppShutdownStateChanged(changed)
    await bridge.api.getAppShutdownState()
    expect(bridge.invoke).toHaveBeenCalledWith(APP_SHUTDOWN_CHANNELS.getState)
    await bridge.api.appShutdownAction('after-tasks', 3)
    expect(bridge.invoke).toHaveBeenCalledWith(APP_SHUTDOWN_CHANNELS.action, 'after-tasks', 3)
    const state = { revision: 4, phase: 'waiting', intent: 'update', taskCount: 1, approvals: 0, updateReady: true }
    bridge.emit(APP_SHUTDOWN_CHANNELS.changed, state)
    expect(changed).toHaveBeenCalledWith(state)
    stop()
    bridge.emit(APP_SHUTDOWN_CHANNELS.changed, { ...state, revision: 5 })
    expect(changed).toHaveBeenCalledOnce()
  })

  it('acknowledges composer draft readiness only after the flush listener is attached and cleans up on unsubscribe', async () => {
    await bridge.api.composerDraft({ type: 'read', key: { scope: 'main', sessionId: null } })
    expect(bridge.invoke).toHaveBeenCalledWith(CHAT_COMPOSER_DRAFT_CHANNEL, { type: 'read', key: { scope: 'main', sessionId: null } })

    const requested = vi.fn()
    const cancelled = vi.fn()
    const release = bridge.api.onComposerDraftFlushRequest(requested)
    const releaseCancel = bridge.api.onComposerDraftFlushCancelled(cancelled)
    expect(bridge.send).toHaveBeenCalledWith(CHAT_COMPOSER_DRAFT_READY_CHANNEL)

    bridge.emit(CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL, { requestId: 'close-1' })
    expect(requested).toHaveBeenCalledWith({ requestId: 'close-1' })

    bridge.api.completeComposerDraftFlush({ requestId: 'close-1', ok: false, error: 'disk full' })
    expect(bridge.send).toHaveBeenCalledWith(CHAT_COMPOSER_DRAFT_FLUSH_RESULT_CHANNEL, {
      requestId: 'close-1',
      ok: false,
      error: 'disk full',
    })

    bridge.emit(CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL)
    expect(cancelled).toHaveBeenCalledTimes(1)

    release()
    releaseCancel()
    expect(bridge.getListeners(CHAT_COMPOSER_DRAFT_FLUSH_REQUEST_CHANNEL)).toEqual([])
    expect(bridge.getListeners(CHAT_COMPOSER_DRAFT_FLUSH_CANCELLED_CHANNEL)).toEqual([])
  })

  it('publishes newer terminal output once and ignores previously observed revisions', async () => {
    const initial = { enabled: true, revision: 4, sessions: [] }
    const ipcRenderer = Object.assign(new EventEmitter(), {
      invoke: vi.fn(async () => initial),
      postMessage: vi.fn(),
      send: vi.fn(),
      sendSync: vi.fn(),
      sendToHost: vi.fn(),
    })
    const api = createBrowserTerminalPreloadApi({
      ipcRenderer: ipcRenderer as never,
      webUtils: { getPathForFile: vi.fn() } as never,
      cachedInvoke: vi.fn() as never,
      clearCachedInvokes: vi.fn(),
    })
    const listener = vi.fn()
    const stop = api.onTerminalWorkbenchChanged(listener)
    await api.terminalWorkbenchGetState()
    const output = (baseRevision: number, revision: number) =>
      ipcRenderer.emit('terminal-workbench:output', {}, { baseRevision, revision, offsets: [] })
    output(3, 4)
    expect(listener).not.toHaveBeenCalled()
    output(4, 5)
    output(4, 5)
    output(2, 3)
    expect(listener).toHaveBeenCalledExactlyOnceWith({ ...initial, revision: 5 })
    expect(ipcRenderer.invoke).toHaveBeenCalledOnce()
    ipcRenderer.invoke.mockResolvedValueOnce({ ...initial, revision: 9 })
    output(8, 9)
    output(8, 9)
    ipcRenderer.emit('terminal-workbench:changed', {}, { ...initial, revision: 9 })
    await api.terminalWorkbenchGetState()
    expect(listener.mock.calls.map(([state]) => state.revision)).toEqual([5, 9])
    stop()
  })
})
