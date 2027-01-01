// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessToolDefinition, HarnessToolResolverContext } from '@hongbaoshu/harness-core'
import { parseAgentContextPreview } from '@shared/agents/agentContextPreview'
import { createEmptyAgentProfile } from '@shared/agents/agentProfiles'
import type { AssetInventoryResult } from '@shared/assets/assetContracts'
import { createExecCommandJsonSchema } from '@shared/commands/unifiedExecToolContract'
import { resolveModelTuning } from '@shared/prompts/modelTuning'
import { defaultModelPromptProfile } from '@shared/prompts/prompt-envelope'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { parseRuntimeContextLedgerResponse } from '@shared/runtime/runtimeContextLedger'
import { createDefaultRuntimeContextPolicy, type RuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import { mediaReadImplementationKey } from '@shared/tools/mediaRead'
import { isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'
import type { AppConfig } from '../../config/config-store'
import type { SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import type { ChatDispatchSystemPromptMirrorSnapshot } from '../prompts/chat-dispatch-system-prompt-inventory'

const sharedMocks = vi.hoisted(() => ({
  storageRoot: '',
  configOverride: undefined as AppConfig | undefined,
  assembly: null as SessionRuntimeAssemblyResult | null,
  refreshAssembly: vi.fn(),
  resolvePreviewAssembly: vi.fn(),
  agentTasks: undefined as undefined | { list: (sessionId: string) => unknown[]; documentForChild: (id: string) => unknown },
  subagentProfiles: undefined as undefined | ((...args: unknown[]) => unknown),
  goalController: undefined as undefined | { peekCurrent?: () => unknown; readCurrent?: (id: string) => unknown },
  workspaceResolve: vi.fn((): { canonicalPath: string } | undefined => undefined),
  memoryLoad: vi.fn(),
  memoryPrimary: true,
  owners: { settings: false, service: false, attachments: false },
  brokerSnapshot: vi.fn(() => ({ activeTools: ['run_command', 'file_read'] })),
  ledgerTools: [] as Array<{ name: string; inputSchema: Record<string, unknown> }>,
  ledgerReadback: undefined as Pick<import('@shared/runtime/runtimeContextLedgerContract').DraftPromptContextPreview, 'route' | 'effectivePromptSegments'> | undefined,
  ledgerMirror: null as ChatDispatchSystemPromptMirrorSnapshot | null,
}))

vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => sharedMocks.storageRoot }))
vi.mock('../../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/config-store')>()
  return {
    ...actual,
    loadConfig: () => sharedMocks.configOverride ?? actual.loadConfig(),
    updateConfig: vi.fn(),
  }
})
vi.mock('../tool-bindings/session-attachment-tools', async (original) => ({
  ...await original<typeof import('../tool-bindings/session-attachment-tools')>(),
  hasHbsSessionFileAttachments: () => sharedMocks.owners.attachments,
}))
vi.mock('../agents/agent-runtime-assembly', () => ({
  refreshSessionRuntimeAssetInventory: sharedMocks.refreshAssembly,
  resolveSessionRuntimeAssembly: () => sharedMocks.assembly,
  resolveSessionRuntimeAssemblyForDispatch: async () => sharedMocks.assembly,
  resolveAgentConfigurationRuntimeAssembly: sharedMocks.resolvePreviewAssembly,
}))
vi.mock('../agents/agent-task-service', () => ({
  currentAgentTaskService: () => sharedMocks.agentTasks,
}))
vi.mock('../agents/agent-task-session', async (original) => {
  const actual = await original<typeof import('../agents/agent-task-session')>()
  return {
    ...actual,
    readNativeAgentTaskProfiles: (...args: unknown[]) => (
      sharedMocks.subagentProfiles
        ? sharedMocks.subagentProfiles(...args)
        : actual.readNativeAgentTaskProfiles(...(args as Parameters<typeof actual.readNativeAgentTaskProfiles>))
    ),
  }
})
vi.mock('../sessions/chat-goal-controller', () => ({
  currentChatGoalController: () => sharedMocks.goalController,
}))
vi.mock('../sessions/chat-turn-control-service', () => ({
  currentChatTurnControlService: () => undefined,
}))
vi.mock('../../workspace/workspace-context-summary', () => ({
  readWorkspaceContextPreviewForPath: async () => undefined,
}))
vi.mock('../../workspace/plans/plan-store-operations', () => ({
  listPlans: () => ({ focus: null }),
}))
vi.mock('../runtime-events/runtime-trace-snapshot-store', () => ({
  getRuntimeTraceSnapshotStore: () => ({
    listRuntimeTraceSnapshotSummaries: () => [],
  }),
}))
vi.mock('../../config/app-settings-service', () => ({
  currentAppSettingsService: () => (sharedMocks.owners.settings ? {} : undefined),
}))
vi.mock('../../config/service-configuration', () => ({
  currentServiceConfigurationService: () => (sharedMocks.owners.service ? {} : undefined),
}))
vi.mock('../../workspace/project-memory', () => ({
  loadProjectMemorySnapshotForBinding: sharedMocks.memoryLoad,
}))
vi.mock('../memory/project-memory-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../memory/project-memory-context')>(),
  isPrimaryProjectMemorySession: () => sharedMocks.memoryPrimary,
}))
vi.mock('./workspace-context-segment', () => ({
  readWorkspaceContextSegment: () => ({ checkpointId: null }),
}))
vi.mock('../../ai/capability-broker', () => ({
  getCapabilityBroker: () => ({
    snapshot: sharedMocks.brokerSnapshot,
    getPromptReadback: () => sharedMocks.ledgerReadback,
    getPromptReadbackTokens: () => sharedMocks.ledgerReadback?.effectivePromptSegments.reduce((sum, part) => sum + part.estimatedTokens, 0),
    getHarnessCoreRequestPrefix: () => ({
      tools: sharedMocks.ledgerTools,
      ...(sharedMocks.ledgerTools.length
        ? {
            providerDeclaration: {
              protocol: 'openai-responses',
              tools: [{ name: 'video_read', type: 'video_read', logicalName: 'media_read' }, { name: 'clock' }],
            },
          }
        : {}),
    }),
    getCommandExecutionDiagnosticSnapshot: () => null,
    getChatDispatchSystemPromptMirror: () => sharedMocks.ledgerMirror,
    getProviderTurnSettlementProjection: () => null,
  }),
}))
vi.mock('../sessions/host-workspace-binding', () => ({
  resolveHostBoundWorkspaceBinding: sharedMocks.workspaceResolve,
}))
vi.mock('../../providers/capabilities/main-context-capability-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../providers/capabilities/main-context-capability-registry')>(),
  resolveMainModelReasoningCapability: () => undefined,
}))

import { defaultSkillCatalog, DEFERRED_SKILL_CATALOG_CONTENT } from '../../assets/skill-discovery'
import { readMainRuntimeContextLedger } from '../../chat/context/runtime-context-ledger-read'
import * as database from '../../persistence/database/app-database'
import { closeDatabase, createSession, getDb, getMessages, getSessionMetadata } from '../../persistence/database/app-database'
import { appendLegacySessionHistoryForTest } from '../../persistence/database/test-support/legacy-session-history-test-fixtures'
import {
  enqueueRuntimeTaskNotification,
  listRuntimeTaskNotifications,
  resetRuntimeTaskNotificationsForTests,
} from '../../tools/runtime-command/runtime-task-notification-queue'
import { resolveSessionRuntimeContextPolicy } from '../agents/agent-runtime-context-policy'
import * as agentTasks from '../agents/agent-task-service'
import * as workflows from '../agents/stage-workflow-service'
import { readAgentContextPreview } from './agent-context-preview'
import { buildChatDispatchSystemPromptEnvelope } from '../prompts/chat-dispatch-system-prompt-inventory'
import { projectExternalPromptSegments } from '../prompts/effective-prompt-segments'
import { createHbsHarnessAgentTaskToolResolver } from '../tool-bindings/agent-tools'
import { rebuildHbsHarnessCoreRequestPrefix } from '../prompts/harness-request-prefix'
import { projectHbsHarnessCoreRequestToolDefinitions } from '../prompts/harness-request-tool-definitions'
import { projectHbsMcpToolDefinition } from '../tool-bindings/mcp-tools'
import { createHbsHarnessSettingsToolRegistrations } from '../tool-bindings/settings-tools'
import { createHbsHarnessStageWorkflowToolResolver } from '../tool-bindings/stage-workflow-tools'
import { HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES } from '../tool-bindings/workspace-runtime-tool-contract'
import { resolveRuntimeContextLedger } from './runtime-context-ledger'
import { estimateRuntimeContextLedgerHistoryTokens } from './runtime-context-ledger-token-estimate'
import { readRuntimeContextOriginal } from './runtime-context-original'
import { buildAgentPresetSystemPrompt } from '../prompts/runtime-instruction-guidance'

