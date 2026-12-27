// SPDX-License-Identifier: MPL-2.0
import {
  classifyHbsCommandApprovalFailure,
  projectHbsCommandApprovalReviewerFailure,
} from '@shared/commands/commandApprovalFailure'
import {
  createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE,
} from '@shared/commands/runtimeCommandPolicyRootRecovery'
import { projectHbsCommandApprovalEvidence } from '@shared/permissions/commandApprovalEvidence'
import { browserActionTargetNotStarted, prepareBrowserMcpAction } from '../../browser/browser-mcp-action-evidence'
import type {
  RuntimeCapabilityAuditEvent,
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
  RuntimeRunCommandDecision,
} from '@shared/runtime/runtimeCapabilityExecution'
import { createRuntimeRecoveryPolicy, RecoveryPolicyError } from '@shared/runtime/recoveryPolicy'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { isDirectApiHostWorkspaceBoundRuntimeCapabilityName } from '../../ai/direct-api-host-tools/runtime-capability-exposure'
import {
  createDecodedProviderImageSidecar,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'
import type { HbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { consumeHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import type { HbsCommandApprovalRequester } from '../../tools/permissions/command-approval-request'
import {
  orchestrateHbsToolExecution,
} from '../../tools/permissions/tool-orchestrator'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import {
  revalidateHbsTurnPermissionStateFilesystem,
  wasHbsUserInputRequestedDuringTurn,
} from '../../tools/permissions/turn-permission-state'
import {
  requestHbsMcpToolApproval,
} from '../../tools/mcp/mcp-strict-auto-review'
import { callManagedMcpTool } from '../../tools/mcp/mcp-server-lifecycle'
import {
  resolveProviderNeutralCommandTaskControl,
  resolveProviderNeutralCommandUnifiedExecControl,
} from '../../tools/runtime-command/provider-neutral-command-executor'
import { registerManagedTaskService } from '../../tools/runtime-command/managed-task-service-registry'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { getDb } from '../../persistence/database/app-database'
import { executeRuntimeCommandTaskOutput } from '../../tools/runtime-command/runtime-command-task-output'
import {
  executeRuntimeCommandUnifiedWriteStdin,
  generateRuntimeCommandUnifiedExecChunkId,
  projectRuntimeCommandUnifiedExecInitialPage,
} from '../../tools/runtime-command/runtime-command-unified-exec-session'
import { acknowledgeRuntimeCommandTaskNotifications } from '../../tools/runtime-command/runtime-task-notification-queue'
import {
  executeMainOwnedWorkspaceCapability,
  readMainOwnedWorkspaceFileMutationFailure,
  type MainOwnedWorkspaceFileMutationEffectCommittedCallback,
} from '../../tools/workspace-files/main-owned-workspace-capability-executor'
import { getWorkspaceFilesystemAuthorityPort } from '../../workspace/files/workspace-filesystem-authority-port'
import {
  createHostMcpAssetProvenance,
  resolveHostMcpServerToolBinding,
  revalidateHostMcpServerToolBinding,
  type HostMcpServerToolBinding,
} from '../mcp/mcp-host-asset-registry'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { deliverMcpAppUiArtifact } from '../../gen-ui/mcp-app-bridge'
import { executeHostBrowserTool } from './runtime-browser-tool-executor'
import { executeHostComputerUseTool } from './runtime-computer-use-tool-executor'
import { executeHostModalityTool } from './runtime-modality-tool-executor'
import { executeHostWebTool } from './runtime-web-tool-executor'

export const RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE = 'runtime_capability_not_registered'

function resolveMcpProviderCallId(providerToolCallIdentity: string): string {
  try {
    const parsed = JSON.parse(providerToolCallIdentity) as unknown
    if (
      Array.isArray(parsed)
      && parsed.length === 2
      && parsed.every((value) => typeof value === 'string')
      && parsed[1].trim()
    ) return parsed[1]
  } catch {
    // Non-JSON Host identities are already bounded by the baseline Grant.
  }
  return providerToolCallIdentity
}

export interface RuntimeCapabilityExecutionOptions {
  onSearchProgress?: (progress: import('@shared/workspace/workspaceSearchProgress').WorkspaceSearchProgress) => void
  onImageGenerationProgress?: (progress: import('@shared/tools/toolCallProgress').ImageGenerationToolProgress) => void
  videoInvocation?: { callId: string; turnId: string; modelTurn: number } | undefined
  onVideoGenerationProgress?: (progress: import('@shared/tools/toolCallProgress').VideoGenerationToolProgress) => void
  waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  onFileMutationTargetStart?: () => void
  /** Exact source captured when Main discovered this turn's MCP tool schema. */
  mcpBinding?: HostMcpServerToolBinding
  signal?: AbortSignal
  /** Exact Main-only references. They must never enter the request or Provider wire. */
  permissionState?: Readonly<HbsTurnPermissionState>
  baselineGrant?: Readonly<HbsBaselineToolExecutionGrant>
  executionContext?: Readonly<ToolExecutionContext>
  providerToolCallIdentity?: string
  requestCommandApproval?: HbsCommandApprovalRequester
  onProviderMediaReady?: (sidecar: ProviderImageSidecar) => void
  onFileMutationEffectCommitted?: MainOwnedWorkspaceFileMutationEffectCommittedCallback
}

function now(): string {
  return new Date().toISOString()
}

function createAuditEvent(
  request: RuntimeCapabilityExecutionRequest,
  phase: RuntimeCapabilityAuditEvent['phase'],
  severity: RuntimeCapabilityAuditEvent['severity'],
  timestamp: string,
  reason: string,
  data?: Record<string, unknown>,
): RuntimeCapabilityAuditEvent {
  return {
    id: `cap-event-${Date.parse(timestamp).toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    capabilityId: request.capability.id,
    capabilityName: request.capability.name,
    phase,
    timestamp,
    severity,
    reason,
    ...(data ? { data } : {}),
  }
}

/**
 * Routes explicitly registered Host capabilities to their owned execution
 * boundary. Any remaining capability fails closed as unregistered; this
 * fallback never substitutes Command, MCP, browser, or another tool family.
 */
export async function executeCapability(
  request: RuntimeCapabilityExecutionRequest,
  options: RuntimeCapabilityExecutionOptions = {},
): Promise<RuntimeCapabilityExecutionResult> {
  if (request.capability.name === 'browser' || request.capability.name === 'present_browser') return executeHostBrowserTool(request, options)
  if (request.capability.kind === 'builtin.tool' && (isComputerUseToolName(request.capability.name) || request.capability.name === 'live_watch')) return executeHostComputerUseTool(request, options)
  if (request.capability.name === 'web_search' || request.capability.name === 'web_fetch') {
    return executeHostWebTool(request, options)
  }
  if (
    request.capability.name === 'generate_audio' || request.capability.name === 'generate_3d' || request.capability.name === 'generate_video' || request.capability.name === 'generate_image'
    || request.capability.name === 'transcribe_media'
  ) {
    return executeHostModalityTool(request, options)
  }
  if (
    request.capability.name === 'run_command'
    && options.permissionState
    && options.baselineGrant
    && options.executionContext
    && options.providerToolCallIdentity
  ) {
    return await executeHostRunCommand(request, {
      permissionState: options.permissionState,
      baselineGrant: options.baselineGrant,
      executionContext: options.executionContext,
      providerToolCallIdentity: options.providerToolCallIdentity,
      ...(options.requestCommandApproval
        ? { requestCommandApproval: options.requestCommandApproval }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
  if (
    request.capability.kind === 'mcp.tool'
    && options.permissionState
    && options.baselineGrant
    && options.executionContext
    && options.providerToolCallIdentity
  ) {
    return await executeHostMcpTool(request, {
      ...(options.mcpBinding ? { mcpBinding: options.mcpBinding } : {}),
      permissionState: options.permissionState,
      baselineGrant: options.baselineGrant,
      executionContext: options.executionContext,
      providerToolCallIdentity: options.providerToolCallIdentity,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }
  if (request.capability.name === 'task_output' && options.executionContext) {
    return await executeCommandContinuation(request, options.executionContext, options.signal)
  }
  if (
    request.capability.name !== 'run_command'
    && isDirectApiHostWorkspaceBoundRuntimeCapabilityName(request.capability.name)
  ) {
    return await executeMainOwnedStructuredWorkspaceTool(request, options)
  }
  const startedAt = now()
  const reason = 'No Host execution route is registered for this runtime capability.'
  const recoveryPolicy = createRuntimeRecoveryPolicy({
    code: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: 'blocked',
    retryable: false,
    action: 'stop_unregistered_capability',
    title: 'Runtime capability not registered',
    summary: reason,
    modelInstruction: 'Do not retry this Host capability or attempt an equivalent command or MCP call.',
    userMessage: reason,
    suggestions: ['continue_without_unregistered_capability'],
    details: {
      reasonCode: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
      capabilityKind: request.capability.kind,
    },
  })
  const completedAt = now()
  const runtimeDecision: RuntimeRunCommandDecision | undefined = request.capability.name === 'run_command'
    ? {
        toolName: 'run_command',
        outcome: 'unavailable',
        reasonCode: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
        reason,
      }
    : undefined
  const auditEvents: RuntimeCapabilityAuditEvent[] = [
    createAuditEvent(request, 'requested', 'info', startedAt, 'Capability execution requested.'),
    createAuditEvent(request, 'tool.failed', 'warn', completedAt, reason, {
      reasonCode: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
      targetStarted: false,
    }),
  ]

  return {
    ok: false,
    status: 'unsupported',
    capabilityId: request.capability.id,
    capabilityName: request.capability.name,
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    output: {
      ok: false,
      toolName: request.capability.name,
      data: {
        status: 'unavailable',
        reasonCode: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
      },
    },
    error: reason,
    recoveryPolicy,
    ...(runtimeDecision ? { runtimeDecision } : {}),
    dispatch: {
      target: 'unsupported',
      handler: RUNTIME_CAPABILITY_NOT_REGISTERED_REASON_CODE,
      ...(request.capability.kind === 'mcp.tool'
        ? {
            toolName: request.capability.name,
            serverId: request.capability.sourceRef.id,
          }
        : { command: request.capability.name }),
      ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
    },
    auditEvents,
  }
}

async function executeHostMcpTool(
  request: RuntimeCapabilityExecutionRequest,
  options: Required<Pick<
    RuntimeCapabilityExecutionOptions,
    | 'permissionState'
    | 'baselineGrant'
    | 'executionContext'
    | 'providerToolCallIdentity'
  >> & Pick<RuntimeCapabilityExecutionOptions, 'signal' | 'mcpBinding'>,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = now()
  const auditEvents: RuntimeCapabilityAuditEvent[] = [
    createAuditEvent(request, 'requested', 'info', startedAt, 'MCP tool execution requested.'),
  ]
  const unavailable = (reasonCode: string, message: string): RuntimeCapabilityExecutionResult => {
    const completedAt = now()
    auditEvents.push(createAuditEvent(
      request,
      'tool.failed',
      'warn',
      completedAt,
      message,
      { reasonCode, targetStarted: false },
    ))
    return {
      ok: false,
      status: 'failed',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: Object.freeze({
        ok: false,
        toolName: request.capability.name,
        data: Object.freeze({ status: 'unavailable', reasonCode }),
      }),
      error: message,
      dispatch: {
        target: 'mcp-managed-runtime',
        handler: 'host-mcp-tool-call',
        toolName: request.capability.name,
        serverId: request.capability.sourceRef.id,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      },
      auditEvents,
    }
  }

  if (
    request.capability.sourceRef.kind !== 'mcp-server'
    || !revalidateHbsTurnPermissionStateFilesystem(options.permissionState)
    || options.executionContext.sessionId !== options.permissionState.sessionId
    || !consumeHbsBaselineToolExecutionGrant({
      grant: options.baselineGrant,
      permissionState: options.permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      capabilityId: request.capability.id,
      args: request.args ?? {},
    })
  ) {
    return unavailable(
      'hbs_mcp_baseline_authority_invalid',
      'The MCP tool call was not bound to the active HBS turn authority.',
    )
  }

  let binding: ReturnType<typeof resolveHostMcpServerToolBinding>
  try {
    binding = options.mcpBinding ?? resolveHostMcpServerToolBinding({
      serverId: request.capability.sourceRef.id,
      sessionId: options.permissionState.sessionId,
      workspacePath: request.workspacePath,
      environment: options.permissionState.environment,
      ...(request.capability.sourceRef.manifestPath
        ? { environmentManifestPath: request.capability.sourceRef.manifestPath }
        : {}),
    })
    if (binding.asset.id !== request.capability.sourceRef.id
      || (options.mcpBinding && (
        binding.manifestPath !== request.capability.sourceRef.manifestPath
        || !revalidateHostMcpServerToolBinding(binding)
      ))) throw new Error('mcp_runtime_identity_conflict')
    if (
      binding.scope === 'workspace'
      && binding.asset.transport !== 'http'
      && (
        options.permissionState.sandboxMode !== 'danger-full-access'
        || options.permissionState.environmentId !== 'local'
      )
    ) {
      throw new Error('mcp_workspace_process_sandbox_unavailable')
    }
  } catch (error) {
    return unavailable(
      error instanceof Error ? error.message : 'mcp_server_authority_unavailable',
      'The Main-owned MCP server binding is unavailable.',
    )
  }

  const persistentApprovalScope = binding.asset.scope === 'session'
    || binding.asset.scope === 'agent'
    ? undefined
    : binding.scope === 'workspace'
      ? (binding.workspacePath
          ? Object.freeze({
              type: 'project' as const,
              projectRoot: binding.workspacePath,
            })
          : undefined)
      : binding.asset.scope === 'workspace' || binding.asset.workspaceScoped === true
        ? undefined
        : Object.freeze({ type: 'user' as const })

  let browserAction: Awaited<ReturnType<typeof prepareBrowserMcpAction>>
  try {
    browserAction = await prepareBrowserMcpAction({ sessionId: options.permissionState.sessionId, serverId: binding.asset.id,
      toolName: request.capability.name, args: request.args ?? {}, signal: options.signal,
      assertCurrent: () => {
        options.signal?.throwIfAborted()
        if (!revalidateHostMcpServerToolBinding(binding) || !revalidateHbsTurnPermissionStateFilesystem(options.permissionState!)) throw new Error('browser_action_authority_changed')
      },
    })
  } catch (error) {
    return unavailable('browser_action_evidence_unavailable', error instanceof Error ? error.message : 'Browser target could not be observed. The action was not started.')
  }
  try {
    const strictReview = await requestHbsMcpToolApproval({
      permissionState: options.permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      capability: request.capability,
      arguments: request.args ?? {},
      asset: binding.asset,
      ...(browserAction ? { browserActionEvidence: browserAction.evidence } : {}),
      ...(persistentApprovalScope ? { persistentApprovalScope } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (strictReview.status !== 'not_required' && strictReview.status !== 'approved') {
      const completedAt = now()
      const denied = strictReview.status === 'denied'
      const reviewerFailure = projectHbsCommandApprovalReviewerFailure(strictReview.reviewerFailure)
      auditEvents.push(createAuditEvent(
        request,
        denied ? 'gate.blocked' : 'tool.failed',
        'warn',
        completedAt,
        strictReview.message,
        {
          reasonCode: strictReview.reasonCode,
          targetStarted: false,
          ...(reviewerFailure
            ? { reviewerFailure }
            : {}),
        },
      ))
      return {
        ok: false,
        status: denied ? 'blocked' : 'failed',
        capabilityId: request.capability.id,
        capabilityName: request.capability.name,
        startedAt,
        completedAt,
        durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
        output: Object.freeze({
          ok: false,
          toolName: request.capability.name,
          data: Object.freeze({
            status: denied ? 'blocked' : 'unavailable',
            approvalStatus: strictReview.status,
            reasonCode: strictReview.reasonCode,
            targetStarted: false,
            executed: false,
            message: strictReview.message,
            retryable: strictReview.status === 'timed_out' || reviewerFailure?.retryable === true,
            ...(reviewerFailure ? { reviewerFailure } : {}),
          }),
        }),
        error: strictReview.message,
        dispatch: {
          target: 'mcp-managed-runtime',
          handler: 'mcp-strict-auto-review',
          toolName: request.capability.name,
          serverId: request.capability.sourceRef.id,
          ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
        },
        auditEvents,
      }
    }
    if (!revalidateHostMcpServerToolBinding(binding)) {
      return unavailable(
        'mcp_runtime_identity_conflict',
        'The Main-owned MCP server binding changed before the tool could start.',
      )
    }
    if (!revalidateHbsTurnPermissionStateFilesystem(options.permissionState)) {
      return unavailable(
        'hbs_mcp_turn_authority_changed',
        'The active HBS turn authority changed before the MCP tool could start.',
      )
    }
    if (options.signal?.aborted) {
      return unavailable('hbs_mcp_tool_call_aborted', 'user cancelled MCP tool call')
    }
    auditEvents.push(createAuditEvent(
      request,
      'tool.started',
      'info',
      now(),
      'The Main-owned MCP server binding started the approved tool call.',
      {},
    ))
    const browserOwner = browserControlOwnsMcp(binding.asset.id) ? browserControllerIdentity(options.permissionState.sessionId, options.permissionState.turnId, options.providerToolCallIdentity) : undefined
    const call = await callManagedMcpTool(
      binding.asset,
      request.capability.name,
      request.args ?? {},
      {
        ...(binding.resourceMethod ? { resourceMethod: binding.resourceMethod } : {}),
        workspacePath: request.workspacePath,
        toolTimeoutPreferencePath: binding.manifestPath,
        session: {
          sessionId: options.permissionState.sessionId,
          identity: JSON.stringify([options.permissionState.sessionSecurityInstanceDigest,
            options.permissionState.profileDigest, options.permissionState.environmentProfileDigest]),
          isCurrent: () => revalidateHbsTurnPermissionStateFilesystem(options.permissionState)
            && revalidateHostMcpServerToolBinding(binding),
          ...(browserOwner ? { browserWorkspace: { context: options.executionContext, permission: options.permissionState } } : {}),
        },
        turnId: browserOwner?.turnId ?? options.permissionState.turnId,
        callId: options.providerToolCallIdentity,
        ...(browserOwner ? { rootSessionId: browserOwner.rootSessionId, taskId: browserOwner.taskId, executionId: browserOwner.executionId } : {}),
        hostAssetProvenance: createHostMcpAssetProvenance(binding),
        ...(options.signal ? { signal: options.signal } : {}),
        requestMeta: Object.freeze({
          ...(browserAction?.observation ? { 'hbs.browser.actionObservation': browserAction.observation } : {}),
          callId: resolveMcpProviderCallId(options.providerToolCallIdentity),
          threadId: options.permissionState.sessionId,
          'x-hbs-turn-metadata': Object.freeze({
            session_id: options.permissionState.sessionId,
            thread_id: options.permissionState.sessionId,
            turn_id: options.permissionState.turnId,
            sandbox_mode: options.permissionState.sandboxMode,
            auto_review_enabled: options.permissionState.reviewer === 'reviewer',
            ...(request.model ? { model: request.model } : {}),
            ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
            ...(request.workspacePath
              ? { workspaces: Object.freeze({ [request.workspacePath]: Object.freeze({}) }) }
              : {}),
            ...(wasHbsUserInputRequestedDuringTurn(options.permissionState)
              ? { user_input_requested_during_turn: true }
              : {}),
          }),
        }),
      },
    )
    const completedAt = now()
    const observationFailure = !call.ok && browserAction?.evidence.kind === 'observation'
      && ['tool', 'timeout', 'transport'].includes(call.diagnostic?.kind ?? '')
    let authenticationHint: unknown
    if (browserOwner && call.ok && /browser_snapshot$/u.test(call.toolName)) {
      try {
        const session = listBrowserControlActivities().find(session => session.sessionId === options.permissionState.sessionId && session.serverId === binding.asset.id && session.connected)
        const tab = session?.tabs.find(tab => tab.active && !tab.privatePage)
        if (session?.connectionId && tab && revalidateHbsTurnPermissionStateFilesystem(options.permissionState) && revalidateHostMcpServerToolBinding(binding)) authenticationHint = await getBrowserAccountWorkflow().hint({ engine: 'headless', sessionId: session.sessionId, connectionId: session.connectionId, tabId: tab.id }, { ...browserOwner, rootSessionId: browserOwner.rootSessionId ?? browserOwner.sessionId, actor: browserOwner.taskId ? 'agent-task' : 'main-agent', workspaceId: options.permissionState.workspaceId ?? '', label: getSessionById(browserOwner.sessionId)?.title || browserOwner.sessionId })
      } catch { /* Authentication guidance is optional; it never changes a successful ordinary observation. */ }
    }
    const mcpUiArtifact = call.ok && !call.isError && !binding.resourceMethod && request.capability.mcpUi
      ? await deliverMcpAppUiArtifact({
          sessionId: options.permissionState.sessionId,
          workspacePath: request.workspacePath,
          binding,
          capability: request.capability,
          mcpUi: request.capability.mcpUi,
          toolArguments: request.args ?? {},
          toolCallResult: call,
          sessionIdentity: JSON.stringify([
            options.permissionState.sessionSecurityInstanceDigest,
            options.permissionState.profileDigest,
            options.permissionState.environmentProfileDigest,
          ]),
          isSessionCurrent: () => revalidateHbsTurnPermissionStateFilesystem(options.permissionState)
            && revalidateHostMcpServerToolBinding(binding),
          turnId: options.permissionState.turnId,
          callId: options.providerToolCallIdentity,
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : null
    auditEvents.push(createAuditEvent(
      request,
      call.ok ? 'tool.completed' : 'tool.failed',
      call.ok ? 'info' : 'warn',
      completedAt,
      call.ok ? 'MCP tool call completed.' : 'MCP tool call failed.',
      {
        targetStarted: !(browserOwner && browserActionTargetNotStarted(call.result)) && call.diagnostic?.completion !== 'not-started' && call.diagnostic?.completion !== 'rejected',
        mcpStatus: call.status,
        ...(call.diagnostic ? { mcpDiagnostic: call.diagnostic } : {}),
      },
    ))
    const enrichedCallData = authenticationHint || mcpUiArtifact
      ? {
          ...call,
          ...(authenticationHint ? { authenticationHint } : {}),
          ...(mcpUiArtifact ? { mcpUiArtifact } : {}),
        }
      : call
    return {
      ok: call.ok,
      status: call.ok ? 'completed' : 'failed',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: Object.freeze({
        ok: call.ok,
        toolName: request.capability.name,
        data: enrichedCallData,
      }),
      ...(!call.ok ? { error: call.errors.join('; ') || 'MCP tool call failed.' } : {}),
      ...(observationFailure ? { recoveryPolicy: createRuntimeRecoveryPolicy({
        code: 'browser_observation_failed', kind: 'tool_precondition_failed', scope: 'runtime', severity: 'warning',
        retryable: true, action: 'observe_browser_state', title: 'Browser observation failed',
        summary: 'The read-only browser request did not complete.',
        modelInstruction: 'This was a read-only browser observation, not a click or submission. Its result is unavailable; observe again or use another read-only tool. A transport failure may require a fresh browser connection. No action is automatically replayed.',
        userMessage: '浏览器观察未完成，可重新读取；连接中断时需要重新连接。',
      }) } : {}),
      dispatch: {
        target: 'mcp-managed-runtime',
        handler: 'host-mcp-tool-call',
        toolName: request.capability.name,
        serverId: request.capability.sourceRef.id,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      },
      auditEvents,
    }
  } finally {
    // Cleanup cannot delay or replace a known action result; a closed connection
    // releases its pages and handles independently.
    void browserAction?.release?.()
  }
}

async function executeMainOwnedStructuredWorkspaceTool(
  request: RuntimeCapabilityExecutionRequest,
  options: RuntimeCapabilityExecutionOptions,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = now()
  const auditEvents: RuntimeCapabilityAuditEvent[] = [
    createAuditEvent(request, 'requested', 'info', startedAt, 'Capability execution requested.'),
  ]
  try {
    if (
      !options.permissionState
      || !options.baselineGrant
      || !options.executionContext
      || !options.providerToolCallIdentity
    ) {
      throw new Error('structured_workspace_authority_unavailable')
    }
    const output = await executeMainOwnedWorkspaceCapability(request, {
      permissionState: options.permissionState,
      baselineGrant: options.baselineGrant,
      executionContext: options.executionContext,
      providerToolCallIdentity: options.providerToolCallIdentity,
      filesystemAuthority: getWorkspaceFilesystemAuthorityPort(),
      waitForUser: options.waitForUser,
      onFileMutationTargetStart: options.onFileMutationTargetStart,
      onSearchProgress: options.onSearchProgress,
      providerImageMaxBytes: Number.MAX_SAFE_INTEGER,
      async authorizeImageRead(name, bytes, reread) {
        if (!request.apiProvider) return
        const permissionState = options.permissionState!
        const session = getSessionById(permissionState.sessionId)
        if (!session) throw new Error('image_transfer_session_unavailable')
        const guard = createImageTransfer(loadConfig(), session.metadata ?? {}, {
          permissionState, signal: options.signal, waitForUser: options.waitForUser,
          current: () => isCurrentMainWorkspaceToolExecutionContext(options.executionContext!),
        })
        const grant = await guard.authorize({ channelId: request.apiProvider, model: request.model ?? '',
          purpose: 'chat', operation: '主模型视觉检查' }, [{ name, digest: fingerprint(bytes) }],
        async () => [{ name, digest: fingerprint(await reread()) }])
        grant.check()
      },
      createProviderImageSidecar: createDecodedProviderImageSidecar,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProviderMediaReady
        ? { onProviderMediaReady: options.onProviderMediaReady }
        : {}),
      ...(options.onFileMutationEffectCommitted
        ? { onFileMutationEffectCommitted: options.onFileMutationEffectCommitted }
        : {}),
    })
    const completedAt = now()
    auditEvents.push(createAuditEvent(
      request,
      'tool.completed',
      'info',
      completedAt,
      'Main-owned workspace capability transaction settled.',
      {
        profileId: options.permissionState.profileId,
        profileSelectionRevision: options.permissionState.profileSelectionRevision,
      },
    ))
    return {
      ok: true,
      status: 'completed',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output,
      dispatch: {
        target: 'runtime-host',
        handler: 'main-owned-workspace-filesystem-authority',
        command: request.capability.name,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      },
      auditEvents,
    }
  } catch (error) {
    const completedAt = now()
    const mutationFailure = request.capability.name === 'file_write'
      || request.capability.name === 'file_edit'
      ? readMainOwnedWorkspaceFileMutationFailure(error)
      : null
    const effectMayHaveOccurred = mutationFailure?.effectState === 'effect_may_have_occurred'
    const rawReason = mutationFailure?.reasonCode
      ?? (error instanceof RecoveryPolicyError ? error.policy.code
        : error instanceof Error ? error.message : 'structured_workspace_tool_failed')
    const reasonCode = /^[a-z0-9_.:-]+$/u.test(rawReason)
      ? rawReason
      : 'structured_workspace_tool_failed'
    const permissionBlocked = !effectMayHaveOccurred
      && /(?:authority|permission|baseline|context_mismatch|read_only|builtin_tool_approval)/u.test(reasonCode)
    const mutationCauseFields = mutationFailure?.causeDetails
      ? {
          ...(mutationFailure.causeDetails.causeCode ? { causeCode: mutationFailure.causeDetails.causeCode } : {}),
          ...(mutationFailure.causeDetails.errno ? { errno: mutationFailure.causeDetails.errno } : {}),
          ...(mutationFailure.causeDetails.syscall ? { syscall: mutationFailure.causeDetails.syscall } : {}),
        }
      : {}
    const safeFailureSummary = mutationFailure?.causeDetails?.safeSummary ?? rawReason
    const mutationEffectDetails = mutationFailure
      ? {
          effectState: mutationFailure.effectState,
          effectEvidenceCode: mutationFailure.evidenceCode,
          ...mutationCauseFields,
        }
      : {}
    const recoveryPolicy = error instanceof RecoveryPolicyError
      ? error.policy
      : createRuntimeRecoveryPolicy({
          code: reasonCode,
          kind: effectMayHaveOccurred
            ? 'workspace_file_observation_required'
            : 'tool_precondition_failed',
          scope: 'filesystem',
          severity: effectMayHaveOccurred ? 'error' : permissionBlocked ? 'blocked' : 'warning',
          retryable: effectMayHaveOccurred ? false : !permissionBlocked,
          action: effectMayHaveOccurred
            ? 'observe_workspace_file_before_follow_up'
            : permissionBlocked
            ? 'continue_without_denied_filesystem_action'
            : 'inspect_filesystem_tool_failure',
          title: effectMayHaveOccurred
            ? 'Workspace file state requires observation'
            : permissionBlocked ? 'Workspace action denied' : 'Workspace action failed',
          summary: safeFailureSummary,
          modelInstruction: effectMayHaveOccurred
            ? 'Do not retry this mutation. Re-read the target and reconcile its current state before any distinct follow-up action.'
            : permissionBlocked
            ? 'Do not retry this denied workspace action or attempt an equivalent shell command.'
            : 'Inspect the typed reason before issuing a distinct corrected tool call.',
          userMessage: reasonCode,
          details: {
            reasonCode,
            toolName: request.capability.name,
            ...mutationEffectDetails,
          },
        })
    auditEvents.push(createAuditEvent(
      request,
      permissionBlocked ? 'gate.blocked' : 'tool.failed',
      effectMayHaveOccurred ? 'error' : 'warn',
      completedAt,
      reasonCode,
      {
        reasonCode,
        targetStarted: effectMayHaveOccurred,
        ...mutationEffectDetails,
      },
    ))
    return {
      ok: false,
      status: permissionBlocked ? 'blocked' : 'failed',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: {
        ok: false,
        toolName: request.capability.name,
        data: {
          status: permissionBlocked ? 'blocked' : 'failed',
          reasonCode,
          ...(mutationFailure?.causeDetails?.safeSummary ? { message: mutationFailure.causeDetails.safeSummary } : {}),
          targetStarted: effectMayHaveOccurred,
          ...mutationEffectDetails,
        },
      },
      error: reasonCode,
      recoveryPolicy,
      dispatch: {
        target: 'runtime-host',
        handler: 'main-owned-workspace-filesystem-authority',
        command: request.capability.name,
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      },
      auditEvents,
    }
  }
}

async function executeHostRunCommand(
  request: RuntimeCapabilityExecutionRequest,
  options: Required<Pick<
    RuntimeCapabilityExecutionOptions,
    | 'permissionState'
    | 'baselineGrant'
    | 'executionContext'
    | 'providerToolCallIdentity'
  >> & Pick<RuntimeCapabilityExecutionOptions, 'signal' | 'requestCommandApproval'>,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = now()
  const auditEvents: RuntimeCapabilityAuditEvent[] = [
    createAuditEvent(request, 'requested', 'info', startedAt, 'Capability execution requested.'),
  ]
  const output = await orchestrateHbsToolExecution({
    request,
    executionContext: options.executionContext,
    permissionState: options.permissionState,
    baselineGrant: options.baselineGrant,
    providerToolCallIdentity: options.providerToolCallIdentity,
    ...(options.requestCommandApproval
      ? { requestCommandApproval: options.requestCommandApproval }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
  const completedAt = now()
  const data = output.data as Readonly<Record<string, unknown>>
  const approvalEvidence = projectHbsCommandApprovalEvidence(data.approvalEvidence)
  const reasonCode = typeof data.reasonCode === 'string'
    ? data.reasonCode
    : output.ok ? undefined : 'runtime_command_failed'
  const policyRootAuthorityChanged = reasonCode
    === RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE
  const error = policyRootAuthorityChanged
    ? RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE
    : typeof data.message === 'string'
      ? data.message
      : reasonCode
        ? `Runtime command did not complete (${reasonCode}).`
        : undefined
  const approvalFailure = classifyHbsCommandApprovalFailure(reasonCode)
  const reviewerUnavailable = approvalFailure === 'reviewer_unavailable'
  const reviewerFailure = reviewerUnavailable
    ? projectHbsCommandApprovalReviewerFailure(data.reviewerFailure)
    : undefined
  const rawBlocked = data.status === 'blocked'
  const gateBlocked = rawBlocked || reviewerUnavailable
  const blocked = rawBlocked && !reviewerUnavailable
  let safeOutput: Record<string, unknown> = policyRootAuthorityChanged
    ? {
        ...output,
        data: {
          ...data,
          message: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE,
        },
      }
    : reviewerUnavailable
      ? {
          ...output,
          status: 'unavailable' as const,
          data: {
            ...data,
            status: 'unavailable' as const,
          },
        }
      : output
  const unifiedExec = request.args?.unified_exec
  if (unifiedExec && typeof unifiedExec === 'object' && !Array.isArray(unifiedExec)) {
    const unifiedOptions = unifiedExec as Readonly<Record<string, unknown>>
    const maxOutputTokens = typeof unifiedOptions.maxOutputTokens === 'number' ? unifiedOptions.maxOutputTokens : undefined
    const initialPage = projectRuntimeCommandUnifiedExecInitialPage(options.executionContext, data, maxOutputTokens)
    let serviceResourceRef: string | undefined
    if (
      unifiedOptions.lifetime === 'session_service'
      && typeof data.taskId === 'string'
      && data.taskId.trim()
      && (data.status === 'backgrounded' || data.status === 'running')
      && options.executionContext.sessionId
      && options.executionContext.workspaceRoot
    ) {
      const ownerSessionId = options.executionContext.sessionId
      const rootSessionId = currentAgentTaskService()?.documentForChild(ownerSessionId)?.rootSessionId ?? ownerSessionId
      let database: ReturnType<typeof getDb> | undefined
      try { database = getDb() } catch { database = undefined }
      serviceResourceRef = registerManagedTaskService({
        database,
        commandTaskId: data.taskId,
        rootSessionId,
        ownerSessionId,
        workspacePath: options.executionContext.workspaceRoot,
      }).resourceRef
    }
    safeOutput = Object.freeze({
      ...safeOutput,
      data: Object.freeze({
        ...((safeOutput.data ?? {}) as Readonly<Record<string, unknown>>),
        ...initialPage,
        ...(serviceResourceRef ? { resource_ref: serviceResourceRef } : {}),
        chunk_id: generateRuntimeCommandUnifiedExecChunkId(),
        wall_time_seconds: typeof data.durationMs === 'number'
          ? Math.max(0, data.durationMs) / 1_000
          : Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)) / 1_000,
      }),
    })
  }
  const targetProcessSpawnState = data.targetProcessSpawnState === 'started'
    || data.targetProcessSpawnState === 'not_started'
    || data.targetProcessSpawnState === 'unknown'
    ? data.targetProcessSpawnState
    : undefined
  const targetProcessFinalStateKnown = typeof data.targetProcessFinalStateKnown === 'boolean'
    ? data.targetProcessFinalStateKnown
    : undefined
  const launchDiagnostics = Object.freeze({
    ...(data.launchStage === 'pre_dispatch'
      || data.launchStage === 'worker_boot'
      || data.launchStage === 'ipc_start_dispatched'
      || data.launchStage === 'target_spawn'
      ? { launchStage: data.launchStage }
      : {}),
    ...(typeof data.workerExitCode === 'number' && Number.isSafeInteger(data.workerExitCode)
      ? { workerExitCode: data.workerExitCode }
      : {}),
    ...(typeof data.workerSignal === 'string' && /^[A-Z0-9_+-]{1,32}$/i.test(data.workerSignal)
      ? { workerSignal: data.workerSignal }
      : {}),
    ...(typeof data.osErrorCode === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(data.osErrorCode)
      ? { osErrorCode: data.osErrorCode }
      : {}),
  })
  if (gateBlocked) {
    auditEvents.push(createAuditEvent(
      request,
      'gate.blocked',
      'warn',
      completedAt,
      error ?? (reviewerUnavailable
        ? 'The independent approval Reviewer was unavailable, so the command was blocked fail-closed.'
        : 'The command approval request was blocked.'),
      {
        ...(reasonCode ? { reasonCode } : {}),
        ...(reviewerFailure ? { reviewerFailure } : {}),
        targetProcessSpawnState: 'not_started',
        targetProcessFinalStateKnown: true,
        profileId: options.permissionState.profileId,
        profileSelectionRevision: options.permissionState.profileSelectionRevision,
      },
    ))
    if (reviewerUnavailable) {
      auditEvents.push(createAuditEvent(
        request,
        'tool.failed',
        'warn',
        completedAt,
        error ?? 'The independent approval Reviewer was unavailable.',
        {
          ...(reasonCode ? { reasonCode } : {}),
          ...(reviewerFailure ? { reviewerFailure } : {}),
          targetProcessSpawnState: 'not_started',
          targetProcessFinalStateKnown: true,
          profileId: options.permissionState.profileId,
          profileSelectionRevision: options.permissionState.profileSelectionRevision,
        },
      ))
    }
  } else {
    if (targetProcessSpawnState === 'started') {
      auditEvents.push(createAuditEvent(
        request,
        'tool.started',
        'info',
        completedAt,
        'The HBS tool orchestrator authorized the Host dispatch boundary.',
      ))
    }
    auditEvents.push(createAuditEvent(
      request,
      output.ok ? 'tool.completed' : 'tool.failed',
      output.ok ? 'info' : 'warn',
      completedAt,
      output.ok ? 'Runtime command tool transaction settled.' : error ?? 'Runtime command failed.',
      {
        ...(reasonCode ? { reasonCode } : {}),
        ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
        ...(targetProcessFinalStateKnown === undefined
          ? {}
          : { targetProcessFinalStateKnown }),
        ...launchDiagnostics,
        profileId: options.permissionState.profileId,
        profileSelectionRevision: options.permissionState.profileSelectionRevision,
        ...(approvalEvidence ? { approvalEvidence } : {}),
      },
    ))
  }
  const spawnUnknown = targetProcessSpawnState === 'unknown'
  const recoveryPolicy = output.ok || !reasonCode
    ? undefined
    : policyRootAuthorityChanged
      ? createRuntimeSandboxPolicyRootAuthorityChangedRecoveryPolicy()
      : createRuntimeRecoveryPolicy({
          code: reasonCode,
          kind: 'tool_precondition_failed',
          scope: 'tool',
          severity: 'blocked',
          retryable: false,
          action: approvalFailure === 'user_denied' || approvalFailure === 'reviewer_denied'
            ? 'continue_without_denied_command'
            : reviewerUnavailable
              ? 'inspect_approval_reviewer_failure_before_new_attempt'
              : blocked
                ? 'continue_without_blocked_command'
                : 'inspect_command_failure_before_new_attempt',
          title: approvalFailure === 'user_denied'
            ? 'Runtime command denied by user'
            : approvalFailure === 'reviewer_denied'
              ? 'Runtime command denied by Reviewer'
              : reviewerUnavailable
                ? 'Approval Reviewer unavailable'
                : blocked
                  ? 'Runtime command blocked'
                  : spawnUnknown
                    ? 'Runtime command launch or outcome unknown'
                    : 'Runtime command unavailable',
          summary: error ?? reasonCode,
          modelInstruction: approvalFailure === 'user_denied'
            ? 'The user denied this command. Continue the turn without retrying or attempting an equivalent command.'
            : approvalFailure === 'reviewer_denied'
              ? 'The independent approval Reviewer denied this command after risk review. Continue without retrying or attempting an equivalent command.'
            : reviewerUnavailable
                ? 'The independent approval Reviewer did not return a decision. The command did not execute and was blocked fail-closed. This is neither a user denial nor a completed Reviewer risk denial. Report the Reviewer availability failure and preserve the safe reason details; do not retry the same request unchanged.'
                : blocked
                  ? 'The Runtime command was blocked before execution. Do not claim that the user or Reviewer denied it unless the typed reason code says so, and do not retry the same request unchanged.'
                  : spawnUnknown
                    ? 'The command crossed the Host dispatch boundary before launch or completion could be confirmed; target process start and outcome are unknown. Inspect workspace or process state before deciding on the next step, do not claim the command definitely did not execute, and do not replay the same command blindly.'
                    : 'Do not automatically retry this command. Inspect the failure and wait for a distinct new tool call.',
          userMessage: error ?? reasonCode,
          details: {
            reasonCode,
            profileId: options.permissionState.profileId,
            ...(targetProcessSpawnState ? { targetProcessSpawnState } : {}),
            ...(targetProcessFinalStateKnown === undefined ? {} : { targetProcessFinalStateKnown }),
            ...launchDiagnostics,
            ...(reviewerFailure ? { reviewerFailure } : {}),
          },
        })
  return {
    ok: output.ok,
    status: output.ok ? 'completed' : blocked ? 'blocked' : 'failed',
    capabilityId: request.capability.id,
    capabilityName: request.capability.name,
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    output: safeOutput,
    ...(error ? { error } : {}),
    ...(recoveryPolicy ? { recoveryPolicy } : {}),
    ...(!output.ok && !policyRootAuthorityChanged
      ? {
          runtimeDecision: {
            toolName: 'run_command' as const,
            outcome: blocked ? 'blocked' as const : 'unavailable' as const,
            ...(reasonCode ? { reasonCode } : {}),
            ...(error ? { reason: error } : {}),
          },
        }
      : {}),
    ...(approvalEvidence ? { approvalEvidence } : {}),
    dispatch: {
      target: 'runtime-host',
      handler: 'tool-orchestrator',
      command: request.capability.name,
      ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
    },
    auditEvents,
  }
}

async function executeCommandContinuation(
  request: RuntimeCapabilityExecutionRequest,
  executionContext: Readonly<ToolExecutionContext>,
  signal?: AbortSignal,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = now()
  const args = request.args ?? {}
  const unified = Object.hasOwn(args, 'session_id')
  const output = unified
    ? await executeRuntimeCommandUnifiedWriteStdin({ args, executionContext, signal, resolveControl: resolveProviderNeutralCommandUnifiedExecControl })
    : await executeRuntimeCommandTaskOutput({
        args,
        resolveControl: (taskId) => resolveProviderNeutralCommandTaskControl(executionContext, taskId),
        acknowledgeTerminal: (taskId) => acknowledgeRuntimeCommandTaskNotifications({
          taskId, sessionId: executionContext.sessionId, workspacePath: executionContext.workspaceRoot,
        }),
        ...(signal ? { signal } : {}),
      })
  const completedAt = now()
  const ok = output.ok === true
  return {
    ok,
    status: ok ? 'completed' : 'failed',
    capabilityId: request.capability.id,
    capabilityName: request.capability.name,
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
    output: Object.freeze({
      ok,
      toolName: 'task_output' as const,
      data: unified ? output : output.data,
    }),
    ...(!ok ? { error: 'Command continuation did not complete.' } : {}),
    dispatch: {
      target: 'runtime-host',
      handler: unified ? 'unified-exec-write-stdin' : 'task-output-compatibility',
      command: request.capability.name,
      ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
    },
    auditEvents: [
      createAuditEvent(request, 'requested', 'info', startedAt, 'Command continuation requested.'),
      createAuditEvent(
        request,
        ok ? 'tool.completed' : 'tool.failed',
        ok ? 'info' : 'warn',
        completedAt,
        ok ? 'The existing native command was observed.' : 'The existing native command could not be observed.',
      ),
    ],
  }
}
import { browserControllerIdentity } from '../../browser/browser-controller-identity'
import { browserControlOwnsMcp } from '../../browser/browser-control-plugin'
import { getBrowserAccountWorkflow } from '../../browser/browser-account-workflow'
import { listBrowserControlActivities } from '../../browser/browser-control-activity'
import { loadConfig } from '../../config/config-store'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { createImageTransfer } from '../../tools/image-generation/image-transfer'
import { fingerprint } from '../../tools/image-generation/image-journal'
import { getSessionById } from '../../persistence/database/app-database'
