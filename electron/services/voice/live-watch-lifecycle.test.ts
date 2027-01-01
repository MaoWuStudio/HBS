// SPDX-License-Identifier: MPL-2.0
import { withIsolatedVoiceDatabase } from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import type { LiveMediaResponse, LiveVoiceStartResultDto } from '@shared/contracts/voiceRouting'
import type { LiveWatchPacket } from '@shared/live/liveIslandState'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import * as appShutdown from '../config/app-shutdown-activity'
import { ComputerUseSidecarClient } from '../computer-use/sidecar-client'
import * as plugin from '../computer-use/computer-use-plugin'
import { getComputerUseService, resetComputerUseServiceForTesting } from '../computer-use/computer-use-service'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { livePerception, LivePerceptionCoordinator } from './live-perception-coordinator'
import {
  executeLiveWatch, installWatchTransport, invalidateLiveWatchRenderer, shutdownLiveWatches, watchMedia,
} from './live-watch'

const watch = { action: 'start', condition: '等待保存', delivery: 'collect', window_id: 'hwnd:0x1' }

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const { id } = createMainOwnedSession({ title: '观察窗口', provisional: false })
  getComputerUseService()
  const detach = vi.fn()
  const invalidate = vi.spyOn(plugin, 'onComputerUsePluginInvalidated').mockReturnValue(detach)
  const ready = vi.spyOn(plugin, 'isComputerUsePluginReady').mockReturnValue(true)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  vi.spyOn(plugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
  const start = vi.spyOn(LiveVoiceSessionManager.prototype, 'startSession')
    .mockResolvedValue({ ok: true, callId: 'observer', provider: 'google' })
  const media = vi.spyOn(LiveVoiceSessionManager.prototype, 'handleMedia').mockResolvedValue({})
  const shutdown = vi.spyOn(LiveVoiceSessionManager.prototype, 'shutdownAll').mockResolvedValue(undefined)
  const sample = vi.spyOn(ComputerUseSidecarClient.prototype, 'callTool').mockImplementation((_tool, _args, options) =>
    new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })))
  const close = vi.spyOn(ComputerUseSidecarClient.prototype, 'shutdown').mockResolvedValue(undefined)
  const deliver = vi.fn<(packet: LiveWatchPacket) => void>()
  const transport = installWatchTransport(deliver)
  const launch = () => executeLiveWatch(id, watch, undefined, async () => {})
  return { id, detach, invalidate, ready, start, media, shutdown, sample, close, deliver, transport, launch }
}

async function withObserver(run: (context: ReturnType<typeof fixture>) => Promise<void>) {
  await withIsolatedVoiceDatabase('watch-desktop-', async () => {
    const context = fixture()
    try { await run(context) } finally {
      context.transport()
      await shutdownLiveWatches()
      vi.restoreAllMocks()
      await resetComputerUseServiceForTesting()
    }
  })
}

