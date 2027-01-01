// SPDX-License-Identifier: MPL-2.0
import { LIVE_ISLAND_IPC } from '@shared/live/liveIslandState'
/** Stage 7c: Admitted Host session tool-binding composition, delegated task context, and hosted search authorization. */

import type { BrowserWindow } from 'electron'
import type { SKILL_TOOL_NAMES } from '@shared/assets/skillToolContract'
import { projectSessionSkills } from '../../assets/skill-discovery'
import { PUBLISH_UI_TOOL_NAME } from '@shared/chat/chatUiArtifactDelivery'
import { GET_CHAT_GOAL_TOOL_NAME, UPDATE_CHAT_GOAL_TOOL_NAME } from '@shared/chat/chatGoalTools'
import type { resolveManagementTools } from '../../harness/tool-bindings/settings-tools'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeToolSurfaceCompilerResult } from '@shared/tools/runtimeToolSurfaceCompiler'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import {
  resolveWebSearchExecutionPreference,
  type ToolExecutionPlan,
} from '@shared/tools/toolExecutionPlan'
import type { ProviderConfig } from '../../ai/types'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import {
  refreshSessionRuntimeAssetInventory,
  type resolveSessionRuntimeAssemblyForDispatch,
} from '../../harness/agents/agent-runtime-assembly'
import { resolveAgentTaskWork } from '../../harness/agents/agent-task-authority'
import type { currentAgentTaskService } from '../../harness/agents/agent-task-service'
import {
  createNativeAgentTaskScope,
  readNativeAgentTaskProfiles,
} from '../../harness/agents/agent-task-session'
import { currentStageWorkflowService } from '../../harness/agents/stage-workflow-service'
import {
  captureAgentTaskIdentityContext,
  captureAgentTaskResultContext,
  projectAncestorTaskContext,
  readSampledAgentTaskContext,
} from '../../harness/agents/agent-task-result-context'
import type { currentChatGoalController } from '../../harness/sessions/chat-goal-controller'
import { currentScheduledTaskService } from '../../harness/schedules/scheduled-task-service'
import type { readForkDeclarationPrefix, snapshotHbsToolPrefixDisclosure } from '../../harness/prompts/harness-tool-prefix'
import { asyncToolModeForRoute } from '../../harness/tool-bindings/interaction-tools'
import { isProgrammaticToolCandidate, secretaryDeferredTools } from '../../harness/tool-bindings/programmatic-catalog'
import { describeAdmittedHbsMcpTool } from '../../harness/tool-bindings/mcp-tools'
import {
  createOrchestratorExecutionMonitor,
  type resolveConfiguredOrchestratorTurn,
} from '../../harness/tool-bindings/orchestrator-tools'
import {
  createHbsHarnessAgentTaskToolBinding,
  createHbsHarnessGenUiToolBinding,
  createHbsHarnessGoalToolBinding,
  createHbsHarnessOrchestratorToolBinding,
  createHbsHarnessProgrammaticToolBinding,
  createHbsHarnessSettingsToolBinding,
  createHbsHarnessSkillToolBinding,
  createSteerableHbsHarnessToolBinding,
  wrapHbsHarnessOrchestratorPostHandoffGuard,
  type HbsHarnessWorkspaceRuntimeToolBinding,
} from '../../harness/tool-bindings/workspace-runtime-tools'
import {
  isProviderHostedSearchAdmissionReady,
  issueProviderHostedSearchAuthorization,
} from '../../harness/model-adapters/provider-hosted-search-authorization'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { secretaryAssembly } from '../../secretary/secretary-runtime'
import { assertSecretaryToolGranted } from '../../harness/tool-bindings/secretary-tools'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { resolveDelegatedMcpToolNames } from '../context/chat-environment-capability-projection'
import {
  mergeAdmittedChatTurnMetadata,
  type AdmittedChatTurnProjection,
  type bindAdmittedChatTurnCanonicalRoute,
} from './chat-active-turn-projection'
import type { createChatHarnessCoreToolAdmission } from './chat-dispatch-harness-core-tool-binding'
import * as chatDispatchSupport from './chat-dispatch-support'
import type { DispatchChatParams } from './chat-dispatch-support'
import type { createChatWorkspaceAssetAuthorityIssuer } from './chat-workspace-execution-context'

