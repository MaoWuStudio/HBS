// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import {
  base64ImagePart, createTestHarnessModelRequest, createTestToolCall, ONE_PIXEL_PNG_BASE64, textPart,
} from '../providers/test-support/harness-request-builder'
import { DesktopPointInput } from './desktop-point-input'

const sessionId = 's'
const turnId = 't'
const region = [100, 200, 800, 900] as const
const crop = {
  window_id: 'hwnd:0x12', snapshot_id: 'snap_1', crop_id: 'crop_1', status: 'ok',
  coordinate_space: 'normalized_1000', next_click: 'point only',
}
function identity(modelTurn: number, id: string): DesktopControllerIdentity {
  return { sessionId, rootSessionId: sessionId, actor: 'main-agent', turnId, label: 'test',
    callId: 'hbs-harness-tool-invocation:v1:' + JSON.stringify([sessionId, turnId, modelTurn, id, 'builtin:profile-tools:act']) }
}
function input() {
  return new DesktopPointInput(identity(1, 'first'), {
    windowId: crop.window_id, snapshotId: crop.snapshot_id, cropId: crop.crop_id, cropBoxNorm1000: region,
    cropImageSizePx: [1, 1], effectiveCoordinateMode: 'normalized_1000',
  }, region, 'fixture', createHash('sha256').update(ONE_PIXEL_PNG_BASE64).digest('hex'), () => true)
}
function request(overrides = {}, data = ONE_PIXEL_PNG_BASE64, callId = 'first') {
  const result = { ok: true, capabilityName: 'act', data: { post_visual: { ...crop, ...overrides } } }
  return createTestHarnessModelRequest({ sessionId, turnId, messages: [{ role: 'tool',
    toolResult: { callId, toolName: 'act', status: 'completed', isError: false },
    content: [textPart(JSON.stringify(result)), base64ImagePart({ width: 1, height: 1, data })] }] })
}
const args = { point: [240, 670] }
const call = { type: 'tool_call', call: createTestToolCall('next', 'act', args) } as const
const done = { type: 'done', finishReason: 'tool_calls' } as const

