// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createHarnessToolLoop,
  createInMemoryHarnessStorage,
  HARNESS_TOOL_SIZED_IMAGE_INDICES,
  readToolSizedImageHint,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessTool,
  type HarnessToolExecutionContext,
  type HarnessToolResolverContext,
  type HarnessToolResult,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { AGENT_TASK_TOOL_NAMES } from '@shared/agents/agentTaskTools'
import { readToolCallApprovalReview, readToolCallDisplayJsonFromMetadata } from '@shared/runtime/readback/toolCallDisplay'
import { formatToolDisplayName } from '@shared/tools/toolUserPresentation'
import { STAGE_WORKFLOW_TOOL_NAMES } from '@shared/workflows/stageWorkflows'
import { resolveCapabilityPolicy } from '@shared/workspace/capabilityPolicy'

vi.mock('../../tools/programmatic/programmatic-runtime', () => ({ runProgrammaticCode: vi.fn() }))

import { buildDirectApiToolLoopGuidance } from '../../ai/direct-api-host-tool-guidance'
import { reportApprovalReview } from '../../tools/permissions/approval-review-display'
import { ProgrammaticToolError } from '../../tools/programmatic/programmatic-protocol'
import { runProgrammaticCode } from '../../tools/programmatic/programmatic-runtime'
import { projectHbsCoreChatRuntimeToolCatalog } from './chat-tool-catalog-projection'
import { createHbsFileEditingTools } from './file-editing-tools'
import { bindAsyncMediaReview } from './media-read-tool'
import { createHbsHarnessInteractionTools } from './interaction-tools'
import {
  createDeferredHostedTools,
  createHbsProgrammaticCatalog,
  isProgrammaticToolCandidate,
  projectToolAccessDefinitions,
  secretaryDeferredTools,
  toolPolicyAllows,
} from './programmatic-catalog'
import { createHbsHarnessProgrammaticTools } from './programmatic-tools'
import {
  createHbsHarnessToolResolver,
  projectHbsHostToolOutcomeToHarnessToolResult,
  type HbsHarnessToolExecutionPort,
  type HbsHarnessToolExecutionRequest,
  type HbsHarnessToolHostOutcome,
  type HbsHarnessToolRegistration,
} from './tool-resolver'

