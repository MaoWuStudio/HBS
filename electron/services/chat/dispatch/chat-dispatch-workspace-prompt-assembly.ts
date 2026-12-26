// SPDX-License-Identifier: MPL-2.0
/** Stage 7b: Fork prefix, project memory, workspace AGENTS.md segment, and PromptEnvelope assembly. */

import type { BrowserWindow } from 'electron'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { contextWindowCapabilityIdentityEquals } from '@shared/providers/modelCapabilities'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import { resolveModelTuning } from '@shared/prompts/modelTuning'
import { defaultModelPromptProfile } from '@shared/prompts/prompt-envelope'
import { PROJECT_MEMORY_GUIDANCE } from '@shared/prompts/projectMemoryPolicy'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { getCapabilityBroker } from '../../ai/capability-broker'
import type { resolveSessionRuntimeAssemblyForDispatch } from '../../harness/agents/agent-runtime-assembly'
import { resolveAgentTaskWork } from '../../harness/agents/agent-task-authority'
import type { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import { assembleRuntimeSystemPromptParts, type resolveEffectiveAgentRuntimePrompt } from '../../harness/prompts/agent-runtime-prompt'
import { captureAgentTaskIdentityContext } from '../../harness/agents/agent-task-result-context'
import {
  buildChatDispatchSystemPromptEnvelope,
  buildChatDispatchUserTurnTailModelContent,
  projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload,
  type ChatDispatchProviderMessageOverlayParts,
} from '../../harness/prompts/chat-dispatch-system-prompt-inventory'
import { capabilityPolicyHash, readForkDeclarationPrefix } from '../../harness/prompts/harness-tool-prefix'
import { sessionAllowsMcpTool } from '../../harness/tool-bindings/mcp-tools'
import {
  captureProjectMemoryContext,
  isPrimaryProjectMemorySession,
  projectProjectMemoryContext,
  projectProjectMemoryState,
  readRetainedProjectMemory,
} from '../../harness/memory/project-memory-context'
import {
  captureWorkspaceAgentsSnapshot,
  projectWorkspaceAgentsContext,
  readRetainedWorkspaceAgentsContext,
} from '../../harness/context/workspace-agents-context'
import { planWorkspaceContextSegment, readWorkspaceContextSegment } from '../../harness/context/workspace-context-segment'
import { buildGenUiTurnTailContext } from '../../gen-ui/gen-ui-state-store'
import { isSessionPrefixExternalContext } from '../../providers/protocol/external-context-placement'
import { secretaryTurnAttention } from '../../secretary/secretary-runtime'
import type { HbsMainWorkspaceBinding } from '../../tools/permissions/main-workspace-binding'
import { resolveCurrentMainProvisionedSessionWorktreeBinding } from '../../tools/permissions/session-workspace-root-selection'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { voiceDelegationContext, voiceDelegationForInput } from '../../voice/voice-delegated-turn'
import { loadProjectMemorySnapshotForBinding } from '../../workspace/project-memory'
import type { projectMainChatDeferredTurnPermissionDescriptor } from '../permissions/chat-turn-permission-state'
import { mergeAdmittedChatTurnMetadata, type AdmittedChatTurnProjection } from './chat-active-turn-projection'
import { projectChatDispatchPermissionPrompt, replaceCurrentUserContentInWorkingHistory } from './chat-dispatch-prompt-runtime'
import * as chatDispatchSupport from './chat-dispatch-support'
import type { DispatchChatParams } from './chat-dispatch-support'

type RuntimeAssembly = Awaited<ReturnType<typeof resolveSessionRuntimeAssemblyForDispatch>>
type AgentTaskService = NonNullable<ReturnType<typeof currentAgentTaskService>>
type DeferredPermissionDescriptor = ReturnType<typeof projectMainChatDeferredTurnPermissionDescriptor>

export interface AssembleChatDispatchWorkspacePromptInput {
  readonly win: BrowserWindow | null
  readonly params: DispatchChatParams
  readonly secretary: boolean
  readonly activityManaged?: boolean
  readonly executionRoute: ExecutionRoute
  readonly promptRoute: Readonly<{
    backendType: DispatchChatParams['backendType'] | null
    apiProvider: string | null
    model: string | undefined
  }>
  readonly runtimeAssembly: RuntimeAssembly
  readonly modelTuning: ReturnType<typeof resolveModelTuning>
  readonly effectiveRuntimePrompt: ReturnType<typeof resolveEffectiveAgentRuntimePrompt>
  readonly explicitSkillPrompt: string | undefined
  readonly toolActionSurfaceSummary: string
  readonly capabilityEntries: readonly RuntimeCapabilityEntry[]
  readonly mainContextWindowCapability: ContextWindowCapability
  readonly hostBoundWorkspacePath: string | undefined
  readonly projectWorkspacePath: string | undefined
  readonly hostWorkspaceBinding: Readonly<HbsMainWorkspaceBinding> | undefined
  readonly hostExecutionContext: ToolExecutionContext | undefined
  readonly hostTurnPermissionState: Readonly<HbsTurnPermissionState> | undefined
  readonly deferredTurnPermissionDescriptor: DeferredPermissionDescriptor | undefined
  readonly defersCoreReviewerAuthorityUntilDurableTurn: boolean
  readonly agentTasks: AgentTaskService | undefined
  readonly childRole: Readonly<{ id: string; extensionAgent?: unknown }> | undefined
  readonly providerMessageOverlayParts: ChatDispatchProviderMessageOverlayParts
  readonly currentUserModelContent: string
  readonly messages: Parameters<typeof replaceCurrentUserContentInWorkingHistory>[0]
  readonly accountingMessages: Parameters<typeof replaceCurrentUserContentInWorkingHistory>[1]
  readonly admittedTurnProjection: AdmittedChatTurnProjection | undefined
  readonly responseRoutingMeta: Record<string, unknown>
  readonly dispatchSignal: AbortSignal | undefined
}

export async function assembleChatDispatchWorkspacePromptContext(
  input: AssembleChatDispatchWorkspacePromptInput,
) {
  const {
    awaitAbortableChatDispatchStep,
    buildContinuationSystemPrompt,
    buildNarrationGuidance,
    cancelledChatDispatchResult,
    emitMessageMetadataChunk,
  } = chatDispatchSupport
  const {
    win,
    params,
    secretary,
    executionRoute,
    promptRoute,
    runtimeAssembly,
    modelTuning,
    effectiveRuntimePrompt,
    explicitSkillPrompt,
    toolActionSurfaceSummary,
    capabilityEntries,
    mainContextWindowCapability,
    hostBoundWorkspacePath,
    projectWorkspacePath,
    hostWorkspaceBinding,
    hostExecutionContext,
    hostTurnPermissionState,
    deferredTurnPermissionDescriptor,
    defersCoreReviewerAuthorityUntilDurableTurn,
    agentTasks,
    childRole,
    providerMessageOverlayParts,
    messages,
    accountingMessages,
    admittedTurnProjection,
    responseRoutingMeta,
    dispatchSignal,
  } = input

  let currentUserModelContent = input.currentUserModelContent
  const preliminaryAgentIdentity = agentTasks && params.agentTaskWork && executionRoute.kind === 'direct_model'
    ? captureAgentTaskIdentityContext(agentTasks, params.agentTaskWork, {
        sessionId: params.sessionId,
        provider: executionRoute.providerId,
        model: executionRoute.modelId ?? params.model,
        workspacePath: hostBoundWorkspacePath,
      })
    : []
  const forkParentTask = agentTasks && params.agentTaskWork && preliminaryAgentIdentity.some(entry => entry.metadata?.placement === 'fork_prefix')
    ? (() => {
        const claims = resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
        return agentTasks.get(claims.rootSessionId, claims.taskId)
      })()
    : undefined
  const forkInMemoryParentPrefix = forkParentTask && mainContextWindowCapability.identity
    ? (() => {
        const candidate = getCapabilityBroker().getHarnessCoreRequestPrefix(forkParentTask.parentSessionId)
        return candidate?.forkSource?.turnId === forkParentTask.parentTurnId
          && contextWindowCapabilityIdentityEquals(candidate.routeIdentity, mainContextWindowCapability.identity)
          ? candidate
          : undefined
      })()
    : undefined
  const forkPrefix = forkParentTask && forkParentTask.isolation !== 'worktree' && mainContextWindowCapability.identity
    && !preliminaryAgentIdentity.some(entry => entry.id?.startsWith('plugin-role:'))
    ? await readForkDeclarationPrefix({
        capabilityPolicyHash: capabilityPolicyHash(runtimeAssembly),
        parentSessionId: forkParentTask.parentSessionId,
        parentTurnId: forkParentTask.parentTurnId,
        childSessionId: params.sessionId,
        readChildAssembly: () => Promise.resolve(runtimeAssembly ?? null),
        workspacePath: hostBoundWorkspacePath,
        agentId: runtimeAssembly?.agentID ?? null,
        roleId: childRole?.id,
        routeIdentity: mainContextWindowCapability.identity,
      }, forkInMemoryParentPrefix)
    : undefined
  const sameDirectoryFork = forkPrefix && runtimeAssembly?.mcpToolRestriction && forkPrefix.tools.some(tool =>
    /^mcp_[0-9a-f]{32}$/u.test(tool.name) && !capabilityEntries.some(entry => entry.kind === 'mcp.tool' && entry.name === tool.name
      && sessionAllowsMcpTool(entry, runtimeAssembly?.mcpToolRestriction)))
    ? undefined
    : forkPrefix

  const primaryMemorySession = executionRoute.kind === 'direct_model'
    && !params.agentTaskWork
    && isPrimaryProjectMemorySession(params.sessionId)
  const projectMemoryEligible = primaryMemorySession && projectWorkspacePath && hostWorkspaceBinding
    && (hostExecutionContext && hostTurnPermissionState || defersCoreReviewerAuthorityUntilDurableTurn)
  const continuationSourceTurnId = params.interruptedContinuation?.fromTurnId
    ?? params.goalContinuation?.fromTurnId
    ?? params.runtimeTaskContinuation?.fromTurnId
    ?? params.inboxContinuation?.fromTurnId
    ?? params.orchestratorContinuation?.fromTurnId
  const retainedForkMemory = forkParentTask
    ? readRetainedProjectMemory(forkParentTask.parentSessionId, forkParentTask.parentTurnId)
    : undefined
  const retainedMemory = forkParentTask
    ? retainedForkMemory
    : primaryMemorySession && params.samplingRetry
      ? readRetainedProjectMemory(params.sessionId, undefined, params.samplingRetry.requestId)
      : projectMemoryEligible && continuationSourceTurnId
        ? readRetainedProjectMemory(params.sessionId, continuationSourceTurnId)
        : undefined
  const reuseRetainedMemory = Boolean(
    forkParentTask
    || params.samplingRetry
    || params.interruptedContinuation
    || params.goalContinuation?.fromTurnId
    || ((params.runtimeTaskContinuation?.fromTurnId || params.inboxContinuation?.fromTurnId || params.orchestratorContinuation?.fromTurnId)
      && retainedMemory?.ledger.workspacePath === projectWorkspacePath),
  )
  const projectMemorySnapshot = reuseRetainedMemory
    ? retainedMemory && (forkParentTask || params.samplingRetry || retainedMemory.ledger.workspacePath === projectWorkspacePath)
      ? {
          ...projectProjectMemoryState(retainedMemory.ledger),
          ...(retainedMemory.content === undefined ? {} : { content: retainedMemory.content }),
        }
      : undefined
    : !projectMemoryEligible
      ? undefined
      : await awaitAbortableChatDispatchStep(
          hostExecutionContext && hostTurnPermissionState
            ? captureProjectMemoryContext({
                workspaceId: hostWorkspaceBinding.workspaceId,
                context: hostExecutionContext,
                permissionState: hostTurnPermissionState,
                signal: dispatchSignal,
              })
            // Reviewer tool authority waits for the durable user turn. Context reads
            // use the existing read-only project binding and do not grant tool writes.
            : loadProjectMemorySnapshotForBinding(hostWorkspaceBinding, dispatchSignal),
          dispatchSignal,
        )
  if (dispatchSignal?.aborted) {
    return { status: 'cancelled' as const, result: cancelledChatDispatchResult() }
  }

  const capturedMemoryContext = forkInMemoryParentPrefix
    ? forkInMemoryParentPrefix.context.filter(entry => entry.id === 'project-memory' && isSessionPrefixExternalContext(entry))
    : projectProjectMemoryContext(projectMemorySnapshot)
  const workspaceAgentsEligible = Boolean(
    executionRoute.kind === 'direct_model'
    && projectWorkspacePath
    && hostWorkspaceBinding
    && (hostExecutionContext && hostTurnPermissionState || defersCoreReviewerAuthorityUntilDurableTurn),
  )
  const retainedWorkspaceAgents = forkParentTask
    ? (forkInMemoryParentPrefix
        ? forkInMemoryParentPrefix.context.filter(entry => entry.id === 'workspace-agents-instructions' && isSessionPrefixExternalContext(entry))
        : readRetainedWorkspaceAgentsContext(forkParentTask.parentSessionId, forkParentTask.parentTurnId))
    : workspaceAgentsEligible && params.samplingRetry
      ? readRetainedWorkspaceAgentsContext(params.sessionId, undefined, params.samplingRetry.requestId)
      : workspaceAgentsEligible && continuationSourceTurnId
        ? readRetainedWorkspaceAgentsContext(params.sessionId, continuationSourceTurnId)
        : undefined
  const segmentBasis = workspaceAgentsEligible && projectWorkspacePath && !forkParentTask
    && !params.samplingRetry && !continuationSourceTurnId && params.rendererUserTurnClaim !== 'existing'
    ? readWorkspaceContextSegment(params.sessionId)
    : undefined
  const reuseAgents = forkParentTask
    || params.samplingRetry
    || params.interruptedContinuation
    || params.goalContinuation?.fromTurnId
    || ((params.runtimeTaskContinuation?.fromTurnId || params.inboxContinuation?.fromTurnId || params.orchestratorContinuation?.fromTurnId)
      && retainedWorkspaceAgents !== undefined)
  const currentAgents = !reuseAgents && workspaceAgentsEligible && projectWorkspacePath
    ? await captureWorkspaceAgentsSnapshot(
        projectWorkspacePath,
        dispatchSignal,
        segmentBasis ? segmentBasis.previous?.receipt?.agentsRevision ?? {} : undefined,
      )
    : undefined
  const capturedAgentsContext = reuseAgents ? retainedWorkspaceAgents ?? [] : projectWorkspaceAgentsContext(currentAgents)
  if (dispatchSignal?.aborted) {
    return { status: 'cancelled' as const, result: cancelledChatDispatchResult() }
  }

  if (projectMemorySnapshot && !forkParentTask) {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: { projectMemory: projectProjectMemoryState(projectMemorySnapshot) },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  }
  const workspaceSegment = segmentBasis && projectWorkspacePath
    ? planWorkspaceContextSegment({
        retained: segmentBasis,
        workspacePath: projectWorkspacePath,
        workspaceId: hostWorkspaceBinding?.workspaceId,
        model: params.model,
        agentsWitness: currentAgents?.revisionWitness,
        memoryState: projectMemorySnapshot && projectProjectMemoryState(projectMemorySnapshot),
        memory: capturedMemoryContext,
        agents: capturedAgentsContext,
      })
    : undefined
  const projectMemoryContext = workspaceSegment?.memory ?? capturedMemoryContext
  const workspaceAgentsContext = workspaceSegment?.agents ?? capturedAgentsContext
  const isolatedSubagentWorktreeRoot = params.agentTaskWork
    && hostWorkspaceBinding
    && hostWorkspaceBinding.roots.length === 1
    && resolveCurrentMainProvisionedSessionWorktreeBinding(params.sessionId) === hostWorkspaceBinding
    ? hostWorkspaceBinding.roots[0]!.canonicalPath
    : undefined
  const currentPermissionPrompt = projectChatDispatchPermissionPrompt(
    hostTurnPermissionState ?? deferredTurnPermissionDescriptor,
    isolatedSubagentWorktreeRoot ? { isolatedWorktreeRoot: isolatedSubagentWorktreeRoot } : undefined,
  )
  const systemPromptParts = assembleRuntimeSystemPromptParts(runtimeAssembly, {
    'project-memory-guidance': projectMemorySnapshot?.enabled ? PROJECT_MEMORY_GUIDANCE : undefined,
    'runtime-permissions': currentPermissionPrompt,
    'tool-action-surface': toolActionSurfaceSummary,
    continuation: params.continuation ? buildContinuationSystemPrompt(params.continuation.reason) : undefined,
    'gen-ui-turn-context': params.sessionId && !params.agentTaskWork
      ? buildGenUiTurnTailContext(params.sessionId)
      : undefined,
    'workspace-reference-update': workspaceSegment?.tail,
    'explicit-skill': explicitSkillPrompt,
    ...sameDirectoryFork?.forkSource?.systemParts,
    'agent-preset': effectiveRuntimePrompt.persona,
    'model-tuning': modelTuning.content,
  }, buildNarrationGuidance, modelTuning, { childTask: Boolean(params.agentTaskWork || childRole) })

  const previousChatDispatchSystemPromptMirror = getCapabilityBroker().getChatDispatchSystemPromptMirror(params.sessionId)
  const chatDispatchSystemPromptEnvelope = buildChatDispatchSystemPromptEnvelope(systemPromptParts, {
    previousProjection: previousChatDispatchSystemPromptMirror?.cacheProjection,
    personaSections: runtimeAssembly?.promptParts.sections,
    modelTuning,
    providerMessageOverlays: providerMessageOverlayParts,
    requestId: params.requestId,
    sessionId: params.sessionId,
    modelProfile: defaultModelPromptProfile({
      provider: params.apiProvider ?? params.backendType,
      backendType: params.backendType,
      model: promptRoute.model,
    }),
  })
  const providerPromptPayload = projectChatDispatchSystemPromptEnvelopeToProviderPromptPayload(
    chatDispatchSystemPromptEnvelope,
  )
  const { systemPrompt } = providerPromptPayload
  const turnContent = buildChatDispatchUserTurnTailModelContent(
    chatDispatchSystemPromptEnvelope.userTurnTail,
    currentUserModelContent,
  )
  const voiceContext = voiceDelegationContext(
    voiceDelegationForInput(params.sessionId, params.userMessageId),
    params.sessionId, params.userMessageId,
  )
  const attentionKey = params.requestId ?? params.userMessageId
  const recentEvents = secretary && attentionKey ? secretaryTurnAttention(params.sessionId, attentionKey) : undefined
  const currentUserModelContentWithTurnTail = [
    turnContent,
    voiceContext,
    !input.activityManaged && runtimeAssembly?.promptParts.memoryIndex,
    !input.activityManaged && runtimeAssembly?.promptParts.selfState,
    recentEvents,
  ].filter(Boolean).join('\n\n')
  if (currentUserModelContentWithTurnTail !== currentUserModelContent) {
    currentUserModelContent = currentUserModelContentWithTurnTail
    replaceCurrentUserContentInWorkingHistory(messages, accountingMessages, currentUserModelContent)
  }

  return {
    status: 'ready' as const,
    forkParentTask,
    forkInMemoryParentPrefix,
    sameDirectoryFork,
    projectMemorySnapshot,
    workspaceSegment,
    projectMemoryContext,
    workspaceAgentsContext,
    currentPermissionPrompt,
    systemPromptParts,
    chatDispatchSystemPromptEnvelope,
    providerPromptPayload,
    systemPrompt,
    currentUserModelContent,
  }
}
