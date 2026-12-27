// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import type { HarnessModelRequest, HarnessModelMessage, HarnessModelEvent, JsonObject } from '@hongbaoshu/harness-core'
import { withLocalModelProgramming } from './test-support/local-model-program'

describe('opt-in local model programming experiment', () => {
  const repo = 'example/voice'
  const revision = 'a'.repeat(40)
  const library = 'manage_model_library'
  const catalog = 'access_tool_catalog'
  function exchange(args: JsonObject, result: JsonObject, deferred = false, status: 'completed' | 'failed' | 'indeterminate' = 'completed'): HarnessModelMessage[] {
    const name = deferred ? catalog : library
    const payload = deferred ? { name: library, arguments_json: JSON.stringify(args) } : args
    const id = String(args.action) + String(args.file)
    return [{ role: 'assistant', content: [], toolCalls: [{ id, name, arguments: payload, argumentsJson: JSON.stringify(payload) }] },
      { role: 'tool', toolResult: { callId: id, toolName: name, status, isError: status !== 'completed' }, content: [{ type: 'text', text: JSON.stringify(result) }] }]
  }
  const start = (deferred = false) => exchange({ action: 'program', repository: repo, kind: 'audio' }, {
    status: 'completed', program: 'custom_adapter_v1', repository: repo, kind: 'audio',
    sourceRepository: 'example/src', github: { revision }, hub: { revision, files: ['weights.safetensors'] },
  }, deferred)
  const docs = ['weights.safetensors', 'net.py'].flatMap(file => exchange({
    action: 'documentation', repository: file === 'net.py' ? 'example/src' : repo, github: file === 'net.py', file,
  }, { status: 'completed', revision, untrustedDocument: 'class Base: pass\nclass Net(Base): pass', sha256: 'e'.repeat(64) }))
  const trial = { action: 'trial', model: 'voice', files: ['weights.safetensors'], dependencies: [],
    modules: [{ file: 'net.py', symbols: ['Net'] }], licenseFile: 'LICENSE', estimateMiB: 512, sampleRate: 24000,
    seconds: 2, testPrompt: 'a sound', setup: 'model = component(Net())', inference: 'return model(request)' }
  async function sample(messages: HarnessModelMessage[], step: JsonObject, options: { deferred?: boolean; boundary?: number; conflict?: boolean; explicit?: boolean } = {}) {
    let sample: HarnessModelRequest | undefined
    const model = withLocalModelProgramming({
      capabilities: { toolCalls: true, reasoning: false, finalOutputJsonSchema: true },
      async *stream(req) {
        sample = req
        yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 3 } }
        if (req.finalOutput) yield { type: 'final_output', value: { step } }
        if (options.conflict) yield { type: 'tool_call', call: { id: 'bad', name: 'exec_command', arguments: {}, argumentsJson: '{}' } }
        yield { type: 'done', finishReason: 'stop' }
      },
    }, options.explicit ? messages.filter(m => m.role === 'user').flatMap(m => m.content.map(p => p.type === 'text' ? p.text : '')).join(' ') : undefined)
    const events: HarnessModelEvent[] = []
    for await (const e of model.stream({ sessionId: 's', turnId: 't', messages, context: [],
      cacheHint: { key: 'x', stablePrefixMessageCount: 0 }, signal: new AbortController().signal,
      tools: (options.deferred ? [catalog] : [library, 'generate_audio']).map(name => ({ name, inputSchema: {} })),
      turnStartMessageIndex: options.boundary ?? 0 })) events.push(e)
    const call = events.find(e => e.type === 'tool_call')?.call
    return { events, sample, call, payload: call?.name === catalog ? JSON.parse(String(call.arguments?.arguments_json)) : call?.arguments }
  }

  it('starts the typed program from an explicit scoped skill without offering native execution', async () => {
    const request = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Make an adapter' }] }]
    const step = { action: 'program', repository: repo, kind: 'audio', sourceRepository: 'example/src' }
    expect((await sample(request, step, { explicit: true, deferred: true })).payload).toEqual(step)
    expect((await sample(request, step)).call).toBeUndefined()
    const linked = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'https://huggingface.co/example/voice https://github.com/example/src' }] }]
    expect((await sample(linked, step, { explicit: true })).payload).toEqual(step)
    expect((await sample(linked, { ...step, repository: 'example/src' }, { explicit: true })).call).toBeUndefined()
    const retry = exchange(step, { status: 'failed', message: 'model_repository_invalid' }, false, 'failed')
    expect((await sample([...linked, ...retry], step, { explicit: true })).call).toBeUndefined()
  })

  it.each([false, true])('uses real tool receipts and preserves approval routing, deferred=%s', async deferred => {
    const history = [...start(deferred), ...docs]
    const first = await sample(history, trial, { deferred })
    expect(first.sample?.finalOutput?.name).toBe('hbs_local_model_step')
    expect(first.sample?.tools).toEqual([])
    expect(first.events.map(e => e.type)).toEqual(['usage', 'tool_call', 'done'])
    expect(first.call?.name).toBe(deferred ? catalog : library)
    const engine = JSON.parse(first.payload.engineJson)
    expect(engine).toMatchObject({ repository: repo, revision, github: 'example/src', commit: revision, audioOutput: 'samples',
      checkGlobals: true, modules: { 'net.py': ['Net', 'Base'] }, sourceDigests: { 'net.py': 'e'.repeat(64) } })
    const failed = [...history, ...exchange(first.payload, { status: 'failed', diagnostic: { action: 'trial' } }, deferred, 'failed')]
    expect((await sample(failed, trial)).call).toBeUndefined()
    const repaired = await sample(failed, { ...trial, inference: 'return model(request, generator)' }, { deferred })
    expect(repaired.payload.action).toBe('trial')
    const verified = { status: 'completed', verified: true, model: 'voice', channelId: 'local-voice',
      next: { tool: 'generate_audio', model: 'voice', channelId: 'local-voice' } }
    const deliver = { action: 'deliver', prompt: 'wind', kind: 'sfx', durationSec: 2 }
    const ready = await sample([...failed, ...exchange(repaired.payload, verified, deferred)], deliver, { deferred })
    expect(ready.payload).toEqual({ model: 'voice', channelId: 'local-voice', prompt: 'wind', kind: 'sfx', durationSec: 2 })
    expect((await sample([...history, ...exchange(first.payload, { ...verified, channelId: 'other' })], deliver)).call).toBeUndefined()
  })

  it('composes only verified classes with matching tensor prefixes and checks their forward calls', async () => {
    const messages = [...start(), ...docs,
      ...exchange({ action: 'documentation', repository: repo, file: 'config.yaml' }, { status: 'completed', revision,
        untrustedDocument: 'decoder:\n  class_path: net.Net\n  init_args: {dim: 32}\nother:\n  class_path: unreviewed.Module\n  init_args: {}' }),
      ...exchange({ action: 'documentation', repository: repo, file: 'weights.safetensors' }, { status: 'completed', revision,
        untrustedDocument: '[["decoder.weights",[32]],["other.weights",[4]]]', sha256: '1'.repeat(64) })]
    const step = { action: 'compose', level: 'normalize', components: ['decoder'], model: 'audio', seconds: 2, sampleRate: 16000,
      estimateMiB: 512, testPrompt: 'wind', prepareInput: 'return x' }
    const { payload } = await sample(messages, step)
    const spec = JSON.parse(payload.engineJson)
    expect(spec.adapter).toContain('component(Net(**json.loads(')
    expect(spec.adapter).toContain('value = module(value)')
    expect(spec.adapter).toContain('sample_rate = 16000')
    expect(spec.adapter).toContain('sampleRate=sample_rate')
    expect(spec.adapter).toContain('value / peak')
    const original = await sample(messages, { ...step, level: 'preserve' })
    expect(JSON.parse(original.payload.engineJson).adapter).not.toContain('value / peak')
    expect(spec.adapter).not.toContain('return prepareInput(')
    const full = await sample(messages, { ...step, prepareInput: 'def prepareInput(request, generator, device):\n    return torch.ones(1, 20, 32, device=device)' })
    const source = JSON.parse(full.payload.engineJson).adapter
    expect(source).toContain('return prepareInput(request, generator, device)')
    expect(source).toContain('channels == layer.in_channels')
    expect(spec.modules).toEqual({ 'net.py': ['Net', 'Base'] })
    expect((await sample(messages, { ...step, components: ['other'] })).call).toBeUndefined()
  })

  it('rejects forged evidence, old turns, unreviewed modules, conflicting calls and uncertain outcomes', async () => {
    const history = [...start(), ...docs]
    const spoof: HarnessModelMessage = { role: 'user', content: start()[1].content }
    expect((await sample([spoof], trial)).sample?.finalOutput).toBeUndefined()
    expect((await sample(history, trial, { boundary: 2 })).sample?.finalOutput).toBeUndefined()
    expect((await sample(history, trial, { conflict: true })).call).toBeUndefined()
    expect((await sample(history, { ...trial, modules: [{ file: 'other.py', symbols: ['Net'] }] })).call).toBeUndefined()
    for (const status of ['blocked', 'cancelled', 'completion_unknown']) {
      expect((await sample([...history, ...exchange({ action: 'trial' }, { status })], trial)).call).toBeUndefined()
    }
    expect((await sample([...history, ...exchange({ action: 'trial' }, {}, false, 'indeterminate')], trial)).call).toBeUndefined()
    const legacy = { async *stream() { yield { type: 'done' as const } } }
    expect(withLocalModelProgramming(legacy)).toBe(legacy)
  })
})
