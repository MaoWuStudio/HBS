// SPDX-License-Identifier: MPL-2.0
import assert from 'node:assert/strict'
import type Anthropic from '@anthropic-ai/sdk'
import { createHarnessCore, type HarnessEvent, type HarnessModel, type HarnessModelEvent, type HarnessTool } from '@hongbaoshu/harness-core'
import type { ProviderConfig } from '../../ai/types'
import { createAnthropicHarnessModel } from '../../providers/anthropic/anthropic-harness-model'
import { createResponsesHarnessModel } from '../../providers/openai-responses/harness-model'
import type { OpenAIResponsesStreamEvent } from '../../providers/openai-responses'
import { createOpenAICompatibleHarnessModel, type OpenAICompatibleHarnessModelClient } from '../../providers/openai-compatible/openai-compatible-harness-model'
import { createHbsHarnessToolResolver } from '../../harness/chat/hbs-harness-tool-resolver'
import { createHbsHarnessProgrammaticTools } from '../../harness/chat/hbs-harness-programmatic-tools'
import { DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS } from '@shared/tools/desktopBuiltinToolModelDefinitions'

const code = `const record = await tools.hbs.lookup({ value: 'first' });
await tools.hbs.edit({ path: record.data.path, edits: [
  { old_string: 'alpha', new_string: 'first' }, { old_string: 'first', new_string: 'done' }
] });
return { count: record.data.items.length, resultRef: record.resultRef };`

function modelFixture(protocol: string, requests: string[]): HarnessModel {
  const config: ProviderConfig = { provider: protocol === 'google' ? 'google' : protocol === 'anthropic' ? 'anthropic' : 'openai',
    model: protocol === 'google' ? 'gemini-compatible' : protocol === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-6',
    apiKey: 'fixture-key', baseUrl: 'https://provider.example/v1', maxTokens: 1024 }
  const getConfig = () => config
  const registerAbortController = () => () => {}
  if (protocol === 'anthropic') return createAnthropicHarnessModel({ getConfig, registerAbortController, getTransport: () => ({
    stream(wire) {
      const first = requests.length === 0
      requests.push(JSON.stringify(wire))
      return { async *[Symbol.asyncIterator]() { /* final message is the transport fixture */ }, finalMessage: async () => ({
        id: `msg-${requests.length}`, type: 'message', role: 'assistant', model: config.model,
        content: first ? [{ type: 'tool_use', id: 'outer', name: 'run_tool_script', input: { code } }] : [{ type: 'text', text: 'One record.' }],
        stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      }) as Anthropic.Messages.Message }
    },
  }) })
  if (protocol === 'responses') return createResponsesHarnessModel({ getConfig, registerAbortController, getTransport: () => ({
    stream(wire) {
      const first = requests.length === 0
      requests.push(JSON.stringify(wire))
      const output = first ? [{ id: 'item-outer', type: 'function_call', call_id: 'outer', name: 'run_tool_script', arguments: JSON.stringify({ code }), status: 'completed' }]
        : [{ id: 'message', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'One record.', annotations: [] }] }]
      return Promise.resolve({ async *[Symbol.asyncIterator]() {
        yield { type: 'response.completed', sequence_number: 1, response: {
          id: `response-${requests.length}`, object: 'response', created_at: 0, model: config.model,
          output, output_text: first ? '' : 'One record.', status: 'completed', error: null, incomplete_details: null,
        } } as unknown as OpenAIResponsesStreamEvent
      } })
    },
  }) })
  return createOpenAICompatibleHarnessModel({ getConfig, registerAbortController, getClient: () => ({ chat: { completions: {
    create(wire: Record<string, unknown>) {
      const first = requests.length === 0
      requests.push(JSON.stringify(wire))
      return Promise.resolve({ async *[Symbol.asyncIterator]() {
        yield { id: `response-${requests.length}`, choices: [{ index: 0, finish_reason: first ? 'tool_calls' : 'stop', delta: first ? {
          tool_calls: [{ index: 0, id: 'outer', type: 'function', function: { name: 'run_tool_script', arguments: JSON.stringify({ code }) },
            ...(protocol === 'google' ? { extra_content: { google: { thought_signature: 'fixture-signature' } } } : {}) }],
        } : { content: 'One record.' } }] }
      } })
    },
  } } }) as unknown as OpenAICompatibleHarnessModelClient })
}

export async function smokeProgrammaticProviders() {
  const measurements: Array<{ protocol: string; requests: number; leafExecutions: number; finalRequestBytes: number }> = []
  for (const protocol of ['anthropic', 'responses', 'chat-completions', 'google']) {
    const requests: string[] = []
    let executions = 0
    const core = createHarnessCore({ model: modelFixture(protocol, requests), config: { toolLoop: { maxToolExecutions: 2 } }, resolveTools: async context => {
      const resolver = createHbsHarnessToolResolver({ sessionId: context.sessionId, turnId: context.turnId,
        registrations: [{ capabilityId: 'fixture:lookup', concurrency: 'parallel_safe', definition: {
          name: 'lookup', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        } }, { capabilityId: 'fixture:edit', definition: { name: 'edit', description: DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS.file_edit.description,
          inputSchema: DESKTOP_BUILTIN_TOOL_MODEL_DEFINITIONS.file_edit.createParameters() as HarnessTool['inputSchema'] } }],
        executionPort: { execute(request) {
          executions += 1
          if (request.toolName === 'edit') {
            assert.deepEqual(request.arguments.edits, [{ old_string: 'alpha', new_string: 'first' }, { old_string: 'first', new_string: 'done' }])
            return { status: 'completed', content: [{ type: 'text', text: 'Edited once.' }] }
          }
          return { status: 'completed', content: [{ type: 'text', text: 'retained-intermediate-only:'.repeat(1000) }], programData: { path: 'notes.txt', items: [{ value: 'one' }] } }
        } } })
      const leaves = await resolver(context)
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: `ptc-${protocol}`, message: [{ type: 'text', text: 'Read and edit, then count.' }] })) events.push(event)
    assert.equal(events.at(-1)?.type, 'turn_completed', JSON.stringify(events.at(-1)))
    assert.equal(executions, 2)
    assert.equal(requests.length, 2)
    assert.ok(requests[0]!.includes('"edits"') && requests[0]!.includes('"old_string"'))
    assert.ok(!requests[1]!.includes('retained-intermediate-only:'))
    assert.ok(!requests[1]!.includes('"ptc_'))
    assert.equal(events.filter(event => event.type === 'tool_result' && event.parentCallId === 'outer').length, 2)
    const session = await core.getSession(`ptc-${protocol}`)
    assert.ok(session!.messages.some(message => message.modelVisibility === 'history_only' && JSON.stringify(message.content).includes('retained-intermediate-only:')))
    measurements.push({ protocol, requests: requests.length, leafExecutions: executions, finalRequestBytes: Buffer.byteLength(requests[1]!) })
  }
  console.log(JSON.stringify({ programmaticProviders: measurements }))
}

