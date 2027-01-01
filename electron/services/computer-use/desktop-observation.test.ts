// SPDX-License-Identifier: MPL-2.0
import {
  DEFAULT_HARNESS_CONFIG,
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessModelMessage,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../host/platform-composition', async (original) => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))

import * as browserControlPlugin from '../browser/browser-control-plugin'
import * as configStore from '../config/config-store'
import {
  readNativeAgentTaskProfiles,
  resolveNativeAgentTaskSettings,
} from '../harness/agents/agent-task-session'
import { createHbsHarnessCorePlanningInputTokenEstimator } from '../harness/model-adapters/harness-model-adapter'
import { runtimeCapabilityProgramDataForModel } from '../providers/direct-api/runtime-tool-loop/runtime-capability-model-result-projection'
import * as computerUsePlugin from './computer-use-plugin'
import { parseCompactObserveElements, projectComputerUseProgramData } from './computer-use-program-data'
import { normalizeDesktopArguments, prepareDesktopReadWait, prepareSidecarArguments } from './desktop-arguments'
import { boundObserveElementsText, clampSingleObserveLine, unwrapUntrustedUiTextForHostDisplay } from './desktop-observation-text'
import { ComputerUseCoordinateAnchorStore } from './vision-budget-adapter'
import { ComputerUseService } from './computer-use-service'
import { jsonSidecarResult, makeIdentity, makeSidecarClient, trackDesktopServices } from './test-support/desktop'

describe('desktop observation after a user handoff', () => {
  const services = trackDesktopServices()
  it.each(['ref', 'lines'] as const)('only accepts the new delivered snapshot for %s', async kind => {
    if (kind === 'lines' && process.platform !== 'win32') return
    const identity = makeIdentity('resume')
    const window_id = 'hwnd:0x12'
    const win = { window_id, title: 'Window', pid: 321, bounds_px: [0, 0, 900, 600], dpi: 96 }
    let version = 0
    const client = makeSidecarClient(async (name: string) => {
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [win] })
      const snapshot_id = 'snap_' + ++version
      return jsonSidecarResult({ status: 'ok', window_id, snapshot_id, mode_used: 'skeleton', has_image: false }, [
        { type: 'text', text: '@' + snapshot_id + ':1 [button] [15,20,90,64] <untrusted_ui_content>Save</untrusted_ui_content>' },
      ])
    })
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const observe = () => service.executeTool({ toolName: 'observe', identity, args: { window_id, mode: 'skeleton' } })
    const bind = (snapshot_id: string) => kind === 'ref'
      ? service.bindObservedControl(identity, { action: 'click', target_ref: '@' + snapshot_id + ':1' })
      : service.bindLineInput(identity, { window_id, snapshot_id, lines: ['click 10 20'] })
    await service.executeTool({ toolName: 'window_manage', identity, args: { op: 'list' } })
    await observe()
    const old = bind('snap_1')
    await service.pause(identity.sessionId)
    await service.resume(identity.sessionId)
    expect(() => bind('snap_1')).toThrow()
    await observe()
    expect(() => old.assertObservation?.()).toThrow()
    expect(() => bind('snap_1')).toThrow()
    const fresh = bind('snap_2')
    expect(fresh.args).toMatchObject({ window_id, snapshot_id: 'snap_2' })
    await service.pause(identity.sessionId)
    expect(() => fresh.assertObservation?.()).toThrow()
  })
})

