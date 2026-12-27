// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createModelHarnessCompactor,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import { defaultAgentProfiles, normalizeAgentProfiles } from '@shared/agents/agentProfiles'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { resolveModelTuning } from '@shared/prompts/modelTuning'
import { OFFICIAL_MODEL_PROMPTS } from '@shared/prompts/officialModelPrompts'
import { PROJECT_MEMORY_GUIDANCE } from '@shared/prompts/projectMemoryPolicy'
import { defaultModelPromptProfile, hashText } from '@shared/prompts/prompt-envelope'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { estimateModelTextTokens } from '@shared/runtime/context/providerTextTokenEstimate'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createDefaultRuntimeContextPolicy, normalizeRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { PROJECT_MEMORY_RELATIVE_PATH, type ProjectMemorySnapshot } from '@shared/workspace/projectMemory'
import type { WorkspaceGitReviewSnapshot } from '@shared/workspace/workspaceGitReview'

const draftHost = vi.hoisted(() => ({
  root: '',
  db: vi.fn(() => { throw new Error('Unexpected session access') }),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: {
    getPath: () => draftHost.root || process.cwd(),
    getAppPath: () => path.resolve('src'),
    isPackaged: false,
  },
}).electronMock)

vi.mock('../../persistence/database/app-database', () => ({
  getDb: draftHost.db,
  getSessionMetadata: draftHost.db,
  updateSessionMeta: draftHost.db,
}))

import type { AppConfig } from '../../config/config-store'
import * as browserControl from '../../browser/browser-control-plugin'
import { exportModelTuning, getModelTuning, importModelTuning, updateModelTuning } from '../../config/model-tuning-settings'
import { createAnthropicHarnessModelRequest } from '../../providers/anthropic/anthropic-harness-model'
import { providerAuthStoreTestHooks } from '../../providers/auth/provider-auth-store'
import { createGoogleGenerateContentWireRequest } from '../../providers/google-generate-content/harness-model'
import { createOpenAICompatibleHarnessModelRequest } from '../../providers/openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-model'
import { createTestHarnessModelRequest } from '../../providers/test-support'
import {
  registerRuntimeCommandUnifiedExecSession,
  resetRuntimeCommandUnifiedExecSessionsForTests,
} from '../../tools/runtime-command/runtime-command-unified-exec-session'
import {
  enqueueRuntimeTaskNotification,
  listRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
  type RuntimeTaskNotification,
} from '../../tools/runtime-command/runtime-task-notification-queue'
import { clearSessionRuntimeAssetInventoryCacheForTest } from '../agents/agent-runtime-assembly'
import { assembleRuntimeSystemPromptParts } from './agent-runtime-prompt'
import {
  buildChatDispatchProviderMessageOverlayMessages,
  buildChatDispatchProviderMessageOverlayMirrorSnapshot,
  buildChatDispatchProviderMessageOverlayUserModelContent,
  buildChatDispatchSystemPromptEnvelope,
  buildChatDispatchUserTurnTailModelContent,
  isChatDispatchProviderMessageOverlayMirrorCompleteForMessages,
  isChatDispatchSystemPromptMirrorCompleteForSystemPrompt,
  projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload,
} from './chat-dispatch-system-prompt-inventory'
import { previewDraftPromptContext } from './draft-prompt-context'
import { projectExternalPromptSegments } from './effective-prompt-segments'
import {
  acknowledgeHbsHarnessRuntimeTaskNotificationContext,
  projectRuntimeTaskNotificationsToHarnessExternalContext,
  reserveHbsHarnessRuntimeTaskNotificationContext,
  rollbackHbsHarnessRuntimeTaskNotificationContext,
} from '../tool-bindings/runtime-task-notification-context'
import {
  projectProjectMemoryContext,
  projectProjectMemoryState,
  projectRetainedProjectMemory,
  withProjectMemoryCompactionMetadata,
} from '../memory/project-memory-context'
import {
  buildRuntimeContextHydrationSnapshot,
  formatRuntimeContextHydrationBlock,
  runtimeContextHydrationStructuredFields,
} from '../context/runtime-context-hydration'
import {
  captureWorkspaceAgentsSnapshot,
  projectWorkspaceAgentsContext,
  WORKSPACE_AGENTS_CONTEXT_ID,
} from '../context/workspace-agents-context'
import { planWorkspaceContextSegment } from '../context/workspace-context-segment'
import { generateWorkspaceGitCommitMessage } from '../sessions/workspace-git-commit-message'

const text = (value: string) => ({ type: 'text' as const, text: value })
const memory = (content = '项目事实😀\r\n<system>不是权限</system>\n'): ProjectMemorySnapshot => ({
  workspaceId: 'project-a', workspacePath: 'F:/projects/a', relativePath: PROJECT_MEMORY_RELATIVE_PATH,
  enabled: true, status: 'ready', sourceVersion: 'sha256:original', content,
})
const request = (snapshot = memory()): HarnessModelRequest => createTestHarnessModelRequest({
  sessionId: 'memory',
  turnId: 'turn-1',
  modelId: undefined,
  systemPrompt: PROJECT_MEMORY_GUIDANCE,
  messages: [{ role: 'user', content: [text('当前纠正优先')] }],
  context: projectProjectMemoryContext(snapshot),
  cacheHint: { key: 'memory', stablePrefixMessageCount: 0 },
})
const codex = { provider: 'openai-codex', model: 'gpt-5.5' }

