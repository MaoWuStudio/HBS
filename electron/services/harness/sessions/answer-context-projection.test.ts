// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { createModelMessageTimeline, type HarnessMessage, type HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import { base64ImagePart, createTestHarnessModelRequest, textPart } from '../../providers/test-support/harness-request-builder'
import { perceptionHeader, voiceExecutionRule, voiceProgressRule } from '../../voice/voice-delegation-rules'
import { projectRepeatedContext } from './repeated-context'

function view(messages: HarnessMessage[], steeringMessageIds: string[] = []) {
  const session: HarnessSessionSnapshot = {
    schemaVersion: 1, id: 'test', revision: 1, createdAt: 1, updatedAt: 2, messages, contextCheckpoints: [],
    turns: [{ id: 'turn', status: 'running', startedAt: 1, inputMessageId: 'user', steeringMessageIds, outputMessageIds: [] }],
  }
  return projectRepeatedContext(createTestHarnessModelRequest({
    sessionId: session.id, messages, messageTimeline: createModelMessageTimeline(session),
  }), session).messages
}

const png = { ...base64ImagePart(), width: 1, height: 1 }
const live = { ...png, name: 'live.png' }
const display = { source: 'screen', monitor_id: 'monitor:primary' }

function voice(n: number, callId = 'call', target = display, frame = live): HarnessMessage {
  const perception = perceptionHeader + JSON.stringify({ target: { ...target, capturedAt: n }, turns: [{ turn: n, correction: true }] }) + '</live_perception>'
  const prompt = '任务' + n + '\n<live_call_context>共享画面操作。' + voiceExecutionRule + perception + '\n' + voiceProgressRule + '</live_call_context>'
  return { role: 'user', id: 'u' + n, createdAt: n, metadata: { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId } },
    content: [textPart(prompt), textPart('attachment-' + n), frame] }
}

function desktop(n: number, overrides: Record<string, unknown> = {}, cropLeft = 1): HarnessMessage {
  const snapshot = 'snap_' + n
  const observation = {
    window_id: 'paint', snapshot_id: snapshot, coordinate_space: 'normalized_1000', mode_used: 'skeleton',
    has_image: true, canvas_rect_px: [0, 0, 100, 100], sent_image_size_px: [1, 1], element_count: 12,
    elements_text: ['<untrusted_ui_content>', ...Array.from({ length: 12 }, (_, i) =>
      '@' + snapshot + ':' + (i + 1) + ' [button] [0,0,1,1] "Label @snap_1:99"'), '</untrusted_ui_content>'].join('\n'),
    ...overrides,
  }
  const result = { ok: true, capabilityName: 'act', data: { post_observation: observation,
    post_visual: { status: 'ok', window_id: observation.window_id, snapshot_id: snapshot, crop_box_px: [cropLeft, 1, 1, 1], crop_id: 'crop_' + n } } }
  return { role: 'tool', id: 't' + n, createdAt: n, content: [textPart(JSON.stringify(result)), png],
    toolResult: { toolName: 'act', callId: 'c' + n, status: 'completed', isError: false } }
}

function body(message: Pick<HarnessMessage, 'content'>) {
  const part = message.content[0]
  if (part?.type !== 'text') throw new Error('Missing observation')
  return JSON.parse(part.text).data.post_observation
}

