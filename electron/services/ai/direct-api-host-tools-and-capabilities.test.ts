// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hostToolsMocks = vi.hoisted(() => ({
  executorActive: false,
  executeCapability: vi.fn(),
  issueBaselineGrant: vi.fn(),
  brokerActive: false,
  persistedMetadata: new Map<string, Record<string, unknown>>(),
  patchMainSessionMetadataFields: vi.fn(),
}))

vi.mock('../harness/runtime-control/runtime-capability-executor', async importOriginal => {
  const actual = await importOriginal<typeof import('../harness/runtime-control/runtime-capability-executor')>()
  return {
    ...actual,
    executeCapability: (...args: Parameters<typeof actual.executeCapability>) => (
      hostToolsMocks.executorActive
        ? hostToolsMocks.executeCapability(...args)
        : actual.executeCapability(...args)
    ),
  }
})

vi.mock('../tools/permissions/baseline-tool-execution-grant', async importOriginal => {
  const actual = await importOriginal<typeof import('../tools/permissions/baseline-tool-execution-grant')>()
  return {
    ...actual,
    issueHbsBaselineToolExecutionGrant: (...args: Parameters<typeof actual.issueHbsBaselineToolExecutionGrant>) => (
      hostToolsMocks.executorActive
        ? hostToolsMocks.issueBaselineGrant(...args)
        : actual.issueHbsBaselineToolExecutionGrant(...args)
    ),
  }
})

vi.mock('../persistence/database/app-database', async importOriginal => {
  const actual = await importOriginal<typeof import('../persistence/database/app-database')>()
  return {
    ...actual,
    getSessionMetadata: vi.fn((sessionId: string) => (
      hostToolsMocks.brokerActive
        ? (hostToolsMocks.persistedMetadata.get(sessionId) ?? null)
        : actual.getSessionMetadata(sessionId)
    )),
    patchMainSessionMetadataFields: vi.fn((sessionId: string, patch: { set?: Record<string, unknown>; remove?: string[] }) => {
      if (!hostToolsMocks.brokerActive) return actual.patchMainSessionMetadataFields(sessionId, patch)
      hostToolsMocks.patchMainSessionMetadataFields(sessionId, patch)
      const metadata = { ...(hostToolsMocks.persistedMetadata.get(sessionId) ?? {}) }
      Object.assign(metadata, patch.set ?? {})
      for (const key of patch.remove ?? []) delete metadata[key]
      hostToolsMocks.persistedMetadata.set(sessionId, metadata)
    }),
    updateSessionMeta: vi.fn((sessionId: string, input: { metadata?: Record<string, unknown> }) => {
      if (!hostToolsMocks.brokerActive) return actual.updateSessionMeta(sessionId, input)
      hostToolsMocks.persistedMetadata.set(sessionId, input.metadata ?? {})
    }),
  }
})

vi.mock('../providers/capabilities/capability-policy', async importOriginal => {
  const actual = await importOriginal<typeof import('../providers/capabilities/capability-policy')>()
  return {
    ...actual,
    getAvailableCapabilityTools: (...args: Parameters<typeof actual.getAvailableCapabilityTools>) => (
      hostToolsMocks.brokerActive ? ['read_file', 'run_command'] : actual.getAvailableCapabilityTools(...args)
    ),
    resolveInitialActiveTools: (input: Parameters<typeof actual.resolveInitialActiveTools>[0]) => (
      hostToolsMocks.brokerActive
        ? (input.allowedTools ?? ['read_file']).filter(name => name === 'read_file' || name === 'run_command')
        : actual.resolveInitialActiveTools(input)
    ),
  }
})

import type { HarnessExternalContext, HarnessToolDefinition } from '@hongbaoshu/harness-core'
import { createShellCommandJsonSchema, createShellCommandModelDescription } from '@shared/commands/shellCommandContract'
import { MCP_REISSUED_CALL_MESSAGE } from '@shared/extensions/mcp'
import type { ContextWindowCapabilityIdentity } from '@shared/providers/modelCapabilities'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { createPrecommittedProviderAssistantMessageID } from '@shared/providers/providerToolInvocationSource'
import { readToolCallProjectMemory } from '@shared/runtime/readback/toolCallDisplay'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeCapabilityExecutionRequest, RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { TODO_WRITE_TOOL_NAME } from '@shared/runtime/runtimeTodoContracts'
import {
  getCanonicalToolRegistryEntry,
  getCanonicalToolRegistryEntryByWireName,
  resolveCanonicalToolWireName,
} from '@shared/tools/canonicalToolRegistry'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { formatToolDisplayName } from '@shared/tools/toolUserPresentation'
import { PROJECT_MEMORY_RELATIVE_PATH } from '@shared/workspace/projectMemory'

import { projectHbsHarnessWorkspaceToolDefinitions } from '../harness/tool-bindings/workspace-runtime-tools'
import { digestCanonicalRuntimeJson } from '../harness/runtime-control/canonical-runtime-json'
import type { MainHostDurableExecutionObserver } from '../harness/runtime-control/main-host-durable-execution-observer'
import { projectRuntimeHarnessToolResult } from '../harness/runtime-control/runtime-capability-harness-adapter'
import type { ProviderImageSidecar } from '../providers/assets/provider-image-sidecar'
import {
  installDirectApiHostToolRuntimePort,
  type DirectApiHostToolRuntimePort,
} from '../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import { SESSION_CAPABILITY_BROKER_KEY, getCapabilityBroker } from './capability-broker'
import {
  NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT,
  buildDirectApiToolLoopGuidance,
  buildNativeInvalidArgumentsGuidance,
  projectDirectApiProviderToolNamesForPrompt,
} from './direct-api-host-tool-guidance'
import { projectRuntimeCapabilityExecutionForModel } from './direct-api-host-tools/runtime-capability-model-projection'
import { projectProviderRuntimeCapabilityReference } from './provider-runtime-capability-reference'
import { RuntimeCapabilityExecutionReceiptRegistry } from './runtime-capability-execution-receipt'
import { createProviderManagerHostRuntimeCapabilityExecutor } from './test-support/provider-manager-host-runtime-capability-executor'
import type { ChatParams } from './types'

