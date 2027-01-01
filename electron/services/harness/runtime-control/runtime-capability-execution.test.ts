// SPDX-License-Identifier: MPL-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../tools/permissions/session-security-instance', async () => (
  await import('../../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)

const toolOrchestrator = vi.hoisted(() => vi.fn())
const callManagedMcpTool = vi.hoisted(() => vi.fn())
const strictReview = vi.hoisted(() => vi.fn())
const resolveAsset = vi.hoisted(() => vi.fn())
const prepareBrowserAction = vi.hoisted(() => vi.fn<typeof import('../../browser/browser-mcp-action-evidence').prepareBrowserMcpAction>())
const performAction = vi.hoisted(() => vi.fn())
const beginControl = vi.hoisted(() => vi.fn())
const completeControl = vi.hoisted(() => vi.fn())
const getSharedRuntimeServiceSpy = vi.hoisted(() => vi.fn())

vi.mock('../../tools/permissions/tool-orchestrator', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tools/permissions/tool-orchestrator')>(),
  orchestrateHbsToolExecution: toolOrchestrator,
}))

vi.mock('../../browser/browser-mcp-action-evidence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../browser/browser-mcp-action-evidence')>(),
  prepareBrowserMcpAction: prepareBrowserAction,
}))

vi.mock('../../tools/mcp/mcp-server-lifecycle', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tools/mcp/mcp-server-lifecycle')>(),
  callManagedMcpTool,
}))

vi.mock('../../tools/mcp/mcp-strict-auto-review', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../tools/mcp/mcp-strict-auto-review')>(),
  requestHbsMcpToolApproval: strictReview,
}))

vi.mock('../mcp/mcp-host-asset-registry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mcp/mcp-host-asset-registry')>(),
  resolveHostMcpServerToolBinding: resolveAsset,
  revalidateHostMcpServerToolBinding: vi.fn(() => true),
  createHostMcpAssetProvenance: vi.fn(() => ({
    manifestPath: 'D:\\workspace\\.hongbaoshu\\assets\\calendar.json',
    contentHash: 'sha256:test',
    scope: 'workspace',
    processDefinitionDigest: 'sha256:process',
  })),
}))

vi.mock('../../browser/browser-control-plugin', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../browser/browser-control-plugin')>(),
  ensureBrowserControlPlugin: vi.fn(async () => true),
  getBrowserControlToolDefinition: vi.fn(() => ({ name: 'browser' })),
}))

vi.mock('../../browser/browser-workbench-service', () => ({
  getBrowserWorkbenchHost: () => ({
    getState: () => ({
      enabled: true,
      tabs: [{ id: 'tab-1', sessionId: 'session-browser-exec', workspaceId: 'workspace-1', url: 'https://console.cloud.google.com/', documentRevision: 3 }],
    }),
    waitForSessionControl: vi.fn(async () => {}),
    beginControl,
    completeControl,
    performAction,
  }),
}))

vi.mock('../../persistence/database/app-database', () => ({
  getDb: vi.fn(),
  getSessionById: vi.fn(() => ({ title: 'Browser Session' })),
}))

vi.mock('../../persistence/database/agent-task-store', () => ({
  readAgentTaskSessionRelation: vi.fn(() => undefined),
}))

vi.mock('./runtime-host', () => ({
  getSharedRuntimeService: getSharedRuntimeServiceSpy,
}))

