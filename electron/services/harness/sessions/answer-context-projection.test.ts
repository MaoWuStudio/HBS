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
