// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { createHarnessCore, type HarnessEvent, type HarnessTool } from '@hongbaoshu/harness-core'
import { bindAnswerProjection } from '../../harness/sessions/repeated-context'
import { SessionRegexRuntime } from '../../harness/regex/session-regex-runtime'
import { voiceDelegationContext } from '../../voice/voice-delegated-turn'
import { createInteractiveResponsesFixture } from './test-support/interactive-responses'
import { base64ImagePart } from '../test-support/harness-request-builder'

const { setup, text, context, message, send, response, steering } = createInteractiveResponsesFixture()

describe('Responses context projection on a live socket', () => {
  it.each([false, true])('does not resend a pending voice steer after projecting repeated guidance (subscription=%s)', async subscription => {
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create' && ++creates === 1) send(socket, 'response.created', { id: 'r1' })
      else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        send(socket, 'response.completed', response('r1', [{ id: 'fc1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]))
        socket.send(JSON.stringify({ type: 'response.steer.pending', steer: { id: 's1', previous_response_id: 'r1' }, required_input: [{ type: 'function_call_output', call_id: 'c1' }] }))
      } else if (event.type === 'response.create') {
        send(socket, 'response.created', { id: 'r2' })
        send(socket, 'response.completed', response('r2', [message('m2', 'Done.')]))
      }
    }, subscription)
    const metadata = { hbsVoiceDelegatedTurnV1: { schemaVersion: 1 as const, internal: true as const, callId: 'call' } }
    const envelope = voiceDelegationContext(metadata.hbsVoiceDelegatedTurnV1)
    const pending = steering({ id: 'update', message: [text('Change direction.\n\n' + envelope)], metadata })
    let active = false
    const tools: HarnessTool[] = [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }]
    const { answerModel, lifecycle } = bindAnswerProjection(subscription ? 'openai-codex' : 'openai',
      model, new SessionRegexRuntime('voice-steer', {}), undefined)
    const core = createHarnessCore({ tools, model: answerModel })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'voice-steer', message: [text('First task.\n\n' + envelope)], metadata, context,
      subscribeSteering: pending.subscribeSteering, receiveSteering: () => active ? pending.receiveSteering() : [],
      lifecycle,
    })) {
      events.push(event)
      if (event.type === 'model_started') active = true
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(frames.map(frame => frame.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(JSON.stringify(frames[1]!.input)).toContain('Change direction.')
    expect(frames[2]).toMatchObject({ previous_response_id: 'r1', input: [{ type: 'function_call_output', call_id: 'c1' }] })
    expect(frames[2]!.input).toHaveLength(1)
  })

  it.each([false, true])('keeps the first screenshot on the socket and sends a snapshot reference in the delta (subscription=%s)', async subscription => {
    let n = 0
    const { model, frames } = await setup((socket, frame) => {
      if (frame.type !== 'response.create') return
      const id = 'r' + ++n
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, n <= 2 ? [
        { id: 'fc' + n, type: 'function_call', call_id: 'c' + n, name: 'observe', arguments: '{}', status: 'completed' },
      ] : [message('done', 'Done.')]))
    }, subscription)
    const { answerModel, lifecycle } = bindAnswerProjection(subscription ? 'openai-codex' : 'openai',
      model, new SessionRegexRuntime('desktop-delta', {}), undefined)
    const core = createHarnessCore({ model: answerModel, tools: [{
      name: 'observe', inputSchema: { type: 'object', properties: {} },
      execute() {
        const snapshot = 'snap_' + n
        const data = { window_id: 'test-window', snapshot_id: snapshot, mode_used: 'skeleton', element_count: 12,
          canvas_rect_px: [0, 0, 1, 1], sent_image_size_px: [1, 1], has_image: true,
          elements_text: ['<untrusted_ui_content>', ...Array.from({ length: 12 }, (_, i) =>
            '@' + snapshot + ':' + (i + 1) + ' [button] [0,0,1,1] "Save"'), '</untrusted_ui_content>'].join('\n') }
        return { status: 'completed', content: [
          text(JSON.stringify({ ok: true, capabilityName: 'observe', data })), { ...base64ImagePart(), width: 1, height: 1 },
        ] }
      },
    }] })
    for await (const event of core.runTurn({ sessionId: 'desktop-delta', message: [text('Observe twice.')], lifecycle })) {
      if (event.type === 'turn_failed') throw new Error(event.message)
    }
    expect(frames).toHaveLength(3)
    expect(frames[1]!.previous_response_id).toBe('r1')
    expect(JSON.stringify(frames[1]!.input)).toContain('@12 [button]')
    expect(JSON.stringify(frames[1]!.input)).toContain('input_image')
    expect(frames[2]!.previous_response_id).toBe('r2')
    expect(JSON.stringify(frames[2]!.input)).toContain('image_reference')
    expect(JSON.stringify(frames[2]!.input)).toContain('snap_2')
    expect(JSON.stringify(frames[2]!.input)).not.toContain('input_image')
  })
})
