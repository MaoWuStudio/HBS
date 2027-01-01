// SPDX-License-Identifier: MPL-2.0
import {
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
} from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import { type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { livePerception, LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { liveFindingBriefs, LiveTaskHandoff, traceVoiceTool } from './live-task-updates'
import { guideReceipt, projectVoiceFrameImages, voiceDelegationContext } from './voice-delegated-turn'
import { screenOnlyReply, voiceDesktopIntent, voiceDrawingTarget } from './live-call-intent'
import { SCREEN_GUIDE, spokenBubble, VoiceScreenGuides } from './live-screen-guide'
import { selectDesktopAction } from './live-desktop-actions'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { projectDiagnostic } from '../harness/runtime-events/diagnostic-events'

describe('Live voice desktop handoff, sharing and progress', () => {
  installLiveVoiceCleanup()

  it('defers the next button press on new microphone activity and releases isolated noise without accepting a click', async () => {
    const live = new LivePerceptionCoordinator()
    const sessionId = 'voice-noise'
    const { callId } = await live.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true)
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const meter = (micLevel: number) => live.levels({ callId, micLevel, muted: false, speakerMuted: false, outputLevel: 0, elapsedSeconds: 0 })
      live.noteCaptionLag(callId!, 1250)
      meter(0.1)
      const wait = live.bindButtonSpeechPause(sessionId, controller.signal)!
      expect(wait()).toBeUndefined()
      meter(0)
      meter(0.2)
      const done = vi.fn()
      const pending = wait()!.then(done)
      await vi.advanceTimersByTimeAsync(1200)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(51)
      await pending
      expect(done).toHaveBeenCalledOnce()
      expect(wait()).toBeUndefined()
      expect(live.speechPaused).toBe(false)
      meter(0.3)
      const cancelled = wait()!
      controller.abort()
      await cancelled
      expect(wait()).toBeUndefined()
    } finally { vi.useRealTimers(); live.end(callId!) }
  })

  it('holds an unfinished desktop request on a trusted wait fragment before a delegation arrives', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const sessionId = 'voice-wait'
    const manager = new LiveVoiceSessionManager(live)
    const pause = live.pauseDesktop = vi.fn(async () => {})
    const delegateTask = vi.fn()
    try {
      const { callId } = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event, elapsedMs: 1800, micIdleMs: 30 })
      await send({ type: 'session.started' })
      const state = { ...createIdleComputerUseStatusSnapshot(), sessionId, rootSessionId: sessionId }
      live.setDesktop({ ...state, status: 'running', activeToolName: 'act' })
      live.beginDesktopDecision(sessionId)
      const before = live.bindDesktopDecision(sessionId, true)!
      await send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1300, delta: '等等' })
      await send({ type: 'session.input_transcript.delta', start_ms: 1300, end_ms: 1350, delta: '。' })
      expect(pause).toHaveBeenCalledExactlyOnceWith(sessionId)
      expect(delegateTask).not.toHaveBeenCalled()
      expect(before()).toBe('ERR_ACTION_SUPERSEDED')
      live.setDesktop({ ...state, status: 'paused' })
      live.speechBoundary(callId!)
      live.beginDesktopDecision(sessionId)
      expect(live.bindDesktopDecision(sessionId, false)!()).toBe('ERR_ACTION_SUPERSEDED')
      live.replacePausedDesktop = vi.fn(async () => true)
      expect(await live.releaseSpeechPause(callId!, Symbol(), true)).toBe(false)
      expect(await live.releaseSpeechPause(callId!, live.microphoneSource(callId!)!.epoch, true)).toBe(true)
      live.beginDesktopDecision(sessionId)
      expect(live.bindDesktopDecision(sessionId, false)!()).toBeUndefined()
      expect(before()).toBe('ERR_ACTION_SUPERSEDED')
    } finally { await manager.shutdownAll() }
  })

  it.each([30, 1093])('requires a quiet microphone to replace a hold at the final caption start (%i ms)', async micIdleMs => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const sessionId = 'voice-replacement'
    const manager = new LiveVoiceSessionManager(live)
    const replace = live.replacePausedDesktop = vi.fn(async () => true)
    live.pauseDesktop = vi.fn(async () => {})
    const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'steered' as const, summary: 'accepted' }))
    try {
      const { callId } = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown, idle = 30) => manager.handleMedia({ callId, type: 'rtc', event, elapsedMs: 3500, micIdleMs: idle })
      await send({ type: 'session.started' })
      const state = { ...createIdleComputerUseStatusSnapshot(), sessionId, rootSessionId: sessionId }
      live.setDesktop({ ...state, status: 'running', activeToolName: 'act' })
      live.beginDesktopDecision(sessionId)
      const old = live.bindDesktopDecision(sessionId, true)!
      await send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1300, delta: '等等' })
      expect(live.speechPaused).toBe(true)
      live.setDesktop({ ...state, status: 'paused' })
      await send({ type: 'session.input_transcript.delta', start_ms: 1300, end_ms: 2100, delta: '，改成竖排' })
      await send({ type: 'session.input_transcript.delta', start_ms: 2100, end_ms: 2300, delta: '。' })
      await send({ type: 'session.delegation.created', offset_ms: 2100, delegation: { id: 'next', target: 'client' } }, micIdleMs)
      expect(delegateTask).toHaveBeenCalledOnce()
      expect(replace).toHaveBeenCalledTimes(micIdleMs === 30 ? 0 : 1)
      expect(live.speechPaused).toBe(micIdleMs === 30)
      expect(old()).toBe('ERR_ACTION_SUPERSEDED')
    } finally { await manager.shutdownAll() }
  })

  it('fences late decisions and approvals on a correction, but not on chat, queue requests or noise', async () => {
    const live = new LivePerceptionCoordinator()
    const session = 'voice-decision'
    const { callId } = await live.start({ sessionId: session, rootSessionId: session, actorLabel: session, actorKind: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const yieldInput = live.yieldDesktop = vi.fn()
    try {
      live.beginDesktopDecision(session)
      const waiting = live.bindDesktopDecision(session, false)!
      expect(live.bindDesktopDecision('another', true)).toBeUndefined()
      for (const text of ['等等', '先继续吧', '等一下我想想', '排队把颜色改成蓝色', '你说“改成红色”了吗？']) {
        expect(live.yieldForCorrection(callId!, text)).toBe(false)
      }
      expect(live.yieldForCorrection('old-call', '等等，改成蓝色')).toBe(false)
      expect(waiting()).toBeUndefined()
      expect(live.yieldForCorrection(callId!, '等等，右边的正方形也改成蓝色')).toBe(true)
      expect(live.yieldForCorrection(callId!, '等等，右边的正方形也改成蓝色。')).toBe(false)
      expect(yieldInput).toHaveBeenCalledExactlyOnceWith(session)
      expect(live.bindDesktopDecision(session, false)!()).toBe('ERR_ACTION_SUPERSEDED')
      live.beginDesktopDecision(session)
      expect(live.bindDesktopDecision(session, false)!()).toBe('ERR_ACTION_SUPERSEDED')
      live.supersedeDesktopDecision(session, 'corrected-input')
      live.desktopInputAccepted(session, 'unrelated')
      expect(live.bindDesktopDecision(session, false)!()).toBe('ERR_ACTION_SUPERSEDED')
      live.desktopInputAccepted(session, 'corrected-input')
      expect(waiting()).toBe('ERR_ACTION_SUPERSEDED')
      expect(live.bindDesktopDecision(session, false)!()).toBeUndefined()
      live.speechBoundary(callId!)
      live.authorizeSource(callId!, { sourceKind: 'window', windowId: 'hwnd:0x11' })
      expect(live.tap({ callId, frame: { sourceKind: 'window', width: 1920, height: 1080, capturedAt: 1, data: '/9j/', mimeType: 'image/jpeg' } })).toBe(true)
      expect(live.setShareAudio(callId!, true)).toBe(true)
      expect(live.yieldForCorrection(callId!, '先别点击')).toBe(false)
      const motion = live.bindDesktopDecision(session, true)!
      live.authorizeSource(callId!, { sourceKind: 'window', windowId: 'hwnd:0x12' })
      expect(motion()).toBe('ERR_SHARE_ENDED')
      const active = live.bindDesktopDecision(session, true)!
      live.end(callId!, true, true)
      expect(active()).toBe('ERR_SHARE_ENDED')
    } finally { live.end(callId!) }
  })

  it('requests original detail only for automatic live frames on supported Gemini routes', () => {
    const delegated = { schemaVersion: 1, internal: true, callId: 'live-call' } as const
    const frame = { type: 'image', mediaType: 'image/jpeg', data: '/9j/', name: 'live.jpg', detail: 'auto' } as const
    const upload = { ...frame, name: 'photo.jpg' }
    const low = { ...frame, detail: 'low' } as const
    const google = 'google-generate-content'
    const model = 'gemini-helium'
    expect(projectVoiceFrameImages([frame, upload, low], delegated, google, model))
      .toEqual([{ ...frame, detail: 'original' }, upload, low])
    expect(projectVoiceFrameImages([frame], undefined, google, model)).toEqual([frame])
    expect(projectVoiceFrameImages([frame], delegated, google, 'gemini-2.5-pro')).toEqual([frame])
    expect(projectVoiceFrameImages([frame], delegated, 'openai-responses', model)).toEqual([frame])
    expect(frame.detail).toBe('auto')
  })

  it('retires call-owned observations on hangup without cancelling a separately approved window turn', async () => {
    const live = new LivePerceptionCoordinator()
    const owner = { sessionId: 'window', rootSessionId: 'window', actorKind: 'chat' as const, actorLabel: 'window' }
    const stop = live.onRelease = vi.fn()
    const interrupt = live.interruptDesktop = vi.fn()
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    live.setDesktop({ ...createIdleComputerUseStatusSnapshot(), ...owner, status: 'running', activeToolName: 'act' })
    for (const assistant of [false, true]) {
      const { callId } = await live.start(owner, false, async id => ({ ok: true, callId: id }), async () => true)
      const source = { sourceKind: 'window' as const, windowId: 'hwnd:0x1' }
      live.authorizeSource(callId!, source)
      const frame = { ...source, width: 320, height: 240, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' }
      live.tap({ callId, frame })
      const watch = live.beginWatch(owner, source, 'watch')
      expect(watch.ok && watch.projection.reusedCallId).toBe(callId)
      interrupt.mockClear()
      if (assistant) {
        live.event({ type: 'remote_hangup_requested', callId: callId! })
        live.tap({ callId, frame: null })
      }
      live.end(callId!, true, true)
      expect(stop).not.toHaveBeenCalled()
      expect(interrupt).not.toHaveBeenCalled()
      expect(live.microphoneSource(callId!)).toBeNull()
      expect(live.tap({ callId, frame })).toBe(false)
      expect(live.preview()).toBeNull()
      expect(live.snapshot()).toMatchObject({ call: null, watch: null, desktopControl: { status: 'running' } })
    }
  })

  it('still stops desktop control on revocation, call failure, continuous scrolling and display sharing', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const owner = { sessionId: 'safe', rootSessionId: 'safe', actorKind: 'chat' as const, actorLabel: 'safe' }
    for (const kind of ['revoke', 'failure', 'scroll', 'display']) {
      const live = new LivePerceptionCoordinator()
      const stop = live.onRelease = vi.fn()
      const { callId } = await live.start(owner, false, async id => ({ ok: true, callId: id }), async () => true)
      live.setDesktop({ ...createIdleComputerUseStatusSnapshot(), ...owner, status: 'running', scrolling: kind === 'scroll' })
      if (kind === 'display') {
        live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
        live.tap({ callId, frame: { sourceKind: 'screen', width: 320, height: 240, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
        expect(live.hasMonitor('safe', 'monitor:primary')).toBe(true)
      }
      if (kind === 'revoke') live.revoke('safe')
      else live.end(callId!, true, kind !== 'failure')
      expect(stop).toHaveBeenCalledExactlyOnceWith(owner)
      expect(live.hasMonitor('safe', 'monitor:primary')).toBe(false)
    }
  })

  it('only finishes a complete, single-purpose screen drawing', () => {
    const call = { name: 'act', arguments: { action: 'annotate', annotations: [{ style: 'text', label: '🤗' }], finish_annotation: true } }
    expect(screenOnlyReply('只用文字回答我')).toBe(true)
    expect(screenOnlyReply('不要出声，请在屏幕上写字')).toBe(true)
    expect(screenOnlyReply('不要只用文字，现在可以用语言回复我')).toBe(false)
    expect(screenOnlyReply('只在屏幕上方画个心')).toBe(false)
    expect(guideReceipt('请在屏幕上画三个爱心', call)).toContain('尚未复看')
    for (const text of ['画完再检查', '请画一只猫然后告诉我', '点击按钮', '标注之后关闭', '画得好吗？']) {
      expect(guideReceipt(text, call)).toBeUndefined()
    }
    expect(guideReceipt('画个圈', { ...call, arguments: { ...call.arguments, finish_annotation: false } })).toBeUndefined()
    expect(guideReceipt('画个圈', { ...call, arguments: { ...call.arguments, action: 'click' } })).toBeUndefined()
  })

  it('gives the same window guidance for single and repeated tasks and scopes frame tokens to eligible inputs', () => {
    const frame = { width: 1440, height: 900, mimeType: 'image/jpeg' as const }
    const source = vi.spyOn(livePerception, 'attachedFrame').mockReturnValue({ ...frame, windowId: 'hwnd:0x1' })
    const token = vi.spyOn(livePerception, 'windowInputToken').mockReturnValue('bound-frame')
    const context = (spokenRequest: string) => voiceDelegationContext(
      { schemaVersion: 1, internal: true, spokenRequest, callId: 'call' }, 'session', 'message')
    try {
      const repeated = context('每出现一个目标就点一下，直到完成')
      expect(repeated).toContain('勿用命令行代替观察或输入')
      expect(repeated).toBe(context('点击工具栏的按钮'))
      expect(repeated).toContain('live_frame="bound-frame"')
      expect(repeated).toContain('相互独立的点击或拖动优先使用 lines')
      expect(repeated).not.toContain('repeat_visual')
      const drawing = context('在画图里画一个圆')
      expect(drawing).toContain('live_frame="bound-frame"')
      expect(drawing).toContain('drag')
      expect(drawing).not.toMatch(/repeat_visual|正方形|等宽高/u)
      expect(drawing).not.toContain('force_vision')
      if (process.platform === 'win32') expect(drawing).toContain('inspect=true')
      else expect(drawing).not.toMatch(/post_visual_region|annotate|inspect=true/u)
      expect(context('圈出价格')).not.toContain('live_frame')
      token.mockReturnValue(undefined)
      expect(context('每出现一个目标就点一下，直到完成')).not.toContain('live_frame')
      source.mockReturnValue({ ...frame, monitorId: 'monitor:primary' })
      const monitor = context('点击目标')
      expect(monitor).toContain('monitor_id')
      expect(monitor).not.toContain('live_frame')
    } finally {
      source.mockRestore()
      token.mockRestore()
    }
  })

  it('distinguishes making artwork on a canvas from pointing at existing controls', () => {
    const context = (spokenRequest: string) => voiceDelegationContext({ schemaVersion: 1, internal: true, spokenRequest })
    const mark = { name: 'act', arguments: { action: 'annotate', style: 'circle', finish_annotation: true } }
    for (const words of ['帮我画个蓝色的圈, 然后在右边画个橙色的正方形', '在下面再画一组', '画一棵松树',
      '画个圆', '在画图软件里的画布上画圆', 'Draw a blue circle in Paint', 'Draw a square to the right']) {
      expect(context(words)).toContain('drag')
      expect(context(words)).not.toContain('finish_annotation')
      expect(guideReceipt(words, mark)).toBeUndefined()
    }
    expect(voiceDrawingTarget('不要标注，请在画布里画个圆')).toBe('canvas')
    expect(voiceDrawingTarget('方块不要了，换成三角形吧')).toBeUndefined()
    expect(voiceDrawingTarget('Replace the icon with a square')).toBeUndefined()
    expect(voiceDrawingTarget('不要画圆')).toBeUndefined()
    expect(voiceDrawingTarget('这个画面怎么样')).toBeUndefined()
    for (const words of ['在屏幕上画个爱心', '诶，橡皮擦在哪儿？帮我圈一下呗，还有取色器。', '圈出画图的橡皮擦，用箭头指向取色器', '圈出价格', 'Circle the eraser in Paint']) {
      expect(voiceDrawingTarget(words)).toBe('guide')
      if (process.platform === 'win32') expect(context(words)).toContain('finish_annotation')
    }
  })

  it('routes only standalone microphone commands to a narrow set of window actions', () => {
    const win = { window_id: 'hwnd:0x12', title: 'Page', pid: 17, exe_name: 'msedge.exe', foreground: true }
    const list = { windows: [win] }
    expect(voiceDesktopIntent('请慢慢往下滚，直到我说停。')).toMatchObject({ kind: 'scroll', mode: 'continuous', speed: 'slow' })
    expect(voiceDesktopIntent('帮我滚动到底部')).toMatchObject({ kind: 'scroll', mode: 'to_edge', direction: 'down' })
    expect(voiceDesktopIntent('麻烦你持续往下滑页面，慢一点')).toMatchObject({ mode: 'continuous', speed: 'slow' })
    expect(voiceDesktopIntent('再快一点')).toEqual({ kind: 'control', action: 'faster' })
    expect(voiceDesktopIntent('向上滚一点')).toMatchObject({ mode: 'once', direction: 'up' })
    expect(voiceDesktopIntent('慢一点')).toEqual({ kind: 'control', action: 'slower' })
    expect(voiceDesktopIntent('停，往回一点')).toEqual({ kind: 'control', action: 'step-back' })
    expect(voiceDesktopIntent('等一下')).toEqual({ kind: 'control', action: 'pause' })
    for (const phrase of ['好，我看到了，把标记清掉吧。', '你先把这些标注全部清除掉', '请清除标注', '把屏幕上的标注都清除', '清空所有标注', 'clear all annotations']) {
      expect(voiceDesktopIntent(phrase)).toEqual({ kind: 'control', action: 'clear_annotations' })
    }
    expect(voiceDesktopIntent('放大刚才的字')).toEqual({ kind: 'guide', edit: { op: 'scale', target: 'last_text', scale: 2 } })
    expect(voiceDesktopIntent('把刚才的文字改成红色')).toMatchObject({ edit: { op: 'recolor', color: '#ef4444' } })
    expect(voiceDesktopIntent('请把上一个标注往左移一点')).toMatchObject({ edit: { op: 'move', delta: [-32, 0] } })
    expect(voiceDesktopIntent('撤销上一步标注')).toMatchObject({ edit: { op: 'undo' } })
    for (const phrase of ['你先把这些标注全部清除掉，好谢谢你啊。你现在可以用语言回复我', '不要放大刚才的字', '能放大刚才的字吗', '删除这个', '“删除上一个标注”', '先撤销标注再写字', '不要清除标注', '清除', '清除标注吗？', '清除标注再点击', '他说往下滚', '不要往下滚', '慢慢往下滚直到看到评论', '下一页然后提交', '往下滚吗？']) {
      expect(voiceDesktopIntent(phrase)).toBeUndefined()
    }
    expect(selectDesktopAction({ kind: 'browser', key: 'Left' }, list)?.args).toMatchObject({ window_id: win.window_id, keys: ['Alt', 'Left'] })
    expect(selectDesktopAction({ kind: 'focus', app: 'edge' }, list)?.tool).toBe('window_manage')
    expect(selectDesktopAction({ kind: 'focus', app: 'edge' }, { windows: [win, win] })).toBeUndefined()
    for (const override of [{ is_host_workbench: true }, { elevated: true }, { foreground: false }, { exe_name: 'notepad.exe' }]) {
      expect(selectDesktopAction({ kind: 'browser', key: 'Left' }, { windows: [{ ...win, ...override }] })).toBeUndefined()
    }
  })

  it('stops a running scroll from fresh microphone captions before a Live delegation and consumes its duplicate', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const sessionId = 'quick-stop'
    const delegateTask = vi.fn(), cancelTask = vi.fn()
    const stop = live.stopScroll = vi.fn(() => true)
    try {
      const started = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, cancelTask }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      const callId = started.callId!
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown, elapsedMs = 2000, micIdleMs = 40) =>
        manager.handleMedia({ callId, type: 'rtc', event, elapsedMs, micIdleMs })
      await send({ type: 'session.started' })
      live.setDesktop({ ...createIdleComputerUseStatusSnapshot(), scrolling: true, sessionId, rootSessionId: sessionId, status: 'running' })
      const line = { type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1400, delta: '停止滚动' }
      await send(line, 20000, 10000)
      expect(stop).not.toHaveBeenCalled()
      await send({ type: 'session.interrupted' })
      await send({ ...line, start_ms: 1600, end_ms: 1800, delta: '别滑了。' })
      expect(stop).toHaveBeenCalledWith(sessionId)
      await send({ type: 'session.delegation.created', offset_ms: 1900, delegation: { id: 'd', target: 'client' } })
      expect(stop).toHaveBeenCalledTimes(1)
      expect(delegateTask).not.toHaveBeenCalled()
      expect(cancelTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it('takes only literal text from a plain client delegation', () => {
    expect(spokenBubble('请在屏幕上写你好。')).toBe('你好')
    expect(spokenBubble('不要出声，在屏幕上写「你好，朋友 👋」')).toBe('你好，朋友 👋')
    for (const words of ['这个按钮在哪？', '不要在屏幕上写你好', '在屏幕上写“你好”然后关闭窗口',
      '在屏幕上显示一个笑脸', '在屏幕上写你好，再把它放大', '把你好输入到屏幕上的文本框']) {
      expect(spokenBubble(words)).toBeUndefined()
    }
  })

  it('only projects drawing fields and binds each mark to the original microphone and share', async () => {
    const live = new LivePerceptionCoordinator()
    const sessionId = 'mark-test'
    const owner = { sessionId, rootSessionId: sessionId, actorKind: 'chat' as const, actorLabel: sessionId }
    const start = await live.start(owner, false, async callId => ({ ok: true, callId }), async () => true)
    const callId = start.callId!
    const action = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: 'ok', silent: true }))
    const guides = new VoiceScreenGuides(live, sessionId, action)
    const context = () => ({ sessionId, callId, spokenRequest: '在屏幕上写你好', microphoneSource: live.microphoneSource(callId) })
    const share = (id: string) => {
      live.authorizeSource(callId, { sourceKind: 'window', windowId: id })
      expect(live.tap({ callId, frame: { sourceKind: 'window', width: 1600, height: 900, capturedAt: 2,
        mimeType: 'image/jpeg', data: '/9j/' } })).toBe(true)
    }
    try {
      expect((await guides.draw({ text: 'wrong', position: [2, 3] }, context())).ok).toBe(false)
      expect((await guides.draw({ text: 'Hi' }, { ...context(), spokenRequest: '你好' })).ok).toBe(false)
      expect((await guides.draw({ text: 'wrong' }, { ...context(), spokenRequest: '你为什么在屏幕上写字？' })).ok).toBe(false)
      share('hwnd:0x1')
      expect((await guides.draw({ style: 'circle', position: [1, 2, 50, 52] },
        { ...context(), spokenRequest: '画个蓝色的圈' })).ok).toBe(false)
      expect((await guides.draw({ text: 'wrong' }, { ...context(), spokenRequest: '不要在屏幕上写字' })).ok).toBe(false)
      const before = context()
      share('hwnd:0x2')
      expect((await guides.draw({ text: 'wrong' }, before)).ok).toBe(false)
      for (const args of [{}, { text: ' ' }, { style: 'click', position: [0, 0] }, { text: 'x', size: NaN },
        { style: 'arrow', position: [-1, 4] }, { style: 'box', position: [55, 1, 2, 3] },
        { style: 'circle', position: [0, 1001] }, { text: 'x', color: 'red' }, { text: 'x', background: 0 }]) {
        expect((await guides.draw(args, context())).ok).toBe(false)
      }
      const pending = guides.draw({ text: 'old' }, context())
      guides.interrupt()
      expect((await pending).ok).toBe(false)
      expect(action).not.toHaveBeenCalled()
      const result = await guides.draw({ text: '你好 👋\n再见', position: [250, 500], size: 24, background: false,
        color: '#ffee00', action: 'click', window_id: 'elsewhere', keys: ['Enter'] }, context())
      expect(result.ok).toBe(true)
      expect(action).toHaveBeenCalledWith(expect.objectContaining({ intent: {
        kind: 'annotate', grant: context().microphoneSource?.grant, target: 'hwnd:0x2', frame: [1600, 900],
        mark: { style: 'text', label: '你好 👋\n再见', point: [400, 450], font_size: 20, color: '#ffee00', background: false },
      } }))
      await guides.draw({ style: 'highlight', position: [250, 100, 750, 500] }, context())
      expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        mark: { style: 'highlight', region: [400, 90, 1200, 450] },
      }) }))
      const original = context()
      expect(live.setShareAudio(callId, true)).toBe(true)
      expect(live.setShareAudio(callId, false)).toBe(true)
      expect((await guides.draw({ text: 'old' }, original)).ok).toBe(false)
      live.end(callId)
      expect((await guides.draw({ text: 'old' }, context())).ok).toBe(false)
      expect(action).toHaveBeenCalledTimes(2)
    } finally { live.end(callId) }
  })

  it.runIf(process.platform === 'win32')('delegates the complete painting request even if Live suggests an overlay', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const delegateTask = vi.fn(async () => ({ ok: true as const, requestId: 'draw', delivery: 'started' as const }))
    const desktopAction = vi.fn()
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.voiceSettings!.live!.videoModel = 'gpt-live-1.2'
    try {
      const started = await manager.startSession({ sessionId: 'paint',
        callChoice: { mode: 'video', model: 'gpt-live-1.2', channelId: 'openai', screenReplies: true } }, {
        configSnapshot, readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, desktopAction, cancelTask: vi.fn() }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      expect(started).toMatchObject({ ok: true })
      const { callId } = started
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event, elapsedMs: 2200, micIdleMs: 40 })
      await send({ type: 'session.started' })
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 1056, height: 594, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      const request = '帮我画个蓝色的圈, 然后在右边画个橙色的正方形'
      await send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1400, delta: request })
      const event = { type: 'session.delegation.created', offset_ms: 1800, delegation: { id: 'shape', target: SCREEN_GUIDE,
        arguments: JSON.stringify({ style: 'circle', position: [100, 200, 200, 300], request: '标注一个圈', includeFrame: false }) } }
      await send(event)
      await send(event)
      expect(delegateTask).toHaveBeenCalledTimes(1)
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request }))
      expect(delegateTask.mock.calls[0]).not.toContainEqual(expect.objectContaining({ includeFrame: false }))
      expect(desktopAction).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it.runIf(process.platform === 'win32')('draws simple Live client marks silently without starting a chat task or repeating a call ID', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const delegateTask = vi.fn()
    const desktopAction = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: 'done', silent: true }))
    try {
      const { callId } = await manager.startSession({ sessionId: 'direct-live' }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, desktopAction, cancelTask: vi.fn() }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event, elapsedMs: 2200, micIdleMs: 40 })
      await send({ type: 'session.started' })
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 1056, height: 594, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      await send({ type: 'input_audio_buffer.speech_started' })
      await send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1400, delta: '请标出来，不要说话' })
      const draw = (id: string) => send({ type: 'session.delegation.created', offset_ms: 1800,
        delegation: { id, target: SCREEN_GUIDE, arguments: JSON.stringify({ style: 'arrow', position: [500, 500], text: '这里' }) } })
      await draw('partial')
      expect(desktopAction).not.toHaveBeenCalled()
      await send({ type: 'input_audio_buffer.speech_stopped' })
      expect((await draw('once')).command).toMatchObject({ type: 'session.thinking.append', content: 'done' })
      await draw('once')
      expect(desktopAction).toHaveBeenCalledTimes(1)
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        kind: 'annotate', target: 'monitor:primary', mark: { style: 'arrow', point: [528, 297], label: '这里' },
      }) }))
      // Standard GPT-Live client delegation has no request string or tool arguments.
      await send({ type: 'input_audio_buffer.speech_started' })
      await send({ type: 'session.input_transcript.delta', start_ms: 1850, end_ms: 2100, delta: '在屏幕上写「你好 👋」' })
      await send({ type: 'input_audio_buffer.speech_stopped' })
      const bubble = await send({ type: 'session.delegation.created', offset_ms: 2200,
        delegation: { id: 'literal', type: 'delegation', target: 'client' } })
      expect(bubble.command).toMatchObject({ type: 'session.thinking.append', delegation_id: 'literal' })
      expect(desktopAction).toHaveBeenLastCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        kind: 'annotate', mark: expect.objectContaining({ style: 'text', label: '你好 👋' }),
      }) }))
      expect(desktopAction).toHaveBeenCalledTimes(2)
      expect(delegateTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it.runIf(process.platform === 'win32')('routes screen-only Realtime replies without another response.create', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const delegateTask = vi.fn()
    const desktopAction = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: 'done', silent: true }))
    try {
      await manager.startSession({ sessionId: 'direct-rtc' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { desktopAction, delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
      })
      const { sent, serverSendJson: send } = ws.sockets[0]!
      expect(JSON.stringify(sent[0])).toContain(SCREEN_GUIDE)
      const count = sent.filter(r => r.type === 'response.create').length
      send({ type: 'input_audio_buffer.speech_started', item_id: 'say' })
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'say', transcript: '不要出声，在屏幕上写你好' })
      send({ type: 'response.created', response: { id: 'r' } })
      send({ type: 'response.function_call_arguments.done', name: SCREEN_GUIDE, response_id: 'r',
        call_id: 'label', arguments: JSON.stringify({ text: '你好 👋' }) })
      await vi.waitFor(() => expect(JSON.stringify(sent.at(-1))).toContain('done'))
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        kind: 'annotate', mark: { style: 'text', label: '你好 👋', color: '#ffffff', point: [45, 140] },
      }) }))
      expect(sent.filter(r => r.type === 'response.create')).toHaveLength(count)
      expect(delegateTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it.runIf(process.platform === 'win32')('waits for the matching Realtime transcript and discards a superseded mark', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const desktopAction = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: 'done', silent: true }))
    try {
      const { callId } = await manager.startSession({ sessionId: 'guide-race' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { desktopAction, delegateTask: vi.fn(), cancelTask: vi.fn() }, persistTurn: async () => true,
      })
      const { sent, serverSendJson: send } = ws.sockets[0]!
      const place = (id: string) => {
        send({ type: 'input_audio_buffer.speech_started', item_id: id })
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.function_call_arguments.done', name: SCREEN_GUIDE, response_id: id,
          call_id: 'mark-' + id, arguments: JSON.stringify({ text: id }) })
        send({ type: 'response.done', response: { id } })
      }
      const confirm = (id: string) => send({ type: 'conversation.item.input_audio_transcription.completed',
        item_id: id, transcript: '请在屏幕上写' + id })
      place('cancelled')
      expect(manager.interruptSession(callId!)).toBe(true)
      confirm('cancelled')
      await vi.waitFor(() => expect(JSON.stringify(sent)).toContain('screen_guide_input_expired'))
      expect(desktopAction).not.toHaveBeenCalled()
      place('old')
      place('new')
      confirm('old')
      await vi.waitFor(() => expect(sent.filter(r => JSON.stringify(r).includes('screen_guide_input_expired'))).toHaveLength(2))
      expect(desktopAction).not.toHaveBeenCalled()
      confirm('new')
      await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledTimes(1))
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        mark: expect.objectContaining({ label: 'new' }),
      }) }))
    } finally { await manager.shutdownAll() }
  })

  it.runIf(process.platform === 'win32')('schedules a Gemini annotation receipt silently and stacks consecutive bubbles', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const delegateTask = vi.fn()
    const desktopAction = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: 'done', silent: true }))
    try {
      const { callId } = await manager.startSession({ sessionId: 'direct-gemini' }, {
        configSnapshot: createGoogleLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, desktopAction, cancelTask: vi.fn() }, persistTurn: async () => true,
      })
      const { sent, serverSendJson: receive } = ws.sockets[0]!
      expect(JSON.stringify(sent[0])).toContain(SCREEN_GUIDE)
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:one' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 1000, height: 1000, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      receive({ serverContent: { inputTranscription: { text: '写两句话' } } })
      receive({ toolCall: { functionCalls: ['one', 'two'].map(id => ({ id, name: SCREEN_GUIDE, args: { text: id } })) } })
      await vi.waitFor(() => expect(sent.some(r => r.toolResponse)).toBe(true))
      expect(JSON.stringify(sent.find(r => r.toolResponse))).toContain('SILENT')
      expect(desktopAction).toHaveBeenCalledTimes(2)
      expect(desktopAction).toHaveBeenLastCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        mark: { style: 'text', label: 'two', color: '#ffffff', point: [45, 195.2] },
      }) }))
      expect(delegateTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it('keeps the utterance open when a delegation interrupts a potentially destructive guide edit', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'started' as const }))
    const desktopAction = vi.fn()
    try {
      const { callId } = await manager.startSession({ sessionId: 'guides' }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, desktopAction, cancelTask: vi.fn() }, persistTurn: async () => true,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event, elapsedMs: 2200, micIdleMs: 40 })
      await send({ type: 'session.started' })
      await send({ type: 'input_audio_buffer.speech_started' })
      await send({ type: 'session.input_transcript.delta', start_ms: 1000, end_ms: 1400, delta: '清除标注' })
      await send({ type: 'session.delegation.created', offset_ms: 1500, delegation: { id: 'early', target: 'client' } })
      expect(desktopAction).not.toHaveBeenCalled()
      expect(delegateTask).not.toHaveBeenCalled()
      await send({ type: 'session.input_transcript.delta', start_ms: 1600, end_ms: 1800, delta: '再画一个心' })
      await send({ type: 'input_audio_buffer.speech_stopped' })
      await send({ type: 'session.delegation.created', offset_ms: 2100, delegation: { id: 'complete', target: 'client' } })
      expect(desktopAction).not.toHaveBeenCalled()
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request: '清除标注再画一个心' }))
    } finally { await manager.shutdownAll() }
  })

  it('runs one local gesture for duplicate Realtime tool calls and never upgrades a paraphrase into desktop input', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const desktopAction = vi.fn(async () => ({ ok: true, desktopHandoff: 'gesture', summary: '已处理。' }))
    const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'started' as const }))
    try {
      await manager.startSession({ sessionId: 'gesture-test' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { desktopAction, delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
      })
      const { serverSendJson: send } = ws.sockets[0]!
      for (const [id, transcript] of [['a', '慢慢往下滚'], ['b', '请解释这个按钮'], ['c', '清除标注']] as const) {
        send({ type: 'input_audio_buffer.speech_started', item_id: id })
        send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript })
        send({ type: 'response.created', response: { id } })
        for (const key of id === 'a' ? ['1', '2'] : id === 'c' ? ['4', '5'] : ['3']) {
          send({ type: 'response.function_call_arguments.done', name: 'delegate_to_session_agent',
            response_id: id, call_id: key, arguments: JSON.stringify({ request: '往下滚' }) })
        }
        send({ type: 'response.done', response: { id } })
      }
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledTimes(2))
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: { kind: 'control', action: 'clear_annotations' } }))
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: {
        kind: 'scroll', mode: 'continuous', direction: 'down', speed: 'slow',
      } }))
    } finally { await manager.shutdownAll() }
  })

  it.each(['not applicable', 'denied', 'unknown'])('delegates only a shortcut that did not run (%s)', async state => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const desktopAction = vi.fn(async () => {
      if (state === 'unknown') throw new Error('lost receipt')
      if (state === 'denied') return { ok: false, desktopHandoff: 'gesture', summary: '拒绝', error: 'denied' }
    })
    const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'started' as const }))
    try {
      await manager.startSession({ sessionId: 'gesture-result' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { desktopAction, delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
      })
      const { serverSendJson: send, sent } = ws.sockets[0]!
      send({ type: 'input_audio_buffer.speech_started', item_id: 'mic' })
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'mic', transcript: '下一页' })
      send({ type: 'response.created', response: { id: 'turn' } })
      const calls = state === 'not applicable' ? ['one'] : ['one', 'two']
      for (const call_id of calls) {
        send({ type: 'response.function_call_arguments.done', name: 'delegate_to_session_agent',
          response_id: 'turn', call_id, arguments: JSON.stringify({ request: '下一页' }) })
      }
      send({ type: 'response.done', response: { id: 'turn' } })
      const replies = () => sent.flatMap(packet => {
        const item = packet.item as { type?: string; output?: string } | undefined
        return item?.type === 'function_call_output' && item.output ? [JSON.parse(item.output)] : []
      })
      await vi.waitFor(() => expect(replies()).toHaveLength(calls.length))
      expect(desktopAction).toHaveBeenCalledOnce()
      expect(delegateTask).toHaveBeenCalledTimes(state === 'not applicable' ? 1 : 0)
      if (state !== 'not applicable') {
        for (const reply of replies()) expect(reply).toMatchObject({ ok: false, desktopHandoff: 'gesture' })
      }
    } finally { await manager.shutdownAll() }
  })

  it('keeps a matched page result available without an extra response or another call’s reference', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'wiki'
    const events: LiveVoiceEventDto[] = []
    const listeners: Array<(update: import('./live-voice-session-service').LiveVoiceSessionUpdate) => void> = []
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), subscribeSessionUpdates: (_, listener) => {
        listeners.push(listener)
        return () => {}
      } }, persistTurn: async () => true, onEvent: event => events.push(event),
    })
    try {
      const { sent } = ws.sockets[0]!
      const text = '段落'.repeat(320) + 'Alpha 系列'
      const update = { kind: 'completed' as const, status: 'completed' as const, summary: '已读取页面', triggerVoiceResponse: true }
      const start = sent.length
      const eventCount = events.length
      listeners[0]!({ ...update, callId: 'old', summary: '旧通话' })
      listeners[0]!({ ...update, callId: 'old', kind: 'failed', status: 'failed' })
      manager.pushSessionUpdate(sessionId, { ...update, callId: 'old' })
      manager.pushSessionUpdate(sessionId, { ...update, reference: { callId: 'old', text } })
      expect(sent).toHaveLength(start)
      expect(events).toHaveLength(eventCount)
      const spy = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
      try {
        manager.pushSessionUpdate(sessionId, { ...update, reference: { callId: callId!, text } })
        const stages = spy.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 })?.voiceStage)
        expect(stages).toContain('feedback_requested')
        expect(stages).not.toContain('feedback_spoken')
        expect(stages).not.toContain('assistant_caption')
      } finally { spy.mockRestore() }
      expect(sent.slice(start)).toMatchObject([
        { type: 'conversation.item.create', item: { content: [{ text: expect.stringContaining(text) }, { text: expect.stringContaining('已读取页面') }] } },
        { type: 'response.create' },
      ])
      expect(events.at(-1)).toMatchObject({ type: 'delegation_status', status: 'completed' })
    } finally { await manager.shutdownAll() }
  })

  it.each([false, true])('pins delayed delegation receipts to their own utterance (prior acknowledgement %s)', async acknowledged => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const persisted: Array<[string, boolean]> = []
    const spy = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    let accept!: () => void
    const gate = new Promise<void>(resolve => { accept = resolve })
    const admitted: Array<number | undefined> = []
    try {
      await manager.startSession({ sessionId: 'pinned' }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask: async input => { admitted.push(input.modelTurn); await gate; return { ok: true, delivery: 'started' } }, cancelTask: vi.fn() },
        onEvent: event => events.push(event),
        persistTurn: async turn => { persisted.push([turn.userText, !!turn.liveVoiceCallTurn?.delegated]); return true },
      })
      const { serverSendJson: send } = ws.sockets[0]!
      for (const id of ['a', 'b']) {
        send({ type: 'input_audio_buffer.speech_started', item_id: id })
        send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: id })
        send({ type: 'response.created', response: { id } })
        if (acknowledged || id === 'b') send({ type: 'response.output_audio_transcript.done', item_id: 'answer-' + id, transcript: 'ok' })
        if (id === 'a') send({ type: 'response.function_call_arguments.done', name: 'delegate_to_session_agent',
          response_id: id, call_id: 'task-a', arguments: JSON.stringify({ request: '打开网页' }) })
        send({ type: 'response.done', response: { id } })
      }
      accept()
      await vi.waitFor(() => expect(events.some(e => e.type === 'tool_call' && e.status === 'completed')).toBe(true))
      const diagnostics = spy.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 }))
      expect(diagnostics.find(row => row?.voiceStage === 'accepted')).toMatchObject({ modelTurn: 0, voiceDelegated: true })
      expect(diagnostics.filter(row => row?.voiceStage === 'assistant_caption')).toHaveLength(acknowledged ? 2 : 1)
      expect(diagnostics.some(row => row?.modelTurn === 0 && row.voiceDelegated === false)).toBe(false)
      expect(events.filter(e => e.type === 'turn_sealed')).toHaveLength(2)
      expect(admitted).toEqual([0])
    } finally { accept(); await manager.shutdownAll(); spy.mockRestore() }
    expect(persisted).toEqual([['a', true], ['b', false]])
  })

  it('keeps narration separate from step telemetry and retires it across dispatch boundaries', () => {
    const tasks = new LiveTaskHandoff('call')
    const progress = { kind: 'progress', status: 'working', summary: 'partial', triggerVoiceResponse: true } as const
    tasks.observe({ ...progress, kind: 'approval', status: 'waiting_approval', summary: 'approval requested' })
    expect(tasks.currentBrief()).toBeUndefined()
    tasks.observe(progress)
    tasks.observe({ ...progress, summary: 'busy', triggerVoiceResponse: false })
    expect(tasks.currentBrief()).toEqual({ kind: 'progress', summary: 'partial' })
    expect(tasks.observe({ ...progress, callId: 'retired' })).toBe(false)
    expect(tasks.snapshot()[0]).toContain('partial')
    tasks.observe({ ...progress, kind: 'incomplete', summary: '' })
    expect(tasks.currentBrief()).toBeUndefined()
    tasks.observe(progress)
    tasks.observe({ ...progress, kind: 'completed', status: 'completed', summary: 'verified' })
    expect(tasks.currentBrief()).toEqual({ kind: 'completed', summary: 'verified' })
    expect(tasks.snapshot()[0]).not.toContain('partial')
  })

  it('keeps task handoff scoped to the call, retires superseded details and indexes oversized evidence', () => {
    const context = new LiveTaskHandoff('one')
    const read = () => context.snapshot().join('\n')
    expect(context.snapshot('idle')).toEqual([])
    expect(context.snapshot('working')[0]).toContain('working')
    context.accepted('never started', { ok: false })
    expect(read()).toBe('')
    context.accepted('find page', { ok: true, delivery: 'started' })
    expect(read()).toContain('find page')
    const update = { callId: 'one', kind: 'completed', status: 'completed', triggerVoiceResponse: false, summary: 'found page' } as const
    context.observe({ ...update, reference: { callId: 'one', text: '资料'.repeat(6000) } })
    expect(read()).toContain('found page')
    expect(read()).toContain('recall_session_history')
    expect(read()).not.toContain('资料')
    context.observe({ ...update, kind: 'incomplete', status: 'working', summary: '' })
    expect(JSON.parse(context.snapshot()[0]!.split('\n')[1]!).active).toEqual({ status: 'working' })
    context.observe({ ...update, kind: 'progress', status: 'working', summary: 'first step' })
    context.observe({ ...update, kind: 'progress', status: 'working', summary: 'second step' })
    context.observe({ ...update, kind: 'question', status: 'waiting_question', summary: 'pending question' })
    expect(read()).toContain('second step')
    expect(read()).toContain('pending question')
    expect(read()).not.toContain('first step')
    context.observe({ ...update, kind: 'cancelled', status: 'idle', summary: '' })
    expect(read()).toContain('cancelled')
    expect(read()).not.toMatch(/pending question|found page/)
    context.observe({ ...update, kind: 'failed', status: 'failed', summary: 'could not open' })
    expect(read()).toContain('could not open')
    context.observe({ ...update, callId: 'two' })
    expect(read()).not.toContain('found page')
    expect(new LiveTaskHandoff('two').snapshot()).toEqual([])
  })

  it('tracks queued and steered requests separately, including delayed admissions, progress and terminal events', () => {
    const context = new LiveTaskHandoff('one')
    const state = () => JSON.parse(context.snapshot()[0]!.split('\n')[1]!)
    const work = { callId: 'one', kind: 'incomplete', status: 'working', summary: '', triggerVoiceResponse: false } as const
    context.accepted('open page', { ok: true, delivery: 'started', requestId: 'A' })
    context.observe({ ...work, requestId: 'A' })
    context.accepted('next page', { ok: true, delivery: 'queued', requestId: 'B' })
    context.accepted('use another tab', { ok: true, delivery: 'steered', requestId: 'C' })
    context.observe({ ...work, kind: 'progress', summary: 'opening' })
    expect(state()).toMatchObject({
      active: { requestId: 'A', request: 'open page', followup: 'use another tab', progress: 'opening' },
      queued: [{ requestId: 'B', request: 'next page' }],
    })
    const done = { ...work, requestId: 'A', status: 'completed', kind: 'completed', summary: 'page opened' } as const
    context.observe(done)
    expect(state().active).toBeUndefined()
    expect(state().lastResult).toMatchObject({ requestId: 'A', request: 'open page', detail: 'page opened' })
    expect(state().queued[0].requestId).toBe('B')
    context.observe({ ...work, requestId: 'B' })
    context.observe({ ...work, requestId: 'B', kind: 'question', status: 'waiting_question', summary: 'which one?' })
    context.accepted('next page', { ok: true, delivery: 'queued', requestId: 'B' })
    expect(context.observe(done)).toBe(false)
    expect(context.observe({ ...done, requestId: 'past' })).toBe(false)
    expect(state().active).toEqual({ requestId: 'B', request: 'next page', status: 'waiting_question', detail: 'which one?' })
    expect(state().queued).toEqual([])
    context.observe({ ...work, requestId: 'B', kind: 'cancelled', status: 'idle' })
    context.accepted('late duplicate', { ok: true, delivery: 'started', requestId: 'B' })
    expect(state().status).toBe('cancelled')
    expect(state().active).toBeUndefined()
  })

  it('reads long task evidence only by a matching local key and pages without losing Unicode text', () => {
    const tasks = new LiveTaskHandoff('a')
    const text = 'x'.repeat(4095) + '🌍' + '长文'.repeat(7000) + 'RESULT_END'
    const reportedAt = Date.now() - 2000, lastObservationAt = reportedAt - 5000
    tasks.observe({ callId: 'a', requestId: 'r1', kind: 'completed', status: 'completed', triggerVoiceResponse: false,
      summary: 'finished', reference: { callId: 'a', text }, reportedAt, lastObservationAt })
    expect(tasks.snapshot()[0]).toContain('taskId="r1"')
    expect(tasks.snapshot().join('')).not.toContain('RESULT_END')
    let offset = 0, result = ''
    for (;;) {
      const page = tasks.recall({ taskId: 'r1', offset })
      if (!('excerpts' in page)) throw new Error(page.error)
      expect(page).toMatchObject({ reportedAt, lastObservationAt })
      result += page.excerpts[0]!.text
      if (page.nextOffset === undefined) break
      expect(page.nextOffset).toBeGreaterThan(offset)
      offset = page.nextOffset
    }
    expect(result).toBe(text)
    expect(tasks.recall({ taskId: 'r1', query: 'RESULT_END' })).toMatchObject({ ok: true, excerpts: [{ text: expect.stringContaining('RESULT_END') }] })
    expect(tasks.recall({ taskId: 'other' }).ok).toBe(false)
    expect(tasks.recall({ taskId: 'r1', offset: -1 }).ok).toBe(false)
    expect(tasks.recall({ taskId: 'r1', callId: 'b' }).ok).toBe(false)
    expect(new LiveTaskHandoff('b').recall({ taskId: 'r1' }).ok).toBe(false)
  })

  it('records admissions and rejected attempts without voice text or raw identifiers', async () => {
    const spy = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const dispatch = traceVoiceTool(vi.fn()
        .mockResolvedValueOnce({ ok: true, delivery: 'steered', requestId: 'private-request' })
        .mockResolvedValueOnce({ ok: false, error: 'private-error' }))
      for (let i = 0; i < 2; i++) await dispatch('delegate_to_session_agent', { request: 'private-text' },
        { callId: 'private-call', sessionId: 'private-session' })
      const receipts = spy.mock.calls.map(([value]) => projectDiagnostic({ ...value, time: 1 }))
      expect(receipts.map(item => item?.voiceStage)).toEqual(['requested', 'accepted', 'requested', 'rejected'])
      expect(receipts[1]?.voiceDelivery).toBe('steered')
      expect(JSON.stringify(receipts)).not.toContain('private-')
    } finally { spy.mockRestore() }
  })

  it('coalesces recent distinct steps and retires timers and duplicate history with their task or call', async () => {
    vi.useFakeTimers()
    const perception = new LivePerceptionCoordinator()
    const progress = perception.progress = vi.fn()
    const sessionId = 'owner'
    const { callId } = await perception.start({ sessionId, rootSessionId: sessionId, actorLabel: sessionId, actorKind: 'chat' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const step = (stepTitle: string) => perception.reportExecutionProgress(sessionId, {
      kind: 'step', toolName: 'act', targetTitle: '窗口', stepTitle,
    })
    try {
      perception.reportExecutionProgress('other', { kind: 'phase_narration', summary: '其他会话' })
      for (const title of ['旧步骤', '打开', '切换', '切换', '确认']) step(title)
      vi.advanceTimersByTime(2_499)
      expect(progress).not.toHaveBeenCalled()
      perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '我先核对一下' })
      expect(progress).toHaveBeenCalledExactlyOnceWith(callId, {
        kind: 'progress', status: 'working', triggerVoiceResponse: true, summary: '我先核对一下',
      })
      vi.advanceTimersByTime(1)
      expect(progress).toHaveBeenLastCalledWith(callId, {
        kind: 'progress', status: 'working', triggerVoiceResponse: false, summary: '[执行进展] 窗口：打开 → 切换 → 确认',
      })
      for (const title of ['打开', '切换', '确认']) step(title)
      vi.advanceTimersByTime(2_500)
      expect(progress).toHaveBeenCalledTimes(2)
      for (const status of ['completed', 'failed', 'cancelled'] as const) {
        progress.mockClear()
        const oldTask = perception.bindExecutionProgress(sessionId)!
        step('未发送')
        perception.event({ type: 'delegation_status', sessionId, callId: callId!, status })
        oldTask({ kind: 'step', toolName: 'act', result: '迟到的失败' })
        oldTask({ kind: 'phase_narration', summary: '迟到的意图' })
        vi.advanceTimersByTime(2_500)
        expect(progress).not.toHaveBeenCalled()
        for (const title of ['打开', '切换', '确认']) step(title)
        vi.advanceTimersByTime(2_500)
        expect(progress).toHaveBeenCalledOnce()
      }
      step('取消')
      perception.revoke(sessionId, callId)
      expect(vi.getTimerCount()).toBe(0)
      step('挂断')
      expect(vi.getTimerCount()).toBe(1)
      perception.end(callId!)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      perception.end(callId!)
      vi.useRealTimers()
    }
  })

  it('packs each distinct finding once, preserving whole and oversized quotes within the RTC budget', () => {
    const facts = new Map(['第一条', '第二条', '🌱'.repeat(87), '"新结论"'.repeat(170)].map(text => [text, { reportedAt: Date.now() }]))
    const parts = [...liveFindingBriefs(facts)]
    expect(parts[0]).toContain('第一条')
    expect(parts[0]).toContain('第二条')
    expect(parts.every(s => Buffer.byteLength(s) <= 500)).toBe(true)
    expect(parts.filter(s => s.includes('🌱'))).toHaveLength(1)
    expect(parts.slice(2).map(s => JSON.parse(s.slice(s.indexOf('"')))).join('')).toBe('"新结论"'.repeat(170))
  })

  it('keeps WebRTC progress on the active delegation, respects speech and never delays urgent updates', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const sessionId = 'rtc-progress'
    const started = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn: async () => true,
      onEvent: event => events.push(event), fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const narrate = (type?: string) => {
      const count = events.length
      perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '我去看下一页' })
      if (!type) {
        expect(events).toHaveLength(count)
        return
      }
      expect(events.at(-1)).toMatchObject({ type: 'rtc_command', command: { type, delegation_id: 'ongoing' } })
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await send({ type: 'session.started' })
      await send({ type: 'session.delegation.created', delegation: { id: 'explicit',
        arguments: { request: '继续往下走', delivery: 1 } } })
      expect(delegateTask.mock.calls.at(-1)?.[0]).not.toHaveProperty('delivery')
      await send({ type: 'session.delegation.created', delegation: { id: 'ongoing', request: '按计划进行', continuous: true } })
      expect(delegateTask.mock.calls.at(-1)?.[0]).not.toHaveProperty('continuous')
      delegateTask.mockResolvedValueOnce({ ok: true, delivery: 'queued', requestId: 'later' })
      await send({ type: 'session.delegation.created', delegation: { id: 'later-id', request: '稍后处理', delivery: 'queue' } })
      narrate('session.thinking.append')
      expect(events.at(-1)).toMatchObject({ command: { content: expect.stringContaining('kind=progress') } })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        narrate()
        const before = events.length
        const finding = (summary: string) => perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary })
        finding('旧发现')
        await send({ type: 'session.output_transcript.delta', delta: '上一句' })
        vi.advanceTimersByTime(1500)
        finding('当前发现')
        vi.advanceTimersByTime(1500)
        await send({ type: 'session.output_transcript.delta', delta: '还没说完' })
        vi.advanceTimersByTime(2499)
        expect(events.slice(before).filter(e => e.type === 'rtc_command')).toEqual([])
        vi.advanceTimersByTime(1)
        expect(events.slice(before).filter(e => e.type === 'rtc_command')).toMatchObject([
          { command: { type: 'session.thinking.append', content: expect.stringContaining('当前发现') } },
        ])
        expect(JSON.stringify(events.slice(before))).not.toContain('旧发现')
        finding('普通更新')
        const offset = events.length
        const retain = (summary: string) => perception.reportExecutionProgress(sessionId,
          { kind: 'phase_narration', priority: 'finding', summary })
        retain('第一条')
        retain('第一条')
        retain('第二条')
        perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', priority: 'alert', summary: '异常' })
        const appended = () => events.slice(offset).flatMap(e => e.type === 'rtc_command' ? [e.command] : [])
        expect(appended()).toMatchObject([{ type: 'session.thinking.append', delegation_id: 'ongoing', content: expect.stringContaining('[Main task alert]') }])
        await Promise.resolve()
        expect(appended()).toHaveLength(2)
        const batch = JSON.stringify(appended()[1])
        expect(batch.match(/第一条/gu)).toHaveLength(1)
        expect(batch).toContain('第二条')
        expect(batch).not.toContain('普通更新')
        retain('连续解说期间')
        await Promise.resolve()
        expect(appended()).toHaveLength(3)
        expect(JSON.stringify(appended()[2])).toContain('连续解说期间')
        retain('已撤回的候选')
        finding('即将过期')
        manager.pushSessionUpdate(sessionId, { kind: 'approval', status: 'waiting_approval', summary: '待审', triggerVoiceResponse: true })
        vi.advanceTimersByTime(3000)
        await Promise.resolve()
        expect(JSON.stringify(events.slice(before))).not.toContain('已撤回的候选')
        expect(JSON.stringify(events.slice(before))).not.toContain('即将过期')
      } finally { vi.useRealTimers() }
      clock.mockReturnValue(109_000)
      await send({ type: 'session.output_transcript.delta', delta: '好的' })
      narrate()
      await send({ type: 'session.output_audio.done' })
      clock.mockReturnValue(116_999)
      narrate()
      clock.mockReturnValue(117_001)
      narrate('session.thinking.append')
      await send({ type: 'session.output_transcript.delta', delta: '这里是第一项。' })
      clock.mockReturnValue(124_999)
      narrate()
      clock.mockReturnValue(125_100)
      narrate('session.thinking.append')
      await send({ type: 'session.output_audio.started' })
      await send({ type: 'session.output_transcript.delta', delta: '还在讲话。' })
      clock.mockReturnValue(133_200)
      narrate()
      await send({ type: 'session.output_audio.done' })
      clock.mockReturnValue(142_000)
      await send({ type: 'session.input_transcript.delta', delta: '等等' })
      narrate()
      await send({ type: 'session.output_transcript.delta', delta: '我在听' })
      await send({ type: 'response.done' })
      clock.mockReturnValue(151_000)
      narrate('session.thinking.append')
      expect(events).toContainEqual(expect.objectContaining({ type: 'turn_sealed', userText: '等等', assistantText: '我在听' }))
      clock.mockReturnValue(160_000)
      await send({ type: 'input_audio_buffer.speech_started' })
      narrate()
      await send({ type: 'session.output_audio.started' })
      await send({ type: 'session.output_transcript.delta', delta: '上一句的尾音' })
      await send({ type: 'session.output_audio.done' })
      clock.mockReturnValue(169_000)
      narrate()
      await send({ type: 'input_audio_buffer.speech_stopped' })
      narrate('session.thinking.append')
      for (const [kind, status] of [['approval', 'waiting_approval'], ['question', 'waiting_question'], ['completed', 'completed']] as const) {
        manager.pushSessionUpdate(sessionId, { kind, status, summary: '紧急更新', triggerVoiceResponse: true })
        expect(events.at(-1)).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'ongoing' } })
      }
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '步骤', triggerVoiceResponse: false })
      expect(events.at(-1)).toMatchObject({ command: { type: 'session.thinking.append', delegation_id: null } })
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', requestId: 'later', summary: '后续结果', triggerVoiceResponse: true })
      expect(events.at(-1)).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'later-id' } })
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps compaction silent and ignores completion of superseded or cancelled attempts', async () => {
    const live = new LivePerceptionCoordinator()
    const sessionId = 'compacting'
    const { callId } = await live.start({ sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const progress = live.progress = vi.fn()
    try {
      expect(live.startCompaction('other')).toBeUndefined()
      const old = live.startCompaction(sessionId)!
      const done = live.startCompaction(sessionId)!
      old(false)
      expect(live.snapshot().phase).toBe('compacting')
      live.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '过时的进度' })
      done(true)
      expect(progress).toHaveBeenCalledTimes(3)
      expect(progress).toHaveBeenLastCalledWith(callId, expect.objectContaining({ triggerVoiceResponse: false,
        summary: expect.stringContaining('压缩已结束') }))
      const cancelled = live.startCompaction(sessionId)!
      live.event({ type: 'delegation_status', callId: callId!, sessionId, status: 'cancelled' })
      cancelled(true)
      expect(live.snapshot().phase).not.toBe('compacting')
      expect(progress).toHaveBeenCalledTimes(4)
    } finally { live.end(callId!) }
  })

  it('distinguishes a retained desktop between tools from observing and sending input', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const state = { ...createIdleComputerUseStatusSnapshot(), status: 'running' as const, sessionId: 's', rootSessionId: 's' }
    for (const activeToolName of ['observe', null, 'act', null, 'inspect_visual', 'window_manage'] as const) {
      live.setDesktop({ ...state, activeToolName })
      const desktop = live.snapshot().desktopControl
      expect(Boolean(desktop?.observing)).toBe(activeToolName === 'observe' || activeToolName === 'inspect_visual')
      expect(Boolean(desktop?.betweenSteps)).toBe(activeToolName === null)
    }
  })

  it('routes a spoken handoff and resume to the bound desktop without cancelling the task or call', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'handoff'
    const delegateTask = vi.fn(), cancelTask = vi.fn()
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask }, persistTurn: async () => true,
    })
    const desktop = { ...createIdleComputerUseStatusSnapshot(), sessionId: 'active-child', rootSessionId: sessionId }
    const change = live.controlDesktop = vi.fn(async (_id: string, action: 'pause' | 'resume') => {
      live.setDesktop({ ...desktop, status: action === 'pause' ? 'paused' : 'running' })
      return true
    })
    try {
      live.setDesktop({ ...desktop, status: 'running' })
      expect(await live.handoffDesktop('expired', sessionId, 'pause')).toBe(false)
      expect(await live.handoffDesktop(callId!, 'other', 'pause')).toBe(false)
      const { serverSendJson: receive } = ws.sockets[0]!
      for (const [id, request] of [['pause', '这个验证码我自己来'], ['resume', '好了，你继续吧']] as const) {
        if (id === 'resume') {
          for (const [index, transcript] of ['继续说刚才的故事', '继续', '不要恢复桌面操作', '我自己来'].entries()) {
            receive({ type: 'input_audio_buffer.speech_started' })
            receive({ type: 'input_audio_buffer.speech_stopped' })
            receive({ type: 'conversation.item.input_audio_transcription.completed', transcript })
            receive({ type: 'response.created', response: { id: 'mismatch-' + index } })
            receive({ type: 'response.function_call_arguments.done', call_id: 'wrong-' + index, name: 'delegate_to_session_agent',
              arguments: JSON.stringify({ request: '继续' }) })
            receive({ type: 'response.done' })
            expect(live.snapshot().desktopControl?.status).toBe('paused')
          }
          expect(change).toHaveBeenCalledOnce()
        }
        receive({ type: 'input_audio_buffer.speech_started' })
        receive({ type: 'input_audio_buffer.speech_stopped' })
        receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: request })
        receive({ type: 'response.created', response: { id } })
        receive({ type: 'response.function_call_arguments.done', call_id: id, name: 'delegate_to_session_agent',
          arguments: JSON.stringify({ request }) })
        await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(desktop.sessionId, id))
        expect(live.snapshot().desktopControl?.status).toBe(id === 'pause' ? 'paused' : 'running')
        receive({ type: 'response.done' })
      }
      expect(change).toHaveBeenCalledTimes(2)
      const hear = (item: string, words: string) => receive({
        type: 'conversation.item.input_audio_transcription.completed', item_id: item, transcript: words,
      })
      receive({ type: 'input_audio_buffer.speech_started', item_id: 'new' })
      receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'new', delta: '我自己来' })
      hear('older', '我自己来')
      expect(change).toHaveBeenCalledTimes(2)
      receive({ type: 'input_audio_buffer.speech_stopped' })
      hear('new', '我自己来。')
      expect(change).toHaveBeenCalledTimes(3)
      expect(live.snapshot().phase).toBe('paused')
      receive({ type: 'response.created', response: { id: 'after-pause' } })
      receive({ type: 'response.function_call_arguments.done', call_id: 'duplicate', name: 'cancel_session_task', arguments: '{}' })
      receive({ type: 'response.done' })
      receive({ type: 'input_audio_buffer.speech_started', item_id: 'resume' })
      receive({ type: 'input_audio_buffer.speech_stopped' })
      hear('resume', '好了，你继续吧。')
      expect(change).toHaveBeenCalledTimes(4)
      expect(live.snapshot().desktopControl?.status).toBe('running')
      expect(delegateTask).not.toHaveBeenCalled()
      expect(cancelTask).not.toHaveBeenCalled()
      expect(live.snapshot().call?.callId).toBe(callId)
    } finally { await manager.shutdownAll() }
  })

  it('refuses control of another child or root and invalidates mixed audio even after sharing stops', async () => {
    const { createIdleComputerUseStatusSnapshot } = await import('@shared/computer-use/computerUseState')
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'speech-owner'
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn() }, persistTurn: async () => true,
    })
    const change = live.controlDesktop = vi.fn(async () => true)
    const video = live.controlVideo = vi.fn(() => '请确认。')
    const { serverSendJson: receive } = ws.sockets[0]!
    const paused = { ...createIdleComputerUseStatusSnapshot(), status: 'paused' as const, sessionId }
    try {
      live.setDesktop({ ...paused, rootSessionId: 'another' })
      expect(await live.handoffDesktop(callId!, sessionId, 'resume')).toBe(false)
      live.setDesktop({ ...paused, rootSessionId: sessionId })
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      for (const [id, words] of [['resume', '好了，你继续吧'], ['share', '打开屏幕共享'], ['corrected', '好了，你继续吧'],
        ['changed-holder', '好了，你继续吧']] as const) {
        expect(live.setShareAudio(callId!, id === 'resume' || id === 'share')).toBe(true)
        receive({ type: 'input_audio_buffer.speech_started', item_id: id })
        if (id === 'changed-holder') live.setDesktop({ ...paused, rootSessionId: sessionId, sessionId: 'new-child' })
        expect(live.setShareAudio(callId!, false)).toBe(true)
        const final = { type: 'conversation.item.input_audio_transcription.completed', item_id: id }
        if (id === 'corrected') receive({ ...final, transcript: '等一下' })
        receive({ ...final, transcript: words })
        receive({ type: 'response.created', response: { id } })
        receive({ type: 'response.function_call_arguments.done', call_id: id,
          name: id === 'share' ? 'control_live_video' : 'delegate_to_session_agent',
          arguments: JSON.stringify(id === 'share' ? { action: 'share_screen' } : { request: words }) })
        receive({ type: 'response.done' })
      }
      expect(video).toHaveBeenCalledWith(callId, { action: 'share_screen' }, false)
      expect(change).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
    const child = { sessionId: 'child', rootSessionId: sessionId, actorLabel: 'helper', actorKind: 'chat' as const }
    const next = await live.start(child, false, async id => ({ ok: true, callId: id }), async () => true)
    live.setDesktop({ ...paused, rootSessionId: sessionId, sessionId: 'sibling' })
    expect(await live.handoffDesktop(next.callId!, 'child', 'resume')).toBe(false)
    live.end(next.callId!)
  })

  it('writes Realtime progress immediately without queueing speech during VAD, generation, cooldown or focus', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'ws-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const allowPhaseNarration = vi.fn(() => true)
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), allowPhaseNarration }, persistTurn: async () => true,
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const requests = () => sent.filter(item => item.type === 'response.create').length
    const narrate = (speak: boolean) => {
      const start = sent.length
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '核对内容', triggerVoiceResponse: true })
      expect(sent[start]).toMatchObject({ type: 'conversation.item.create', item: { content: [{
        text: speak ? expect.stringContaining('kind=progress') : '核对内容',
      }] } })
      expect(sent).toHaveLength(start + (speak ? 2 : 1))
      if (speak) expect(sent.at(-1)?.type).toBe('response.create')
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      expect(sent[0]).toMatchObject({ session: { tools: expect.arrayContaining([expect.objectContaining({
        name: 'delegate_to_session_agent', parameters: expect.objectContaining({
          properties: expect.objectContaining({ delivery: expect.objectContaining({ type: 'string', enum: ['steer', 'queue'] }) }), required: ['request'],
        }),
      })]) } })
      receive({ type: 'input_audio_buffer.speech_started' })
      narrate(false)
      receive({ type: 'input_audio_buffer.speech_stopped' })
      narrate(false)
      receive({ type: 'response.created', response: { id: 'user' } })
      receive({ type: 'response.function_call_arguments.done', call_id: 'go', name: 'delegate_to_session_agent',
        arguments: JSON.stringify({ request: '打开屏幕共享', delivery: 'queue' }) })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ callId, request: '打开屏幕共享', delivery: 'queue' }))
      receive({ type: 'response.output_audio.delta', delta: 'AQI=' })
      narrate(false)
      receive({ type: 'response.done' })
      expect(requests()).toBe(0)
      clock.mockReturnValue(107_999)
      narrate(false)
      clock.mockReturnValue(108_001)
      allowPhaseNarration.mockReturnValue(false)
      narrate(false)
      allowPhaseNarration.mockReturnValue(true)
      narrate(true)
      clock.mockReturnValue(117_000)
      narrate(false)
      receive({ type: 'response.created', response: { id: 'phase' } })
      receive({ type: 'response.output_audio_transcript.done', transcript: '我来核对' })
      receive({ type: 'response.done' })
      expect(requests()).toBe(1)
      narrate(false)
      clock.mockReturnValue(126_000)
      narrate(true)
      receive({ type: 'error', error: { code: 'conversation_already_has_active_response' } })
      receive({ type: 'response.done' })
      expect(requests()).toBe(2)
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '完成', triggerVoiceResponse: true })
      expect(requests()).toBe(3)
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps a delayed Gemini tool receipt on its originating turn and declines mixed audio screen grants', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    let accept!: () => void
    const gate = new Promise<void>(resolve => { accept = resolve })
    const saved: Array<[string, boolean]> = []
    const { callId } = await manager.startSession({ sessionId: 'gemini-receipt' }, {
      sessionAgentBridge: { delegateTask: async () => { await gate; return { ok: true, delivery: 'started' } }, cancelTask: vi.fn() },
      configSnapshot: createGoogleLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      persistTurn: async turn => { saved.push([turn.userText, !!turn.liveVoiceCallTurn?.delegated]); return true },
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const video = live.controlVideo = vi.fn(() => '请确认。')
    try {
      live.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      live.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      expect(live.setShareAudio(callId!, true)).toBe(true)
      receive({ serverContent: { inputTranscription: { text: '打开屏幕共享' } } })
      expect(live.setShareAudio(callId!, false)).toBe(true)
      receive({ toolCall: { functionCalls: [{ id: 'share', name: 'control_live_video', args: { action: 'share_screen' } }] } })
      expect(video).toHaveBeenCalledWith(callId, { action: 'share_screen' }, false)
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { inputTranscription: { text: 'a' } } })
      receive({ toolCall: { functionCalls: [{ id: 'task-a', name: 'delegate_to_session_agent', args: { request: '打开网页' } }] } })
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { inputTranscription: { text: 'b' } } })
      accept()
      await vi.waitFor(() => expect(sent.filter(row => row.toolResponse)).toHaveLength(2))
      receive({ serverContent: { turnComplete: true } })
    } finally { accept(); await manager.shutdownAll() }
    expect(saved).toEqual([['打开屏幕共享', false], ['a', true], ['b', false]])
  })

  it('keeps Gemini busy progress incomplete and speaks fresh intentions only when idle', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'google-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'queued' })
    await manager.startSession({ sessionId }, {
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      configSnapshot: createGoogleLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      persistTurn: async () => true,
    })
    const { sent, serverSendJson: receive } = ws.sockets[0]!
    const narrate = (turnComplete: boolean) => {
      manager.pushSessionUpdate(sessionId, { kind: 'progress', status: 'working', summary: '打开目录', triggerVoiceResponse: true })
      expect(sent.at(-1)).toMatchObject({ clientContent: { turnComplete, turns: [{ parts: [{
        text: turnComplete ? expect.stringContaining('kind=progress') : '打开目录',
      }] }] } })
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    try {
      receive({ serverContent: { interimInputTranscription: { text: '我想' } } })
      narrate(false)
      receive({ serverContent: { turnComplete: true } })
      receive({ serverContent: { interactionStatus: 'IN_PROGRESS' } })
      narrate(false)
      receive({ serverContent: { interactionStatus: 'IDLE' } })
      receive({ serverContent: { outputTranscription: { text: '好的' } } })
      narrate(false)
      receive({ serverContent: { turnComplete: true } })
      expect(sent.filter(packet => packet.clientContent)).toHaveLength(3)
      narrate(false)
      clock.mockReturnValue(108_001)
      narrate(true)
      narrate(false)
      manager.pushSessionUpdate(sessionId, { kind: 'question', status: 'waiting_question', summary: '选哪个', triggerVoiceResponse: true })
      expect(sent.at(-1)).toMatchObject({ clientContent: { turnComplete: true } })
      expect(JSON.stringify(sent.at(-1))).not.toContain('打开目录')
      expect(JSON.stringify(sent[0])).toContain('"enum":["steer","queue"]')
      receive({ toolCall: { functionCalls: [{ id: 'queued', name: 'delegate_to_session_agent',
        args: { request: '后续任务', delivery: 'queue' } }] } })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request: '后续任务', delivery: 'queue' }))
      receive({ toolCall: { functionCalls: [{ id: 'unenumerated', name: 'delegate_to_session_agent',
        args: { request: '按顺序点击数字', delivery: 'conversation' } }] } })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.not.objectContaining({ delivery: expect.anything() }))
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '按顺序点击数字' }))
    } finally { clock.mockRestore(); await manager.shutdownAll() }
  })

  it('keeps Muse CLIENT delegation pending through silent steps, narration and approval', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.authorization) queueMicrotask(() => socket.serverSendJson({ type: 'session.created', message: {} }))
    })
    const sessionId = 'muse-progress'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const { callId } = await manager.startSession({ sessionId }, {
      configSnapshot: { activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture' } }, voiceSettings: { live: { execution: 'meta_muse' } } },
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
    })
    const { sent, serverSendJson } = ws.sockets[0]!
    const receive = (type: string, message = {}) => serverSendJson({ type, message })
    const narrate = () => perception.reportExecutionProgress(sessionId, { kind: 'phase_narration', summary: '继续探索' })
    const requests = () => sent.filter(packet => packet.type === 'response.create').length
    vi.useFakeTimers()
    try {
      expect(perception.snapshot().call?.callId).toBe(callId)
      receive('input_audio_buffer.speech_started')
      narrate()
      receive('conversation.item.input_audio_transcription.completed', { transcript: 'keep going' })
      receive('response.created')
      receive('conversation.delegation.created', { delegation_id: 'task' })
      expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ callId, request: 'keep going' }))
      expect(JSON.stringify(sent[0])).toContain('queue')
      receive('conversation.delegation.created', { delegation_id: 'follow', arguments: { request: '补充说明', delivery: 'steer' } })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '补充说明', delivery: 'steer' }))
      let admit!: () => void
      delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        admit = () => resolve({ ok: true, delivery: 'queued', requestId: 'after' })
      }))
      receive('conversation.delegation.created', { delegation_id: 'next', arguments: '{"request":"之后汇总","delivery":"queue"}' })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '之后汇总', delivery: 'queue' }))
      narrate()
      receive('response.done')
      narrate()
      for (const stepTitle of ['打开', '打开', '检查']) perception.reportExecutionProgress(sessionId, { kind: 'step', toolName: 'act', stepTitle })
      await vi.advanceTimersByTimeAsync(2_500)
      expect(sent.at(-1)).toMatchObject({ message: { item: { type: 'instruction', content: [{ text: '[执行进展] 打开 → 检查' }] } } })
      expect(requests()).toBe(0)
      await vi.advanceTimersByTimeAsync(5_501)
      narrate()
      expect(sent.at(-2)).toMatchObject({ message: { item: { type: 'instruction', content: [{ text: expect.stringContaining('kind=progress') }] } } })
      narrate()
      expect(requests()).toBe(1)
      manager.pushSessionUpdate(sessionId, { kind: 'approval', status: 'waiting_approval', summary: '审批', triggerVoiceResponse: true })
      expect(requests()).toBe(2)
      expect(JSON.stringify(sent)).not.toContain('delegation_output')
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '已完成', triggerVoiceResponse: true })
      expect(sent.at(-3)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'task' } } })
      expect(sent.at(-2)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'follow' } } })
      expect(requests()).toBe(3)
      expect(JSON.stringify(sent)).not.toContain('"delegation_id":"next"')
      admit()
      await vi.advanceTimersByTimeAsync(0)
      manager.pushSessionUpdate(sessionId, { kind: 'completed', status: 'completed', summary: '已汇总', requestId: 'after', triggerVoiceResponse: true })
      expect(sent.at(-2)).toMatchObject({ message: { item: { role: 'delegation_output', delegation_id: 'next' } } })
    } finally { vi.useRealTimers(); await manager.shutdownAll() }
  })

  it('keeps standalone conversational feedback local without consuming investigation requests or quoted instructions', async () => {
    const { liveConversationCue } = await import('./live-call-intent')
    const feedback = '我发现，为什么老感觉有时候会抢我的话'
    expect(liveConversationCue(feedback)).toBe('feedback')
    expect(liveConversationCue('你还在吗？')).toBe('check')
    expect(liveConversationCue('请等一下，我还没说完，先暂停任务')).toBeUndefined()
    expect(liveConversationCue(feedback, 'waiting_question')).toBeUndefined()
    expect(liveConversationCue('你还在吗', 'waiting_approval')).toBeUndefined()
    for (const text of ['为什么你老是抢话？帮我查一下日志', '打开文件看看是不是我提示词写的有问题',
      '发消息问他你还在吗', '“你为什么一直打断我”', '请查一下为什么老是打断我', '你还在吗，然后打开浏览器']) {
      expect(liveConversationCue(text), text).toBeUndefined()
    }
  })

  it('routes parameterless client events locally and keeps compound business requests actionable', async () => {
    const { localVideoIntent, localCallIntent, desktopHandoffIntent } = await import('./live-call-intent')
    for (const words of ['等一下，我来', '我自己来', '这个验证码我自己来']) expect(desktopHandoffIntent(words)).toBe('pause')
    for (const words of ['不要继续', '你继续吗？', '我自己来，然后打开网页', '他说“你继续”', '我自己来？']) {
      expect(desktopHandoffIntent(words)).toBeUndefined()
    }
    expect(localCallIntent('别做了')).toBe('cancel')
    expect(localCallIntent('终止任务')).toBe('cancel')
    for (const text of ['这次测试差不多结束了，辛苦你把这个电话挂掉吧', '没别的事了，把电话挂了吧',
      '帮我挂断', '先这样，拜拜', '再见', '拜拜，你直接挂断就好。']) {
      expect(localCallIntent(text), text).toBe('hangup')
    }
    expect(localCallIntent('先这样', '好，那先这样，再见')).toBe('hangup')
    for (const text of ['别挂断', '先关掉网页，然后挂断电话', '告诉我怎么挂断', '给他发再见', '别把画面声音关掉',
      '那先别挂吧，我再修复一下', '等一下再挂吧', '先挂一下吧，你帮我修复这个问题', '先挂吧，然后发个消息', '他说“先挂吧”', '“先挂断”', '先挂一下吧？']) {
      expect(localCallIntent(text)).toBeUndefined()
    }
    expect(localCallIntent('好的', '', 'waiting_approval')).toBeUndefined()
    expect(localCallIntent('嗯', '', 'waiting_question')).toBeUndefined()
    for (const phrase of ['这个屏幕画面怎么样', '打开游戏画面设置', '别开启屏幕共享', '先打开文件再共享屏幕', '我屏幕共享开着吗？']) {
      expect(localVideoIntent(phrase), phrase).toBeUndefined()
    }
    expect(localVideoIntent('帮我把屏幕共享打开')).toEqual({ action: 'share_screen' })
    expect(localVideoIntent('开一下屏幕共享')).toEqual({ action: 'share_screen' })
    expect(localVideoIntent('开启屏幕共享，帮我看一下这个界面')).toBeUndefined()
    expect(localVideoIntent('打开屏幕共享看我玩游戏')).toBeUndefined()
    expect(localVideoIntent('把摄像头开一下')).toEqual({ action: 'share_camera' })
    expect(localVideoIntent('关一下屏幕共享')).toEqual({ action: 'stop' })
    expect(localVideoIntent('把屏幕共享关了')).toEqual({ action: 'stop' })
    expect(localVideoIntent('切换到编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    expect(localVideoIntent('共享一下编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    expect(localVideoIntent('把画面切到编辑器窗口')).toEqual({ action: 'share_window', query: '编辑器' })
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const { callId } = await manager.startSession({ sessionId: 'local' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask, readStartupContext: () => '' },
      onEvent: event => events.push(event), persistTurn: async () => true,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const speak = async (delta: string) => {
      await send({ type: 'session.input_transcript.delta', delta })
      return send({ type: 'session.delegation.created', delegation: { id: delta, target: 'client' } })
    }
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
      await send({ type: 'session.started' })
      perception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      perception.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
      const video = perception.controlVideo = vi.fn(() => '请在界面确认。')
      expect(perception.setShareAudio(callId!, true)).toBe(true)
      await send({ type: 'session.input_transcript.delta', delta: '开启屏幕共享' })
      expect(perception.setShareAudio(callId!, false)).toBe(true)
      await send({ type: 'session.delegation.created', delegation: { id: 'mixed', target: 'client' } })
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      for (const [words, action] of [['我自己来', 'share_screen'], ['好了，你继续吧', 'share_camera'],
        ['打开屏幕共享', 'share_camera'], ['共享编辑器窗口', 'share_window']] as const) {
        await send({ type: 'session.input_transcript.delta', delta: words })
        await send({ type: 'session.delegation.created', delegation: {
          id: 'wrong-' + words, target: 'control_live_video', action, query: '其他窗口',
        } })
        expect(video).toHaveBeenLastCalledWith(callId, expect.objectContaining({ action }), false)
      }
      expect((await speak('开启屏幕共享')).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
      await send({ type: 'session.input_transcript.delta', delta: '帮我把屏幕共享打开' })
      expect((await send({ type: 'session.delegation.created', delegation: { id: 'top-action', target: 'control_live_video', action: 'share_screen' } })).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
      await send({ type: 'session.input_transcript.delta', delta: '把摄像头开一下' })
      expect((await send({ type: 'session.delegation.created', delegation: { id: 'client-action', target: 'client', arguments: JSON.stringify({ action: 'share_camera' }) } })).command?.type).toBe('session.commentary.append')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_camera' }, true)
      await speak('关闭共享画面')
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'stop' }, true)
      expect((await speak('嗯，好')).command?.type).toBe('session.thinking.append')
      expect((await speak('把画面声音关掉')).command?.type).toBe('session.commentary.append')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(false)
      expect((await speak('打开画面声音')).command?.content).toContain('手动开启')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(perception.setShareAudio(callId!, true)).toBe(true)
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(true)
      await speak('别听游戏背景音了')
      expect(perception.snapshot().call?.shareAudioEnabled).toBe(false)
      await speak('先停一下别点了')
      expect(cancelTask).toHaveBeenCalledOnce()
      expect(delegateTask).not.toHaveBeenCalled()
      await speak('先把浏览器关掉，然后把电话挂了吧')
      expect(delegateTask).toHaveBeenCalledOnce()
      expect(await manager.requestCallHangup('someone-else', callId!)).toBe(false)
      await speak('再见')
      expect(events.at(-1)?.type).toBe('remote_hangup_requested')
      expect(await manager.requestCallHangup('local', callId!)).toBe(true)
      expect(events.filter(event => event.type === 'remote_hangup_requested')).toHaveLength(1)
      expect(delegateTask).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it.each(['那行，那先挂吧', '哦，你先挂一下吧'])(
    'ends a standalone spoken RTC hangup without waiting for a chat task (%s)', async words => {
      const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
      const events: LiveVoiceEventDto[] = []
      const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
      const persistTurn = vi.fn().mockResolvedValue(true)
      const { callId } = await manager.startSession({ sessionId: 'rtc-end' }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, onEvent: e => events.push(e), persistTurn,
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
      const delegate = (id: string, request?: string) => send({ type: 'session.delegation.created', delegation: { id, target: 'client', request } })
      try {
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
        await send({ type: 'session.started' })
        await send({ type: 'input_audio_buffer.speech_started' })
        await send({ type: 'session.input_transcript.delta', delta: '先挂吧' })
        await delegate('early')
        await send({ type: 'session.input_transcript.delta', delta: '这句话是例子，先别挂' })
        await send({ type: 'input_audio_buffer.speech_stopped' })
        await send({ type: 'session.output_transcript.delta', delta: '好，先挂了。' })
        await delegate('wrong', '挂断')
        expect(events.some(e => e.type === 'remote_hangup_requested')).toBe(false)
        expect(delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request: '先挂吧这句话是例子，先别挂' }))
        await send({ type: 'session.input_transcript.delta', delta: words })
        await delegate('end', '转告主会话用户接下来要修复问题')
        await delegate('duplicate')
        expect(events.filter(e => e.type === 'remote_hangup_requested')).toHaveLength(1)
        expect(delegateTask).toHaveBeenCalledOnce()
        await send({ type: 'session.output_transcript.delta', delta: '好的，先挂了。' })
        await manager.stopSession(callId!)
        expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: words, assistantText: '好的，先挂了。' }))
      } finally { await manager.shutdownAll() }
    },
  )

  it('requires matching spoken video intent on Realtime WS, including after autonomous turns', async () => {
    const perception = new LivePerceptionCoordinator()
    const video = perception.controlVideo = vi.fn(() => '正在请求共享画面。')
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager(perception)
    const started = await manager.startSession({ sessionId: 'rt-video' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1' }),
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      persistTurn: async () => true,
    })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    try {
      // Real user microphone turn: control_live_video arrives before async input_audio_transcription.completed.
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-1' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-user',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(1))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-user-1' } })

      // Autonomous task update without user speech must never mint explicit voice auto-start.
      manager.pushSessionUpdate('rt-video', { kind: 'completed', status: 'completed', summary: '后台任务已完成', triggerVoiceResponse: true })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-auto-1' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-auto',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(2))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-auto-1' } })

      // Speech activity alone cannot authorize a different request.
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      socket.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '打开游戏画面设置' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-2' } })
      socket.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc-video-mismatch',
        name: 'control_live_video',
        arguments: JSON.stringify({ action: 'share_screen' }),
      })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(3))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, false)
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-user-2' } })
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started', item_id: 'share' })
      socket.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'share', transcript: '打开屏幕共享' })
      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-user-3' } })
      socket.serverSendJson({ type: 'response.function_call_arguments.done', call_id: 'fc-matched',
        name: 'control_live_video', arguments: JSON.stringify({ action: 'share_screen' }) })
      await vi.waitFor(() => expect(video).toHaveBeenCalledTimes(4))
      expect(video).toHaveBeenLastCalledWith(callId, { action: 'share_screen' }, true)
    } finally {
      await manager.shutdownAll()
    }
  })
})