describe('Direct API host tool guidance and exec_command wire', () => {
  function runCommandCapability(): RuntimeCapabilityEntry {
    return {
      id: 'builtin.run_command.wire-test',
      kind: 'builtin.tool',
      name: 'run_command',
      description: 'Execute one command through the Host runtime.',
      actionKind: 'command',
      sourceRef: { kind: 'builtin', id: 'builtin.run_command.wire-test', name: 'run_command' },
      enabled: true,
      mounted: true,
      risk: 'high',
      trust: 'builtin',
      workspaceScoped: true,
      labels: ['host-canonical'],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }
  }

  it('omits guidance for text-only requests and retains progress or surface diagnostic guidance as appropriate', () => {
    expect(buildDirectApiToolLoopGuidance({ messages: [], turnIntent: 'generic_chat', allowedTools: [] })).toBe('')
    expect(buildDirectApiToolLoopGuidance({ messages: [], allowedTools: [] })).toBe('')
    expect(buildDirectApiToolLoopGuidance({ messages: [], turnIntent: 'generic_chat' })).toBe('')

    const coreTools = buildDirectApiToolLoopGuidance(
      { messages: [], turnIntent: 'generic_chat', allowedTools: ['run_tool_script'] },
      { exposedRuntimeToolNames: [] },
    )
    expect(coreTools).toContain('[HBS Tool Progress Guidance]')
    expect(coreTools).toContain('run_tool_script for deterministic pagination')
    expect(coreTools).not.toContain('Invalid-input tests')
    expect(coreTools).not.toContain('Run Command Guidance')

    const nonScriptTools = buildDirectApiToolLoopGuidance(
      { messages: [], turnIntent: 'generic_chat', allowedTools: ['web_fetch'] },
      { exposedRuntimeToolNames: [] },
    )
    expect(nonScriptTools).toContain('[HBS Tool Progress Guidance]')
    expect(nonScriptTools).not.toContain('run_tool_script')
    expect(nonScriptTools).not.toContain('Invalid-input tests')

    const diagnostic = buildDirectApiToolLoopGuidance({ messages: [], turnIntent: 'tool_surface_diagnostic', allowedTools: [] })
    expect(diagnostic).toContain('[HongBaoShu Tool Surface Diagnostic]')
    expect(diagnostic).not.toContain('[HBS Tool Progress Guidance]')
  })

  it('exposes caller-owned tool budgets only when configured and filters retired collaboration tools', () => {
    const defaultGuidance = buildDirectApiToolLoopGuidance(undefined, { exposedRuntimeToolNames: ['file_read'] })
    expect(defaultGuidance).not.toContain('Tool loop budget:')
    expect(defaultGuidance).not.toContain('32 model turns')
    expect(defaultGuidance).not.toContain('64 actual tool executions')

    const budgeted = buildDirectApiToolLoopGuidance(undefined, {
      modelTurnLimit: 7,
      executionLimit: 11,
      exposedRuntimeToolNames: ['file_read'],
    })
    expect(budgeted).toContain('Tool loop budget: at most 7 model turns and 11 actual tool executions for this response.')

    const stale = buildDirectApiToolLoopGuidance(undefined, {
      exposedRuntimeToolNames: ['dispatch_agent_task', 'send_message', 'followup_task', 'inspect_agent_tasks', 'interrupt_agent', 'list_agents'],
    })
    expect(stale).not.toContain('Codex Agent Guidance')
    expect(stale).not.toContain('dispatch_agent_task')
    expect(stale).not.toContain('send_message')
    expect(stale).not.toContain('followup_task')
  })

  it('guides material choices through the question card only when directly exposed', () => {
    const ask = 'ask_user_question'
    const heading = '[HongBaoShu Ask User Question Guidance]'
    for (const turnIntent of ['generic_chat', 'ask_user_question', undefined] as const) {
      const params = { messages: [], turnIntent, allowedTools: [ask] }
      const guidance = buildDirectApiToolLoopGuidance(params, { exposedRuntimeToolNames: [ask] })
      expect(guidance.split(heading)).toHaveLength(2)
      expect(guidance).toContain('use ask_user_question')
      expect(guidance).toContain('minor reversible')
      expect(guidance).toContain('approval')
      expect(buildDirectApiToolLoopGuidance(params, { exposedRuntimeToolNames: [] })).not.toContain(heading)
    }
    expect(buildDirectApiToolLoopGuidance(
      { messages: [], turnIntent: 'tool_surface_diagnostic' }, { exposedRuntimeToolNames: [ask] },
    )).not.toContain(heading)
  })

  it('adds selective on-demand todo guidance only when todo_write is exposed and enforces evidence persistence', () => {
    const withTodo = buildDirectApiToolLoopGuidance(
      { messages: [{ role: 'user', content: 'Investigate and fix the issue.' }], turnIntent: 'generic_chat' },
      { exposedRuntimeToolNames: [TODO_WRITE_TOOL_NAME] },
    )
    expect(withTodo).toContain('[HongBaoShu Todo Guidance]')
    expect(withTodo).toContain('genuinely complex, multi-phase, ambiguous, or long-horizon work')
    expect(withTodo).toContain('Skip it for straightforward tasks')
    expect(withTodo).toContain('Keep at most one item in_progress at a time')
    expect(withTodo).toContain('mark them completed together in one update')
    expect(withTodo).toContain('Only mark an item completed when it is fully accomplished')
    expect(withTodo).not.toContain('three or more distinct steps')
    expect(withTodo).not.toContain('do not batch status updates')

    expect(buildDirectApiToolLoopGuidance(undefined, { exposedRuntimeToolNames: ['file_read'] }))
      .not.toContain('[HongBaoShu Todo Guidance]')

    const runCmd = buildDirectApiToolLoopGuidance(undefined, { exposedRuntimeToolNames: ['run_command'] })
    expect(runCmd).not.toContain('Use the smallest useful set of tools')
    expect(runCmd).toContain('Do not claim observations or completion without returned tool evidence')
    expect(runCmd).toContain('Continue until the user request is fully handled')
    expect(runCmd).not.toContain('read/search/list tools')
    expect(runCmd).not.toContain('path returned by glob or grep')
  })

  it('advertises PowerShell command guidance, probe neutrality, and Main-resolved PowerShell 7+ edition', () => {
    const defaultShell = buildDirectApiToolLoopGuidance(
      { messages: [{ role: 'user', content: 'Run the verification command.' }], turnIntent: 'verification_run' },
      { exposedRuntimeToolNames: ['run_command'] },
    )
    expect(defaultShell).toContain('For exec_command requests, call exec_command directly with an exact cmd')
    expect(defaultShell).toContain('the Host selects PowerShell 7+')
    expect(defaultShell).toContain('preferring the bundled runtime')
    expect(defaultShell).toContain('cmd field is the selected shell script body')
    expect(defaultShell).toContain('Do not wrap ordinary commands in powershell -Command')
    expect(defaultShell).toContain('Prefer the workdir field over Set-Location or cd')
    for (const absent of ['run_in_background', 'timeout', 'five-field schema', 'Host execution is unavailable', 'Host execution is disabled', 'cmd.exe-compatible command transport', 'evidenceRef', 'logPath']) {
      expect(defaultShell).not.toContain(absent)
    }

    const probe = buildDirectApiToolLoopGuidance(
      { messages: [{ role: 'user', content: 'Probe the Runtime gate.' }], turnIntent: 'command_gate_probe' },
      { exposedRuntimeToolNames: ['run_command'] },
    )
    expect(probe).toContain('report the status returned by the Host')
    expect(probe).toContain('Do not assume either success or unavailability in advance')
    expect(probe).not.toContain('use the returned unavailable status')

    const pwsh = buildDirectApiToolLoopGuidance(
      {
        messages: [{ role: 'user', content: 'Run the verification command.' }],
        turnIntent: 'verification_run',
        hostShellCommandTransportProfile: { executable: 'pwsh' },
      },
      { exposedRuntimeToolNames: ['run_command'] },
    )
    expect(pwsh).toContain('Host selected PowerShell 7+ (pwsh.exe)')
    expect(pwsh).toContain('pipeline chain operators && and || are available')
    expect(pwsh).not.toContain('unless the request identifies pwsh.exe')
  })

  it('keeps structured workspace mutation on Main-owned tools, forbids shell fallback, and repairs invalid args', () => {
    const mutation = buildDirectApiToolLoopGuidance(
      { messages: [{ role: 'user', content: 'Clean up and reorganize these workspace files.' }], turnIntent: 'generic_chat' },
      { exposedRuntimeToolNames: ['file_write', 'file_edit', 'file_move', 'file_rename', 'file_delete', 'run_command'] },
    )
    expect(mutation).toContain('[HongBaoShu File Tool Guidance]')
    expect(mutation).toContain('write, edit, move, trash_files')
    expect(mutation).toContain('exposure does not grant authority')
    expect(mutation).not.toContain('For rename,')
    expect(mutation).toContain('current schemas for arguments and observation requirements')
    expect(mutation).toContain('already byte-verified on disk by the Host (verified: true)')
    expect(mutation).toContain('do not re-read modified files afterward solely to confirm the write landed')
    expect(mutation).toContain('remove temporary build, compilation, and probe artifacts')
    expect(mutation).toContain('never substitute exec_command, PowerShell, cmd, or another shell command when a structured workspace tool is blocked')
    expect(mutation).toContain('report the tool-surface or authority mismatch')

    const writeOnly = buildDirectApiToolLoopGuidance(
      { messages: [], turnIntent: 'generic_chat' }, { exposedRuntimeToolNames: ['write'] },
    )
    expect(writeOnly).toContain('Structured workspace mutation tools: write')
    expect(writeOnly).not.toMatch(/apply_patch|exec_command/u)
    expect(writeOnly).toContain('report the tool-surface or authority mismatch')

    const noFileTools = buildDirectApiToolLoopGuidance(
      { messages: [{ role: 'user', content: 'Delete the temporary file.' }], turnIntent: 'file_edit_modify' },
      { exposedRuntimeToolNames: ['run_command'] },
    )
    expect(noFileTools).toContain('No structured workspace mutation tool is visible')
    expect(noFileTools).toContain('Never substitute exec_command')
    expect(noFileTools).toContain('report the tool-surface or authority mismatch')

    const trashRepair = buildNativeInvalidArgumentsGuidance('trash_files')
    expect(trashRepair).toContain('pass paths: [path]')
    expect(trashRepair).toContain('structured recycle-bin tool')
    expect(trashRepair).toContain('do not use shell deletion')

    const writeRepair = buildNativeInvalidArgumentsGuidance('write')
    expect(writeRepair).toContain('source_attachment')
    expect(writeRepair).toContain('create_only')

    const editRepair = buildNativeInvalidArgumentsGuidance('edit')
    expect(editRepair).toContain('edits[]')
    expect(editRepair).not.toContain('patch')
    expect(editRepair).not.toContain('notebook')
  })

  it('keeps run_command/task_output wire alignment, display identities, and shell schema projection consistent', () => {
    for (const [logicalName, wireName] of [['run_command', 'exec_command'], ['task_output', 'control_command']] as const) {
      expect(formatToolDisplayName(logicalName)).toBe(wireName)
      expect(getCanonicalToolRegistryEntry(logicalName)?.wireName).toBe(wireName)
      expect(formatToolDisplayName(wireName)).toBe(wireName)
    }
    expect(formatToolDisplayName('file_read')).toBe('read')
    for (const name of ['mcp__calendar__search_events', 'provider.custom-tool']) {
      expect(formatToolDisplayName(name)).toBe(name)
    }

    const params: ChatParams = {
      messages: [{ role: 'user', content: 'Run a command.' }],
      allowedTools: ['run_command'],
      capabilityEntries: [runCommandCapability()],
      turnIntent: 'command_execute',
    }
    const toolDefinitions = projectHbsHarnessWorkspaceToolDefinitions(['run_command'])

    expect(getCanonicalToolRegistryEntry('run_command')).toMatchObject({ logicalName: 'run_command', wireName: 'exec_command' })
    expect(getCanonicalToolRegistryEntryByWireName('exec_command')?.logicalName).toBe('run_command')
    expect(getCanonicalToolRegistryEntryByWireName('bash')).toBeUndefined()
    expect(resolveCanonicalToolWireName('run_command')).toBe('exec_command')
    expect(resolveCanonicalToolWireName('exec_command')).toBe('exec_command')
    expect(toolDefinitions.map(tool => tool.name)).toContain('exec_command')
    expect(toolDefinitions.map(tool => tool.name)).not.toContain('bash')
    expect(toolDefinitions.map(tool => tool.name)).not.toContain('run_command')
    expect(projectDirectApiProviderToolNamesForPrompt(params)).toContain('exec_command')
    expect(NATIVE_RUNTIME_TOOL_NAMES_FOR_PROMPT.runCommand).toBe('exec_command')
    expect(buildDirectApiToolLoopGuidance(params, { exposedRuntimeToolNames: ['exec_command'] }))
      .toContain('For exec_command requests, call exec_command directly')

    const schema = createShellCommandJsonSchema({ executable: 'pwsh' })
    expect(createShellCommandModelDescription({ executable: 'pwsh' })).toContain('Host selected PowerShell 7+ (pwsh.exe)')
    expect((schema as { properties?: { command?: { description?: string } } }).properties?.command?.description)
      .toContain('PowerShell 7+ (pwsh.exe)')
  })

  it('accepts absent and valid runtime capability references but rejects malformed-present values', () => {
    const reference = createProviderToolCallReference({
      protocol: 'openai-compatible',
      transcriptKey: `sha256:${'d'.repeat(64)}`,
      turnSequence: 1,
      toolCallId: 'call-runtime',
    })
    expect(projectProviderRuntimeCapabilityReference({})).toEqual({ accepted: true })
    expect(projectProviderRuntimeCapabilityReference({ providerToolCallRef: reference }))
      .toEqual({ accepted: true, providerToolCallRef: reference })
    expect(projectProviderRuntimeCapabilityReference({ providerToolCallRef: undefined })).toEqual({ accepted: false })
    expect(projectProviderRuntimeCapabilityReference({ providerToolCallRef: { schemaVersion: 1 } })).toEqual({ accepted: false })
  })
})