describe('desktop observation text and sidecar arguments', () => {
  it('merges reserved controls with empty lines and a partial prefix in source order', () => {
    const prefix = ['', '# window', 'entry', 'item {popup}', 'second']
    const tail = ['save {focused}', 'more {folded=+2}']
    const lines = [...prefix, '长'.repeat(120), 'omitted', ...tail]
    const result = boundObserveElementsText(lines.join('\n'), 360)
    expect(result.text.split('\n# [elements_text_truncated:')[0]).toBe([...prefix, ...tail].join('\n'))
    expect(result.omittedLineCount).toBe(2)
    expect(result.retainedBytes).toBe(Buffer.byteLength(result.text))
  })

  it('preserves the exact UTF-8 boundary, priority order, and untrusted wrapper around retained controls', () => {
    const priority = ['# 窗口', '@snap_a:2 保存 {popup}', '@snap_a:3 下一步 {focused}', '@snap_a:4 更多 {folded=+2}']
    const wrap = (lines: string[]) => ['<untrusted_ui_content>', ...lines, '</untrusted_ui_content>'].join('\n')
    const text = wrap(['省略🙂'.repeat(200), ...priority])
    const originalBytes = Buffer.byteLength(text)
    expect(boundObserveElementsText(text, originalBytes)).toEqual({
      text, originalBytes, retainedBytes: originalBytes, truncated: false, omittedLineCount: 0,
    })
    const limited = boundObserveElementsText(text, 512)
    expect(limited.text.split('\n# [elements_text_truncated:')[0]).toBe(wrap(priority))
    expect(limited).toMatchObject({ originalBytes, omittedLineCount: 1, truncated: true, retainedBytes: Buffer.byteLength(limited.text) })
    expect(limited.retainedBytes).toBeLessThanOrEqual(512)
    expect(limited.warning).toContain('omitted 1 lines')
    const oversized = '<untrusted_ui_content>' + '字🙂'.repeat(150) + '</untrusted_ui_content>'
    const { line } = clampSingleObserveLine(oversized, 163)
    expect(Buffer.from(line, 'utf8').toString('utf8')).toBe(line)
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(163)
    expect(line).toContain('total_bytes=' + Buffer.byteLength(oversized) + ']</untrusted_ui_content>')
    expect(unwrapUntrustedUiTextForHostDisplay(wrap(['&lt;保存&gt; &amp;lt;']))).toBe('<保存> &lt;')
  })

  it('maps each step in its own visual space without mutating model arguments or transferring host grants', () => {
    const anchors = new ComputerUseCoordinateAnchorStore()
    const visual = { snapshotId: 'snap_a', windowId: 'hwnd:0x2a', effectiveCoordinateMode: 'sent_image_px' } as const
    anchors.recordSnapshot('root', { ...visual, hasImage: true, sentImageSizePx: [1600, 800] })
    anchors.recordCrop('root', { ...visual, cropId: 'crop_1', cropBoxNorm1000: [0, 0, 250, 250], cropImageSizePx: [400, 200] })
    const budget = { targetSizing: { max_long_edge: 1600, detail_hint: 'auto' }, preferredCoordinateMode: 'sent_image_px' } as const
    const live = { guideSource: () => undefined, hasMonitor: () => false }
    const context = { rootSessionId: 'root', anchors, budget, live }
    const input = {
      window_id: '42', control_epoch: 78, _overlay: { lock_input: false }, batch: [
        { action: 'click', point: [200, 100], allow_protected_host_window: true },
        { action: 'click', point: [200, 100], crop_id: 'crop_1', _recording: {} },
        { action: 'drag', point: [200, 100], to_point: [800, 400] },
      ],
    }
    const before = structuredClone(input)
    const args = normalizeDesktopArguments(input)
    expect(prepareSidecarArguments('act', args, context)).toEqual({
      window_id: visual.windowId, snapshot_id: visual.snapshotId, _target_sizing: budget.targetSizing, batch: [
        { action: 'click', point: [125, 125] },
        { action: 'click', point: [500, 500], crop_id: 'crop_1' },
        { action: 'drag', point: [125, 125], to_point: [500, 500] },
      ],
    })
    expect(input).toEqual(before)
    expect(() => prepareSidecarArguments('act', args, { ...context, rootSessionId: 'other' }))
      .toThrow(expect.objectContaining({ reasonCode: 'ERR_INVALID_ARGS' }))
    expect(prepareSidecarArguments('inspect_visual', { window_id: '42', region: [200, 100, 800, 400] }, context))
      .toMatchObject({ window_id: visual.windowId, snapshot_id: visual.snapshotId, region: [125, 125, 500, 500] })
  })

  it('consumes only the host read delay and forwards the canonical window query', () => {
    const wait = { op: 'list', window_id: '42', wait_ms: 5 }
    expect(prepareDesktopReadWait('act', wait)).toBe(0)
    expect(prepareDesktopReadWait('window_manage', wait)).toBe(5)
    expect(wait).toEqual({ op: 'list', window_id: '42', query: 'hwnd:0x2a' })
  })
})

