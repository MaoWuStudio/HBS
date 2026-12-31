// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { LiveWindowPreparation } from './live-window-controls'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveRtcTimeline } from './live-rtc-timeline'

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

  it('refreshes the latest live frame on demand and resolves cleanly on unchanged frames or call end', async () => {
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