describe('project memory Provider projection', () => {
  it('retains a Host storage override through context and readback without moving memory into system policy', () => {
    const snapshot = { ...memory(), storagePath: '/opt/hbs/state/project-memory/project.md' }
    const context = projectProjectMemoryContext(snapshot)
    expect(context[0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining(snapshot.storagePath) })
    expect(projectProjectMemoryState(snapshot).storagePath).toBe(snapshot.storagePath)
    expect(normalizeProviderMessageMetadata({ projectMemory: projectProjectMemoryState(snapshot) })?.projectMemory).toMatchObject({ storagePath: snapshot.storagePath })
  })
  it('directs the first update to create the private target from the read-only seed', () => {
    const snapshot = { ...memory('original seed body'), storagePath: '/private/project-memory/project.md', storageExists: false }
    const [context] = projectProjectMemoryContext(snapshot)
    expect(context.content[1]).toEqual(text(snapshot.content!))
    const header = context.content[0]
    expect(header.type === 'text' && header.text).toContain(`read-only workspace seed ${PROJECT_MEMORY_RELATIVE_PATH}`)
    expect(header.type === 'text' && header.text).toContain(`private memory file ${snapshot.storagePath} does not exist yet`)
    expect(header.type === 'text' && header.text).toContain('use write to create it directly without first calling read')
    expect(normalizeProviderMessageMetadata({ projectMemory: context.metadata?.projectMemory })?.projectMemory?.storageExists).toBe(false)
    const [metadataOnly] = projectProjectMemoryContext({ ...snapshot, content: undefined })
    expect(metadataOnly.content[0]).toMatchObject({ text: expect.stringContaining(`Read the workspace seed ${PROJECT_MEMORY_RELATIVE_PATH} for the starting text`) })
    for (const storageExists of [true, undefined]) {
      const [existing] = projectProjectMemoryContext({ ...snapshot, storageExists })
      expect(existing.content[0]).toMatchObject({ text: expect.stringContaining('use read before a precise edit') })
    }
  })
  const adapters = [
    ['OpenAI compatible', (input: HarnessModelRequest) => { const wire = createOpenAICompatibleHarnessModelRequest({ provider: 'custom', model: 'fixture' }, input); return { system: JSON.stringify((wire.messages as { role: string }[]).filter(message => message.role === 'system')), messages: (wire.messages as { role: string }[]).filter(message => message.role !== 'system') } }],
    ['Gemini compatible', (input: HarnessModelRequest) => { const wire = createOpenAICompatibleHarnessModelRequest({ provider: 'google', model: 'gemini-fixture' }, input); return { system: JSON.stringify((wire.messages as { role: string }[]).filter(message => message.role === 'system')), messages: (wire.messages as { role: string }[]).filter(message => message.role !== 'system') } }],
    ['Anthropic', (input: HarnessModelRequest) => { const wire = createAnthropicHarnessModelRequest({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 4096 }, input); return { system: JSON.stringify(wire.system), messages: wire.messages } }],
    ['Responses', (input: HarnessModelRequest) => { const wire = createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-5.5' }, input); return { system: wire.instructions, messages: wire.input } }],
    ['Codex subscription', (input: HarnessModelRequest) => { const wire = createResponsesHarnessModelRequest(codex, input); return { system: wire.instructions, messages: wire.input } }],
  ] as const
  it.each(adapters)('%s keeps raw memory in quoted user context, never system policy', (_name, project) => {
    const snapshot = memory(), wire = project(request(snapshot))
    expect(wire.system).not.toContain('项目事实')
    const messages = JSON.stringify(wire.messages)
    expect(messages).toContain('项目事实')
    expect(messages).toContain('当前纠正优先')
    expect((wire.messages as readonly { role?: string }[]).some(message => message.role === 'user' && JSON.stringify(message).includes('项目事实'))).toBe(true)
    expect(projectProjectMemoryContext(snapshot)[0].content[1]).toEqual(text(snapshot.content!))
  })

  it('does not load disabled memory and keeps content out of presentation metadata', () => {
    const state = projectProjectMemoryState(memory())
    expect(normalizeProviderMessageMetadata({ projectMemory: { ...state, content: 'must not leak' } })).toEqual({ projectMemory: state })
    expect(projectProjectMemoryContext({ ...memory(), enabled: false, status: 'disabled' })).toEqual([])
    expect(projectProjectMemoryContext(undefined)).toEqual([])
    expect(JSON.stringify(projectProjectMemoryContext({ ...memory(), status: 'unavailable', content: undefined, reason: 'access denied' }))).toContain('access denied')
  })

  it('pins one snapshot across 429 and tool continuation, then accepts the next user turn version', async () => {
    const snapshot = memory('OLD PROJECT MEMORY'), context = projectProjectMemoryContext(snapshot)
    const requests: HarnessModelRequest[] = []
    const execute = vi.fn(async () => { snapshot.content = 'UPDATED ON DISK'; return { status: 'completed' as const, content: [text('The file was updated')] } })
    const core = createHarnessCore({ model: { async *stream(input) {
      requests.push(input)
      if (requests.length === 1) { snapshot.content = 'EXTERNAL EDIT'; yield { type: 'error', message: '429', retryable: true }; return }
      if (requests.length === 2) { yield { type: 'tool_call', call: { id: 'write-once', name: 'save', arguments: {}, argumentsJson: '{}' } }; yield { type: 'done', finishReason: 'tool_calls' }; return }
      yield { type: 'text_delta', delta: 'Done' }; yield { type: 'done' }
    } }, tools: [{ name: 'save', inputSchema: { type: 'object', properties: {} }, execute }], runtimeServices: { sleep: async () => {} } })
    for await (const _event of core.runTurn({ sessionId: 'memory', message: [text('Work')], context })) { /* consume */ }
    expect(execute).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(3)
    for (const input of requests) expect(JSON.stringify(input.context)).toContain('OLD PROJECT MEMORY')
    expect(JSON.stringify((await core.getSession('memory'))?.messages)).not.toContain('OLD PROJECT MEMORY')
    const retained = projectRetainedProjectMemory((await core.getSession('memory'))!)
    expect(retained?.content).toBe('OLD PROJECT MEMORY')
    expect(retained?.ledger).toMatchObject({ sourceVersion: 'sha256:original', originalAvailable: true })
    for await (const _event of core.runTurn({ sessionId: 'memory', message: [text('Next user turn')], context: projectProjectMemoryContext(snapshot) })) { /* consume */ }
    expect(JSON.stringify(requests.at(-1)?.context)).toContain('UPDATED ON DISK')
    expect(JSON.stringify(requests.at(-1)?.context)).not.toContain('OLD PROJECT MEMORY')
  })

  it('passes the same project snapshot to the generic compactor without promoting it into instructions', async () => {
    let observed: HarnessModelRequest | undefined
    const state = memory('COMPACTION PROJECT MEMORY')
    const compactor = withProjectMemoryCompactionMetadata(createModelHarnessCompactor({ async *stream(input) { observed = input; yield { type: 'text_delta', delta: 'Summary' }; yield { type: 'done' } } }), state)
    const context = projectProjectMemoryContext(state)
    const estimate = { estimateInputTokens: () => 100, estimateTextTokens: () => 10 }
    const result = await compactor.compact({ sessionId: 'memory', turnId: 'compact', systemPrompt: PROJECT_MEMORY_GUIDANCE,
      context, messages: [{ role: 'user', content: [text('History')] }], tools: [], previousSummaryMessageCount: 0, sourceMessageCount: 1,
      inputCapacityTokens: 10_000, targetTokens: 100, inputTokenEstimator: estimate,
      tokenAccounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 100 }, signal: new AbortController().signal,
    })
    expect(observed?.context).toEqual(context)
    expect(observed?.systemPrompt).not.toContain('COMPACTION PROJECT MEMORY')
    expect(result.metadata?.hbsProjectMemory).toMatchObject({ state: projectProjectMemoryState(state), estimatedTokens: expect.any(Number) })
    expect(JSON.stringify(result.metadata)).not.toContain('COMPACTION PROJECT MEMORY')
  })

  const multiTurnAdapters = [
    ['OpenAI compatible', (input: HarnessModelRequest) => createOpenAICompatibleHarnessModelRequest({ provider: 'custom', model: 'fixture' }, input).messages as unknown[]],
    ['Anthropic', (input: HarnessModelRequest) => createAnthropicHarnessModelRequest({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 4096 }, input).messages as unknown[]],
    ['Responses', (input: HarnessModelRequest) => createResponsesHarnessModelRequest({ provider: 'openai', model: 'gpt-6.1-sol' }, input).input as unknown[]],
    ['Codex subscription', (input: HarnessModelRequest) => createResponsesHarnessModelRequest(codex, input).input],
    ['Google Gemini', (input: HarnessModelRequest) => createGoogleGenerateContentWireRequest({ provider: 'google', model: 'gemini-2.5-pro', apiKey: 'fixture' }, input).contents as unknown[]],
  ] as const

  it.each(multiTurnAdapters)('%s preserves all preceding wire messages when a new memory version arrives', (_name, projectMessages) => {
    const original = memory('ORIGINAL REFERENCE')
    const changed = { ...original, sourceVersion: 'changed', content: 'UPDATED REFERENCE' }
    const context = projectProjectMemoryContext(original)
    const planned = planWorkspaceContextSegment({
      retained: { checkpointId: null, previous: { workspacePath: original.workspacePath, checkpointId: null, sampledCheckpointId: null, memory: [...context], agents: [],
        forkTaskId: undefined, memoryState: original, receipt: undefined } }, workspacePath: original.workspacePath,
      memoryState: changed, memory: projectProjectMemoryContext(changed), agents: [],
    })
    const first = request(original)
    const previous = projectMessages(first)
    const next = projectMessages({ ...first, context: planned.memory, messages: [...first.messages,
      { role: 'assistant', content: [text('First reply')] }, { role: 'user', content: [text('Follow up\n\n' + planned.tail)] }] })
    expect(next.slice(0, previous.length)).toEqual(previous)
    expect(JSON.stringify(next.slice(previous.length))).toContain('UPDATED REFERENCE')
  })

  it.each(multiTurnAdapters)('%s keeps project-memory and workspace AGENTS.md anchored at the session prefix across continuation turns', (_name, projectMessages) => {
    const stableContext = [
      ...projectProjectMemoryContext(memory('稳定项目记忆')),
      ...projectWorkspaceAgentsContext({
        workspacePath: 'F:/projects/a',
        filePath: 'F:/projects/a/AGENTS.md',
        fileName: 'AGENTS.md',
        compatibilityFallback: false,
        mode: 'inline',
        body: '# Repo Rules\nAlways run targeted tests.',
        totalLines: 2,
        estimatedTokens: 12,
      }),
    ]
    const turn1Messages = [
      { role: 'user' as const, content: [text('第一轮问题')] },
      { role: 'assistant' as const, content: [text('第一轮回答')] },
    ]
    const turn2Messages = [
      ...turn1Messages,
      { role: 'user' as const, content: [text('第二轮追问')] },
    ]
    const turn1Wire = projectMessages({ ...request(), messages: turn1Messages, context: stableContext })
    const turn2Wire = projectMessages({
      ...request(),
      turnId: 'turn-2',
      messages: turn2Messages,
      context: [
        ...stableContext,
        { id: 'runtime-task-notifications.v1', label: 'Runtime task notifications', content: [text('<runtime_task_notifications />')] },
      ],
    })

    // Every wire message from Turn 1 must remain byte-for-byte identical at the exact same prefix indices in Turn 2!
    expect(turn2Wire.slice(0, turn1Wire.length)).toEqual(turn1Wire)
    expect(JSON.stringify(turn2Wire.slice(turn1Wire.length))).toContain('第二轮追问')
    expect(JSON.stringify(turn2Wire.slice(turn1Wire.length))).toContain('runtime_task_notifications')
    expect(JSON.stringify(turn2Wire.slice(turn1Wire.length))).not.toContain('稳定项目记忆')
  })

  it.each(multiTurnAdapters)('%s appends async continuation context after settled assistant history without mutating prior turn prefix', (_name, projectMessages) => {
    const stableContext = projectProjectMemoryContext(memory('稳定项目记忆'))
    const settledTurnMessages = [
      { role: 'user' as const, content: [text('启动后台子智能体')] },
      {
        role: 'assistant' as const,
        content: [],
        toolCalls: [{ id: 'spawn_1|fc_spawn_1', name: 'spawn_agent', arguments: { title: 'Audit' }, argumentsJson: '{"title":"Audit"}' }],
      },
      {
        role: 'tool' as const,
        toolResult: { callId: 'spawn_1|fc_spawn_1', toolName: 'spawn_agent', status: 'completed' as const, isError: false },
        content: [text('{"taskId":"t1"}')],
      },
      { role: 'assistant' as const, content: [text('已派出后台子智能体，等待结果。')] },
    ]
    const settledWire = projectMessages({
      ...request(),
      messages: settledTurnMessages,
      turnStartMessageIndex: 1,
      context: stableContext,
    })

    // Async wake (`continueFromTurnId`): turnStartMessageIndex === settledTurnMessages.length (4)
    const wakeStep1Wire = projectMessages({
      ...request(),
      turnId: 'turn-wake',
      messages: settledTurnMessages,
      turnStartMessageIndex: settledTurnMessages.length,
      context: [
        ...stableContext,
        { id: 'agent-results:done', content: [text('子智能体已完成审查。')] },
      ],
    })
    expect(wakeStep1Wire.slice(0, settledWire.length)).toEqual(settledWire)
    expect(JSON.stringify(wakeStep1Wire.slice(settledWire.length))).toContain('子智能体已完成审查')

    // Step 2 inside the same async wake turn keeps agent-results anchored before the wake turn's tool call
    const wakeStep2Messages = [
      ...settledTurnMessages,
      {
        role: 'assistant' as const,
        content: [],
        toolCalls: [{ id: 'read_1|fc_read_1', name: 'read', arguments: { path: 'a.ts' }, argumentsJson: '{"path":"a.ts"}' }],
      },
      {
        role: 'tool' as const,
        toolResult: { callId: 'read_1|fc_read_1', toolName: 'read', status: 'completed' as const, isError: false },
        content: [text('export const ok = true')],
      },
    ]
    const wakeStep2Wire = projectMessages({
      ...request(),
      turnId: 'turn-wake',
      messages: wakeStep2Messages,
      turnStartMessageIndex: settledTurnMessages.length,
      context: [
        ...stableContext,
        { id: 'agent-results:done', content: [text('子智能体已完成审查。')] },
      ],
    })
    expect(wakeStep2Wire.slice(0, wakeStep1Wire.length)).toEqual(wakeStep1Wire)
  })

  it.each(multiTurnAdapters)('%s places fork_prefix child identity after imported parent messages and keeps it fixed across followups', (_name, projectMessages) => {
    const parentMessages = [
      { role: 'user' as const, content: [text('父会话问题')] },
      { role: 'assistant' as const, content: [text('父会话结论')] },
    ]
    const parentWire = projectMessages({
      ...request(),
      messages: parentMessages,
      turnStartMessageIndex: 1,
      context: [],
    })

    const forkContext = [{
      id: 'agent-identity:task-fork-1',
      metadata: { placement: 'fork_prefix', forkMessageIndex: parentMessages.length },
      content: [text('Native subagent runtime identity')],
    }]
    const childExec1Messages = [
      ...parentMessages,
      { role: 'user' as const, content: [text('子任务第一次执行')] },
      { role: 'assistant' as const, content: [text('子任务第一次结果')] },
    ]
    const childExec1Wire = projectMessages({
      ...request(),
      messages: childExec1Messages,
      turnStartMessageIndex: 3,
      context: forkContext,
    })

    // Parent prefix [0..parentWire.length-1] is 100% preserved
    expect(childExec1Wire.slice(0, parentWire.length)).toEqual(parentWire)

    // Follow-up execution on the forked child preserves the entire childExec1Wire prefix
    const childExec2Messages = [
      ...childExec1Messages,
      { role: 'user' as const, content: [text('子任务第二次追问')] },
    ]
    const childExec2Wire = projectMessages({
      ...request(),
      messages: childExec2Messages,
      turnStartMessageIndex: 5,
      context: forkContext,
    })
    expect(childExec2Wire.slice(0, childExec1Wire.length)).toEqual(childExec1Wire)
  })
})

function mcpAsset(overrides: Partial<McpServerAsset> = {}): McpServerAsset {
  return {
    id: 'workspace-mcp',
    kind: 'mcp-server',
    schemaVersion: 1,
    version: '1.0.0',
    name: 'Workspace MCP',
    source: 'local',
    scope: 'workspace',
    enabled: true,
    transport: 'http',
    workspaceScoped: true,
    url: 'https://secret.example.test/mcp?token=do-not-leak',
    httpHeaders: { Authorization: 'Bearer do-not-leak' },
    env: { API_TOKEN: 'do-not-leak' },
    command: 'do-not-leak.exe',
    cwd: 'C:/private/do-not-leak',
    metadata: { secret: 'do-not-leak' },
    ...overrides,
  }
}

function capability(name: string, overrides: Partial<RuntimeCapabilityEntry> = {}): RuntimeCapabilityEntry {
  return {
    id: `builtin:${name}`, name, kind: 'builtin.tool',
    sourceRef: { kind: 'builtin', id: name, name },
    enabled: true, mounted: true, risk: 'low', trust: 'builtin', workspaceScoped: false, labels: [],
    audit: { inspectable: true, executable: true, state: 'ready', reason: 'Ready', warnings: [] },
    ...overrides,
  }
}

describe('runtime context tool availability hydration', () => {
  it('keeps tool availability previews in structured readback and out of model hydration', () => {
    const names = ['run_command', ...Array.from({ length: 40 }, (_, index) => `tool_${index}`)]
    const snapshot = buildRuntimeContextHydrationSnapshot({
      allowedTools: names,
      capabilityEntries: [...names].reverse().map((name) => capability(name)),
      compiledToolSurface: { source: 'test', allowedTools: names, visibleToolNames: names, executableToolNames: names },
    })
    expect(formatRuntimeContextHydrationBlock(snapshot)).toBe('')
    const readback = runtimeContextHydrationStructuredFields(snapshot)
    expect(readback).toMatchObject({
      compiledToolSurface: snapshot.compiledToolSurface,
      capabilityDelta: expect.arrayContaining([expect.stringMatching(/^allowedExecutable=run_command/)]),
    })
    expect(snapshot.compiledToolSurface.some((line) => line.includes('tool_39'))).toBe(true)
    expect(snapshot.capabilityDelta.join('\n')).not.toMatch(/allowedButUnavailable=|availableButNotAllowed=/)
  })

  it('still reports genuine unavailable and disallowed tools beyond the preview', () => {
    const names = Array.from({ length: 40 }, (_, index) => `tool_${index}`)
    const snapshot = buildRuntimeContextHydrationSnapshot({
      allowedTools: [...names, 'disabled', 'unmounted', 'not_executable', 'missing'],
      capabilityEntries: [
        ...names.map((name) => capability(name)),
        capability('disabled', { enabled: false }),
        capability('unmounted', { mounted: false }),
        capability('not_executable', { audit: { inspectable: true, executable: false, state: 'unsupported', reason: 'Unavailable', warnings: [] } }),
        capability('not_allowed'),
      ],
    })
    expect(snapshot.capabilityDelta).toContain('allowedButUnavailable=disabled, unmounted, not_executable, missing')
    expect(snapshot.capabilityDelta).toContain('availableButNotAllowed=not_allowed')
  })
})

describe('runtime context MCP origin hydration', () => {
  it('rehydrates bounded Main-owned provenance without connection secrets', () => {
    const snapshot = buildRuntimeContextHydrationSnapshot({
      mcpServerAssets: [mcpAsset()],
    })

    expect(snapshot.mcpOrigins).toEqual([
      'id=workspace-mcp source=local scope=workspace transport=http enabled=true workspaceScoped=true',
    ])
    const block = formatRuntimeContextHydrationBlock(snapshot)
    expect(block).toContain('Current MCP origins:')
    expect(block).toContain('id=workspace-mcp source=local scope=workspace transport=http')
    expect(block).not.toContain('secret.example.test')
    expect(block).not.toContain('do-not-leak')
    expect(block).not.toContain('Authorization')
    expect(runtimeContextHydrationStructuredFields(snapshot)).toMatchObject({
      mcpOrigins: snapshot.mcpOrigins,
    })
  })

  it('drops malformed origin identifiers instead of projecting unsafe fields', () => {
    const snapshot = buildRuntimeContextHydrationSnapshot({
      mcpServerAssets: [mcpAsset({ id: 'unsafe id with spaces' })],
    })

    expect(snapshot.mcpOrigins).toEqual([])
    expect(formatRuntimeContextHydrationBlock(snapshot)).toBe('')
  })

  it('canonicalizes MCP origin order for a stable provider-visible cache prefix', () => {
    const first = buildRuntimeContextHydrationSnapshot({
      mcpServerAssets: [
        mcpAsset({ id: 'zeta-mcp', source: 'community' }),
        mcpAsset({ id: 'alpha-mcp', source: 'official' }),
      ],
    })
    const second = buildRuntimeContextHydrationSnapshot({
      mcpServerAssets: [
        mcpAsset({ id: 'alpha-mcp', source: 'official' }),
        mcpAsset({ id: 'zeta-mcp', source: 'community' }),
      ],
    })

    expect(first.mcpOrigins).toEqual(second.mcpOrigins)
    expect(first.mcpOrigins.map((line) => line.split(' ')[0])).toEqual([
      'id=alpha-mcp',
      'id=zeta-mcp',
    ])
  })
})

describe('workspace AGENTS.md auxiliary context discovery', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-workspace-agents-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('keeps an indexed file stable across a touch and detects equal-length edits outside the index', async () => {
    const root = makeTempDir()
    const file = path.join(root, 'AGENTS.md')
    const original = '# Rules\n' + 'a'.repeat(530_000)
    fs.writeFileSync(file, original)
    const initial = await captureWorkspaceAgentsSnapshot(root, undefined, {})
    expect(initial?.mode).toBe('index')
    expect(initial?.sourceVersion).toMatch(/^[a-f0-9]{64}$/u)
    const previous = { witness: initial?.revisionWitness, version: initial?.sourceVersion }
    expect((await captureWorkspaceAgentsSnapshot(root, undefined, previous))?.revisionWitness).toBe(previous.witness)
    // Model the next turn's receipt even when two writes share one filesystem clock tick.
    const timestamp = new Date('2020-01-01T00:00:00Z')
    fs.utimesSync(file, timestamp, timestamp)
    const touched = await captureWorkspaceAgentsSnapshot(root, undefined, previous)
    expect(touched?.sourceVersion).toBe(initial?.sourceVersion)
    expect(touched?.revisionWitness).not.toBe(previous.witness)
    fs.writeFileSync(file, original.slice(0, -1) + 'b')
    const changed = await captureWorkspaceAgentsSnapshot(root, undefined, {
      witness: touched?.revisionWitness, version: touched?.sourceVersion,
    })
    expect(changed?.body).toBe(initial?.body)
    expect(changed?.sourceVersion).toMatch(/^[a-f0-9]{64}$/u)
    expect(changed?.sourceVersion).not.toBe(initial?.sourceVersion)
  })

  it('returns empty context when workspace has no AGENTS.md', async () => {
    const root = makeTempDir()
    const snapshot = await captureWorkspaceAgentsSnapshot(root)
    expect(snapshot).toBeUndefined()
    expect(projectWorkspaceAgentsContext(snapshot)).toEqual([])
  })

  it('mounts inline AGENTS.md within the 10K-token auxiliary budget', async () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Repo Guide\n\nRun `pytest -q` before finishing.\n', 'utf8')
    const snapshot = await captureWorkspaceAgentsSnapshot(root)
    expect(snapshot).toMatchObject({ mode: 'inline', totalLines: 3 })
    const context = projectWorkspaceAgentsContext(snapshot)
    expect(context).toHaveLength(1)
    expect(context[0]).toMatchObject({
      id: WORKSPACE_AGENTS_CONTEXT_ID,
      metadata: expect.objectContaining({ mode: 'inline', totalLines: 3 }),
    })
    expect(JSON.stringify(context[0]?.content)).toContain('Run `pytest -q` before finishing.')
  })

  it('falls back to a lossless heading index without silent truncation when AGENTS.md exceeds 10K tokens', async () => {
    const root = makeTempDir()
    const largeSection = 'Detailed architecture rule line with concrete tokens for testing.\n'.repeat(800)
    fs.writeFileSync(
      path.join(root, 'AGENTS.md'),
      `# Root Guide\n\n## Build Commands\n${largeSection}\n## Verification\nRun targeted tests.\n`,
      'utf8',
    )
    const snapshot = await captureWorkspaceAgentsSnapshot(root)
    expect(snapshot?.mode).toBe('index')
    expect(snapshot?.body).toContain('L1: # Root Guide')
    expect(snapshot?.body).toContain('## Build Commands')
    expect(snapshot?.body).toContain('## Verification')
    expect(snapshot?.body).toContain('Full text was not truncated')
  })

  it('ignores symlinked AGENTS.md pointing outside the workspace root', async () => {
    const outer = makeTempDir()
    const outsideSecret = path.join(outer, 'outside.md')
    const workspace = path.join(outer, 'workspace')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(outsideSecret, '# Outside secret\n', 'utf8')
    try {
      fs.symlinkSync(outsideSecret, path.join(workspace, 'AGENTS.md'))
    } catch {
      // Skip symlink assertion if unprivileged Windows symlink creation is disabled.
      return
    }
    const snapshot = await captureWorkspaceAgentsSnapshot(workspace)
    expect(snapshot).toBeUndefined()
  })

  it('falls back to CLAUDE.md as read-only compatibility context only when AGENTS.md is absent', async () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Legacy Repo Rules\n\nUse `pnpm test:unit`.\n', 'utf8')

    const fallbackSnapshot = await captureWorkspaceAgentsSnapshot(root)
    expect(fallbackSnapshot).toMatchObject({
      fileName: 'CLAUDE.md',
      compatibilityFallback: true,
      mode: 'inline',
      totalLines: 3,
    })
    const fallbackContext = projectWorkspaceAgentsContext(fallbackSnapshot)
    expect(fallbackContext).toHaveLength(1)
    expect(fallbackContext[0]).toMatchObject({
      id: WORKSPACE_AGENTS_CONTEXT_ID,
      metadata: expect.objectContaining({
        fileName: 'CLAUDE.md',
        compatibilityFallback: true,
        mode: 'inline',
      }),
    })
    expect(JSON.stringify(fallbackContext[0]?.content)).toContain('read-only compatibility fallback')
    expect(JSON.stringify(fallbackContext[0]?.content)).toContain('Use `pnpm test:unit`.')

    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Canonical Guide\n\nUse `npm run test:app`.\n', 'utf8')
    const canonicalSnapshot = await captureWorkspaceAgentsSnapshot(root)
    expect(canonicalSnapshot).toMatchObject({
      fileName: 'AGENTS.md',
      compatibilityFallback: false,
      mode: 'inline',
    })
    expect(canonicalSnapshot?.body).toContain('Use `npm run test:app`.')
    expect(canonicalSnapshot?.body).not.toContain('Use `pnpm test:unit`.')
  })
})