import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
  HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
} from '@shared/permissions/commandApprovalEvidence'
import type { HbsBuiltInPermissionProfileId } from '@shared/permissions/permissionProfiles'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import * as desktopApproval from '../../computer-use/computer-use-action-approval'
import * as settingsApprovalHost from '../../config/settings-approval-host'
import * as desktopPlugin from '../../computer-use/computer-use-plugin'
import * as desktop from '../../computer-use/computer-use-service'
import { diagnosticKey, projectDiagnostic } from '../runtime-events/diagnostic-events'
import * as diagnosticJournal from '../runtime-events/diagnostic-journal'
import { ComputerUseSidecarClient } from '../../computer-use/sidecar-client'
import { issueMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { issueHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { resolveMainHbsWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { createHbsTurnPermissionState } from '../../tools/permissions/test-support/create-turn-permission-state'
import { HBS_RUN_COMMAND_CAPABILITY_ID } from '../../tools/permissions/tool-orchestrator'
import { markHbsUserInputRequestedDuringTurn } from '../../tools/permissions/turn-permission-state'
import { executeHostBrowserTool } from './runtime-browser-tool-executor'
import {
  executeCapability,
  type RuntimeCapabilityExecutionOptions,
  RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
} from './runtime-capability-executor'
import { isStrictRuntimeCapabilityExecutionResult } from './runtime-capability-host-binding'
import { sanitizeRendererRuntimeCapabilityRequest } from './runtime-capability-request-boundary'
import { mapRuntimeCapabilityExecutionResultToHarnessToolResult } from './runtime-tool-result'

const WORKSPACE_ROOT = process.cwd()

function createTurnPermission(input: Readonly<{
  sessionId: string
  workspaceId: string
  turnId: string
  profileId: HbsBuiltInPermissionProfileId
  approvalReviewer?: 'user'
  revision?: number
}>) {
  const workspaceBinding = resolveMainHbsWorkspaceBinding({
    sessionId: input.sessionId,
    selectors: [WORKSPACE_ROOT],
    platform: 'win32',
    registeredWorkspaces: [{ id: input.workspaceId, path: WORKSPACE_ROOT, sessionId: input.sessionId }],
  })
  if (workspaceBinding.status !== 'ready') throw new Error(workspaceBinding.reasonCode)
  const resolution = createHbsTurnPermissionState({
    sessionId: input.sessionId,
    turnId: input.turnId,
    workspaceBinding: workspaceBinding.binding,
    selection: {
      schemaVersion: 1,
      sessionId: input.sessionId,
      profileId: input.profileId,
      ...(input.approvalReviewer ? { approvalReviewer: input.approvalReviewer } : {}),
      revision: input.revision ?? 1,
      source: 'session-metadata',
    },
    platform: 'win32',
    sourceEnvironment: {},
  })
  if (resolution.status !== 'ready') throw new Error(resolution.reasonCode)
  return resolution.state
}

describe('Runtime capability Codex ToolOrchestrator routing and fail-closed registration', () => {
  const SESSION_ID = 'session-runtime-capability-codex'
  const PROVIDER_CALL_IDENTITY = JSON.stringify(['provider-message-1', 'call-1'])
  const COMMAND_ARGS = Object.freeze({ command: 'Write-Output admitted' })

  function capability(
    name = 'run_command',
    overrides: Partial<RuntimeCapabilityEntry> = {},
  ): RuntimeCapabilityEntry {
    return {
      id: name === 'run_command' ? HBS_RUN_COMMAND_CAPABILITY_ID : `builtin:profile-tools:${name}`,
      kind: 'builtin.tool',
      name,
      actionKind: name === 'run_command' ? 'command' : 'read',
      sourceRef: { kind: 'builtin', id: 'profile-tools', name: 'Profile Tools', source: 'builtin' },
      enabled: true,
      mounted: true,
      risk: name === 'run_command' ? 'high' : 'low',
      trust: 'builtin',
      workspaceScoped: true,
      labels: ['host-canonical'],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
      ...overrides,
    }
  }

  function completeOptions(): Required<Pick<
    RuntimeCapabilityExecutionOptions,
    'permissionState' | 'baselineGrant' | 'executionContext' | 'providerToolCallIdentity'
  >> {
    const state = createTurnPermission({
      sessionId: SESSION_ID,
      workspaceId: 'workspace-runtime-capability-codex',
      turnId: 'turn-1',
      profileId: ':read-only',
      revision: 2,
    })
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
      args: COMMAND_ARGS,
    })
    if (!baselineGrant) throw new Error('Expected a Main-issued baseline Grant.')
    const executionContext: ToolExecutionContext = {
      contextId: 'context-runtime-capability-codex',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      workspaceRoot: WORKSPACE_ROOT,
      runPosture: 'normal-task',
      persistence: 'runtime',
      source: 'workspace-path',
    }
    return {
      permissionState: state,
      baselineGrant,
      executionContext,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    toolOrchestrator.mockResolvedValue({
      ok: true,
      status: 'completed',
      toolName: 'run_command',
      data: {
        status: 'completed',
        ok: true,
        durableCoordinationUsed: true,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
      },
    })
  })

  it('settles Renderer-shaped command and MCP requests as unavailable without starting either launcher', async () => {
    const entries: RuntimeCapabilityEntry[] = [
      capability('run_command', { id: 'runtime.test.run_command' }),
      {
        ...capability('remote_read', { id: 'runtime.test.remote_read' }),
        kind: 'mcp.tool',
        actionKind: 'mcp',
        sourceRef: { kind: 'mcp-server', id: 'mcp.test', name: 'Test MCP' },
        risk: 'high',
        trust: 'local',
      },
    ]
    for (const entry of entries) {
      const request = sanitizeRendererRuntimeCapabilityRequest({
        capability: entry,
        args: entry.name === 'run_command' ? { command: 'echo must-not-run' } : { query: 'must-not-run' },
        sessionId: 'session-renderer-fail-closed',
        workspacePath: 'D:\\workspace',
      })
      const result = await executeCapability(request)
      expect(result).toMatchObject({
        ok: false,
        status: 'unsupported',
        capabilityId: entry.id,
        capabilityName: entry.name,
        recoveryPolicy: { code: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
        dispatch: { target: 'unsupported', handler: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
      })
    }
    expect(getSharedRuntimeServiceSpy).not.toHaveBeenCalled()
    expect(callManagedMcpTool).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'Turn permission state', omit: (o: ReturnType<typeof completeOptions>) => { const { permissionState: _, ...rest } = o; return rest } },
    { label: 'baseline Grant', omit: (o: ReturnType<typeof completeOptions>) => { const { baselineGrant: _, ...rest } = o; return rest } },
    { label: 'execution context', omit: (o: ReturnType<typeof completeOptions>) => { const { executionContext: _, ...rest } = o; return rest } },
    { label: 'provider call identity', omit: (o: ReturnType<typeof completeOptions>) => { const { providerToolCallIdentity: _, ...rest } = o; return rest } },
  ])('keeps run_command fail-closed when the $label is missing', async ({ omit }) => {
    const result = await executeCapability({
      capability: capability(),
      args: { command: 'Write-Output must-not-run' },
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, omit(completeOptions()))

    expect(result).toMatchObject({
      ok: false,
      status: 'unsupported',
      recoveryPolicy: { code: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
      dispatch: { target: 'unsupported', handler: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
    })
    expect(toolOrchestrator).not.toHaveBeenCalled()
  })

  it('routes a complete Main-only Host option bundle through the ToolOrchestrator', async () => {
    const options = completeOptions()
    const request = {
      capability: capability(),
      args: COMMAND_ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }

    const result = await executeCapability(request, options)

    expect(toolOrchestrator).toHaveBeenCalledOnce()
    expect(toolOrchestrator).toHaveBeenCalledWith({
      request,
      executionContext: options.executionContext,
      permissionState: options.permissionState,
      baselineGrant: options.baselineGrant,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    })
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      capabilityId: HBS_RUN_COMMAND_CAPABILITY_ID,
      capabilityName: 'run_command',
      dispatch: { target: 'runtime-host', handler: 'tool-orchestrator' },
    })
    expect(result.auditEvents.map((event) => event.phase)).toEqual(['requested', 'tool.started', 'tool.completed'])
    expect(result).not.toHaveProperty('approvalEvidence')
  })

  it('lifts valid approval evidence from output.data into the strict authenticated result', async () => {
    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'independent_reviewer',
      authorizationPath: 'reviewer',
      outcome: 'allow',
      grantScope: 'once',
      riskLevel: 'low',
      userAuthorization: 'high',
      authorizationDisposition: 'not_explicitly_denied',
      attemptCount: 1,
      requestIdHash: `sha256:${'a'.repeat(64)}`,
      decisionDigest: `sha256:${'b'.repeat(64)}`,
      reasonCode: HBS_COMMAND_REVIEWER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_REVIEWER_APPROVAL_SAFE_SUMMARY,
    }
    toolOrchestrator.mockResolvedValueOnce({
      ok: true,
      status: 'completed',
      toolName: 'run_command',
      data: {
        status: 'completed',
        ok: false,
        exitCode: 1,
        targetProcessSpawnState: 'started',
        targetProcessFinalStateKnown: true,
        approvalEvidence,
      },
    })
    const hostCapability = capability()
    const result = await executeCapability({
      capability: hostCapability,
      args: COMMAND_ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, completeOptions())

    expect(result.approvalEvidence).toEqual(approvalEvidence)
    expect(result.output).toMatchObject({ data: { approvalEvidence } })
    expect(result.auditEvents.at(-1)?.data).toMatchObject({ approvalEvidence })
    expect(isStrictRuntimeCapabilityExecutionResult(JSON.parse(JSON.stringify(result)), hostCapability)).toBe(true)
  })

  it('projects a denied approval as gate.blocked without claiming that the tool started', async () => {
    toolOrchestrator.mockResolvedValueOnce({
      ok: false,
      status: 'blocked',
      toolName: 'run_command',
      data: {
        status: 'blocked',
        reasonCode: 'hbs_command_approval_denied',
        message: 'The user denied this command.',
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })

    const result = await executeCapability({
      capability: capability(),
      args: COMMAND_ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, completeOptions())

    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      output: {
        status: 'blocked',
        data: {
          status: 'blocked',
          reasonCode: 'hbs_command_approval_denied',
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
        },
      },
      runtimeDecision: { toolName: 'run_command', outcome: 'blocked', reasonCode: 'hbs_command_approval_denied' },
      recoveryPolicy: {
        code: 'hbs_command_approval_denied',
        title: 'Runtime command denied by user',
        action: 'continue_without_denied_command',
        modelInstruction: 'The user denied this command. Continue the turn without retrying or attempting an equivalent command.',
      },
    })
    expect(result.auditEvents.map((event) => event.phase)).toEqual(['requested', 'gate.blocked'])
    expect(result.auditEvents.at(-1)?.data).toMatchObject({
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
  })

  it('projects Reviewer transport failure as fail-closed unavailable without user-denial semantics', async () => {
    toolOrchestrator.mockResolvedValueOnce({
      ok: false,
      status: 'unavailable',
      toolName: 'run_command',
      data: {
        status: 'unavailable',
        reasonCode: 'hbs_command_approval_reviewer_unavailable',
        message: 'The independent reviewer failed closed after a provider error.',
        reviewerFailure: {
          phase: 'provider_completion',
          code: 'hbs_approval_reviewer_provider_failed',
          retryable: false,
          attempt: 1,
          httpStatus: 400,
          providerCode: 'invalid_request_error',
          errorType: 'provider_protocol_error',
        },
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })

    const result = await executeCapability({
      capability: capability(),
      args: COMMAND_ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, completeOptions())

    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      output: { status: 'unavailable', data: { status: 'unavailable', reasonCode: 'hbs_command_approval_reviewer_unavailable' } },
      runtimeDecision: { toolName: 'run_command', outcome: 'unavailable', reasonCode: 'hbs_command_approval_reviewer_unavailable' },
      recoveryPolicy: {
        code: 'hbs_command_approval_reviewer_unavailable',
        title: 'Approval Reviewer unavailable',
        action: 'inspect_approval_reviewer_failure_before_new_attempt',
        modelInstruction: expect.stringContaining('neither a user denial'),
        details: {
          reviewerFailure: {
            phase: 'provider_completion',
            code: 'hbs_approval_reviewer_provider_failed',
            retryable: false,
            attempt: 1,
            httpStatus: 400,
            providerCode: 'invalid_request_error',
            errorType: 'provider_protocol_error',
          },
        },
      },
    })
    expect(result.recoveryPolicy?.modelInstruction).not.toContain('The user denied')
    expect(result.auditEvents.map((event) => event.phase)).toEqual(['requested', 'gate.blocked', 'tool.failed'])
    expect(result.auditEvents.at(-1)?.data).toMatchObject({
      reasonCode: 'hbs_command_approval_reviewer_unavailable',
      reviewerFailure: { phase: 'provider_completion', code: 'hbs_approval_reviewer_provider_failed', httpStatus: 400 },
      targetProcessSpawnState: 'not_started',
      targetProcessFinalStateKnown: true,
    })
    expect(isStrictRuntimeCapabilityExecutionResult(result, capability())).toBe(true)
  })

  it.each([
    { targetProcessSpawnState: 'not_started' as const, expectedStarted: false },
    { targetProcessSpawnState: 'unknown' as const, expectedStarted: false },
    { targetProcessSpawnState: 'started' as const, expectedStarted: true },
  ])(
    'records tool.started=$expectedStarted when a failed command reports $targetProcessSpawnState',
    async ({ targetProcessSpawnState, expectedStarted }) => {
      toolOrchestrator.mockResolvedValueOnce({
        ok: false,
        status: 'failed',
        toolName: 'run_command',
        data: {
          status: 'failed',
          reasonCode: 'runtime_command_spawn_failed',
          message: 'The runtime command failed.',
          targetProcessSpawnState,
          targetProcessFinalStateKnown: targetProcessSpawnState === 'not_started',
        },
      })

      const result = await executeCapability({
        capability: capability(),
        args: COMMAND_ARGS,
        sessionId: SESSION_ID,
        workspacePath: WORKSPACE_ROOT,
      }, completeOptions())

      expect(result).toMatchObject({ ok: false, status: 'failed', output: { data: { targetProcessSpawnState } } })
      expect(result.auditEvents.some((event) => event.phase === 'tool.started')).toBe(expectedStarted)
      expect(result.auditEvents.at(-1)).toMatchObject({ phase: 'tool.failed', data: { targetProcessSpawnState } })
    },
  )

  it('projects a changed Host-pinned sandbox root as a pre-launch state race, not denial or disabled Runtime', async () => {
    toolOrchestrator.mockResolvedValueOnce({
      ok: false,
      status: 'failed',
      toolName: 'run_command',
      data: {
        status: 'failed',
        reasonCode: 'runtime_sandbox_policy_root_authority_changed',
        message: String.raw`unsafe raw diagnostic D:\private\workspace`,
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
      },
    })

    const result = await executeCapability({
      capability: capability(),
      args: COMMAND_ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, completeOptions())

    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      error: 'The command did not start because a Host-pinned sandbox policy root identity or capture changed before launch. This was not an approval denial and does not indicate that Runtime is disabled.',
      recoveryPolicy: {
        code: 'runtime_sandbox_policy_root_authority_changed',
        kind: 'tool_precondition_failed',
        scope: 'command',
        retryable: false,
        action: 'refresh_sandbox_policy_root_before_new_command',
        title: 'Sandbox policy root changed before command start',
      },
      output: { data: { targetProcessSpawnState: 'not_started', targetProcessFinalStateKnown: true } },
    })
    expect(result.recoveryPolicy?.modelInstruction).toContain('This is not an approval denial.')
    expect(result.recoveryPolicy?.modelInstruction).toContain('Do not retry the same call unchanged')
    expect(result.recoveryPolicy?.modelInstruction).toContain('do not claim that Runtime')
    expect(JSON.stringify(result)).not.toContain('D:\\private')
    expect(result.runtimeDecision).toBeUndefined()
    expect(result.auditEvents.map((event) => event.phase)).toEqual(['requested', 'tool.failed'])
  })

  it('keeps unrelated Host capabilities unavailable even with a complete Host bundle', async () => {
    const result = await executeCapability({
      capability: capability('command_status'),
      args: { task_id: 'task-1' },
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, completeOptions())

    expect(result).toMatchObject({
      ok: false,
      status: 'unsupported',
      recoveryPolicy: { code: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
      dispatch: { target: 'unsupported', handler: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE },
    })
    expect(toolOrchestrator).not.toHaveBeenCalled()
  })
})

describe('Main-owned MCP runtime capability execution', () => {
  const SESSION_ID = 'session-mcp-execution'
  const PROVIDER_CALL_IDENTITY = JSON.stringify(['provider-message-mcp', 'call-mcp'])
  const ARGS = Object.freeze({ query: 'today' })

  function mcpCapability(): RuntimeCapabilityEntry {
    return {
      id: 'mcp:workspace:calendar:search_events',
      kind: 'mcp.tool',
      name: 'search_events',
      sourceRef: {
        kind: 'mcp-server',
        id: 'calendar',
        name: 'Calendar',
        scope: 'workspace',
        manifestPath: 'D:\\workspace\\.hongbaoshu\\assets\\calendar.json',
      },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'local',
      workspaceScoped: true,
      labels: ['mcp', 'read-only'],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    }
  }

  function mcpOptions() {
    const state = createTurnPermission({
      sessionId: SESSION_ID,
      workspaceId: 'workspace-mcp-execution',
      turnId: 'turn-mcp-execution',
      profileId: ':workspace',
      approvalReviewer: 'user',
    })
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
      capabilityId: mcpCapability().id,
      args: ARGS,
    })
    if (!baselineGrant) throw new Error('baseline_grant_unavailable')
    const executionContext: ToolExecutionContext = {
      contextId: 'context-mcp-execution',
      sessionId: SESSION_ID,
      actor: 'main-agent',
      workspaceRoot: WORKSPACE_ROOT,
      runPosture: 'normal-task',
      persistence: 'runtime',
      source: 'workspace-path',
    }
    return {
      permissionState: state,
      baselineGrant,
      executionContext,
      providerToolCallIdentity: PROVIDER_CALL_IDENTITY,
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    prepareBrowserAction.mockResolvedValue(undefined)
    strictReview.mockResolvedValue({ status: 'not_required' })
    resolveAsset.mockReturnValue({
      asset: {
        id: 'calendar',
        kind: 'mcp-server',
        schemaVersion: 1,
        version: '1',
        name: 'Calendar',
        source: 'workspace',
        scope: 'workspace',
        enabled: true,
        transport: 'stdio',
      },
      workspacePath: WORKSPACE_ROOT,
    })
    callManagedMcpTool.mockResolvedValue({
      serverId: 'calendar',
      toolName: 'search_events',
      ok: true,
      status: 'ok',
      startedAt: '2026-08-20T00:00:00.000Z',
      durationMs: 1,
      result: { content: [{ type: 'text', text: 'result' }] },
      content: [{ type: 'text', text: 'result' }],
      errors: [],
    })
  })

  it('executes through the Host asset binding and identifies HBS independently of the model', async () => {
    const executionOptions = mcpOptions()
    expect(markHbsUserInputRequestedDuringTurn(executionOptions.permissionState)).toBe(true)
    const result = await executeCapability({
      capability: mcpCapability(),
      args: ARGS,
      sessionId: SESSION_ID,
      model: 'gpt-5.6-codex',
      reasoningEffort: 'high',
      workspacePath: WORKSPACE_ROOT,
    }, executionOptions)

    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      dispatch: { target: 'mcp-managed-runtime', handler: 'host-mcp-tool-call' },
    })
    expect(resolveAsset).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'calendar',
      environment: executionOptions.permissionState.environment,
    }))
    expect(callManagedMcpTool).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'calendar' }),
      'search_events',
      ARGS,
      expect.objectContaining({
        session: expect.objectContaining({ sessionId: SESSION_ID, isCurrent: expect.any(Function) }),
        requestMeta: {
          callId: 'call-mcp',
          threadId: SESSION_ID,
          'x-hbs-turn-metadata': expect.objectContaining({
            session_id: SESSION_ID,
            turn_id: 'turn-mcp-execution',
            auto_review_enabled: false,
            model: 'gpt-5.6-codex',
            reasoning_effort: 'high',
            user_input_requested_during_turn: true,
            workspaces: { [WORKSPACE_ROOT]: {} },
          }),
        },
      }),
    )
  })

  it('keeps MCP structured content and resource blobs structurally typed', async () => {
    const blob = 'AP+QAA=='
    const structuredContent = {
      events: [{ id: 'event-1', active: true }],
      preview: { mimeType: 'image/png', data: blob },
    }
    callManagedMcpTool.mockResolvedValueOnce({
      serverId: 'calendar',
      toolName: 'search_events',
      ok: true,
      status: 'ok',
      startedAt: '2026-08-20T00:00:00.000Z',
      durationMs: 1,
      result: {
        structuredContent,
        content: [{ type: 'resource', resource: { uri: 'memory://preview', mimeType: 'image/png', blob } }],
      },
      content: [{ type: 'resource', resource: { uri: 'memory://preview', mimeType: 'image/png', blob } }],
      errors: [],
    })

    const result = await executeCapability({
      capability: mcpCapability(),
      args: ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, mcpOptions())

    expect(result.output).toMatchObject({ data: { result: { structuredContent } } })
    const output = result.output as { data: { result: { structuredContent: typeof structuredContent } } }
    expect(output.data.result.structuredContent).toBe(structuredContent)
    expect(output.data.result.structuredContent.preview.data).toBe(blob)
    expect(output.data.result.structuredContent.preview.data).not.toBe(Buffer.from(blob, 'utf8').toString('base64'))
  })

  it('does not start the MCP server when strict Guardian review denies the call', async () => {
    strictReview.mockResolvedValue({
      status: 'denied',
      strictAutoReview: true,
      reasonCode: 'hbs_mcp_strict_auto_review_denied',
      message: 'Denied by Guardian.',
    })
    const result = await executeCapability({
      capability: mcpCapability(),
      args: ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, mcpOptions())

    expect(result).toMatchObject({
      ok: false,
      status: 'blocked',
      error: 'Denied by Guardian.',
      dispatch: { handler: 'mcp-strict-auto-review' },
    })
    expect(resolveAsset).toHaveBeenCalledOnce()
    expect(callManagedMcpTool).not.toHaveBeenCalled()
  })

  it.each(['timed_out', 'aborted', 'unavailable', 'denied'] as const)('returns a valid not-started result when MCP approval is %s', async status => {
    strictReview.mockResolvedValue({ status, reasonCode: `hbs_mcp_approval_${status}`, message: `Approval ${status}.` })
    const selected = mcpCapability()
    const result = await executeCapability({
      capability: selected,
      args: ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, mcpOptions())
    expect(isStrictRuntimeCapabilityExecutionResult(result, selected)).toBe(true)
    expect(result).toMatchObject({
      ok: false,
      status: status === 'denied' ? 'blocked' : 'failed',
      auditEvents: expect.arrayContaining([expect.objectContaining({ data: expect.objectContaining({ targetStarted: false }) })]),
    })
    expect(result.output).toMatchObject({
      data: {
        executed: false,
        targetStarted: false,
        approvalStatus: status,
        message: `Approval ${status}.`,
        reasonCode: `hbs_mcp_approval_${status}`,
        retryable: status === 'timed_out',
      },
    })
    expect(callManagedMcpTool).not.toHaveBeenCalled()
  })

  it('runs locally selected MCP tools through ordinary approval without enterprise cloud policy', async () => {
    const result = await executeCapability({
      capability: mcpCapability(),
      args: ARGS,
      sessionId: SESSION_ID,
      workspacePath: WORKSPACE_ROOT,
    }, mcpOptions())
    expect(result).toMatchObject({ ok: true, status: 'completed' })
    expect(strictReview).toHaveBeenCalledOnce()
    expect(callManagedMcpTool).toHaveBeenCalledOnce()
  })

  it.each(['approved', 'denied', 'aborted', 'timed_out'] as const)('releases browser observations after %s without waiting for cleanup to finish', async status => {
    let finishRelease!: () => void
    const release = vi.fn(() => new Promise<void>(resolve => { finishRelease = resolve }))
    const observation = { tabId: 'page', documentRevision: 1, url: 'https://example.test', element: null, targetToken: 'private-observation' }
    prepareBrowserAction.mockResolvedValue({
      evidence: { source: 'browser-owner-observation', engine: 'headless', action: 'browser_click', kind: 'interaction', page: null },
      observation,
      release,
    })
    const abort = new AbortController()
    strictReview.mockImplementation(async () => {
      if (status === 'aborted') abort.abort(new Error('user cancelled'))
      return { status, reasonCode: `approval_${status}`, message: `Approval ${status}.` }
    })
    try {
      const result = await executeCapability({
        capability: mcpCapability(),
        args: ARGS,
        sessionId: SESSION_ID,
        workspacePath: WORKSPACE_ROOT,
      }, { ...mcpOptions(), signal: abort.signal })
      expect(release).toHaveBeenCalledOnce()
      expect(result.ok).toBe(status === 'approved')
      if (status === 'approved') {
        expect(callManagedMcpTool).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ requestMeta: expect.objectContaining({ 'hbs.browser.actionObservation': observation }) }),
        )
      } else {
        expect(callManagedMcpTool).not.toHaveBeenCalled()
      }
    } finally { finishRelease?.() }
  })
})

