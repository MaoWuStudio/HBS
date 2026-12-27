// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AGENT_CONTEXT_PREVIEW_CHANNEL,
  type AgentContextPreview,
} from '@shared/agents/agentContextPreview'
import { SESSION_CACHE_USAGE_READ_CHANNEL } from '@shared/chat/sessionCacheUsage'
import { SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL } from '@shared/chat/sessionNavigationOutline'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL,
  RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL,
  RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
  type RuntimeWorkflowRunCommand,
  type RuntimeWorkflowRunCommandResult,
  type RuntimeWorkflowRunLedgerReadRequest,
} from '@shared/workflows/runtimeWorkflowRunProtocol'
import { loadPreloadBridge, type PreloadBridgeHarness } from './test-support/preload-bridge-harness'

describe('protocol and chat event admission', () => {
  let bridge: PreloadBridgeHarness

  beforeEach(async () => {
    bridge = await loadPreloadBridge()
  })

  it('keeps browser extension events payload-free and releases the exact listener', async () => {
    const changed = vi.fn()
    const stop = bridge.api.onBrowserWorkbenchExtensionsChanged(changed)
    bridge.emit('browser-workbench:extensions-changed', { unexpected: true })
    expect(changed).toHaveBeenCalledWith()
    stop()
    bridge.emit('browser-workbench:extensions-changed')
    expect(changed).toHaveBeenCalledTimes(1)
    await bridge.api.browserWorkbenchExtensionsRequest({ action: 'list' })
    expect(bridge.invoke).toHaveBeenLastCalledWith('browser-workbench:extensions', { action: 'list' })
    await bridge.api.browserWorkbenchExtensionCatalog(true)
    expect(bridge.invoke).toHaveBeenLastCalledWith('browser-workbench:extension-catalog', true)
  })

  it('admits valid chat response events with every correlation field and drops malformed payloads', () => {
    const callback = vi.fn()
    const cleanup = bridge.api.onChatResponse(callback)
    const listener = bridge.getListeners('chat:response').at(-1)
    expect(listener).toBeTypeOf('function')

    listener?.({}, {
      type: 'error',
      code: 'provider_error',
      message: 'failed',
      sessionId: 'session-1',
      requestId: 'request-1',
      userMessageId: 'user-1',
      messageId: 'assistant-1',
      modelCapability: undefined,
      recoveryPolicy: undefined,
      timestamp: 123,
    })

    expect(callback).toHaveBeenCalledWith({
      type: 'error',
      code: 'provider_error',
      message: 'failed',
      sessionId: 'session-1',
      requestId: 'request-1',
      userMessageId: 'user-1',
      messageId: 'assistant-1',
      timestamp: 123,
    })

    listener?.({}, { type: 'response', content: 7, isComplete: true, sessionId: 'session-1' })
    expect(callback).toHaveBeenCalledTimes(1)

    cleanup()
    expect(bridge.removeListener).toHaveBeenCalledWith('chat:response', listener)
  })

  it('filters protocol and configuration events at the preload boundary', () => {
    const protocolCallback = vi.fn()
    const cleanupProtocol = bridge.api.onProtocolMessage(protocolCallback)
    const protocolListener = bridge.getListeners('bridge:message').at(-1)

    protocolListener?.({}, {
      type: 'plan_update',
      sessionId: 'session-1',
      timestamp: 42,
    })
    protocolListener?.({}, { type: 'future_unregistered_message' })
    protocolListener?.({}, { type: 'plan_update', sessionId: 7 })

    expect(protocolCallback).toHaveBeenCalledTimes(1)
    expect(protocolCallback).toHaveBeenCalledWith({
      type: 'plan_update',
      sessionId: 'session-1',
      timestamp: 42,
    })
    cleanupProtocol()
    expect(bridge.removeListener).toHaveBeenCalledWith('bridge:message', protocolListener)

    const configCallback = vi.fn()
    const cleanupConfig = bridge.api.onConfigAck(configCallback)
    const configListener = bridge.getListeners('config:ack').at(-1)
    configListener?.({}, {
      success: true,
      message: 'saved',
      modelCatalogInvalidated: false,
      internal: 'not projected',
    })
    configListener?.({}, { success: 'yes', message: 'invalid' })

    expect(configCallback).toHaveBeenCalledTimes(1)
    expect(configCallback).toHaveBeenCalledWith({
      success: true,
      message: 'saved',
      modelCatalogInvalidated: false,
    })
    cleanupConfig()
    expect(bridge.removeListener).toHaveBeenCalledWith('config:ack', configListener)
  })
})

