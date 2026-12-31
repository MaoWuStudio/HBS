// SPDX-License-Identifier: MPL-2.0
import { readAsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import type { ModelTuningRoute } from '@shared/prompts/modelTuning'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import { readSessionOrchestratorConfig } from '@shared/agents/orchestratorSettings'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { getDb } from '../../persistence/database/app-database'
import { buildOrchestratorExternalContext } from '../tool-bindings/orchestrator-context'
import { readTurnOrchestratorStateFromDatabase, resolveConfiguredOrchestratorTurn, type ActiveOrchestratorTurnConfig } from '../tool-bindings/orchestrator-tools'
import { readReasoningTier } from '@shared/runtime/reasoningRuntime'

import { bindMainOwnedReasoningRuntime } from '../../routing/main-reasoning-runtime-config'
import { resolveHostBoundWorkspaceBinding } from '../sessions/host-workspace-binding'
import {
  getCapabilityBroker,
  type HarnessCoreRequestPrefixSnapshot,
} from '../../ai/capability-broker'
import { listRuntimeTaskNotifications } from '../../tools/runtime-command/runtime-task-notification-queue'
import { projectHbsHarnessReasoningOptions } from '../model-adapters/harness-reasoning'
import { projectRuntimeTaskNotificationsToHarnessExternalContext } from '../tool-bindings/runtime-task-notification-context'
import { previewMediaReadRoute, projectHbsHarnessCoreRequestToolDefinitions } from './harness-request-tool-definitions'
import { isLiveLeanDisclosurePinned, liveCallDisclosure } from '../tool-bindings/live-call-tool'
import { refreshSessionRuntimeAssetInventory, resolveSessionRuntimeAssemblyForDispatch } from '../agents/agent-runtime-assembly'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { projectAgentTaskIdentityContext, projectAncestorTaskContext, readSampledAgentTaskContext, restoreSampledAgentTaskContext } from '../agents/agent-task-result-context'
import { hasHbsSessionFileAttachments } from '../tool-bindings/session-attachment-tools'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { isProjectMemoryEnabled, loadProjectMemorySnapshotForBinding } from '../../workspace/project-memory'
import { readWorkspaceContextSegment } from '../context/workspace-context-segment'
import { isMainSessionExecutionDirectory } from '../../tools/permissions/session-execution-directory'
import { isPrimaryProjectMemorySession, projectProjectMemoryContext, projectProjectMemoryState } from '../memory/project-memory-context'
import { captureWorkspaceAgentsSnapshot, projectWorkspaceAgentsContext } from '../context/workspace-agents-context'
import type { ProjectMemoryState } from '@shared/workspace/projectMemory'

export function resolveCompactionPrefixRoute(
  sessionId: string, metadata: Readonly<Record<string, unknown>>, baseRoute: DirectModelExecutionRoute, config?: AppConfig,
) {
  if (!readSessionOrchestratorConfig(metadata)?.enabled || currentAgentTaskService()?.documentForChild(sessionId)) {
    return { executionRoute: baseRoute, orchestrator: null }
  }
  const inheritedTurnState = readTurnOrchestratorStateFromDatabase(getDb(), sessionId, undefined)
  const orchestrator = resolveConfiguredOrchestratorTurn(config ?? loadConfig(), {
    sessionMetadata: metadata,
    ...(inheritedTurnState ? { inheritedTurnState } : {}),
    fallbackProvider: baseRoute.providerId, fallbackModel: baseRoute.modelId,
    fallbackThinkingTier: readReasoningTier(metadata.preferredThinkingTier),
  })
  const executionRoute = { ...baseRoute,
    providerId: orchestrator?.provider ?? baseRoute.providerId, modelId: orchestrator?.model ?? baseRoute.modelId,
  }
  return { executionRoute, orchestrator }
}

/** One current disk inventory and assembly per compaction, shared by validation and reconstruction. */
export function createRequestPrefixAssemblyReader(sessionId: string, metadata: Readonly<Record<string, unknown>>, route?: ModelTuningRoute) {
  async function read() {
    const binding = resolveHostBoundWorkspaceBinding(sessionId, undefined, metadata)
    const workspacePath = isMainSessionExecutionDirectory(binding) ? undefined : binding?.canonicalPath
    const inherited = currentAgentTaskService()?.documentForChild(sessionId)?.settings
    await refreshSessionRuntimeAssetInventory(workspacePath, sessionId)
    return await resolveSessionRuntimeAssemblyForDispatch(sessionId, {
      metadata: { ...metadata }, workspacePath, route, persistMetadata: false,
      ...(inherited ? { inheritedToolNames: inherited.allowedTools, inheritedMcpServerIds: inherited.mcpServerIds } : {}),
    }) ?? null
  }
  let pending: ReturnType<typeof read> | undefined
  return () => pending ??= read().catch(error => { pending = undefined; throw error })
}

export interface RebuildHbsHarnessCoreRequestPrefixInput {
  readonly sessionId: string
  readonly metadata: Readonly<Record<string, unknown>>
  readonly executionRoute: DirectModelExecutionRoute
  readonly model?: string
  /** A validated saved declaration prefix avoids rebuilding current tool sources. */
  readonly includeTools?: boolean
  readonly readForkTools?: (input: { parentSessionId: string; parentTurnId: string; agentId: string | null; roleId?: string; workspacePath?: string }) =>
    Promise<HarnessCoreRequestPrefixSnapshot['tools'] | undefined>
  readonly readAssembly?: ReturnType<typeof createRequestPrefixAssemblyReader>
  readonly orchestrator?: ActiveOrchestratorTurnConfig | null
}

/**
 * The exact last request is an in-memory optimization. After restart, rebuild
 * tool declarations from current Main-owned selections and schema owners.
 * Core retains the canonical system prompt and history. External context here
 * rebuilds current memory/notifications; it does not reclaim turn-specific
 * goal work or task-result delivery leases. A child identity is derived from its owned task document.
 * Reading notifications does not claim or acknowledge their delivery.
 */
export async function rebuildHbsHarnessCoreRequestPrefix(
  input: Readonly<RebuildHbsHarnessCoreRequestPrefixInput>,
): Promise<Readonly<Omit<HarnessCoreRequestPrefixSnapshot, 'routeIdentity'> & { projectMemory?: ProjectMemoryState }>> {
  const { executionRoute: route, orchestrator } = input.orchestrator === undefined
    ? resolveCompactionPrefixRoute(input.sessionId, input.metadata, input.executionRoute)
    : input
  const model = route.modelId ?? input.model
  const params = bindMainOwnedReasoningRuntime({
    sessionId: input.sessionId,
    content: '',
    thinkingTier: orchestrator?.thinkingTier ?? readReasoningTier(input.metadata.preferredThinkingTier),
  }, route, model)
  const reasoning = projectHbsHarnessReasoningOptions(params.reasoningConfig)
  const binding = resolveHostBoundWorkspaceBinding(
    input.sessionId,
    undefined,
    input.metadata,
  )
  const workspacePath = binding?.canonicalPath
  const tasks = currentAgentTaskService()
  const child = tasks?.documentForChild(input.sessionId)
  const sampledChildContext = tasks && child ? readSampledAgentTaskContext(tasks, input.sessionId) : []
  const identity = tasks && child ? restoreSampledAgentTaskContext(
    projectAgentTaskIdentityContext(tasks, child, { provider: route.providerId, model, workspacePath }, child.settings.subagent?.extensionAgent),
    sampledChildContext,
  ) : []
  let ancestors = tasks && child ? projectAncestorTaskContext(tasks, child, identity, sampledChildContext, 'child') : []
  const projectWorkspacePath = isMainSessionExecutionDirectory(binding) ? undefined : workspacePath
  let tools: HarnessCoreRequestPrefixSnapshot['tools'] = []
  if (input.includeTools !== false) {
    const activeTools = getCapabilityBroker().snapshot(input.sessionId).activeTools
    const readAssembly = input.readAssembly ?? createRequestPrefixAssemblyReader(input.sessionId, input.metadata)
    const assembly = await readAssembly()
    const inherited = child && child.isolation !== 'worktree' && !child.settings.subagent?.extensionAgent && identity.some(entry => entry.metadata?.placement === 'fork_prefix')
      ? await input.readForkTools?.({ parentSessionId: child.parentSessionId, parentTurnId: child.parentTurnId, agentId: assembly?.agentID ?? null,
          roleId: child.settings.subagent?.id, workspacePath })
      : undefined
    if (inherited && tasks && child && !ancestors.length) ancestors = projectAncestorTaskContext(tasks, child, identity,
      readSampledAgentTaskContext(tasks, child.parentSessionId, child.parentTurnId), 'parent')
    const live = !child ? liveCallDisclosure(input.sessionId) : {}
    const liveLeanDisclosure = !child && isLiveLeanDisclosurePinned(input.metadata)
    tools = inherited ?? projectHbsHarnessCoreRequestToolDefinitions({ sessionId: input.sessionId, activeTools, assembly,
      provider: route.providerId, model, orchestratorPhase: orchestrator?.phase,
      providerMediaReadRoute: activeTools.includes('media_read') ? previewMediaReadRoute(loadConfig(), route.providerId, model) : undefined,
      workspaceAvailable: binding !== undefined,
      sessionReadAvailable: currentChatTurnControlService() !== undefined || hasHbsSessionFileAttachments(input.sessionId),
      asyncToolSurfaceVersion: readAsyncTaskSurfaceVersion(input.metadata),
      ...(live.liveCallId ? { liveCallId: live.liveCallId, promotedTools: live.promotedTools } : {}),
      ...(liveLeanDisclosure ? { liveLeanDisclosure: true } : {}),
    })
  }
  const primaryWorkspaceEligible = Boolean(binding && !isMainSessionExecutionDirectory(binding) && isPrimaryProjectMemorySession(input.sessionId))
  const workspaceAgentsEligible = Boolean(binding && !isMainSessionExecutionDirectory(binding) && projectWorkspacePath)
  const retained = workspaceAgentsEligible ? readWorkspaceContextSegment(input.sessionId) : undefined
  const previous = retained?.previous
  const forkTask = typeof previous?.forkTaskId === 'string' ? currentAgentTaskService()?.documentForChild(input.sessionId) : undefined
  const isRetainedFork = Boolean(forkTask && forkTask.id === previous?.forkTaskId)
  const sampledWorkspaceId = previous?.receipt?.workspaceId ?? previous?.memoryState?.workspaceId
  const sampled = previous && previous.sampledCheckpointId === retained?.checkpointId
    && (previous.workspacePath === projectWorkspacePath && (!sampledWorkspaceId || sampledWorkspaceId === binding?.workspaceId)
      || isRetainedFork && forkTask?.isolation === 'worktree' && forkTask.worktreePath === projectWorkspacePath)
    ? previous : undefined
  const useSampledMemory = sampled && (primaryWorkspaceEligible || isRetainedFork)
    && (!sampled.memoryState || isProjectMemoryEnabled(sampled.memoryState.workspacePath))
  // An empty reference list is also part of the last request. A file created or enabled
  // since then belongs to a later answer, not ahead of that request's history.
  const memory = useSampledMemory ? sampled.memoryState ?? sampled.receipt?.memoryState
    : primaryWorkspaceEligible ? await loadProjectMemorySnapshotForBinding(binding!) : undefined
  const memoryContext = useSampledMemory ? sampled.memory : projectProjectMemoryContext(memory)
  const workspaceAgentsContext = sampled?.agents ?? (workspaceAgentsEligible
    ? projectWorkspaceAgentsContext(await captureWorkspaceAgentsSnapshot(projectWorkspacePath)) : [])
  const notifications = workspacePath
    ? listRuntimeTaskNotifications({ sessionId: input.sessionId, workspacePath })
      .filter((notification) => notification.priority !== 'later')
    : []
  return Object.freeze({
    ...(memory ? { projectMemory: projectProjectMemoryState(memory) } : {}),
    tools,
    context: [
      ...memoryContext,
      ...workspaceAgentsContext,
      ...(orchestrator ? buildOrchestratorExternalContext(orchestrator) : []),
      ...ancestors,
      ...identity,
      ...projectRuntimeTaskNotificationsToHarnessExternalContext(notifications),
    ],
    ...(reasoning === undefined ? {} : { reasoning }),
  })
}
