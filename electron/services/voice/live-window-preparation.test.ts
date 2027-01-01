// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { LiveWindowPreparation } from './live-window-controls'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveRtcTimeline } from './live-rtc-timeline'
import { traceVoiceTool } from './live-task-updates'
import { diagnosticKey, projectDiagnostic } from '../harness/runtime-events/diagnostic-events'
import * as journal from '../harness/runtime-events/diagnostic-journal'

const windowId = 'hwnd:0x11'
async function picture(starts: number[]) {
  const pixels = Buffer.alloc(100 * 50 * 3)
  for (const start of starts) {
    for (let y = 18; y < 26; y++) {
      for (let x = start; x < start + 8; x++) pixels[(y * 100 + x) * 3] = 255
    }
  }
  const data = (await encodeFixture({ pixels, raw: { width: 100, height: 50, channels: 3 } })).toString('base64')
  return { sourceKind: 'window' as const, windowId, width: 100, height: 50, mimeType: 'image/png' as const, capturedAt: 1, data }
}

describe('live visual preparation', () => {
  it('keeps action evidence inside one granted share and never revalidates a stale click by itself', async () => {
    const live = new LivePerceptionCoordinator()
    const session = 'local-action'
    const { callId } = await live.start({ sessionId: session, rootSessionId: session, actorKind: 'chat', actorLabel: 'Test' },
      false, async key => ({ ok: true, callId: key }), async () => true)
    try {
      live.authorizeSource(callId!, { sourceKind: 'window', windowId })
      const a = await picture([20]), b = await picture([20, 80])
      live.tap({ callId, frame: a })
      live.markAttachedInput(session, 'one', live.latest(session)!, true)
      const token = live.windowInputToken(session, 'one', callId!)
      const read = live.followWindowAction(session, 'one', windowId)!
      expect(read()).toBeUndefined()
      expect(live.followWindowAction(session, 'other', windowId)).toBeUndefined()
      live.tap({ callId, frame: { ...b, capturedAt: Date.now() + 1 } })
      expect(read()?.data).toBe(b.data)
      const pending = live.bindWindowInput(session, 'one', windowId, token)!
      expect(pending.consume()).toBe(false)
      pending.repaint!.confirm()
      live.tap({ callId, frame: { ...a, capturedAt: Date.now() + 2 } })
      live.tap({ callId, frame: { ...b, capturedAt: Date.now() + 3 } })
      expect(pending.consume()).toBe(false)
      const verified = live.bindWindowInput(session, 'one', windowId, token)!
      verified.repaint!.confirm()
      expect(verified.consume()).toBe(true)
      expect(verified.consume()).toBe(false)
      live.authorizeSource(callId!, { sourceKind: 'window', windowId })
      expect(read()).toBeUndefined()
    } finally { live.end(callId!) }
  })

  it('withdraws only the rejected frame attachment even when a later admission reused the input ID', async () => {
    const live = new LivePerceptionCoordinator()
    const session = 'bound-input'
    const { callId } = await live.start({ sessionId: session, rootSessionId: session, actorKind: 'chat', actorLabel: 'Test' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    try {
      live.authorizeSource(callId!, { sourceKind: 'window', windowId })
      live.tap({ callId, frame: await picture([20]) })
      const frame = live.latest(session)!
      const attach = () => live.markAttachedInput(session, 'input', frame, true)!
      const bind = () => live.bindWindowInput(session, 'input', windowId, live.windowInputToken(session, 'input', callId!))!
      const rejectFirst = attach()
      const first = bind()
      const rejectSecond = attach()
      const second = bind()
      rejectFirst()
      expect(first.valid()).toBe(false)
      expect(second.valid()).toBe(true)
      expect(live.attachedFrame(session, 'input', callId!)?.windowId).toBe(windowId)
      rejectSecond()
      expect(second.consume()).toBe(false)
      expect(live.attachedFrame(session, 'input', callId!)).toBeUndefined()
      expect(live.followWindowAction(session, 'input', windowId)).toBeUndefined()
      expect(live.latest(session)).toBe(frame)
    } finally { live.end(callId!) }
  })

  it('only accepts a delegation covering the last received caption with a settled microphone', () => {
    const timeline = new LiveRtcTimeline(1)
    timeline.observe(true, { start_ms: 26800, end_ms: 27000, delta: '命' }, { elapsedMs: 28683, micIdleMs: 1017 })
    timeline.observe(true, { start_ms: 27000, end_ms: 27200, delta: '中 ' }, { elapsedMs: 28763, micIdleMs: 1097 })
    expect(timeline.settledForWindowInput(27000, 1098)).toBe(true)
    expect(timeline.settledForWindowInput(26800, 1098)).toBe(false)
    expect(timeline.settledForWindowInput(27000, 50)).toBe(false)
    expect(timeline.settledForWindowInput(27000, undefined)).toBe(false)
    timeline.seal()
    expect(timeline.settledForWindowInput(27000, 1098)).toBe(false)
    timeline.observe(true, { start_ms: 28000, end_ms: 29000, delta: '再来' }, { micSilent: true })
    expect(timeline.settledForWindowInput(29000, 1200)).toBe(false)
  })

  it('only binds explicit native names to the current speech, window and share', async () => {
    const scope = { frame: await picture([20]), grant: { sourceKind: 'window' as const, windowId }, epoch: Symbol(), session: 's', callId: 'c' }
    const prep = new LiveWindowPreparation(() => ({ ...scope }))
    let checks = 0
    prep.prepareWindow = async () => { checks++; return 'geometry' }
    for (const words of ['从一到二十的数字各点一次', '每出现一个靶心就点一下，直到三十个靶全部命中', '连续点击直到完成']) {
      expect(prep.prepare(words)).toBeUndefined()
      expect(await prep.select(words)).toBeUndefined()
    }
    expect(checks).toBe(0)
    const words = '点击下一页按钮'
    expect(await prep.prepare(words)).toBe(true)
    const first = await prep.select(words)
    expect(checks).toBe(1)
    expect(first).toMatchObject({ kind: 'buttons', buttons: { names: ['下一页'] }, geometry: 'geometry', window: windowId })
    expect(first!.current()).toBe(true)
    prep.reset()
    expect(first!.current()).toBe(false)
    const pending = prep.select(words)
    scope.grant = { ...scope.grant }
    expect(await pending).toBeUndefined()
    const second = await prep.select(words)
    scope.epoch = Symbol()
    expect(second!.current()).toBe(false)
    scope.frame = { ...scope.frame, data: 'invalid' }
    expect(await prep.select(words)).toBeUndefined()
  })

  it('records only the outcome and latency of each actual refresh under its own concurrent voice attempt', async () => {
    vi.useFakeTimers()
    const events = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    const live = new LivePerceptionCoordinator()
    const sessionId = 'PRIVATE-session'
    const { callId } = await live.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: 'PRIVATE-owner' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    if (!callId) throw new Error('missing call')
    const target = { sourceKind: 'window' as const, windowId, title: 'PRIVATE-title' }
    const frame = { ...target, width: 1, height: 1, capturedAt: 10, mimeType: 'image/jpeg' as const, data: '/9j/PRIVATE' }
    const ids: string[] = []
    live.frameRefreshDelivery = event => { ids.push(event.requestId) }
    const run = traceVoiceTool(async () => ({ ok: !!await live.requestFreshFrame(sessionId, callId) }))
    const request = () => run('delegate_to_session_agent', { request: 'PRIVATE words' }, { sessionId, callId, modelTurn: 7 })
    try {
      await request()
      live.authorizeSource(callId, target)
      live.tap({ callId, frame })
      const first = request(), second = request()
      await vi.advanceTimersByTimeAsync(11)
      live.tap({ callId, refreshId: ids[1], unchanged: true })
      await second
      await vi.advanceTimersByTimeAsync(9)
      live.tap({ callId, refreshId: ids[0], frame: { ...frame, capturedAt: 11 } })
      await first
      const late = request()
      await vi.advanceTimersByTimeAsync(150)
      expect(await late).toEqual({ ok: true })
      live.tap({ callId, refreshId: ids[2], unchanged: true })
      const cancelled = request()
      live.revoke(sessionId, callId)
      await cancelled
      const replaced = request()
      live.authorizeSource(callId, target)
      expect(await replaced).toEqual({ ok: false })
      live.tap({ callId, frame })
      live.frameRefreshDelivery = () => { throw new Error('PRIVATE-transport') }
      await request()
      const waits = events.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 }))
        .filter(row => row?.voiceStage === 'frame_refresh')
      expect(waits).toMatchObject([
        { attempt: 3, frameRefresh: 'unchanged', durationMs: 11 },
        { attempt: 2, frameRefresh: 'updated', durationMs: 20 },
        { attempt: 4, frameRefresh: 'timeout', durationMs: 150 },
        { attempt: 5, frameRefresh: 'cancelled' },
        { attempt: 6, frameRefresh: 'cancelled' },
        { attempt: 7, frameRefresh: 'delivery_failed' },
      ])
      for (const row of waits) expect(row).toMatchObject({
        session: diagnosticKey(sessionId), call: diagnosticKey(callId), modelTurn: 7,
      })
      const raw = JSON.stringify(events.mock.calls)
      for (const value of ['PRIVATE', windowId, callId, ...ids]) expect(raw).not.toContain(value)
    } finally {
      live.end(callId)
      events.mockRestore()
      vi.useRealTimers()
    }
  })

  it('refreshes within a single grant and settles on unchanged frames, reauthorization or call end', async () => {
    const live = new LivePerceptionCoordinator()
    const owner = { actorKind: 'chat' as const, actorLabel: 'A', sessionId: 'sess-refresh', rootSessionId: 'sess-refresh' }
    const { callId } = await live.start(owner, false, async id => ({ ok: true, callId: id }), async () => true)
    const target = { sourceKind: 'window' as const, windowId: 'hwnd:0x99' }
    const stale = { ...target, width: 1920, height: 1080, capturedAt: 100, data: '/9j/STALE', mimeType: 'image/jpeg' as const }
    const fresh = { ...target, width: 1920, height: 1080, capturedAt: 200, data: '/9j/FRESH', mimeType: 'image/jpeg' as const }
    live.authorizeSource(callId!, target)
    live.tap({ callId, frame: stale })

    live.frameRefreshDelivery = event => {
      expect(event.callId).toBe(callId)
      queueMicrotask(() => { live.tap({ callId, refreshId: event.requestId, frame: fresh }) })
    }
    const updated = await live.requestFreshFrame('sess-refresh', callId!, 100)
    expect(updated?.data).toBe('/9j/FRESH')

    live.frameRefreshDelivery = event => {
      queueMicrotask(() => { live.tap({ callId, refreshId: event.requestId, unchanged: true }) })
    }
    const same = await live.requestFreshFrame('sess-refresh', callId!, 100)
    expect(same?.data).toBe('/9j/FRESH')
    expect(same?.capturedAt).toBe(200)

    live.frameRefreshDelivery = vi.fn()
    const decision = live.bindDesktopDecision(owner.sessionId, true)
    const pending = live.requestFreshFrame(owner.sessionId)
    live.authorizeSource(callId!, target)
    live.tap({ callId, frame: { ...fresh, capturedAt: 300 } })
    expect(await pending).toBeUndefined()
    expect(decision?.()).toBe('ERR_SHARE_ENDED')
    expect(live.latest(owner.sessionId)?.capturedAt).toBe(300)

    live.frameRefreshDelivery = () => { queueMicrotask(() => { live.end(callId!) }) }
    const ended = await live.requestFreshFrame('sess-refresh', callId!, 5_000)
    expect(ended).toBeUndefined()
  })

  it('ref-counts background throttling bypasses across concurrent holders before restoring original state', async () => {
    const { acquireBackgroundThrottlingBypass } = await import('../../ipc/runtime/window-background-throttling')
    let throttled = true
    const contents = {
      isDestroyed: () => false,
      getBackgroundThrottling: () => throttled,
      setBackgroundThrottling: vi.fn((next: boolean) => { throttled = next }),
    } as unknown as Electron.WebContents

    const releaseVoice = acquireBackgroundThrottlingBypass(contents)
    expect(throttled).toBe(false)
    const releaseSecretary = acquireBackgroundThrottlingBypass(contents)
    expect(throttled).toBe(false)

    releaseSecretary()
    expect(throttled).toBe(false)
    releaseSecretary()
    expect(throttled).toBe(false)

    releaseVoice()
    expect(throttled).toBe(true)
    expect(contents.setBackgroundThrottling).toHaveBeenCalledTimes(2)
  })
})