describe('desktop observation compaction', () => {
  const buildLongElements = (snapshotId: string, count = 12) => `<untrusted_ui_content>\n${Array.from(
    { length: count },
    (_, idx) => `@${snapshotId}:${idx + 1} [button] [10,${(idx + 1) * 20},240,${(idx + 1) * 20 + 18}] "按钮项 ${idx + 1} - 用于验证多轮上下文折叠表现" {focused}`,
  ).join('\n')}\n</untrusted_ui_content>`

  const makeDesktopMsg = (input: { callId: string; toolName: 'window_manage' | 'observe' | 'inspect_visual' | 'act'; data: Record<string, unknown>; withImage?: boolean }): HarnessModelMessage => ({
    role: 'tool',
    toolResult: { callId: input.callId, toolName: input.toolName, status: 'completed', isError: false },
    content: [
      { type: 'text', text: JSON.stringify({ ok: true, status: 'completed', capabilityName: input.toolName, data: input.data }) },
      ...(input.withImage ? [{ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/webp' as const, data: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=' }, detail: 'high' as const, width: 1280, height: 800 }] : []),
    ],
  })

  it.each([true, false])('keeps the warm desktop prefix until budget pressure and summarizes the intact observations (screenshots: %s)', async withImage => {
    const sessionId = 'desktop-pressure'
    const storage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const summary = vi.fn(async (_request: { messages: readonly HarnessModelMessage[] }) => ({ summary: [{ type: 'text' as const, text: 'summary' }] }))
    const estimator = createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'openai', model: 'gpt-6.1-terra' })
    const runtime = () => createHarnessCore({
      storage, planningInputTokenEstimator: estimator,
      config: { context: { retainRecentTokens: 1000 } },
      compactor: { compact: summary },
      tools: [{
        name: 'observe', description: 'Inspect', inputSchema: { type: 'object', properties: {} },
        async execute() {
          const id = String(requests.length)
          const content = makeDesktopMsg({ callId: id, toolName: 'observe', withImage,
            data: { snapshot_id: id, elements_text: buildLongElements(id) } }).content
          return { status: 'completed', content }
        },
      }],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length <= 12) {
            yield { type: 'tool_call', call: { id: 'obs-' + requests.length, name: 'observe', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'done' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      },
    })
    async function run(trigger: number) {
      const core = runtime()
      let last
      for await (const event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'continue' }],
        inputCapacityTokens: 250_000, autoCompactTriggerTokens: trigger })) last = event
      expect(last?.type).toBe('turn_completed')
      return (await core.getSession(sessionId))!
    }
    const initial = await run(200_000)
    expect(requests).toHaveLength(13)
    for (let n = 1; n < requests.length; n++) {
      const previous = requests[n - 1]!.messages
      expect(requests[n]!.messages.slice(0, previous.length)).toEqual(previous)
    }
    const original = requests.at(-1)!.messages
    expect(original.filter(m => m.role === 'tool')).toHaveLength(12)
    expect(initial.metadata?.compactedToolPartsV1).toBeUndefined()
    const estimate = (messages: readonly HarnessModelMessage[]) => estimator.estimateInputTokens({
      messages, context: [], tools: [], accounting: DEFAULT_HARNESS_CONFIG.context,
    })
    const trigger = Math.floor(estimate(original) * 0.6)
    const reduced = await run(trigger)
    expect(summary).toHaveBeenCalledOnce()
    expect(reduced.messages.slice(0, initial.messages.length)).toEqual(initial.messages)
    expect(reduced.metadata?.compactedToolPartsV1).toBeUndefined()
    const after = requests.at(-1)!.messages
    expect(estimate(after)).toBeLessThan(trigger)
    const summarized = summary.mock.calls[0]![0].messages.filter(m => m.role === 'tool')
    expect(summarized.length).toBeGreaterThan(0)
    expect([...summarized, ...after.filter(m => m.role === 'tool')]).toEqual(original.filter(m => m.role === 'tool'))
    await run(200_000)
    expect(requests.at(-1)!.messages.slice(0, after.length)).toEqual(after)
  })
})