describe('host response validation at the preload boundary', () => {
  let bridge: PreloadBridgeHarness

  beforeEach(async () => {
    bridge = await loadPreloadBridge()
  })

  it('validates session navigation outline and cache usage responses and rejects malformed payloads', async () => {
    const outlineExpected = {
      sessionId: 'session-1',
      historyRevision: 7,
      turns: [{
        id: 'message-1',
        timestamp: 1,
        endTimestamp: 2,
        promptExcerpt: 'hello',
        replyExcerpt: 'world',
      }],
    }
    bridge.invoke.mockResolvedValueOnce(outlineExpected)
    await expect(bridge.api.loadSessionNavigationOutline({ sessionId: 'session-1' }))
      .resolves.toEqual(outlineExpected)
    expect(bridge.invoke).toHaveBeenCalledWith(SESSION_NAVIGATION_OUTLINE_LOAD_CHANNEL, { sessionId: 'session-1' })

    bridge.invoke.mockResolvedValueOnce({ sessionId: 'session-1', turns: 'invalid' })
    await expect(bridge.api.loadSessionNavigationOutline({ sessionId: 'session-1' }))
      .rejects.toThrow('session_navigation_outline_invalid_response')

    const cacheUsageExpected = {
      sessionId: 'session-1',
      historyRevision: 7,
      cachedInputTokens: 18_480,
      cacheMeasuredInputTokens: 120_000,
      hasAssistantMessage: true,
      latest: { inputTokens: 20_000, cacheReadInputTokens: 18_480 },
    }
    bridge.invoke.mockResolvedValueOnce(cacheUsageExpected)
    await expect(bridge.api.readSessionCacheUsage({ sessionId: 'session-1', beforeMessageId: 'message-2' }))
      .resolves.toEqual(cacheUsageExpected)
    expect(bridge.invoke).toHaveBeenCalledWith(
      SESSION_CACHE_USAGE_READ_CHANNEL,
      { sessionId: 'session-1', beforeMessageId: 'message-2' },
    )

    bridge.invoke.mockResolvedValueOnce({ sessionId: 'session-1', cachedInputTokens: 'bad' })
    await expect(bridge.api.readSessionCacheUsage({ sessionId: 'session-1' }))
      .rejects.toThrow('session_cache_usage_invalid_response')
  })

  it('reads uncached agent context previews and rejects malformed Host responses', async () => {
    const preview: AgentContextPreview = {
      profileId: 'configured',
      profileName: 'Configured',
      model: { id: 'model', provider: 'provider', backendType: 'native_agent' },
      modelTuning: { family: null, builtinFamilyEnabled: false, matchedRules: [], mode: 'collab', enabled: true, content: '' },
      instructions: [],
      persona: { content: '', estimatedTokens: 0, moduleCount: 0 },
      skills: { content: 'Mounted skill metadata', estimatedTokens: 6, skillCount: 2 },
      tools: [],
      omissions: [],
      sources: { mcp: [], plugins: [] },
      stats: { runtimeTokens: 0, modelTuningTokens: 0, personaTokens: 0, skillTokens: 6, toolTokens: 0, totalTokens: 6, complete: true },
    }
    bridge.invoke.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, stats: null })
    await expect(bridge.api.getAgentContextPreview({ profileId: 'configured' })).resolves.toEqual(preview)
    await expect(bridge.api.getAgentContextPreview({ profileId: 'configured' })).rejects.toThrow('invalid_response')
    expect(bridge.invoke.mock.calls).toEqual([
      [AGENT_CONTEXT_PREVIEW_CHANNEL, { profileId: 'configured' }],
      [AGENT_CONTEXT_PREVIEW_CHANNEL, { profileId: 'configured' }],
    ])

    for (const skills of [
      undefined,
      null,
      { content: 'metadata', estimatedTokens: 1, skillCount: -1 },
      { content: {}, estimatedTokens: 1, skillCount: 1 },
      { content: 'metadata', estimatedTokens: NaN, skillCount: 1 },
    ]) {
      bridge.invoke.mockResolvedValueOnce({ ...preview, skills })
      await expect(bridge.api.getAgentContextPreview({ profileId: 'configured' })).rejects.toThrow('invalid_response')
    }

    bridge.invoke.mockResolvedValueOnce({ ...preview, stats: { ...preview.stats, skillTokens: undefined } })
    await expect(bridge.api.getAgentContextPreview({ profileId: 'configured' })).rejects.toThrow('invalid_response')

    for (const sources of [
      undefined,
      { mcp: null, plugins: [] },
      { mcp: [{ id: 'one', name: 'One', status: 'ready', tools: [{ name: 'search', exposure: 'unknown' }] }], plugins: [] },
      { mcp: [], plugins: [{ id: 'p', name: 'Plugin', skills: [null], mcpServerIds: [] }] },
    ]) {
      bridge.invoke.mockResolvedValueOnce({ ...preview, sources })
      await expect(bridge.api.getAgentContextPreview({ profileId: 'configured' })).rejects.toThrow('invalid_response')
    }
  })
})

