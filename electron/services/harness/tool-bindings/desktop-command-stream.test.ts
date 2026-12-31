// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { HarnessToolResult, JsonObject } from '@hongbaoshu/harness-core'
import { DesktopLineDecoder, expandDesktopLines, isIntermediateDesktopLineStream } from '../../computer-use/desktop-lines'
import { desktopCommandStream } from './desktop-command-stream'

const header = { window_id: 'hwnd:0x12', live_frame: 'bound' }
const lines = ['click 100 500', 'drag 120 300 800 900', 'click 450 400']
const args = { ...header, lines }
const wire = JSON.stringify(args)
const call = { name: 'act', id: 'x', arguments: args, argumentsJson: wire }
function outcome(n: number, count: number): HarnessToolResult {
  const data = { status: 'ok', delivery: 'delivered_unverified', retry: 'unsafe',
    completed_steps: count, total_steps: count, post_observation: { window_id: header.window_id, snapshot_id: 'snap_' + n } }
  return { status: 'completed', content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }], metadata: { hbsProgramData: data } }
}

function make(guard: () => (() => boolean) | undefined = () => () => true) {
  let n = 0
  const execute = vi.fn(async (v: JsonObject): Promise<HarnessToolResult> => outcome(++n, (v.lines as string[]).length))
  const controller = new AbortController()
  const stream = desktopCommandStream({ sessionId: 's', turnId: 't', modelTurn: 1, callId: 'x', signal: controller.signal, execute }, guard)!
  return { execute, stream, controller }
}