describe('HBS programmatic tool admission and data projection', () => {
  it('sends only a scoped invitation without starting capture or admitting a different session', async () => {
    const { inviteCallTool } = await import('./live-call-tool')
    const send = vi.fn(() => true)
    const invite = inviteCallTool('chat', send)
    const context = { sessionId: 'chat', turnId: 't', modelTurn: 1, callId: 'invite',
      arguments: { video: 'share_window', query: 'Steam' }, signal: new AbortController().signal }
    expect(await invite.execute({ ...context, sessionId: 'other' })).toMatchObject({ status: 'failed' })
    expect(await invite.execute({ ...context, arguments: { video: 'auto' } })).toMatchObject({ status: 'failed' })
    expect(send).not.toHaveBeenCalled()
    expect(await invite.execute(context)).toMatchObject({ status: 'completed' })
    expect(send).toHaveBeenCalledWith({ type: 'invite-call', sessionId: 'chat', request: { action: 'share_window', query: 'Steam' } })
  })

  it('defers only selected hosted profiles and keeps catalog activation scoped to one turn', async () => {
    const selection = { capability: 'web.search', profileId: 'test:search', wireName: 'alternate_search', compatibility: 'supported', options: {} } as const
    const live = { liveLeanDisclosure: true }
    expect(createDeferredHostedTools([], live)).toBeUndefined()
    expect(createDeferredHostedTools([selection], {})).toBeUndefined()
    expect(createDeferredHostedTools([selection], { ...live, capabilityPolicy: resolveCapabilityPolicy([
      { id: 'web_search', kind: 'tool', surface: 'chat', timing: 'start' },
    ], [], 'chat') })).toBeUndefined()
    const state = createDeferredHostedTools([selection], live)!
    const catalog = createHbsHarnessProgrammaticTools([], false, false, undefined, undefined, false, undefined, state)[0]!
    const ctx = { sessionId: 's', turnId: 't', modelTurn: 1, signal: new AbortController().signal }
    expect(await catalog.execute({ ...ctx, callId: 'list', arguments: { query: 'web_search' } }))
      .toMatchObject({ status: 'completed', content: [{ text: '["web_search"]' }] })
    expect(state.isPending(selection.profileId)).toBe(true)
    expect(await catalog.execute({ ...ctx, callId: 'select', arguments: { names: ['web_search'] } }))
      .toMatchObject({ status: 'completed', content: [{ text: expect.stringContaining('"executed":false') }] })
    expect(state.isPending(selection.profileId)).toBe(false)
    expect(createDeferredHostedTools([selection], live)!.isPending(selection.profileId)).toBe(true)
  })

  it('promotes admitted live controls without overriding explicit lookup and off choices', async () => {
    const { liveCallDisclosure, liveCallTools } = await import('./live-call-tool')
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { liveVoiceSessionManager } = await import('../../voice/live-voice-session-service')
    const sessionId = 'speaking'
    const end = vi.spyOn(liveVoiceSessionManager, 'requestCallHangup').mockResolvedValue(true)
    const { callId } = await livePerception.start({ actorKind: 'secretary', actorLabel: '助手', sessionId, rootSessionId: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true)
    try {
      const options = liveCallDisclosure(sessionId)
      const capabilityPolicy = resolveCapabilityPolicy([
        { id: 'observe', kind: 'tool', surface: 'chat', timing: 'lookup' },
        { id: 'act', kind: 'tool', surface: 'chat', enabled: false },
      ], [], 'chat')
      for (const name of ['act', 'observe', 'inspect_visual', 'window_manage', 'end_voice_call', 'live_watch']) {
        expect(isProgrammaticToolCandidate({ name }, options)).toBe(false)
      }
      expect(isProgrammaticToolCandidate({ name: 'observe' }, { ...options, capabilityPolicy })).toBe(true)
      expect(toolPolicyAllows(capabilityPolicy, 'act')).toBe(false)
      expect(secretaryDeferredTools(['act', 'observe', 'live_watch'], true, { ...options, capabilityPolicy })).toEqual(['observe'])
      expect(liveCallTools('other', callId)).toEqual([])
      const tool = liveCallTools(sessionId, callId)[0]!
      const context = { sessionId, turnId: 't', modelTurn: 1, callId: 'hangup', arguments: {}, signal: new AbortController().signal }
      expect(await tool.execute(context)).toMatchObject({ status: 'completed' })
      expect(end).toHaveBeenCalledWith(sessionId, callId)
      livePerception.event({ type: 'remote_hangup_requested', callId: callId! })
      expect(await tool.execute(context)).toMatchObject({ content: [{ text: expect.stringContaining('ending') }] })
      livePerception.end(callId!, true, true)
      expect(await tool.execute(context)).toMatchObject({ content: [{ text: expect.stringContaining('already_ended') }] })
      expect(liveCallDisclosure(sessionId)).toEqual({})
      await expect(tool.execute({ ...context, sessionId: 'other' })).rejects.toThrow('live_call_expired')
      const next = await livePerception.start({ actorKind: 'secretary', actorLabel: '助手', sessionId, rootSessionId: sessionId },
        false, async id => ({ ok: true, callId: id }), async () => true)
      try {
        await expect(tool.execute(context)).rejects.toThrow('live_call_expired')
        expect(end).toHaveBeenCalledTimes(1)
      } finally { livePerception.end(next.callId!) }
      await expect(tool.execute(context)).rejects.toThrow('live_call_expired')
      expect(liveCallTools(sessionId, callId)).toEqual([])
    } finally { livePerception.end(callId!); end.mockRestore() }
  })

  it('defers coding/browser/subagent tools under pinned liveLeanDisclosure while keeping desktop tools, catalog entrypoints and explicit start overrides direct', async () => {
    const {
      LIVE_LEAN_DISCLOSURE_METADATA_KEY,
      isLiveLeanDisclosurePinned,
      liveCallDisclosure,
    } = await import('./live-call-tool')
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const { discoverTurnTools } = await import('./tool-discovery')
    const sessionId = 'lean-live'
    const pinnedMeta = { [LIVE_LEAN_DISCLOSURE_METADATA_KEY]: true }
    expect(isLiveLeanDisclosurePinned({})).toBe(false)
    expect(isLiveLeanDisclosurePinned(pinnedMeta)).toBe(true)
    const { callId } = await livePerception.start({ actorKind: 'secretary', actorLabel: '助手', sessionId, rootSessionId: sessionId },
      false, async id => ({ ok: true, callId: id }), async () => true)
    try {
      const capabilityPolicy = resolveCapabilityPolicy([
        { id: 'file_read', kind: 'tool', surface: 'chat', timing: 'start' },
        { id: 'observe', kind: 'tool', surface: 'chat', timing: 'lookup' },
      ], [], 'chat')
      const options = { ...liveCallDisclosure(sessionId), liveLeanDisclosure: true as const }
      for (const name of ['window_manage', 'observe', 'act', 'inspect_visual', 'live_watch', 'end_voice_call',
        'ask_user_question', 'skills_read', 'access_tool_catalog', 'run_tool_script', 'read_tool_result', 'wait_for_tools']) {
        expect(isProgrammaticToolCandidate({ name }, options), name).toBe(false)
      }
      for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'exec_command', 'control_command',
        'web_search', 'web_fetch', 'browser', 'todo_write', 'dispatch_agent_task', 'wait_for_activity', 'read_task_result']) {
        expect(isProgrammaticToolCandidate({ name }, options), name).toBe(true)
      }
      expect(isProgrammaticToolCandidate({ name: 'read' }, { ...options, capabilityPolicy })).toBe(false)
      expect(isProgrammaticToolCandidate({ name: 'observe' }, { ...options, capabilityPolicy })).toBe(true)

      const noPromote = discoverTurnTools({
        text: '请帮我生成图片',
        surface: 'chat',
        preferences: { mode: 'dynamic', surfaces: {}, rules: [], reduceRepeats: false, marketplace: false, autoSync: false },
        deferred: ['generate_image'],
        direct: ['act', 'observe'],
        allowDynamicPromotion: false,
        publicHints: () => [],
        market: () => [],
        platform: 'win32',
      })
      expect(noPromote.promotedTool).toBeUndefined()
      expect(noPromote.context[0]?.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('access_tool_catalog') })
    } finally { livePerception.end(callId!) }
    expect(isLiveLeanDisclosurePinned(pinnedMeta)).toBe(true)
  })

  const browserLookup = { capabilityPolicy: resolveCapabilityPolicy([
    { id: 'browser', kind: 'tool', surface: 'chat', timing: 'lookup' },
  ], [], 'chat') }
  describe.each([true, false])('visual catalog with scripts enabled=%s', runCodeEnabled => {
    it.each(['browser', 'act', 'generate_image'])('loads only %s and executes it through the admitted leaf', async selected => {
      const names = ['browser', 'present_browser', 'window_manage', 'observe', 'inspect_visual', 'act', 'generate_image']
      const execute = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [{ type: 'text', text: 'Selected tool completed.' }] }))
      const leaves = names.map(name => ({ name, description: `Full instructions for ${name}.`,
        inputSchema: { type: 'object' as const, properties: { [`field_${name}`]: { type: 'string' as const } }, required: [`field_${name}`] },
        modelVisibility: isProgrammaticToolCandidate({ name }, browserLookup) ? 'programmatic' as const : 'direct' as const, execute }))
      const args = { [`field_${selected}`]: 'chosen' }
      const entry = runCodeEnabled ? 'run_tool_script' : 'access_tool_catalog'
      vi.mocked(runProgrammaticCode).mockClear().mockImplementation(async program => {
        const value = program.code === 'lookup'
          ? await program.executeTool('get', { name: selected }, program.signal, 'catalog')
          : await program.executeTool(selected, args, program.signal, 'hbs')
        return { status: 'completed', value, logs: [], pendingCalls: 0 }
      })
      let step = 0
      const core = createHarnessCore({ tools: [...leaves, ...createHbsHarnessProgrammaticTools(leaves, runCodeEnabled)], model: { async *stream(request) {
        const declaration = request.tools.find(tool => tool.name === 'access_tool_catalog')
        for (const name of names) {
          expect(declaration?.description).toContain(`${name} (`)
          expect(request.tools.some(tool => tool.name === name)).toBe(false)
        }
        expect(JSON.stringify(request.tools)).not.toContain('field_')
        ++step
        if (step === 2) {
          const lookup = JSON.stringify(request.messages.find(message => message.toolResult?.callId === 'lookup')?.content)
          expect(lookup).toContain(`Full instructions for ${selected}.`)
          for (const name of names.filter(name => name !== selected)) expect(lookup).not.toContain(`Full instructions for ${name}.`)
          expect(lookup).toContain(`field_${selected}`)
          expect(execute).not.toHaveBeenCalled()
        }
        if (step < 3) {
          const id = step === 1 ? 'lookup' : 'call'
          const input: JsonObject = runCodeEnabled ? { code: id } : { name: selected, ...(step === 2 ? { arguments_json: JSON.stringify(args) } : {}) }
          yield { type: 'tool_call', call: { id, name: entry, arguments: input, argumentsJson: JSON.stringify(input) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(JSON.stringify(request.messages.at(-1)?.content)).toContain('Selected tool completed.')
          yield { type: 'done' }
        }
      } } })
      for await (const event of core.runTurn({ sessionId: 'catalog', message: [{ type: 'text', text: '你好' }] })) expect(event.type).not.toBe('turn_failed')
      expect(step).toBe(3)
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: args, parentCallId: 'call' }))
      expect(runProgrammaticCode).toHaveBeenCalledTimes(runCodeEnabled ? 2 : 0)
    })
  })

  it.each([false, true])('reads a batch in one tool result without changing the tools prefix (scripts=%s)', async scripts => {
    const execute = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [] }))
    const desktop = ['window_manage', 'observe', 'act']
    const leaves = [...desktop, 'inspect_visual'].map(name => ({
      name, modelVisibility: 'programmatic' as const, description: `Full definition for ${name}`,
      inputSchema: { type: 'object' as const, properties: { [`field_${name}`]: { type: 'string' as const } } },
      isAvailable: () => name !== 'inspect_visual', execute,
    }))
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({ tools: [...leaves, ...createHbsHarnessProgrammaticTools(leaves, scripts)], model: { async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        const args = { names: [...desktop, 'act', 'inspect_visual'] }
        yield { type: 'tool_call', call: { id: 'batch', name: 'access_tool_catalog', arguments: args, argumentsJson: JSON.stringify(args) } }
      }
      yield { type: 'done' }
    } } })
    for await (const event of core.runTurn({ sessionId: 'batch', message: [{ type: 'text', text: 'Inspect the desktop tools.' }] })) expect(event.type).not.toBe('turn_failed')
    expect(requests).toHaveLength(2)
    expect(requests[1]!.tools).toEqual(requests[0]!.tools)
    expect(JSON.stringify(requests[0]!.tools)).not.toMatch(/Full definition for|field_observe/u)
    const result = requests[1]!.messages.find(message => message.toolResult?.callId === 'batch')?.content[0]
    if (result?.type !== 'text') throw new Error('Expected one batch tool result.')
    expect(JSON.parse(result.text)).toEqual([
      ...leaves.slice(0, 3).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      { name: 'inspect_visual', error: 'Tool unavailable in this catalog.' },
    ])
    expect(execute).not.toHaveBeenCalled()
  })

  it('offers desktop batching only after a successful list with the required active tools', async () => {
    const names = ['window_manage', 'observe', 'act']
    const leaves = names.map(name => ({ name, inputSchema: { type: 'object' as const },
      modelVisibility: 'programmatic' as const, execute: vi.fn() }))
    const catalog = createHbsHarnessProgrammaticTools(leaves).find(t => t.name === 'access_tool_catalog')!
    const invokeTool = vi.fn(async (): Promise<HarnessToolResult> => ({
      status: 'completed', content: [{ type: 'text', text: '{"windows":[{}]}' }],
      metadata: { hbsProgramData: { windows: [{}] } },
    }))
    const list = (callId: string, availableToolNames: string[]) => catalog.execute({
      sessionId: 'desktop', turnId: 't', modelTurn: 1, callId, signal: new AbortController().signal,
      arguments: { name: 'window_manage', arguments_json: '{"op":"list"}' }, availableToolNames, invokeTool,
    })
    expect((await list('limited', names.slice(0, 2))).content).toHaveLength(1)
    const ready = await list('ready', [...names, 'run_tool_script'])
    expect(ready.content[1]).toMatchObject({ text: expect.stringContaining('tools.hbs.act') })
    expect(ready.content[1]).toMatchObject({ text: expect.stringContaining('target_ref') })
    invokeTool.mockResolvedValueOnce({ status: 'completed', content: [], metadata: { hbsProgramData: { windows: [] } } })
    expect((await list('empty', names)).content).toHaveLength(0)
    expect(invokeTool).toHaveBeenCalledTimes(3)
  })

  it.each([false, true])('limits native lookup and execution to active deferred leaves (scripts=%s)', async runCodeEnabled => {
    const leaves = ['browser', 'generate_image', 'configure_service', 'read'].map(name => ({ name, inputSchema: { type: 'object' as const },
      modelVisibility: isProgrammaticToolCandidate({ name }, browserLookup) ? 'programmatic' as const : 'direct' as const, execute: vi.fn() }))
    const catalog = createHbsHarnessProgrammaticTools(leaves, runCodeEnabled).find(tool => tool.name === 'access_tool_catalog')
    const invokeTool = vi.fn()
    const context = { sessionId: 'catalog', turnId: 'turn', callId: 'lookup', modelTurn: 1, signal: new AbortController().signal, availableToolNames: ['browser', 'configure_service', 'read'], invokeTool }
    const listed = await catalog!.execute({ ...context, arguments: { query: '' } })
    expect(listed.content).toEqual([{ type: 'text', text: JSON.stringify(['browser', 'configure_service']) }])
    const definition = await catalog!.execute({ ...context, callId: 'metadata', arguments: { name: 'configure_service' } })
    expect(definition.content[0]).toMatchObject({ text: expect.stringContaining('inputSchema') })
    expect(JSON.stringify(definition.content)).not.toContain('outputDescription')
    const invalid: JsonObject[] = [{ name: 'generate_image' }, { name: 'read' }, { name: 'unknown' }, { query: '', arguments_json: '{}' },
      { names: [] }, { names: ['browser'], arguments_json: '{}' }, { names: ['browser'], name: 'browser' }, { names: ['browser'], query: '' },
      { name: 'browser', arguments_json: '[]' }, { name: 'browser', arguments_json: '{' }]
    for (const [index, args] of invalid.entries()) {
      expect((await catalog!.execute({ ...context, callId: `invalid-${index}`, arguments: args })).status).toBe('failed')
    }
    expect(invokeTool).not.toHaveBeenCalled()
    invokeTool.mockResolvedValue({ status: 'indeterminate', content: [{ type: 'text', text: 'Observe the target.' }] })
    const call = { ...context, callId: 'browser-action', arguments: { name: 'browser', arguments_json: '{}' } }
    const results = await Promise.all([catalog!.execute(call), catalog!.execute(call)])
    expect(results.map(result => result.status)).toEqual(['indeterminate', 'indeterminate'])
    expect(invokeTool).toHaveBeenCalledTimes(1)
  })

  it('discloses exact schemas on demand and excludes a lifecycle-inactive leaf from later searches and reads', async () => {
    let active = true, step = 0
    const schema = { type: 'object' as const, properties: { remoteRecordId: { type: 'string' as const } }, required: ['remoteRecordId'] }
    const execute = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [] }))
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      if (input.code === 'discover') {
        const entry = (await input.executeTool('search', { query: 'remote record' }, input.signal, 'catalog') as { name: string }[])[0]!
        expect(entry.name).toBe('mcp_records')
        const definition = await input.executeTool('get', { name: entry.name }, input.signal, 'catalog')
        expect(definition).toMatchObject({ name: 'mcp_records', inputSchema: schema })
        active = false
        return { status: 'completed', value: definition, logs: [], pendingCalls: 0 }
      }
      expect(await input.executeTool('search', { query: '' }, input.signal, 'catalog')).toEqual([])
      await expect(input.executeTool('get', { name: 'mcp_records' }, input.signal, 'catalog')).rejects.toMatchObject({ details: { name: 'UnknownTool' } })
      return { status: 'completed', value: 'No active leaf.', logs: [], pendingCalls: 0 }
    })
    const core = createHarnessCore({ resolveTools: () => {
      const leaves = [{ name: 'mcp_records', modelVisibility: 'programmatic' as const, inputSchema: schema, isAvailable: () => active, execute }]
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    }, model: { async *stream(request) {
      expect(request.tools.some(tool => tool.name === 'mcp_records')).toBe(false)
      if (++step === 2) expect(JSON.stringify(request.messages)).toContain('remoteRecordId')
      if (step <= 2) {
        const args = { code: step === 1 ? 'discover' : 'after-lifecycle-change' }
        yield { type: 'tool_call', call: { id: `program-${step}`, name: 'run_tool_script', arguments: args, argumentsJson: JSON.stringify(args) } }
      }
      yield { type: 'done' }
    } } })
    for await (const _event of core.runTurn({ sessionId: 'lifecycle-catalog', message: [{ type: 'text', text: 'Inspect available record tools.' }] })) { /* Public provider continuation. */ }
    expect(step).toBe(3)
    expect(execute).not.toHaveBeenCalled()
  })
  it('keeps orchestration controls out of the program leaf catalog, matching Core nested-call rules', async () => {
    const execute = vi.fn(async (): Promise<HarnessToolResult> => ({ status: 'completed', content: [] }))
    const tools = createHbsHarnessProgrammaticTools([
      { name: 'configure_provider', inputSchema: { type: 'object', properties: {} }, execute },
      { name: 'apply_patch', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute },
    ])
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      const catalog = await input.executeTool('search', {}, input.signal, 'catalog') as { name: string }[]
      expect(catalog.map(entry => entry.name)).toEqual(['configure_provider'])
      return { status: 'completed', value: null, logs: [], pendingCalls: 0 }
    })
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({ sessionId: 'catalog', turnId: 't', modelTurn: 1, callId: 'p', arguments: { code: 'return null' }, signal: new AbortController().signal, invokeTool: execute })
    expect(result.status).toBe('completed')
    expect(execute).not.toHaveBeenCalled()
  })
  it.each(['leaf', 'run_code', 'write_stdin'])('reads a retained %s result after restore without rewriting history or repeating execution', async recordedName => {
    const storage = createInMemoryHarnessStorage()
    const execute = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [{ type: 'text', text: 'old disclosed preview' }],
      metadata: { hbsProgramData: { content: 'old disclosed preview', contentTruncated: true, sourceVersion: 'old-version' } } }))
    const resolveTools = () => {
      const leaves = [{ name: 'leaf', inputSchema: { type: 'object', properties: {} }, execute }]
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    }
    let step = 0
    const model: HarnessModel = { async *stream() {
      if (++step === 1) yield { type: 'tool_call', call: { id: 'retained-leaf', name: recordedName, arguments: {}, argumentsJson: '{}' } }
      else yield { type: 'text_delta', delta: 'Done.' }
      yield { type: 'done', finishReason: step === 1 ? 'tool_calls' : 'stop' }
    } }
    // Simulate the declarations of the version that wrote the original session.
    const first = createHarnessCore({ storage, tools: [{ name: recordedName, inputSchema: { type: 'object', properties: {} }, execute }], model })
    for await (const _ of first.runTurn({ sessionId: 'saved-preview', message: [{ type: 'text', text: 'Read.' }] })) { /* consume */ }
    const originalMessages = (await first.getSession('saved-preview'))!.messages
    execute.mockImplementation(() => ({ status: 'completed', content: [{ type: 'text', text: 'new current contents' }] }))
    let restoredStep = 0
    const restored = createHarnessCore({ storage, resolveTools, model: { async *stream(request) {
      expect(request.tools.map(tool => tool.name)).toContain('read_tool_result')
      expect(request.tools.map(tool => tool.name)).not.toContain('run_code')
      expect(request.tools.map(tool => tool.name)).not.toContain('write_stdin')
      if (++restoredStep === 1) {
        const args = { resultRef: 'tool-result:retained-leaf' }
        yield { type: 'tool_call', call: { id: 'recover-preview', name: 'read_tool_result', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        const read = request.messages.find(row => row.toolResult?.callId === 'recover-preview')!
        expect(JSON.stringify(read.content)).toContain('old disclosed preview')
        expect(JSON.stringify(read.content)).toContain('contentTruncated')
        expect(JSON.stringify(read.content)).not.toContain('new current contents')
        yield { type: 'text_delta', delta: 'Only the saved projection is available.' }; yield { type: 'done' }
      }
    } } })
    for await (const _ of restored.runTurn({ sessionId: 'saved-preview', message: [{ type: 'text', text: 'Inspect the retained result.' }] })) { /* consume */ }
    expect(execute).toHaveBeenCalledOnce()
    expect((await restored.getSession('saved-preview'))!.messages.slice(0, originalMessages.length)).toEqual(originalMessages)
  })
  it.each([false, true])('overlaps direct reviews with independent serial work and waits for results (native sampling %s)', async native => {
    const order: string[] = []
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const base: HarnessTool = {
      name: 'media_read', concurrency: 'parallel_safe',
      inputSchema: { type: 'object', properties: { review: { type: 'string' } }, additionalProperties: false },
      async execute(context) {
        if (context.arguments.task_handle) throw new Error('scheduling leaked')
        order.push('read')
        context.releaseReadLock?.()
        await pending
        order.push('review')
        return { status: 'completed', content: [{ type: 'text', text: 'review result' }] }
      },
    }
    const review = bindAsyncMediaReview(base, native)
    expect(review.async).toBe(true)
    expect(review.asyncSampling).toBe(native ? undefined : 'named')
    expect(JSON.stringify(review.inputSchema).includes('wait_for_tools')).toBe(native)
    expect(bindAsyncMediaReview({ ...base, modelVisibility: 'programmatic' }).async).toBeUndefined()
    expect(bindAsyncMediaReview({ ...base, inputSchema: { type: 'object', properties: {} } }).async).toBeUndefined()
    let turn = 0
    const core = createHarnessCore({ tools: [review, ...createHbsHarnessInteractionTools(), {
      name: 'work', inputSchema: { type: 'object', properties: {} },
      execute() { order.push('work'); finish(); return { status: 'completed', content: [] } },
    }], model: {
      capabilities: { toolCalls: true, asyncToolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const index = ++turn
        if (index > 3) {
          expect(JSON.stringify(request.messages)).toContain('review result')
          yield { type: 'text_delta', delta: 'done' }; yield { type: 'done' }; return
        }
        const args: JsonObject = index === 1 ? { review: 'inspect', ...(!native && { task_handle: 'audit' }) }
          : index === 2 || native ? {} : { task_handles: ['audit'] }
        yield { type: 'tool_call', call: { id: 'call' + index, name: ['media_read', 'work', 'wait_for_tools'][index - 1]!,
          async: index === 1, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    } })
    for await (const event of core.runTurn({ sessionId: 'review', message: [{ type: 'text', text: 'run' }] })) {
      if (event.type === 'tool_result') expect(event.result.status).toBe('completed')
    }
    expect(order).toEqual(['read', 'work', 'review'])
  })

  it('resumes on the first selected receipt, leaves other work pending and can reuse handles next turn', async () => {
    let round = 0, sample = 0
    const release = new Map<string, () => void>()
    const core = createHarnessCore({ tools: [...createHbsHarnessInteractionTools(), {
      name: 'work', async: true, concurrency: 'parallel_safe', asyncSampling: 'named',
      inputSchema: { type: 'object', properties: { task_handle: { type: 'string' } } },
      async execute(context) {
        await new Promise<void>(resolve => { release.set(context.callId, resolve) })
        return { status: 'completed', content: [{ type: 'text', text: context.callId + ' result' }] }
      },
    }], model: {
      capabilities: { toolCalls: true, asyncToolCalls: true, reasoning: false },
      async *stream(request): AsyncGenerator<HarnessModelEvent> {
        const calls = (id: string, args: JsonObject, work = false): HarnessModelEvent => ({
          type: 'tool_call', call: { id: id + round, name: work ? 'work' : 'wait_for_tools',
            async: work, arguments: args, argumentsJson: JSON.stringify(args) },
        })
        switch (++sample) {
          case 1:
            yield calls('a', { task_handle: 'left' }, true)
            yield calls('b', { task_handle: 'right' }, true)
            break
          case 2: yield calls('either', { until: 'first', task_handles: ['left', 'right'] }); break
          case 3: {
            const receipt = request.messages.find(m => m.toolResult?.callId === 'either' + round)
            expect(receipt?.content).toEqual([{ type: 'text', text: JSON.stringify({
              status: 'completed', until: 'first', call_ids: ['b' + round],
            }) }])
            expect(request.messages.some(m => m.toolResult?.callId === 'a' + round)).toBe(false)
            yield calls('remaining', { task_handles: ['left'] })
            break
          }
          default:
            expect(request.messages.some(m => m.toolResult?.callId === 'a' + round)).toBe(true)
            yield { type: 'text_delta', delta: 'done' }
        }
        yield { type: 'done' }
      },
    } })
    for (round = 1; round <= 2; round++) {
      sample = 0
      for await (const event of core.runTurn({ sessionId: 'resume', message: [{ type: 'text', text: 'run' }] })) {
        if (event.type === 'tools_waiting') release.get((sample === 2 ? 'b' : 'a') + round)!()
        if (event.type === 'tool_result') expect(event.result.status).toBe('completed')
      }
      expect(sample).toBe(4)
    }
  })

  it.each([true, false])('plans during a pending script and gates its successor on the receipt (%s)', async success => {
    const events: string[] = []
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const leaf: HarnessTool = { name: 'work', inputSchema: { type: 'object', properties: {} }, async execute() {
      events.push('work')
      await pending
      events.push('settled')
      return { status: success ? 'completed' : 'failed', content: [] }
    } }
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      if (input.code === 'one') {
        await input.executeTool('work', {}, input.signal, 'hbs').catch(() => undefined)
      } else events.push('second executed')
      return { status: 'completed', value: null, logs: [], pendingCalls: 0 }
    })
    const tools = createHbsHarnessProgrammaticTools([leaf], true, false, [], undefined, true)
    expect(tools.find(t => t.name === 'run_tool_script')?.async).toBe(true)
    expect(projectToolAccessDefinitions([], true).find(t => t.name === 'run_tool_script')?.async).toBeUndefined()
    let turn = 0
    const core = createHarnessCore({ tools: [leaf, ...tools, ...createHbsHarnessInteractionTools()], model: {
      capabilities: { toolCalls: true, asyncToolCalls: true, reasoning: false },
      async *stream(): AsyncGenerator<HarnessModelEvent> {
        const index = ++turn
        if (index > 3) { yield { type: 'text_delta', delta: 'done' }; yield { type: 'done', finishReason: 'stop' }; return }
        if (index === 2) events.push('second planned')
        if (index === 3) release()
        const args: JsonObject = index === 1 ? { code: 'one', task_handle: 'first' } :
          index === 2 ? { code: 'two', task_handle: 'second', after_success: 'first' } : {}
        yield { type: 'tool_call', call: { id: 'request-' + index, name: index === 3 ? 'wait_for_tools' : 'run_tool_script',
          async: index !== 3, arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    } })
    const results: string[] = []
    for await (const event of core.runTurn({ sessionId: 'async-' + String(success), message: [{ type: 'text', text: 'run' }] })) {
      if (event.type === 'tool_result' && event.call.id === 'request-2') results.push(event.result.status)
    }
    expect(events.indexOf('second planned')).toBeLessThan(events.indexOf('settled'))
    expect(events.includes('second executed')).toBe(success)
    if (success) expect(events.at(-1)).toBe('second executed')
    expect(results).toEqual([success ? 'completed' : 'failed'])
  })

  it('reads retained program results in their own session and rejects a foreign session reference', async () => {
    let resultRef = ''
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      const result = await input.executeTool('leaf', {}, input.signal, 'hbs') as { resultRef: string }
      resultRef = result.resultRef
      return { status: 'completed', value: { resultRef }, logs: [], pendingCalls: 0 }
    })
    const counts = new Map<string, number>()
    const core = createHarnessCore({ resolveTools: () => {
      const leaves = [{ name: 'leaf', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'session-one-private-result' }] }) }]
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    }, model: { async *stream(request): AsyncGenerator<HarnessModelEvent> {
      const count = (counts.get(request.sessionId) ?? 0) + 1
      counts.set(request.sessionId, count)
      const run = request.sessionId === 'one' && count === 1
      const read = request.sessionId === 'one' && count === 2 || request.sessionId === 'two' && count === 1
      if (run || read) {
        const args: JsonObject = run ? { code: 'read' } : { resultRef }
        yield { type: 'tool_call', call: { id: run ? 'program' : 'read-result', name: run ? 'run_tool_script' : 'read_tool_result', arguments: args, argumentsJson: JSON.stringify(args) } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', delta: 'Done.' }; yield { type: 'done' } }
    } } })
    for (const sessionId of ['one', 'two']) for await (const _event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'Inspect.' }] })) { /* consume */ }
    const one = (await core.getSession('one'))!.messages.find(message => message.toolResult?.callId === 'read-result')!
    const two = (await core.getSession('two'))!.messages.find(message => message.toolResult?.callId === 'read-result')!
    expect(one.toolResult?.status).toBe('completed')
    expect(JSON.stringify(one.content)).toContain('session-one-private-result')
    expect(two.toolResult?.status).toBe('failed')
    expect(JSON.stringify(two.content)).not.toContain('session-one-private-result')
  })

  it.each(['observe', 'act', 'run_tool_script'])('uses the recorded %s tool name when rereading legacy image results', async toolName => {
    const storage = createInMemoryHarnessStorage()
    const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: 'AQ==' }, width: 2560, height: 1440 }
    const message = [{ type: 'text' as const, text: 'Inspect.' }]
    const sessionId = 'saved-pixels'
    let sampled = false
    const old = createHarnessCore({ storage, tools: [{ name: toolName, inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [image] }) }], model: { async *stream() {
      if (!sampled) yield { type: 'tool_call', call: { id: 'old', name: toolName, arguments: {}, argumentsJson: '{}' } }
      sampled = true
      yield { type: 'done' }
    } } })
    for await (const _ of old.runTurn({ sessionId, message })) { /* Persist an old result without sizing metadata. */ }
    const ref = { resultRef: 'tool-result:old' }
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      for (let i = 0; i < 2; i++) await input.executeTool('read', ref, input.signal, 'results')
      return { status: 'completed', value: null, logs: [], pendingCalls: 0 }
    })
    const requests: HarnessModelRequest[] = []
    const restored = createHarnessCore({ storage, tools: createHbsHarnessProgrammaticTools([]), model: { async *stream(request) {
      requests.push(request)
      if (requests.length <= 2) {
        const script = requests.length === 1
        const args: JsonObject = script ? { code: 'return await tools.results.read({resultRef: "tool-result:old"})' } : ref
        yield { type: 'tool_call', call: { id: script ? 'script' : 'read', name: script ? 'run_tool_script' : 'read_tool_result', arguments: args, argumentsJson: JSON.stringify(args) } }
      }
      yield { type: 'done' }
    } } })
    for await (const _ of restored.runTurn({ sessionId, message })) { /* Both readers use the durable call's source tool. */ }
    const final = requests[2]!
    for (const callId of ['script', 'read']) {
      const parts = final.messages.find(row => row.toolResult?.callId === callId)!.content.filter(part => part.type === 'image')
      expect(parts).toEqual([image])
      expect(parts.map(readToolSizedImageHint)).toEqual([toolName !== 'run_tool_script'])
    }
  })

  it('runs children through the exact Host binding and keeps raw metadata outside the program and Provider context', async () => {
    const calls: HbsHarnessToolExecutionRequest[] = []
    const requests: HarnessModelRequest[] = []
    let programData: unknown
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      const names = await input.executeTool('search', { query: 'read' }, input.signal, 'catalog')
      expect(names).toMatchObject([{ name: 'read', path: 'tools.hbs["read"]' }])
      programData = await input.executeTool('read', { path: 'a.txt' }, input.signal, 'hbs')
      try { await input.executeTool('read', { path: 'denied.txt' }, input.signal, 'hbs') }
      catch (error) { expect(error).toBeInstanceOf(ProgrammaticToolError); expect((error as ProgrammaticToolError).details.status).toBe('failed') }
      return { status: 'completed', value: { count: 1 }, logs: [], pendingCalls: 0 }
    })
    const model: HarnessModel = { async *stream(request) {
      requests.push(request)
      if (requests.length === 1) {
        yield { type: 'tool_call', call: { id: 'outer', name: 'run_tool_script', arguments: { code: 'program' }, argumentsJson: '{"code":"program"}' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else { yield { type: 'text_delta', delta: 'One record.' }; yield { type: 'done' } }
    } }
    const core = createHarnessCore({ model, resolveTools: async context => {
      const resolver = createHbsHarnessToolResolver({ sessionId: context.sessionId, turnId: context.turnId,
        registrations: [{ capabilityId: 'read-capability', definition: { name: 'read', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }, concurrency: 'parallel_safe' }],
        executionPort: { execute(request) {
          calls.push(request)
          if (request.arguments.path === 'denied.txt') return { status: 'failed', retryable: false, content: [{ type: 'text', text: 'Permission denied' }] }
          return { status: 'completed', content: [{ type: 'text', text: 'visible data' }], programData: { record: 1 },
            displayJson: '{"privateUi":true}', mcpResultJson: '{"_meta":{"secret":"not-for-program"}}' }
        } } })
      const leaves = await resolver(context)
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    } })
    for await (const _event of core.runTurn({ sessionId: 's', message: [{ type: 'text', text: 'Count.' }] })) { /* consume */ }
    expect(calls).toHaveLength(2)
    expect(calls[0]!.capabilityId).toBe('read-capability')
    expect(calls[0]!.modelTurn).toBe(1)
    expect(calls[0]!.callId).not.toBe(calls[1]!.callId)
    expect(programData).toEqual({ status: 'completed', content: [{ type: 'text', text: 'visible data' }], data: { record: 1 }, resultRef: `tool-result:${calls[0]!.callId}` })
    const reply = requests[1]!.messages.find(m => m.toolResult?.callId === 'outer')!
    expect(JSON.parse((reply.content[0] as { text: string }).text)).toMatchObject({
      summary: { total: 2, completed: 1, failed: 1, indeterminate: 0 },
      toolCalls: [{ toolName: 'read', status: 'failed', resultRef: 'tool-result:' + calls[1]!.callId }],
    })
    expect(JSON.stringify(requests[1]!.messages)).not.toContain('visible data')
    expect(JSON.stringify(requests[1]!.messages)).not.toContain('not-for-program')
    const saved = await core.getSession('s')
    expect(saved!.messages.find(message => message.toolResult?.callId === calls[0]!.callId)?.metadata?.hbsMcpToolResultJson).toContain('not-for-program')
    expect(requests).toHaveLength(2)
  })

  it('shares catalog lookup and execution in scripts without bypassing leaf scope or duplicating receipts', async () => {
    const tools = createHbsHarnessProgrammaticTools(['usable', 'inactive'].map(name => ({
      name, modelVisibility: 'programmatic' as const, inputSchema: { type: 'object' },
      execute: (): HarnessToolResult => ({ status: 'completed', content: [] }),
    })))
    const invokeTool = vi.fn<NonNullable<HarnessToolExecutionContext['invokeTool']>>(async () => ({
      status: 'completed', content: [{ type: 'text', text: 'ok' }], metadata: { hbsProgramData: { count: 1 } },
    }))
    const context = { sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', signal: new AbortController().signal,
      availableToolNames: ['usable', 'access_tool_catalog', 'run_tool_script'], arguments: { code: 'batch' }, invokeTool }
    const script = tools.find(tool => tool.name === 'run_tool_script')!
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      const call = (args: JsonObject) => input.executeTool('access_tool_catalog', args, input.signal, 'hbs')
      expect(input.tools).toContainEqual({ name: 'access_tool_catalog', namespace: 'hbs' })
      expect(input.tools).not.toContainEqual({ name: 'read_tool_result', namespace: 'hbs' })
      expect(await call({ query: 'usable' })).toEqual({ status: 'completed', data: ['usable'] })
      expect(await call({ name: 'usable' })).toMatchObject({ data: { name: 'usable', inputSchema: { type: 'object' } } })
      await expect(call({ name: 'inactive', arguments: {} })).rejects.toThrow()
      await expect(call({ name: 'run_tool_script', arguments: {} })).rejects.toThrow()
      await expect(call({ name: 'usable', arguments: {}, unknown: 1 })).rejects.toThrow()
      const value = await call({ name: 'usable', arguments: { key: 'v' } })
      expect(value).toMatchObject({ status: 'completed', data: { count: 1 }, resultRef: expect.stringMatching(/^tool-result:ptc_/) })
      return { status: 'completed', value, logs: [], pendingCalls: 0 }
    })
    const result = await script.execute(context)
    expect(invokeTool).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'usable', arguments: { key: 'v' } }), context.signal)
    expect(result.metadata?.programCalls).toMatchObject([{ toolName: 'usable', status: 'completed' }])
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      expect(input.tools.some(tool => tool.name === 'access_tool_catalog')).toBe(false)
      await expect(input.executeTool('access_tool_catalog', {}, input.signal, 'hbs')).rejects.toThrow()
      return { status: 'completed', value: null, logs: [], pendingCalls: 0 }
    })
    await script.execute({ ...context, callId: 'denied', availableToolNames: ['run_tool_script'] })
  })

  it.each(['none', 'selected', 'last', 'all', 'invalid'])('selects %s PTC media without hiding receipts or replaying calls', async mode => {
    const tools = createHbsHarnessProgrammaticTools([{ name: 'observe', inputSchema: { type: 'object' }, execute: () => ({ status: 'completed', content: [] }) }])
    vi.mocked(runProgrammaticCode).mockImplementationOnce(async input => {
      const results = await Promise.all([1, 2].map(index => input.executeTool('observe', { index }, input.signal, 'hbs')))
      return { status: 'completed', value: { mediaRefs: [mode === 'invalid' ? 'tool-result:other' : (results[0] as { resultRef: string }).resultRef] }, logs: [], pendingCalls: 0 }
    })
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({
      sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', signal: new AbortController().signal,
      arguments: { code: 'batch', media: mode === 'invalid' ? 'selected' : mode },
      invokeTool: async call => {
        if (call.arguments?.index === 1) await new Promise(resolve => setTimeout(resolve, 5))
        return { status: 'completed', content: [{ type: 'image', name: String(call.arguments?.index),
          source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } }] }
      },
    })
    const report = JSON.parse((result.content[0] as { text: string }).text)
    expect(report.summary.completed).toBe(2)
    expect(result.status).toBe(mode === 'invalid' ? 'failed' : 'completed')
    const images = result.content.flatMap(part => part.type === 'image' ? [part.name] : [])
    expect(images).toEqual(mode === 'all' ? ['2', '1'] : mode === 'last' ? ['2'] : mode === 'selected' ? ['1'] : [])
    expect(report.omittedMediaRefs ?? []).toHaveLength(2 - images.length)
  })

  it('forwards retained result images when a later program reads the same reference more than once', async () => {
    const image: HarnessToolResult = { status: 'completed', content: [
      { type: 'text', text: 'Retained image' },
      { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } },
    ], metadata: { hbsMcpToolResultJson: 'private', [HARNESS_TOOL_SIZED_IMAGE_INDICES]: [1] } }
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      for (let index = 0; index < 2; index += 1) {
        const view = await input.executeTool('read', { resultRef: 'tool-result:previous-child' }, input.signal, 'results')
        expect(JSON.stringify(view)).not.toContain('private')
        expect(JSON.stringify(view)).not.toContain('AQ==')
      }
      const invokedView = await input.executeTool('image', {}, input.signal, 'hbs')
      expect(JSON.stringify(invokedView)).not.toContain('AQ==')
      return { status: 'completed', value: invokedView, logs: [], pendingCalls: 0 }
    })
    const tools = createHbsHarnessProgrammaticTools([{ name: 'image', inputSchema: { type: 'object', properties: {} }, execute: () => image }])
    const result = await tools.find(tool => tool.name === 'run_tool_script')!.execute({ sessionId: 's', turnId: 't', modelTurn: 1, callId: 'p', arguments: { code: 'program' },
      signal: new AbortController().signal, invokeTool: async () => ({ ...image, metadata: {} }), readToolResult: id => id === 'previous-child' ? image : undefined })
    expect(result.status).toBe('completed')
    expect((result.content[0] as { text: string }).text).not.toContain('AQ==')
    expect(result.content.filter(part => part.type === 'image')).toEqual([image.content[1], image.content[1]])
    expect(result.metadata?.[HARNESS_TOOL_SIZED_IMAGE_INDICES]).toEqual([1])
    const reread = await tools.find(tool => tool.name === 'read_tool_result')!.execute({ sessionId: 's', turnId: 't', modelTurn: 2, callId: 'read',
      arguments: { resultRef: 'tool-result:p' }, signal: new AbortController().signal, readToolResult: () => result })
    expect(reread.content.slice(1)).toEqual(result.content.slice(1))
    expect(reread.metadata?.[HARNESS_TOOL_SIZED_IMAGE_INDICES]).toEqual([1])
  })

  it('gives the next model actual child outcomes and readable references after a program failure', async () => {
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      await input.executeTool('write', {}, input.signal, 'hbs')
      try { await input.executeTool('unknown', {}, input.signal, 'hbs') } catch { /* program did not handle the failure */ }
      return { status: 'failed', error: { name: 'ToolOutcomeUnknown', message: 'Observe before retrying.' }, logs: [], pendingCalls: 0 }
    })
    let samples = 0
    let unknownRef = ''
    const core = createHarnessCore({ resolveTools: () => {
      const leaves = ['write', 'unknown'].map(name => ({ name, inputSchema: { type: 'object', properties: {} }, execute: (): HarnessToolResult => ({
        status: name === 'write' ? 'completed' : 'indeterminate', content: [{ type: 'text', text: name === 'write' ? 'Retained write confirmation' : 'Operation outcome unknown' }],
      }) }))
      return [...leaves, ...createHbsHarnessProgrammaticTools(leaves)]
    }, model: { async *stream(request): AsyncGenerator<HarnessModelEvent> {
      samples += 1
      if (samples === 1) {
        yield { type: 'tool_call', call: { id: 'failed-program', name: 'run_tool_script', arguments: { code: 'program' }, argumentsJson: '{"code":"program"}' } }
      } else if (samples === 2) {
        const result = request.messages.find(message => message.toolResult?.callId === 'failed-program')!
        expect(result.toolResult?.status).toBe('failed')
        const report = JSON.parse((result.content[0] as { text: string }).text)
        expect(report.toolCalls).toMatchObject([{ toolName: 'write', status: 'completed' }, { toolName: 'unknown', status: 'indeterminate' }])
        unknownRef = report.toolCalls[1].resultRef
        expect(JSON.stringify(request.messages)).not.toContain('Retained write confirmation')
        yield { type: 'tool_call', call: { id: 'inspect-result', name: 'read_tool_result', arguments: { resultRef: unknownRef }, argumentsJson: JSON.stringify({ resultRef: unknownRef }) } }
      } else {
        expect(JSON.stringify(request.messages)).toContain('Operation outcome unknown')
        yield { type: 'text_delta', delta: 'Observed without replaying.' }
        yield { type: 'done' }
        return
      }
      yield { type: 'done', finishReason: 'tool_calls' }
    } } })
    let terminal = ''
    for await (const event of core.runTurn({ sessionId: 'failed-program-session', message: [{ type: 'text', text: 'Execute and observe.' }] })) terminal = event.type
    expect(terminal).toBe('turn_completed')
    expect(samples).toBe(3)
    const saved = await core.getSession('failed-program-session')
    expect(saved!.messages.filter(message => message.toolResult?.callId === unknownRef.slice('tool-result:'.length))).toHaveLength(1)
  })

  it('reads a completed child from the recovery report after Host restart without running its program again', async () => {
    const controller = new AbortController()
    vi.mocked(runProgrammaticCode).mockClear()
    let childSaved = false
    const write = vi.fn((): HarnessToolResult => ({ status: 'completed', content: [{ type: 'text', text: 'Confirmed before restart' }] }))
    vi.mocked(runProgrammaticCode).mockImplementation(async input => {
      await input.executeTool('write', {}, input.signal, 'hbs')
      childSaved = true
      if (!input.signal.aborted) await new Promise<void>(resolve => { input.signal.addEventListener('abort', () => resolve(), { once: true }) })
      return { status: 'cancelled', error: { name: 'AbortError', message: 'Stopped original fixture' }, logs: [], pendingCalls: 0 }
    })
    const leaves = [{ name: 'write', inputSchema: { type: 'object', properties: {} }, execute: write }]
    const original = createHarnessCore({ tools: [...leaves, ...createHbsHarnessProgrammaticTools(leaves)], model: { async *stream() {
      yield { type: 'tool_call', call: { id: 'interrupted-program', name: 'run_tool_script', arguments: { code: 'hold' }, argumentsJson: '{"code":"hold"}' } }
      yield { type: 'done', finishReason: 'tool_calls' }
    } } })
    const running = (async () => { for await (const _event of original.runTurn({ sessionId: 'restart-program', signal: controller.signal, message: [{ type: 'text', text: 'Write and wait.' }] })) { /* consume */ } })()
    try {
      await vi.waitFor(() => expect(childSaved).toBe(true))
      const storage = createInMemoryHarnessStorage()
      await storage.save((await original.getSession('restart-program'))!, null)
      let samples = 0
      const restarted = createHarnessCore({ storage, tools: createHbsHarnessProgrammaticTools([]), model: { async *stream(request): AsyncGenerator<HarnessModelEvent> {
        if (++samples === 1) {
          expect(JSON.stringify(request.messages)).not.toContain('Confirmed before restart')
          const parent = request.messages.find(message => message.toolResult?.callId === 'interrupted-program')!
          const report = JSON.parse((parent.content.at(-1) as { text: string }).text)
          expect(report.childToolResults).toMatchObject([{ toolName: 'write', status: 'completed' }])
          const args = { resultRef: `tool-result:${report.childToolResults[0].callId}` }
          yield { type: 'tool_call', call: { id: 'read-recovered-write', name: 'read_tool_result', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          expect(JSON.stringify(request.messages)).toContain('Confirmed before restart')
          yield { type: 'text_delta', delta: 'Read the retained fact.' }
          yield { type: 'done' }
        }
      } } })
      await restarted.recoverSession('restart-program')
      let terminal = ''
      for await (const event of restarted.runTurn({ sessionId: 'restart-program', message: [{ type: 'text', text: 'Inspect after restart.' }] })) terminal = event.type
      expect(terminal).toBe('turn_completed')
      expect(samples).toBe(2)
      expect(write).toHaveBeenCalledTimes(1)
      expect(runProgrammaticCode).toHaveBeenCalledTimes(1)
    } finally { controller.abort(); await running }
  })
})