type RuntimeAssembly = Awaited<ReturnType<typeof resolveSessionRuntimeAssemblyForDispatch>>
type AgentTaskService = NonNullable<ReturnType<typeof currentAgentTaskService>>
type GoalController = NonNullable<ReturnType<typeof currentChatGoalController>>
type OrchestratorTurnConfig = ReturnType<typeof resolveConfiguredOrchestratorTurn>
type ForkPrefix = Awaited<ReturnType<typeof readForkDeclarationPrefix>>
type PendingMcp = Parameters<typeof createChatHarnessCoreToolAdmission>[0]['pendingMcp']
type WorkspaceAssetAuthorityIssuer = ReturnType<typeof createChatWorkspaceAssetAuthorityIssuer>
type InMemoryParentPrefix = ReturnType<ReturnType<typeof import('../../ai/capability-broker').getCapabilityBroker>['getHarnessCoreRequestPrefix']>

export interface ComposeAdmittedChatSessionToolsInput {
  readonly win: BrowserWindow | null
  readonly params: DispatchChatParams
  readonly sessionMetadata: Record<string, unknown> | null | undefined
  readonly secretary: boolean
  readonly extensionAgent: boolean
  readonly toolsSourceEnabled: boolean
  readonly runCodeEnabled: boolean
  readonly restrictBuiltins: boolean
  readonly sceneToolAllowed: (name: string) => boolean
  readonly spawnEnabled: boolean
  readonly workflowStartEnabled: boolean
  readonly taskServicesAvailable: boolean
  readonly hasRawHarnessCoreToolModel: boolean
  readonly executionRoute: ExecutionRoute
  readonly apiProviderConfig: Readonly<ProviderConfig> | null
  readonly canonicalProviderBaseUrl: string | undefined
  readonly canonicalTurnRoute: ReturnType<typeof bindAdmittedChatTurnCanonicalRoute>
  readonly runtimeAuthorityGeneration: number
  readonly harnessCoreTurnId: string | undefined
  readonly harnessCoreToolBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined
  readonly orchestratorTurnConfig: OrchestratorTurnConfig
  readonly runtimeAssembly: RuntimeAssembly
  readonly capabilityEntries: readonly RuntimeCapabilityEntry[]
  readonly compiledRuntimeToolSurface: RuntimeToolSurfaceCompilerResult
  readonly pendingMcp: PendingMcp
  readonly asyncToolSurfaceVersion: ReturnType<typeof snapshotHbsToolPrefixDisclosure>['asyncToolSurfaceVersion']
  readonly disclosure: Readonly<{
    capabilityPolicy?: NonNullable<RuntimeAssembly>['capabilityPolicy']
    promotedTools?: ReadonlySet<string> | readonly string[]
    liveCallId?: string
    liveLeanDisclosure?: boolean
    deferredHosted?: import('../../harness/tool-bindings/programmatic-catalog').HbsToolDisclosureOptions['deferredHosted']
    allowCallInvite?: boolean
    secretarySettingsCatalog?: boolean
    directSkillsList: boolean
  }>
  readonly goalController: GoalController | undefined
  readonly agentTasks: AgentTaskService | undefined
  readonly workflows: ReturnType<typeof currentStageWorkflowService>
  readonly goalToolNames: readonly string[]
  readonly skillToolNames: readonly (typeof SKILL_TOOL_NAMES[number])[]
  readonly skillToolsAvailable: boolean
  readonly selectedSkill?: { id: string; scope: import('@shared/assets/assetContracts').AssetStoreScope }
  readonly publishUiAvailable: boolean
  readonly providerMediaReadRoute?: import('@shared/tools/mediaRead').MediaReader
  readonly previewTools?: readonly import('@shared/gen-ui/runtimePreview').RuntimeToolName[]
  readonly managementTools: ReturnType<typeof resolveManagementTools>
  readonly additionalSessionToolNames: ReadonlySet<string>
  readonly taskOwnerNames: readonly string[]
  readonly coordinationNames: readonly string[]
  readonly delegatedRuntimeToolNames: readonly string[]
  readonly delegatedMcpServerIds: readonly string[]
  readonly selectedSessionTool: (name: string) => boolean
  readonly hostBoundWorkspacePath: string | undefined
  readonly projectWorkspacePath: string | undefined
  readonly workspaceAssetAuthorityIssuer: WorkspaceAssetAuthorityIssuer | undefined
  readonly sameDirectoryFork: ForkPrefix | undefined
  readonly forkInMemoryParentPrefix: InMemoryParentPrefix | undefined
  readonly forkParentTask: ReturnType<AgentTaskService['get']> | undefined
  readonly childRole: Readonly<{ id: string; extensionAgent?: unknown }> | undefined
  readonly currentPermissionPrompt: string | undefined
  readonly hostedSearchAdmission: Parameters<typeof isProviderHostedSearchAdmissionReady>[0]
  readonly toolExecutionPlan: ToolExecutionPlan
  readonly effectiveAllowedToolsSource: string | undefined
  readonly admittedTurnProjection: AdmittedChatTurnProjection | undefined
  readonly responseRoutingMeta: Record<string, unknown>
  readonly dispatchSignal: AbortSignal | undefined
  readonly onGoalWorkBound: ((work: NonNullable<DispatchChatParams['goalWork']>) => void) | undefined
  readonly agentInteraction: (reason: 'approval' | 'question', delta: number) => void
  readonly getGoalWork: () => DispatchChatParams['goalWork']
  readonly setGoalWork: (work: NonNullable<DispatchChatParams['goalWork']>) => void
  readonly getDirectGoalSource: () => string | undefined
  readonly getAgentTaskSourceUserId: () => string | undefined
  readonly getHostTurnPermissionState: () => Readonly<HbsTurnPermissionState> | undefined
  readonly getHostExecutionContext: () => ToolExecutionContext | undefined
}

