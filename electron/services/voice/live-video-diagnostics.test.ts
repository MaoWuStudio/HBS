// SPDX-License-Identifier: MPL-2.0
import { expect, it, onTestFinished, vi } from 'vitest'
import { liveVideoProfiles } from '@shared/providers/capabilities/liveVideo'
import { diagnosticKey, projectDiagnostic } from '../harness/runtime-events/diagnostic-events'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { LiveVoiceTransport } from './live-voice-transport'
import { LiveVideoDiagnostics } from './live-video-diagnostics'
import { runLiveDesktop } from './test-support/live-desktop-performance.fixture'

it('reports only measured Host stages, excluding warmup, frames, transcripts and identifiers', () => {
  const cases = runLiveDesktop({ warmup: 1, samples: 2 })
  expect(cases.map(row => row.count)).toEqual([64, 2048])
  for (const row of cases) {
    expect(row.samples).toHaveLength(2)
    for (const sample of row.samples) {
      expect(Object.keys(sample).sort()).toEqual(['frameBindingMs', 'observationTextMs', 'receiptMs', 'revokeMs', 'watchReportMs'])
      expect(Object.values(sample).every(value => Number.isFinite(value) && value >= 0)).toBe(true)
    }
  }
})

function capture() {
  const diagnostics = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers(); diagnostics.mockRestore() })
  const video = new LiveVideoDiagnostics('private-call', 'private-conversation')
  return { video, rows: () => diagnostics.mock.calls.map(([event]) => projectDiagnostic({ ...event, time: Date.now() })) }
}

it('counts socket writes after reconnect, excluding retries, superseded frames and failed writes', async () => {
  const { video, rows } = capture()
  video.configure(1)
  const send = vi.fn()
  const socket = new LiveVoiceTransport({
    videoDiagnostics: video, maxVideoFps: 1, setupTimeout: 10_000, url: 'wss://example.invalid', headers: {},
    connect: () => ({ send, close: vi.fn() }),
  })
  socket.open({ opened: vi.fn(), message: vi.fn(), closed: () => video.finish(), error: vi.fn() })
  const frame = (data: string) => socket.sendFrame(data, liveVideoProfiles.seedRealtime)
  frame('private-first')
  vi.advanceTimersByTime(500)
  expect(frame('private-early').frameRetryMs).toBe(500)
  socket.resume()
  await vi.advanceTimersByTimeAsync(500)
  frame('private-stale')
  frame('private-latest')
  expect(send).toHaveBeenCalledTimes(1)
  socket.ready()
  expect(send.mock.calls).toEqual([['private-first'], ['private-latest']])
  expect(frame('private-early').frameRetryMs).toBe(1000)
  vi.advanceTimersByTime(2000)
  send.mockImplementationOnce(() => { throw new Error('closed') })
  expect(() => frame('private-failed')).toThrow('closed')
  socket.fail('connection_lost')
  video.finish()
  expect(rows()).toMatchObject([
    { videoStage: 'sample', framesSent: 1 },
    { videoStage: 'sample', framesSent: 2, videoMeasuredFps: 1 },
    { videoStage: 'final', videoWire: 'jpeg', call: diagnosticKey('private-call'), session: diagnosticKey('private-conversation'),
      framesSent: 2, videoLimitFps: 1, videoIntervalMs: 1000, videoIntervalFrames: 1, videoMeasuredFps: 1 },
  ])
  expect(JSON.stringify(rows())).not.toContain('private-')
})

it('distinguishes PCM-clocked repeated pictures from a slower fresh frame cap', () => {
  const { video, rows } = capture()
  video.configure(0.5)
  video.written({ wire: 'map', maxFps: 1 })
  vi.advanceTimersByTime(1000)
  video.written({ wire: 'map', maxFps: 1, reused: true })
  vi.advanceTimersByTime(1000)
  video.written({ wire: 'map', maxFps: 1 })
  video.finish()
  expect(rows().at(-1)).toMatchObject({
    videoStage: 'final', videoWire: 'map', framesSent: 3, framesReused: 1, freshFramesSent: 2,
    videoLimitFps: 1, videoMeasuredFps: 1, videoFreshFps: 0.5, videoFreshLimitFps: 0.5,
  })
})

it('uses comparable RTC intervals, ignores stale senders, and strips injected fields on projection', () => {
  const { video, rows } = capture()
  video.rtc({ framesSent: 41, senderSequence: 1, targetFps: 1, captureFps: 60 })
  vi.advanceTimersByTime(2000)
  video.rtc({ framesSent: 44, senderSequence: 1, targetFps: 3 })
  vi.advanceTimersByTime(5000)
  video.rtc({ framesSent: 100, senderSequence: 2, targetFps: 5 })
  video.rtc({ framesSent: 60, senderSequence: 1 })
  video.rtc({ framesSent: 96, senderSequence: 2 })
  vi.advanceTimersByTime(1000)
  video.rtc({ framesSent: 104, senderSequence: 2, targetFps: 8 })
  video.finish()
  expect(rows().at(-1)).toMatchObject({
    videoStage: 'final', videoWire: 'rtc', framesSent: 148, videoTargetFps: 8, videoIntervalMs: 3000,
    videoIntervalFrames: 7, videoMeasuredFps: 2.333,
  })
  const record = projectDiagnostic({ time: 42, kind: 'voice_video', videoWire: 'private-ws', videoStage: 'private-stage',
    framesSent: -1, framesReused: '1', videoLimitFps: Infinity, videoMeasuredFps: NaN, data: 'private-image', device: 'private-device' })
  expect(JSON.parse(JSON.stringify(record))).toEqual({ time: 42, kind: 'voice_video' })
})