describe('admitted programmatic tool catalog', () => {
  const leaf = (name: string, description = '', inputSchema: HarnessTool['inputSchema'] = { type: 'object', properties: {} }): HarnessTool => ({
    name, description, inputSchema, execute: () => ({ status: 'completed', content: [] }),
  })

  it('keeps watch guidance on demand and scheduling parameters on async routes only', () => {
    const tools = [leaf('live_watch'), leaf('observe')]
    const catalog = createHbsProgrammaticCatalog(tools)
    const active = catalog.entries()
    expect(catalog.search('后台观察', active)[0]?.tool.name).toBe('live_watch')
    expect(catalog.search('后台观察', catalog.entries(['observe']))).toEqual([])
    expect(catalog.get('live_watch', active)?.outputDescription).toContain('data.data.watch_id')
    for (const asyncScripts of [true, false]) {
      const script = projectToolAccessDefinitions(tools, true, { asyncScripts }).find(tool => tool.name === 'run_tool_script')!
      expect(JSON.stringify(script)).not.toMatch(/watch_id|after_report|report_count/u)
      for (const key of ['task_handle', 'after_success']) {
        if (asyncScripts) expect(script.inputSchema.properties).toHaveProperty(key)
        else expect(JSON.stringify(script)).not.toContain(key)
      }
    }
  })

  it('finds multi-word intent, snake/camel parameter names and existing Chinese tool labels', () => {
    const tools = [
      leaf('configure_service', 'Manage connections', {
        type: 'object',
        properties: {
          runtimeId: { type: 'string', description: 'Trusted local runtime' },
          action: { type: 'string', enum: ['stdio', 'runtimes'] },
        },
      }),
      leaf('manage_plugins', 'Manage plugins'),
      leaf('read', 'Read a file'),
    ]
    const catalog = createHbsProgrammaticCatalog(tools), active = catalog.entries()
    for (const query of ['trusted runtime', 'runtime_id', 'runtimeId', 'stdio runtimes', '配置服务']) {
      expect(catalog.search(query, active)[0]?.tool.name).toBe('configure_service')
    }
    expect(catalog.search('管理插件', active)[0]?.tool.name).toBe('manage_plugins')
    expect(catalog.search('读取文件', active)[0]?.tool.name).toBe('read')
    expect(catalog.search('qzxwvvnonexistent', active)).toEqual([])
  })

  it('prefers exact names and keeps complete stable enumeration and active-only search', () => {
    const tools = [leaf('other', 'configure service '.repeat(40)), leaf('configure_service', 'Manage a connection'), leaf('mcp_secret', 'private_hint')]
    const catalog = createHbsProgrammaticCatalog(tools), active = catalog.entries(['other', 'configure_service'])
    expect(catalog.search('CONFIGURE_SERVICE', active)[0]?.tool.name).toBe('configure_service')
    expect(catalog.search('', active).map((entry) => entry.tool.name)).toEqual(['configure_service', 'other'])
    expect(catalog.search('private_hint', active)).toEqual([])
    const many = createHbsProgrammaticCatalog(Array.from({ length: 150 }, (_, index) => leaf(`mcp_${index}`, 'queryable')))
    expect(many.search('queryable', many.entries())).toHaveLength(150)
    expect(many.search('', many.entries())).toHaveLength(150)
  })

  it('classifies by tool identity and discovers MCP leaves without changing the directory prefix', () => {
    expect(isProgrammaticToolCandidate(leaf('configure_service'))).toBe(true)
    expect(isProgrammaticToolCandidate(leaf('manage_ollama'))).toBe(true)
    expect(isProgrammaticToolCandidate(leaf('read'))).toBe(false)
    const tools = [leaf('configure_service', 'long definition text'), leaf('mcp_first', 'MCP full description'), leaf('mcp_second')]
      .map((tool): HarnessTool => ({ ...tool, modelVisibility: 'programmatic' }))
    const catalog = createHbsProgrammaticCatalog(tools)
    const directory = (entries: ReturnType<typeof catalog.entries>) => projectToolAccessDefinitions(entries.map(({ tool }) => tool), true, { mcpServiceAvailable: true })[0]!.description
    const text = directory(catalog.entries())
    expect(text).toContain('configure_service')
    expect(directory(catalog.entries(['configure_service']))).toBe(text)
    expect(catalog.search('MCP full description', catalog.entries())[0]?.tool.name).toBe('mcp_first')
    expect(text).not.toContain('mcp_first')
    expect(projectToolAccessDefinitions(tools, false)[0]!.description).toContain('mcp_first (外部 MCP 工具)')
    expect(text).not.toContain('MCP full description')
    expect(text).not.toContain('properties')
    const reversed = createHbsProgrammaticCatalog([...tools].reverse())
    expect(directory(reversed.entries())).toBe(text)
    expect(text).not.toContain('tools.mcp')
  })

  it.each([true, false])('advertises only admitted visual capabilities with scripts enabled=%s', (runCodeEnabled) => {
    const tools = ['present_browser', 'inspect_visual', 'generate_image'].map((name) => leaf(name, 'private schema details'))
    const declarations = projectToolAccessDefinitions(tools, runCodeEnabled)
    const text = declarations.find((tool) => tool.name === 'access_tool_catalog')!.description
    for (const tool of tools) {
      expect(text).toContain(`${tool.name} (`)
      expect(isProgrammaticToolCandidate(tool)).toBe(true)
    }
    expect(text).not.toMatch(/private schema details|window_manage|\bact\b/u)
    const script = declarations.find((tool) => tool.name === 'run_tool_script')
    expect(script?.description ?? '').not.toContain('generate_image')
    if (runCodeEnabled) {
      expect(script?.description).toContain('no setTimeout or setInterval')
      expect(script?.description).toContain('await tools.sleep(ms)')
    }
    expect(projectToolAccessDefinitions([], false).map((tool) => tool.name)).toEqual(['access_tool_catalog'])
  })

  it.each([true, false])('keeps a mounted-service-only directory stable while remote tools become ready (scripts=%s)', (scripts) => {
    const mounted = { mcpServiceAvailable: true }
    const cold = projectToolAccessDefinitions([], scripts, mounted)
    expect(cold.find((tool) => tool.name === 'access_tool_catalog')?.description).toContain('access_mcp_service')
    expect(projectToolAccessDefinitions([leaf('mcp_new', 'Full remote instructions')], scripts, mounted)).toEqual(cold)
  })

  it('resolves aliased leaves by surface without widening the scene, companion tools, or MCP', () => {
    const capabilityPolicy = resolveCapabilityPolicy([
      { id: 'file_read', kind: 'tool', surface: 'chat', timing: 'lookup' },
      { id: 'skills_read', kind: 'tool', surface: 'chat', enabled: false },
      { id: 'publish_ui', kind: 'tool', surface: 'chat', enabled: false },
      { id: 'configure_service', kind: 'tool', surface: 'chat', timing: 'start' },
    ], [
      { id: 'skills_read', kind: 'tool', surface: 'chat', enabled: true, timing: 'start' },
      { id: 'file_edit', kind: 'tool', surface: 'chat', enabled: false },
      { id: 'run_command', kind: 'tool', surface: 'chat', enabled: false },
      { id: 'generate_image', kind: 'tool', surface: 'chat', timing: 'lookup' },
      { id: 'browser', kind: 'tool', surface: 'chat', timing: 'lookup' },
    ], 'chat')
    for (const name of ['read', 'file_read', 'browser', 'generate_image', 'mcp_records']) {
      expect(isProgrammaticToolCandidate({ name }, { capabilityPolicy, promotedTool: 'generate_image' })).toBe(true)
    }
    expect(isProgrammaticToolCandidate({ name: 'configure_service' }, { capabilityPolicy })).toBe(false)
    for (const name of ['edit', 'skills_read', 'skills_list', 'publish_ui', 'inspect_runtime', 'control_runtime', 'shell_command', 'exec_command']) {
      expect(toolPolicyAllows(capabilityPolicy, name)).toBe(false)
    }
    expect(toolPolicyAllows(capabilityPolicy, 'read', false)).toBe(false)
    expect(toolPolicyAllows(capabilityPolicy, 'read', true)).toBe(true)
    expect(toolPolicyAllows(capabilityPolicy, 'write', false)).toBe(true)
  })

  it('classifies tools by responsibility, including previously unknown leaves and stable Host aliases', () => {
    for (const name of ['read', 'file_read', 'write', 'edit', 'apply_patch', 'grep', 'glob', 'exec_command', 'control_command',
      'web_search', 'web_fetch', 'ask_user_question', 'skills_read', 'todo_write', 'dispatch_agent_task', 'inspect_agent_tasks',
      'wait_for_activity', 'read_task_result', 'access_tool_catalog', 'access_mcp_service', 'run_tool_script', 'read_tool_result', 'wait_for_tools']) {
      expect(isProgrammaticToolCandidate({ name }), name).toBe(false)
    }
    for (const name of ['move', 'file_delete', 'view_image', 'generate_image', 'deliver_artifact', 'publish_ui', 'transcribe_media',
      'create_goal', 'get_goal', 'update_goal', 'schedule', 'start_workflow', 'inspect_workflows', 'control_workflow', 'manage_ollama',
      'interrupt_agent', 'send_agent_message', 'followup_agent_task', 'list_task_activity', 'transfer_task_service', 'control_task_worktree',
      'configure_service', 'mcp_first', 'future_leaf']) {
      expect(isProgrammaticToolCandidate({ name }), name).toBe(true)
    }
    expect(isProgrammaticToolCandidate({ name: 'browser' })).toBe(false)
    for (const name of ['present_browser', 'mcp_headless__browser_click', 'window_manage', 'observe', 'act', 'inspect_visual']) {
      expect(isProgrammaticToolCandidate({ name }), name).toBe(true)
    }
    expect(isProgrammaticToolCandidate({ name: 'skills_list' }, { directSkillsList: true })).toBe(false)
    expect(isProgrammaticToolCandidate({ name: 'skills_list' })).toBe(true)
  })
})