describe('computer-use program data and delegation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('parses compact skeleton/diff lines, escaped attributes, entities, and projects programData without mutating visibleResult', () => {
    const basic = parseCompactObserveElements([
      '<untrusted_ui_content>',
      '@snap_5:1 [window] [0,0,1000,1000] "文档 &lt;草稿&gt; - "未命名"" aid=MainWin',
      '+ @snap_5:2 [edit] [120,85,640,118] "搜索框" aid=SearchInput val="关键字 "A"" {focused}',
      '@snap_5:3 [button] [660,85,740,118] "保存" {popup,som=#4}',
      '@snap_5:4 [pane] [0,120,1000,900] aid=ContentHost',
      '@snap_5:5 [edit] [20,910,300,950] val="42"',
      '# [elements_text_truncated: omitted 2 lines]',
      '</untrusted_ui_content>',
    ].join('\n'))
    expect(basic).toEqual([
      { ref: '@snap_5:1', seq: 1, role: 'window', bbox: [0, 0, 1000, 1000], name: '文档 <草稿> - "未命名"', automation_id: 'MainWin' },
      { ref: '@snap_5:2', seq: 2, role: 'edit', bbox: [120, 85, 640, 118], name: '搜索框', automation_id: 'SearchInput', value: '关键字 "A"', flags: ['focused'], added_or_changed: true },
      { ref: '@snap_5:3', seq: 3, role: 'button', bbox: [660, 85, 740, 118], name: '保存', flags: ['popup', 'som=#4'] },
      { ref: '@snap_5:4', seq: 4, role: 'pane', bbox: [0, 120, 1000, 900], name: '', automation_id: 'ContentHost' },
      { ref: '@snap_5:5', seq: 5, role: 'edit', bbox: [20, 910, 300, 950], name: '', value: '42' },
    ])

    const escaped = parseCompactObserveElements([
      '<untrusted_ui_content>',
      '@snap_6:1 [button] [10,20,110,50] "Order aid=1024 &amp; &amp;lt;tag&amp;gt;" {focused}',
      '@snap_6:2 [edit] [10,60,300,90] "Path \\"C:\\\\Temp\\"" aid="Save Button \\"Primary\\"" val="foo \\" val=\\"bar" {disabled,ops=value}',
      '@snap_6:3 [document] [0,100,1000,900] "正文" val="第一章 路明非 …[line_truncated total_bytes=8192]',
      '</untrusted_ui_content>',
    ].join('\n'))
    expect(escaped).toEqual([
      { ref: '@snap_6:1', seq: 1, role: 'button', bbox: [10, 20, 110, 50], name: 'Order aid=1024 & &lt;tag&gt;', flags: ['focused'] },
      { ref: '@snap_6:2', seq: 2, role: 'edit', bbox: [10, 60, 300, 90], name: 'Path "C:\\Temp"', automation_id: 'Save Button "Primary"', value: 'foo " val="bar', flags: ['disabled', 'ops=value'] },
      { ref: '@snap_6:3', seq: 3, role: 'document', bbox: [0, 100, 1000, 900], name: '正文', value: '第一章 路明非' },
    ])

    const visibleActResult = { ok: true, status: 'completed', data: { status: 'ok', delivery: 'delivered_verified', post_observation: { snapshot_id: 'snap_9', elements_text: '<untrusted_ui_content>\n+ @snap_9:4 [button] [400,500,520,545] "确认提交" {focused}\n</untrusted_ui_content>' } } }
    const programData = runtimeCapabilityProgramDataForModel('act', visibleActResult) as Record<string, unknown>
    expect(((programData.post_observation as Record<string, unknown>).elements as unknown[])[0]).toMatchObject({ ref: '@snap_9:4', role: 'button', name: '确认提交', added_or_changed: true })
    expect('elements' in visibleActResult.data.post_observation).toBe(false)

    const winData = projectComputerUseProgramData('window_manage', { status: 'ok', initial_observation: { snapshot_id: 'snap_1', elements_text: '<untrusted_ui_content>\n@snap_1:1 [button] [10,10,80,40] "开始"\n</untrusted_ui_content>' } }) as Record<string, unknown>
    expect((winData.initial_observation as Record<string, unknown>).elements).toHaveLength(1)
  })

  it('keeps browser and desktop control in the current session without creating hidden delegation roles', () => {
    vi.spyOn(computerUsePlugin, 'isComputerUsePluginReady').mockReturnValue(true)
    vi.spyOn(browserControlPlugin, 'isBrowserControlPluginReady').mockReturnValue(true)
    const profile = { id: 'reviewer', name: '审查', description: '检查结果', personaId: 'master', enabled: true, thinkingTier: 'mid' }
    vi.spyOn(configStore, 'loadConfig').mockReturnValue({
      subagentProfiles: { version: 1, revision: 0, profiles: [profile] },
    } as ReturnType<typeof configStore.loadConfig>)
    const parent = {
      parentSessionId: 'sess-parent', parentTurnId: 'turn-1', rootSessionId: 'sess-root',
      authorization: { sessionId: 'sess-root', messageId: 'msg-1', content: '操作窗口', timestamp: 1_700_000_000_000 },
      assertCurrent: () => {},
      settings: { provider: 'google', model: 'gemini-4-hydrogen', thinkingTier: 'high' as const, allowedTools: ['browser', 'observe', 'act'] },
    }
    const { profiles } = readNativeAgentTaskProfiles(parent.settings)
    expect(profiles.map(item => item.id)).toEqual(['reviewer'])
    expect(resolveNativeAgentTaskSettings(parent)).toBe(parent.settings)
    expect(resolveNativeAgentTaskSettings(parent, 'reviewer')).toMatchObject({ subagent: profile, thinkingTier: 'mid' })
    for (const id of ['desktop-operator', 'browser-operator']) {
      expect(() => resolveNativeAgentTaskSettings(parent, id)).toThrow('agent_task_native_profile_unavailable')
    }
  })
})