describe('Host browser and desktop tool interruption recovery', () => {
  const SESSION_ID = 'session-browser-exec'

  function createAuthorizedCall(
    args: Record<string, unknown>,
    callId: string,
    tool: 'browser' | 'act' | 'observe' | 'window_manage' = 'browser',
    profileId: HbsBuiltInPermissionProfileId = ':workspace',
    modelTurn?: number,
  ) {
    const capability = createBuiltinCapability(tool)
    const state = createTurnPermission({
      sessionId: SESSION_ID,
      workspaceId: 'workspace-1',
      turnId: 'turn-1',
      profileId,
      approvalReviewer: 'user',
    })
    const providerToolCallIdentity = tool === 'window_manage' || modelTurn !== undefined
      ? 'hbs-harness-tool-invocation:v1:' + JSON.stringify([SESSION_ID, state.turnId, modelTurn ?? 1, callId, capability.id])
      : JSON.stringify(['msg-1', callId])
    const baselineGrant = issueHbsBaselineToolExecutionGrant({
      permissionState: state,
      providerToolCallIdentity,
      capabilityId: capability.id,
      args,
    })
    if (!baselineGrant) throw new Error('baseline_grant_unavailable')
    const executionContext = issueMainWorkspaceToolExecutionContext({
      workspaceId: state.workspaceId!,
      rootPath: WORKSPACE_ROOT,
      accessMode: 'workspace-write',
      revalidateRegistration: () => true,
      sessionId: SESSION_ID,
      actor: 'main-agent',
    })
    return {
      request: { capability, sessionId: SESSION_ID, args },
      options: { permissionState: state, executionContext, baselineGrant, providerToolCallIdentity },
    }
  }

  beforeEach(() => {
    performAction.mockReset()
    beginControl.mockReset()
    completeControl.mockReset()
  })

  it('keeps the same recording goal on the internal target lookup and the requested observation', async () => {
    const goals = await import('../sessions/chat-goal-controller')
    const goalSignal = new AbortController().signal
    const service = new desktop.ComputerUseService({ sidecarClient: new ComputerUseSidecarClient() })
    vi.spyOn(goals, 'currentChatGoalController')
    vi.mocked(goals.currentChatGoalController, { partial: true }).mockReturnValue({ resourceSignal: () => goalSignal })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const execute = vi.spyOn(service, 'executeTool').mockResolvedValue({ ok: true, data: { status: 'ok' } })
    try {
      const { request, options } = createAuthorizedCall({ window_id: 'hwnd:0x99' }, 'new-window', 'observe')
      expect((await executeCapability(request, options)).ok).toBe(true)
      expect(execute.mock.calls.map(([input]) => input.toolName)).toEqual(['window_manage', 'observe'])
      for (const [input] of execute.mock.calls) expect(input.goalSignal).toBe(goalSignal)
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it('can clear passive guides after losing the monitor grant without reopening a window or injecting input', async () => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    const clear = vi.spyOn(service, 'clearAnnotations').mockResolvedValue(true)
    const send = vi.spyOn(client, 'callTool').mockRejectedValue(new Error('unexpected input or observation'))
    try {
      for (const target of [{}, { window_id: 'monitor:primary' }]) {
        const { request, options } = createAuthorizedCall({ action: 'clear_annotations', ...target }, `clear-${clear.mock.calls.length}`, 'act')
        await executeCapability(request, options)
      }
      expect(clear).toHaveBeenCalledTimes(2)
      expect(clear).toHaveBeenCalledWith(SESSION_ID)
      const invalid = createAuthorizedCall({ action: 'click' }, 'missing', 'act')
      const result = await executeCapability(invalid.request, invalid.options)
      expect(result.output).toMatchObject({ data: { reasonCode: 'ERR_INVALID_ARGS' } })
      expect(send).not.toHaveBeenCalled()
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each(['completed', 'failed'] as const)('separates window list admission and sidecar latency without logging window data (%s)', async status => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    const events = vi.spyOn(diagnosticJournal, 'recordDiagnostic')
    const approval = status === 'completed' ? 87_000 : 250
    const response = status === 'completed' ? 250 : 87_000
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockImplementation(async () => { now += 5; return true })
    vi.spyOn(service, 'ensurePersistentElevationSynced').mockImplementation(async () => { now += 13 })
    vi.spyOn(desktopApproval, 'approveComputerUseAction').mockImplementation(async () => { now += approval })
    const send = vi.spyOn(client, 'callTool').mockImplementation(async (_name, args, options) => {
      expect(args).not.toHaveProperty('listTiming')
      now += 20
      options?.onRequestDispatched?.()
      now += response
      if (status === 'failed') throw new Error('sidecar_closed')
      return { content: [{ type: 'text', text: '{"status":"ok","windows":[]}' }], isError: false }
    })
    try {
      const { request, options } = createAuthorizedCall({ op: 'list', query: 'private-title' }, 'private-id', 'window_manage')
      const result = await executeCapability(request, options)
      expect(result.status).toBe(status)
      expect(send).toHaveBeenCalledOnce()
      const records = events.mock.calls.filter(([event]) => event.kind === 'desktop_timing')
      expect(records).toHaveLength(1)
      expect(JSON.stringify(records)).not.toContain('private-')
      expect(projectDiagnostic({ ...records[0]![0], time: Date.now() })).toMatchObject({
        kind: 'desktop_timing', tool: 'window_manage', call: diagnosticKey('private-id'), durationMs: 87_288, desktop_plugin_ms: 5,
        desktop_elevation_ms: 13, desktop_approval_ms: approval, sidecar_dispatch_ms: 20, sidecar_response_ms: response,
      })
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each(['openai', 'kimi_code'])('approves a %s point-only output against its immediately preceding visible crop', async provider => {
    const { createProviderImagePreparation } = await import('../../ai/provider-manager-image-preparation')
    const { prepareProviderImageWireRequest } = await import('../../providers/assets/provider-image-request-budget')
    const { createTestHarnessModelRequest, base64ImagePart, textPart, createTestToolCall, ONE_PIXEL_PNG_BASE64 } =
      await import('../../providers/test-support/harness-request-builder')
    const { desktopControllerIdentity } = await import('../../computer-use/desktop-controller-identity')
    const client = new ComputerUseSidecarClient()
    const service = desktop.installComputerUseService(new desktop.ComputerUseService({ sidecarClient: client }))
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    const approve = vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const window_id = 'hwnd:0x55'
    const win = { window_id, pid: 12345, foreground: true, title: 'Fixture', bounds_px: [0, 0, 900, 600], dpi: 144 }
    const region = [120, 100, 880, 900]
    let seq = 0
    const send = vi.spyOn(client, 'callTool').mockImplementation(async name => {
      const payload = name === 'window_manage' ? { status: 'ok', windows: [win] }
        : name === 'act' ? { status: 'ok', completed_steps: 1,
          post_observation: { snapshot_id: 'snap_' + ++seq, window_id, window_title: 'Fixture' } }
        : { status: 'ok', window_id, snapshot_id: 'snap_' + seq, crop_id: 'crop_' + seq, coordinate_space: 'normalized_1000',
          crop_box_norm: region, crop_image_size_px: [1, 1] }
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(payload) },
        ...(name === 'inspect_visual' ? [{ type: 'image' as const, data: ONE_PIXEL_PNG_BASE64, mimeType: 'image/png' }] : [])] }
    })
    const scope = createProviderImagePreparation()
    const modelId = provider === 'openai' ? 'gpt-6.1-terra' : 'k3.2-flash'
    const args = { point: [520, 340] }
    const body = { type: 'input_image', image_url: 'data:image/png;base64,' + ONE_PIXEL_PNG_BASE64 }
    let show = false
    const lease = scope.wrap({ release() {}, model: { async *stream(request) {
      await prepareProviderImageWireRequest(request, () => ({ input: show ? [body] : [] }))
      yield { type: 'tool_call', call: createTestToolCall('next', 'act', args) }
      yield { type: 'done', finishReason: 'tool_calls' }
    } } }, { provider, model: modelId, apiKey: 'test' }, { sessionId: SESSION_ID, modelIdentity: modelId })
    try {
      const base = createAuthorizedCall({}, 'first', 'act', ':workspace', 1)
      const identity = desktopControllerIdentity(SESSION_ID, 'turn-1', base.options.providerToolCallIdentity)
      await service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity })
      const first = await service.executeTool({ toolName: 'act', identity,
        args: { window_id, action: 'click', point: [200, 200], post_visual_region: region } })
      expect(first.data.post_visual).toMatchObject({ next_click: expect.any(String) })
      first.imageSidecar?.dispose()
      const request = createTestHarnessModelRequest({ sessionId: SESSION_ID, turnId: 'turn-1', modelId,
        messages: [{ role: 'tool', toolResult: { callId: 'first', toolName: 'act', status: 'completed', isError: false },
          content: [textPart(JSON.stringify({ ok: true, capabilityName: 'act', data: first.data })), base64ImagePart({ width: 1, height: 1 })] }] })
      const sample = async () => {
        for await (const event of lease.model!.stream(request)) expect(event.type).not.toBe('error')
      }
      const act = () => {
        const task = createAuthorizedCall(args, 'next', 'act', ':workspace', 2)
        return executeCapability(task.request, task.options)
      }
      await sample()
      expect((await act()).ok).toBe(false)
      expect(approve).not.toHaveBeenCalled()
      show = true
      await sample()
      const result = await act()
      expect(result.output).toMatchObject({ data: { post_visual: { crop_id: 'crop_2', next_click: expect.any(String) } } })
      expect(approve.mock.calls[0]?.[0].args).toEqual({ window_id, snapshot_id: 'snap_1', crop_id: 'crop_1', action: 'click',
        ...args, post_visual_region: region })
      expect(send.mock.calls.filter(([name]) => name === 'act').at(-1)?.[1]).toMatchObject({
        window_id, snapshot_id: 'snap_1', crop_id: 'crop_1', action: 'click', point: args.point, _foreground_only: true })
      expect((await act()).ok).toBe(false)
      expect(approve).toHaveBeenCalledOnce()
    } finally {
      lease.release()
      scope.dispose()
      await desktop.resetComputerUseServiceForTesting()
      vi.restoreAllMocks()
    }
  })

  it('resolves a short control reference before approval and refuses to retarget it after a fresh observation', async () => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue(undefined)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    const { desktopControllerIdentity } = await import('../../computer-use/desktop-controller-identity')
    const window_id = 'hwnd:0x11'
    let sequence = 0
    const send = vi.spyOn(client, 'callTool').mockImplementation(async name => {
      if (name !== 'observe') return { content: [{ type: 'text', text: '{"status":"ok"}' }], isError: false }
      const snapshot_id = 'snap_' + ++sequence
      return { content: [
        { type: 'text', text: JSON.stringify({ status: 'ok', snapshot_id, window_id, window_title: 'sample', mode_used: 'skeleton' }) },
        { type: 'text', text: '@' + snapshot_id + ':1 [button] [10,20,40,60] <untrusted_ui_content>Save</untrusted_ui_content>' },
      ], isError: false }
    })
    const observe = () => service.executeTool({ toolName: 'observe', args: { window_id, mode: 'skeleton' },
      identity: desktopControllerIdentity(SESSION_ID, 'turn-1', 'observe') })
    const approval = vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const run = (id: string) => {
      const { request, options } = createAuthorizedCall({ action: 'click', target_ref: '@1' }, id, 'act')
      return executeCapability(request, options)
    }
    try {
      await observe()
      await run('current')
      expect(approval.mock.calls[0]?.[0].args).toMatchObject({ window_id, snapshot_id: 'snap_1', target_ref: '@1' })
      expect(send.mock.calls[1]?.[1]).toMatchObject({ window_id, snapshot_id: 'snap_1', target_ref: '@1' })
      await observe()
      approval.mockImplementationOnce(async () => { await observe() })
      const expired = await run('changed')
      expect(expired.output).toMatchObject({ data: { reasonCode: 'ERR_STALE_REF' } })
      expect(send.mock.calls.filter(([name]) => name === 'act')).toHaveLength(1)
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it('never sends superseded clicks after approval or suggests replaying an interrupted sequence', async () => {
    const { livePerception } = await import('../../voice/live-perception-coordinator')
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    const { callId } = await livePerception.start({ sessionId: SESSION_ID, rootSessionId: SESSION_ID, actorKind: 'chat', actorLabel: 'test' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    const approve = vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const send = vi.spyOn(client, 'callTool').mockImplementation(async name => {
      const payload = name === 'window_manage' ? { windows: [] } : { status: 'error', error_code: 'ERR_STALE_REF',
        completed_steps: 1, delivery: 'not_delivered', retry: 'unsafe', targetStarted: true }
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: name === 'act' }
    })
    const run = (id: string) => {
      const { request, options } = createAuthorizedCall({ window_id: 'hwnd:0x11',
        batch: [{ action: 'click', point: [20, 30] }, { action: 'click', point: [50, 60] }] }, id, 'act')
      return executeCapability(request, options)
    }
    try {
      livePerception.beginDesktopDecision(SESSION_ID)
      approve.mockImplementationOnce(async () => {
        livePerception.supersedeDesktopDecision(SESSION_ID)
        livePerception.beginDesktopDecision(SESSION_ID)
      })
      expect((await run('old')).output).toMatchObject({ data: { error_code: 'ERR_ACTION_SUPERSEDED', targetStarted: false } })
      expect(send.mock.calls.map(c => c[0])).toEqual(['window_manage'])
      const partial = await run('new')
      expect(partial.recoveryPolicy).toMatchObject({ retryable: false, modelInstruction: expect.stringContaining('completed_steps') })
      expect(send.mock.calls.filter(c => c[0] === 'act')).toHaveLength(1)
    } finally {
      livePerception.end(callId!)
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each([
    { error_code: 'ERR_CANCELLED', completed_steps: 1, delivery: 'not_delivered' },
    { error_code: 'ERR_STALE_REF', completed_steps: 1, delivery: 'delivered_verified' },
    { error_code: 'ERR_UIPI_ELEVATION_REQUIRED', completed_steps: 1, delivery: 'not_delivered' },
    { error_code: 'ERR_UIPI_ELEVATION_REQUIRED', completed_steps: 0, delivery: 'not_delivered', sideEffectUnknown: true },
    { error_code: 'ERR_UIPI_ELEVATION_REQUIRED', completed_steps: 0, delivery: 'not_delivered', targetStarted: true },
    { error_code: 'ERR_UIPI_ELEVATION_REQUIRED', completed_steps: 0, delivery: 'not_delivered', executed: true },
    { error_code: 'ERR_STALE_REF', completed_steps: 0, delivery: 'delivered_unverified', sideEffectUnknown: true },
  ])('preserves desktop progress over a conflicting retry hint ($error_code, $delivery, %#)', async receipt => {
    const service = new desktop.ComputerUseService({ sidecarClient: new ComputerUseSidecarClient() })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    vi.spyOn(service, 'isElevationSupported').mockReturnValue(true)
    vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue({
      requestBuiltinTool: vi.fn(),
    } as unknown as settingsApprovalHost.SettingsApprovalHost)
    const elevate = vi.spyOn(desktopApproval, 'approveComputerUseUacElevation')
    const execute = vi.spyOn(service, 'executeTool').mockImplementation(async input => input.toolName === 'window_manage'
      ? { ok: true, data: { windows: [] } }
      : { ok: false, errorCode: receipt.error_code, data: { ...receipt, retryable: true, retry: 'safe' } })
    try {
      const call = createAuthorizedCall({ window_id: 'hwnd:0x11', batch: [
        { action: 'click', point: [20, 30] }, { action: 'click', point: [50, 60] },
      ] }, 'partial-progress', 'act')
      const result = await executeCapability(call.request, call.options)
      expect(result.recoveryPolicy?.retryable).toBe(false)
      expect(result.output).toMatchObject({ data: { ...receipt, retryable: false } })
      if (!('sideEffectUnknown' in receipt)) {
        expect(result.output).toMatchObject({ data: { targetStarted: true, executed: true } })
        expect(result.auditEvents[0]?.data).toEqual({ targetStarted: true })
      } else {
        expect(result.output).not.toHaveProperty('data.executed')
        expect(result.auditEvents[0]?.data).toEqual({ sideEffectUnknown: true, delivery: receipt.delivery })
      }
      expect(execute.mock.calls.filter(([input]) => input.toolName === 'act')).toHaveLength(1)
      expect(elevate).not.toHaveBeenCalled()
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.runIf(process.platform === 'win32')('keeps a completed click when the requested follow-up observation fails', async () => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const send = vi.spyOn(client, 'callTool').mockImplementation(async name => {
      if (name === 'observe') throw new Error('window closed')
      const data = name === 'window_manage' ? { windows: [] } : { status: 'ok', delivery: 'delivered_verified', completed_steps: 1 }
      return { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }] }
    })
    try {
      const call = createAuthorizedCall({ window_id: 'hwnd:0x11', action: 'click', point: [25, 40],
        post_wait: { until: 'stable', ms: 300 } }, 'post-observation-failed', 'act')
      const result = await executeCapability(call.request, call.options)
      expect(result.ok).toBe(true)
      expect(result.output).toMatchObject({ data: {
        delivery: 'delivered_verified', completed_steps: 1, observation_required: true, wait_result: 'unconfirmed', retry: 'unsafe',
      } })
      expect(send.mock.calls.map(([name]) => name)).toEqual(['window_manage', 'act', 'observe'])
      expect(result.auditEvents[0]?.data).toEqual({ targetStarted: true })
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it('preserves a delivered click when its post-action image cannot reach the model', async () => {
    const { createProviderImageSidecar } = await import('../../providers/assets/provider-image-sidecar')
    const { ONE_PIXEL_PNG_BASE64 } = await import('../../providers/test-support/harness-request-builder')
    const image = createProviderImageSidecar(Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64'))
    const service = new desktop.ComputerUseService({ sidecarClient: new ComputerUseSidecarClient() })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(desktopApproval, 'approveComputerUseAction').mockResolvedValue(undefined)
    const execute = vi.spyOn(service, 'executeTool').mockImplementation(async input => input.toolName === 'window_manage'
      ? { ok: true, data: { windows: [] } }
      : { ok: true, data: { delivery: 'delivered_verified', completed_steps: 1, post_observation: { snapshot_id: 'retired' } }, imageSidecar: image })
    try {
      const call = createAuthorizedCall({ window_id: 'hwnd:0x11', action: 'click', point: [25, 40] }, 'image-failed', 'act')
      const result = await executeCapability(call.request, { ...call.options, onProviderMediaReady: () => { throw new Error('image_failed') } })
      expect(result.ok).toBe(false)
      expect(result.output).toMatchObject({ data: {
        delivery: 'delivered_verified', completed_steps: 1, targetStarted: true, executed: true, retryable: false,
      } })
      expect(result.output).not.toHaveProperty('data.post_observation')
      expect(result.recoveryPolicy?.retryable).toBe(false)
      expect(result.auditEvents[0]?.data).toEqual({ targetStarted: true })
      expect(image.takeBase64()).toBeNull()
      expect(execute.mock.calls.filter(([input]) => input.toolName === 'act')).toHaveLength(1)
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each(['stop during approval', 'stop after dispatch', 'abort after dispatch', 'focus denied', 'uipi elevation required'] as const)(
    'preserves desktop delivery and user intent on %s', async (phase) => {
      const client = new ComputerUseSidecarClient()
      const service = new desktop.ComputerUseService({ sidecarClient: client })
      const controller = new AbortController()
      vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
      vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue(undefined)
      vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
      vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
      const approval = vi.spyOn(desktopApproval, 'approveComputerUseAction').mockImplementation(async () => {
        if (phase === 'stop during approval') await service.stop(SESSION_ID)
      })
      const send = vi.spyOn(client, 'callTool').mockImplementation(async (name, _args, options) => {
        if (name === 'window_manage') return { content: [{ type: 'text', text: '{"windows":[]}' }], isError: false }
        options?.onRequestDispatched?.()
        if (phase === 'focus denied') return {
          content: [{ type: 'text', text: '{"status":"error","error_code":"ERR_FOCUS_DENIED","delivery":"not_delivered","retry":"safe"}' }],
          isError: true,
        }
        if (phase === 'uipi elevation required') return {
          content: [{ type: 'text', text: '{"status":"error","error_code":"ERR_UIPI_ELEVATION_REQUIRED","delivery":"not_delivered","retry":"unsafe"}' }],
          isError: true,
        }
        if (phase === 'abort after dispatch') controller.abort()
        else await service.stop(SESSION_ID)
        throw new Error('cancelled')
      })
      try {
        const { request, options } = createAuthorizedCall({ action: 'click', window_id: 'hwnd:0x11', point: [50, 50] }, phase, 'act')
        const result = await executeCapability(request, { ...options, signal: controller.signal })
        expect(approval).toHaveBeenCalledOnce()
        if (phase === 'stop during approval') {
          expect(send.mock.calls.map(([name]) => name)).toEqual(['window_manage'])
          expect(service.getState().status).toBe('idle')
          expect(result.status).toBe('blocked')
          expect(result.output).toMatchObject({
            data: { reasonCode: 'computer_use_stopped_by_user', targetStarted: false, executed: false },
          })
          return
        }
        expect(send.mock.calls.map(([name]) => name)).toEqual(['window_manage', 'act'])
        if (phase === 'focus denied') {
          expect(result.output).toMatchObject({ data: { executed: false, retryable: false, error_code: 'ERR_FOCUS_DENIED' } })
          expect(result.recoveryPolicy).toMatchObject({ action: 'stop_desktop_action', modelInstruction: expect.stringContaining('activate') })
          return
        }
        if (phase === 'uipi elevation required') {
          expect(result.output).toMatchObject({ data: { executed: false, retryable: false, error_code: 'ERR_UIPI_ELEVATION_REQUIRED' } })
          expect(result.recoveryPolicy).toMatchObject({
            severity: 'blocked',
            action: 'stop_desktop_action',
            modelInstruction: expect.stringContaining('Windows UIPI'),
          })
          return
        }
        const delivery = { sideEffectUnknown: true, delivery: 'delivered_unverified' }
        const reasonCode = phase === 'stop after dispatch' ? 'computer_use_stopped_by_user' : 'computer_use_cancelled_in_flight'
        expect(result.output).toMatchObject({ data: { ...delivery, retryable: false, reasonCode } })
        expect(result.output).not.toHaveProperty('data.executed')
        expect(result.output).not.toHaveProperty('data.targetStarted')
        expect(result.auditEvents[0]?.data).toEqual(delivery)
        expect(result.recoveryPolicy?.action).toBe('stop_desktop_action')
      } finally {
        await service.shutdown()
        vi.restoreAllMocks()
      }
    },
  )

  it('asks once for a Wayland control share and reuses it for observations and clicks in full access', async () => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    const requestBuiltinTool = vi.fn().mockResolvedValue({ approved: true })
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue({
      requestBuiltinTool, hasPendingUserApproval: () => false,
    } as unknown as settingsApprovalHost.SettingsApprovalHost)
    const window_id = 'portal:abcd'
    const send = vi.spyOn(client, 'callTool').mockImplementation(async name => ({
      content: [{ type: 'text', text: JSON.stringify(name === 'window_manage'
        ? { status: 'ok', target_window: { window_id, shared_desktop: true, pointer: true } }
        : { status: 'ok', window_id, shared_desktop: true, delivery: 'delivered_verified' }) }],
      isError: false,
    }))
    const run = async (tool: 'window_manage' | 'observe' | 'act', args: Record<string, unknown>) => {
      const { request, options } = createAuthorizedCall(args, 'portal-' + send.mock.calls.length, tool, ':danger-full-access')
      const result = await executeCapability(request, options)
      expect(result.ok, JSON.stringify(result.output)).toBe(true)
    }
    try {
      await run('window_manage', { op: 'share', source: 'window', access: 'control' })
      for (let i = 0; i < 2; i++) {
        await run('observe', { window_id })
        await run('act', { window_id, action: 'click', point: [50, 50] })
      }
      expect(requestBuiltinTool).toHaveBeenCalledOnce()
      expect(requestBuiltinTool.mock.calls[0]?.[0]).toMatchObject({ tool: 'window_manage', requireDecision: true })
      expect(send.mock.calls.map(([name]) => name)).toEqual(['window_manage', 'observe', 'act', 'observe', 'act'])
      for (const [, args] of send.mock.calls.slice(1)) expect(args).toMatchObject({ window_id, allow_protected_host_window: true })
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it('controls a regular Windows window on first use with full access and no approval or UAC request', async () => {
    const client = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({ sidecarClient: client })
    const requestBuiltinTool = vi.fn()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)
    vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue({
      requestBuiltinTool,
      hasPendingUserApproval: () => false,
    } as unknown as settingsApprovalHost.SettingsApprovalHost)
    const elevation = vi.spyOn(service, 'requestElevation').mockRejectedValue(new Error('unexpected UAC'))
    const send = vi.spyOn(client, 'callTool').mockImplementation(async (name) => ({
      content: [{ type: 'text', text: JSON.stringify(name === 'window_manage'
        ? { status: 'ok', windows: [{ window_id: 'hwnd:0x401', title: 'Notes', exe_name: 'notepad.exe', elevated: false }] }
        : { status: 'ok', delivery: 'delivered_verified' }) }],
      isError: false,
    }))
    try {
      const { request, options } = createAuthorizedCall(
        { action: 'click', window_id: 'hwnd:0x401', point: [50, 50] }, 'ordinary-window', 'act', ':danger-full-access',
      )
      const result = await executeCapability(request, options)
      expect(result.ok).toBe(true)
      expect(send.mock.calls.map(([name]) => name)).toEqual(['window_manage', 'act'])
      expect(requestBuiltinTool).not.toHaveBeenCalled()
      expect(elevation).not.toHaveBeenCalled()
      expect(service.isElevationGranted(SESSION_ID)).toBe(false)
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each(['once', 'session', 'persistent'] as const)('handles on-demand Windows elevation (%s) and UAC cancellation', async (scope) => {
    const profileId = scope === 'session' ? ':danger-full-access' : ':workspace'
    const standardClient = new ComputerUseSidecarClient()
    const elevatedClient = new ComputerUseSidecarClient()
    const service = new desktop.ComputerUseService({
      sidecarClient: standardClient,
      elevatedSidecarClient: elevatedClient,
    })
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(desktop, 'getComputerUseService').mockReturnValue(service)
    vi.spyOn(desktopPlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'isComputerUsePluginReady').mockReturnValue(true)
    vi.spyOn(desktopPlugin, 'ensureComputerUsePlugin').mockResolvedValue(true)

    const requestBuiltinTool = vi.fn(async (input: settingsApprovalHost.BuiltinToolApprovalInput) => {
      if (scope === 'persistent' && input.sessionRemember?.kind === 'desktop_uac_elevation') {
        input.sessionRemember.onRememberSession()
      }
      return { approved: true as const }
    })
    vi.spyOn(settingsApprovalHost, 'currentSettingsApprovalHost').mockReturnValue({
      requestBuiltinTool,
      hasPendingUserApproval: () => false,
    } as unknown as settingsApprovalHost.SettingsApprovalHost)

    const elevation = vi.spyOn(service, 'requestElevation')
    const standardSend = vi.spyOn(standardClient, 'callTool').mockImplementation(async (name) => {
      if (name === 'window_manage') {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              status: 'ok',
              windows: [{
                window_id: 'hwnd:0x400',
                title: 'Antigravity',
                exe_name: 'Antigravity.exe',
                class_name: 'Chrome_WidgetWin_1',
                elevated: true,
              }],
            }),
          }],
          isError: false,
        }
      }
      throw new Error('standard client must not execute elevated act')
    })

    const elevatedSend = vi.spyOn(elevatedClient, 'callTool').mockImplementation(async (name) => {
      if (name === 'window_manage') {
        return { content: [{ type: 'text', text: '{"status":"ok","windows":[]}' }], isError: false }
      }
      return {
        content: [{ type: 'text', text: '{"status":"ok","delivery":"delivered_verified"}' }],
        isError: false,
      }
    })

    try {
      const { request, options } = createAuthorizedCall(
        { action: 'click', window_id: 'hwnd:0x400', point: [50, 50] },
        'uac-elevate-success',
        'act',
        profileId,
      )
      const result = await executeCapability(request, options)
      expect(result.ok).toBe(true)
      expect(elevation).toHaveBeenCalledWith(expect.objectContaining({ scope, rootSessionId: SESSION_ID }))
      if (scope === 'session') {
        expect(requestBuiltinTool).not.toHaveBeenCalled()
        const next = createAuthorizedCall(request.args, 'uac-same-session', 'act', profileId)
        expect((await executeCapability(next.request, next.options)).ok).toBe(true)
        expect(elevation).toHaveBeenCalledOnce()
        expect(service.isElevationGranted('other-session')).toBe(false)
        expect(service.getState().elevationInstalled).toBe(false)
      } else {
        expect(requestBuiltinTool).toHaveBeenCalledWith(expect.objectContaining({
          requireDecision: true,
          forceUser: true,
          arguments: expect.objectContaining({ uacElevationPrompt: true }),
        }))
      }
      expect(standardSend).toHaveBeenCalledWith('window_manage', expect.anything(), expect.anything())
      expect(elevatedSend).toHaveBeenCalledWith('act', expect.anything(), expect.anything())
      expect(service.isElevationGranted(SESSION_ID)).toBe(scope !== 'once')
      expect(service.getState().elevationPersistent).toBe(scope === 'persistent')

      // Per-session cleanup must not revoke persistent elevation.
      await service.revokeElevation(SESSION_ID)
      expect(service.isElevationGranted(SESSION_ID)).toBe(scope === 'persistent')

      // Explicit global revocation clears persistent elevation.
      await service.revokeElevation()
      expect(service.isElevationGranted(SESSION_ID)).toBe(false)
      expect(service.getState().elevationPersistent).toBe(false)

      elevatedSend.mockRejectedValueOnce(new Error('computer_use_uac_cancelled'))
      const cancelCall = createAuthorizedCall(
        { action: 'click', window_id: 'hwnd:0x400', point: [50, 50] },
        'uac-elevate-cancel',
        'act',
        profileId,
      )
      const cancelled = await executeCapability(cancelCall.request, cancelCall.options)
      expect(cancelled.status).toBe('blocked')
      expect(service.isElevationGranted(SESSION_ID)).toBe(false)
      expect(cancelled.output).toMatchObject({
        data: { error_code: 'ERR_UIPI_ELEVATION_CANCELLED', executed: false, retryable: false },
      })
      expect(cancelled.recoveryPolicy).toMatchObject({
        severity: 'blocked',
        action: 'stop_desktop_action',
      })
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })

  it.each([
    ['snapshot', { action: 'snapshot', tabId: 'tab-1' }, 'browser_automation_interrupted'],
    ['wait', { action: 'wait', tabId: 'tab-1', locator: { text: 'Credentials' } }, 'browser_automation_interrupted'],
    ['wait_timeout', { action: 'wait', tabId: 'tab-1', locator: { text: 'Credentials' } }, 'browser_action_target_unavailable'],
  ] as const)('maps failed read-only %s (%s) to executed=false and retryable=true instead of unknown side effects', async (label, args, reasonCode) => {
    performAction.mockResolvedValueOnce({
      tabId: 'tab-1',
      action: args.action,
      currentUrl: 'https://console.cloud.google.com/',
      ok: false,
      executed: false,
      outcome: 'unknown',
      reasonCode,
      error: `Failed with ${reasonCode}`,
    })
    const { request, options } = createAuthorizedCall(args, `call-${label}`)
    const raw = await executeHostBrowserTool(request, options)
    const mapped = mapRuntimeCapabilityExecutionResultToHarnessToolResult(raw, { hostToolIntentRef: `intent-${label}` })
    expect(mapped).toMatchObject({ status: 'failed', executed: false, retryable: true, userActionRequired: false })
    expect(completeControl).toHaveBeenCalledWith('tab-1', options.providerToolCallIdentity, false)
  })

  it.each([
    [{}, 'browser_locator_invalid', 'Omit postSnapshot'],
    [{ role: 'heading', text: 'Total' }, 'browser_locator_invalid', 'exactly one of role, label, text or selector'],
    [{ text: 'Total', frames: [''] }, 'browser_locator_frames_invalid', 'non-empty iframe selectors'],
  ] as const)('returns a correction before dispatch for a malformed postSnapshot %j', async (postSnapshot, code, hint) => {
    const { request, options } = createAuthorizedCall({ action: 'wait', tabId: 'tab-1', waitMs: 5000, postSnapshot }, 'bad-region')
    const result = await executeHostBrowserTool(request, options)
    expect(performAction).not.toHaveBeenCalled()
    expect(result.output).toMatchObject({ data: { reasonCode: code, outcome: 'not-started', executed: false, targetStarted: false } })
    expect(result.recoveryPolicy).toMatchObject({ retryable: true, modelInstruction: expect.stringContaining(hint) })
  })

  it.each([false, true])('completes handoff only when the snapshot was returned (observed=%s)', async observed => {
    const args = { action: 'snapshot', tabId: 'tab-1' }
    const { request, options } = createAuthorizedCall(args, 'read')
    performAction.mockResolvedValueOnce({ ...args, ok: true, executed: observed,
      ...(observed ? { outcome: 'completed', snapshot: '- heading "Ready"' } : { outcome: 'pending' }) })
    expect((await executeHostBrowserTool(request, options)).ok).toBe(true)
    expect(completeControl).toHaveBeenCalledWith('tab-1', options.providerToolCallIdentity, observed)
  })

  it('keeps interrupted side-effectful click with unknown outcome non-retryable', async () => {
    const args = { action: 'click', tabId: 'tab-1', locator: { role: 'button', name: 'Create' } }
    performAction.mockResolvedValueOnce({
      tabId: 'tab-1',
      action: 'click',
      currentUrl: 'https://console.cloud.google.com/',
      ok: false,
      executed: false,
      outcome: 'unknown',
      reasonCode: 'browser_automation_interrupted',
      error: 'Interrupted after dispatch',
    })
    const { request, options } = createAuthorizedCall(args, 'call-click-unknown')
    const raw = await executeHostBrowserTool(request, options)
    expect(raw.recoveryPolicy?.code).toBe('browser_action_outcome_unknown')
    const mapped = mapRuntimeCapabilityExecutionResultToHarnessToolResult(raw, { hostToolIntentRef: 'intent-click-unknown' })
    expect(mapped).toMatchObject({ status: 'failed', executed: true, retryable: false })
  })
})