describe('HBS Harness Core tool resolver', () => {
  const SESSION_ID = 'session-1'
  const TURN_ID = 'turn-1'
  type ExecuteHostTool = HbsHarnessToolExecutionPort['execute']

  const LOOKUP_CONTEXT_REGISTRATION: HbsHarnessToolRegistration = Object.freeze({
    capabilityId: 'builtin:lookup_context',
    definition: Object.freeze({
      name: 'lookup_context',
      description: 'Look up safe contextual information.',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({ query: Object.freeze({ type: 'string' as const, minLength: 1 }) }),
        required: Object.freeze(['query']),
        additionalProperties: false as const,
      }),
    }),
    concurrency: 'parallel_safe',
  })

  function sessionSnapshot(): HarnessSessionSnapshot {
    return Object.freeze({
      schemaVersion: 1 as const, id: SESSION_ID, revision: 1, createdAt: 1, updatedAt: 1,
      messages: Object.freeze([]),
      turns: Object.freeze([Object.freeze({
        id: TURN_ID, status: 'running' as const, startedAt: 1, inputMessageId: 'user-1',
        outputMessageIds: Object.freeze([]), runtimeId: 'runtime-1',
      })]),
      contextCheckpoints: Object.freeze([]),
    })
  }

  function resolverContext(overrides: Partial<HarnessToolResolverContext> = {}): HarnessToolResolverContext {
    return { sessionId: SESSION_ID, turnId: TURN_ID, session: sessionSnapshot(), signal: new AbortController().signal, ...overrides }
  }

  function executionContext(overrides: Partial<HarnessToolExecutionContext> = {}): HarnessToolExecutionContext {
    return {
      sessionId: SESSION_ID, turnId: TURN_ID, modelTurn: 1, callId: 'call-1',
      arguments: { query: 'radiology' }, signal: new AbortController().signal, ...overrides,
    }
  }

  async function resolveLookupTool(port: HbsHarnessToolExecutionPort): Promise<Readonly<HarnessTool>> {
    const resolver = createHbsHarnessToolResolver({
      sessionId: SESSION_ID, turnId: TURN_ID, registrations: [LOOKUP_CONTEXT_REGISTRATION], executionPort: port,
    })
    const tools = await resolver(resolverContext())
    expect(tools).toHaveLength(1)
    return tools[0]!
  }

  it('persists assessment display beside unchanged model content', async () => {
    const tool = await resolveLookupTool({
      execute: async (request) => {
        reportApprovalReview(request.invocationId, { requestId: 'assessment', state: 'allowed', riskLevel: 'low', rationale: 'Original assessment.', model: 'review-model', durationMs: 10, attemptCount: 1 })
        return { status: 'completed', content: [{ type: 'text', text: 'Only the tool result reaches the model.' }] }
      },
    })
    const result = await tool.execute(executionContext())
    expect(result.content).toEqual([{ type: 'text', text: 'Only the tool result reaches the model.' }])
    expect(readToolCallApprovalReview(readToolCallDisplayJsonFromMetadata(result.metadata))).toMatchObject({ state: 'allowed', rationale: 'Original assessment.' })
  })

  it('exposes only the portable definition and lets Core reject invalid schema arguments', async () => {
    const execute = vi.fn<ExecuteHostTool>(async () => ({
      status: 'completed' as const,
      content: [{ type: 'text' as const, text: 'Radiology is on level 2.' }],
    }))
    const tool = await resolveLookupTool({ execute })

    expect(Object.keys(tool).sort()).toEqual(['concurrency', 'description', 'execute', 'inputSchema', 'name'])
    expect(tool).toMatchObject({
      name: 'lookup_context', concurrency: 'parallel_safe',
      inputSchema: { type: 'object', required: ['query'], additionalProperties: false },
    })
    expect(tool).not.toHaveProperty('capabilityId')

    const loop = createHarnessToolLoop({ sessionId: SESSION_ID, turnId: TURN_ID, tools: [tool] })
    const invalid = await loop.acceptToolCalls(loop.beginModelTurn(), [{
      id: 'invalid-call', name: 'lookup_context', arguments: {}, argumentsJson: '{}',
    }])

    expect(invalid.settlements[0]?.executed).toBe(false)
    expect(invalid.settlements[0]?.result).toMatchObject({ status: 'failed', metadata: { code: 'invalid_tool_arguments' } })
    expect(execute).not.toHaveBeenCalled()
  })

  it('binds exact identity, derives a stable invocation id, and executes once per invocation', async () => {
    const execute = vi.fn<ExecuteHostTool>(async () => ({
      status: 'completed' as const,
      content: [{ type: 'text' as const, text: 'Radiology is on level 2.' }],
      reasonCode: 'lookup_context.completed',
    }))
    const tool = await resolveLookupTool({ execute })
    const context = executionContext()

    const [first, replay] = await Promise.all([tool.execute(context), tool.execute(context)])

    expect(first).toBe(replay)
    expect(execute).toHaveBeenCalledOnce()
    const request = execute.mock.calls[0]![0]
    expect(request).toMatchObject({
      capabilityId: 'builtin:lookup_context', toolName: 'lookup_context', sessionId: SESSION_ID,
      turnId: TURN_ID, modelTurn: 1, callId: 'call-1', arguments: { query: 'radiology' },
    })
    expect(request.invocationId).toBe('hbs-harness-tool-invocation:v1:["session-1","turn-1",1,"call-1","builtin:lookup_context"]')
    expect(request.signal).toBe(context.signal)

    await tool.execute(executionContext({ modelTurn: 2 }))
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[1]![0].invocationId).not.toBe(request.invocationId)
  })

  it('rejects resolver and execution contexts outside the exact bound turn', async () => {
    const execute = vi.fn<ExecuteHostTool>(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'unused' }] }))
    const resolver = createHbsHarnessToolResolver({
      sessionId: SESSION_ID, turnId: TURN_ID, registrations: [LOOKUP_CONTEXT_REGISTRATION], executionPort: { execute },
    })

    await expect(Promise.resolve().then(() => resolver(resolverContext({ turnId: 'turn-2' })))).rejects.toThrow('exact HBS turn binding')
    const [tool] = await resolver(resolverContext())
    await expect(Promise.resolve().then(() => tool!.execute(executionContext({ sessionId: 'session-2' })))).rejects.toThrow('exact HBS turn binding')
    expect(execute).not.toHaveBeenCalled()
  })

  it('maps cancellation from the Host port without losing the AbortSignal', async () => {
    const execute = vi.fn<ExecuteHostTool>((request) => new Promise<HbsHarnessToolHostOutcome>((resolve) => {
      const cancelled = () => resolve({ status: 'cancelled', content: [{ type: 'text', text: 'Lookup cancelled.' }], reasonCode: 'lookup_context.cancelled' })
      if (request.signal.aborted) cancelled()
      else request.signal.addEventListener('abort', cancelled, { once: true })
    }))
    const tool = await resolveLookupTool({ execute })
    const controller = new AbortController()
    const pending = tool.execute(executionContext({ signal: controller.signal }))
    await Promise.resolve()
    controller.abort()

    await expect(pending).resolves.toEqual({
      status: 'cancelled', content: [{ type: 'text', text: 'Lookup cancelled.' }],
      metadata: { reasonCode: 'lookup_context.cancelled' }, retryable: false,
    })
    expect(execute.mock.calls[0]![0].signal).toBe(controller.signal)
  })

  it('maps Host terminal outcomes to portable Core statuses', () => {
    expect(projectHbsHostToolOutcomeToHarnessToolResult({ status: 'completed', content: [{ type: 'text', text: 'ok' }] })).toEqual({
      status: 'completed', content: [{ type: 'text', text: 'ok' }],
    })
    expect(projectHbsHostToolOutcomeToHarnessToolResult({ status: 'failed', content: [{ type: 'text', text: 'failed' }], reasonCode: 'lookup_context.failed', retryable: true })).toEqual({
      status: 'failed', content: [{ type: 'text', text: 'failed' }], metadata: { reasonCode: 'lookup_context.failed' }, retryable: true,
    })
    expect(projectHbsHostToolOutcomeToHarnessToolResult({ status: 'post_execution_unknown', content: [{ type: 'text', text: 'The final outcome is unknown.' }], reasonCode: 'lookup_context.outcome_unknown' })).toEqual({
      status: 'indeterminate', content: [{ type: 'text', text: 'The final outcome is unknown.' }], metadata: { reasonCode: 'lookup_context.outcome_unknown' }, retryable: false,
    })
  })

  it('drops authority-shaped Host fields instead of persisting them in Core results', async () => {
    const authority = Object.freeze({
      permissionState: { token: 'must-not-cross' },
      sandbox: { root: 'D:/private' },
      workspace: { path: 'D:/workspace' },
    })
    const execute = vi.fn<ExecuteHostTool>(async () => ({
      status: 'completed' as const,
      content: [{ type: 'text' as const, text: 'Safe lookup result.', authority }],
      authority, permissionState: authority.permissionState, sandbox: authority.sandbox, workspace: authority.workspace,
    }))
    const tool = await resolveLookupTool({ execute })
    const result = await tool.execute(executionContext())

    expect(result).toEqual({ status: 'completed', content: [{ type: 'text', text: 'Safe lookup result.' }] })
    expect(JSON.stringify(result)).not.toContain('must-not-cross')
    expect(JSON.stringify(result)).not.toContain('D:/private')
    expect(JSON.stringify(result)).not.toContain('D:/workspace')
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.content)).toBe(true)
    expect(Object.isFrozen(result.content[0])).toBe(true)
  })
})