describe('manual compaction request reconstruction', () => {
  afterEach(() => {
    resetRuntimeTaskNotificationsForTests()
    sharedMocks.configOverride = undefined
    sharedMocks.workspaceResolve.mockReset()
    sharedMocks.refreshAssembly.mockReset()
    sharedMocks.memoryLoad.mockReset()
    sharedMocks.memoryPrimary = true
    sharedMocks.assembly = null
    sharedMocks.agentTasks = undefined
    sharedMocks.subagentProfiles = undefined
    sharedMocks.goalController = undefined
    sharedMocks.owners.settings = false
    sharedMocks.owners.service = false
    sharedMocks.owners.attachments = false
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it.each(['planning', 'review', 'executing'] as const)('rebuilds the %s tool surface and phase instructions', async (phase) => {
    const get = vi.fn().mockReturnValueOnce({ assistantMessageId: 'host-assistant' })
      .mockReturnValueOnce({ metadata: JSON.stringify({ providerStats: { source: 'hbs-orchestrator', phase } }) })
    vi.spyOn(database, 'getDb').mockReturnValue({ prepare: () => ({ get }) } as unknown as ReturnType<typeof database.getDb>)
    sharedMocks.configOverride = {
      providers: {},
      orchestratorSettings: {
        version: 1, orchestratorModel: { provider: 'openai', model: 'gpt-5.6' },
        executorModel: { provider: 'openai', model: 'gpt-executor' },
      },
    } as AppConfig
    sharedMocks.agentTasks = { list: () => [], documentForChild: () => undefined }
    sharedMocks.subagentProfiles = () => ({ profiles: [] })
    sharedMocks.owners.settings = true
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-base' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    sharedMocks.brokerSnapshot.mockReturnValueOnce({ activeTools: ['file_read', 'file_write', 'file_edit'] })
    const prefix = await rebuildHbsHarnessCoreRequestPrefix({
      sessionId: 'orchestrated', executionRoute,
      metadata: { orchestratorConfigV1: { version: 1, enabled: true } },
    })
    const names = prefix.tools.map((tool) => tool.name)
    expect(prefix.context.find((entry) => entry.id === 'orchestrator-stage')?.metadata?.phase).toBe(phase)
    expect(prefix.context.find((entry) => entry.id === 'orchestrator-rules')?.metadata?.placement).toBe('session_prefix')
    expect(names.includes('exit_plan_mode')).toBe(phase !== 'executing')
    expect(names.includes('request_orchestrator_review')).toBe(phase === 'executing')
    expect(names.includes('dispatch_agent_task')).toBe(phase === 'executing')
    expect(names.includes('apply_patch')).toBe(phase === 'executing')
    expect(JSON.stringify(prefix.tools).includes('manage_settings')).toBe(phase === 'executing')
  })

  it.each([
    { sourceEnabled: true, content: '', direct: false },
    { sourceEnabled: true, content: 'Available skills: excel', direct: false },
    { sourceEnabled: true, content: DEFERRED_SKILL_CATALOG_CONTENT, direct: true },
    { sourceEnabled: false, content: '', direct: true },
  ])('rebuilds skills_list from the source switch and catalog deferral (source=$sourceEnabled, content="$content")', async ({ sourceEnabled, content, direct }) => {
    const policy = createDefaultRuntimeContextPolicy()
    sharedMocks.assembly = {
      agentID: 'current', permittedTools: [], mcpServerAssets: [], capabilityEntries: [],
      promptParts: { persona: '', skills: { content, skillCount: content ? 1 : 0 }, browserStatus: '' },
      runtimeContextPolicy: { ...policy, sources: policy.sources.map((source) => source.id === 'skills' ? { ...source, enabled: sourceEnabled } : source) },
    }
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const { tools } = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'skill-declarations', metadata: {}, executionRoute })
    expect(tools.some((tool) => tool.name === 'skills_list')).toBe(direct)
    expect(tools.find((tool) => tool.name === 'access_tool_catalog')?.description?.includes('skills_list (查找技能)')).toBe(!direct)
  })

  it('rebuilds goal tools in root sessions when the goal controller is installed and omits them in child subagent sessions', async () => {
    sharedMocks.owners.settings = true
    sharedMocks.owners.service = true
    sharedMocks.goalController = { readCurrent: (id: string) => id === 'active-goal-session' ? ({ id: 'goal-1' }) : undefined }
    sharedMocks.agentTasks = {
      list: vi.fn(() => []),
      documentForChild: vi.fn((id?: string) => id === 'child-session' ? ({ id: 'task-1', settings: { allowedTools: ['wait_agent'] } }) : undefined),
    }
    sharedMocks.subagentProfiles = () => ({ profiles: [] })

    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')

    sharedMocks.assembly = {
      agentID: 'current', permittedTools: [], mcpServerAssets: [],
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      capabilityEntries: [], runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
      toolPreferences: { run_code: false, skills_list: false, skills_read: false, spawn_agent: false },
    }

    const rootPrefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'root-session', metadata: {}, executionRoute })
    expect(rootPrefix.tools.filter((t) => t.name.endsWith('_goal')).map((t) => t.name)).toEqual([])
    const activeGoalPrefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'active-goal-session', metadata: {}, executionRoute })
    expect(activeGoalPrefix.tools).toEqual(rootPrefix.tools)
    const directory = rootPrefix.tools.find((t) => t.name === 'access_tool_catalog')!.description
    for (const name of ['get_goal', 'create_goal', 'update_goal', 'configure_service', 'manage_settings']) expect(directory).toContain(name)

    const childPrefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'child-session', metadata: {}, executionRoute })
    expect(childPrefix.tools.some((tool) => tool.name === 'inspect_agent_tasks')).toBe(true)
    expect(JSON.stringify(childPrefix.tools)).not.toMatch(/(?:create|get|update)_goal|dispatch_agent_task|interrupt_agent|send_agent_message|configure_service|manage_settings/u)
    expect(childPrefix.context.find((entry) => entry.id === 'agent-identity:task-1')?.metadata?.placement).toBe('session_prefix')
    sharedMocks.assembly = { ...sharedMocks.assembly, toolPreferences: { ...sharedMocks.assembly.toolPreferences, create_goal: false } }
    const disabled = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'active-goal-session', metadata: {}, executionRoute })
    expect(JSON.stringify(disabled.tools)).not.toMatch(/(?:create|get|update)_goal/u)
  })

  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])('matches real agent and workflow resolver lifecycle declarations (spawnEnabled=%s, hasWork=%s)', async (spawnEnabled, hasWork) => {
    const service = { list: vi.fn(() => hasWork ? [{}] : []), documentForChild: vi.fn() } as unknown as NonNullable<ReturnType<typeof agentTasks.currentAgentTaskService>>
    const workflowService = { list: vi.fn(() => hasWork ? [{}] : []) } as unknown as NonNullable<ReturnType<typeof workflows.currentStageWorkflowService>>
    sharedMocks.agentTasks = service
    vi.spyOn(workflows, 'currentStageWorkflowService').mockReturnValue(workflowService)
    sharedMocks.subagentProfiles = () => ({ profiles: [] })
    sharedMocks.assembly = {
      agentID: 'current', permittedTools: [], mcpServerAssets: [],
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      capabilityEntries: [], runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
      toolPreferences: { run_code: false, spawn_agent: spawnEnabled, start_workflow: spawnEnabled },
    }
    const sessionId = 'restarted-session', turnId = 'current-turn'
    const context: HarnessToolResolverContext = {
      sessionId, turnId, signal: new AbortController().signal,
      session: {
        schemaVersion: 1, id: sessionId, revision: 1, createdAt: 1, updatedAt: 1, messages: [], contextCheckpoints: [],
        turns: [{ id: turnId, status: 'running', startedAt: 1, inputMessageId: 'user', outputMessageIds: [], runtimeId: 'runtime' }],
      },
    }
    const createScope = vi.fn((): never => { throw new Error('Declaration projection must not issue execution authority.') })
    const options = { service, sessionId, turnId, runtimeAuthorityGeneration: 0, createScope, profiles: [], spawnEnabled, workflowStartEnabled: spawnEnabled }
    const normal = [
      ...await createHbsHarnessAgentTaskToolResolver(options)(context),
      ...await createHbsHarnessStageWorkflowToolResolver({ ...options, workflows: workflowService })(context),
    ]
    const expected: HarnessToolDefinition[] = []
    for (const tool of normal) if (!tool.isAvailable || await tool.isAvailable(context)) {
      expected.push({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: tool.inputSchema,
        ...(tool.async === undefined ? {} : { async: tool.async }),
      })
    }
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const prefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId, metadata: {}, executionRoute })
    const lifecycleNames = new Set(normal.map((tool) => tool.name))
    const direct = new Set(['dispatch_agent_task', 'inspect_agent_tasks'])
    expect(prefix.tools.filter((tool) => lifecycleNames.has(tool.name))).toEqual(expected.filter((tool) => direct.has(tool.name)))
    const directory = prefix.tools.find((tool) => tool.name === 'access_tool_catalog')?.description
    for (const tool of expected.filter((tool) => !direct.has(tool.name))) expect(directory).toContain(tool.name)
    expect(expected.map((tool) => tool.name)).toEqual([
      ...(spawnEnabled ? ['dispatch_agent_task'] : []), 'inspect_agent_tasks', 'interrupt_agent', 'send_agent_message',
      ...(spawnEnabled ? ['start_workflow'] : []), 'inspect_workflows', 'control_workflow',
    ])
    expect(service.list).not.toHaveBeenCalled()
    expect(workflowService.list).not.toHaveBeenCalled()
    const v2 = await rebuildHbsHarnessCoreRequestPrefix({ sessionId, executionRoute, metadata: { asyncToolSurfaceVersion: 'v2' } })
    const v2Direct = v2.tools.map((tool) => tool.name)
    expect(v2Direct.includes('dispatch_agent_task')).toBe(spawnEnabled)
    expect(v2Direct).toEqual(expect.arrayContaining(['wait_for_activity', 'read_task_result']))
    expect(v2Direct).not.toContain('inspect_agent_tasks')
    for (const name of ['followup_agent_task', 'control_task_worktree', 'transfer_task_service', 'interrupt_agent']) {
      expect(v2Direct).not.toContain(name)
      expect(v2.tools.find((tool) => tool.name === 'access_tool_catalog')?.description).toContain(name)
    }
    expect(createScope).not.toHaveBeenCalled()
  })

  it('preserves the model reasoning default without refreshing a valid tool prefix', async () => {
    sharedMocks.refreshAssembly.mockRejectedValueOnce(new Error('Current tool sources are offline.'))
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const prefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'restarted-session', metadata: {}, executionRoute, includeTools: false })
    expect(prefix.tools).toEqual([])
    expect(prefix.context).toEqual([])
    expect(prefix.reasoning).toBeUndefined()
    expect(sharedMocks.refreshAssembly).not.toHaveBeenCalled()
    expect(sharedMocks.brokerSnapshot).not.toHaveBeenCalled()
  })

  it.each([false, true])('rebuilds current management and MCP declarations with the normal run_tool_script visibility (%s)', async (runCodeEnabled) => {
    sharedMocks.owners.settings = true
    sharedMocks.owners.service = true
    const mcp = {
      ...createBuiltinCapability('file_read'), id: 'mcp-selected/search', name: 'search', kind: 'mcp.tool' as const,
      sourceRef: { kind: 'mcp-server' as const, id: 'selected', name: 'Selected server' },
      description: 'Search selected records.',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object', properties: { query: { $ref: '#/$defs/query' } },
        $defs: { query: { type: 'string', minLength: 1 } },
      },
    }
    sharedMocks.assembly = {
      agentID: 'current', permittedTools: ['file_read', 'run_command'], mcpServerAssets: [],
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      capabilityEntries: [mcp], runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
      toolPreferences: { run_code: runCodeEnabled, skills_list: false, skills_read: false },
    }
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const prefix = await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 'restarted-session', metadata: {}, executionRoute })
    const management = createHbsHarnessSettingsToolRegistrations({ settingsEnabled: true, servicesEnabled: true }).map((entry) => entry.definition)
    const mcpDefinition = projectHbsMcpToolDefinition(mcp)
    expect(mcpDefinition.inputSchema).toEqual(mcp.inputSchema)
    expect(prefix.tools.map((tool) => tool.name)).toEqual(runCodeEnabled
      ? ['read', 'exec_command', 'read_tool_result', 'access_tool_catalog', 'run_tool_script']
      : ['read', 'exec_command', 'access_tool_catalog'])
    const directory = prefix.tools.find((tool) => tool.name === 'access_tool_catalog')?.description
    for (const tool of [...management, { name: 'publish_ui' }, { name: 'inspect_runtime' }, { name: 'control_runtime' }]) expect(directory).toContain(tool.name)
    expect(directory).not.toContain('Selected server')
    expect(directory).toContain(`${mcpDefinition.name} (外部 MCP 工具)`)
    expect(JSON.stringify(prefix.tools)).not.toContain('Search selected records.')
    expect(prefix.tools.every((tool) => !('execute' in tool) && !('validate' in tool))).toBe(true)
  })

  it('reloads the current project snapshot after restart and respects disabling without a cached prefix', async () => {
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const binding = { canonicalPath: 'D:/workspace/current' }
    sharedMocks.workspaceResolve.mockReturnValue(binding)
    const state = { workspaceId: 'project', workspacePath: binding.canonicalPath, relativePath: PROJECT_MEMORY_RELATIVE_PATH, enabled: true, status: 'ready' }
    sharedMocks.memoryLoad.mockResolvedValueOnce({ ...state, content: 'first version' })
      .mockResolvedValueOnce({ ...state, content: 'next version' })
      .mockResolvedValueOnce({ ...state, status: 'disabled', enabled: false })
    const input = { sessionId: 'restarted-session', metadata: {}, executionRoute }
    expect(JSON.stringify((await rebuildHbsHarnessCoreRequestPrefix(input)).context)).toContain('first version')
    expect(JSON.stringify((await rebuildHbsHarnessCoreRequestPrefix(input)).context)).toContain('next version')
    const disabled = await rebuildHbsHarnessCoreRequestPrefix(input)
    expect(disabled.context).toEqual([])
    expect(disabled.projectMemory).toMatchObject({ status: 'disabled', enabled: false })
    expect(sharedMocks.memoryLoad).toHaveBeenCalledTimes(3)
    sharedMocks.memoryPrimary = false
    expect((await rebuildHbsHarnessCoreRequestPrefix(input)).context).toEqual([])
    expect(sharedMocks.memoryLoad).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['off', { enabled: false, effort: 'none', summary: 'none' }],
    ['high', { enabled: true, effort: 'high', summary: 'none' }],
  ] as const)('uses the normal reasoning translation for the current %s tier', async (tier, reasoning) => {
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    const prefix = await rebuildHbsHarnessCoreRequestPrefix({
      sessionId: 'restarted-session', metadata: { preferredThinkingTier: tier }, executionRoute,
    })

    expect(prefix.reasoning).toEqual(reasoning)
    expect(prefix.tools.map((tool) => tool.name)).toEqual(['read', 'exec_command', 'skills_read', 'read_tool_result', 'access_tool_catalog', 'run_tool_script'])
    expect(prefix.tools.find((tool) => tool.name === 'access_tool_catalog')?.description).toContain('skills_list (查找技能)')
    expect(prefix.tools.find((tool) => tool.name === 'exec_command')?.inputSchema).toEqual(createExecCommandJsonSchema())
    expect(prefix.tools.every((tool) => !('execute' in tool))).toBe(true)
    expect(sharedMocks.brokerSnapshot).toHaveBeenCalledWith('restarted-session')
  })

  it('reads current notification context without consuming it or including another session', async () => {
    sharedMocks.workspaceResolve.mockReturnValue({ canonicalPath: 'D:/workspace/current' })
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    enqueueRuntimeTaskNotification({ sessionId: 'restarted-session', workspacePath: 'D:/workspace/current', priority: 'now', kind: 'background_command_completed', status: 'completed' })
    enqueueRuntimeTaskNotification({ sessionId: 'different-session', workspacePath: 'D:/workspace/current', priority: 'now', kind: 'background_command_failed', status: 'failed' })
    const queued = listRuntimeTaskNotifications()

    const prefix = await rebuildHbsHarnessCoreRequestPrefix({
      sessionId: 'restarted-session', metadata: {}, executionRoute,
    })

    expect(prefix.context).toHaveLength(1)
    expect(prefix.context[0]?.content).toEqual([{
      type: 'text', text: expect.stringContaining('kind="background_command_completed"'),
    }])
    expect(JSON.stringify(prefix.context)).not.toContain('background_command_failed')
    expect(listRuntimeTaskNotifications()).toEqual(queued)
  })

  it('follows the current Main workspace when the same session changes workspaces', async () => {
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    enqueueRuntimeTaskNotification({ sessionId: 'restarted-session', workspacePath: 'D:/workspace/old', priority: 'now', kind: 'background_command_failed', status: 'failed' })
    enqueueRuntimeTaskNotification({ sessionId: 'restarted-session', workspacePath: 'D:/workspace/current', priority: 'next', kind: 'background_command_completed', status: 'completed' })
    const queued = listRuntimeTaskNotifications()
    const input = { sessionId: 'restarted-session', metadata: { preferredWorkspaceId: 'current' }, executionRoute }

    sharedMocks.workspaceResolve.mockReturnValue({ canonicalPath: 'D:/workspace/old' })
    const oldPrefix = await rebuildHbsHarnessCoreRequestPrefix(input)
    expect(JSON.stringify(oldPrefix.context)).toContain('background_command_failed')
    expect(JSON.stringify(oldPrefix.context)).not.toContain('background_command_completed')

    sharedMocks.workspaceResolve.mockReturnValue({ canonicalPath: 'D:/workspace/current' })
    const currentPrefix = await rebuildHbsHarnessCoreRequestPrefix(input)
    expect(JSON.stringify(currentPrefix.context)).toContain('background_command_completed')
    expect(JSON.stringify(currentPrefix.context)).not.toContain('background_command_failed')
    expect(sharedMocks.workspaceResolve).toHaveBeenLastCalledWith('restarted-session', undefined, input.metadata)
    expect(listRuntimeTaskNotifications()).toEqual(queued)
  })

  it('rebuilds without notification context when Main has no workspace binding', async () => {
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (executionRoute?.kind !== 'direct_model') throw new Error('Expected direct route')
    enqueueRuntimeTaskNotification({ sessionId: 'restarted-session', workspacePath: 'D:/workspace/old', priority: 'now', kind: 'background_command_failed', status: 'failed' })
    enqueueRuntimeTaskNotification({ priority: 'now', kind: 'background_command_completed', status: 'completed' })
    const queued = listRuntimeTaskNotifications()

    const prefix = await rebuildHbsHarnessCoreRequestPrefix({
      sessionId: 'restarted-session', metadata: { preferredThinkingTier: 'high' }, executionRoute,
    })

    expect(prefix.context).toEqual([])
    expect(prefix.tools.map((tool) => tool.name)).toEqual(['read', 'exec_command', 'skills_read', 'read_tool_result', 'access_tool_catalog', 'run_tool_script'])
    expect(prefix.reasoning).toEqual({ enabled: true, effort: 'high', summary: 'none' })
    expect(listRuntimeTaskNotifications()).toEqual(queued)
  })

  it('rebuilds the Astra notification only for a primary chat with a directly admitted question tool', () => {
    const input = { sessionId: 'main', activeTools: ['ask_user_question'], assembly: null, provider: 'openai', model: 'gpt-6.3-astra' }
    const names = (options: Partial<Parameters<typeof projectHbsHarnessCoreRequestToolDefinitions>[0]>) =>
      projectHbsHarnessCoreRequestToolDefinitions({ ...input, ...options }).map(tool => tool.name)
    const notify = 'send_message_to_user_async'
    expect(names({})).toContain(notify)
    expect(names({ provider: 'openai-codex' })).toContain(notify)
    expect(names({ model: 'gpt-6.2-astra' })).not.toContain(notify)
    expect(names({ provider: 'opencode' })).not.toContain(notify)
    expect(names({ userMessagesEnabled: false })).not.toContain(notify)
    expect(names({ activeTools: ['file_read'] })).not.toContain(notify)
    sharedMocks.agentTasks = { list: () => [], documentForChild: () => ({ settings: { allowedTools: ['ask_user_question'] } }) }
    expect(names({})).not.toContain(notify)
  })

  it('mounts apply_patch on OpenAI routes by default and keeps manage_ollama opt-in unless explicitly enabled', async () => {
    expect(isSessionToolSelected('manage_local_models', undefined)).toBe(false)
    expect(isSessionToolSelected('manage_local_models', { manage_local_models: true })).toBe(true)
    expect(isSessionToolSelected('start_workflow', undefined)).toBe(true)
    expect(isSessionToolSelected('skills_list', { skills_read: false })).toBe(false)
    expect(isSessionToolSelected('skills_list', { skills_read: true })).toBe(true)
    expect(isSessionToolSelected('schedule', undefined)).toBe(true)
    expect(isSessionToolSelected('schedule', { schedule_create: false, schedule_list: false, schedule_update: false })).toBe(false)
    for (let i = 0; i < 6; i += 1) sharedMocks.brokerSnapshot.mockReturnValueOnce({ activeTools: ['file_read', 'file_edit', 'run_command'] })
    sharedMocks.assembly = {
      agentID: 'current', permittedTools: ['file_read', 'file_edit', 'run_command'], mcpServerAssets: [],
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      capabilityEntries: [], runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
      toolPreferences: { run_code: false, skills_list: false, skills_read: false },
    }
    const openaiRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-6-luna' })
    const relayGptRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/gpt-5.4:nitro' })
    const relayClaudeRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'opencode', model: 'opencode/claude-opus-5-5' })
    const openaiRelayedClaudeRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'openai', model: 'claude-opus-5-5' })
    const deepseekRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-chat' })
    if (
      openaiRoute?.kind !== 'direct_model'
      || relayGptRoute?.kind !== 'direct_model'
      || relayClaudeRoute?.kind !== 'direct_model'
      || openaiRelayedClaudeRoute?.kind !== 'direct_model'
      || deepseekRoute?.kind !== 'direct_model'
    ) throw new Error('Expected direct routes')

    const openaiTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's1', metadata: {}, executionRoute: openaiRoute })).tools.map((t) => t.name)
    expect(openaiTools).toContain('apply_patch')
    expect(openaiTools).toContain('wait_for_tools')
    expect(openaiTools).not.toContain('query_lsp')

    const relayGptTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's1-relay-gpt', metadata: {}, executionRoute: relayGptRoute })).tools.map((t) => t.name)
    expect(relayGptTools).toContain('apply_patch')
    expect(relayGptTools).not.toContain('wait_for_tools')

    const relayClaudeTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's1-relay-claude', metadata: {}, executionRoute: relayClaudeRoute })).tools.map((t) => t.name)
    expect(relayClaudeTools).not.toContain('apply_patch')

    const openaiRelayedClaudeTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's1-openai-claude', metadata: {}, executionRoute: openaiRelayedClaudeRoute })).tools.map((t) => t.name)
    expect(openaiRelayedClaudeTools).not.toContain('apply_patch')

    const deepseekTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's2', metadata: {}, executionRoute: deepseekRoute })).tools.map((t) => t.name)
    expect(deepseekTools).not.toContain('apply_patch')
    expect(deepseekTools).not.toContain('wait_for_tools')
    expect(deepseekTools).not.toContain('query_lsp')

    sharedMocks.assembly = { ...sharedMocks.assembly, toolPreferences: { run_code: false, skills_list: false, skills_read: false, apply_patch: true } }
    const optedInTools = (await rebuildHbsHarnessCoreRequestPrefix({ sessionId: 's3', metadata: {}, executionRoute: deepseekRoute })).tools.map((t) => t.name)
    expect(optedInTools).toContain('apply_patch')
    expect(optedInTools).not.toContain('edit_notebook')
  })
})