describe('desktop observation registration', () => {
  const budget = { targetSizing: { max_long_edge: 1600, detail_hint: 'auto' }, preferredCoordinateMode: 'sent_image_px' } as const
  const window = { window_id: '42', window_title: 'Draft', has_image: true, sent_image_size_px: [800, 400] }

  it('uses the image block for standalone reads and the inline image metadata for embedded snapshots', async () => {
    const { DesktopObservationStore } = await import('./desktop-observation-store')
    const observedWindow = vi.fn()
    const store = new DesktopObservationStore({ observedWindow, hasMonitor: (_, id) => id === 'monitor:primary' })
    const header = { ...window, snapshot_id: 'snap_1' }
    const text = '@snap_1:1 [button] [0,0,500,500] "Save"'
    const plain = store.recordStandalone({ ...header }, 'root', budget, { rawElementsText: text, hasImageBlock: false, ok: true })
    expect(plain.elements_text).toBe(text)
    expect(store.anchors.getSnapshot('root', 'snap_1')).toMatchObject({ hasImage: false, effectiveCoordinateMode: 'normalized_1000' })
    const inline = store.recordInline({ ...header, elements_text: text }, 'other', budget)
    expect(inline).toMatchObject({ window_id: 'hwnd:0x2a', elements_text: text, coordinate_space: 'sent_image_px (800x400)' })
    expect(store.anchors.getSnapshot('other', 'snap_1')).toMatchObject({ hasImage: true, effectiveCoordinateMode: 'sent_image_px' })
    const display = store.recordInline({ ...header, window_id: 'monitor:primary' }, 'shared', budget)
    expect(display).not.toHaveProperty('coordinate_space')
    expect(store.anchors.getSnapshot('shared', 'snap_1')?.effectiveCoordinateMode).toBe('normalized_1000')
    expect(observedWindow).toHaveBeenLastCalledWith('monitor:primary', 'Draft')
    store.recordStandalone({ ...header }, 'failed', budget, { rawElementsText: text, hasImageBlock: true, ok: false })
    expect(store.anchors.getSnapshot('failed', 'snap_1')).toBeUndefined()
    expect(store.resolveTargetElementSummary('failed', { target_ref: '@snap_1:1' })).toBeNull()
  })

  it('keeps the untrusted wrapper and one accurate footer when coordinate projection expands a dense snapshot', async () => {
    const { DesktopObservationStore } = await import('./desktop-observation-store')
    const { MAX_OBSERVE_ELEMENTS_TEXT_BYTES } = await import('./desktop-observation-text')
    const store = new DesktopObservationStore({ observedWindow: vi.fn(), hasMonitor: () => false })
    const header = { ...window, snapshot_id: 'snap_3', sent_image_size_px: [3840, 2160] }
    const controls = Array.from({ length: 2200 }, (_, i) => `@snap_3:${i + 1} [button] [500,500,900,900] "Item ${i + 1}"`)
    const rawElementsText = ['<untrusted_ui_content>', ...controls, '</untrusted_ui_content>'].join('\n')
    const result = store.recordStandalone(header, 'root', budget, { rawElementsText, hasImageBlock: true, ok: true })
    const text = String(result.elements_text)
    expect(text).toMatch(/^<untrusted_ui_content>\n@snap_3:1 \[button\] \[1920,1080,3456,1944\]/u)
    const retained = text.split('\n').filter(line => line.startsWith('@')).length
    expect(text.match(/elements_text_truncated:/gu)).toHaveLength(1)
    expect(text).toContain(`\n</untrusted_ui_content>\n# [elements_text_truncated: omitted ${controls.length - retained} of ${controls.length} lines`)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_OBSERVE_ELEMENTS_TEXT_BYTES)
    expect(result).toMatchObject({ elements_text_retained_bytes: Buffer.byteLength(text),
      elements_text_omitted_lines: controls.length - retained, elements_text_original_bytes: Buffer.byteLength(rawElementsText) })
  })

  it('retains omitted controls for approval and clears only the requested root’s snapshots and crops', async () => {
    const { DesktopObservationStore } = await import('./desktop-observation-store')
    const store = new DesktopObservationStore({ observedWindow: vi.fn(), hasMonitor: () => false })
    const header = { ...window, snapshot_id: 'snap_2' }
    const text = Array.from({ length: 1600 }, (_, i) => `@snap_2:${i + 1} [button] [0,0,500,500] "Control ${i + 1}"`).join('\n')
    const ref = { target_ref: '@snap_2:1600' }
    const first = store.recordStandalone({ ...header }, 'a', budget, { rawElementsText: text, hasImageBlock: true, ok: true })
    const second = store.recordInline({ ...header, elements_text: text }, 'b', budget)
    for (const data of [first, second]) {
      expect(data).toMatchObject({ elements_text_truncated: true, elements_text_original_bytes: Buffer.byteLength(text) })
      expect(data?.elements_text).not.toContain(ref.target_ref)
    }
    for (const root of ['a', 'b']) {
      store.recordCrop({ ...header, crop_id: 'crop_1', crop_box_norm: [0, 0, 500, 500], crop_image_size_px: [400, 200] }, root, budget, true)
      expect(store.resolveTargetElementSummary(root, ref)?.name).toBe('Control 1600')
    }
    store.clearSnapshots('a')
    expect(store.anchors.getSnapshot('a', 'snap_2')).toBeUndefined()
    expect(store.anchors.getCrop('a', 'crop_1')).toBeUndefined()
    expect(store.resolveTargetElementSummary('a', ref)).toBeNull()
    expect(store.anchors.getSnapshot('b', 'snap_2')).toBeDefined()
    expect(store.anchors.getCrop('b', 'crop_1')?.windowId).toBe('hwnd:0x2a')
    expect(store.resolveTargetElementSummary('b', ref)?.name).toBe('Control 1600')
  })
})