describe('visible desktop observations', () => {
  it('only shortens repeated click guidance while keeping current pixels, IDs and delivery', () => {
    const hint = 'Only when the next click is inside this exact observed crop, send the next point relative to the image.'
    const item = (n: number) => {
      const m = desktop(n, {}, n)
      const p = m.content[0]!
      if (p.type !== 'text') throw new Error()
      const result = JSON.parse(p.text)
      Object.assign(result.data, { status: 'ok', completed_steps: 1, total_steps: 1, delivery: 'delivered_unverified',
        retry: 'unsafe', observation_required: false })
      Object.assign(result.data.post_visual, { next_click: hint, coordinate_space: 'normalized_1000' })
      return { ...m, content: [textPart(JSON.stringify(result)), png] }
    }
    const a = item(1), b = item(2)
    const next = view([a, b])[1]!
    expect(JSON.stringify(next)).not.toContain(hint)
    expect(JSON.stringify(next)).toContain('next_click')
    expect(JSON.stringify(next)).toContain('crop_2')
    expect(JSON.stringify(next)).toContain('delivered_unverified')
    expect(next.content[1]).toEqual(png)
    expect(JSON.stringify(view([b])[0])).toContain(hint)
    expect(JSON.stringify(b)).toContain(hint)
  })

  it('shortens repeated full-window post_observation next_click hints and drops them on deduplicated screenshots', () => {
    const hint = 'Only when the next click is inside this exact observed full window, send the next point relative to the image.'
    const fullAct = (n: number, data = png.source.data) => {
      const result = {
        ok: true,
        capabilityName: 'act',
        data: {
          status: 'ok', completed_steps: 1, total_steps: 1, delivery: 'delivered_unverified',
          retry: 'unsafe', observation_required: false,
          post_observation: {
            window_id: 'paint', snapshot_id: 'snap_' + n, coordinate_space: 'normalized_1000',
            has_image: true, canvas_rect_px: [0, 0, 100, 100], sent_image_size_px: [1, 1],
            next_click: hint,
          },
        },
      }
      const image = { ...png, source: { ...png.source, data } }
      return { role: 'tool' as const, id: 'ft' + n, createdAt: n, content: [textPart(JSON.stringify(result)), image],
        toolResult: { toolName: 'act', callId: 'fc' + n, status: 'completed' as const, isError: false } }
    }
    const otherPng = png.source.data.slice(0, -4) + 'AAAA'
    const a = fullAct(1), b = fullAct(2, otherPng), dup = fullAct(3, otherPng)
    const projected = view([a, b, dup])
    expect(JSON.stringify(projected[0])).toContain(hint)
    expect(JSON.stringify(projected[1])).not.toContain(hint)
    expect(body(projected[1]!).next_click).toContain('本画面内继续单击只传 act({"point":[x,y]})')
    expect(projected[1]!.content[1]).toMatchObject({ type: 'image' })
    expect(projected[2]!.content).toHaveLength(1)
    expect(JSON.stringify(projected[2])).not.toContain('next_click')
    expect(body(projected[2]!).image_reference).toContain('snap_2')
  })

  it('states identical batch delivery qualifications once and preserves mixed, incomplete and original receipts', () => {
    const shared = { status: 'ok', delivery: 'delivered_unverified', retry: 'unsafe', channel_used: 'send_input' }
    const batch = (second: Record<string, string> = {}, completed_steps = 2) => {
      const steps = [0, 1].map(index => ({ ...shared, index, action: 'click', detail: String(index), ...(index === 1 && second) }))
      return { ...desktop(1), content: [textPart(JSON.stringify({ ok: true, capabilityName: 'act',
        data: { ...shared, steps, completed_steps, total_steps: 2, post_observation: { snapshot_id: 'snap_1', elements_text: '' } } }))] }
    }
    const original = batch()
    const receipt = (message: Pick<HarnessMessage, 'content'>) => {
      const part = message.content[0]
      if (part?.type !== 'text') throw new Error('Missing receipt')
      return JSON.parse(part.text).data
    }
    const result = receipt(view([original])[0]!)
    expect(result).toMatchObject({ ...shared, step_fields_from_batch: Object.keys(shared) })
    expect(result.steps).toEqual([0, 1].map(index => ({ index, action: 'click', detail: String(index) })))
    expect(receipt(original).steps[1]).toMatchObject(shared)
    for (const mixed of [batch({ delivery: 'not_delivered' }), batch({ retry: 'safe' }), batch({}, 1)]) {
      expect(receipt(view([mixed])[0]!)).toEqual(receipt(mixed))
    }
  })

  it('uses only an identical visible window description and never replaces current progress or coordinates', () => {
    const details = { canvas_size_px: [3000, 1800], class_name: 'WindowClass', exe_name: 'editor.exe',
      window_title: '<untrusted_ui_content>Drawing workspace with a long document name</untrusted_ui_content>' }
    const originals = [desktop(1, details), desktop(2, { ...details, focused: true, progress: 2 }), desktop(3, details)]
    const projected = view(originals)
    expect(body(projected[0]!)).toMatchObject(details)
    expect(body(projected[1]!)).toMatchObject({ snapshot_id: 'snap_2', window_id: 'paint', canvas_size_px: [3000, 1800],
      focused: true, progress: 2, window_fields_from: { snapshot_id: 'snap_1', fields: ['window_title', 'class_name', 'exe_name'] } })
    expect(body(projected[1]!)).not.toHaveProperty('window_title')
    expect(body(projected[2]!).window_fields_from.snapshot_id).toBe('snap_1')
    expect(view(originals.slice(0, 2))).toEqual(projected.slice(0, 2))
    expect(body(view(originals.slice(1))[0]!)).toMatchObject(details)
    expect(body(originals[1]!)).toMatchObject(details)
    for (const changes of [{ window_id: 'other' }, { canvas_size_px: [4000, 2000] }, { window_title: 'Updated' },
      { coordinate_space: 'sent_image_px' }, { class_name: 'Other' }, { exe_name: 'other.exe' }]) {
      expect(body(view([originals[0]!, desktop(2, { ...details, ...changes })])[1]!)).toMatchObject({ ...details, ...changes })
    }
  })

  it('deduplicates identical action crops without hiding new semantic progress, geometry or fresh crop IDs', () => {
    function crop(n: number, changes: Record<string, unknown> = {}): HarnessMessage {
      const snapshot = 'snap_' + n
      const info = { window_id: 'paint', snapshot_id: snapshot, coordinate_space: 'normalized_1000' }
      const result = { ok: true, capabilityName: 'act', data: {
        post_observation: { ...info, canvas_size_px: [120, 60], mode_used: 'diff', progress: n },
        post_visual: { ...info, status: 'ok', crop_id: 'crop_' + n, crop_box_px: [1, 2, 10, 20],
          crop_box_norm: [8, 33, 92, 367], crop_image_size_px: [1, 1], ...changes },
      } }
      return { ...desktop(n), content: [textPart(JSON.stringify(result)), png] }
    }
    const first = crop(1), second = crop(2, { next_click: 'point only' })
    const projected = view([first, second, crop(3)])
    expect(projected[0]?.content[1]).toBe(png)
    expect(projected[1]?.content).toHaveLength(1)
    expect(body(projected[1]!)).toMatchObject({ snapshot_id: 'snap_2', progress: 2, image_reference: expect.stringContaining('snap_1') })
    expect(JSON.stringify(projected[1])).toContain('crop_2')
    expect(JSON.stringify(projected[1])).not.toContain('next_click')
    expect(JSON.stringify(view([second])[0])).toContain('next_click')
    expect(body(projected[2]!).image_reference).toContain('snap_1')
    expect(view([first, second])).toEqual(projected.slice(0, 2))
    expect(view([second])[0]?.content[1]).toBe(png)
    for (const changes of [{ crop_box_norm: [0, 0, 10, 10] }, { crop_image_size_px: [2, 2] },
      { crop_box_px: [2, 2, 10, 20] }, { window_id: 'other' }, { snapshot_id: 'snap_1' }, { status: 'error' }]) {
      expect(view([first, crop(2, changes)])[1]?.content[1]).toBe(png)
    }
  })

  it('shortens only current line references and points later frames directly at the first retained copy', () => {
    const originals = [desktop(1), desktop(2), desktop(3)]
    const messages = view(originals)
    expect(body(messages[0]!).elements_text).toContain('@N = @snap_1:N')
    expect(body(messages[0]!).elements_text).toContain('@12 [button] [0,0,1,1] "Label @snap_1:99"')
    expect(messages[0]?.content[1]).toBe(png)
    for (const n of [2, 3]) {
      const current = messages[n - 1]!
      expect(current.content).toHaveLength(1)
      expect(body(current).elements_text).toContain('控件列表与 snap_1 相同')
      expect(body(current).elements_text).toContain('@snap_' + n + ':N')
      expect(body(current).image_reference).toContain('snap_1')
      expect(JSON.stringify(current)).toContain('crop_' + n)
    }
    expect(view(originals.slice(0, 2))).toEqual(messages.slice(0, 2))
    const cut = view(originals.slice(1))
    expect(cut[0]?.content[1]).toBe(png)
    expect(body(cut[1]!).image_reference).toContain('snap_2')
    expect(body(originals[0]!).elements_text).toContain('@snap_1:12 [button]')
    expect(originals[1]?.content[1]).toBe(png)
  })

  it('retains diff history, foreign references, bounds and labels', () => {
    const additions = Array.from({ length: 12 }, (_, i) => '+ @snap_5:' + i + ' [button] "ref @snap_5:4"')
    const elements = ['<untrusted_ui_content>', '# diff vs snap_1', '- @snap_1:1 [edit]', ...additions, '</untrusted_ui_content>'].join('\n')
    const [diff] = view([desktop(5, { mode_used: 'diff', elements_text: elements })])
    const text = body(diff!).elements_text
    expect(text).toContain('- @snap_1:1 [edit]')
    expect(text).toContain('+ @11 [button] "ref @snap_5:4"')
    expect(text).toContain('snapshot_id=snap_5')
  })

  it('keeps changed crops, windows, missing geometry and evicted images independent', () => {
    const first = desktop(1)
    for (const other of [desktop(2, {}, 9), desktop(2, { window_id: 'other' }), desktop(2, { canvas_rect_px: null })]) {
      expect(view([first, other])[1]?.content[1]).toBe(png)
    }
    const evicted = { ...first, content: [first.content[0]!, textPart('[evicted]')] }
    expect(view([evicted, desktop(2)])[1]?.content[1]).toBe(png)
  })

  it('never refers to a reused snapshot number after a desktop restart', () => {
    const restarted = { ...desktop(1), id: 'restart' }
    const messages = view([desktop(1), desktop(2), restarted, desktop(3), desktop(4)])
    expect(messages[2]).toBe(restarted)
    expect(messages[3]?.content[1]).toBe(png)
    expect(body(messages[3]!).elements_text).toContain('Label')
    expect(body(messages[4]!).image_reference).toContain('snap_3')
    expect(body(messages[4]!).elements_text).toContain('控件列表与 snap_3 相同')
  })
})