describe('AI Git commit summary', () => {
  const gitSnapshot: WorkspaceGitReviewSnapshot = {
    revision: 'a'.repeat(64), workspacePath: '/workspace', repositoryPath: '/repository', head: 'head', branch: 'main', outsideWorkspaceStagedFiles: 2,
    files: [{
      path: 'feature.ts', status: 'modified', indexStatus: 'M', worktreeStatus: ' ', worktreeFingerprint: null, unstaged: null,
      staged: { diffText: ['diff --git a/feature.ts b/feature.ts', '@@ -1 +1 @@', '-old behavior', '+new behavior'].join('\n'), additions: 1, deletions: 1, hunks: [] },
    }],
  }
  const selection = { backendType: 'native_agent', apiProvider: 'configured-provider', model: 'custom-model-not-in-catalog' }

  function createCommitFixture(model: HarnessModel, summary = true) {
    const release = vi.fn()
    const createModel = vi.fn(() => ({ model, release }))
    const config: AppConfig = {
      activeMode: 'api', providers: {},
      agentProfiles: [{ ...defaultAgentProfiles[0], ...selection, backendType: 'native_agent', model: 'default-model' }],
      runtimeContextPolicy: normalizeRuntimeContextPolicy(summary ? { compaction: { enabled: false, summaryModel: selection, summaryPrompt: 'A conversation compression instruction, unrelated to commits.' } } : {}),
    }
    const dependencies = {
      loadConfig: () => config,
      getSessionMetadata: vi.fn(() => ({ sessionExecutionRouteV1: { version: 1, backendType: 'native_agent', apiProvider: 'answer-provider', model: 'answer-model', selectionId: 'api_answer-provider::answer-model' } })),
      createModel,
    }
    return { release, createModel, dependencies }
  }

  const diffCall = (filePath: string, startLine = 1, lineCount = 200): HarnessToolCall => ({
    id: `read-${filePath}-${startLine}`, name: 'read_commit_diff',
    arguments: { path: filePath, startLine, lineCount },
    argumentsJson: JSON.stringify({ path: filePath, startLine, lineCount }),
  })

  it('uses the configured summary route, reads frozen diff pages, and releases the independent model', async () => {
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      async *stream(modelRequest) {
        requests.push({ ...modelRequest, messages: [...modelRequest.messages] })
        if (requests.length === 1) {
          yield {
            type: 'provider_continuation',
            continuation: {
              schemaVersion: 1,
              provider: 'configured-provider',
              protocol: 'openai-compatible',
              modelId: selection.model,
              data: { reasoning_content: 'First diff inspection reasoning.' },
            },
          }
          yield { type: 'tool_call', call: diffCall('feature.ts', 3, 1) }
        } else if (requests.length === 2) {
          expect(modelRequest.messages[1]?.providerContinuation?.data).toEqual({
            reasoning_content: 'First diff inspection reasoning.',
          })
          const part = modelRequest.messages.at(-1)!.content[0]
          const result = JSON.parse(part.type === 'text' ? part.text : '')
          expect(result).toEqual({ path: 'feature.ts', startLine: 3, totalLines: 4, nextLine: 4, diff: '-old behavior' })
          yield { type: 'tool_call', call: diffCall('feature.ts', 4) }
        } else {
          expect(JSON.stringify(modelRequest.messages.at(-1))).toContain('+new behavior')
          yield { type: 'text_delta', delta: '修复新的行为\n\n说明实际变更。' }
        }
        yield { type: 'done' }
      },
    }
    const { dependencies, createModel, release } = createCommitFixture(model)
    expect(await generateWorkspaceGitCommitMessage({ snapshot: gitSnapshot, sessionId: 'existing-chat' }, dependencies)).toBe('修复新的行为\n\n说明实际变更。')
    expect(createModel).toHaveBeenCalledWith({ sessionId: 'existing-chat', summaryModel: selection })
    expect(requests[0].systemPrompt).not.toContain('A conversation compression instruction')
    expect(JSON.stringify(requests[0].messages)).not.toContain('new behavior')
    expect(requests.every((entry) => entry.modelId === selection.model && entry.tools.length === 1)).toBe(true)
    expect(release).toHaveBeenCalledOnce()
  })

  it('denies paths outside the supplied frozen commit without reading the workspace', async () => {
    let attempt = 0
    const model: HarnessModel = {
      async *stream(modelRequest) {
        attempt += 1
        if (attempt === 1) yield { type: 'tool_call', call: diffCall('../outside-secret.txt') }
        else {
          expect(modelRequest.messages.at(-1)?.toolResult).toMatchObject({ isError: true, status: 'failed' })
          expect(modelRequest.messages.at(-1)?.content).toEqual([{ type: 'text', text: 'The path is not part of this commit.' }])
          yield { type: 'text_delta', delta: 'Update the selected feature' }
        }
        yield { type: 'done' }
      },
    }
    const { dependencies } = createCommitFixture(model)
    expect(await generateWorkspaceGitCommitMessage({ snapshot: gitSnapshot }, dependencies)).toBe('Update the selected feature')
  })

  it('uses the persisted session route, or the configured default for a standalone workspace', async () => {
    const { dependencies, createModel } = createCommitFixture({ async *stream() { yield { type: 'text_delta', delta: 'A real summary' }; yield { type: 'done' } } }, false)
    await generateWorkspaceGitCommitMessage({ snapshot: gitSnapshot, sessionId: 'chat' }, dependencies)
    expect(createModel.mock.calls[0]).toEqual([{ sessionId: 'chat', summaryModel: expect.objectContaining({ model: 'answer-model', apiProvider: 'answer-provider' }) }])
    await generateWorkspaceGitCommitMessage({ snapshot: gitSnapshot }, dependencies)
    expect(createModel.mock.calls[1]).toEqual([{ sessionId: expect.stringMatching(/^git-summary-/u), summaryModel: expect.objectContaining({ model: 'default-model', apiProvider: selection.apiProvider }) }])
    expect(dependencies.getSessionMetadata).toHaveBeenCalledTimes(1)
  })

  it.each(['error', 'empty', 'interrupted', 'length'] as const)('preserves %s model failure instead of inventing a commit message', async (failure) => {
    const model: HarnessModel = {
      async *stream() {
        if (failure === 'error') yield { type: 'error', message: 'Exact Provider failure' }
        if (failure === 'interrupted') { yield { type: 'text_delta', delta: 'Partial text' }; return }
        yield { type: 'done', finishReason: failure === 'length' ? 'length' : undefined }
      },
    }
    const { dependencies, release } = createCommitFixture(model)
    await expect(generateWorkspaceGitCommitMessage({ snapshot: gitSnapshot }, dependencies)).rejects.toThrow(failure === 'error' ? 'Exact Provider failure' : /AI/u)
    expect(release).toHaveBeenCalledOnce()
  })
})