describe('point-only click continuation', () => {
  it('requires the exact tool result, crop coordinates and displayed pixels', () => {
    const proof = input()
    for (const changed of [{ window_id: 'hwnd:0x13' }, { snapshot_id: 'snap_3' }, { crop_id: 'crop_2' },
      { status: 'error' }, { coordinate_space: 'sent_image_px' }, { next_click: null }]) {
      expect(proof.observe(request(changed))).toBeUndefined()
    }
    expect(proof.observe(request({}, 'other-image'))).toBeUndefined()
    expect(proof.observe(request({}, ONE_PIXEL_PNG_BASE64, 'another'))).toBeUndefined()
  })

  it('ignores partial, duplicate-id, non-leading, async-mixed, steered and superseded outputs', () => {
    const proof = input()
    const next = identity(2, 'next')
    const first = proof.observe(request())!
    first(call)
    expect(proof.take(next, args)).toBeUndefined()
    const again = proof.observe(request())!
    first(done)
    expect(proof.take(next, args)).toBeUndefined()
    again(call)
    again(call)
    again(done)
    expect(proof.take(next, args)).toBeUndefined()
    const nonLeading = proof.observe(request())!
    nonLeading({ type: 'tool_call', call: createTestToolCall('obs', 'observe', { window_id: crop.window_id }) })
    nonLeading(call)
    nonLeading(done)
    expect(proof.take(next, args)).toBeUndefined()
    const asyncMixed = proof.observe(request())!
    asyncMixed(call)
    asyncMixed({ type: 'tool_call', call: { ...createTestToolCall('bg', 'run_command', {}), async: true } })
    asyncMixed(done)
    expect(proof.take(next, args)).toBeUndefined()
    const steer = proof.observe(request())!
    steer(call)
    steer({ type: 'steering', inputs: [], status: 'applied' })
    steer(done)
    expect(proof.take(next, args)).toBeUndefined()
    let interrupted = false
    const pending = proof.observe(request(), () => interrupted ? 'ERR_ACTION_SUPERSEDED' : undefined)!
    pending(call)
    pending(done)
    interrupted = true
    expect(proof.take(next, args)).toBeUndefined()
  })

  it('binds only the leading point-only click when followed by synchronous tool calls', () => {
    const proof = input()
    const withObserve = proof.observe(request())!
    withObserve(call)
    withObserve({ type: 'tool_call', call: createTestToolCall('obs', 'observe', { window_id: crop.window_id }) })
    withObserve(done)
    expect(proof.take(identity(2, 'next'), args)).toEqual({
      action: 'click', point: args.point, window_id: crop.window_id,
      snapshot_id: crop.snapshot_id, crop_id: crop.crop_id, post_visual_region: region,
    })
    expect(proof.take(identity(2, 'next'), args)).toBeUndefined()

    const twoClicks = proof.observe(request())!
    const secondArgs = { point: [500, 500] }
    twoClicks(call)
    twoClicks({ type: 'tool_call', call: createTestToolCall('second', 'act', secondArgs) })
    twoClicks(done)
    expect(proof.take(identity(2, 'second'), secondArgs)).toBeUndefined()
    expect(proof.take(identity(2, 'next'), args)).toEqual({
      action: 'click', point: args.point, window_id: crop.window_id,
      snapshot_id: crop.snapshot_id, crop_id: crop.crop_id, post_visual_region: region,
    })
    expect(proof.take(identity(2, 'second'), secondArgs)).toBeUndefined()
  })

  it('binds the exact next call once and rejects different owners, steps and arguments', () => {
    const proof = input()
    const accept = proof.observe(request())!
    accept(call)
    accept(done)
    const next = identity(2, 'next')
    for (const id of [identity(3, 'next'), identity(2, 'other'), { ...next, callId: 'legacy' },
      { ...next, sessionId: 'other' }, { ...next, turnId: 'other' }, { ...next, executionId: 'other' }]) {
      expect(proof.take(id, args)).toBeUndefined()
    }
    for (const changed of [{ ...args, modifiers: ['Ctrl'] }, { point: [241, 670] }, { point: [240, NaN] }]) {
      expect(proof.take(next, changed)).toBeUndefined()
    }
    expect(proof.take(next, args)).toEqual({ action: 'click', point: args.point, window_id: crop.window_id,
      snapshot_id: crop.snapshot_id, crop_id: crop.crop_id, post_visual_region: region })
    expect(proof.take(next, args)).toBeUndefined()
  })

  it('supports full-window post_observation point-only continuation without crop_id or post_visual_region', () => {
    const digest = createHash('sha256').update(ONE_PIXEL_PNG_BASE64).digest('hex')
    const proof = DesktopPointInput.forSnapshot(
      identity(1, 'first'),
      { windowId: 'hwnd:0x12', snapshotId: 'snap_1', hasImage: true, sentImageSizePx: [1, 1], effectiveCoordinateMode: 'normalized_1000' },
      'fixture',
      digest,
      () => true,
    )
    const makeReq = (overrides: Record<string, unknown> = {}, data = ONE_PIXEL_PNG_BASE64, callId = 'first') => {
      const result = {
        ok: true,
        capabilityName: 'act',
        data: {
          post_observation: {
            window_id: 'hwnd:0x12',
            snapshot_id: 'snap_1',
            has_image: true,
            coordinate_space: 'normalized_1000',
            next_click: 'point only',
            ...overrides,
          },
        },
      }
      return createTestHarnessModelRequest({ sessionId, turnId, messages: [{ role: 'tool',
        toolResult: { callId, toolName: 'act', status: 'completed', isError: false },
        content: [textPart(JSON.stringify(result)), base64ImagePart({ width: 1, height: 1, data })] }] })
    }
    for (const changed of [{ window_id: 'hwnd:0x13' }, { snapshot_id: 'snap_2' }, { has_image: false },
      { coordinate_space: 'sent_image_px' }, { next_click: null }]) {
      expect(proof.observe(makeReq(changed))).toBeUndefined()
    }
    expect(proof.observe(makeReq({}, 'other-image'))).toBeUndefined()
    const accept = proof.observe(makeReq())!
    accept(call)
    accept(done)
    const next = identity(2, 'next')
    expect(proof.take(next, args)).toEqual({
      action: 'click',
      point: args.point,
      window_id: 'hwnd:0x12',
      snapshot_id: 'snap_1',
    })
    expect(proof.take(next, args)).toBeUndefined()
  })
})