describe('current configuration context preview', () => {
  const profile = { ...createEmptyAgentProfile(1), id: 'preview-profile' }
  const expectedTokens = (text: string) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4)
  const expectedJsonTokens = (content: string) => expectedTokens(JSON.stringify(JSON.parse(content)))
  const peekGoal = vi.fn()
  const subagentProfilesMock = vi.fn()

  function previewFixture(backendType = 'native_agent') {
    const assembly: SessionRuntimeAssemblyResult = {
      agentID: profile.id, permittedTools: ['file_read', 'run_command'],
      toolPreferences: { run_code: false }, mcpServerAssets: [], capabilityEntries: ['file_read', 'run_command'].map(createBuiltinCapability),
      systemPromptAppend: 'Persona original 🐈', runtimeContextPolicy: createDefaultRuntimeContextPolicy(),
      promptParts: { persona: 'Persona original 🐈', skills: { content: '', skillCount: 0 }, browserStatus: '' },
    }
    return {
      profile: { ...profile, backendType },
      assembly,
      workspacePath: null,
      inventoryErrors: [],
      inventory: { roots: { profileRoot: 'F:/profile', workspaceRoot: null }, assets: [], errors: [] } as AssetInventoryResult,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    sharedMocks.agentTasks = undefined
    sharedMocks.goalController = { peekCurrent: peekGoal }
    subagentProfilesMock.mockReturnValue({ profiles: [] })
    sharedMocks.subagentProfiles = (...args: unknown[]) => subagentProfilesMock(...args)
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(previewFixture())
  })

  afterEach(() => {
    sharedMocks.agentTasks = undefined
    sharedMocks.goalController = undefined
    sharedMocks.subagentProfiles = undefined
  })

  it.each([
    ['openai', 'gpt-6.3-astra', true, false], ['openai', 'gpt-6.3-astra', false, false],
    ['google', 'gemini-4-hydrogen', true, true], ['google', 'gemini-4-hydrogen', false, false],
    ['anthropic', 'claude-sonnet-5', false, false],
  ] as const)('projects assigned and supported media originals without charging for deferred tools (%s, %s, %s)', async (provider, model, available, googleFields) => {
    const configuration = previewFixture()
    configuration.profile.apiProvider = provider
    configuration.profile.model = model
    configuration.assembly.permittedTools = ['file_read', 'media_read', 'view_image']
    configuration.assembly.capabilityEntries = configuration.assembly.permittedTools.map(createBuiltinCapability)
    if (!available && provider !== 'anthropic') {
      configuration.assembly.toolPreferences = { [mediaReadImplementationKey(provider)]: false }
    }
    sharedMocks.resolvePreviewAssembly.mockResolvedValue({ ...configuration, workspacePath: 'F:/workspace', config: { providers: { [provider]: {} } } })
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    const direct = preview.tools.find((item) => item.name === 'media_read')
    expect(Boolean(direct)).toBe(available)
    if (direct) expect(Boolean(JSON.parse(direct.content).inputSchema.properties.fps)).toBe(googleFields)
    expect(preview.tools.some((tool) => tool.name === 'video_read' || tool.name === 'view_image')).toBe(false)
    expect(preview.deferredTools?.find((tool) => tool.name === 'view_image')).toBeDefined()
    expect(preview.stats.toolTokens).toBe(preview.tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0))
    expect(() => parseAgentContextPreview({ ...preview, deferredTools: [{ name: 1 }] })).toThrow()
  })

  it.each([
    ['openai', 'gpt-5'], ['google', 'gemini-2.5-pro'], ['anthropic', 'sonnet'],
  ])('counts original instructions and tool schemas with the Codex estimate for %s/%s', async (provider, model) => {
    const configuration = previewFixture()
    configuration.profile.apiProvider = provider
    configuration.profile.model = model
    const tuning = resolveModelTuning({ rules: [{ id: 'custom', modelMatchers: [model], customInstructions: 'Custom style.' }] }, { model })
    configuration.assembly.modelTuning = tuning
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.modelTuning).toMatchObject({ family: tuning.family, content: tuning.content, matchedRules: [{ id: 'custom', matcher: model }] })
    expect(preview.instructions.some(item => item.id === 'model-tuning')).toBe(false)
    expect(preview.stats.modelTuningTokens).toBe(expectedTokens(tuning.content))
    expect(() => parseAgentContextPreview({ ...preview, modelTuning: { ...preview.modelTuning, matchedRules: [{ id: 42 }] } })).toThrow('invalid_response')
    expect(() => parseAgentContextPreview({ ...preview, stats: { ...preview.stats, modelTuningTokens: -1 } })).toThrow('invalid_response')
    expect(sharedMocks.resolvePreviewAssembly).toHaveBeenCalledWith(profile.id, undefined)
    const narration = preview.instructions.find((section) => section.id === 'narration-guidance')?.content
    expect(narration).toContain('[HongBaoShu Narration Guidance]')
    expect(narration).toContain('call tools directly')
    expect(narration).toContain('genuine blocker')
    expect(narration).toContain('self-contained')
    expect(narration).not.toContain('state your initial approach')
    expect(narration).not.toContain('every 3-5 tool calls')
    expect(preview.instructions.find((section) => section.id === 'tool-guidance')?.content).toContain('[HongBaoShu Native Tool Guidance]')
    const command = preview.tools.find((tool) => tool.name === 'exec_command')
    expect(command).toBeDefined()
    const definition = JSON.parse(command!.content)
    expect(definition.name).toBe('exec_command')
    expect(definition.inputSchema.properties.cmd.type).toBe('string')
    expect(definition.description).toBe(command!.description)
    expect(preview.persona.content).toContain('Persona original 🐈')
    expect(preview.skills).toEqual({ content: '', estimatedTokens: 0, skillCount: 0 })
    expect(peekGoal).not.toHaveBeenCalled()
    expect(preview.stats.totalTokens).toBe(preview.instructions.reduce((total, section) => total + expectedTokens(section.content), 0)
      + expectedTokens(tuning.content) + expectedTokens(preview.persona.content) + preview.tools.reduce((total, tool) => total + expectedJsonTokens(tool.content), 0))
    expect(preview.stats.complete).toBe(false)
    expect(preview.omissions.join(' ')).toContain('权限')
  })

  it('shows the exact default skill catalog once and leaves skill instructions deferred', async () => {
    const configuration = previewFixture()
    const catalog = defaultSkillCatalog({
      roots: { profileRoot: 'F:/skills', workspaceRoot: null }, errors: [], assets: [{
        scope: 'profile', kind: 'skill', manifestPath: 'F:/skills/word/SKILL.md', asset: {
          id: 'word', kind: 'skill', schemaVersion: 1, version: '1', name: 'Word 文档', description: 'Write and edit Word documents',
          source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md', metadata: { body: 'DEFERRED_SKILL_BODY' },
        },
      }],
    })
    configuration.assembly.promptParts.skills = catalog
    configuration.assembly.promptParts.browserStatus = 'Current browser status'
    configuration.assembly.systemPromptAppend = ['Persona original 🐈', catalog.content, 'Current browser status'].join('\n\n')
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const originalDispatch = buildAgentPresetSystemPrompt(configuration.assembly.systemPromptAppend)
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.skills).toMatchObject({ content: catalog.content, mode: 'catalog', skillCount: 1, estimatedTokens: expectedTokens(catalog.content) })
    expect(preview.skills.entries?.[0]?.content).toBe(catalog.content.split('\n')[1]!.slice(1, -1))
    expect(preview.skills.entries?.[0]?.content).not.toContain('"read"')
    expect(preview.skills.entries?.[0]?.estimatedTokens).toBe(expectedTokens(catalog.content.split('\n')[1]!.slice(1, -1)))
    expect(preview.persona.content).toBe(buildAgentPresetSystemPrompt('Persona original 🐈'))
    expect(preview.instructions.find((entry) => entry.id === 'browser-status')?.content).toBe('Current browser status')
    expect(preview.persona.content).not.toContain('Available skills')
    expect(JSON.stringify(preview)).not.toContain('DEFERRED_SKILL_BODY')
    expect(preview.stats.skillTokens).toBe(expectedTokens(catalog.content))
    expect(preview.stats.personaTokens).toBe(expectedTokens(preview.persona.content))
    expect(preview.stats.totalTokens).toBe(preview.stats.runtimeTokens + preview.stats.personaTokens + preview.stats.skillTokens + preview.stats.toolTokens)
    expect(buildAgentPresetSystemPrompt(configuration.assembly.systemPromptAppend)).toBe(originalDispatch)
  })

  it('includes ABOUT_YOU_SETTINGS_POLICY only when primary chat admits update_settings', async () => {
    const { assembleRuntimeSystemPromptParts } = await import('../prompts/agent-runtime-prompt')
    const base = previewFixture().assembly
    expect(assembleRuntimeSystemPromptParts(base, {})['narration-guidance']).toContain('「关于你」只在用户明确要求时修改')
    expect(assembleRuntimeSystemPromptParts({ ...base, secretarySession: true }, {})['narration-guidance']).not.toContain('「关于你」')
    expect(assembleRuntimeSystemPromptParts({ ...base, extensionAgent: true }, {})['narration-guidance']).not.toContain('「关于你」')
    expect(assembleRuntimeSystemPromptParts(base, {}, undefined, undefined, { childTask: true })['narration-guidance']).not.toContain('「关于你」')
    expect(assembleRuntimeSystemPromptParts({ ...base, toolPreferences: { update_settings: false } }, {})['narration-guidance']).not.toContain('「关于你」')
    const toolsOff = {
      ...base,
      runtimeContextPolicy: {
        ...base.runtimeContextPolicy,
        sources: base.runtimeContextPolicy.sources.map((source) => (source.id === 'tools' ? { ...source, enabled: false } : source)),
      },
    }
    expect(assembleRuntimeSystemPromptParts(toolsOff, {})['narration-guidance']).not.toContain('「关于你」')
  })

  it('does not create a persona header for a catalog without persona content', async () => {
    const configuration = previewFixture()
    configuration.assembly.promptParts = { persona: '', skills: { content: 'Available skills: catalog only', skillCount: 2 }, browserStatus: '' }
    configuration.assembly.systemPromptAppend = configuration.assembly.promptParts.skills.content
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = await readAgentContextPreview({ profileId: profile.id })
    expect(preview.persona).toEqual({ content: '', estimatedTokens: 0, moduleCount: 0 })
    expect(preview.skills.skillCount).toBe(2)
    configuration.assembly.runtimeContextPolicy.sources.find((source) => source.id === 'skills')!.enabled = false
    const disabled = await readAgentContextPreview({ profileId: profile.id })
    expect(disabled.persona).toEqual({ content: '', estimatedTokens: 0, moduleCount: 0 })
    expect(disabled.skills).toEqual({ content: '', estimatedTokens: 0, skillCount: 0 })
    expect(disabled.stats.skillTokens).toBe(0)
    expect(disabled.stats.personaTokens).toBe(0)
  })

  it.each([
    { preset: true, skills: true }, { preset: true, skills: false },
    { preset: false, skills: true }, { preset: false, skills: false },
  ])('previews persona and skill sources independently (preset: $preset, skills: $skills)', async ({ preset, skills }) => {
    const configuration = previewFixture()
    const catalog = { content: 'Available skills: independent metadata', skillCount: 2 }
    configuration.assembly.promptParts.skills = catalog
    configuration.assembly.promptParts.browserStatus = 'Browser status'
    for (const source of configuration.assembly.runtimeContextPolicy.sources) {
      if (source.id === 'agent-preset') source.enabled = preset
      if (source.id === 'skills') source.enabled = skills
    }
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.persona.content).toBe(preset ? buildAgentPresetSystemPrompt('Persona original 🐈') : '')
    expect(preview.instructions.find((entry) => entry.id === 'browser-status')?.content).toBe('Browser status')
    expect(preview.skills).toEqual(skills ? { ...catalog, estimatedTokens: expectedTokens(catalog.content) } : { content: '', estimatedTokens: 0, skillCount: 0 })
    expect(preview.stats.totalTokens).toBe(preview.stats.runtimeTokens + preview.stats.personaTokens + preview.stats.skillTokens + preview.stats.toolTokens)
  })

  it('rebuilds changed tool selections while keeping the catalog independent of scripting', async () => {
    const configuration = previewFixture()
    configuration.assembly.toolPreferences = { run_code: true }
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = await readAgentContextPreview({ profileId: profile.id })
    expect(preview.tools.find((tool) => tool.name === 'run_tool_script')?.content).toContain('inputSchema')
    expect(preview.tools.find((tool) => tool.name === 'access_tool_catalog')?.description).toContain('publish_ui')
    configuration.assembly.toolPreferences = { run_code: false, run_command: false }
    const updated = await readAgentContextPreview({ profileId: profile.id })
    expect(updated.tools.some((tool) => tool.name === 'run_tool_script' || tool.name === 'exec_command')).toBe(false)
  })

  it.each([true, false])('attributes MCP and plugin sources once with run_tool_script=%s', async (runCode) => {
    const configuration = previewFixture()
    const mcp = {
      ...createBuiltinCapability('file_read'), id: 'mcp-selected/search', name: 'search', kind: 'mcp.tool' as const,
      sourceRef: { kind: 'mcp-server' as const, id: 'selected', name: 'Search server' }, inputSchema: { type: 'object', properties: {} },
    }
    configuration.assembly.capabilityEntries.push(mcp)
    configuration.assembly.selectedMcpServerIds = ['selected', 'offline']
    configuration.assembly.toolPreferences = { run_code: runCode }
    const metadata = { extensionId: 'plugin-instance', extensionName: 'Research', extensionPackageId: 'example.research' }
    configuration.inventory.assets.push(
      {
        kind: 'skill', scope: 'system', manifestPath: 'F:/plugin/SKILL.md', asset: {
          id: 'plugin-skill', kind: 'skill', schemaVersion: 1, version: '1', name: 'Research skill', description: 'Find references', source: 'local', scope: 'global', enabled: true, entry: 'SKILL.md', metadata: { ...metadata, body: 'DEFERRED_PLUGIN_BODY' },
        },
      },
      {
        kind: 'mcp-server', scope: 'system', manifestPath: 'F:/plugin/mcp.json', asset: {
          id: 'selected', kind: 'mcp-server', schemaVersion: 1, version: '1', name: 'Search server', source: 'local', scope: 'global', enabled: true, transport: 'stdio', command: 'example', metadata,
        },
      },
    )
    configuration.assembly.promptParts.skills = defaultSkillCatalog(configuration.inventory)
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.skills.entries).toHaveLength(1)
    expect(preview.skills.entries?.[0]).toMatchObject({ id: 'plugin-skill', name: 'Research skill', sourceName: 'Research' })
    const skillEntry = preview.skills.entries![0]!
    expect(preview.skills.content).toContain(skillEntry.content)
    expect(JSON.parse(skillEntry.content)).not.toHaveProperty('read')
    expect(skillEntry.estimatedTokens).toBe(expectedJsonTokens(skillEntry.content))
    expect(preview.sources.mcp).toEqual([
      { id: 'selected', name: 'Search server', status: 'ready', estimatedTokens: 0, tools: [{ name: 'search', exposure: 'deferred', estimatedTokens: 0 }] },
      { id: 'offline', name: 'offline', status: 'unavailable', estimatedTokens: 0, tools: [] },
    ])
    const skillEntryTokens = skillEntry.estimatedTokens
    expect(preview.sources.plugins).toEqual([{
      id: 'plugin-instance', name: 'Research', skills: ['Research skill'], mcpServerIds: ['selected'],
      estimatedTokens: skillEntryTokens,
      skillItems: [{ id: 'plugin-skill', name: 'Research skill', estimatedTokens: skillEntryTokens }],
      mcpItems: [{ id: 'selected', name: 'Search server', status: 'ready', directCount: 0, deferredCount: 1, estimatedTokens: 0 }],
    }])
    expect(preview.sources.subagents).toEqual({ status: 'unavailable', estimatedTokens: 0, entries: [] })
    expect(JSON.stringify(preview)).not.toContain('DEFERRED_PLUGIN_BODY')
    expect(preview.stats.totalTokens).toBe(preview.stats.runtimeTokens + preview.stats.personaTokens + preview.stats.skillTokens + preview.stats.toolTokens)
    expect(preview.tools.some((tool) => tool.name.startsWith('mcp_'))).toBe(false)
    configuration.assembly.toolPreferences = { ...configuration.assembly.toolPreferences, [mcpToolPreferenceKey('selected', 'search')]: false, spawn_agent: false }
    configuration.assembly.runtimeContextPolicy.sources.find((source) => source.id === 'skills')!.enabled = false
    const disabled = await readAgentContextPreview({ profileId: profile.id })
    expect(disabled.sources.mcp[0].tools).toEqual([])
    expect(disabled.sources.plugins[0].skills).toEqual([])
    expect(disabled.sources.subagents).toEqual({ status: 'disabled', estimatedTokens: 0, entries: [] })
    expect(disabled.stats.skillTokens).toBe(0)
  })

  it('reports unavailable MCP and external definitions without substituting native tools', async () => {
    const configuration = previewFixture('codex')
    configuration.assembly.selectedMcpServerIds = ['disconnected']
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = await readAgentContextPreview({ profileId: profile.id })
    expect(preview.tools).toEqual([])
    expect(preview.omissions.join(' ')).toContain('外部运行时')
    expect(preview.omissions.join(' ')).toContain('MCP')
    expect(preview.stats.toolTokens).toBe(0)
  })

  it.each([true, false])('counts only the initial declaration for image generation with scripts enabled=%s', async (runCodeEnabled) => {
    const configuration = previewFixture()
    const nonBrowserNames = HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES.filter((name) => name !== 'browser' && name !== 'present_browser')
    configuration.assembly.permittedTools = [...nonBrowserNames]
    configuration.assembly.capabilityEntries = nonBrowserNames.map(createBuiltinCapability)
    configuration.assembly.toolPreferences = { run_code: runCodeEnabled }
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)

    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.tools.some((tool) => tool.name === 'generate_image')).toBe(false)
    const entry = preview.tools.find((tool) => tool.name === 'access_tool_catalog')!
    expect(entry.description).toContain('generate_image (生成与编辑图片)')
    expect(entry.content).not.toContain('sourceImages')
    expect(entry.estimatedTokens).toBe(expectedJsonTokens(entry.content))
  })

  it('charges only a lookup notice when the catalog is deferred and validates timing fields', async () => {
    const configuration = previewFixture()
    configuration.inventory.assets.push({
      kind: 'skill', scope: 'system', manifestPath: 'F:/plugin/SKILL.md',
      asset: { kind: 'skill', id: 'deferred', name: 'Research', description: 'DEFERRED_DESCRIPTION',
        source: 'local', scope: 'global', schemaVersion: 1, version: '1', enabled: true, entry: 'SKILL.md',
        metadata: { extensionId: 'plugin-instance', body: 'DEFERRED_BODY' } },
    })
    configuration.assembly.promptParts.skills = defaultSkillCatalog(configuration.inventory, false, true)
    sharedMocks.resolvePreviewAssembly.mockResolvedValue({ ...configuration, skillTiming: { lookup: 2, manual: 3 } })
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    expect(preview.skills).toEqual({ mode: 'deferred', content: DEFERRED_SKILL_CATALOG_CONTENT,
      estimatedTokens: expectedTokens(DEFERRED_SKILL_CATALOG_CONTENT), skillCount: 0, lookupCount: 3, manualCount: 3 })
    expect(preview.sources.plugins).toEqual([])
    expect(JSON.stringify(preview)).not.toMatch(/DEFERRED_DESCRIPTION|DEFERRED_BODY/u)
    for (const patch of [{ mode: 'other' }, { lookupCount: -1 }, { manualCount: '3' }]) {
      expect(() => parseAgentContextPreview({ ...preview, skills: { ...preview.skills, ...patch } })).toThrow()
    }
  })

  it('shows only configured delegation roles and counts control plugin skills separately', async () => {
    const configuration = previewFixture()
    configuration.assembly.agentKind = 'coordinator'
    configuration.assembly.permittedTools = ['file_read', 'window_manage']
    configuration.assembly.capabilityEntries = ['file_read', 'window_manage'].map(createBuiltinCapability)
    configuration.inventory.assets.push({
      kind: 'skill', scope: 'system', manifestPath: 'F:/computer-use/SKILL.md',
      asset: {
        id: 'desktop-skill', kind: 'skill', schemaVersion: 1, version: '1', name: 'Desktop skill',
        description: 'Desktop automation workflow', source: 'official', scope: 'global', enabled: true, entry: 'SKILL.md',
        metadata: { extensionId: 'ext-computer-use', extensionName: '桌面控制', extensionPackageId: 'hbs.computer-use' },
      },
    })
    configuration.assembly.promptParts.skills = defaultSkillCatalog(configuration.inventory)
    sharedMocks.agentTasks = { list: () => [], documentForChild: () => undefined }
    subagentProfilesMock.mockReturnValue({
      profiles: [
        { id: 'coder', name: '执行者', role: '实现与验证', provider: 'openai', model: 'gpt-5', modelSource: 'subagent_profile', contextTurns: 0 },
      ],
    })
    sharedMocks.resolvePreviewAssembly.mockResolvedValue(configuration)
    const preview = parseAgentContextPreview(await readAgentContextPreview({ profileId: profile.id }))
    const dispatchTool = preview.tools.find((tool) => tool.name === 'dispatch_agent_task')
    expect(dispatchTool).toBeDefined()
    expect(dispatchTool?.description).toContain('Configured subagent roles')
    expect(dispatchTool?.description).toContain('coder (执行者): 实现与验证')
    expect(preview.sources.subagents?.status).toBe('ready')
    expect(preview.sources.subagents?.entries.map(item => item.id)).toEqual(['coder'])
    expect(dispatchTool?.description).not.toMatch(/desktop-operator|browser-operator/)
    const subagentTokens = preview.sources.subagents!.entries.reduce((total, entry) => total + expectedJsonTokens(entry.content), 0)
    expect(preview.sources.subagents?.estimatedTokens).toBe(subagentTokens)
    const desktopPlugin = preview.sources.plugins.find((item) => item.id === 'ext-computer-use')
    expect(desktopPlugin?.skills).toContain('Desktop skill')
    expect(preview.stats.totalTokens).toBe(
      preview.stats.runtimeTokens + preview.stats.personaTokens + preview.stats.skillTokens + preview.stats.toolTokens,
    )
    configuration.assembly.agentKind = 'implementer'
    const implementer = await readAgentContextPreview({ profileId: profile.id })
    expect(implementer.tools).toEqual(preview.tools)
    expect(implementer.sources.subagents?.entries).toHaveLength(1)
    expect(implementer.sources.subagents?.estimatedTokens).toBe(preview.sources.subagents?.estimatedTokens)
  })

  it('retains disabled instructions at zero active cost and inspects the actual isolated reviewer and compactor', async () => {
    const configuration = previewFixture()
    configuration.assembly.modelTuning = {
      family: null, builtinFamilyEnabled: false, matchedRules: [], traits: [],
      content: 'style', disabledPromptBlockIds: ['narration-guidance', 'model-tuning', 'tool-action-surface'],
    }
    configuration.assembly.compactionPrompt = {
      mode: 'plugin_managed', source: 'plugin-scene', title: 'Director',
      instruction: 'Retain scene facts.', promptModuleId: 'plugin-prompt:local:director',
    }
    configuration.assembly.scene = { extensionId: 'local', packageId: 'studio', extensionName: 'Studio', sessionProfileId: 'director', selectedMcpServerIds: [] }
    sharedMocks.resolvePreviewAssembly.mockResolvedValue({
      ...configuration,
      config: { newSessionPermissionMode: 'approve_for_me', permissionApprovalSettings: { schemaVersion: 1, reviewerModel: { providerId: 'audit', modelId: 'judge' } } },
    })
    const selection = { profileId: profile.id, extensionId: 'local', sessionProfileId: 'director' }
    const preview = parseAgentContextPreview(await readAgentContextPreview(selection))
    expect(sharedMocks.resolvePreviewAssembly).toHaveBeenCalledWith(profile.id, undefined, selection)
    expect(preview.instructions).toContainEqual(expect.objectContaining({ blockId: 'narration-guidance', toggleable: true, enabled: false, content: expect.any(String) }))
    expect(preview.instructions.some(item => item.id === 'model-tuning')).toBe(false)
    expect(preview.modelTuning).toMatchObject({ enabled: false, content: 'style' })
    expect(preview.stats.modelTuningTokens).toBe(0)
    expect(preview.stats.runtimeTokens).toBe(preview.instructions.filter((section) => section.enabled).reduce((sum, section) => sum + section.estimatedTokens, 0))
    expect(preview.auxiliary?.compaction).toMatchObject({ enabled: false, source: 'plugin-scene', promptModuleId: 'plugin-prompt:local:director', instruction: 'Retain scene facts.' })
    const reviewer = preview.auxiliary!.approvalReviewer
    const { HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT } = await import('../../tools/permissions/approval-reviewer-prompt')
    const { HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT } = await import('../../tools/permissions/approval-reviewer-host-authorization-overlay')
    expect(reviewer).toMatchObject({ permissionMode: 'approve_for_me', reviewerModelLabel: 'audit/judge' })
    const { buildApprovalReviewerReadOnlyToolDefinitions } = await import('../../tools/permissions/approval-reviewer-read-only-tool-definitions')
    expect(buildApprovalReviewerReadOnlyToolDefinitions({ allowedTools: reviewer.tools.map((tool) => tool.name) })).toEqual([])
    expect(reviewer.systemPrompt).toBe(HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT)
    expect(reviewer.hostOverlayPrompt).toBe(HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT)
    expect(reviewer.estimatedPromptTokens).toBe(estimateUtf8Tokens(HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT))
    expect(reviewer.estimatedToolTokens).toBe(reviewer.tools.reduce(
      (sum, tool) => sum + estimateUtf8Tokens(JSON.stringify(JSON.parse(tool.content))), 0,
    ))
    expect(reviewer.tools.map((tool) => tool.name).sort()).toEqual(['control_command', 'exec_command', 'read_review_evidence', 'view_image'])
    expect(reviewer.tools.every((tool) => JSON.parse(tool.content).inputSchema.type === 'object')).toBe(true)
    expect(preview.stats.totalTokens).toBe(preview.stats.runtimeTokens + preview.stats.personaTokens + preview.stats.toolTokens + preview.stats.skillTokens)
    expect(() => parseAgentContextPreview({ ...preview, auxiliary: { ...preview.auxiliary, approvalReviewer: { ...reviewer, permissionMode: 'other' } } })).toThrow('invalid_response')
  })

  it('rejects caller-supplied session state or malformed profile selectors before reading configuration', async () => {
    await expect(readAgentContextPreview({ profileId: profile.id, sessionId: 'other' })).rejects.toThrow('invalid_request')
    await expect(readAgentContextPreview({ profileId: '' })).rejects.toThrow('invalid_request')
    expect(sharedMocks.resolvePreviewAssembly).not.toHaveBeenCalled()
  })
})