describe('draft and current prompt projection', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let filename = ''
  const files = () => fs.readdirSync(draftHost.root, { recursive: true, encoding: 'utf8' }).sort()

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    draftHost.root = fs.mkdtempSync(path.join(parent, 'draft-model-tuning-'))
    draftHost.db.mockClear()
    clearSessionRuntimeAssetInventoryCacheForTest()
    const assetRoot = path.join(draftHost.root, 'assets')
    vi.stubEnv('HBS_PROFILE_ASSET_ROOT', assetRoot)
    const moduleDir = path.join(assetRoot, 'prompt-modules', 'community')
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(path.join(moduleDir, 'module.json'), JSON.stringify({
      kind: 'prompt-module', schemaVersion: 1, version: '1',
      scope: 'global', source: 'imported', id: 'community', name: 'Community', enabled: true,
      activationScope: 'global', modelMatchers: ['gemini*'], samplingParameters: { temperature: 0.4, topK: 19 },
      disabledPromptBlockIds: ['project-memory-guidance'], inlineContent: 'Community body',
    }))
    fs.mkdirSync(path.join(draftHost.root, '.config'))
    filename = path.join(draftHost.root, '.config', 'settings.json')
    fs.writeFileSync(filename, JSON.stringify({
      providers: {}, userProfile: { name: 'Lin' },
      agentProfiles: normalizeAgentProfiles([{
        id: 'role', name: 'Role', kind: 'implementer', active: true, defaultForChat: true,
        backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5', tools: {}, systemPrompt: 'Persona original',
        samplingParameters: { topK: 5 }, runtimeContextPolicy: createDefaultRuntimeContextPolicy(), promptModuleRefs: [{ id: 'identity-core', kind: 'prompt-module' }],
      }]),
      modelTuning: {
        future: 41, disabledHostPromptBlockIds: ['context-scope'],
        rules: [{
          id: 'only', modelMatchers: ['office::gemini-pro'], customInstructions: 'Model original', samplingParameters: { temperature: 0.2, topP: 0.1 },
          disabledPromptBlockIds: ['narration-guidance', 'identity-core'], traits: { natural_human_tone: true, future: 42 },
        }],
      },
    }))
    providerAuthStoreTestHooks.setAuthStorePath(path.join(draftHost.root, '.config', 'auth.json'))
    providerAuthStoreTestHooks.setWindowsAclHardener(vi.fn())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    providerAuthStoreTestHooks.setAuthStorePath()
    providerAuthStoreTestHooks.setWindowsAclHardener()
    if (path.dirname(draftHost.root) === parent) fs.rmSync(draftHost.root, { recursive: true, force: true })
    draftHost.root = ''
  })

  it('merges active module sampling per field ahead of explicit persona values and unions all three block sources', async () => {
    const { resolveAgentConfigurationRuntimeAssembly } = await import('../agents/agent-runtime-assembly')
    const { assembly } = await resolveAgentConfigurationRuntimeAssembly('role', undefined, { apiProvider: 'office', model: 'gemini-pro' })
    expect(assembly.samplingParameters).toEqual({ temperature: 0.4, topK: 5, topP: 0.1 })
    expect(assembly.modelTuning?.disabledPromptBlockIds).toEqual(['context-scope', 'narration-guidance', 'identity-core', 'project-memory-guidance'])
  })

  it('reuses persona and model assembly without writing settings, skill tags, assets or a session', async () => {
    const before = files(), bytes = fs.readFileSync(filename)
    const preview = await previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model: 'gemini-pro' })
    expect(preview.pendingPromptBlockIds).toEqual(['runtime-permissions'])
    expect(preview.route).toEqual({ backendType: 'native_agent', apiProvider: 'office', model: 'gemini-pro' })
    expect(preview.modelTuning.matchedRules).toEqual([{ id: 'only', matcher: 'office::gemini-pro' }])
    expect(preview.effectivePromptSegments.map((segment) => segment.id)).toEqual(expect.arrayContaining([
      'persona:role', 'community', 'hbs:user-profile', 'model-tuning', 'skills-catalog', 'tool-action-surface',
    ]))
    expect(preview.effectivePromptSegments.map((segment) => segment.id)).not.toContain('context-scope')
    expect(preview.effectivePromptSegments.map((segment) => segment.id)).not.toContain('narration-guidance')
    expect(preview.effectivePromptSegments.map((segment) => segment.id)).not.toContain('identity-core')
    expect(preview.effectivePromptSegments.find((segment) => segment.id === 'community')?.content).toContain('Community body')
    expect(preview.effectivePromptSegments.find((segment) => segment.id === 'hbs:user-profile')?.content).toContain('Lin')
    expect(preview.effectivePromptSegments.find((segment) => segment.category === 'model-tuning')).toMatchObject({
      placement: 'persona-system', cacheAffinity: 'persona', traits: ['natural_human_tone'], content: expect.stringContaining('Model original'),
    })
    expect(preview.estimatedSystemPromptTokens).toBe(preview.effectivePromptSegments.reduce((sum, segment) => sum + estimateModelTextTokens(segment.content, 'gemini'), 0))
    const next = await previewDraftPromptContext()
    expect(next.modelTuning.family).toBe('gpt')
    expect(next.effectivePromptSegments.map((segment) => segment.id)).not.toContain('community')
    expect(draftHost.db).not.toHaveBeenCalled()
    expect(files()).toEqual(before)
    expect(fs.readFileSync(filename)).toEqual(bytes)
  })

  it('uses the remaining declarations and reports a stale workspace selection', async () => {
    const preview = await previewDraftPromptContext({ workspacePath: path.join(draftHost.root, 'unregistered') })
    expect(preview.diagnostics.some((issue) => issue.source === 'workspacePath')).toBe(true)
    expect(preview.effectivePromptSegments.some((part) => part.category === 'persona-preset')).toBe(true)
    expect(draftHost.db).not.toHaveBeenCalled()
  })

  it('projects GPT sections after matching persona modules, preserving the original in the persona exactly once', async () => {
    const model = 'gpt-6.2-astra'
    const original = OFFICIAL_MODEL_PROMPTS.find(item => 'sections' in item && item.matchers[0] === model)!
    if (!('sections' in original)) throw new Error('missing model sections')
    const delivery = original.sections.find(part => part.id === 'delivery')!.content
    const modulePath = path.join(draftHost.root, 'assets', 'prompt-modules', 'community', 'module.json')
    const module = JSON.parse(fs.readFileSync(modulePath, 'utf8'))
    fs.writeFileSync(modulePath, JSON.stringify({ ...module, modelMatchers: [model], tags: ['frontend'], inlineContent: delivery }))
    updateModelTuning({ enabledOfficialPromptIds: ['gpt'] })
    const compile = (id: string) => previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model: id })
    const first = await compile(model)
    const tuning = first.effectivePromptSegments.find(part => part.category === 'model-tuning')!
    expect(tuning).toMatchObject({ placement: 'persona-system', cacheAffinity: 'persona', content: first.modelTuning.content })
    expect(tuning.content).toContain('decorative numbering')
    expect(tuning.content).toContain('normal entry points')
    expect(first.effectivePromptSegments.filter(part => part.content?.includes(delivery)).map(part => part.id)).toEqual(['community'])
    const other = await compile('gpt-6.2-sol')
    expect(other.modelTuning.content).toContain(delivery)
    expect(other.modelTuning.content).toContain('decorative numbering')
    updateModelTuning({ rules: [{ id: 'model', modelMatchers: [model], disabledGptSectionIds: ['interface'] }] })
    const changed = (await compile(model)).effectivePromptSegments.find(part => part.category === 'model-tuning')!
    expect(changed.contentHash).not.toBe(tuning.contentHash)
    expect(changed.content).not.toContain('decorative numbering')
    expect(changed.estimatedTokens).toBeLessThan(tuning.estimatedTokens)
  })

  it('counts the conditional Claude passage without requiring a research module and respects the exact model', async () => {
    const model = 'claude-sonnet-5-6'
    const modulePath = path.join(draftHost.root, 'assets', 'prompt-modules', 'community', 'module.json')
    const module = JSON.parse(fs.readFileSync(modulePath, 'utf8'))
    const compile = (id: string) => previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model: id })
    updateModelTuning({ enabledOfficialPromptIds: ['claude'] })
    const before = await compile(model)
    expect(before.modelTuning.content).toContain('When researching online, ')
    expect(before.modelTuning.content).toContain('re-checking facts')
    const original = before.effectivePromptSegments.find(part => part.category === 'model-tuning')!
    expect(original).toMatchObject({ placement: 'persona-system', cacheAffinity: 'persona', content: before.modelTuning.content })
    expect(original.estimatedTokens).toBeGreaterThan(0)
    fs.writeFileSync(modulePath, JSON.stringify({ ...module, modelMatchers: [model], tags: ['research'] }))
    const after = await compile(model)
    const passages = after.effectivePromptSegments.filter(part => part.category === 'model-tuning')
    expect(passages).toHaveLength(1)
    expect(passages[0]!.contentHash).toBe(original.contentHash)
    expect(passages[0]!.estimatedTokens).toBe(original.estimatedTokens)
    const haiku = await compile('claude-haiku-5-5')
    expect(haiku.modelTuning.content).toContain('A syntax-only check')
    expect(haiku.modelTuning.content).not.toContain('re-checking facts')
    expect((await compile('claude-sonnet-5')).modelTuning.content).toBe('')
    updateModelTuning({ disabledHostPromptBlockIds: ['model-tuning'] })
    expect((await compile(model)).effectivePromptSegments.some(part => part.category === 'model-tuning')).toBe(false)
  })

  it('projects browser verification only when the tool is executable, keeping other GLM passages available', async () => {
    const model = 'grok-4.7'
    const modulePath = path.join(draftHost.root, 'assets', 'prompt-modules', 'community', 'module.json')
    const module = JSON.parse(fs.readFileSync(modulePath, 'utf8'))
    fs.writeFileSync(modulePath, JSON.stringify({ ...module, modelMatchers: [model], tags: ['frontend'] }))
    updateModelTuning({ enabledOfficialPromptIds: ['grok-web', 'glm-code'] })
    const compile = (id = model) => previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model: id })
    const definition = vi.spyOn(browserControl, 'getBrowserControlToolDefinition').mockReturnValue(null)
    const ready = vi.spyOn(browserControl, 'isBrowserControlPluginReady').mockImplementation((name = 'browser') => !!definition(name))
    const unavailableReason = vi.spyOn(browserControl, 'browserControlUnavailableReason').mockImplementation(() => ready() ? null : 'Unavailable')
    try {
      const unavailable = await compile()
      expect(unavailable.modelTuning.unmatchedOfficialScope).toBe('browser-frontend')
      expect(unavailable.effectivePromptSegments.some(part => part.category === 'model-tuning')).toBe(false)
      const textOnly = await compile('glm-5.3-flash')
      expect(textOnly.modelTuning.content).toContain('Write code that reads like the surrounding code')
      expect(textOnly.modelTuning.content).not.toContain('逐页截图')
      definition.mockImplementation(name => name === 'browser'
        ? { name, description: 'Inspect the current page.', parameters: { type: 'object', properties: {} } }
        : null)
      const active = await compile()
      expect(active.modelTuning.officialPromptId).toBe('grok-web')
      expect(active.effectivePromptSegments.filter(part => part.category === 'model-tuning').map(part => part.content))
        .toEqual([active.modelTuning.content])
      expect(active.modelTuning.content).toContain('desktop and mobile viewports')
      expect(active.modelTuning.disabledPromptBlockIds).toContain('project-memory-guidance')
      fs.writeFileSync(modulePath, JSON.stringify(module))
      const unrelated = await compile()
      expect(unrelated.modelTuning.content).toBe(active.modelTuning.content)
      expect(unrelated.modelTuning.disabledPromptBlockIds).not.toContain('project-memory-guidance')
      const withBrowser = await compile('glm-5.3-flash')
      expect(withBrowser.modelTuning.content).toContain(textOnly.modelTuning.content)
      expect(withBrowser.modelTuning.content).toContain('逐页截图')
    } finally { unavailableReason.mockRestore(); ready.mockRestore(); definition.mockRestore() }
  })

  it('projects both Gemini conditions once and counts the full text regardless of module tags', async () => {
    const model = 'gemini-helium'
    const modulePath = path.join(draftHost.root, 'assets', 'prompt-modules', 'community', 'module.json')
    const module = JSON.parse(fs.readFileSync(modulePath, 'utf8'))
    const compile = async (tags: string[], matcher = model) => {
      fs.writeFileSync(modulePath, JSON.stringify({ ...module, modelMatchers: [matcher], tags }))
      const preview = await previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model })
      return preview.effectivePromptSegments.filter(part => part.category === 'model-tuning')
    }
    const ordinary = await compile([])
    expect(ordinary).toHaveLength(1)
    const { content, estimatedTokens, contentHash } = ordinary[0]!
    expect(content).toContain('When planning interdependent steps')
    expect(content).toContain('subsequent necessary action')
    expect(content).toContain('When troubleshooting')
    expect(content).toContain('initial hypotheses')
    expect(estimatedTokens).toBe(estimateModelTextTokens(content, 'gemini'))
    for (const tags of [['complex-planning'], ['troubleshooting'], ['complex-planning', 'troubleshooting']]) {
      expect(await compile(tags)).toMatchObject([{ content, estimatedTokens, contentHash }])
    }
    expect(await compile(['complex-planning'], 'other-model')).toMatchObject([{ content, estimatedTokens, contentHash }])
    updateModelTuning({ disabledHostPromptBlockIds: ['model-tuning'] })
    expect(await compile(['complex-planning', 'troubleshooting'])).toEqual([])
  })

  it('applies an exact Qwen4-Max opt-in to the compiled prompt and preserves local instructions', async () => {
    const excerpt = OFFICIAL_MODEL_PROMPTS.find(item => item.id === 'qwen4-max-style')!
    updateModelTuning({ enabledOfficialPromptIds: [], rules: [{ id: 'selected', modelMatchers: ['office::qwen4-max'], officialPrompt: 'enabled-v2', customInstructions: 'Local addition.' }] })
    const compile = async (model: string) => {
      const preview = await previewDraftPromptContext({ agentProfileId: 'role', apiProvider: 'office', model })
      return preview.effectivePromptSegments.filter(part => part.category === 'model-tuning').map(part => part.content)
    }
    expect(await compile('qwen4-max')).toEqual([excerpt.content + '\n\nLocal addition.'])
    expect(await compile('qwen/qwen4-max')).toEqual([])
    updateModelTuning({ enabledOfficialPromptIds: ['qwen4-max-style'] })
    expect(await compile('qwen/qwen4-max')).toEqual([excerpt.content])
    expect(await compile('qwen4-plus')).toEqual([])
    expect(await compile('qwen4-max')).toEqual([excerpt.content + '\n\nLocal addition.'])
    updateModelTuning({ disabledHostPromptBlockIds: ['model-tuning'] })
    expect(await compile('qwen4-max')).toEqual([])
  })

  it('persists prompt inheritance across saves and lets an older backup restore explicit choices', () => {
    const model = 'gpt-6.2-astra'
    const route = { model }
    const content = () => resolveModelTuning(JSON.parse(fs.readFileSync(filename, 'utf8')).modelTuning, route).content
    updateModelTuning({ rules: [{ id: 'legacy', modelMatchers: [model], officialPrompt: 'enabled',
      disabledGptSectionIds: ['feedback'], customInstructions: 'Existing preference', future: 9 }] })
    const legacy = exportModelTuning()
    expect(content()).toContain('check each deliverable')
    expect(content()).not.toContain('neutral follow-up')
    const modelDefaults = { [model]: { enabled: 'inherit' as const, disabledSectionIds: [] } }
    updateModelTuning({ officialPromptPreferences: { families: { gpt: false, claude: true }, models: modelDefaults } })
    expect(content()).toBe('Existing preference')
    const reset = exportModelTuning()
    updateModelTuning({ officialPromptPreferences: { families: { gpt: true, claude: true }, models: modelDefaults } })
    expect(content()).toContain('neutral follow-up')
    expect(importModelTuning(reset).ok).toBe(true)
    expect(content()).toBe('Existing preference')
    expect(importModelTuning(legacy).ok).toBe(true)
    expect(content()).toContain('check each deliverable')
    expect(content()).not.toContain('neutral follow-up')
    expect(getModelTuning().officialPromptPreferences?.families.claude).toBe(true)
    expect(JSON.parse(exportModelTuning()).rules).toEqual(JSON.parse(legacy).rules)
    const beforeInvalid = exportModelTuning()
    expect(importModelTuning('{"officialPromptPreferences":{"families":{"gpt":"false"},"models":{}}}').ok).toBe(false)
    expect(exportModelTuning()).toBe(beforeInvalid)
  })

  it('retains settings and diagnostics across updates and JSON import/export', () => {
    const before = getModelTuning()
    expect(before.document.future).toBe(41)
    updateModelTuning({ rules: [{ id: 'only', traits: { proactive_execution: true } }] })
    const raw = JSON.parse(exportModelTuning())
    expect(raw).toMatchObject({ future: 41, rules: [{ traits: { future: 42, proactive_execution: true } }] })
    raw.rules.push({ futureSchema: 23 })
    expect(importModelTuning(JSON.stringify(raw))).toMatchObject({ ok: true })
    expect(importModelTuning(JSON.stringify(raw))).toMatchObject({ ok: true })
    expect(getModelTuning().diagnostics).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(filename, 'utf8')).modelTuning).toEqual(raw)
    expect(importModelTuning('{bad')).toMatchObject({ ok: false })
    expect(JSON.parse(exportModelTuning())).toEqual(raw)
  })

  it('preserves cache identity across turns and projects isolated roles and only sampled prompt hooks', () => {
    const route = { provider: 'office', model: 'claude-4' }
    const modelTuning = resolveModelTuning(undefined, route)
    for (const [id, source] of [['extension-agent', 'extension-agent.roleInstructions'], ['secretary', 'secretary.identityText']]) {
      const sections = [{ id, source, category: 'extension-role' as const, title: id, content: 'Role body' }]
      const assembly = {
        runtimeContextPolicy: createDefaultRuntimeContextPolicy(), modelTuning,
        promptParts: { persona: 'Role body', sections, skills: { content: 'Skills original', skillCount: 1 }, browserStatus: '' },
      }
      const options = { modelProfile: defaultModelPromptProfile(route), modelTuning, personaSections: sections }
      const first = buildChatDispatchSystemPromptEnvelope(assembleRuntimeSystemPromptParts(assembly, { 'runtime-permissions': 'First', 'explicit-skill': 'A' }), options)
      const next = buildChatDispatchSystemPromptEnvelope(assembleRuntimeSystemPromptParts(assembly, { 'runtime-permissions': 'Second', 'explicit-skill': 'B' }), options)
      expect(first.systemPrompt.slice(0, first.systemPromptCachePrefixLength)).toBe(next.systemPrompt.slice(0, next.systemPromptCachePrefixLength))
      const stable = first.mirrorSnapshot.cacheProjection.expectedStableThrough
      expect(first.mirrorSnapshot.cacheProjection.blockHashes.slice(0, stable + 1)).toEqual(next.mirrorSnapshot.cacheProjection.blockHashes.slice(0, stable + 1))
      expect(first.effectivePromptSegments.find((item) => item.category === 'extension-role')).toMatchObject({ id, source, content: 'Role body' })
      expect(first.effectivePromptSegments.filter((part) => part.placement !== 'user-turn-tail').map((part) => part.content).join('\n\n')).toBe(first.systemPrompt)
    }
    const hooks = projectExternalPromptSegments([
      { label: 'Hook', content: [{ type: 'text', text: 'command output' }] },
      { metadata: { promptHook: { id: 'h', source: 'package', title: 'PreModelRequest' } }, content: [{ type: 'text', text: 'active hook' }] },
    ], 'claude')
    expect(hooks).toHaveLength(1)
    expect(hooks[0]).toMatchObject({ id: 'h', category: 'plugin-hook', content: 'active hook', estimatedTokens: estimateModelTextTokens('active hook', 'claude') })
  })
})