export function composeAdmittedChatSessionTools(input: ComposeAdmittedChatSessionToolsInput) {
  const { emitMessageMetadataChunk } = chatDispatchSupport
  const {
    win,
    params,
    sessionMetadata,
    secretary,
    extensionAgent,
    toolsSourceEnabled,
    runCodeEnabled,
    restrictBuiltins,
    sceneToolAllowed,
    spawnEnabled,
    workflowStartEnabled,
    taskServicesAvailable,
    hasRawHarnessCoreToolModel,
    executionRoute,
    apiProviderConfig,
    canonicalProviderBaseUrl,
    canonicalTurnRoute,
    runtimeAuthorityGeneration,
    harnessCoreTurnId,
    harnessCoreToolBinding,
    orchestratorTurnConfig,
    runtimeAssembly,
    capabilityEntries,
    compiledRuntimeToolSurface,
    pendingMcp,
    asyncToolSurfaceVersion,
    disclosure,
    goalController,
    agentTasks,
    workflows,
    goalToolNames,
    skillToolNames,
    skillToolsAvailable,
    publishUiAvailable,
    previewTools = [],
    managementTools,
    additionalSessionToolNames,
    taskOwnerNames,
    coordinationNames,
    delegatedRuntimeToolNames,
    delegatedMcpServerIds,
    selectedSessionTool,
    hostBoundWorkspacePath,
    projectWorkspacePath,
    workspaceAssetAuthorityIssuer,
    sameDirectoryFork,
    forkInMemoryParentPrefix,
    forkParentTask,
    childRole,
    currentPermissionPrompt,
    hostedSearchAdmission,
    toolExecutionPlan,
    effectiveAllowedToolsSource,
    admittedTurnProjection,
    responseRoutingMeta,
    dispatchSignal,
    onGoalWorkBound,
    agentInteraction,
    getGoalWork,
    setGoalWork,
    getDirectGoalSource,
    getAgentTaskSourceUserId,
    getHostTurnPermissionState,
    getHostExecutionContext,
  } = input

  const adoptGoalWork = (work: NonNullable<DispatchChatParams['goalWork']>) => {
    const currentWork = getGoalWork()
    if (currentWork && currentWork !== work) goalController?.finish(currentWork, { succeeded: true })
    setGoalWork(work)
    onGoalWorkBound?.(work)
    goalController?.started(work, harnessCoreTurnId!)
    return work
  }
  const scheduleAvailable = !secretary && !extensionAgent && additionalSessionToolNames.has('schedule') && Boolean(currentScheduledTaskService())

  const orchestratorMonitor = orchestratorTurnConfig
    ? createOrchestratorExecutionMonitor(orchestratorTurnConfig)
    : undefined
  if (orchestratorTurnConfig) {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: {
        providerStats: {
          source: 'hbs-orchestrator',
          phase: orchestratorTurnConfig.phase,
          ...(canonicalTurnRoute.modelId ? { model: canonicalTurnRoute.modelId } : {}),
        },
      },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  }

  const withGoalTools = (
    workspaceBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding> | undefined,
  ) => {
    let goalBinding = goalToolNames.length > 0 && goalController && harnessCoreTurnId
      ? createHbsHarnessGoalToolBinding({
          controller: goalController,
          toolNames: goalToolNames,
          sessionId: params.sessionId,
          turnId: harnessCoreTurnId,
          getWork: () => getGoalWork(),
          scheduleAvailable,
          hasDirectUserAuthority: () => getDirectGoalSource() !== undefined,
          create: (request, invocationId) => {
            const directGoalSource = getDirectGoalSource()
            if (!directGoalSource) throw new Error('chat_goal_user_authority_required')
            const goalId = `model-goal:${invocationId}`
            return adoptGoalWork(goalController.createFromModel({
              sessionId: params.sessionId,
              goalId,
              sourceMessageId: directGoalSource,
              objective: request.objective,
              completionCriteria: request.completionCriteria,
            }, getGoalWork()))
          },
          control: async (request) => {
            if (!getDirectGoalSource()) throw new Error('chat_goal_user_authority_required')
            if (request.status === 'edit') {
              goalController.edit({
                sessionId: params.sessionId,
                goalId: request.goalId,
                expectedIntentRevision: request.intentRevision,
                objective: request.objective,
                completionCriteria: request.completionCriteria,
              })
            } else {
              await goalController.actAndInterrupt({
                type: 'goal_action',
                sessionId: params.sessionId,
                goalId: request.goalId,
                expectedIntentRevision: request.intentRevision,
                action: request.status,
              }, harnessCoreTurnId)
            }
            if (request.status === 'resume' || request.status === 'edit') {
              const current = goalController.readCurrent(params.sessionId)
              const currentGoalWork = getGoalWork()
              if (current?.status === 'running' && (!currentGoalWork || currentGoalWork.intentRevision !== current.intentRevision)) {
                const next = goalController.bindWork(params.sessionId)
                if (next) adoptGoalWork(next)
              }
            }
            return goalController.readCurrent(params.sessionId)!
          },
          runtimeAuthorityGeneration,
          ...(workspaceBinding ? { workspaceBinding } : {}),
          ...(dispatchSignal ? { signal: dispatchSignal } : {}),
        })
      : workspaceBinding

    if (orchestratorTurnConfig && harnessCoreTurnId) {
      goalBinding = createHbsHarnessOrchestratorToolBinding({
        sessionId: params.sessionId,
        turnId: harnessCoreTurnId,
        runtimeAuthorityGeneration,
        phase: orchestratorTurnConfig.phase,
        workspaceBinding: goalBinding,
        ...(dispatchSignal ? { signal: dispatchSignal } : {}),
        onPlanSubmitted: (plan) => { orchestratorMonitor?.recordPlanSubmitted(plan) },
        onReviewRequested: (report, reason) => { orchestratorMonitor?.recordReviewRequested(report, reason) },
      })
    }
    if (skillToolsAvailable && harnessCoreTurnId) {
      goalBinding = createHbsHarnessSkillToolBinding({
        sessionId: params.sessionId,
        turnId: harnessCoreTurnId,
        runtimeAuthorityGeneration,
        workspaceBinding: goalBinding,
        signal: dispatchSignal,
        toolNames: skillToolNames,
        ...(secretary
          ? { allowedSkillIds: () => secretaryAssembly(params.sessionId,getSessionMetadata(params.sessionId) ?? {}).enabledSkills }
          : {}),
        workspacePath: projectWorkspacePath,
        inventory: async () => {
          const inventory = await refreshSessionRuntimeAssetInventory(projectWorkspacePath, params.sessionId, workspaceAssetAuthorityIssuer)
          const mounted = runtimeAssembly?.mountedSkillIds
          const scoped = mounted ? { ...inventory, assets: inventory.assets.filter(entry =>
            entry.scope === 'system' && entry.kind === 'skill' && mounted.includes(entry.asset.id)) } : inventory
          return projectSessionSkills(scoped, runtimeAssembly?.capabilityPolicy, 'lookup', input.selectedSkill)
        },
      })
    }
    if ((publishUiAvailable || previewTools.length) && harnessCoreTurnId) {
      goalBinding = createHbsHarnessGenUiToolBinding({
        allowPublish: publishUiAvailable,
        previewTools,
        sessionId: params.sessionId,
        turnId: harnessCoreTurnId,
        runtimeAuthorityGeneration,
        workspaceBinding: goalBinding,
        signal: dispatchSignal,
      })
    }
    if (managementTools.names.length && harnessCoreTurnId) {
      goalBinding = createHbsHarnessSettingsToolBinding({
        sessionId: params.sessionId,
        turnId: harnessCoreTurnId,
        runtimeAuthorityGeneration,
        ...managementTools.flags,
        ...(secretary && { assertToolGranted: (name: string) => assertSecretaryToolGranted(params.sessionId, name) }),
        workspacePath: projectWorkspacePath,
        workspaceBinding: goalBinding,
        permissionState: () => getHostTurnPermissionState(),
        signal: dispatchSignal,
        getExecutionContext: getHostExecutionContext,
        browserEnabled: compiledRuntimeToolSurface.executableToolNames.includes('browser'),
        selectedMcpServerIds: runtimeAssembly?.selectedMcpServerIds ?? runtimeAssembly?.mcpServerAssets.map(asset => asset.id),
        admittedMcpTools: capabilityEntries
          .filter(entry => compiledRuntimeToolSurface.executableToolNames.includes(entry.name))
          .flatMap((entry) => {
            const tool = describeAdmittedHbsMcpTool(entry)
            return tool ? [tool] : []
          }),
        ...(params.model ? { model: params.model } : {}),
        requestApproval: async (intent) => {
          const interactionWork = getGoalWork()
          const waiting = interactionWork ? goalController?.beginInteraction(interactionWork, 'approval') : false
          agentInteraction('approval', 1)
          try {
            const owner = currentSettingsApprovalHost()
            const approved = owner
              ? await owner.request(intent)
              : { approved: false as const, status: 'unavailable' as const, message: 'settings_approval_owner_unavailable' }
            if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'approval', approved.approved)
            return approved
          } catch (error) {
            if (waiting && interactionWork) goalController?.finishInteraction(interactionWork, 'approval', false)
            throw error
          } finally {
            agentInteraction('approval', -1)
          }
        },
      })
    }
    const combined = taskServicesAvailable && agentTasks && harnessCoreTurnId && executionRoute.kind === 'direct_model'
      ? createHbsHarnessAgentTaskToolBinding({
          service: agentTasks,
          sessionId: params.sessionId,
          turnId: harnessCoreTurnId,
          runtimeAuthorityGeneration,
          spawnEnabled,
          workflowStartEnabled,
          toolNames: coordinationNames,
          asyncToolSurfaceVersion,
          workspacePath: hostBoundWorkspacePath,
          getExecutionContext: getHostExecutionContext,
          provider: executionRoute.providerId,
          ...(executionRoute.modelId ?? params.model ? { model: executionRoute.modelId ?? params.model } : {}),
          ...(spawnEnabled
            ? readNativeAgentTaskProfiles({
                provider: executionRoute.providerId,
                model: executionRoute.modelId ?? params.model,
              })
            : {}),
          workspaceBinding: goalBinding,
          signal: dispatchSignal,
          work: params.agentTaskWork,
          workflows,
          createScope: async dispatch => createNativeAgentTaskScope({
            sessionId: params.sessionId,
            turnId: harnessCoreTurnId,
            userMessageId: getAgentTaskSourceUserId() ?? '',
            settings: {
              provider: executionRoute.providerId,
              model: executionRoute.modelId ?? params.model,
              ...(params.thinkingTier === undefined ? {} : { thinkingTier: params.thinkingTier }),
              allowedTools: dispatch && pendingMcp
                ? await resolveDelegatedMcpToolNames(delegatedRuntimeToolNames, delegatedMcpServerIds, pendingMcp)
                : delegatedRuntimeToolNames,
              mcpServerIds: delegatedMcpServerIds,
            },
            goalId: getGoalWork()?.goalId ?? (params.agentTaskWork ? resolveAgentTaskWork(params.agentTaskWork).goalId : undefined),
            assertCurrent: () => {
              if (dispatchSignal?.aborted || getMainSessionRuntimeAuthorityGeneration(params.sessionId) !== runtimeAuthorityGeneration) {
                throw new Error('agent_task_parent_turn_retired')
              }
              if (params.agentTaskWork) resolveAgentTaskWork(params.agentTaskWork, params.sessionId)
            },
          }),
        })
      : goalBinding
    const guardedBase = combined && hasRawHarnessCoreToolModel && executionRoute.kind === 'direct_model'
      ? createHbsHarnessProgrammaticToolBinding(combined, runCodeEnabled, name => additionalSessionToolNames.has(name), {
          activeModel: { provider: executionRoute.providerId, model: executionRoute.modelId ?? params.model ?? undefined },
          getHostTurnPermissionState,
          asyncToolsEnabled: asyncToolModeForRoute(executionRoute.providerId, executionRoute.modelId ?? params.model,
            canonicalProviderBaseUrl ?? apiProviderConfig?.baseUrl, apiProviderConfig?.protocolAdapterId),
          userMessageModel: win && params.emitResponses !== false && selectedSessionTool('send_user_message')
            ? executionRoute.modelId ?? params.model : undefined,
          ...disclosure,
          ...(disclosure.allowCallInvite && win && { sendCallInvite: invite => {
            if (params.goalContinuation?.fromTurnId || invite.sessionId !== params.sessionId || win.isDestroyed() || !win.isFocused() || win.webContents.isDestroyed()) return false
            win.webContents.send(LIVE_ISLAND_IPC.command, invite)
            return true
          } }),
          ...((restrictBuiltins || disclosure.capabilityPolicy) && { sceneToolAllowed }),
          ...(extensionAgent ? {
            extensionTools: [
              ...['web_search', 'live_watch'].filter(name => toolsSourceEnabled && selectedSessionTool(name)),
              ...capabilityEntries
                .filter(entry => toolsSourceEnabled && entry.kind === 'mcp.tool' && runtimeAssembly?.selectedMcpServerIds?.includes(entry.sourceRef.id))
                .map(entry => entry.name),
            ],
          } : {}),
          ...(secretary ? {
            secretaryMediaReadRoute: input.providerMediaReadRoute,
            secretaryTools: toolsSourceEnabled ? runtimeAssembly?.permittedTools.filter(selectedSessionTool) ?? [] : [],
            secretaryMcpTools: new Map((toolsSourceEnabled ? capabilityEntries : [])
              .filter(entry => entry.kind === 'mcp.tool' && runtimeAssembly?.selectedMcpServerIds?.includes(entry.sourceRef.id))
              .map(entry => [entry.name, entry.sourceRef.id])),
            secretaryMcpCatalog: Boolean(
              toolsSourceEnabled && pendingMcp?.servers.length
              && pendingMcp.servers.every(server => runtimeAssembly?.selectedMcpServerIds?.includes(server.id)),
            ),
          } : {}),
          catalogEnabled: toolsSourceEnabled,
          delegatedTask: Boolean(params.agentTaskWork),
          getGoalWork: includeWaiting => getGoalWork() ?? (includeWaiting && getDirectGoalSource()
            ? goalController?.waitingCheckSource(params.sessionId) : undefined),
          canRetainWaitingGoal: origin => Boolean(getDirectGoalSource() && goalController?.canRetainWaitingGoal(params.sessionId, origin)),
          runtimeAuthorityGeneration,
          ...(dispatchSignal ? { signal: dispatchSignal } : {}),
        })
      : combined
    return guardedBase && orchestratorMonitor
      ? wrapHbsHarnessOrchestratorPostHandoffGuard(guardedBase, () => orchestratorMonitor.isHandoffCommitted())
      : guardedBase
  }

  const combinedToolBinding = hasRawHarnessCoreToolModel ? withGoalTools(harnessCoreToolBinding) : harnessCoreToolBinding
  const programmaticToolsAvailable = Boolean(
    runCodeEnabled && combinedToolBinding && hasRawHarnessCoreToolModel && executionRoute.kind === 'direct_model',
  )
  const agentResultContext = agentTasks && harnessCoreTurnId
    ? captureAgentTaskResultContext(agentTasks, params.sessionId, harnessCoreTurnId, currentStageWorkflowService())
    : undefined
  const steerableTools = combinedToolBinding ? createSteerableHbsHarnessToolBinding(combinedToolBinding) : undefined
  const sessionToolNames = [
    ...(disclosure.allowCallInvite ? ['request_voice_call'] : []),
    ...(disclosure.liveCallId ? ['end_voice_call'] : []),
    ...goalToolNames,
    ...(orchestratorTurnConfig ? [orchestratorTurnConfig.activeToolName] : []),
    ...skillToolNames,
    ...(publishUiAvailable ? [PUBLISH_UI_TOOL_NAME] : []), ...previewTools,
    ...managementTools.names,
    ...taskOwnerNames,
  ]
  const agentIdentityContext = agentTasks && params.agentTaskWork && executionRoute.kind === 'direct_model'
    ? captureAgentTaskIdentityContext(agentTasks, params.agentTaskWork, {
        sessionId: params.sessionId,
        provider: executionRoute.providerId,
        model: executionRoute.modelId ?? params.model,
        workspacePath: hostBoundWorkspacePath,
        parentReasoningBaseline: sameDirectoryFork?.reasoning ?? forkInMemoryParentPrefix?.reasoning,
        ...(sameDirectoryFork && sameDirectoryFork.forkSource?.systemParts['runtime-permissions'] !== currentPermissionPrompt
          ? {
              delegatedPermissionContext: currentPermissionPrompt
                || 'The Host has not issued a workspace tool permission context for this delegated turn.',
            }
          : {}),
      })
    : []
  const ancestors = agentTasks && forkParentTask && forkParentTask.isolation !== 'worktree' && !childRole?.extensionAgent
    ? projectAncestorTaskContext(
        agentTasks,
        forkParentTask,
        agentIdentityContext,
        sameDirectoryFork
          ? forkInMemoryParentPrefix?.context ?? readSampledAgentTaskContext(agentTasks, forkParentTask.parentSessionId, forkParentTask.parentTurnId)
          : readSampledAgentTaskContext(agentTasks, params.sessionId),
        sameDirectoryFork ? 'parent' : 'child',
      )
    : []
  const currentGoalWork = getGoalWork()
  const goalUpdateInCatalog = currentGoalWork && toolsSourceEnabled && (secretary
    ? secretaryDeferredTools(goalToolNames, disclosure.secretarySettingsCatalog === true, disclosure).includes(UPDATE_CHAT_GOAL_TOOL_NAME)
    : sceneToolAllowed('access_tool_catalog') && isProgrammaticToolCandidate({ name: UPDATE_CHAT_GOAL_TOOL_NAME }, disclosure))
  const goalContext = goalToolNames.includes(UPDATE_CHAT_GOAL_TOOL_NAME) && currentGoalWork
    ? [{
        id: 'goal-policy',
        metadata: { source: 'hbs-goal-policy' },
        content: [{
          type: 'text' as const,
          text: [
            'Persistent goal active. Keep working until the goal or stop condition is met, blocked or redirected. Resume from the last valid receipts and plan. Recheck stale or uncertain state before acting or retrying.',
            'For ongoing work, pair brief findings with the next tool call in the same response. A text-only reply ends this turn.',
            ...(goalToolNames.includes(GET_CHAT_GOAL_TOOL_NAME)
              ? ['Use get_goal({}) only for missing state or fresh identity before an explicit human control.'] : []),
            'update_goal({status, summary}): progress keeps work active. waiting stops automatic turns; it does not monitor changes. Use achieved with verified evidence.',
            ...(scheduleAvailable ? ['For a timed recheck, schedule a one-time prompt (after_ms or at) before waiting.'] : []),
            ...(goalUpdateInCatalog ? ['Call access_tool_catalog directly with {"name":"update_goal","arguments":{"status":"progress","summary":"…"}} to save one.'] : []),
            'The Host commits achievement after this turn settles successfully.',
            ...(params.goalContinuation?.allowInterrupted
              ? ['The user explicitly requested resumption after an interruption. Inspect retained task outcomes and establish that replay is safe before retrying an effect.']
              : []),
          ].join('\n'),
        }],
      }]
    : []
  const hostedSearchAuthorization = toolExecutionPlan.hostedSelections.length > 0 && apiProviderConfig
    ? issueProviderHostedSearchAuthorization({
        ...hostedSearchAdmission,
        turnId: harnessCoreTurnId,
        provider: apiProviderConfig.provider,
        model: executionRoute.kind === 'direct_model'
          ? executionRoute.modelId ?? params.model ?? apiProviderConfig.model
          : params.model ?? apiProviderConfig.model,
        endpoint: canonicalProviderBaseUrl ?? apiProviderConfig.baseUrl,
        plan: toolExecutionPlan,
        toolSelectionSource: effectiveAllowedToolsSource ?? 'runtime-default',
        isCurrent: () => {
          const current = getSessionMetadata(params.sessionId)?.webSearchExecution
          return getMainSessionRuntimeAuthorityGeneration(params.sessionId) === runtimeAuthorityGeneration
            && resolveWebSearchExecutionPreference(current === undefined ? sessionMetadata?.webSearchExecution : current) === toolExecutionPlan.preference
        },
      })
    : undefined
  if (hostedSearchAuthorization) {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: { providerHostedSearchAuthorization: hostedSearchAuthorization.metadata },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  } else if (params.samplingRetry?.automaticFallback) {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: {
        providerStats: {
          source: 'hbs-hosted-search',
          phase: 'request-routing',
          reasonCode: 'host_after_hosted_unsupported',
          summary: '供应商明确不支持托管搜索；按自动模式重新尝试已授权的自备搜索。',
        },
      },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  } else if (toolExecutionPlan.search.reason === 'hosted_not_authorized') {
    mergeAdmittedChatTurnMetadata(admittedTurnProjection, emitMessageMetadataChunk(win, {
      sessionId: params.sessionId,
      meta: {
        providerStats: {
          source: 'hbs-hosted-search',
          phase: 'request-authorization',
          reasonCode: 'hosted_not_authorized',
          summary: '供应商搜索未获本轮授权；本次请求不会声明托管搜索。',
        },
      },
      responseRoutingMeta,
      emitResponses: params.emitResponses !== false,
    }))
  }

  return {
    orchestratorMonitor,
    withGoalTools,
    combinedToolBinding,
    programmaticToolsAvailable,
    agentResultContext,
    steerableTools,
    sessionToolNames,
    agentIdentityContext,
    ancestors,
    goalContext,
    hostedSearchAuthorization,
  }
}