describe('runtime capability and WorkflowRun security projection', () => {
  let bridge: PreloadBridgeHarness

  const command: RuntimeWorkflowRunCommand = {
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    command: 'create_plan_record',
    requestId: 'request-1',
    sessionId: 'session-1',
    workflowId: 'official.plan',
    workflowVersion: '1.0.0',
    planId: 'plan-1',
    stepLabels: ['Draft'],
  }

  const result: RuntimeWorkflowRunCommandResult = {
    schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
    command: 'create_plan_record',
    requestId: 'request-1',
    ok: true,
    runId: 'run-1',
    status: 'pending',
    completedStepCount: 0,
  }

  beforeEach(async () => {
    bridge = await loadPreloadBridge()
  })

  it('projects only selector, args, session, workspace, and timeout for manual capability execution', async () => {
    bridge.invoke.mockResolvedValue({ ok: false })
    const capability = createBuiltinCapability('list_files')
    const executeCapability = bridge.api.executeCapability as (
      request: RuntimeCapabilityExecutionRequest & Record<string, unknown>,
    ) => Promise<unknown>

    await executeCapability({
      capability,
      args: { path: '.' },
      sessionId: 'session-1',
      workspacePath: 'C:\\workspace',
      timeoutMs: 15_000,
      backendType: 'native_agent',
      apiProvider: 'deepseek',
      mcpServerAsset: { command: 'must-not-cross' },
      sourceRef: { id: 'must-not-cross' },
      actionKind: 'command',
    })

    expect(bridge.invoke).toHaveBeenCalledWith('runtime:execute-capability', {
      capabilityId: capability.id,
      args: { path: '.' },
      sessionId: 'session-1',
      workspacePath: 'C:\\workspace',
      timeoutMs: 15_000,
    })
  })

  it('sends only validated WorkflowRun commands and checks the correlated result', async () => {
    bridge.invoke.mockResolvedValue(result)

    await expect(bridge.api.commandRuntimeWorkflowRun(command)).resolves.toEqual(result)
    expect(bridge.invoke).toHaveBeenCalledWith(RUNTIME_WORKFLOW_RUN_COMMAND_CHANNEL, command)

    await expect(bridge.api.commandRuntimeWorkflowRun({
      ...command,
      capability: { id: 'forged' },
    } as never)).rejects.toThrow('invalid_runtime_workflow_run_command')
    expect(bridge.invoke).toHaveBeenCalledTimes(1)

    bridge.invoke.mockResolvedValue({ ...result, requestId: 'request-other' })
    await expect(bridge.api.commandRuntimeWorkflowRun(command)).rejects.toThrow(
      'invalid_runtime_workflow_run_command_result',
    )
  })

  it('validates WorkflowRun ledger read requests and exposes no arbitrary ledger writer', async () => {
    const ledger = { schemaVersion: 1, updatedAtMs: 1, runs: [], stepsByRunId: {} }
    bridge.invoke.mockResolvedValue(ledger)
    const request: RuntimeWorkflowRunLedgerReadRequest = {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      sessionId: 'session-1',
    }

    await expect(bridge.api.getRuntimeWorkflowRunLedger(request)).resolves.toEqual(ledger)
    expect(bridge.invoke).toHaveBeenCalledWith(RUNTIME_WORKFLOW_RUN_LEDGER_READ_CHANNEL, request)
    expect((bridge.api as Record<string, unknown>).setRuntimeWorkflowRunLedger).toBeUndefined()
    await expect(bridge.api.getRuntimeWorkflowRunLedger({ sessionId: 'session-1' } as never))
      .rejects.toThrow('invalid_runtime_workflow_run_ledger_read_request')
  })

  it('forwards only validated WorkflowRun ledger update events and removes the exact listener', () => {
    const callback = vi.fn()
    const unsubscribe = bridge.api.onRuntimeWorkflowRunLedgerUpdated(callback)
    const listener = bridge.getListeners(RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL).at(-1)
    expect(listener).toBeTypeOf('function')

    listener?.({}, {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      event: 'ledger_updated',
      sessionId: 'session-1',
      updatedAtMs: 12,
    })
    listener?.({}, {
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      event: 'ledger_updated',
      sessionId: 'session-1',
      updatedAtMs: 13,
      ledger: { attacker: true },
    })

    expect(callback).toHaveBeenCalledOnce()
    expect(callback).toHaveBeenCalledWith({
      schemaVersion: RUNTIME_WORKFLOW_RUN_SCHEMA_VERSION,
      event: 'ledger_updated',
      sessionId: 'session-1',
      updatedAtMs: 12,
    })

    unsubscribe()
    expect(bridge.removeListener).toHaveBeenCalledWith(
      RUNTIME_WORKFLOW_RUN_LEDGER_UPDATED_CHANNEL,
      listener,
    )
  })
})