describe('runtime capability model projection primitive', () => {
  function installProjectionPort(
    projectHarnessResult: DirectApiHostToolRuntimePort['projectRuntimeHarnessToolResult'] = result =>
      projectRuntimeHarnessToolResult(result),
  ): void {
    installDirectApiHostToolRuntimePort({
      resolveCurrentRevision: () => ({ state: 'not_applicable' }),
      shouldIgnorePreviousObservationFailure: () => false,
      projectRuntimeHarnessToolResult: projectHarnessResult,
      runtimeCapabilityRecoveryGuardPolicy: () => ({ action: 'reobserve', repeatPolicy: 'idempotent_read' }),
      projectRuntimeCommandOutputPreview: input => ({
        maxOutputPreviewBytes: input.maxOutputPreviewBytes,
        outputPreviewBytes: 0,
        outputPreviewTruncated: false,
      }),
    })
  }

  function fileReadExecution(): Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }> {
    const capability = createBuiltinCapability('file_read')
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const content = Array.from({ length: 700 }, () => 'x'.repeat(100)).join('\n')
    return {
      request: {
        capability,
        args: { path: 'notes.txt' },
        sessionId: 'session-1',
        backendType: 'native_agent',
        workspacePath: 'D:\\workspace',
        emitTrace: true,
        timeoutMs: 15_000,
      },
      result: {
        ok: true,
        status: 'completed',
        capabilityId: capability.id,
        capabilityName: capability.name,
        startedAt: '2026-08-29T00:00:00.000Z',
        completedAt: '2026-08-29T00:00:00.010Z',
        durationMs: 10,
        output: {
          ok: true,
          toolName: capability.name,
          data: {
            content,
            path: 'D:\\workspace\\notes.txt',
            workspacePath: 'D:\\workspace',
            auditEvents: [{ reason: 'host-private-audit' }],
            circular,
          },
        },
        dispatch: {
          target: 'runtime-host',
          handler: 'main-owned-workspace-filesystem-authority',
          command: capability.name,
          workspacePath: 'D:\\workspace',
        },
        auditEvents: [],
      },
    }
  }

  beforeEach(() => {
    installProjectionPort()
  })

  it('marks verified project-memory operations only in the retained UI channel and rejects untrusted/missing reads', () => {
    const base = fileReadExecution()
    const readProj = projectRuntimeCapabilityExecutionForModel({
      execution: {
        ...base,
        result: {
          ...base.result,
          output: { ok: true, toolName: 'file_read', data: { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'Project convention', sourceVersion: 'sha256:memory-source' } },
        },
      },
      toolCallId: 'memory-read',
      revisionRef: null,
      runtimeCapability: base.request.capability,
    })
    expect(readToolCallProjectMemory(readProj.displayJson)).toEqual({
      workspacePath: base.request.workspacePath,
      relativePath: PROJECT_MEMORY_RELATIVE_PATH,
      operation: 'read',
      sourceVersion: 'sha256:memory-source',
    })
    expect(JSON.stringify(readProj.resultForModel)).not.toContain('projectMemory')

    for (const target of ['MEMORY.md', '../other/.hongbaoshu/memory/MEMORY.md', '.hongbaoshu/memory/MEMORY.md.bak']) {
      const proj = projectRuntimeCapabilityExecutionForModel({
        execution: {
          ...base,
          result: { ...base.result, output: { ok: true, toolName: 'file_read', data: { path: target, content: 'Not this project memory', projectMemory: { operation: 'read' } } } },
        },
        toolCallId: 'ordinary-read',
        revisionRef: null,
        runtimeCapability: base.request.capability,
      })
      expect(readToolCallProjectMemory(proj.displayJson)).toBeUndefined()
    }

    for (const [name, result, operation] of [
      ['file_write', { created: true, verified: true }, 'create'],
      ['file_edit', { created: false, verified: true }, 'update'],
      ['file_delete', { deleted: true }, 'delete'],
    ] as const) {
      const capability = createBuiltinCapability(name)
      const proj = projectRuntimeCapabilityExecutionForModel({
        execution: {
          request: { ...base.request, capability },
          result: { ...base.result, capabilityId: capability.id, capabilityName: name, output: { ok: true, toolName: name, data: { path: PROJECT_MEMORY_RELATIVE_PATH, ...result } } },
        },
        toolCallId: 'memory-change',
        revisionRef: null,
        runtimeCapability: capability,
      })
      expect(readToolCallProjectMemory(proj.displayJson)?.operation).toBe(operation)
    }

    for (const [handler, name] of [['host-mcp-tool-call', 'file_read'], ['main-owned-workspace-filesystem-authority', 'file_write']] as const) {
      const capability = createBuiltinCapability(name)
      const proj = projectRuntimeCapabilityExecutionForModel({
        execution: {
          request: { ...base.request, capability },
          result: {
            ...base.result,
            capabilityId: capability.id,
            capabilityName: name,
            dispatch: { ...base.result.dispatch!, handler },
            output: { ok: true, toolName: name, data: { path: PROJECT_MEMORY_RELATIVE_PATH, content: 'text', created: true } },
          },
        },
        toolCallId: 'untrusted-memory',
        revisionRef: null,
        runtimeCapability: capability,
      })
      expect(readToolCallProjectMemory(proj.displayJson)).toBeUndefined()
    }

    const missing = projectRuntimeCapabilityExecutionForModel({
      execution: {
        ...base,
        request: { ...base.request, args: { path: PROJECT_MEMORY_RELATIVE_PATH, allowMissing: true } },
        result: { ...base.result, output: { ok: true, toolName: 'file_read', data: { path: PROJECT_MEMORY_RELATIVE_PATH, missing: true, content: '' } } },
      },
      toolCallId: 'missing-memory',
      revisionRef: null,
      runtimeCapability: base.request.capability,
    })
    expect(readToolCallProjectMemory(missing.displayJson)).toBeUndefined()
  })

  it('strips host-private fields, separates identical search identities, preserves MCP reissue warnings, and propagates errors', () => {
    const execution = fileReadExecution()
    const fileProj = projectRuntimeCapabilityExecutionForModel({
      execution,
      toolCallId: 'call-1',
      revisionRef: null,
      runtimeCapability: execution.request.capability,
    })
    const modelJson = JSON.stringify(fileProj.resultForModel)
    expect(modelJson).not.toContain('"contentTruncated":true')
    expect(modelJson).not.toContain('"circular"')
    expect(modelJson).not.toContain('host-private-audit')
    expect(modelJson).not.toContain('"workspacePath"')
    const data = { path: 'D:\\workspace\\notes.txt', content: (execution.result.output as { data: { content: string } }).data.content }
    expect(fileProj.resultForModel).toMatchObject({ data })
    expect(fileProj.programData).toMatchObject(data)
    expect(fileProj.resultForGuard).toMatchObject({ data: { data } })

    const searchCap = createBuiltinCapability('web_search')
    const searchExec = {
      request: { ...execution.request, capability: searchCap, args: { query: 'public docs' } },
      result: {
        ...execution.result,
        capabilityId: searchCap.id,
        capabilityName: searchCap.name,
        output: { ok: true, toolName: 'web_search', data: { status: 'completed', resultCount: 0, results: [] } },
      },
    }
    const replies = [1, 2, 3].map(index => projectRuntimeCapabilityExecutionForModel({
      execution: searchExec,
      toolCallId: `search-${index}`,
      revisionRef: null,
      runtimeCapability: searchCap,
    }))
    expect(new Set(replies.map(reply => JSON.stringify(reply.resultForModel))).size).toBe(1)
    expect(new Set(replies.map(reply => reply.harnessResult.id)).size).toBe(3)
    expect(replies[0]!.harnessResult.idempotencyKey).toBeTruthy()
    expect(replies[0]!.harnessResult.idempotencyKey).toBe(replies[1]!.harnessResult.idempotencyKey)
    expect(replies[0]!.resultForModel).toEqual({
      ok: true,
      status: 'completed',
      capabilityName: 'web_search',
      data: expect.objectContaining({ resultCount: 0, results: [] }),
    })

    const mcpProj = projectRuntimeCapabilityExecutionForModel({
      execution: {
        ...execution,
        result: {
          ...execution.result,
          capabilityName: 'write',
          output: {
            ok: true,
            toolName: 'write',
            data: {
              serverId: 'peer', toolName: 'write', ok: true, status: 'ok', startedAt: execution.result.startedAt, durationMs: 10,
              result: { content: [] }, content: [], errors: [], reissued: 1, warnings: [MCP_REISSUED_CALL_MESSAGE],
            },
          },
          dispatch: { target: 'mcp-managed-runtime', handler: 'host-mcp-tool-call', toolName: 'write', serverId: 'peer' },
        },
      },
      toolCallId: 'call-mcp',
      revisionRef: null,
      runtimeCapability: execution.request.capability,
    })
    expect(mcpProj.resultForModel).toMatchObject({ data: { data: { reissued: 1, warnings: [MCP_REISSUED_CALL_MESSAGE] } } })
    expect(JSON.stringify(mcpProj.resultForModel)).not.toContain('"serverId"')

    const failure = new Error('runtime_model_projection_failed')
    installProjectionPort(() => { throw failure })
    expect(() => projectRuntimeCapabilityExecutionForModel({
      execution,
      toolCallId: 'call-failed',
      revisionRef: null,
      runtimeCapability: execution.request.capability,
    })).toThrow(failure)
  })
})

