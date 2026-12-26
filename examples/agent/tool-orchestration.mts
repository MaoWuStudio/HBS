// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createHarnessToolLoop, type HarnessToolCall } from '@hongbaoshu/harness-core'

// A host with its own model loop can schedule one response at a time.
const events: string[] = []
const loop = createHarnessToolLoop({
  sessionId: 'warehouse',
  turnId: 'check-stock',
  tools: [
    {
      name: 'readStock',
      concurrency: 'parallel_safe',
      inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
      async execute({ arguments: { sku } }) {
        events.push('start ' + sku)
        await setImmediate()
        events.push('finish ' + sku)
        return { status: 'completed', content: [{ type: 'text', text: sku + ' in stock' }] }
      },
    },
    {
      name: 'recordCheck',
      concurrency: 'serial',
      inputSchema: { type: 'object', properties: {} },
      execute() {
        events.push('record')
        return { status: 'completed', content: [{ type: 'text', text: 'recorded' }] }
      },
    },
  ],
})

const lease = loop.beginModelTurn()
const calls: HarnessToolCall[] = [
  { id: '1', name: 'readStock', arguments: { sku: 'A' }, argumentsJson: '{"sku":"A"}' },
  { id: '2', name: 'readStock', arguments: { sku: 'B' }, argumentsJson: '{"sku":"B"}' },
  { id: '3', name: 'recordCheck', arguments: {}, argumentsJson: '{}' },
]
const batch = await loop.acceptToolCalls(lease, calls)
assert.equal(batch.executionMode, 'mixed')
assert.deepEqual(batch.settlements.map(item => item.result.status), ['completed', 'completed', 'completed'])

// Only this live lease reuses the result. Persist side effects in the host for crash recovery.
assert.equal(await loop.acceptToolCalls(lease, calls), batch)
assert.deepEqual(events.slice(0, 2).sort(), ['start A', 'start B'])
assert.deepEqual(events.slice(2, 4).sort(), ['finish A', 'finish B'])
assert.deepEqual(events.slice(4), ['record'])
console.log('Two parallel reads, one serial write')