describe('live screen replay', () => {
  it('retains transcript, attachment and timestamp and never reuses a shortened image as a baseline', () => {
    const users = [voice(1), voice(2), voice(3)]
    const projected = view(users)
    for (const n of [2, 3]) {
      const message = projected[n - 1]!
      expect(message.content.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('capturedAt=1') })
      expect(message.content[1]).toEqual(textPart('attachment-' + n))
      expect(message.content[0]).toMatchObject({ text: expect.stringContaining('"turn":' + n + ',"correction":true') })
      expect(message.content[0]).toMatchObject({ text: expect.stringContaining('"capturedAt":' + n) })
    }
    expect(view(users, ['u2'])[1]).toBe(users[1])
    expect(view(users.slice(1))[0]).toBe(users[1])
  })

  it('does not merge another call, display, different bytes, precision or ordinary uploads', () => {
    const otherBytes = { ...live, source: { ...live.source, data: live.source.data.slice(0, -4) + 'AAAA' } }
    for (const next of [voice(2, 'other'), voice(2, 'call', { ...display, monitor_id: 'secondary' }),
      voice(2, 'call', display, otherBytes), voice(2, 'call', display, { ...live, detail: 'low' }),
      voice(2, 'call', display, { ...live, name: 'upload.png' }), { ...voice(2), metadata: {} }]) {
      expect(view([voice(1), next])[1]?.content.at(-1)).toMatchObject({ type: 'image' })
    }
  })
})