describe('Provider Manager Host Runtime capability executor', () => {
  const SESSION_ID = 'session-provider-host-executor'
  const DISPATCH_ID = 'dispatch-provider-host-executor'
  const TURN_PERMISSION_STATE = Object.freeze({
    environmentId: 'environment-provider-host-executor',
    workspaceId: 'workspace-provider-host-executor',
    workspaceRoot: 'C:\\workspace',
  }) as unknown as Readonly<HbsTurnPermissionState>
  const EXECUTION_CONTEXT = Object.freeze({
    contextId: 'context-provider-host-executor',
    sessionId: SESSION_ID,
    actor: 'main-agent',
    runPosture: 'normal-task',
    persistence: 'runtime',
  }) satisfies ToolExecutionContext

  function completedResult(capability: ReturnType<typeof createBuiltinCapability>): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt: '2026-08-29T12:00:00.000Z',
      completedAt: '2026-08-29T12:00:01.000Z',
      durationMs: 1_000,
      output: { toolName: capability.name, content: 'effect completed' },
      auditEvents: [{
        id: 'audit-provider-host-executor',
        capabilityId: capability.id,
        capabilityName: capability.name,
        phase: 'tool.completed',
        timestamp: '2026-08-29T12:00:01.000Z',
        severity: 'info',
      }],
    }
  }

  function createMediaSidecar(): ProviderImageSidecar & { dispose: ReturnType<typeof vi.fn> } {
    return {
      mediaType: 'image/png',
      byteLength: 1,
      width: 1,
      height: 1,
      takeBase64: vi.fn(() => 'a'),
      dispose: vi.fn(() => undefined),
      toJSON(): never { throw new Error('provider_image_sidecar_not_serializable') },
    }
  }

  function createStatefulDurableObserver() {
    const invocationId = 'c'.repeat(64)
    const admittedLease = Object.freeze({ invocationId, version: 1, state: 'admitted' as const })
    const effectLease = Object.freeze({ invocationId, version: 2, state: 'effect' as const })
    let resultDigest: string | null = null
    const observer = {
      admit: vi.fn(() => resultDigest
        ? Object.freeze({ kind: 'result_recorded' as const, invocationId, resultDigest })
        : Object.freeze({ kind: 'fresh' as const, lease: admittedLease })),
      markEffect: vi.fn(() => effectLease),
      settleResult: vi.fn((_lease, result) => {
        resultDigest = digestCanonicalRuntimeJson(result)!
        return Object.freeze({ invocationId, resultDigest })
      }),
      settleUnknown: vi.fn(() => Object.freeze({ invocationId, state: 'unknown' as const })),
    } satisfies MainHostDurableExecutionObserver
    return { observer, admittedLease, effectLease }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    hostToolsMocks.executorActive = true
    hostToolsMocks.issueBaselineGrant.mockReturnValue(Object.freeze({ kind: 'test-baseline-grant' }))
  })

  afterEach(() => {
    hostToolsMocks.executorActive = false
    hostToolsMocks.executeCapability.mockReset()
    hostToolsMocks.issueBaselineGrant.mockReset()
  })

  it('does not invite replay when receipt settlement fails after a workspace effect', async () => {
    const capability = createBuiltinCapability('file_write')
    const durable = createStatefulDurableObserver()
    const sidecar = createMediaSidecar()
    hostToolsMocks.executeCapability.mockImplementation(async (request, options) => {
      options.onProviderMediaReady(sidecar)
      options.onFileMutationEffectCommitted({
        evidenceCode: 'host_authorized_file_replace_committed',
        capability: 'file_write',
        contentDigest: 'sha256:content',
        created: true,
        byteLength: 15,
      })
      return completedResult(request.capability)
    })
    const receipts = new RuntimeCapabilityExecutionReceiptRegistry({ randomId: () => 'receipt-provider-host-executor' })
    const settleReceipt = receipts.settle.bind(receipts)
    const settle = vi.spyOn(receipts, 'settle')
      .mockImplementationOnce(() => false)
      .mockImplementation(input => settleReceipt(input))
    const discard = vi.spyOn(receipts, 'discard')
    const providerMediaSidecars = new Set<ProviderImageSidecar>()
    const execute = createProviderManagerHostRuntimeCapabilityExecutor({
      dispatchId: DISPATCH_ID,
      dispatchSessionId: SESSION_ID,
      dispatchState: { open: true },
      dispatchSignal: new AbortController().signal,
      executionSignal: new AbortController().signal,
      frozenCapabilityEntries: [capability],
      dispatchTurnPermissionState: TURN_PERMISSION_STATE,
      dispatchExecutionContext: EXECUTION_CONTEXT,
      dispatchWorkspacePath: 'C:\\workspace',
      runtimeExecutionReceipts: receipts,
      providerMediaSidecars,
      resolveDurableExecutionObserver: () => durable.observer,
    })
    const intent = {
      toolCallId: 'tool-call-1',
      capabilityId: capability.id,
      args: { path: 'result.txt', content: 'one effect only' },
      source: {
        type: 'tool' as const,
        messageID: createPrecommittedProviderAssistantMessageID({
          protocol: 'openai-compatible',
          transcriptKey: 'provider-host-executor',
          turnSequence: 1,
        }),
        callID: 'tool-call-1',
      },
    }

    await expect(execute(intent)).resolves.toMatchObject({
      kind: 'rejected',
      reasonCode: 'direct_api_host_execution_receipt_settlement_failed',
      retryable: false,
      executionStage: 'post_execution_validation',
    })
    expect(hostToolsMocks.executeCapability).toHaveBeenCalledOnce()
    expect(settle).toHaveBeenCalledOnce()
    expect(discard).toHaveBeenCalledWith('receipt-provider-host-executor')
    expect(sidecar.dispose).toHaveBeenCalledOnce()
    expect(providerMediaSidecars).toHaveLength(0)

    const replay = await execute(intent)
    expect(replay).toMatchObject({ request: { capability }, result: completedResult(capability) })
    expect(hostToolsMocks.executeCapability).toHaveBeenCalledOnce()
    expect(durable.observer.admit).toHaveBeenCalledTimes(2)
    expect(durable.observer.markEffect).toHaveBeenCalledWith(durable.admittedLease, expect.objectContaining({ capability: 'file_write' }))
    expect(durable.observer.settleResult).toHaveBeenCalledWith(durable.effectLease, completedResult(capability))
    expect(settle).toHaveBeenCalledTimes(2)
    expect(sidecar.dispose).toHaveBeenCalledOnce()
    expect(providerMediaSidecars).toHaveLength(0)
  })
})