describe('Independent observation ownership and media cleanup', () => {
  it('releases collected and active child watches only for the matching root', async () => {
    const live = new LivePerceptionCoordinator()
    const owner = { sessionId: 'child', rootSessionId: 'root', actorKind: 'chat' as const, actorLabel: 'child' }
    const target = { sourceKind: 'tab' as const, tabId: 'tab' }
    const first = live.beginWatch(owner, target, 'first', null, false, undefined, true)
    if (!first.ok) throw new Error('first watch not acquired')
    live.watchFrame(first.projection.watchId, { ...target, width: 1, height: 1, capturedAt: 10, data: '/9j/', mimeType: 'image/jpeg' })
    expect(live.hit(first.projection.watchId, 'first report')).toBe(true)
    const next = live.beginWatch({ ...owner, sessionId: 'sibling' }, target, 'second', null, false, undefined, true)
    if (!next.ok) throw new Error('second watch not acquired')
    live.revoke('foreign')
    expect(live.collection('child', first.projection.watchId)?.event?.summary).toBe('first report')
    expect(live.activeWatch?.watchId).toBe(next.projection.watchId)
    live.revoke('root')
    expect(await next.result).toMatchObject({ status: 'stopped' })
    expect(live.activeWatch).toBeNull()
    expect(live.collection('child', first.projection.watchId)).toBeUndefined()
    expect(live.collection('sibling', next.projection.watchId)).toBeUndefined()
  })

  it('releases clip audio evidence on first result read while retaining the completed reports', async () => {
    await withObserver(async ({ id, start }) => {
      const clip = await executeLiveWatch(id, { ...watch, audio: 'process', mode: 'observe_clip', duration_seconds: 5 },
        undefined, async () => {})
      const watchId = String(clip.data.watch_id)
      const emit = start.mock.calls[0]![1]!.onEvent!
      const partial = { type: 'transcript' as const, role: 'user' as const, callId: 'observer', itemId: 'first', final: false }
      emit({ ...partial, text: '保存' })
      emit({ ...partial, itemId: 'second', text: '下一步', final: true })
      emit({ ...partial, text: '保存成功', final: true })
      livePerception.watchFrame(watchId, { sourceKind: 'window', windowId: watch.window_id, data: '/9j/',
        width: 1, height: 1, capturedAt: 10, mimeType: 'image/jpeg' })
      expect(livePerception.hit(watchId, '已保存')).toBe(true)
      const read = () => executeLiveWatch(id, { action: 'read', watch_id: watchId }, undefined, async () => {})
      expect((await read()).data).not.toHaveProperty('audioTranscript')
      livePerception.stopWatch('observed')
      expect((await read()).data).toMatchObject({ audioTranscript: '保存成功\n下一步', reports: ['已保存'] })
      const again = await read()
      expect(again.data).not.toHaveProperty('audioTranscript')
      expect(again.data.reports).toEqual(['已保存'])
    })
  })

  it('revokes only the independent desktop sampler when its plugin is invalidated', async () => {
    await withObserver(async ({ id, ready, start, sample, invalidate, detach, close }) => {
      await expect(executeLiveWatch(id, watch, undefined, async () => { ready.mockReturnValue(false) }))
        .rejects.toThrow('live_watch_desktop_unavailable')
      expect(start).not.toHaveBeenCalled()
      ready.mockReturnValue(true)
      const result = await executeLiveWatch(id, watch, undefined, async () => {})
      await vi.waitFor(() => expect(sample).toHaveBeenCalledWith('watch_sample', expect.anything(), expect.anything()))
      const signal = sample.mock.calls[0]![2]!.signal!
      const revoke = invalidate.mock.calls[0]![0]
      await revoke()
      expect(signal.aborted).toBe(true)
      expect(close).toHaveBeenCalledTimes(1)
      expect(detach).toHaveBeenCalledOnce()
      expect(livePerception.snapshot().watch).toBeNull()
      await expect(executeLiveWatch(id, { action: 'read', watch_id: result.data.watch_id, include_frame: true },
        undefined, async () => {})).rejects.toThrow('live_watch_result_unavailable')

      const clip = await executeLiveWatch(id, { ...watch, mode: 'observe_clip', duration_seconds: 5 }, undefined, async () => {})
      const watchId = String(clip.data.watch_id)
      livePerception.watchFrame(watchId, { sourceKind: 'window', windowId: watch.window_id, data: '/9j/',
        width: 1, height: 1, capturedAt: 10, mimeType: 'image/jpeg' })
      expect(livePerception.hit(watchId, '已保存')).toBe(true)
      livePerception.stopWatch('observed')
      expect(detach).toHaveBeenCalledTimes(2)
      expect(await executeLiveWatch(id, { action: 'read', watch_id: watchId, include_frame: true }, undefined,
        async () => {})).toMatchObject({
        data: { status: 'observed', reports: ['已保存'], capturedAudioChunks: 0 }, frame: { capturedAt: 10 },
      })

      start.mockResolvedValue({ ok: true, callId: 'tab-observer', provider: 'openai' })
      const tab = await executeLiveWatch(id, { ...watch, window_id: undefined, tab_id: 'build' }, undefined, async () => {})
      await revoke()
      expect(invalidate).toHaveBeenCalledTimes(2)
      expect(livePerception.snapshot().watch?.watchId).toBe(tab.data.watch_id)
    })
  })

  it('retires a connecting peer, ignores its late handshake and stops a replacement only on its own page loss', async () => {
    await withObserver(async ({ start, media, sample, shutdown, close, deliver, launch }) => {
      start.mockResolvedValueOnce({ ok: true, callId: 'old', provider: 'openai' })
        .mockResolvedValueOnce({ ok: true, callId: 'new', provider: 'openai' })
      const response = pending<LiveMediaResponse>()
      media.mockReturnValueOnce(response.promise)
      await launch()
      expect(deliver).toHaveBeenCalledWith({ type: 'open', id: 'old' })
      const late = watchMedia({ callId: 'old', type: 'rtc', event: { type: 'session.started' } })
      invalidateLiveWatchRenderer()
      expect(deliver).toHaveBeenLastCalledWith({ type: 'close', id: 'old' })
      expect(livePerception.snapshot().watch).toBeNull()
      const replacement = await launch()
      response.resolve({})
      await expect(late).rejects.toThrow('watch_media_invalid')
      await expect(watchMedia({ callId: 'old', type: 'failed' })).rejects.toThrow('watch_media_invalid')
      expect(livePerception.snapshot().watch?.watchId).toBe(replacement.data.watch_id)
      expect(sample).not.toHaveBeenCalled()
      await watchMedia({ callId: 'new', type: 'rtc', event: { type: 'session.started' } })
      await vi.waitFor(() => expect(sample).toHaveBeenCalledOnce())
      const signal = sample.mock.calls[0]![2]!.signal!
      invalidateLiveWatchRenderer()
      invalidateLiveWatchRenderer()
      expect(signal.aborted).toBe(true)
      expect(deliver.mock.calls.map(([packet]) => packet)).toEqual([
        { type: 'open', id: 'old' }, { type: 'close', id: 'old' },
        { type: 'open', id: 'new' }, { type: 'close', id: 'new' },
      ])
      expect(livePerception.snapshot().watch).toBeNull()
      expect(close).toHaveBeenCalledTimes(2)
      expect(shutdown).toHaveBeenCalledTimes(2)
    })
  })

  it('drops a late RTC route without discarding a Host-only socket on the same document change', async () => {
    await withObserver(async ({ start, sample, deliver, launch, transport }) => {
      const rtc = pending<LiveVoiceStartResultDto>()
      const socket = pending<LiveVoiceStartResultDto>()
      start.mockReturnValueOnce(rtc.promise).mockReturnValueOnce(socket.promise)
      await launch()
      invalidateLiveWatchRenderer()
      rtc.resolve({ ok: true, callId: 'late', provider: 'openai' })
      await vi.waitFor(() => expect(livePerception.snapshot().watch).toBeNull())
      expect(deliver).not.toHaveBeenCalled()
      const next = await launch()
      invalidateLiveWatchRenderer()
      socket.resolve({ ok: true, callId: 'local', provider: 'google' })
      await vi.waitFor(() => expect(sample).toHaveBeenCalledOnce())
      transport()
      expect(livePerception.snapshot().watch?.watchId).toBe(next.data.watch_id)
      expect(sample.mock.calls[0]![2]!.signal?.aborted).toBe(false)
    })
  })

  it('does not start an observer when the application commits to exit while waiting for approval', async () => {
    await withObserver(async ({ id, launch, start, deliver }) => {
      const committed = vi.spyOn(appShutdown, 'isAppShutdownCommitted').mockReturnValue(false)
      const approve = vi.fn(async () => { committed.mockReturnValue(true) })
      await expect(executeLiveWatch(id, watch, undefined, approve)).rejects.toThrow('host_shutting_down')
      await expect(launch()).rejects.toThrow('host_shutting_down')
      expect(approve).toHaveBeenCalledOnce()
      expect(livePerception.snapshot().watch).toBeNull()
      expect(start).not.toHaveBeenCalled()
      expect(deliver).not.toHaveBeenCalled()
    })
  })

  it('drains earlier cleanup and an interrupted dial without opening another peer', async () => {
    await withObserver(async ({ start, close, shutdown, deliver, launch }) => {
      const manager = pending<void>(), sidecar = pending<void>(), dialing = pending<LiveVoiceStartResultDto>()
      shutdown.mockReturnValueOnce(manager.promise)
      close.mockReturnValueOnce(sidecar.promise)
      start.mockResolvedValueOnce({ ok: true, callId: 'old', provider: 'openai' }).mockReturnValueOnce(dialing.promise)
      try {
        await launch()
        invalidateLiveWatchRenderer()
        await launch()
        let drained = false
        const done = shutdownLiveWatches().then(() => { drained = true })
        expect(livePerception.snapshot().watch).toBeNull()
        dialing.resolve({ ok: true, callId: 'late', provider: 'openai' })
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(drained).toBe(false)
        manager.resolve()
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(drained).toBe(false)
        sidecar.resolve()
        await done
        expect(deliver).toHaveBeenCalledTimes(2)
        expect(close).toHaveBeenCalledTimes(2)
        expect(shutdown).toHaveBeenCalledTimes(2)
      } finally {
        manager.resolve()
        sidecar.resolve()
        dialing.resolve({ ok: false })
      }
    })
  })
})