describe('current session context and durable history', () => {
  const parent = path.resolve('.tmp/test-artifacts/runtime-context-ledger')

  beforeEach(() => {
    sharedMocks.ledgerTools = []
    sharedMocks.configOverride = { activeMode: 'api', providers: {} }
    sharedMocks.assembly = null
    sharedMocks.ledgerMirror = null
    sharedMocks.ledgerReadback = undefined
    fs.mkdirSync(parent, { recursive: true })
    sharedMocks.storageRoot = fs.mkdtempSync(path.join(parent, 'database-'))
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(sharedMocks.storageRoot) === parent) fs.rmSync(sharedMocks.storageRoot, { recursive: true, force: true })
    sharedMocks.storageRoot = ''
    sharedMocks.configOverride = undefined
    sharedMocks.assembly = null
    sharedMocks.ledgerMirror = null
    sharedMocks.ledgerReadback = undefined
    sharedMocks.ledgerTools = []
  })

  function seedHistory() {
    createSession({
      id: 'current', title: 'Current session', createdAt: 1, updatedAt: 1, metadata: {
        summary: 'Current session summary', taskDescription: 'Continue this session', status: 'active',
        sessionContextAiProjection: { version: 1, updatedAt: 1, summary: 'Current projected summary', notes: ['Current session note'] },
        preferredActiveView: 'memory', memoryLayerHint: 'core', memoryPromotedAt: '2026-08-01T00:00:00Z',
        unknownHistoricalField: { keep: ['unchanged'] },
      },
    })
    createSession({
      id: 'other', title: 'OTHER_SESSION_PRIVATE_TITLE', createdAt: 1, updatedAt: 2, metadata: {
        summary: 'OTHER_SESSION_PRIVATE_SUMMARY', memoryLayerHint: 'core',
      },
    })
    appendLegacySessionHistoryForTest('current', [
      {
        id: 'u1', sessionId: 'current', role: 'user',
        content: 'Current body', timestamp: 1, isComplete: true,
        attachments: JSON.stringify([{ type: 'file', name: 'source.txt', content: 'attachment original' }]),
        metadata: JSON.stringify({ originalReference: 'quoted original', annotation: 'user note' }),
      },
      { id: 'a1', sessionId: 'current', role: 'assistant', content: 'Current answer', timestamp: 2, isComplete: true },
    ])
    appendLegacySessionHistoryForTest('other', [{
      id: 'u2', sessionId: 'other', role: 'user',
      content: 'OTHER_SESSION_PRIVATE_BODY', timestamp: 3, isComplete: true,
    }])
  }

  function sourcePolicy(preset: boolean, skills: boolean): RuntimeContextPolicy {
    const policy = createDefaultRuntimeContextPolicy()
    policy.sources.find((source) => source.id === 'agent-preset')!.enabled = preset
    policy.sources.find((source) => source.id === 'skills')!.enabled = skills
    return policy
  }

  it('retains the populated skill catalog mirror through Main projection and strict Renderer decoding', () => {
    seedHistory()
    const personaSections = [
      { id: 'base', source: 'AgentProfile.systemPrompt', title: 'Base', category: 'persona-preset' as const, content: '### Base\nPersona original' },
      { id: 'module', source: 'builtin://module', title: 'Module', category: 'prompt-module' as const, content: '### Module\nModule original' },
      { id: 'hbs:user-profile', source: 'config://user-profile', title: 'User', category: 'user-profile' as const, content: '### User\nUser original' },
    ]
    const modelTuning = resolveModelTuning({ rules: [{ id: 'office-model', modelMatchers: ['office::gpt-5'], traits: { proactive_execution: true } }] }, { apiProvider: 'office', model: 'gpt-5' })
    const catalog = 'Available skills: CATALOG_METADATA_CANARY\n' + '技能目录'.repeat(30_000) + '\nCATALOG_END'
    const envelope = buildChatDispatchSystemPromptEnvelope({
      'agent-preset': buildAgentPresetSystemPrompt(personaSections.map((section) => section.content).join('\n\n')),
      'skills-catalog': catalog, 'narration-guidance': 'Narration', 'project-memory-guidance': 'Memory policy',
      'runtime-permissions': 'Permission text', 'tool-action-surface': 'Admitted tools', 'context-scope': 'Scope',
      'model-tuning': modelTuning.content,
    }, {
      personaSections, modelTuning,
      requestId: 'observed-request', sessionId: 'current', modelProfile: defaultModelPromptProfile({ model: 'gpt-5' }),
    })
    const hookSegments = projectExternalPromptSegments([{
      metadata: { promptHook: { id: 'hook', title: 'Before sampling', source: 'package' } },
      content: [{ type: 'text', text: 'Hook original' }],
    }], 'codex')
    const effectivePromptSegments = [...envelope.effectivePromptSegments, ...hookSegments]
    expect(envelope.mirrorSnapshot.promptEnvelopeSnapshot).toBeDefined()
    sharedMocks.ledgerMirror = envelope.mirrorSnapshot
    sharedMocks.ledgerReadback = { route: { backendType: 'native_agent', apiProvider: 'office', model: 'gpt-5' }, effectivePromptSegments }
    const expected = { sessionId: 'current', detailLevel: 'full' as const }
    const response = readMainRuntimeContextLedger(expected, {
      getSessionMetadata,
      resolveHostBoundWorkspaceBinding: () => undefined, resolveRuntimeContextLedger,
      resolveRuntimeCheckpointLedger: () => { throw new Error('not expected') },
    })
    const decoded = parseRuntimeContextLedgerResponse(response, expected)
    expect(decoded).toEqual(response)
    expect(decoded?.prompt.chatDispatchSystemPromptMirror).toMatchObject({
      compiledSystemPromptHash: envelope.mirrorSnapshot.compiledSystemPromptHash,
      compiledSystemPromptLength: envelope.systemPrompt.length,
      blockCount: envelope.mirrorSnapshot.blocks.length,
    })
    expect(decoded?.prompt.chatDispatchSystemPromptMirror?.blocks.find((block) => block.id === 'skills-catalog')).toMatchObject({
      source: 'defaultSkillCatalog', placement: 'capability-contract', present: true,
      effectiveMutability: 'turn', effectiveCacheAffinity: 'capability', stableCacheEligible: false,
      contentHash: envelope.mirrorSnapshot.blocks.find((block) => block.id === 'skills-catalog')?.contentHash,
      textLength: catalog.length,
    })
    expect(JSON.stringify(decoded?.prompt.chatDispatchSystemPromptMirror)).not.toContain('CATALOG_METADATA_CANARY')
    expect(decoded?.prompt.effectivePromptSegments).toEqual(effectivePromptSegments)
    expect(decoded?.prompt.effectivePromptSegments?.find((segment) => segment.id === 'skills-catalog')?.content).toBe(catalog)
    expect(decoded?.prompt.segmentBasis).toBe('sampled')
    expect(decoded?.stats.systemPromptTokens).toBe(effectivePromptSegments.reduce((sum, item) => sum + item.estimatedTokens, 0))
    expect(decoded?.prompt.chatDispatchSystemPromptMirror).not.toHaveProperty('promptEnvelopeSnapshot')
  })

  it.each(['summary', 'full'] as const)('inherits current profile sources with a compaction-only session override in %s detail', (detailLevel) => {
    const profile = { ...createEmptyAgentProfile(1), defaultForChat: true, runtimeContextPolicy: sourcePolicy(false, false) }
    sharedMocks.configOverride = { activeMode: 'api', providers: {}, runtimeContextPolicy: sourcePolicy(true, true), agentProfiles: [profile] }
    const metadata = {
      agentConfig: { ...profile, runtimeContextPolicy: sourcePolicy(true, true) },
      runtimeContextPolicyOverride: { compaction: { enabled: true, summaryPrompt: 'Compact concisely.' } },
    }
    createSession({ id: 'current', title: 'Partial override', createdAt: 1, updatedAt: 1, metadata })
    if (detailLevel === 'full') {
      sharedMocks.assembly = {
        agentID: profile.id, permittedTools: [], mcpServerAssets: [], capabilityEntries: [],
        promptParts: { persona: 'persona', browserStatus: '', skills: { content: 'catalog', skillCount: 1 } },
        runtimeContextPolicy: resolveSessionRuntimeContextPolicy(sharedMocks.configOverride, metadata),
      }
    }
    const beforeMetadata = getSessionMetadata('current')
    const beforeMessages = getMessages('current')
    const ledger = resolveRuntimeContextLedger({ sessionId: 'current', detailLevel })
    expect(ledger.contextPolicy.activeSources.map((source) => source.id)).not.toContain('agent-preset')
    expect(ledger.contextPolicy.activeSources.map((source) => source.id)).not.toContain('skills')
    expect(ledger.contextPolicy.compaction).toMatchObject({ enabled: true, summaryPrompt: 'Compact concisely.' })
    expect(ledger.stats.promptAppendTokens).toBe(0)
    expect(getSessionMetadata('current')).toEqual(beforeMetadata)
    expect(getMessages('current')).toEqual(beforeMessages)
  })

  it('uses current Host inheritance and explicit session sources independently of saved profile snapshots', () => {
    const profile = { ...createEmptyAgentProfile(1), defaultForChat: true, runtimeContextPolicy: null }
    sharedMocks.configOverride = { activeMode: 'api', providers: {}, runtimeContextPolicy: sourcePolicy(false, true), agentProfiles: [profile] }
    createSession({
      id: 'host', title: 'Host inheritance', createdAt: 1, updatedAt: 1,
      metadata: { agentConfig: { ...profile, runtimeContextPolicy: sourcePolicy(true, false) } },
    })
    createSession({
      id: 'override', title: 'Explicit session sources', createdAt: 1, updatedAt: 1,
      metadata: { agentConfig: profile, runtimeContextPolicyOverride: { sources: sourcePolicy(true, false).sources } },
    })
    const before = getDb().prepare('SELECT id, metadata FROM sessions ORDER BY id').all()
    const hostLedger = resolveRuntimeContextLedger({ sessionId: 'host', detailLevel: 'summary' })
    const overrideLedger = resolveRuntimeContextLedger({ sessionId: 'override', detailLevel: 'summary' })
    expect(hostLedger.contextPolicy.activeSources.map((source) => source.id)).not.toContain('agent-preset')
    expect(hostLedger.contextPolicy.activeSources.map((source) => source.id)).toContain('skills')
    expect(overrideLedger.contextPolicy.activeSources.map((source) => source.id)).toContain('agent-preset')
    expect(overrideLedger.contextPolicy.activeSources.map((source) => source.id)).not.toContain('skills')
    sharedMocks.configOverride.runtimeContextPolicy = sourcePolicy(true, false)
    expect(resolveRuntimeContextLedger({ sessionId: 'host' }).contextPolicy.activeSources.map((source) => source.id)).toContain('agent-preset')
    expect(getDb().prepare('SELECT id, metadata FROM sessions ORDER BY id').all()).toEqual(before)
  })

  it.each([
    { preset: true, skills: true }, { preset: true, skills: false },
    { preset: false, skills: true }, { preset: false, skills: false },
  ])('estimates current effective append for independent sources $preset/$skills', ({ preset, skills }) => {
    seedHistory()
    const policy = sourcePolicy(preset, skills)
    sharedMocks.assembly = {
      agentID: 'current-profile', permittedTools: [], mcpServerAssets: [], capabilityEntries: [],
      systemPromptAppend: 'stale combined append must not be used', runtimeContextPolicy: policy,
      promptParts: {
        persona: 'Current persona', browserStatus: 'Current browser status',
        skills: { content: 'Available skills: current catalog', skillCount: 1 },
      },
    }
    const ledger = resolveRuntimeContextLedger({ sessionId: 'current', detailLevel: 'full' })
    const effective = [preset ? 'Current persona' : '', skills ? 'Available skills: current catalog' : '', 'Current browser status'].filter(Boolean).join('\n\n')
    expect(ledger.stats.promptAppendTokens).toBe(estimateUtf8Tokens(effective))
    expect(ledger.contextPolicy.activeSources.map((source) => source.id).includes('agent-preset')).toBe(preset)
    expect(ledger.contextPolicy.activeSources.map((source) => source.id).includes('skills')).toBe(skills)
    expect(ledger.contextPolicy.activeSources.map((source) => source.id)).toContain('workflows')
  })

  it('uses the retained model tool set independently of current profile assembly and binds definition revisions', () => {
    seedHistory()
    sharedMocks.ledgerTools = ['dispatch_agent_task', 'run_tool_script', 'read_tool_result'].map((name) => ({ name, inputSchema: { type: 'object', properties: {} } }))
    const ledger = readMainRuntimeContextLedger({ sessionId: 'current', detailLevel: 'full' }, {
      getSessionMetadata,
      resolveHostBoundWorkspaceBinding: () => undefined, resolveRuntimeContextLedger, resolveRuntimeCheckpointLedger: () => { throw new Error('not expected') },
    })
    if (!('tools' in ledger)) throw new Error('Unexpected checkpoint ledger')
    expect(ledger.tools.requestSnapshot?.tools.map((tool) => tool.name)).toEqual(['dispatch_agent_task', 'run_tool_script', 'read_tool_result'])
    expect(ledger.tools.compiledSurface.visibleToolNames).toEqual([])
    expect(parseRuntimeContextLedgerResponse(ledger, { sessionId: 'current', detailLevel: 'full' })
      ?.tools.requestSnapshot?.providerDeclaration?.tools).toEqual([{ name: 'video_read', type: 'video_read', logicalName: 'media_read' }, { name: 'clock' }])
    const tool = ledger.tools.requestSnapshot!.tools[1]
    expect(readRuntimeContextOriginal({ kind: 'tool-definition', sessionId: 'current', name: tool.name, expectedRevision: tool.revision }).content).toContain('run_tool_script')
    sharedMocks.ledgerTools[1].inputSchema = { type: 'object', properties: { changed: { type: 'string' } } }
    expect(() => readRuntimeContextOriginal({ kind: 'tool-definition', sessionId: 'current', name: tool.name, expectedRevision: tool.revision })).toThrow('读取期间已变化')
  })

  it('reads the real Main ledger without projecting other sessions or changing stored history', async () => {
    seedHistory()
    const beforeMetadata = getDb().prepare('SELECT id, metadata FROM sessions ORDER BY id').all()
    const beforeMessages = getMessages('current')
    const result = readMainRuntimeContextLedger({ sessionId: 'current', detailLevel: 'full' }, {
      getSessionMetadata,
      resolveHostBoundWorkspaceBinding: () => undefined,
      resolveRuntimeContextLedger,
      resolveRuntimeCheckpointLedger: () => { throw new Error('unexpected checkpoint request') },
    })
    expect(result).toMatchObject({ session: { id: 'current', messageCount: 2 }, stats: { historyMessages: 2 }, plan: { includedInContextScope: false } })
    expect(result).not.toHaveProperty('memory')
    expect(JSON.stringify(result)).not.toContain('Current projected summary')
    expect(JSON.stringify(result)).not.toContain('Current session note')
    expect(JSON.stringify(result)).not.toContain('OTHER_SESSION_PRIVATE')
    expect(getDb().prepare('SELECT id, metadata FROM sessions ORDER BY id').all()).toEqual(beforeMetadata)

    await closeDatabase()
    expect(getDb().prepare('SELECT id, metadata FROM sessions ORDER BY id').all()).toEqual(beforeMetadata)
    expect(getMessages('current')).toEqual(beforeMessages)
    expect(getMessages('other')[0]?.content).toBe('OTHER_SESSION_PRIVATE_BODY')
  })

  it('skips project-memory snapshot deserialization on summary ledger reads', () => {
    seedHistory()
    const summaryLedger = resolveRuntimeContextLedger({ sessionId: 'current', detailLevel: 'summary' })
    expect(summaryLedger.detailLevel).toBe('summary')
    expect(summaryLedger.projectMemory).toBeNull()
  })

  it('estimates UTF-8 history tokens only for provider-visible conversation roles', () => {
    expect(estimateRuntimeContextLedgerHistoryTokens([
      { role: 'user', content: '汉'.repeat(4_000) },
    ])).toBe(3_000)
    expect(estimateRuntimeContextLedgerHistoryTokens([
      { role: 'system', content: '汉'.repeat(100) },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ])).toBeGreaterThan(0)
  })
})