describe('CapabilityBroker permission cutover', () => {
  beforeEach(() => {
    hostToolsMocks.brokerActive = true
    hostToolsMocks.persistedMetadata.clear()
    hostToolsMocks.patchMainSessionMetadataFields.mockClear()
  })

  afterEach(() => {
    hostToolsMocks.brokerActive = false
    hostToolsMocks.persistedMetadata.clear()
  })

  it('persists the canonical frozen tool identity snapshot and keeps system prompts in memory only', () => {
    const sessionId = `canonical-broker-${Date.now().toString(36)}`
    const broker = getCapabilityBroker()
    const state = broker.ensureSession(sessionId, { allowedTools: ['read_file'] })

    expect(state).toMatchObject({ version: 4, activeTools: ['read_file'], availableTools: ['read_file', 'run_command'] })
    expect(Object.keys(state).sort()).toEqual(['activeTools', 'availableTools', 'updatedAt', 'version'])
    expect(hostToolsMocks.persistedMetadata.get(sessionId)?.[SESSION_CAPABILITY_BROKER_KEY]).toEqual(state)

    const promptSessionId = `prompt-mirror-${Date.now().toString(36)}`
    broker.recordChatDispatchSystemPrompt(promptSessionId, 'exact stable prompt')
    expect(broker.getChatDispatchSystemPrompt(promptSessionId)).toBe('exact stable prompt')
    expect(hostToolsMocks.persistedMetadata.has(promptSessionId)).toBe(false)
    broker.recordChatDispatchSystemPrompt(promptSessionId, undefined)
    expect(broker.getChatDispatchSystemPrompt(promptSessionId)).toBeUndefined()
  })

  it('defensively snapshots and clears the latest exact Harness Core request prefix', () => {
    const sessionId = `core-prefix-${Date.now().toString(36)}`
    const broker = getCapabilityBroker()
    const source = {
      routeIdentity: {
        provider: 'deepseek',
        backendType: 'native_agent',
        productRoute: 'deepseek',
        endpointFingerprint: 'ep_0123456789abcdef',
        model: 'deepseek-v4-flash',
        modelVersion: 'deepseek-v4-flash',
      },
      context: [{
        id: 'runtime-facts.v1',
        label: 'Runtime facts',
        content: [{ type: 'text' as const, text: 'status=completed' }],
        metadata: { source: 'host-projection' },
      }],
      tools: [{
        name: 'read_file',
        description: 'Read one file',
        inputSchema: {
          type: 'object' as const,
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }],
    } satisfies {
      routeIdentity: ContextWindowCapabilityIdentity
      context: HarnessExternalContext[]
      tools: HarnessToolDefinition[]
    }

    broker.recordHarnessCoreRequestPrefix(sessionId, source)
    expect(hostToolsMocks.persistedMetadata.has(sessionId)).toBe(false)
    source.routeIdentity.model = 'mutated-after-recording'
    source.context[0]!.content[0]!.text = 'mutated after recording'
    source.tools[0]!.description = 'mutated after recording'

    const first = broker.getHarnessCoreRequestPrefix(sessionId)
    expect(first).toEqual({
      routeIdentity: {
        provider: 'deepseek',
        backendType: 'native_agent',
        productRoute: 'deepseek',
        endpointFingerprint: 'ep_0123456789abcdef',
        model: 'deepseek-v4-flash',
        modelVersion: 'deepseek-v4-flash',
      },
      context: [{
        id: 'runtime-facts.v1',
        label: 'Runtime facts',
        content: [{ type: 'text', text: 'status=completed' }],
        metadata: { source: 'host-projection' },
      }],
      tools: [{
        name: 'read_file',
        description: 'Read one file',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }],
    })
    expect(first).not.toBe(source)
    expect(first?.context).not.toBe(source.context)
    expect(first?.tools).not.toBe(source.tools)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first?.routeIdentity)).toBe(true)
    expect(Object.isFrozen(first?.context)).toBe(true)
    expect(Object.isFrozen(first?.tools[0]?.inputSchema)).toBe(true)
    expect(Reflect.set(first!.context[0]!.content[0]!, 'text', 'mutated read')).toBe(false)

    const second = broker.getHarnessCoreRequestPrefix(sessionId)
    expect(second?.context[0]?.content[0]).toEqual({ type: 'text', text: 'status=completed' })
    expect(second).not.toBe(first)

    broker.clearHarnessCoreRequestPrefix(sessionId)
    expect(broker.getHarnessCoreRequestPrefix(sessionId)).toBeUndefined()

    broker.recordHarnessCoreRequestPrefix(sessionId, source)
    broker.clearSession(sessionId)
    expect(broker.getHarnessCoreRequestPrefix(sessionId)).toBeUndefined()
  })

  it('avoids rewriting unchanged state, clears transient state cleanly, and patches stale persisted catalogs', () => {
    const broker = getCapabilityBroker()

    const stableId = `stable-broker-${Date.now().toString(36)}`
    const stableInit = broker.ensureSession(stableId, { allowedTools: ['read_file'] })
    hostToolsMocks.patchMainSessionMetadataFields.mockClear()
    expect(broker.snapshot(stableId).updatedAt).toBe(stableInit.updatedAt)
    expect(broker.getActiveTools(stableId)).toEqual(['read_file'])
    expect(broker.ensureSession(stableId, { allowedTools: ['read_file'] }).updatedAt).toBe(stableInit.updatedAt)
    expect(broker.replaceActiveTools(stableId, stableInit.activeTools).updatedAt).toBe(stableInit.updatedAt)
    expect(hostToolsMocks.patchMainSessionMetadataFields).not.toHaveBeenCalled()

    const clearedId = `cleared-broker-${Date.now().toString(36)}`
    const clearedInit = broker.ensureSession(clearedId, { allowedTools: ['run_command'] })
    broker.recordChatDispatchSystemPrompt(clearedId, 'transient prompt')
    hostToolsMocks.patchMainSessionMetadataFields.mockClear()
    broker.clearSession(clearedId)
    expect(broker.getChatDispatchSystemPrompt(clearedId)).toBeUndefined()
    expect(broker.snapshot(clearedId)).toEqual(clearedInit)
    expect(hostToolsMocks.patchMainSessionMetadataFields).not.toHaveBeenCalled()

    const staleId = `stale-catalog-${Date.now().toString(36)}`
    hostToolsMocks.persistedMetadata.set(staleId, {
      rendererOwned: 'preserve',
      [SESSION_CAPABILITY_BROKER_KEY]: {
        version: 4,
        activeTools: ['read_file'],
        availableTools: ['read_file'],
        updatedAt: 1,
      },
    })
    hostToolsMocks.patchMainSessionMetadataFields.mockClear()
    expect(broker.snapshot(staleId)).toMatchObject({
      activeTools: ['read_file'],
      availableTools: ['read_file', 'run_command'],
      updatedAt: 1,
    })
    expect(hostToolsMocks.patchMainSessionMetadataFields).toHaveBeenCalledOnce()
    expect(hostToolsMocks.persistedMetadata.get(staleId)).toMatchObject({
      rendererOwned: 'preserve',
      [SESSION_CAPABILITY_BROKER_KEY]: { availableTools: ['read_file', 'run_command'] },
    })
  })
})