describe('window action lines', () => {
  it('parses every split without committing an unterminated line or the final item', () => {
    for (let i = 0; i <= wire.length; i++) {
      const parser = new DesktopLineDecoder()
      parser.append(wire.slice(0, i))
      expect(parser.committed).toBe(lines.slice(0, -1).filter(line => i >= wire.indexOf(line) + line.length + 2).length)
      parser.append(wire.slice(i))
      expect(parser.matches(args)).toBe(true)
    }
  })

  it('allows a trailing display title but refuses rewritten fields or a second key', () => {
    const titled = { ...args, title: 'Select "New" items' }
    const decoder = new DesktopLineDecoder()
    for (const c of JSON.stringify(titled)) {
      decoder.append(c)
      expect(decoder.invalid).toBe(false)
    }
    expect(decoder.matches(titled)).toBe(true)
    expect(decoder.matches({ ...titled, title: 'Changed' })).toBe(false)
    for (const tail of [',"title":"a","title":"b"}', ',"window_id":"hwnd:0x12"}', ',"action":"click"}']) {
      const invalid = new DesktopLineDecoder()
      invalid.append(wire.slice(0, -1) + tail)
      expect(invalid.matches({ ...args, title: 'b' })).toBe(false)
    }
  })

  it('expands before approval, requires exactly one anchor and rejects non-independent steps', () => {
    expect(expandDesktopLines(args)).toEqual({ ...header, batch: [
      { action: 'click', point: [100, 500] }, { action: 'drag', point: [120, 300], to_point: [800, 900] },
      { action: 'click', point: [450, 400] },
    ] })
    for (const extra of [{ lines: [] }, { lines: ['click 10 20', 'type hello'] }, { lines: ['click 1001 0'] },
      { lines: ['click 20 70\npress Enter'] }, { lines: ['drag 1 2 3'] }, { lines: ['click Infinity 0'] },
      { snapshot_id: 'snap_2' }, { window_id: 'monitor:screen' }, { batch: [] }, { unique_points: true },
      { action: 'click' }, { post_wait: {} }, { live_frame: '' }]) {
      expect(expandDesktopLines({ ...args, ...extra })).toBeUndefined()
    }
  })

  it('runs only complete units, serializes snapshots, and settles with original order and total', async () => {
    const { execute, stream } = make()
    for (const c of wire) stream.append(c)
    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenNthCalledWith(1, { ...header, lines: lines.slice(0, 1) })
    const result = await stream.finish(call)
    expect(result.status).toBe('completed')
    expect(execute.mock.calls.flatMap(([v]) => v.lines)).toEqual(lines)
    expect(execute.mock.calls[1]![0]).toMatchObject({ snapshot_id: 'snap_1' })
    expect(execute.mock.calls[1]![0]).not.toHaveProperty('live_frame')
    expect(result.metadata?.hbsProgramData).toMatchObject({ completed_steps: 3, retry: 'unsafe' })
  })

  it('marks intermediate chunks across argument cloning and clears the mark for the final chunk', async () => {
    const intermediateFlags: boolean[] = []
    let n = 0
    const execute = vi.fn(async (v: JsonObject): Promise<HarnessToolResult> => {
      const cloned = JSON.parse(JSON.stringify(v)) as JsonObject
      const partCallId = `x/part/${++n}`
      intermediateFlags.push(isIntermediateDesktopLineStream('s', 't', partCallId))
      expect(cloned).not.toBe(v)
      return outcome(n, (cloned.lines as string[]).length)
    })
    const controller = new AbortController()
    const stream = desktopCommandStream(
      { sessionId: 's', turnId: 't', modelTurn: 1, callId: 'x', signal: controller.signal, execute },
      () => () => true,
    )!
    for (const c of wire) stream.append(c)
    const result = await stream.finish(call)
    expect(result.status).toBe('completed')
    expect(intermediateFlags).toEqual([true, false])
    expect(isIntermediateDesktopLineStream('s', 't', 'x/part/1')).toBe(false)
  })

  it('streams snapshot_id lines immediately and advances snapshot ids across chunks', async () => {
    const snapHeader = { window_id: 'hwnd:0x12', snapshot_id: 'snap_0', title: '按顺序点击数字' }
    const snapArgs = { ...snapHeader, lines }
    const snapWire = JSON.stringify(snapArgs)
    const { execute, stream } = make()
    for (const c of snapWire) stream.append(c)
    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenNthCalledWith(1, { ...snapHeader, lines: lines.slice(0, 1) })
    const result = await stream.finish({ name: 'act', id: 'x', arguments: snapArgs, argumentsJson: snapWire })
    expect(result.status).toBe('completed')
    expect(execute.mock.calls.flatMap(([v]) => v.lines)).toEqual(lines)
    expect(execute.mock.calls[1]![0]).toMatchObject({ window_id: 'hwnd:0x12', snapshot_id: 'snap_1', title: '按顺序点击数字' })
    expect(result.metadata?.hbsProgramData).toMatchObject({ completed_steps: 3, retry: 'unsafe' })
  })

  it('stops snapshot_id streaming if the sidecar fails to advance past the initial snapshot_id', async () => {
    const snapHeader = { window_id: 'hwnd:0x12', snapshot_id: 'snap_1' }
    const snapArgs = { ...snapHeader, lines }
    const snapWire = JSON.stringify(snapArgs)
    const { execute, stream } = make()
    for (const c of snapWire) stream.append(c)
    const result = await stream.finish({ name: 'act', id: 'x', arguments: snapArgs, argumentsJson: snapWire })
    expect(result.status).toBe('failed')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('leaves ordinary and non-approved batches inert until the normal approval path', async () => {
    for (const input of ['{"batch":[', '{"lines":["click 100 100",', JSON.stringify({ ...args, snapshot_id: 's' })]) {
      const { execute, stream } = make(() => undefined)
      stream.append(input)
      await stream.cancel()
      expect(execute).not.toHaveBeenCalled()
    }
  })

  it.each(['stop', 'grant', 'changed', 'failure', 'missing'] as const)('does not replay or flush queued commands on %s', async mode => {
    let active = true
    const { execute, stream, controller } = make(() => () => active)
    if (mode === 'failure') execute.mockResolvedValueOnce({ status: 'failed', content: [] })
    if (mode === 'missing') execute.mockResolvedValueOnce({ status: 'completed', content: [] })
    for (const c of wire) stream.append(c)
    if (mode === 'grant') active = false
    if (mode === 'stop') controller.abort()
    const result = await stream.finish(mode === 'changed' ? { ...call, arguments: { ...args, lines: [...lines].reverse() } } : call)
    expect(result.status).toBe('failed')
    expect(result.retryable).toBe(false)
    expect(execute).toHaveBeenCalledOnce()
  })
})