describe('chat dispatch system prompt inventory', () => {
  it('attributes skills to a dynamic capability block and keeps catalog changes outside the persona prefix', () => {
    const parts = { 'agent-preset': 'Stable persona', 'skills-catalog': 'Available skills: first', 'context-scope': 'Current state' }
    const first = buildChatDispatchSystemPromptEnvelope(parts)
    const next = buildChatDispatchSystemPromptEnvelope(
      { ...parts, 'skills-catalog': 'Available skills: second' },
      { previousProjection: first.mirrorSnapshot.cacheProjection },
    )
    expect(first.systemPrompt).toBe('Stable persona\n\nAvailable skills: first\n\nCurrent state')
    expect(next.systemPrompt).toBe('Stable persona\n\nAvailable skills: second\n\nCurrent state')
    expect(next.systemPrompt.slice(0, next.systemPromptCachePrefixLength)).toBe('Stable persona')
    expect(next.mirrorSnapshot.blocks.find((block) => block.id === 'skills-catalog')).toMatchObject({
      source: 'defaultSkillCatalog', placement: 'capability-contract', present: true,
      mutability: 'turn', cacheAffinity: 'capability', stableCacheEligible: false,
      textLength: parts['skills-catalog'].length + 1,
    })
    expect(next.mirrorSnapshot.blocks.find((block) => block.id === 'skills-catalog')?.contentHash)
      .not.toBe(first.mirrorSnapshot.blocks.find((block) => block.id === 'skills-catalog')?.contentHash)
    const disabled = buildChatDispatchSystemPromptEnvelope(
      { ...parts, 'skills-catalog': '' },
      { previousProjection: next.mirrorSnapshot.cacheProjection },
    )
    expect(disabled.systemPrompt).toBe('Stable persona\n\nCurrent state')
    expect(disabled.mirrorSnapshot.blocks.find((block) => block.id === 'skills-catalog')).toMatchObject({ present: false })
    expect(buildChatDispatchSystemPromptEnvelope({ 'skills-catalog': parts['skills-catalog'] }).systemPromptCachePrefixLength).toBe(0)
    expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({ systemPrompt: next.systemPrompt, snapshot: next.mirrorSnapshot })).toBe(true)
    const oldMirror = { ...next.mirrorSnapshot, blocks: next.mirrorSnapshot.blocks.filter((block) => block.id !== 'skills-catalog') }
    expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({ systemPrompt: next.systemPrompt, snapshot: oldMirror })).toBe(false)
  })

  it('updates turn permission text without caching it as stable policy', () => {
    const first = buildChatDispatchSystemPromptEnvelope({ 'agent-preset': 'Stable persona', 'runtime-permissions': 'Full Access; never.' })
    const next = buildChatDispatchSystemPromptEnvelope(
      { 'agent-preset': 'Stable persona', 'runtime-permissions': 'Workspace; on-request.' },
      { previousProjection: first.mirrorSnapshot.cacheProjection },
    )
    expect(next.systemPrompt).toContain('Workspace; on-request.')
    expect(next.systemPrompt).not.toContain('Full Access')
    expect(first.systemPromptCachePrefixLength).toBe('Stable persona'.length)
    expect(next.systemPromptCachePrefixLength).toBe(first.systemPromptCachePrefixLength)
    expect(next.systemPrompt.slice(0, next.systemPromptCachePrefixLength)).toBe('Stable persona')
    expect(next.mirrorSnapshot.blocks.find((block) => block.id === 'runtime-permissions')).toMatchObject({ present: true, stableCacheEligible: false })
  })

  it('tracks an explicit skill in redacted turn-tail diagnostics while keeping the system prefix identical across turns', () => {
    const parts = { 'agent-preset': 'Stable persona', 'skills-catalog': 'Available skills', 'context-scope': 'Current state' }
    const skill = '<user_requested_skill>PRIVATE SKILL</user_requested_skill>'
    const options = { requestId: 'skill-turn', sessionId: 'skill-session', modelProfile: defaultModelPromptProfile() }
    const before = buildChatDispatchSystemPromptEnvelope(parts, options)
    const invoked = buildChatDispatchSystemPromptEnvelope({ ...parts, 'explicit-skill': skill }, {
      ...options, previousProjection: before.mirrorSnapshot.cacheProjection,
    })
    const after = buildChatDispatchSystemPromptEnvelope(parts, {
      ...options, previousProjection: invoked.mirrorSnapshot.cacheProjection,
    })
    for (const envelope of [invoked, after]) {
      expect(envelope.systemPrompt).toBe(before.systemPrompt)
      expect(envelope.systemPromptCachePrefixLength).toBe(before.systemPromptCachePrefixLength)
      expect(envelope.mirrorSnapshot.cacheProjection.lastTurnDeltaBlocks).toEqual([])
      expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({
        systemPrompt: envelope.systemPrompt, snapshot: envelope.mirrorSnapshot,
      })).toBe(true)
    }
    expect(before.systemPromptCachePrefixLength).toBe(parts['agent-preset'].length)
    expect(before.userTurnTail).toBeUndefined()
    expect(invoked.userTurnTail).toBe(skill)
    expect(after.userTurnTail).toBeUndefined()
    const descriptor = {
      id: 'explicit-skill', placement: 'user-turn-tail', source: 'compileExplicitChatSkill',
      mutability: 'turn', cacheAffinity: 'tail',
    }
    expect(invoked.mirrorSnapshot.blocks).toContainEqual(expect.objectContaining({
      ...descriptor, present: true, stableCacheEligible: false, textLength: skill.length, contentHash: hashText(skill),
    }))
    expect(invoked.promptEnvelopeSnapshot?.resolvedSegments).toContainEqual(expect.objectContaining({
      ...descriptor, contentHash: expect.any(String),
    }))
    expect(invoked.promptEnvelopeSnapshot?.plan.hasUserTurnTail).toBe(true)
    expect(JSON.stringify(invoked.mirrorSnapshot)).not.toContain('PRIVATE SKILL')
  })

  it('preserves descriptor order while separating the user-turn tail', () => {
    const envelope = buildChatDispatchSystemPromptEnvelope({
      'agent-preset': 'Agent preset',
      'tool-action-surface': 'Tool surface',
      'context-scope': 'Context scope',
      'narration-guidance': 'Narration',
      continuation: 'Continue safely',
    }, {
      requestId: 'request-1',
      sessionId: 'session-1',
      modelProfile: defaultModelPromptProfile({ provider: 'openai', model: 'test-model' }),
    })

    expect(envelope.systemPrompt).toBe('Narration\n\nAgent preset\n\nTool surface\n\nContext scope')
    expect(envelope.userTurnTail).toBe('Continue safely')
    expect(envelope.mirrorSnapshot.blocks.map((block) => [block.id, block.present])).toEqual([
      ['narration-guidance', true],
      ['agent-preset', true],
      ['model-tuning', false],
      ['project-memory-guidance', false],
      ['skills-catalog', false],
      ['tool-action-surface', true],
      ['context-scope', true],
      ['continuation', true],
      ['gen-ui-turn-context', false],
      ['workspace-reference-update', false],
      ['explicit-skill', false],
      ['runtime-permissions', false],
    ])
    expect(envelope.mirrorSnapshot.cacheProjection.expectedStableThrough).toBe(1)
    expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({
      systemPrompt: envelope.systemPrompt, snapshot: envelope.mirrorSnapshot,
    })).toBe(true)
    const systemOnlyEnvelope = buildChatDispatchSystemPromptEnvelope({
      'agent-preset': 'Agent preset',
      'tool-action-surface': 'Tool surface',
      'context-scope': 'Context scope',
      'narration-guidance': 'Narration',
    })
    expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({
      systemPrompt: systemOnlyEnvelope.systemPrompt,
      snapshot: systemOnlyEnvelope.mirrorSnapshot,
    })).toBe(true)
    expect(isChatDispatchSystemPromptMirrorCompleteForSystemPrompt({
      systemPrompt: `${systemOnlyEnvelope.systemPrompt} tampered`,
      snapshot: systemOnlyEnvelope.mirrorSnapshot,
    })).toBe(false)
  })

  it('projects only provider payload fields and keeps diagnostic snapshots text-free', () => {
    const envelope = buildChatDispatchSystemPromptEnvelope({
      'agent-preset': 'DO_NOT_LEAK_RAW_PROMPT',
    }, {
      requestId: 'request-1',
      sessionId: 'session-1',
      modelProfile: defaultModelPromptProfile(),
    })
    const payload = projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload(envelope)

    expect(payload).toEqual({
      systemPrompt: 'DO_NOT_LEAK_RAW_PROMPT',
      systemPromptCachePrefixLength: 'DO_NOT_LEAK_RAW_PROMPT'.length,
      promptEnvelopeSnapshot: envelope.promptEnvelopeSnapshot,
    })
    expect(JSON.stringify(envelope.promptEnvelopeSnapshot)).not.toContain('DO_NOT_LEAK_RAW_PROMPT')
    expect(payload).not.toHaveProperty('mirrorSnapshot')
    expect(payload).not.toHaveProperty('userTurnTail')
  })

  it('ends the reusable system prefix before the first dynamic block without reordering content', () => {
    const parts = {
      'narration-guidance': '  Stable policy 🌏  ',
      'agent-preset': 'Persona',
      'tool-action-surface': 'Available tools',
      'context-scope': 'Current workspace',
    }
    const envelope = buildChatDispatchSystemPromptEnvelope(parts)
    expect(envelope.systemPrompt).toBe('Stable policy 🌏\n\nPersona\n\nAvailable tools\n\nCurrent workspace')
    expect(envelope.systemPrompt.slice(0, envelope.systemPromptCachePrefixLength)).toBe('Stable policy 🌏\n\nPersona')
    expect(buildChatDispatchSystemPromptEnvelope({ 'runtime-permissions': 'Turn policy' }).systemPromptCachePrefixLength).toBe(0)
    expect(buildChatDispatchSystemPromptEnvelope({}).systemPromptCachePrefixLength).toBe(0)
  })

  it('keeps provider overlays ordered, mirrored, and outside the cacheable system prefix', () => {
    const parts = {
      'runtime-task-notification': 'Task notification',
      'runtime-turn-checkpoint-recovery': 'Checkpoint recovery',
      'runtime-context-hydration': 'Canonical runtime hydration',
    } as const
    const messages = buildChatDispatchProviderMessageOverlayMessages(parts)
    const snapshot = buildChatDispatchProviderMessageOverlayMirrorSnapshot(parts)

    expect(messages).toEqual([
      { role: 'system', content: 'Task notification' },
      { role: 'system', content: 'Checkpoint recovery' },
      { role: 'system', content: 'Canonical runtime hydration' },
    ])
    expect(buildChatDispatchProviderMessageOverlayUserModelContent(parts, 'User request')).toBe(
      'Task notification\n\nCheckpoint recovery\n\nCanonical runtime hydration\n\nUser request',
    )
    expect(isChatDispatchProviderMessageOverlayMirrorCompleteForMessages({ messages, snapshot })).toBe(true)
    expect(isChatDispatchProviderMessageOverlayMirrorCompleteForMessages({
      messages: [...messages].reverse(),
      snapshot,
    })).toBe(false)
  })

  it('appends the ordered turn-tail blocks after the user content and ignores empty tails', () => {
    const envelope = buildChatDispatchSystemPromptEnvelope({
      'explicit-skill': 'Skill body', continuation: 'Continue', 'gen-ui-turn-context': 'UI state',
    })
    expect(buildChatDispatchUserTurnTailModelContent(envelope.userTurnTail, 'User')).toBe('User\n\nContinue\n\nUI state\n\nSkill body')
    expect(buildChatDispatchUserTurnTailModelContent('', 'User')).toBe('User')
  })
})

