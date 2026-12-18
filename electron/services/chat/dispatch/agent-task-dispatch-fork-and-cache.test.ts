// SPDX-License-Identifier: MPL-2.0
import {
  call,
  codexRequest,
  fixture,
  grantWorkspacePermissionProfile,
  installAgentTaskDispatchHarnessLifecycle,
  results,
  send,
  text,
} from './test-support/agent-task-dispatch-harness'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import { readSubagentProfiles } from '@shared/agents/subagentProfiles'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import {
  buildSubagentCacheAffinityId,
  resolveSessionCacheAffinityId,
  resolveSubagentCacheProfileKey,
} from '../../harness/agents/agent-task-session'
import { rebuildHbsHarnessCoreRequestPrefix } from '../../harness/chat/hbs-harness-core-request-prefix'
import { getSessionById } from '../../persistence/database/app-database'
import { createMainOwnedSession } from '../../persistence/main-owned-session-service'
import { createAnthropicHarnessModelRequest } from '../../providers/anthropic/anthropic-harness-model'
import { projectHarnessModelRequestToOpenAICompatible } from '../../providers/openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-model'
import * as mcpInspector from '../../tools/mcp/mcp-server-inspector'

describe('native task fork prefix parity, hosted search, and cache affinity', () => {
  installAgentTaskDispatchHarnessLifecycle('dispatch-fork-')

  it.each(['fresh', 'fork'] as const)('keeps the full wire prefix of a %s parent when it spawns a nested native fork', async parentMode => {
    fixture.workspaceTools = true
    const root = createMainOwnedSession({
      title: 'Nested fork',
      provisional: false,
      initialMetadata: {
        preferredWorkspaceId: 'native-tool-workspace',
        preferredWorkspacePath: fixture.workspaceRoot,
        preferredProjectPath: fixture.workspaceRoot,
        webSearchExecution: 'off',
      },
    })
    let parentRequest: HarnessModelRequest | undefined
    let grandchild: HarnessModelRequest | undefined
    let release!: () => void
    const sampled = new Promise<void>(resolve => { release = resolve })
    fixture.model = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        const prompt = text(request)
        if (prompt.includes('NESTED_FORK_LEAF')) {
          grandchild = request
          release()
        } else if (prompt.includes('NESTED_FORK_PARENT')) {
          const settled = (id: string) => request.messages.some(message => message.toolResult?.callId === id)
          if (!settled('parent-lookup')) {
            yield call(request, 'parent-lookup', 'access_tool_catalog', { query: 'read' })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (!settled('nested-dispatch')) {
            parentRequest = request
            yield call(request, 'nested-dispatch', 'dispatch_agent_task', { title: 'Leaf', prompt: 'NESTED_FORK_LEAF', context_mode: 'fork' })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          await sampled
        } else if (!request.messages.some(message => message.toolResult?.callId === 'root-dispatch')) {
          yield call(request, 'root-dispatch', 'dispatch_agent_task', { title: 'Middle', prompt: 'NESTED_FORK_PARENT', context_mode: parentMode })
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        } else {
          await sampled
        }
        yield { type: 'text_delta', delta: 'Completed.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    expect(await send(root.id, 'Review the nested task prefix.')).toMatchObject({ ok: true })
    const service = currentAgentTaskService()!
    const descendants = service.list(root.id)
    expect(descendants).toHaveLength(2)
    for (const task of descendants) {
      const settled = await service.wait(root.id, task.id, undefined, Infinity, new AbortController().signal)
      expect(settled.task.executions.at(-1)?.status).toBe('completed')
    }
    if (!parentRequest || !grandchild) throw new Error('Missing a nested fork sample')
    const identities = grandchild.context.filter(entry => entry.id?.startsWith('agent-identity:'))
    expect(identities).toHaveLength(2)
    const [ancestor, own] = identities
    expect(ancestor!.id).toBe(parentRequest.context.find(entry => entry.id?.startsWith('agent-identity:'))?.id)
    expect(ancestor!.metadata?.placement).toBe(parentMode === 'fresh' ? 'session_prefix' : 'fork_prefix')
    expect(own!.metadata?.placement).toBe('fork_prefix')
    const parentWire = codexRequest(parentRequest)
    const childWire = codexRequest(grandchild)
    expect(childWire.instructions).toBe(parentWire.instructions)
    expect(childWire.tools).toEqual(parentWire.tools)
    const ownIndex = childWire.input.findIndex(item => JSON.stringify(item).includes(own!.id!))
    expect(ownIndex).toBe(parentWire.input.length)
    expect(JSON.stringify(childWire.input.slice(0, ownIndex))).toBe(JSON.stringify(parentWire.input))
    const cold = await rebuildHbsHarnessCoreRequestPrefix({
      sessionId: grandchild.sessionId,
      includeTools: false,
      metadata: getSessionById(grandchild.sessionId)?.metadata ?? {},
      executionRoute: {
        kind: 'direct_model',
        backendType: 'native_agent',
        providerId: 'deepseek',
        modelId: 'deepseek-v4-flash',
        authOwner: 'host',
      },
    })
    expect(cold.context.filter(entry => entry.id?.startsWith('agent-identity:'))).toEqual(identities)
  })

  it.each(['fresh', 'fork', 'specialist-fork'] as const)('preserves authorized provider-hosted search for a %s child', async mode => {
    fixture.workspaceTools = true
    fixture.hostedSearch = true
    if (mode === 'specialist-fork') {
      fixture.subagents = {
        version: 1,
        revision: 1,
        profiles: [
          { id: 'review-specialist', name: 'Review specialist', description: 'Review the work.', enabled: true, personaId: 'master' },
        ],
      }
    }
    try {
      const parent = createMainOwnedSession({
        title: 'Delegated hosted search',
        provisional: false,
        initialMetadata: {
          preferredWorkspaceId: 'native-tool-workspace',
          preferredWorkspacePath: fixture.workspaceRoot,
          preferredProjectPath: fixture.workspaceRoot,
          webSearchExecution: 'auto',
        },
      })
      const samples: HarnessModelRequest[] = []
      let observeChild!: (request: HarnessModelRequest) => void
      const childSample = new Promise<HarnessModelRequest>(resolve => { observeChild = resolve })
      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request) {
          if (request.sessionId === parent.id) samples.push(request)
          else if (currentAgentTaskService()!.documentForChild(request.sessionId)?.parentSessionId === parent.id) observeChild(request)
          if (request.sessionId === parent.id && !request.messages.some(message => message.role === 'tool')) {
            yield call(request, 'delegate-search', 'dispatch_agent_task', {
              title: 'Search child',
              prompt: 'Answer with the delegated search surface.',
              context_mode: mode === 'fresh' ? 'fresh' : 'fork',
              ...(mode === 'specialist-fork' ? { profile_id: 'review-specialist' } : {}),
            })
            if (mode === 'fork') getCapabilityBroker().clearHarnessCoreRequestPrefix(parent.id)
            yield { type: 'done', finishReason: 'tool_calls' }
          } else if (request.sessionId === parent.id && results(request).length === 1) {
            yield call(request, 'wait-search', 'inspect_agent_tasks', { task_id: (results(request)[0]!.task as { id: string }).id })
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Done.' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      }
      const outcome = await send(parent.id, 'Check delegated search.', 'xai', 'grok-4.6')
      expect(outcome).toMatchObject({ ok: true })
      const child = await childSample
      const service = currentAgentTaskService()!
      const ownedTask = service.documentForChild(child.sessionId)!
      const settled = await service.wait(parent.id, ownedTask.id, undefined, Infinity, new AbortController().signal)
      expect(settled.task.executions.at(-1)?.status).toBe('completed')
      expect(samples[0]!.hostedTools?.[0]?.profileId).toBe('xai-responses:web_search')
      expect(child.hostedTools).toEqual(samples[0]!.hostedTools)
      const config = { provider: 'xai', model: 'grok-4.6' }
      const wire = createResponsesHarnessModelRequest(config, child)
      expect(wire.tools?.some(tool => tool.type === 'web_search')).toBe(true)
      if (mode === 'fork') {
        const sampledParent = createResponsesHarnessModelRequest(config, samples[0]!)
        expect(wire.tools).toEqual(sampledParent.tools)
        expect(wire.instructions).toBe(sampledParent.instructions)
      }
      if (mode === 'specialist-fork') {
        expect(child.context.some(entry => entry.metadata?.placement === 'fork_prefix')).toBe(true)
        expect(samples[0]!.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('publish_ui')
        expect(child.tools.find(tool => tool.name === 'access_tool_catalog')?.description).not.toContain('publish_ui')
      }
    } finally { fixture.hostedSearch = false }
  })

  it('keeps fork history and cache affinity while projecting current child permissions and executable tools', async () => {
    fixture.workspaceTools = true
    const agentsMdPath = path.join(fixture.workspaceRoot, 'AGENTS.md')
    const memoryDir = path.join(fixture.workspaceRoot, '.hongbaoshu')
    const memoryFilePath = path.join(memoryDir, 'MEMORY.md')
    fs.mkdirSync(memoryDir, { recursive: true })
    fs.writeFileSync(agentsMdPath, '# Workspace Contract\nKeep read-only reviews strictly evidence-bound.\n', 'utf8')
    fs.writeFileSync(memoryFilePath, '# Project Memory\n- Reader module lives under src/reader.\n', 'utf8')
    fs.writeFileSync(path.join(fixture.workspaceRoot, 'reader.ts'), 'export const READER_READY = true\n', 'utf8')
    const mcpDirectory = path.join(memoryDir, 'mcp')
    fs.mkdirSync(mcpDirectory, { recursive: true })
    fs.writeFileSync(path.join(mcpDirectory, 'fork-docs.json'), JSON.stringify({
      id: 'fork-docs',
      kind: 'mcp-server',
      schemaVersion: 1,
      version: '1',
      name: 'Fork docs',
      scope: 'workspace',
      source: 'local',
      transport: 'http',
      url: 'https://fork-docs.invalid/mcp',
      enabled: true,
    }))
    const inspection = vi.spyOn(mcpInspector, 'inspectMcpServer').mockResolvedValue({
      serverId: 'fork-docs',
      ok: true,
      status: 'ok',
      startedAt: new Date().toISOString(),
      durationMs: 1,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
      resources: [],
      prompts: [],
      errors: [],
    })

    try {
      const parentSession = createMainOwnedSession({
        title: 'Step-1 fork cache prefix parity',
        provisional: false,
        initialMetadata: {
          preferredWorkspaceId: 'native-tool-workspace',
          preferredWorkspacePath: fixture.workspaceRoot,
          preferredProjectPath: fixture.workspaceRoot,
          asyncToolSurfaceVersion: 'v2',
          serviceMcpServerIds: ['fork-docs'],
        },
      })
      grantWorkspacePermissionProfile(parentSession.id, 'reviewer', `confirm-fork-step1-${parentSession.id}`)

      let parentFirstRequest: HarnessModelRequest | undefined
      let childFirstRequest: HarnessModelRequest | undefined
      let childFollowupRequest: HarnessModelRequest | undefined

      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          const prompt = text(request)
          if (prompt.includes('STEP1_FORK_CHILD_FOLLOWUP')) {
            childFollowupRequest = request
            yield { type: 'text_delta', delta: 'FORK_CHILD_FOLLOWUP_OK' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          if (prompt.includes('STEP1_FORK_CHILD_TASK')) {
            if (!childFirstRequest) {
              childFirstRequest = request
              yield call(request, 'child-read-reader', 'read', { path: path.join(fixture.workspaceRoot, 'reader.ts') })
              yield call(request, 'child-denied-ui-query', 'access_tool_catalog', { name: 'publish_ui' })
              yield call(request, 'child-denied-goal-call', 'access_tool_catalog', { name: 'create_goal', arguments_json: '{}' })
              yield call(request, 'child-denied-settings', 'access_tool_catalog', { name: 'manage_settings', arguments_json: '{}' })
              yield call(request, 'child-mcp-list', 'access_mcp_service', { action: 'list', server_id: 'fork-docs' })
              yield call(request, 'child-mcp-unselected', 'access_mcp_service', { action: 'get', server_id: 'fork-docs', tool_name: 'unselected_leaf' })
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            for (const id of ['child-denied-ui-query', 'child-denied-goal-call', 'child-denied-settings']) {
              const result = request.messages.find(message => message.toolResult?.callId === id)
              expect(result?.toolResult?.status).toBe('failed')
              expect(JSON.stringify(result?.content)).toContain('unavailable in this delegated task')
            }
            const list = request.messages.find(message => message.toolResult?.callId === 'child-mcp-list')
            expect(list?.toolResult?.status).toBe('completed')
            expect(JSON.stringify(list?.content)).toContain('lookup')
            expect(request.messages.find(message => message.toolResult?.callId === 'child-mcp-unselected')?.toolResult?.status).toBe('failed')
            yield { type: 'text_delta', delta: 'FORK_CHILD_INITIAL_OK' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }

          if (!parentFirstRequest) {
            parentFirstRequest = request
            const direct = request.tools.map(tool => tool.name)
            expect(direct).toEqual(expect.arrayContaining(['dispatch_agent_task', 'wait_for_activity', 'read_task_result']))
            expect(direct).not.toContain('inspect_agent_tasks')
            const directory = request.tools.find(tool => tool.name === 'access_tool_catalog')?.description
            for (const name of ['followup_agent_task', 'interrupt_agent', 'list_task_activity', 'transfer_task_service', 'control_task_worktree']) {
              expect(direct).not.toContain(name)
              expect(directory).toContain(name)
            }
          } else {
            expect(request.tools).toEqual(parentFirstRequest.tools)
          }
          const data = results(request)
          if (!data.length) {
            yield call(request, 'p-fork-spawn', 'dispatch_agent_task', {
              name: 'reader_reviewer',
              title: 'Reader fork reviewer',
              prompt: 'STEP1_FORK_CHILD_TASK: inspect reader.ts',
              context_mode: 'fork',
            })
          } else if (data.length === 1) {
            yield call(request, 'p-fork-wait-1', 'wait_for_activity', {
              targets: ['./reader_reviewer'],
              timeout_ms: 5000,
            })
          } else if (data.length === 2) {
            yield call(request, 'p-fork-resume', 'followup_agent_task', {
              target: './reader_reviewer',
              prompt: 'STEP1_FORK_CHILD_FOLLOWUP: confirm follow-up prefix',
            })
          } else if (data.length === 3) {
            yield call(request, 'p-fork-wait-2', 'wait_for_activity', {
              after: String(data[1]!.cursor),
              targets: ['./reader_reviewer'],
              timeout_ms: 5000,
            })
          } else {
            yield { type: 'text_delta', delta: 'Step-1 fork parity verified.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      }

      const outcome = await send(parentSession.id, 'Spawn a step-1 fork child and resume it.')
      expect(outcome).toMatchObject({ ok: true, assistantResponseText: 'Step-1 fork parity verified.' })
      expect(parentFirstRequest).toBeDefined()
      expect(childFirstRequest).toBeDefined()
      expect(childFollowupRequest).toBeDefined()

      const parentCodex = codexRequest(parentFirstRequest!)
      const childCodex = codexRequest(childFirstRequest!)
      const childFollowupCodex = codexRequest(childFollowupRequest!)

      expect(childCodex.instructions).toContain('<permissions_instructions>')
      expect(childFollowupCodex.instructions).toBe(childCodex.instructions)
      expect(resolveSessionCacheAffinityId(childFirstRequest!.sessionId)).toBe(parentSession.id)

      const parentNames = parentFirstRequest!.tools.map(tool => tool.name)
      const childNames = childFirstRequest!.tools.map(tool => tool.name)
      expect(parentFirstRequest!.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('publish_ui')
      expect(parentFirstRequest!.systemPrompt).toContain('Generative UI policy: conservative.')
      expect(JSON.stringify(parentFirstRequest!.messages)).not.toContain('Generative UI policy:')
      expect(childFirstRequest!.systemPrompt).toBe(parentFirstRequest!.systemPrompt)
      expect(childFirstRequest!.systemPromptCachePrefixLength).toBe(parentFirstRequest!.systemPromptCachePrefixLength)
      expect(childCodex.instructions).toBe(parentCodex.instructions)
      expect(childCodex.tools).toEqual(parentCodex.tools)
      expect(childFirstRequest!.tools).toEqual(parentFirstRequest!.tools)
      expect(childFirstRequest!.hostedTools).toEqual(parentFirstRequest!.hostedTools)
      expect(childNames).not.toContain('publish_ui')
      expect(childFirstRequest!.tools.find(tool => tool.name === 'access_tool_catalog')?.description).toContain('publish_ui')
      expect(childNames).not.toContain('create_goal')
      expect(childNames).toContain('read')
      expect(childNames).toContain('access_mcp_service')
      expect(parentFirstRequest!.tools.find(tool => tool.name === 'access_mcp_service')?.description).toContain('fork-docs (Fork docs)')
      expect(childFirstRequest!.tools.find(tool => tool.name === 'access_tool_catalog')?.description).not.toMatch(/mcp_[0-9a-f]{32}/)
      expect(childFollowupRequest!.tools).toEqual(childFirstRequest!.tools)
      expect(parentNames.indexOf('access_tool_catalog')).toBeGreaterThan(parentNames.indexOf('read'))

      expect(parentCodex.input.length).toBeGreaterThanOrEqual(3)
      const boundary = childCodex.input.findIndex(item => JSON.stringify(item).includes('agent-identity:'))
      expect(boundary).toBeGreaterThan(0)
      expect(JSON.stringify(childCodex.input.slice(0, boundary))).toBe(JSON.stringify(parentCodex.input.slice(0, boundary)))
      expect(childFollowupCodex.input.slice(0, 3)).toEqual(childCodex.input.slice(0, 3))

      const identityMsg = JSON.stringify(childCodex.input[boundary])
      expect(identityMsg).toContain('agent-identity:')
      expect(identityMsg).toContain('unavailable in this delegated task')
      expect(identityMsg).not.toContain('<permissions_instructions>')
      // Non-fork (fresh/workflow) subagents share profile-scoped affinity with siblings without colliding with root.
      expect(buildSubagentCacheAffinityId(parentSession.id, 'fork', 'reviewer', parentSession.id)).toBe(parentSession.id)
      expect(buildSubagentCacheAffinityId(parentSession.id, 'subagent', 'reviewer')).toBe(`${parentSession.id}:subagent:reviewer`)
      expect(buildSubagentCacheAffinityId(parentSession.id, 'subagent', 'coder')).toBe(`${parentSession.id}:subagent:coder`)
    } finally {
      inspection.mockRestore()
      await fs.promises.rm(agentsMdPath, { force: true, maxRetries: 15, retryDelay: 100 })
      await fs.promises.rm(memoryDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
      await fs.promises.rm(path.join(fixture.workspaceRoot, 'reader.ts'), { force: true, maxRetries: 15, retryDelay: 100 })
    }
  }, 20000)

  it('preserves same-directory fork wire prefix and authority isolation when followed up from later parent turns', async () => {
    fixture.workspaceTools = true
    const agentsMdPath = path.join(fixture.workspaceRoot, 'AGENTS.md')
    const memoryDir = path.join(fixture.workspaceRoot, '.hongbaoshu')
    const memoryFilePath = path.join(memoryDir, 'MEMORY.md')
    fs.mkdirSync(memoryDir, { recursive: true })
    fs.writeFileSync(agentsMdPath, '# Workspace Contract\nPreserve fork prefix across parent turns.\n', 'utf8')
    fs.writeFileSync(memoryFilePath, '# Project Memory\n- Followup module lives under src/followup.\n', 'utf8')
    const mcpDirectory = path.join(memoryDir, 'mcp')
    fs.mkdirSync(mcpDirectory, { recursive: true })
    fs.writeFileSync(path.join(mcpDirectory, 'fork-docs.json'), JSON.stringify({
      id: 'fork-docs',
      kind: 'mcp-server',
      schemaVersion: 1,
      version: '1',
      name: 'Fork docs',
      scope: 'workspace',
      source: 'local',
      transport: 'http',
      url: 'https://fork-docs.invalid/mcp',
      enabled: true,
    }))
    const inspection = vi.spyOn(mcpInspector, 'inspectMcpServer').mockResolvedValue({
      serverId: 'fork-docs',
      ok: true,
      status: 'ok',
      startedAt: new Date().toISOString(),
      durationMs: 1,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
      resources: [],
      prompts: [],
      errors: [],
    })

    try {
      const parentSession = createMainOwnedSession({
        title: 'Cross-parent-turn fork followup parent',
        provisional: false,
        initialMetadata: {
          preferredWorkspaceId: 'native-tool-workspace',
          preferredWorkspacePath: fixture.workspaceRoot,
          preferredProjectPath: fixture.workspaceRoot,
          asyncToolSurfaceVersion: 'v2',
          serviceMcpServerIds: ['fork-docs'],
        },
      })
      grantWorkspacePermissionProfile(parentSession.id, 'reviewer', `confirm-cross-turn-fork-${parentSession.id}`)

      let parentTurn1Request: HarnessModelRequest | undefined
      let childTurn1Request: HarnessModelRequest | undefined
      let childTurn2Request: HarnessModelRequest | undefined
      let childTurn3Request: HarnessModelRequest | undefined

      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request) {
          const allText = text(request)
          if (request.sessionId !== parentSession.id) {
            if (allText.includes('CROSS_TURN_CHILD_3')) {
              childTurn3Request ??= request
              yield { type: 'text_delta', delta: 'CHILD_TURN_3_OK' }
              yield { type: 'done', finishReason: 'stop' }
              return
            }
            if (allText.includes('CROSS_TURN_CHILD_2')) {
              if (!childTurn2Request) {
                childTurn2Request = request
                yield call(request, 'child-t2-denied-ui', 'access_tool_catalog', { name: 'publish_ui' })
                yield call(request, 'child-t2-denied-goal', 'access_tool_catalog', { name: 'create_goal', arguments_json: '{}' })
                yield { type: 'done', finishReason: 'tool_calls' }
                return
              }
              for (const id of ['child-t2-denied-ui', 'child-t2-denied-goal']) {
                const denied = request.messages.find(message => message.toolResult?.callId === id)
                expect(denied?.toolResult?.status).toBe('failed')
                expect(JSON.stringify(denied?.content)).toContain('unavailable in this delegated task')
              }
              yield { type: 'text_delta', delta: 'CHILD_TURN_2_OK' }
              yield { type: 'done', finishReason: 'stop' }
              return
            }
            if (allText.includes('CROSS_TURN_CHILD_1')) {
              childTurn1Request ??= request
              yield { type: 'text_delta', delta: 'CHILD_TURN_1_OK' }
              yield { type: 'done', finishReason: 'stop' }
              return
            }
            yield { type: 'text_delta', delta: 'IGNORED_UNRELATED_SESSION' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }

          const waitCursor = (callId: string) => {
            const raw = request.messages.find(message => message.toolResult?.callId === callId)?.content
              .flatMap(part => part.type === 'text' ? [part.text] : []).join('')
            return raw ? String((JSON.parse(raw) as { cursor?: string }).cursor ?? '') : ''
          }
          if (allText.includes('PARENT_TURN_3')) {
            if (!request.messages.some(message => message.toolResult?.callId === 'p3-followup')) {
              yield call(request, 'p3-followup', 'followup_agent_task', { target: './cross_turn_helper', prompt: 'CROSS_TURN_CHILD_3' })
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            if (!request.messages.some(message => message.toolResult?.callId === 'p3-wait')) {
              const after = waitCursor('p2-wait')
              yield call(request, 'p3-wait', 'wait_for_activity', { ...(after ? { after } : {}), targets: ['./cross_turn_helper'], timeout_ms: 5000 })
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            yield { type: 'text_delta', delta: 'PARENT_TURN_3_OK' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          if (allText.includes('PARENT_TURN_2')) {
            if (!request.messages.some(message => message.toolResult?.callId === 'p2-followup')) {
              yield call(request, 'p2-followup', 'followup_agent_task', { target: './cross_turn_helper', prompt: 'CROSS_TURN_CHILD_2' })
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            if (!request.messages.some(message => message.toolResult?.callId === 'p2-wait')) {
              const after = waitCursor('p1-wait')
              yield call(request, 'p2-wait', 'wait_for_activity', { ...(after ? { after } : {}), targets: ['./cross_turn_helper'], timeout_ms: 5000 })
              yield { type: 'done', finishReason: 'tool_calls' }
              return
            }
            yield { type: 'text_delta', delta: 'PARENT_TURN_2_OK' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          parentTurn1Request ??= request
          if (!request.messages.some(message => message.toolResult?.callId === 'p1-spawn')) {
            yield call(request, 'p1-spawn', 'dispatch_agent_task', {
              name: 'cross_turn_helper',
              title: 'Cross turn fork helper',
              prompt: 'CROSS_TURN_CHILD_1',
              context_mode: 'fork',
            })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (!request.messages.some(message => message.toolResult?.callId === 'p1-wait')) {
            yield call(request, 'p1-wait', 'wait_for_activity', { targets: ['./cross_turn_helper'], timeout_ms: 5000 })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'PARENT_TURN_1_OK' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }

      const sendTurn = (tag: string, content: string) =>
        send(parentSession.id, content, 'deepseek', 'deepseek-v4-flash', {
          requestId: `request-${parentSession.id}-${tag}`,
          messageId: `user-${parentSession.id}-${tag}`,
        })
      expect(await sendTurn('t1', 'PARENT_TURN_1')).toMatchObject({ ok: true, assistantResponseText: 'PARENT_TURN_1_OK' })
      expect(await sendTurn('t2', 'PARENT_TURN_2')).toMatchObject({ ok: true, assistantResponseText: 'PARENT_TURN_2_OK' })
      getCapabilityBroker().clearHarnessCoreRequestPrefix(parentSession.id)
      getCapabilityBroker().clearHarnessCoreRequestPrefix(childTurn1Request!.sessionId)
      expect(await sendTurn('t3', 'PARENT_TURN_3')).toMatchObject({ ok: true, assistantResponseText: 'PARENT_TURN_3_OK' })

      expect(parentTurn1Request).toBeDefined()
      expect(childTurn1Request).toBeDefined()
      expect(childTurn2Request).toBeDefined()
      expect(childTurn3Request).toBeDefined()

      const parentWire = codexRequest(parentTurn1Request!)
      const child1Wire = codexRequest(childTurn1Request!)
      const child2Wire = codexRequest(childTurn2Request!)
      const child3Wire = codexRequest(childTurn3Request!)

      for (const [sample, wire] of [[childTurn1Request!, child1Wire], [childTurn2Request!, child2Wire], [childTurn3Request!, child3Wire]] as const) {
        expect(sample.systemPrompt).toBe(parentTurn1Request!.systemPrompt)
        expect(sample.systemPromptCachePrefixLength).toBe(parentTurn1Request!.systemPromptCachePrefixLength)
        expect(sample.tools).toEqual(parentTurn1Request!.tools)
        expect(sample.hostedTools).toEqual(parentTurn1Request!.hostedTools)
        expect(wire.instructions).toBe(parentWire.instructions)
        expect(wire.tools).toEqual(parentWire.tools)
      }
      expect(JSON.stringify(child2Wire.input.slice(0, child1Wire.input.length))).toBe(JSON.stringify(child1Wire.input))
      expect(JSON.stringify(child3Wire.input.slice(0, child2Wire.input.length))).toBe(JSON.stringify(child2Wire.input))
    } finally {
      inspection.mockRestore()
      await fs.promises.rm(agentsMdPath, { force: true, maxRetries: 15, retryDelay: 100 })
      await fs.promises.rm(memoryDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    }
  }, 25000)

  it('unifies subagent cache affinity buckets by effective persona and shares turn-1 AGENTS.md prefix across non-fork siblings', async () => {
    const agentsMdPath = path.join(fixture.workspaceRoot, 'AGENTS.md')
    fs.writeFileSync(agentsMdPath, '# Repo Cache Rules\nShare this repository prompt prefix across sibling subagents.\n', 'utf8')
    try {
      fixture.workspaceTools = true
      fixture.personas = defaultAgentProfiles
      fixture.subagents = readSubagentProfiles(undefined, defaultAgentProfiles)
      fixture.agentDefaultsVersion = 1

      const parentSession = createMainOwnedSession({
        title: 'Sibling cache sharing parent',
        provisional: false,
        initialMetadata: {
          // This fixture compares the same Host prefix on several protocols. Provider search is tested on its own route.
          webSearchExecution: 'off',
          preferredWorkspaceId: 'ws-1',
          preferredWorkspacePath: fixture.workspaceRoot,
          preferredProjectPath: fixture.workspaceRoot,
        },
      })

      const childRequests = new Map<string, HarnessModelRequest>()
      fixture.model = {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          const prompt = text(request)
          for (const tag of ['CHILD_OMITTED', 'CHILD_MASTER', 'CHILD_CODER', 'CHILD_REVIEWER'] as const) {
            if (prompt.includes(tag)) {
              childRequests.set(tag, request)
              yield { type: 'text_delta', delta: `${tag}_OK` }
              yield { type: 'done', finishReason: 'stop' }
              return
            }
          }
          const toolMessages = request.messages.filter(m => m.role === 'tool')
          if (!toolMessages.length) {
            yield call(request, 'sp-1', 'dispatch_agent_task', { title: 'Omitted profile', prompt: 'CHILD_OMITTED', context_mode: 'fresh' })
            yield call(request, 'sp-2', 'dispatch_agent_task', { title: 'Master profile', prompt: 'CHILD_MASTER', profile_id: 'master', context_mode: 'fresh' })
            yield call(request, 'sp-3', 'dispatch_agent_task', { title: 'Coder profile', prompt: 'CHILD_CODER', profile_id: 'coder', context_mode: 'fresh' })
            yield call(request, 'sp-4', 'dispatch_agent_task', { title: 'Reviewer profile', prompt: 'CHILD_REVIEWER', profile_id: 'reviewer', context_mode: 'fresh' })
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (toolMessages.length === 4) {
            const spawned = results(request).map(item => (item.task as { id: string }).id)
            for (const [idx, taskId] of spawned.entries()) {
              yield call(request, `wait-${idx}`, 'inspect_agent_tasks', { task_id: taskId, timeout_ms: 10000 })
            }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'All sibling subagents completed.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }

      const outcome = await send(parentSession.id, 'Spawn four non-fork siblings across profile variants.')
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, assistantResponseText: 'All sibling subagents completed.' })

      const omittedReq = childRequests.get('CHILD_OMITTED')!
      const masterReq = childRequests.get('CHILD_MASTER')!
      const coderReq = childRequests.get('CHILD_CODER')!
      const reviewerReq = childRequests.get('CHILD_REVIEWER')!
      expect(omittedReq).toBeDefined()
      expect(masterReq).toBeDefined()
      expect(coderReq).toBeDefined()
      expect(reviewerReq).toBeDefined()

      // Omitted profile_id (inherits parent 'master'), 'master', and 'coder' (personaId: 'master') all share one bucket.
      expect(resolveSessionCacheAffinityId(omittedReq.sessionId)).toBe(`${parentSession.id}:subagent:master`)
      expect(resolveSessionCacheAffinityId(masterReq.sessionId)).toBe(`${parentSession.id}:subagent:master`)
      expect(resolveSessionCacheAffinityId(coderReq.sessionId)).toBe(`${parentSession.id}:subagent:master`)
      expect(resolveSessionCacheAffinityId(reviewerReq.sessionId)).toBe(`${parentSession.id}:subagent:reviewer`)

      // Extension roles stay scoped by package + agentId on top of their effective persona.
      expect(resolveSubagentCacheProfileKey({
        profileId: 'master',
        parentSessionId: parentSession.id,
        settings: {
          provider: 'deepseek',
          thinkingTier: 'off',
          subagent: {
            id: 'plugin:pkg-a:auditor',
            name: 'Auditor',
            description: '',
            enabled: true,
            personaId: 'master',
            extensionAgent: { packageId: 'pkg-a', agentId: 'auditor' },
          },
        },
      })).toBe('master:plugin:pkg-a:auditor')

      // Turn-1 OpenAI-compatible wire prefix shares system + AGENTS.md cleanly before per-task agent-identity.
      const compatConfig = { provider: 'deepseek', model: 'deepseek-chat' }
      const compatOmitted = projectHarnessModelRequestToOpenAICompatible(omittedReq, compatConfig)
      const compatCoder = projectHarnessModelRequestToOpenAICompatible(coderReq, compatConfig)
      expect(compatOmitted.messages.slice(0, 2)).toEqual(compatCoder.messages.slice(0, 2))
      expect(String(compatOmitted.messages[1]?.content)).toContain('Share this repository prompt prefix across sibling subagents.')
      expect(String(compatOmitted.messages[1]?.content)).not.toContain('agent-identity:')
      expect(String(compatOmitted.messages[2]?.content)).toContain('agent-identity:')

      // Turn-1 Anthropic wire prefix places an explicit cache_control breakpoint right after AGENTS.md before agent-identity.
      const anthropicConfig = { provider: 'anthropic', model: 'claude-sonnet-4-6' }
      const anthropicOmitted = createAnthropicHarnessModelRequest(anthropicConfig, { ...omittedReq, modelId: 'claude-sonnet-4-6' })
      const anthropicCoder = createAnthropicHarnessModelRequest(anthropicConfig, { ...coderReq, modelId: 'claude-sonnet-4-6' })
      expect(anthropicOmitted.tools).toEqual(anthropicCoder.tools)
      expect(anthropicOmitted.system).toEqual(anthropicCoder.system)
      const omittedFirstBlocks = Array.isArray(anthropicOmitted.messages[0]?.content) ? anthropicOmitted.messages[0].content : []
      const coderFirstBlocks = Array.isArray(anthropicCoder.messages[0]?.content) ? anthropicCoder.messages[0].content : []
      const sharedBp = omittedFirstBlocks.findIndex(block => typeof block === 'object' && 'cache_control' in block && block.cache_control !== undefined)
      expect(sharedBp).toBeGreaterThan(0)
      expect(coderFirstBlocks.slice(0, sharedBp + 1)).toEqual(omittedFirstBlocks.slice(0, sharedBp + 1))
      expect(JSON.stringify(omittedFirstBlocks.slice(0, sharedBp + 1))).toContain('Share this repository prompt prefix across sibling subagents.')
      expect(JSON.stringify(omittedFirstBlocks.slice(0, sharedBp + 1))).not.toContain('agent-identity:')
      expect(JSON.stringify(omittedFirstBlocks.slice(sharedBp + 1))).toContain('agent-identity:')
    } finally {
      fs.rmSync(agentsMdPath, { force: true })
    }
  }, 20000)
})