describe('HBS tool progress guidance, file editing, interaction tools, and catalog projection', () => {
  it('keeps requested repeats, local negative tests and corrected execution distinct through a complete turn', async () => {
    const guidance = buildDirectApiToolLoopGuidance({ messages: [], turnIntent: 'generic_chat', allowedTools: ['mcp_add'] }, { exposedRuntimeToolNames: [] })
    expect(guidance).toContain('actual tool arguments/results')
    expect(guidance).not.toContain('Invalid-input tests')
    expect(guidance).not.toContain('Tool loop budget:')
    const executed: JsonObject[] = []
    let step = 0
    const core = createHarnessCore({
      tools: [{
        name: 'mcp_add',
        inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
        execute: ({ arguments: args }) => {
          executed.push(args)
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify({ sum: Number(args.a) + Number(args.b) }) }] }
        },
      }],
      model: {
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          step += 1
          expect(request.systemPrompt).toBe(guidance)
          const previousCall = request.messages.flatMap((message) => message.toolCalls ?? []).at(-1)
          const previousResult = request.messages.filter((message) => message.role === 'tool').at(-1)
          if (step === 2 || step === 3) {
            expect(previousCall?.arguments).toEqual({ a: 17, b: 25 })
            expect(previousResult?.toolResult?.status).toBe('completed')
            expect(previousResult?.content).toEqual([{ type: 'text', text: '{"sum":42}' }])
            expect(executed).toHaveLength(step - 1)
          }
          if (step === 4) {
            expect(previousCall?.arguments).toEqual({ a: 17 })
            expect(previousResult?.toolResult?.status).toBe('failed')
            expect(JSON.stringify(previousResult?.content)).toContain('b')
            expect(executed).toHaveLength(2)
          }
          if (step === 5) {
            expect(previousCall?.arguments).toEqual({ a: 3, b: 4 })
            expect(previousResult?.content).toEqual([{ type: 'text', text: '{"sum":7}' }])
            yield { type: 'text_delta', delta: 'Two requested repeats returned 42. Missing b was rejected locally, so the remote invalid-input case remains untested. Corrected input returned 7.' }
            yield { type: 'done' }
            return
          }
          const args: JsonObject = step <= 2 ? { a: 17, b: 25 } : step === 3 ? { a: 17 } : { a: 3, b: 4 }
          yield { type: 'tool_call', call: { id: `add-${step}`, name: 'mcp_add', arguments: args, argumentsJson: JSON.stringify(args) } }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      },
    })
    let terminal = ''
    for await (const event of core.runTurn({
      sessionId: 'tool-progress', systemPrompt: guidance,
      message: [{ type: 'text', text: 'Repeat the addition twice, test missing b, then verify a corrected request.' }],
    })) terminal = event.type
    expect(terminal).toBe('turn_completed')
    expect(step).toBe(5)
    expect(executed).toEqual([{ a: 17, b: 25 }, { a: 17, b: 25 }, { a: 3, b: 4 }])
  })

  it('still lets the user stop after a successful repeated observation', async () => {
    const controller = new AbortController()
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: 'still waiting' }] }))
    let step = 0
    const core = createHarnessCore({
      tools: [{ name: 'poll', inputSchema: { type: 'object', properties: {} }, execute }],
      model: {
        async *stream(): AsyncGenerator<HarnessModelEvent> {
          step += 1
          if (step === 3) controller.abort()
          yield { type: 'tool_call', call: { id: `poll-${step}`, name: 'poll', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      },
    })
    let terminal = ''
    for await (const event of core.runTurn({
      sessionId: 'stop-polling', signal: controller.signal,
      systemPrompt: buildDirectApiToolLoopGuidance({ messages: [], turnIntent: 'generic_chat', allowedTools: ['poll'] }),
      message: [{ type: 'text', text: 'Observe until I stop.' }],
    })) terminal = event.type
    expect(terminal).toBe('turn_cancelled')
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('batches consecutive deletes without pre-reading binaries and edits before moving the updated file', async () => {
    const readExecute = vi.fn<HarnessTool['execute']>(async () => ({ status: 'failed' as const, content: [{ type: 'text' as const, text: 'binary read must not run' }] }))
    const editExecute = vi.fn<HarnessTool['execute']>(async () => ({ status: 'completed' as const, content: [{ type: 'text' as const, text: '{"ok":true}' }] }))
    const invokeCalls: Array<{ name: string; args: JsonObject }> = []

    const leaves: readonly HarnessTool[] = [
      { name: 'read', inputSchema: { type: 'object', properties: {} }, execute: readExecute },
      { name: 'edit', inputSchema: { type: 'object', properties: { path: { type: 'string' }, edits: { type: 'array' } }, required: ['path', 'edits'], additionalProperties: false }, execute: editExecute },
      { name: 'write', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'move', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
      { name: 'trash_files', inputSchema: { type: 'object', properties: {} }, execute: vi.fn() },
    ]

    const tools = createHbsFileEditingTools(leaves)
    expect(tools.map((tool) => tool.name)).toEqual(['apply_patch'])

    const patch = [
      '*** Begin Patch',
      '*** Delete File: assets/logo.png',
      '*** Delete File: assets/icon.ico',
      '*** Update File: src/app.ts',
      '*** Move to: src/renamed.ts',
      '@@',
      '-const oldVal = 1',
      '+const oldVal = 2',
      '*** End Patch',
    ].join('\n')

    const result = await tools[0]!.execute({
      sessionId: 's1', turnId: 't1', modelTurn: 1, callId: 'patch-1', arguments: { patch }, signal: new AbortController().signal,
      invokeTool: async (call) => {
        if (call.name === 'move') expect(editExecute).toHaveBeenCalledOnce()
        invokeCalls.push({ name: call.name, args: call.arguments as JsonObject })
        return { status: 'completed', content: [{ type: 'text', text: '{"ok":true}' }] }
      },
    })
    expect(result.status).toBe('completed')
    expect(readExecute).not.toHaveBeenCalled()
    expect(invokeCalls).toEqual([
      { name: 'trash_files', args: { paths: ['assets/logo.png', 'assets/icon.ico'] } },
      { name: 'move', args: { items: [{ path: 'src/app.ts', destination_path: 'src/renamed.ts' }] } },
    ])
    expect(editExecute).toHaveBeenCalledOnce()
    expect(editExecute.mock.calls[0]![0]).toMatchObject({
      parentCallId: 'patch-1', callId: 'patch-1_file_1',
      arguments: { path: 'src/app.ts', patch: '@@\n-const oldVal = 1\n+const oldVal = 2' },
    })
  })

  it('adds nonblocking delivery only for eligible Astra chats and rejects missing or blank messages', async () => {
    const names = (userMessageModel: string, asyncToolsEnabled: boolean | 'claude') =>
      createHbsHarnessInteractionTools({ userMessageModel, asyncToolsEnabled }).map(tool => tool.name)
    expect(names('gpt-6.3-astra', false)).toEqual([])
    expect(names('gpt-6.3-astra', 'claude')).toEqual(['wait_for_tools'])
    expect(names('gpt-6.2-astra', true)).toEqual(['wait_for_tools'])
    expect(names('openai-codex/gpt-6.3-astra-fast', true)).toEqual(['wait_for_tools', 'send_message_to_user_async'])
    const notify = createHbsHarnessInteractionTools({ userMessageModel: 'gpt-6.3-astra' })[1]!
    const execution = { sessionId: 'chat', turnId: 'turn', modelTurn: 1, callId: 'status', signal: new AbortController().signal }
    const emitMessage = vi.fn()
    const invalid: JsonObject[] = [{}, { message: '   ' }]
    for (const args of invalid) {
      expect((await notify.execute({ ...execution, arguments: args, emitMessage })).status).toBe('failed')
    }
    expect(emitMessage).not.toHaveBeenCalled()
    expect((await notify.execute({ ...execution, arguments: { message: 'Update' } })).status).toBe('failed')
    emitMessage.mockRejectedValueOnce(new Error('storage failed'))
    await expect(notify.execute({ ...execution, arguments: { message: 'Update' }, emitMessage })).rejects.toThrow('storage failed')
  })

  it('exposes only wait_for_tools by default and keeps retired context receipts readable', async () => {
    expect(createHbsHarnessInteractionTools({ asyncToolsEnabled: false })).toEqual([])
    const [claudeWait] = createHbsHarnessInteractionTools({ asyncToolsEnabled: 'claude' })
    expect(claudeWait?.description).toContain('first result')
    expect(claudeWait?.description).not.toContain('handle')
    const active = createHbsHarnessInteractionTools({ asyncToolsEnabled: true })
    expect(active.map((tool) => tool.name)).toEqual(['wait_for_tools'])
    expect(formatToolDisplayName('get_context_remaining')).toBe('get_context_usage')
    expect(formatToolDisplayName('new_context')).toBe('compact_context')

    const waitTool = active[0]!
    const waitForTools = vi.fn(async () => ({ status: 'completed' as const, callIds: ['call-1'] }))
    const result = await waitTool.execute({
      sessionId: 'interaction-tools', turnId: 'turn-1', modelTurn: 1, callId: 'wait-1',
      arguments: { task_handles: ['call-1'] }, signal: new AbortController().signal, waitForTools,
    })
    expect(result.status).toBe('completed')
    expect(waitForTools).toHaveBeenCalledWith(['call-1'])
  })

  it('projects Core Chat Runtime tool catalog with programmatic, schedule, and native lifecycle tools without retired tools', () => {
    const catalog = projectHbsCoreChatRuntimeToolCatalog()
    for (const name of ['run_code', 'read_program_result', 'wait_for_tools', 'schedule', 'get_goal', 'update_goal']) {
      const entries = catalog.entries.filter((entry) => entry.logicalName === name)
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({
        runtime: { installed: true, enabled: true, defaultMounted: true },
        hbsCoreChat: { available: true, reasonCode: null, reason: null },
      })
    }
    for (const retired of ['send_user_message', 'get_context_remaining', 'new_context', 'schedule_create', 'schedule_list', 'schedule_update']) {
      expect(catalog.entries.some((entry) => entry.logicalName === retired)).toBe(false)
    }
    for (const name of [...AGENT_TASK_TOOL_NAMES, ...STAGE_WORKFLOW_TOOL_NAMES]) {
      expect(catalog.entries.find((entry) => entry.logicalName === name)).toMatchObject({
        runtime: { installed: true, enabled: true, defaultMounted: true },
        hbsCoreChat: { available: true, reasonCode: null },
      })
    }
    expect(catalog.entries.some((entry) => /cli|claude_code|grok_build/.test(entry.logicalName))).toBe(false)
    for (const name of ['file_read', 'view_image']) {
      expect(catalog.entries.find((entry) => entry.logicalName === name)).toMatchObject({
        runtime: { installed: true, enabled: true },
        hbsCoreChat: { available: true, reasonCode: null, reason: null },
      })
    }
  })
})