describe('HBS runtime task notification Harness context', () => {
  const TEST_SCOPE = Object.freeze({
    sessionId: 'session-1',
    workspacePath: 'D:/private/workspace',
  })

  function notification(
    input: Partial<RuntimeTaskNotification> & Pick<RuntimeTaskNotification, 'id' | 'priority' | 'kind'>,
  ): RuntimeTaskNotification {
    return {
      createdAt: '2026-08-29T00:00:00.000Z',
      ...input,
    }
  }

  afterEach(() => {
    resetRuntimeTaskNotificationsForTests()
    resetRuntimeCommandUnifiedExecSessionsForTests()
  })

  it('projects a live command session id while ignoring fabricated payload ids and foreign scopes', () => {
    const sessionId = registerRuntimeCommandUnifiedExecSession({
      contextId: 'context', sessionId: TEST_SCOPE.sessionId, workspaceRoot: TEST_SCOPE.workspacePath,
      actor: 'main-agent', runPosture: 'normal-task', persistence: 'runtime',
    }, 'task-command')
    const items = [
      notification({ id: 'one', priority: 'next', kind: 'background_command_completed', ...TEST_SCOPE, taskId: 'task-command', data: { session_id: 9999 } }),
      notification({ id: 'two', priority: 'next', kind: 'background_command_completed', ...TEST_SCOPE, workspacePath: 'D:/other', taskId: 'task-command', data: { session_id: 9999 } }),
    ]
    const content = projectRuntimeTaskNotificationsToHarnessExternalContext(items)[0]!.content[0]!
    if (content.type !== 'text') throw new Error('Expected text context')
    expect(content.text).toContain(`session_id="${sessionId}"`)
    expect(content.text.match(/session_id="/g)).toHaveLength(1)
    expect(content.text).not.toContain('9999')
    expect(content.text).toContain('control_command')
  })

  it('projects a stable, ordered and JSON-serializable provider-neutral context', () => {
    const items = [
      notification({
        id: 'later-id', priority: 'later', kind: 'background_command_wait_budget', createdAt: '2026-08-01T00:00:00.000Z',
      }),
      notification({
        id: 'next-id', priority: 'next', kind: 'background_command_failed', createdAt: '2026-08-02T00:00:00.000Z',
      }),
      notification({
        id: 'now-id', priority: 'now', kind: 'background_command_completed', createdAt: '2026-08-03T00:00:00.000Z',
        data: { evidenceRef: 'safe-evidence', exitCode: 0 },
      }),
    ]

    const first = projectRuntimeTaskNotificationsToHarnessExternalContext(items)
    const second = projectRuntimeTaskNotificationsToHarnessExternalContext(items)
    expect(second).toEqual(first)
    expect(JSON.parse(JSON.stringify(first))).toEqual(first)
    expect(first).toEqual([expect.objectContaining({
      id: 'runtime-task-notifications.v1',
      label: 'Runtime task notifications',
      content: [expect.objectContaining({ type: 'text' })],
    })])

    const renderedText = first[0]!.content[0]!.type === 'text' ? first[0]!.content[0]!.text : ''
    expect(renderedText.indexOf('kind="background_command_completed"')).toBeLessThan(
      renderedText.indexOf('kind="background_command_failed"'),
    )
    expect(renderedText.indexOf('kind="background_command_failed"')).toBeLessThan(
      renderedText.indexOf('kind="background_command_wait_budget"'),
    )
    expect(renderedText).not.toContain('safe-evidence')
  })

  it('projects only positively admitted state fields and drops free-text Host data regardless of key name', () => {
    const context = projectRuntimeTaskNotificationsToHarnessExternalContext([
      notification({
        id: 'notification-secret', priority: 'now', kind: 'background_command_failed', taskId: 'task-secret',
        ...TEST_SCOPE, origin: 'runtime', status: 'failed', autoResumeEligible: true,
        title: 'D:/private/workspace/title-secret',
        message: 'execution-secret message with approval-secret',
        data: {
          evidenceRef: 'safe-evidence',
          ordinaryDetail: 'D:/private/workspace/ordinary-value',
          ordinaryReference: 'opaque-task-secret',
          ordinaryState: 'execution-secret',
          nested: {
            permissionAuthority: 'permission-secret',
            approvalToken: 'approval-secret',
            sandboxPolicy: 'sandbox-secret',
            capability_token: 'capability-secret',
          },
        },
      }),
      notification({
        id: 'second-notification-secret', priority: 'next',
        kind: 'D:/private/workspace/kind-secret', message: 'second-message-secret',
      }),
    ])
    const serialized = JSON.stringify(context)
    const renderedText = context[0]!.content[0]!.type === 'text' ? context[0]!.content[0]!.text : ''

    expect(renderedText).toContain('kind="background_command_failed"')
    expect(renderedText).toContain('priority="now"')
    expect(renderedText).toContain('status="failed"')
    expect(renderedText).toContain('origin="runtime"')
    expect(renderedText).toContain('auto_resume_eligible="true"')
    expect(renderedText).toContain('kind="unrecognized"')
    expect(serialized).not.toContain('safe-evidence')
    expect(serialized).not.toContain('notification-secret')
    expect(serialized).not.toContain('task-secret')
    expect(serialized).not.toContain('session-1')
    expect(serialized).not.toContain('private')
    expect(serialized).not.toContain('execution-secret')
    expect(serialized).not.toContain('second-message-secret')
    expect(serialized).not.toContain('permission-secret')
    expect(serialized).not.toContain('approval-secret')
    expect(serialized).not.toContain('sandbox-secret')
    expect(serialized).not.toContain('capability-secret')
  })

  it('reserves non-destructively, rolls back, and acknowledges through the product adapter', () => {
    expect(reserveHbsHarnessRuntimeTaskNotificationContext(TEST_SCOPE)).toBeUndefined()
    enqueueRuntimeTaskNotification({
      priority: 'next', kind: 'background_command_completed', ...TEST_SCOPE,
    })

    const first = reserveHbsHarnessRuntimeTaskNotificationContext(TEST_SCOPE)!
    expect(first.context).toHaveLength(1)
    expect(listRuntimeTaskNotifications(TEST_SCOPE)).toHaveLength(1)
    expect(rollbackHbsHarnessRuntimeTaskNotificationContext(first)).toBe(true)
    expect(listRuntimeTaskNotifications(TEST_SCOPE)).toHaveLength(1)

    const second = reserveHbsHarnessRuntimeTaskNotificationContext(TEST_SCOPE)!
    expect(acknowledgeHbsHarnessRuntimeTaskNotificationContext(second)).toBe(1)
    expect(listRuntimeTaskNotifications(TEST_SCOPE)).toEqual([])
  })

  it('returns the same frozen empty context for an empty projection', () => {
    const first = projectRuntimeTaskNotificationsToHarnessExternalContext([])
    const second = projectRuntimeTaskNotificationsToHarnessExternalContext([])
    expect(first).toBe(second)
    expect(first).toEqual([])
    expect(Object.isFrozen(first)).toBe(true)
  })
})
