// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { canRetryAfterElevation, desktopDeliveryReceipt } from '../../computer-use/desktop-delivery'
import { boundObserveElementsText, MAX_OBSERVE_ELEMENTS_TEXT_BYTES } from '../../computer-use/desktop-observation-text'
import { LiveDelegationReceipts } from '../live-delegation-receipts'
import { LiveShareState } from '../live-share-state'
import { LiveWatchState } from '../live-watch-state'

// These are in-memory Host operations. There is no capture, codec, provider,
// permission transaction or native input in this workload.
const sessionId = 'fixture'
const callId = 'call'
const owner = { sessionId, rootSessionId: sessionId, actorKind: 'chat' as const, actorLabel: 'Fixture' }
const target = { sourceKind: 'window' as const, windowId: 'hwnd:0x42' }
const frame = { ...target, width: 1, height: 1, mimeType: 'image/png' as const,
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' }

function controlTree(count: number) {
  const lines = Array.from({ length: count }, (_, i) => {
    const name = i === count - 1 ? '"保存" {focused}' : '"列表项目 ' + i + '"'
    return '@snap_a:' + (i + 1) + ' [button] [10,20,240,40] ' + name
  })
  return ['<untrusted_ui_content>', ...lines, '</untrusted_ui_content>'].join('\n')
}

function sample(controls: string, capturedAt: number) {
  const share = new LiveShareState(() => ({ owner, callId }), () => false)
  const watch = new LiveWatchState({
    publish() {}, sync() {}, hasCallFrame: id => !!share.latest(sessionId, id),
  })
  const receipts = new LiveDelegationReceipts()
  const requestId = 'request'
  let deliveries = 0
  const started = performance.now()
  share.authorizeSource(callId, target)
  share.tap({ callId, frame: { ...frame, capturedAt } })
  const current = share.latest(sessionId, callId)
  assert.ok(current)
  share.markAttachedInput(sessionId, requestId, current, true)
  const token = share.windowInputToken(sessionId, requestId, callId)
  const binding = share.bindWindowInput(sessionId, requestId, target.windowId, token)
  assert.ok(binding)
  assert.equal(binding.consume(), true)
  assert.equal(binding.consume(), false)
  const bound = performance.now()

  const lease = watch.beginWatch({ owner, target, condition: 'saved', blocking: false, collect: true,
    independent: false, source: { callId, frame: current } })
  assert.ok(lease.ok)
  const { watchId } = lease.projection
  assert.ok(watch.hit(watchId, 'saved', callId))
  assert.equal(watch.collection(sessionId, watchId)?.event?.frame, current)
  const observed = performance.now()

  const link = receipts.beginClient()
  const reply = { callId, requestId, kind: 'completed' as const, status: 'completed' as const, summary: 'saved', triggerVoiceResponse: true }
  assert.ok(receipts.observe(reply))
  receipts.forward(reply, () => { deliveries++ })
  assert.equal(deliveries, 0)
  link(requestId)
  assert.equal(deliveries, 1)
  assert.equal(receipts.observe(reply), false)
  const partial = { delivery: 'not_delivered', completed_steps: 1, retry: 'safe', error_code: 'ERR_UIPI_ELEVATION_REQUIRED' }
  assert.equal(canRetryAfterElevation({ errorCode: partial.error_code, data: partial }), false)
  assert.equal(desktopDeliveryReceipt('act', 'failed', partial).payloadData.retryable, false)
  const settled = performance.now()

  const projection = boundObserveElementsText(controls)
  const projected = performance.now()
  assert.ok(projection.text.includes('"保存" {focused}'))
  assert.ok(projection.retainedBytes <= MAX_OBSERVE_ELEMENTS_TEXT_BYTES)
  assert.equal(projection.truncated, Buffer.byteLength(controls) > MAX_OBSERVE_ELEMENTS_TEXT_BYTES)

  const next = watch.beginWatch({ owner, target, condition: 'next', blocking: false, collect: true, independent: true })
  assert.ok(next.ok)
  watch.watchFrame(next.projection.watchId, current)
  const stopping = performance.now()
  watch.revoke(sessionId)
  share.clear(callId)
  const stopped = performance.now()
  assert.ok(next.signal.aborted)
  assert.equal(watch.projection, undefined)
  assert.equal(watch.collection(sessionId, next.projection.watchId), undefined)
  assert.equal(share.latest(sessionId, callId), undefined)
  return {
    frameBindingMs: bound - started, watchReportMs: observed - bound, receiptMs: settled - observed,
    observationTextMs: projected - settled, revokeMs: stopped - stopping,
  }
}

export function runLiveDesktop(plan: { samples: number; warmup: number }) {
  return [64, 2048].map(count => {
    const controls = controlTree(count)
    const samples = []
    for (let i = 0; i < plan.warmup + plan.samples; i++) {
      const row = sample(controls, i + 1)
      if (i >= plan.warmup) samples.push(row)
    }
    return { count, samples }
  })
}