export async function measureProgrammaticWorkloads() {
  const measurements: Array<Record<string, string | number>> = []
  for (const workload of ['independent', 'dependent', 'single']) for (const mode of ['native', 'program']) {
    let modelRequests = 0, inputBytes = 0, leafExecutions = 0
    const payload = workload === 'single' ? 'ok' : 'retained-data'.repeat(1000)
    const lookup: HarnessTool = { name: 'lookup', concurrency: 'parallel_safe',
      inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false },
      execute: context => {
        leafExecutions += 1
        const data = { next: Number(context.arguments.index) + 1, payload }
        return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(data) }], metadata: { hbsProgramData: data } }
      } }
    const program = workload === 'independent'
      ? 'const results = await Promise.allSettled([1, 2, 3].map(index => tools.hbs.lookup({index}))); return {count: results.length};'
      : workload === 'dependent'
        ? 'const first = await tools.hbs.lookup({index:1}); await tools.hbs.lookup({index:first.data.next}); return {count:2};'
        : 'await tools.hbs.lookup({index:1}); return {count:1};'
    const started = performance.now()
    const core = createHarnessCore({ config: { context: { defaultContextWindowTokens: 128_000 } }, tools: [lookup, ...createHbsHarnessProgrammaticTools([lookup])], model: { async *stream(request): AsyncGenerator<HarnessModelEvent> {
      modelRequests += 1
      inputBytes += Buffer.byteLength(JSON.stringify({ messages: request.messages, tools: request.tools }))
      const toolPhase = mode === 'native' && workload === 'dependent' ? modelRequests <= 2 : modelRequests === 1
      if (!toolPhase) { yield { type: 'text_delta', delta: 'Done.' }; yield { type: 'done' }; return }
      if (mode === 'program') yield { type: 'tool_call', call: { id: 'program', name: 'run_tool_script', arguments: { code: program }, argumentsJson: JSON.stringify({ code: program }) } }
      else {
        const indexes = workload === 'independent' ? [1, 2, 3] : [modelRequests]
        for (const index of indexes) yield { type: 'tool_call', call: { id: `read-${index}`, name: 'lookup', arguments: { index }, argumentsJson: JSON.stringify({ index }) } }
      }
      yield { type: 'done', finishReason: 'tool_calls' }
    } } })
    for await (const _event of core.runTurn({ sessionId: `${workload}-${mode}`, message: [{ type: 'text', text: workload }] })) { /* consume */ }
    assert.equal(modelRequests, mode === 'native' && workload === 'dependent' ? 3 : 2)
    assert.equal(leafExecutions, workload === 'independent' ? 3 : workload === 'dependent' ? 2 : 1)
    measurements.push({ workload, mode, modelRequests, leafExecutions, coreInputJsonBytes: inputBytes, localElapsedMs: Math.round(performance.now() - started) })
  }
  console.log(JSON.stringify({ orchestrationFixtureContextTokens: 128_000, orchestrationMeasurements: measurements }))
}

export async function smokeProgrammaticCoreCancellation() {
  const controller = new AbortController()
  let entered!: () => void
  const busy = new Promise<void>(resolve => { entered = resolve })
  let modelRequests = 0
  const leaf: HarnessTool = { name: 'lookup', concurrency: 'parallel_safe',
    inputSchema: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'], additionalProperties: false },
    execute: context => {
      if (context.arguments.index === 2) entered()
      return { status: 'completed', content: [{ type: 'text', text: 'observed' }] }
    } }
  const core = createHarnessCore({ tools: [leaf, ...createHbsHarnessProgrammaticTools([leaf])], model: { async *stream() {
    modelRequests += 1
    const code = 'await tools.hbs.lookup({index:1}); void tools.hbs.lookup({index:2}); while (true) {}'
    yield { type: 'tool_call', call: { id: 'program', name: 'run_tool_script', arguments: { code }, argumentsJson: JSON.stringify({ code }) } }
    yield { type: 'done', finishReason: 'tool_calls' }
  } } })
  const events: HarnessEvent[] = []
  const running = (async () => { for await (const event of core.runTurn({ sessionId: 'cancel-guest', signal: controller.signal, message: [{ type: 'text', text: 'Observe.' }] })) events.push(event) })()
  await busy
  controller.abort('user stop')
  await running
  assert.equal(events.at(-1)?.type, 'turn_cancelled')
  assert.equal(modelRequests, 1)
  assert.ok(events.some(event => event.type === 'tool_result' && event.parentCallId === 'program' && event.result.status === 'completed'))
}
