// SPDX-License-Identifier: MPL-2.0
import { inviteCallTool, liveCallTools } from './live-call-tool'
import { livePerception } from '../../voice/live-perception-coordinator'
import { regexToolExecution } from '../regex/session-regex-runtime'
import { hasRequiredControlPlugin } from '../../host/control-tool-availability'
import { getBrowserControlToolDefinition } from '../../browser/browser-control-plugin'
import { notifyBrowserUserWait } from '../../browser/browser-workbench-service'
import { getComputerUseToolDefinition } from '../../computer-use/computer-use-plugin'
import { notifyComputerUseUserWait } from '../../computer-use/computer-use-service'
import { isComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { createHash } from 'node:crypto'
import { mergeToolCallDisplayJson } from '@shared/runtime/readback/toolCallDisplay'
import { isDiscoveredHbsMcpCapability, projectMcpServiceCatalog, snapshotHbsMcpTools, type MountedMcpServiceSummary } from './hbs-harness-mcp-tools'
import { createHbsFileEditingTools } from './hbs-harness-file-editing-tools'
import { bindSecretaryTools, type SecretaryToolBindingOptions } from './hbs-harness-secretary-tools'
import { createHbsScheduleTools } from './hbs-harness-schedule-tools'
import { ADDITIONAL_SESSION_TOOL_NAMES } from '@shared/tools/toolConfiguration'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { revalidateHostMcpServerToolBinding, type HostMcpServerToolBinding } from '../mcp/mcp-host-asset-registry'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createHbsHarnessGoalToolResolver, type HbsHarnessGoalToolOptions } from './hbs-harness-goal-tools'
import { createHbsHarnessOrchestratorToolResolver, type HbsHarnessOrchestratorToolOptions } from './hbs-harness-orchestrator-tools'
import { EXIT_PLAN_MODE_TOOL_NAME, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME } from '@shared/chat/chatOrchestratorTools'
import { createHbsHarnessGenUiToolResolver, type HbsHarnessGenUiToolOptions } from './hbs-harness-gen-ui-tools'
import { createHbsHarnessSettingsToolResolver, type HbsHarnessSettingsToolOptions } from './hbs-harness-settings-tools'
import { createHbsHarnessSkillToolResolver, type HbsHarnessSkillToolOptions } from './hbs-harness-skill-tools'
import { createHbsHarnessProgrammaticTools } from './hbs-harness-programmatic-tools'
import { isProgrammaticToolCandidate, type HbsToolDisclosureOptions } from './hbs-harness-programmatic-catalog'
import { createHbsHarnessInteractionTools } from './hbs-harness-interaction-tools'
import { isAppResourcePath } from '@shared/links/appResources'
import { isChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { executeAppResourceTool } from '../../app-resources/app-resource-tool'
import { currentFileBatchService } from '../../tools/workspace-files/file-batch-service'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import { createHbsHarnessAgentTaskToolResolver, type HbsHarnessAgentTaskToolOptions } from './hbs-harness-agent-tools'
import { adaptWorkspaceToolsForAsyncSurfaceV2, createHbsHarnessAsyncToolsV2Resolver } from './hbs-harness-async-tools-v2'
import { createHbsHarnessStageWorkflowToolResolver } from './hbs-harness-stage-workflow-tools'
import type { AsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import type { StageWorkflowService } from '../agents/stage-workflow-service'
import { resolveAgentTaskWork } from '../agents/agent-task-authority'

import {
  assertObjectJsonSchema,
  validateToolArguments,
  isJsonObject,
  cloneFrozenJsonValue,
  serializeJson,
  type HarnessContentPart,
  type HarnessFileSlice,
  type HarnessToolDefinition,
  type HarnessTool,
  type HarnessSessionSnapshot,
  type HarnessToolResolver,
  type HarnessToolResolverContext,
  type JsonValue,
} from '@hongbaoshu/harness-core'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { normalizeExecCommandInput } from '@shared/commands/unifiedExecToolContract'
import { projectHbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import {
  createRuntimeTodoWriteJsonSchema,
  RUNTIME_TODO_WRITE_MODEL_DESCRIPTION,
  TODO_WRITE_TOOL_NAME,
} from '@shared/runtime/runtimeTodoContracts'
import { normalizeRuntimeTodoUpdateToolInput } from '@shared/runtime/runtimeTodos'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import { readChatStoredFile } from '@shared/chat/chatStoredFile'
import { classifyGoogleMultimodalFileMimeType, createHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import { createMediaReadParameters, type MediaReadRoute } from '@shared/tools/mediaRead'
import { discardUnpublishedChatStoredFile, retainChatStoredBytes } from '../../persistence/chat-stored-file'
import { readSessionAttachments } from '../../persistence/database/session-file-attachments'
import { createChatAttachmentReadAddress, parseChatAttachmentReadAddress } from '@shared/contracts/chatAttachmentRead'
import { EXTRACT_KEYFRAMES_TOOL_NAME } from '@shared/tools/extractKeyframes'
import { legacyMediaSliceValidation, projectHbsHarnessMediaRead, projectRemoteMediaRead } from './hbs-harness-media-read'
import { projectHbsHarnessExtractKeyframes } from './hbs-harness-extract-keyframes'
import {
  getCanonicalToolRegistryEntry,
  type CanonicalToolRegistryEntry,
} from '@shared/tools/canonicalToolRegistry'
import { createDedicatedRuntimeToolParameters } from '@shared/tools/dedicatedRuntimeToolSchema'
import { describeTerminalOutputRead } from '../../terminal/terminal-model-context'
import {
  answeredQuestionCount,
  buildClarificationRequestFromToolArgs,
  buildClarificationResult,
  CLARIFICATION_TOOL_NAME,
  createClarificationToolParameters,
  type ClarificationRequest,
  type ClarificationResult,
} from '@shared/tools/clarification'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import { safeJsonStringify } from '../../ai/direct-api-host-tools/provider-json'
import { createHbsHarnessSessionReadToolResolver } from './hbs-harness-session-attachment-tools'
import { evaluateAgentLifecycleHooks } from '../hooks/agent-hook-runtime'
import { bindProviderNeutralCommandTaskOrigin } from '../../tools/runtime-command/provider-neutral-command-executor'
import {
  projectRuntimeCapabilityExecutionForModel,
} from '../../ai/direct-api-host-tools/runtime-capability-model-projection'
import type { ClarificationRequestHandler } from '../../ai/types'
import {
  getMainSessionRuntimeAuthorityGeneration,
} from '../../persistence/session-runtime-authority-lifecycle'
import { getDb } from '../../persistence/database/app-database'
import { readSessionWakeState } from '../../persistence/database/session-async-state-store'
import { updateRuntimeTodos } from '../long-tasks/runtime-todo-store'
import {
  isIssuedHbsTurnPermissionState,
  type HbsTurnPermissionState,
} from '../../tools/permissions/turn-permission-state'
import { revalidateWorkspaceToolFilesystem } from '../../tools/workspace-files/workspace-search-snapshots'
import type {
  HbsCommandApprovalRequester,
} from '../../tools/permissions/command-approval-request'
import {
  getWorkspaceFilesystemAuthorityPort,
} from '../../workspace/files/workspace-filesystem-authority-port'
import {
  bindRuntimeCapabilityExecutionToHost,
  runtimeCapabilityIdentityMatches,
} from '../runtime-control/runtime-capability-host-binding'
import {
  createMainHostRuntimeCapabilityExecutionTransaction,
  type MainHostDurableExecutionObserverResolver,
  type MainHostRuntimeCapabilityExecutionSuccess,
  type MainHostRuntimeCapabilityTransactionRejection,
} from '../runtime-control/main-host-runtime-capability-execution-transaction'
import {
  projectRuntimeImagePart, takeProviderImageSidecarRuntimePromptImage,
  type ProviderImageSidecar,
} from '../../providers/assets/provider-image-sidecar'
import { projectProviderPromptImage } from '../../providers/assets/provider-prompt-image'
import type {
  RuntimeCapabilityExecutionRecordOutcome,
} from '../runtime-events/runtime-capability-execution-recorder'
import {
  createHbsHarnessToolResolver,
  type HbsHarnessToolExecutionPort,
  type HbsHarnessToolHostOutcome,
  type HbsHarnessToolRegistration,
} from './hbs-harness-tool-resolver'
import {
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  type HbsHarnessWorkspaceRuntimeToolName,
} from './hbs-harness-workspace-runtime-tool-contract'

export {
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  type HbsHarnessWorkspaceRuntimeToolName,
} from './hbs-harness-workspace-runtime-tool-contract'

export interface CreateHbsHarnessWorkspaceRuntimeToolBindingInput {
  readonly sessionId: string
  /** Harness Core Turn id; distinct from the permission state's private Turn id. */
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly workspacePath: string
  /** Exact supported subset of the final Host-admitted capability entries. */
  readonly capabilityEntries: readonly Readonly<RuntimeCapabilityEntry>[]
  /** Exact supported subset after permission/profile/workspace filtering. */
  readonly executableToolNames: readonly string[]
  readonly pendingMcp?: Readonly<{
    servers: readonly MountedMcpServiceSummary[]
    resolve: (serverId: string) => Promise<RuntimeCapabilityEntry[]>
    diagnose?: (serverId: string) => Promise<Readonly<{ status: 'needs-auth' | 'unavailable'; summary: string }> | undefined>
      | Readonly<{ status: 'needs-auth' | 'unavailable'; summary: string }>
      | undefined
  }>
  /** Original formats accepted for this route, before endpoint send preparation. */
  readonly providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  /** Native document slicing is independent of proactive audio/video reading. */
  readonly providerMultimodalFileSupport?: boolean
  readonly providerMediaReadRoute?: MediaReadRoute
  readonly youtubeDisabled?: boolean
  readonly providerMediaReadDisabled?: boolean
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  /** Main-owned per-dispatch approval channel; never obtained from a Provider adapter. */
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly clarificationRequestHandler?: ClarificationRequestHandler
  readonly updateRuntimeTodos?: typeof updateRuntimeTodos
  readonly recordRuntimeCapabilityExecution?: (input: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>) => RuntimeCapabilityExecutionRecordOutcome
  readonly dispatchSignal?: AbortSignal
  readonly model?: string
  readonly apiProvider?: string
  readonly reasoningEffort?: string
}

const workspaceRuntimeToolBindingBrand: unique symbol = Symbol(
  'hbs-harness-workspace-runtime-tool-binding',
)
const issuedWorkspaceRuntimeToolBindings = new WeakSet<object>()

export interface HbsHarnessWorkspaceRuntimeToolBinding {
  readonly [workspaceRuntimeToolBindingBrand]: true
  readonly resolveTools: HarnessToolResolver
}

export function createHbsHarnessAgentTaskToolBinding(input: HbsHarnessAgentTaskToolOptions & {
  readonly toolNames: readonly string[]
  readonly workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
  readonly workflows?: StageWorkflowService
  readonly asyncToolSurfaceVersion?: AsyncTaskSurfaceVersion
  readonly workspacePath?: string
  readonly getExecutionContext?: () => ToolExecutionContext | undefined
  readonly provider?: string
  readonly model?: string
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('agent_task_workspace_binding_invalid')
  const allowed = new Set(input.toolNames)
  const v2 = input.asyncToolSurfaceVersion === 'v2'
  const agentTools = v2 ? createHbsHarnessAsyncToolsV2Resolver(input) : createHbsHarnessAgentTaskToolResolver(input)
  const workflowTools = !v2 && input.workflows ? createHbsHarnessStageWorkflowToolResolver({ ...input, workflows: input.workflows }) : undefined
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => {
      const workspaceTools = await input.workspaceBinding?.resolveTools(context) ?? []
      const controls = allowed.size ? [...await agentTools(context), ...(await workflowTools?.(context) ?? [])] : []
      const tools = [...(v2 ? adaptWorkspaceToolsForAsyncSurfaceV2(workspaceTools) : workspaceTools), ...controls.filter(tool => allowed.has(tool.name))]
      return Object.freeze(tools.map(tool => Object.freeze({ ...tool, execute: async (request: Parameters<HarnessTool['execute']>[0]) => {
        if (input.work) resolveAgentTaskWork(input.work, input.sessionId)
        return await tool.execute(request)
      } })))
    },
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

export function createHbsHarnessGoalToolBinding(input: HbsHarnessGoalToolOptions & {
  readonly toolNames: readonly string[]
  workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>; signal?: AbortSignal
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('hbs_goal_workspace_binding_invalid')
  const goalTools = createHbsHarnessGoalToolResolver(input)
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze([
      ...input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : [],
      ...(await goalTools(context)).filter(tool => input.toolNames.includes(tool.name)),
    ]),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

export function createHbsHarnessOrchestratorToolBinding(input: HbsHarnessOrchestratorToolOptions & {
  workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('hbs_orchestrator_workspace_binding_invalid')
  const orchestratorTools = createHbsHarnessOrchestratorToolResolver(input)
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze([
      ...input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : [],
      ...await orchestratorTools(context),
    ]),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

/** Prevents further non-orchestrator tool execution once the turn has committed a phase handoff, without mutating wire tool declarations. */
export function wrapHbsHarnessOrchestratorPostHandoffGuard(
  workspaceBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>,
  isHandoffCommitted: () => boolean,
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (!isIssuedHbsHarnessWorkspaceRuntimeToolBinding(workspaceBinding)) {
    throw new Error('hbs_orchestrator_post_handoff_binding_invalid')
  }
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze(
      (await workspaceBinding.resolveTools(context)).map((tool): HarnessTool => Object.freeze({
        ...tool,
        execute: async (executionContext: Parameters<HarnessTool['execute']>[0]) => {
          if (
            isHandoffCommitted()
            && tool.name !== EXIT_PLAN_MODE_TOOL_NAME
            && tool.name !== REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME
          ) {
            return {
              status: 'failed' as const,
              retryable: false,
              content: [{ type: 'text' as const, text: '当前回合已完成编排阶段交接，请勿继续调用其他工具，立即结束本轮。' }],
              metadata: { executed: false, targetStarted: false },
            }
          }
          return await tool.execute(executionContext)
        },
      })),
    ),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

export function createHbsHarnessSkillToolBinding(input: HbsHarnessSkillToolOptions & {
  readonly workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('skills_workspace_binding_invalid')
  const skills = createHbsHarnessSkillToolResolver(input)
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze([
      ...input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : [], ...await skills(context),
    ]),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

export function createHbsHarnessGenUiToolBinding(input: HbsHarnessGenUiToolOptions & {
  readonly workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('gen_ui_workspace_binding_invalid')
  const genUi = createHbsHarnessGenUiToolResolver(input)
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze([
      ...input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : [], ...await genUi(context),
    ]),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

export function createHbsHarnessSettingsToolBinding(input: HbsHarnessSettingsToolOptions & {
  readonly workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
}): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('settings_workspace_binding_invalid')
  const settings = createHbsHarnessSettingsToolResolver(input)
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => Object.freeze([
      ...input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : [], ...await settings(context),
    ]),
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

// These declarations depend on the current session role, configured services or mounted catalog.
const sessionSpecificToolNames = new Set([
  'access_mcp_service', 'run_tool_script', 'access_tool_catalog',
])

export function orderHbsToolDeclarations<T extends { readonly name: string }>(tools: readonly T[]): readonly T[] {
  const common: T[] = []
  const sessionBuiltin: T[] = []
  const mcpTools: T[] = []
  for (const tool of tools) {
    if (tool.name.startsWith('mcp_')) mcpTools.push(tool)
    else if (sessionSpecificToolNames.has(tool.name)) sessionBuiltin.push(tool)
    else common.push(tool)
  }
  mcpTools.sort((left, right) => left.name.localeCompare(right.name))
  return Object.freeze([...common, ...sessionBuiltin, ...mcpTools])
}

/** Add orchestration only after all leaf owners have admitted this exact turn's surface. */
export function createHbsHarnessProgrammaticToolBinding(workspaceBinding: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>, runCodeEnabled = true,
  selectedSessionTool: (name: string) => boolean = () => true, options?: Readonly<HbsToolDisclosureOptions & SecretaryToolBindingOptions & {
    extensionTools?: readonly string[]
    asyncToolsEnabled?: boolean | 'claude'
    userMessageModel?: string
    sendCallInvite?: Parameters<typeof inviteCallTool>[1]
    sceneToolAllowed?: (name: string) => boolean
    delegatedTask?: boolean
    signal?: AbortSignal
  }>): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  if (!isIssuedHbsHarnessWorkspaceRuntimeToolBinding(workspaceBinding)) throw new Error('programmatic_workspace_binding_invalid')
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (context: Readonly<HarnessToolResolverContext>) => {
      if (options?.extensionTools) {
        const names = new Set(options.extensionTools)
        return (await workspaceBinding.resolveTools(context)).filter(tool => names.has(tool.name)).map(tool => ({ ...tool, modelVisibility: 'direct' as const }))
      }
      if (options?.secretaryTools) {
        return bindSecretaryTools(context.sessionId, await workspaceBinding.resolveTools(context), options)
      }
      const callTools = liveCallTools(context.sessionId, options?.liveCallId)
      if (options?.sendCallInvite) callTools.push(inviteCallTool(context.sessionId, options.sendCallInvite))
      const asyncToolsEnabled = options?.asyncToolsEnabled ?? true
      const scheduleLeaves = createHbsScheduleTools({
        sessionId: context.sessionId,
        runtimeAuthorityGeneration: options?.runtimeAuthorityGeneration ?? getMainSessionRuntimeAuthorityGeneration(context.sessionId),
        signal: options?.signal ?? context.signal,
      })
        .filter(tool => selectedSessionTool(resolveBuiltinToolLogicalName(tool.name)))
      const leaves = [...await workspaceBinding.resolveTools(context), ...callTools, ...scheduleLeaves].filter(tool => !options?.sceneToolAllowed || options.sceneToolAllowed(tool.name)).map((tool): HarnessTool => Object.freeze({
        ...tool,
        ...(tool.name === 'ask_user_question' && asyncToolsEnabled === true ? {
          inputSchema: (() => {
            const parameters = createClarificationToolParameters({ includeTaskHandle: true })
            assertObjectJsonSchema(parameters)
            return parameters
          })(),
        } : {}),
        modelVisibility: isProgrammaticToolCandidate(tool, options) && (!options?.sceneToolAllowed || options.sceneToolAllowed('access_tool_catalog')) ? 'programmatic' : 'direct',
      }))
      const userMessageModel = !options?.delegatedTask && leaves.some(tool => tool.name === CLARIFICATION_TOOL_NAME && tool.modelVisibility === 'direct')
        ? options?.userMessageModel : undefined
      const additional = [...createHbsFileEditingTools(leaves), ...createHbsHarnessInteractionTools({ asyncToolsEnabled, userMessageModel })]
        .filter(tool => !(ADDITIONAL_SESSION_TOOL_NAMES as readonly string[]).includes(resolveBuiltinToolLogicalName(tool.name)) || selectedSessionTool(resolveBuiltinToolLogicalName(tool.name)))
      const entryPoints = options?.catalogEnabled === false ? [] : createHbsHarnessProgrammaticTools(leaves, runCodeEnabled, options?.delegatedTask, options?.discoveryRules, options?.activeModel)
      return orderHbsToolDeclarations([...leaves, ...additional, ...entryPoints].filter(tool => !options?.sceneToolAllowed || options.sceneToolAllowed(tool.name)))
    },
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

/** A single turn keeps its declared surface while Main refreshes the user-bound review authority. */
export function createSteerableHbsHarnessToolBinding(initial: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>) {
  if (!isIssuedHbsHarnessWorkspaceRuntimeToolBinding(initial)) throw new Error('hbs_workspace_runtime_steering_binding_invalid')
  let context: Readonly<HarnessToolResolverContext> | undefined
  let current: readonly HarnessTool[] | undefined
  let inFlight = 0
  const signature = (tools: readonly HarnessTool[]) => tools.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema, async: tool.async, modelVisibility: tool.modelVisibility ?? 'direct',
    concurrency: tool.concurrency, executionKind: tool.executionKind, validates: Boolean(tool.validate), lifecycleGate: Boolean(tool.isAvailable),
  }))
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: async (resolverContext: Readonly<HarnessToolResolverContext>) => {
      if (context) throw new Error('hbs_workspace_runtime_steering_resolver_reused')
      context = resolverContext
      current = await initial.resolveTools(resolverContext)
      return Object.freeze(current.map((tool, index): HarnessTool => Object.freeze({
        ...tool,
        ...(tool.isAvailable ? { isAvailable: (availabilityContext: Parameters<NonNullable<HarnessTool['isAvailable']>>[0]) => current![index]!.isAvailable!(availabilityContext) } : {}),
        ...(tool.validate ? { validate: (args: Parameters<NonNullable<HarnessTool['validate']>>[0]) => current![index]!.validate!(args) } : {}),
        execute: async (executionContext: Parameters<HarnessTool['execute']>[0]) => {
          const admitted = current![index]!
          inFlight += 1
          try { return await admitted.execute(executionContext) } finally { inFlight -= 1 }
        },
      })))
    },
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return Object.freeze({
    binding,
    async replace(next: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>, session: HarnessSessionSnapshot): Promise<void> {
      if (!context || !current || inFlight || context.signal.aborted || session.id !== context.sessionId
          || !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(next) || next === binding) {
        throw new Error('hbs_workspace_runtime_steering_binding_invalid')
      }
      const tools = await next.resolveTools({ ...context, session })
      if (context.signal.aborted || inFlight || !isDeepStrictEqual(signature(current), signature(tools))) {
        throw new Error('hbs_workspace_runtime_steering_surface_changed')
      }
      current = tools
    },
  })
}

export interface CreateDeferredHbsHarnessWorkspaceRuntimeToolBindingInput {
  readonly sessionId: string
  readonly turnId: string
  /**
   * Resolves only after Harness Core has durably started this exact Turn. The
   * returned binding must be a separately issued, fully admitted Main binding.
   */
  readonly resolveBinding: (
    context: Readonly<HarnessToolResolverContext>,
  ) => Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
    | Promise<Readonly<HbsHarnessWorkspaceRuntimeToolBinding>>
}

interface AdmittedRuntimeTool {
  readonly capability: RuntimeCapabilityEntry
  readonly registration: Readonly<HbsHarnessToolRegistration>
  readonly mcpBinding?: HostMcpServerToolBinding
}

interface WorkspaceRuntimeToolSnapshot {
  readonly sessionId: string
  readonly turnId: string
  readonly runtimeAuthorityGeneration: number
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly workspacePath: string
  readonly capabilities: readonly RuntimeCapabilityEntry[]
  readonly toolsByCapabilityId: ReadonlyMap<string, Readonly<AdmittedRuntimeTool>>
  readonly providerImageMediaTypes?: ReadonlySet<RuntimePromptImageMediaType>
  readonly providerMultimodalFileSupport?: boolean
  readonly providerMediaReadRoute?: MediaReadRoute
  readonly youtubeDisabled?: boolean
  readonly resolveDurableExecutionObserver?: MainHostDurableExecutionObserverResolver
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly clarificationRequestHandler?: ClarificationRequestHandler
  readonly updateRuntimeTodos: typeof updateRuntimeTodos
  readonly recordRuntimeCapabilityExecution: NonNullable<
    CreateHbsHarnessWorkspaceRuntimeToolBindingInput['recordRuntimeCapabilityExecution']
  >
  readonly dispatchSignal?: AbortSignal
  readonly model?: string
  readonly apiProvider?: string
  readonly reasoningEffort?: string
}

const REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/u

function requireIdentifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value !== value.trim()
    || /[\0\r\n]/u.test(value)
  ) {
    throw new TypeError(`${label} must be a normalized identifier.`)
  }
  return value
}

function requireOptionalIdentifier(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requireIdentifier(value, label)
}

function sameHostPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function isCurrentWorkspaceExecutionContext(context: Readonly<ToolExecutionContext>): boolean {
  try {
    return getWorkspaceFilesystemAuthorityPort().isCurrentContext(context)
  } catch {
    return false
  }
}

function snapshotCapability(entry: Readonly<RuntimeCapabilityEntry>): RuntimeCapabilityEntry {
  return cloneFrozenJsonValue(
    entry as unknown as JsonValue,
  ) as unknown as RuntimeCapabilityEntry
}

function snapshotProviderImageMediaTypes(
  value: readonly RuntimePromptImageMediaType[] | undefined,
): ReadonlySet<RuntimePromptImageMediaType> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((mediaType) => !isRuntimePromptImageMediaType(mediaType))) {
    throw new TypeError('providerImageMediaTypes must contain only supported runtime image media types.')
  }
  return new Set(value)
}

const SUPPORTED_HOST_RUNTIME_TOOL_NAMES: ReadonlySet<string> = new Set(
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
)

function isCanonicalHostRuntimeTool(
  capability: Readonly<RuntimeCapabilityEntry>,
  canonical: Readonly<CanonicalToolRegistryEntry>,
): boolean {
  if (!SUPPORTED_HOST_RUNTIME_TOOL_NAMES.has(canonical.logicalName)) return false
  const expected = createBuiltinCapability(canonical.logicalName)
  return runtimeCapabilityIdentityMatches(expected, capability)
    && capability.kind === 'builtin.tool'
    && capability.actionKind === expected.actionKind
    && capability.destructive === expected.destructive
    && capability.concurrencySafe === expected.concurrencySafe
    && capability.enabled === true
    && capability.mounted === true
    && capability.trust === 'builtin'
    && capability.sourceRef.kind === 'builtin'
    && capability.sourceRef.id === 'profile-tools'
    && capability.sourceRef.source === 'builtin'
    && capability.audit.executable === true
    && capability.audit.state === 'ready'
    && canonical.exposure === 'model-visible'
    && canonical.schema !== null
}

function createHostToolParameters(
  logicalName: HbsHarnessWorkspaceRuntimeToolName,
  capability: RuntimeCapabilityEntry,
  view: 'model' | 'validation' = 'model',
): Record<string, unknown> {
  if (logicalName === 'browser' || logicalName === 'present_browser') {
    const definition = getBrowserControlToolDefinition(logicalName)
    if (!definition) throw new Error('browser_control_plugin_not_installed_or_enabled')
    return definition.parameters
  }
  if (isComputerUseToolName(logicalName)) {
    const definition = getComputerUseToolDefinition(logicalName, view)
    if (!definition) throw new Error('computer_use_plugin_not_installed_or_enabled')
    // A previously installed desktop plugin can still declare the old controls.
    if (logicalName === 'observe' && isJsonObject(definition.parameters.properties)) {
      const { resolution: _old, screenshot_resolution: _preset, ...properties } = definition.parameters.properties
      return { ...definition.parameters, properties }
    }
    return definition.parameters
  }
  if (logicalName === TODO_WRITE_TOOL_NAME) return createRuntimeTodoWriteJsonSchema()
  return createDedicatedRuntimeToolParameters(capability)
}

function hostToolDescription(
  logicalName: HbsHarnessWorkspaceRuntimeToolName,
  canonical: Readonly<CanonicalToolRegistryEntry>,
): string | undefined {
  if (logicalName === 'browser' || logicalName === 'present_browser') return getBrowserControlToolDefinition(logicalName)?.description
  if (isComputerUseToolName(logicalName)) return getComputerUseToolDefinition(logicalName)?.description
  if (logicalName === TODO_WRITE_TOOL_NAME) return RUNTIME_TODO_WRITE_MODEL_DESCRIPTION
  if (logicalName === 'file_read') return describeTerminalOutputRead(canonical.description)
  return canonical.description
}

function snapshotAdmittedTools(
  input: Readonly<Pick<CreateHbsHarnessWorkspaceRuntimeToolBindingInput,
    'capabilityEntries' | 'executableToolNames' | 'providerMediaReadRoute' | 'providerMediaReadDisabled' | 'youtubeDisabled'>>,
): readonly Readonly<AdmittedRuntimeTool>[] {
  if (!Array.isArray(input.capabilityEntries) || !Array.isArray(input.executableToolNames)) {
    throw new TypeError('The admitted tool surface must contain arrays.')
  }
  const supportedNames = new Set<string>(HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES)
  for (const entry of input.capabilityEntries) {
    if (isDiscoveredHbsMcpCapability(entry)) supportedNames.add(entry.name)
  }
  if (
    input.executableToolNames.some((name) => !supportedNames.has(name))
    || input.capabilityEntries.some((entry) => !supportedNames.has(entry.name))
  ) {
    throw new Error('hbs_workspace_runtime_tool_surface_contains_unsupported_capability')
  }
  const executableNames = new Set(input.executableToolNames)
  if (executableNames.size !== input.executableToolNames.length) {
    throw new Error('hbs_workspace_runtime_tool_surface_not_exact')
  }
  const admitted: Readonly<AdmittedRuntimeTool>[] = []
  const capabilityIds = new Set<string>()
  const wireNames = new Set<string>()

  for (const logicalName of HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES) {
    if (!executableNames.has(logicalName)) continue
    const matches = input.capabilityEntries.filter((entry) => entry.name === logicalName)
    if (matches.length !== 1) {
      throw new Error(
        matches.length === 0
          ? `hbs_workspace_runtime_tool_capability_missing:${logicalName}`
          : `hbs_workspace_runtime_tool_capability_ambiguous:${logicalName}`,
      )
    }
    const canonical = getCanonicalToolRegistryEntry(logicalName)
    if (!canonical || !isCanonicalHostRuntimeTool(matches[0]!, canonical)) {
      throw new Error(`hbs_workspace_runtime_tool_capability_invalid:${logicalName}`)
    }
    const capability = snapshotCapability(matches[0]!)
    if (capabilityIds.has(capability.id) || wireNames.has(canonical.wireName)) {
      throw new Error(`hbs_workspace_runtime_tool_identity_collision:${logicalName}`)
    }
    capabilityIds.add(capability.id)
    wireNames.add(canonical.wireName)
    const inputSchema = logicalName === 'media_read'
      ? createMediaReadParameters(input.providerMediaReadRoute, input.providerMediaReadRoute === 'google' && !input.youtubeDisabled)
      : createHostToolParameters(logicalName, capability)
    assertObjectJsonSchema(inputSchema)
    const desktopSchema = logicalName === 'observe' || logicalName === 'act'
      ? createHostToolParameters(logicalName, capability, 'validation') : undefined
    if (desktopSchema) assertObjectJsonSchema(desktopSchema)
    const description = hostToolDescription(
      logicalName,
      canonical,
    )
    admitted.push(Object.freeze({
      capability,
      registration: Object.freeze({
        capabilityId: capability.id,
        ...(logicalName === 'file_read' && executableNames.has('media_read') && !input.providerMediaReadDisabled && input.providerMediaReadRoute === 'google'
          ? legacyMediaSliceValidation(inputSchema) : {}),
        // Validate existing desktop calls without putting legacy controls back on the model surface.
        ...(desktopSchema
          ? {
              schemaValidation: 'host' as const,
              validate(args: unknown) {
                if (logicalName === 'observe' && isJsonObject(args)) {
                  const { resolution, screenshot_resolution, ...rest } = args
                  const hint = resolution ?? screenshot_resolution
                  if ((resolution === undefined || screenshot_resolution === undefined)
                    && typeof hint === 'string' && ['low', 'medium', 'high', 'ultra_high'].includes(hint)) {
                    return validateToolArguments(desktopSchema, rest)
                  }
                }
                return validateToolArguments(desktopSchema, args)
              },
            } : {}),
        ...(logicalName === CLARIFICATION_TOOL_NAME ? { executionKind: 'interaction' as const } : {}),
        definition: Object.freeze({
          name: canonical.wireName,
          ...(logicalName === CLARIFICATION_TOOL_NAME ? { async: true } : {}),
          ...(description ? { description } : {}),
          inputSchema,
        }),
        ...(canonical.concurrencySafe === true || logicalName === CLARIFICATION_TOOL_NAME
          ? { concurrency: 'parallel_safe' as const }
          : {}),
      }),
    }))
  }
  if (
    input.capabilityEntries.length !== executableNames.size
    || input.capabilityEntries.some((entry) => !executableNames.has(entry.name))
  ) {
    throw new Error('hbs_workspace_runtime_tool_surface_not_exact')
  }
  const mcpEntries = input.capabilityEntries.filter(entry => entry.kind === 'mcp.tool')
  const mcpSnapshots = snapshotHbsMcpTools(mcpEntries)
  for (const [index, entry] of mcpEntries.entries()) {
    const { binding, registration, executionCapability } = mcpSnapshots[index]!
    if (capabilityIds.has(entry.id) || wireNames.has(registration.definition.name)) {
      throw new Error(`hbs_workspace_runtime_tool_identity_collision:${entry.name}`)
    }
    capabilityIds.add(entry.id)
    wireNames.add(registration.definition.name)
    admitted.push(Object.freeze({ capability: snapshotCapability(executionCapability), registration, mcpBinding: binding }))
  }
  return Object.freeze(admitted)
}

/** Rebuilds the normal Host schema projection without issuing executable authority. */
export function projectHbsHarnessWorkspaceToolDefinitions(
  activeToolNames: readonly string[],
  providerMediaReadRoute?: MediaReadRoute,
): readonly HarnessToolDefinition[] {
  const executableToolNames = HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES.filter((name) => (
    activeToolNames.includes(name)
    && hasRequiredControlPlugin(name)
  ))
  const tools = snapshotAdmittedTools({
    executableToolNames,
    providerMediaReadRoute,
    capabilityEntries: executableToolNames.map((name) => createBuiltinCapability(name)),
  })
  return Object.freeze(tools.map((tool) => tool.registration.definition))
}

function assertInitialAuthority(
  input: Readonly<CreateHbsHarnessWorkspaceRuntimeToolBindingInput>,
  sessionId: string,
  workspacePath: string,
): void {
  if (
    !Number.isSafeInteger(input.runtimeAuthorityGeneration)
    || input.runtimeAuthorityGeneration < 0
    || getMainSessionRuntimeAuthorityGeneration(sessionId) !== input.runtimeAuthorityGeneration
  ) {
    throw new Error('hbs_workspace_runtime_tool_generation_invalid')
  }
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || !revalidateWorkspaceToolFilesystem(input.permissionState)
    || input.permissionState.sessionId !== sessionId
  ) {
    throw new Error('hbs_workspace_runtime_tool_permission_invalid')
  }
  if (
    !isCurrentWorkspaceExecutionContext(input.executionContext)
    || input.executionContext.sessionId !== sessionId
    || input.executionContext.workspaceId !== input.permissionState.workspaceId
    || !input.executionContext.workspaceRoot
    || !sameHostPath(input.executionContext.workspaceRoot, workspacePath)
    || !sameHostPath(input.permissionState.workspaceRoot, workspacePath)
  ) {
    throw new Error('hbs_workspace_runtime_tool_workspace_invalid')
  }
}

function currentAuthorityFailure(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  signal: AbortSignal,
): string | null {
  if (signal.aborted || snapshot.dispatchSignal?.aborted) {
    return 'hbs_workspace_runtime_tool_cancelled'
  }
  if (
    getMainSessionRuntimeAuthorityGeneration(snapshot.sessionId)
      !== snapshot.runtimeAuthorityGeneration
  ) {
    return 'hbs_workspace_runtime_authority_revoked'
  }
  if (
    !isIssuedHbsTurnPermissionState(snapshot.permissionState)
    || !revalidateWorkspaceToolFilesystem(snapshot.permissionState)
    || snapshot.permissionState.sessionId !== snapshot.sessionId
  ) {
    return 'hbs_workspace_runtime_permission_changed'
  }
  if (
    !isCurrentWorkspaceExecutionContext(snapshot.executionContext)
    || snapshot.executionContext.sessionId !== snapshot.sessionId
    || snapshot.executionContext.workspaceId !== snapshot.permissionState.workspaceId
    || !snapshot.executionContext.workspaceRoot
    || !sameHostPath(snapshot.executionContext.workspaceRoot, snapshot.workspacePath)
    || !sameHostPath(snapshot.permissionState.workspaceRoot, snapshot.workspacePath)
  ) {
    return 'hbs_workspace_runtime_workspace_changed'
  }
  return null
}

function fixedOutcomeContent(reasonCode: string): HbsHarnessToolHostOutcome['content'] {
  return Object.freeze([Object.freeze({
    type: 'text' as const,
    text: safeJsonStringify({
      status: 'unavailable',
      reasonCode,
      safeSummary: 'The Host workspace tool boundary could not complete this call.',
      guidance: 'Do not bypass the Host boundary. Continue without this result.',
    }),
  })])
}

function cancelledOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'cancelled' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
  })
}

function failedOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'failed' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
    retryable: false,
  })
}

function postExecutionUnknownOutcome(reasonCode: string): HbsHarnessToolHostOutcome {
  return Object.freeze({
    status: 'post_execution_unknown' as const,
    content: fixedOutcomeContent(reasonCode),
    reasonCode,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isMcpContentEquivalentToStructuredContent(
  rawContent: unknown,
  structuredContent: unknown,
): boolean {
  if (structuredContent === undefined || !Array.isArray(rawContent) || rawContent.length !== 1) {
    return false
  }
  const onlyBlock = rawContent[0]
  if (!isRecord(onlyBlock) || onlyBlock.type !== 'text' || typeof onlyBlock.text !== 'string') {
    return false
  }
  const trimmed = onlyBlock.text.trim()
  if (!trimmed) return false
  try {
    if (onlyBlock.text === JSON.stringify(structuredContent) || trimmed === JSON.stringify(structuredContent)) {
      return true
    }
  } catch {
    return false
  }
  const firstChar = trimmed[0]
  if (firstChar !== '{' && firstChar !== '[' && firstChar !== '"' && firstChar !== '-' && !(firstChar && firstChar >= '0' && firstChar <= '9') && trimmed !== 'true' && trimmed !== 'false' && trimmed !== 'null') {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isDeepStrictEqual(parsed, structuredContent)
  } catch {
    return false
  }
}

function readSafeReasonCode(
  result: Readonly<RuntimeCapabilityExecutionResult>,
): string | undefined {
  const output = isRecord(result.output) ? result.output : undefined
  const data = output && isRecord(output.data) ? output.data : undefined
  const candidates = [
    result.recoveryPolicy?.code,
    result.runtimeDecision?.reasonCode,
    output?.reasonCode,
    data?.reasonCode,
  ]
  return candidates.find((value): value is string => (
    typeof value === 'string' && REASON_CODE_PATTERN.test(value)
  ))
}

function linkAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): Readonly<{ signal: AbortSignal; dispose: () => void }> {
  const unique = [...new Set(signals.filter((signal): signal is AbortSignal => Boolean(signal)))]
  if (unique.length === 1) return Object.freeze({ signal: unique[0]!, dispose: () => {} })
  const controller = new AbortController()
  const listeners = unique.map(signal => ({ signal, abort: () => controller.abort(signal.reason) }))
  for (const { signal, abort } of listeners) {
    if (signal.aborted) {
      abort()
      break
    }
    signal.addEventListener('abort', abort, { once: true })
  }
  return Object.freeze({
    signal: controller.signal,
    dispose: () => {
      for (const { signal, abort } of listeners) signal.removeEventListener('abort', abort)
    },
  })
}

function isDurableFileMutation(tool: Readonly<AdmittedRuntimeTool>): boolean {
  return tool.capability.name === 'file_write' || tool.capability.name === 'file_edit'
}

function transactionRejectionOutcome(
  rejection: Readonly<MainHostRuntimeCapabilityTransactionRejection>,
): HbsHarnessToolHostOutcome {
  const reasonCode = `hbs_workspace_runtime_tool_${rejection.reason}`
  switch (rejection.reason) {
    case 'dispatch_closed':
      return cancelledOutcome(reasonCode)
    case 'result_snapshot_invalid':
    case 'result_schema_invalid':
    case 'durable_execution_in_doubt':
    case 'durable_result_replay_unavailable':
    case 'durable_result_replay_invalid':
    case 'durable_result_settlement_failed':
      return postExecutionUnknownOutcome(reasonCode)
    default:
      return failedOutcome(reasonCode)
  }
}

function isEffectfulTool(tool: Readonly<AdmittedRuntimeTool>, args: Readonly<Record<string, unknown>>): boolean {
  if (tool.capability.kind !== 'builtin.tool') return false
  if (tool.capability.name === 'browser') return typeof args.action !== 'string'
    || !['tabs', 'downloads', 'snapshot', 'screenshot', 'wait', 'find_text', 'dropdown_options'].includes(args.action)
  if (tool.capability.name === 'act') return !!args.batch || !['annotate', 'clear_annotations'].includes(String(args.action))
  if (tool.capability.name === 'live_watch') return args.action !== 'status'
  if (tool.capability.name === 'window_manage') return typeof args.op !== 'string' || !['list', 'list_monitors'].includes(args.op)
  return isDurableFileMutation(tool)
    || tool.capability.name === 'generate_3d'
    || tool.capability.name === 'generate_video'
    || tool.capability.name === 'generate_image'
    || tool.capability.name === 'run_command'
    || tool.capability.name === 'task_output'
    || tool.capability.name === TODO_WRITE_TOOL_NAME
}

function createHostRuntimeExecutionRequest(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  args: Readonly<Record<string, unknown>>,
): RuntimeCapabilityExecutionRequest {
  return Object.freeze({
    capability: tool.capability,
    args,
    sessionId: snapshot.sessionId,
    backendType: 'native_agent',
    ...(snapshot.model ? { model: snapshot.model } : {}),
    ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
    workspacePath: snapshot.workspacePath,
    emitTrace: true,
  })
}

function projectRuntimeExecutionOutcome(
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  execution: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>,
): HbsHarnessToolHostOutcome {
  let projection: ReturnType<typeof projectRuntimeCapabilityExecutionForModel>
  try {
    projection = projectRuntimeCapabilityExecutionForModel({
      execution,
      toolCallId: request.invocationId,
      revisionRef: null,
      runtimeCapability: tool.capability,
    })
  } catch {
    return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_projection_failed')
  }
  const outputData = isRecord(execution.result.output) && isRecord(execution.result.output.data) ? execution.result.output.data : undefined
  const mcpCall = tool.capability.kind === 'mcp.tool'
    && execution.result.dispatch?.handler === 'host-mcp-tool-call'
    && outputData?.serverId === execution.result.dispatch.serverId
    && typeof outputData?.toolName === 'string' && typeof outputData.ok === 'boolean'
    && Array.isArray(outputData.errors) ? outputData : undefined
  const mcpResult = mcpCall && isRecord(mcpCall.result) ? mcpCall.result : undefined
  let targetStarted: boolean | undefined
  if (tool.capability.kind === 'mcp.tool') for (let index = execution.result.auditEvents.length - 1; index >= 0; index -= 1) {
    const observed = execution.result.auditEvents[index].data?.targetStarted
    if (typeof observed === 'boolean') { targetStarted = observed; break }
  }
  const hostBrowserResult = tool.capability.kind === 'builtin.tool' && tool.capability.name === 'browser'
    && execution.result.dispatch?.handler === 'host-browser-tool'
  const hostComputerUseResult = tool.capability.kind === 'builtin.tool' && isComputerUseToolName(tool.capability.name)
    && execution.result.dispatch?.handler === 'host-computer-use-tool'
  const reasonCode = readSafeReasonCode(execution.result)
  const hostComputerUseSideEffectUnknown = hostComputerUseResult
    && !execution.result.ok
    && (
      outputData?.sideEffectUnknown === true
      || reasonCode === 'computer_use_cancelled_in_flight'
    )
  if ((hostBrowserResult || (hostComputerUseResult && !hostComputerUseSideEffectUnknown)) && typeof outputData?.targetStarted === 'boolean') {
    targetStarted = outputData.targetStarted
  }
  const targetFacts = targetStarted === undefined ? {} : { executed: targetStarted, targetStarted }
  const hostMcpFailure = tool.capability.kind === 'mcp.tool' && !mcpCall && !execution.result.ok
  const reviewerFailure = hostMcpFailure ? projectHbsCommandApprovalReviewerFailure(outputData?.reviewerFailure) : undefined
  const retryable = hostComputerUseSideEffectUnknown
    ? false
    : (hostMcpFailure || (hostBrowserResult || hostComputerUseResult) && !execution.result.ok) && typeof outputData?.retryable === 'boolean'
        ? outputData.retryable
        : projection.harnessResult.retryable
  const deduplicateStructuredContent = mcpCall !== undefined
    && isMcpContentEquivalentToStructuredContent(mcpCall.content, mcpResult?.structuredContent)
  const modelJson = serializeJson(
    // MCP isError content is an actionable tool result too. The generic Host
    // failure projection intentionally omits arbitrary output, so keep the
    // normalized protocol fields here (never the response's app-only _meta).
    (mcpCall ? {
      ok: mcpCall.ok, status: mcpCall.status, ...targetFacts,
      content: deduplicateStructuredContent
        ? undefined
        : Array.isArray(mcpCall.content)
          ? mcpCall.content.map(projectMcpContentForModel)
          : undefined,
      structuredContent: mcpResult?.structuredContent, isError: mcpCall.isError,
      errors: mcpCall.errors, diagnostic: mcpCall.diagnostic,
      warnings: mcpCall.warnings, reissued: mcpCall.reissued,
      ...(execution.result.recoveryPolicy ? { retryable, guidance: execution.result.recoveryPolicy.modelInstruction } : {}),
      ...(mcpCall.reasonCode ? { reasonCode: mcpCall.reasonCode } : {}),
    } : hostMcpFailure ? {
      ok: false, status: execution.result.status, ...targetFacts, reasonCode,
      message: typeof outputData?.message === 'string' ? outputData.message : execution.result.error,
      retryable,
      ...(typeof outputData?.approvalStatus === 'string' ? { approvalStatus: outputData.approvalStatus } : {}),
      ...(reviewerFailure ? { reviewerFailure } : {}),
    } : projection.resultForModel) as JsonValue)
  const content = Object.freeze([Object.freeze({ type: 'text' as const, text: modelJson })])
  // 展示数据取自模型投影之前的原始输出，与 content 并排送出去。
  const displayJson = tool.registration.displayJson ? mergeToolCallDisplayJson(projection.displayJson, tool.registration.displayJson) : projection.displayJson
  const displayFields = {
    ...targetFacts,
    ...(mcpCall
      ? (mcpResult?.structuredContent === undefined ? {} : { programData: cloneFrozenJsonValue(mcpResult.structuredContent as JsonValue) })
      : projection.programData === undefined ? {} : { programData: cloneFrozenJsonValue(projection.programData as JsonValue) }),
    ...(displayJson ? { displayJson } : {}),
    ...(mcpResult ? { mcpResultJson: serializeJson(mcpResult as JsonValue) } : {}),
  }
  if (mcpCall) {
    const diagnostic = isRecord(mcpCall.diagnostic) ? mcpCall.diagnostic : undefined
    if (diagnostic?.completion === 'unknown' && execution.result.recoveryPolicy?.code !== 'browser_observation_failed') {
      return Object.freeze({ status: 'post_execution_unknown', content, ...displayFields, reasonCode: 'mcp_completion_unknown' })
    }
    if (diagnostic?.kind === 'cancelled') {
      return Object.freeze({ status: 'cancelled', content, ...displayFields, reasonCode: 'mcp_cancelled' })
    }
  }
  if (reasonCode === 'image_generation_outcome_unknown' || outputData?.reasonCode === 'image_generation_outcome_unknown') {
    return Object.freeze({ status: 'post_execution_unknown', content, ...displayFields, reasonCode: 'image_generation_outcome_unknown' })
  }
  const successfulBackgroundCommandHandoff = tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command'
    && execution.result.ok
    && execution.result.status === 'completed'
    && projection.harnessResult.status === 'partial'
    && isRecord(execution.result.output)
    && execution.result.output.toolName === 'run_command'
    && isRecord(execution.result.output.data)
    && execution.result.output.data.status === 'backgrounded'
    && Number.isSafeInteger(execution.result.output.data.session_id)
    && Number(execution.result.output.data.session_id) > 0
  if (
    execution.result.ok
    && execution.result.status === 'completed'
    && (
      projection.harnessResult.status === 'success'
      || successfulBackgroundCommandHandoff
    )
  ) {
    return Object.freeze({
      status: 'completed' as const,
      content,
      ...displayFields,
      ...(hostComputerUseResult && tool.capability.name === 'act' && request.arguments.finish_annotation === true
        && outputData?.status === 'ok' && (
          request.arguments.action === 'clear_annotations' && outputData.action === 'clear_annotations'
          || request.arguments.action === 'annotate' && outputData.delivery === 'delivered_verified'
            && outputData.completed_steps === outputData.total_steps
            && outputData.completed_steps === (Array.isArray(request.arguments.annotations) ? request.arguments.annotations.length : 1)
        ) && { guidesDelivered: true }),
      ...(reasonCode ? { reasonCode } : {}),
    })
  }
  if (hostComputerUseSideEffectUnknown) {
    return Object.freeze({
      status: 'post_execution_unknown' as const,
      content,
      ...displayFields,
      reasonCode: reasonCode ?? 'computer_use_side_effect_unknown',
    })
  }
  if (projection.harnessResult.status === 'interrupted') {
    return Object.freeze({
      status: 'cancelled' as const,
      content,
      ...displayFields,
      reasonCode: reasonCode ?? 'hbs_workspace_runtime_tool_interrupted',
    })
  }
  return Object.freeze({
    status: 'failed' as const,
    content,
    ...displayFields,
    reasonCode: reasonCode ?? 'hbs_workspace_runtime_tool_failed',
    retryable,
  })
}

function projectMcpContentForModel(block: unknown): unknown {
  if (!isRecord(block)) return undefined
  if (block.type === 'text') return { type: block.type, text: block.text }
  if (block.type === 'image' || block.type === 'audio') return { type: block.type, mimeType: block.mimeType, binaryContent: 'retained in the Host tool result; media projection follows separately' }
  if (block.type === 'resource' && isRecord(block.resource)) return { type: block.type, resource: {
    uri: block.resource.uri, mimeType: block.resource.mimeType, text: block.resource.text,
    ...(typeof block.resource.blob === 'string' ? { binaryContent: 'retained in the Host tool result' } : {}),
  } }
  if (block.type === 'resource_link') return { type: block.type, uri: block.uri, name: block.name, title: block.title, description: block.description, mimeType: block.mimeType, size: block.size }
  return undefined
}

function projectRuntimeExecutionMedia(
  tool: Readonly<AdmittedRuntimeTool>,
  execution: Readonly<MainHostRuntimeCapabilityExecutionSuccess>,
  outcome: Readonly<HbsHarnessToolHostOutcome>,
  providerImageMediaTypes: ReadonlySet<RuntimePromptImageMediaType> | undefined,
  providerMediaReadRoute: MediaReadRoute | undefined,
): HbsHarnessToolHostOutcome {
  const sidecar: ProviderImageSidecar | null = execution.takeMediaSidecar()
  try {
    if (tool.capability.kind === 'mcp.tool') {
      if (sidecar) return failedOutcome('hbs_workspace_runtime_tool_unexpected_media_sidecar')
      const output = execution.result.output
      const call = isRecord(output) && isRecord(output.data) ? output.data : null
      const blocks = call && Array.isArray(call.content) ? call.content.filter(isRecord) : []
      const content = [...outcome.content]
      for (const [index, block] of blocks.entries()) {
        if (block.type !== 'image') continue
        try {
          const image = projectProviderPromptImage({
            content: block.data,
            mimeType: block.mimeType,
            detail: isRecord(block._meta) ? block._meta.detail : undefined,
          })
          if (!providerImageMediaTypes?.has(image.mediaType)) {
            content.push({ type: 'text', text: `The MCP tool completed and returned ${image.mediaType}; this model route does not accept that image type. The original is retained in the Host tool result.` })
          } else content.push(projectRuntimeImagePart(image))
        } catch (error) {
          content.push({ type: 'text', text: `MCP image output at content[${index}] could not be projected: ${error instanceof Error ? error.message : 'invalid image'}. The operation is not replayed; its original result is retained by Host.` })
        }
      }
      if (blocks.some(block => block.type === 'audio')) content.push({ type: 'text', text: 'This tool-result bridge does not project MCP audio into model input. The original audio is retained in the Host tool result.' })
      return { ...outcome, content: Object.freeze(content) }
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'generate_image') {
      if (outcome.status !== 'completed' || !sidecar || !providerImageMediaTypes?.has(sidecar.mediaType)) {
        return outcome
      }
      const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
      if (!image) return outcome
      return Object.freeze({
        ...outcome,
        content: Object.freeze([
          ...outcome.content,
          projectRuntimeImagePart(image),
        ]),
      })
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'file_read' && !sidecar) {
      if (
        outcome.status === 'completed'
        && isRecord(execution.result.output)
        && isRecord(execution.result.output.data)
        && execution.result.output.data.format === 'media'
        && execution.result.output.data.hbsMultimodalStoredFile !== undefined
      ) {
        const storedFile = readChatStoredFile(execution.result.output.data.hbsMultimodalStoredFile)
        if (!storedFile || typeof execution.result.output.data.mediaType !== 'string') {
          return failedOutcome('hbs_workspace_runtime_file_read_media_invalid')
        }
        const { hbsMultimodalStoredFile: _internal, ...publicData } = execution.result.output.data
        if (publicData.category === 'video' || publicData.category === 'audio') {
          if (providerMediaReadRoute !== 'google') return failedOutcome('media_read_unavailable')
          publicData.transfer = 'whole_original_for_native_analysis'
        }
        const detail = publicData.detail === 'auto'
          || publicData.detail === 'low'
          || publicData.detail === 'high'
          || publicData.detail === 'original'
          ? publicData.detail
          : undefined
        const slice = isJsonObject(publicData.slice)
          ? (cloneFrozenJsonValue(publicData.slice) as unknown as HarnessFileSlice)
          : undefined
        const filePart: HarnessContentPart = Object.freeze({
          type: 'file' as const,
          source: Object.freeze({
            type: 'url' as const,
            url: createHbsStoredFileContentUrl(storedFile),
            mediaType: execution.result.output.data.mediaType,
            byteLength: storedFile.byteLength,
            sha256: storedFile.sha256,
          }),
          ...(typeof publicData.name === 'string' && publicData.name ? { name: publicData.name } : {}),
          ...(detail ? { detail } : {}),
          ...(slice ? { slice } : {}),
        })
        const sanitizedModelText = serializeJson({
          ok: true,
          toolName: 'file_read',
          data: publicData,
        } as unknown as JsonValue)
        return Object.freeze({
          ...outcome,
          content: Object.freeze([
            Object.freeze({ type: 'text' as const, text: sanitizedModelText }),
            filePart,
          ]),
          programData: cloneFrozenJsonValue(publicData as unknown as JsonValue),
        })
      }
      return outcome
    }
    const isDesktopObservationTool = tool.capability.kind === 'builtin.tool' && (isComputerUseToolName(tool.capability.name) || tool.capability.name === 'live_watch')
    if (tool.capability.kind !== 'builtin.tool' || (tool.capability.name !== 'view_image' && tool.capability.name !== 'browser' && tool.capability.name !== 'file_read' && !isDesktopObservationTool)) {
      return sidecar
        ? failedOutcome('hbs_workspace_runtime_tool_unexpected_media_sidecar')
        : outcome
    }
    if (outcome.status !== 'completed') {
      return sidecar
        ? failedOutcome('hbs_workspace_runtime_view_image_unexpected_media_sidecar')
        : outcome
    }
    if (!sidecar) {
      if (tool.capability.name === 'browser' || isDesktopObservationTool) return outcome
      return failedOutcome('hbs_workspace_runtime_view_image_media_unavailable')
    }
    if (!providerImageMediaTypes?.has(sidecar.mediaType)) {
      if (isDesktopObservationTool) {
        return Object.freeze({
          ...outcome,
          content: Object.freeze([
            ...outcome.content,
            Object.freeze({
              type: 'text' as const,
              text: `The desktop tool completed and captured ${sidecar.mediaType}; this model route does not accept that image type. Structured observation text is retained above.`,
            }),
          ]),
        })
      }
      return failedOutcome('hbs_workspace_runtime_view_image_media_type_unsupported')
    }
    const image = takeProviderImageSidecarRuntimePromptImage(sidecar)
    if (!image) {
      return failedOutcome('hbs_workspace_runtime_view_image_media_invalid')
    }
    return Object.freeze({
      ...outcome,
      ...(isDesktopObservationTool ? { toolSizedImageIndex: outcome.content.length } : {}),
      content: Object.freeze([
        ...outcome.content,
        projectRuntimeImagePart(image),
      ]),
    })
  } finally {
    sidecar?.dispose()
  }
}

function recordRuntimeExecution(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  execution: Readonly<{
    request: RuntimeCapabilityExecutionRequest
    result: RuntimeCapabilityExecutionResult
  }>,
): void {
  try {
    const recorded = snapshot.recordRuntimeCapabilityExecution(execution)
    if (
      recorded.append.state !== 'accepted'
      && recorded.append.state !== 'duplicate'
      && recorded.append.state !== 'not_applicable'
    ) {
      console.warn(
        `[HbsWorkspaceRuntimeTools] Auxiliary runtime_events recording returned ${recorded.append.state} for ${execution.request.capability.name}; preserving completed tool result.`,
      )
    }
  } catch (error) {
    console.warn(
      `[HbsWorkspaceRuntimeTools] Auxiliary runtime_events recording failed for ${execution.request.capability.name}; preserving completed tool result:`,
      error,
    )
  }
}

function clarificationRequestId(invocationId: string): string {
  return `hbs-core-clarify-${createHash('sha256').update(invocationId).digest('hex')}`
}

function normalizeClarificationResult(
  request: Readonly<ClarificationRequest>,
  value: unknown,
): ClarificationResult | null {
  if (
    !isRecord(value)
    || value.id !== request.id
    || (
      value.status !== 'submitted'
      && value.status !== 'skipped'
      && value.status !== 'dismissed'
      && value.status !== 'unavailable'
    )
    || !isRecord(value.answers)
    || !Number.isSafeInteger(value.decidedAt)
    || Number(value.decidedAt) < 0
  ) return null
  const answers: Record<string, { optionIds?: string[]; otherText?: string }> = {}
  for (const question of request.questions) {
    const raw = value.answers[question.key]
    if (raw === undefined) continue
    if (!isRecord(raw)) return null
    if (
      raw.optionIds !== undefined
      && (!Array.isArray(raw.optionIds) || raw.optionIds.some((id) => typeof id !== 'string'))
    ) return null
    if (raw.otherText !== undefined && typeof raw.otherText !== 'string') return null
    answers[question.key] = {
      ...(raw.optionIds === undefined ? {} : { optionIds: [...raw.optionIds] }),
      ...(raw.otherText === undefined ? {} : { otherText: raw.otherText }),
    }
  }
  return buildClarificationResult({
    request,
    status: value.status,
    answers,
    now: Number(value.decidedAt),
  })
}

function clarificationExecutionResult(input: Readonly<{
  request: RuntimeCapabilityExecutionRequest
  startedAt: Date
  completedAt: Date
  clarificationRequest: ClarificationRequest
  clarification: ClarificationResult
}>): RuntimeCapabilityExecutionResult {
  const startedAt = input.startedAt.toISOString()
  const completedAt = input.completedAt.toISOString()
  return Object.freeze({
    ok: true,
    status: 'completed' as const,
    capabilityId: input.request.capability.id,
    capabilityName: input.request.capability.name,
    startedAt,
    completedAt,
    durationMs: Math.max(0, input.completedAt.getTime() - input.startedAt.getTime()),
    output: Object.freeze({
      ok: true,
      toolName: CLARIFICATION_TOOL_NAME,
      data: Object.freeze({
        status: input.clarification.status,
        projection: input.clarification.projection,
        questionCount: input.clarificationRequest.questions.length,
        answeredCount: answeredQuestionCount({
          request: input.clarificationRequest,
          result: input.clarification,
        }),
        ...(input.clarification.answers ? { answers: input.clarification.answers } : {}),
      }),
    }),
    auditEvents: [Object.freeze({
      id: `cap-event-${input.completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(input.clarificationRequest.id).digest('hex').slice(0, 8)}`,
      capabilityId: input.request.capability.id,
      capabilityName: input.request.capability.name,
      phase: 'tool.completed' as const,
      timestamp: completedAt,
      severity: 'info' as const,
      reason: `Clarification ${input.clarification.status}.`,
    })],
  })
}

async function executeClarificationRuntimeTool(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  signal: AbortSignal,
): Promise<HbsHarnessToolHostOutcome> {
  const runtimeRequest = createHostRuntimeExecutionRequest(snapshot, tool, request.arguments)
  const startedAt = new Date()
  const requestId = clarificationRequestId(request.invocationId)
  const built = buildClarificationRequestFromToolArgs(
    requestId,
    request.arguments,
    'clarify',
  )
  if (!built.ok) return failedOutcome(`hbs_workspace_runtime_clarification_${built.reason}`)
  const clarificationRequest: ClarificationRequest = { ...built.request, ...(request.async ? { async: true } : {}) }
  let clarification = buildClarificationResult({
    request: clarificationRequest,
    status: 'unavailable',
  })
  if (snapshot.clarificationRequestHandler) {
    const answer = async () => {
      notifyComputerUseUserWait(snapshot.sessionId, true)
      notifyBrowserUserWait(snapshot.sessionId, true)
      try {
        return await snapshot.clarificationRequestHandler!(clarificationRequest, { signal })
      } finally {
        notifyBrowserUserWait(snapshot.sessionId, false)
        notifyComputerUseUserWait(snapshot.sessionId, false)
      }
    }
    request.reportTargetState?.('not_started')
    const rawResult = request.waitForUser ? await request.waitForUser(answer) : await answer()
    const authorityFailure = currentAuthorityFailure(snapshot, signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    const normalized = normalizeClarificationResult(built.request, rawResult)
    if (!normalized) {
      return failedOutcome('hbs_workspace_runtime_clarification_result_invalid')
    }
    clarification = normalized
  }
  const execution = Object.freeze({
    request: runtimeRequest,
    result: clarificationExecutionResult({
      request: runtimeRequest,
      startedAt,
      completedAt: new Date(),
      clarificationRequest,
      clarification,
    }),
  })
  recordRuntimeExecution(snapshot, execution)
  return projectRuntimeExecutionOutcome(tool, request, execution)
}

async function executeRuntimeTodoTool(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  tool: Readonly<AdmittedRuntimeTool>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
  signal: AbortSignal,
): Promise<HbsHarnessToolHostOutcome> {
  const runtimeRequest = createHostRuntimeExecutionRequest(snapshot, tool, request.arguments)
  const startedAt = new Date()
  const result = await snapshot.updateRuntimeTodos({
    sessionId: snapshot.sessionId,
    ...normalizeRuntimeTodoUpdateToolInput(TODO_WRITE_TOOL_NAME, request.arguments),
    source: 'native_agent_tool',
  })
  const completedAt = new Date()
  const ok = isRecord(result) && result.ok === true
  const failure = !ok && isRecord(result) ? result : undefined
  const reasonCode = typeof failure?.error === 'string' && REASON_CODE_PATTERN.test(failure.error) ? failure.error : undefined
  const executionResult: RuntimeCapabilityExecutionResult = {
    ok,
    status: ok ? 'completed' : 'failed',
    capabilityId: runtimeRequest.capability.id,
    capabilityName: runtimeRequest.capability.name,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
    output: {
      ok,
      toolName: TODO_WRITE_TOOL_NAME,
      ...(reasonCode ? { reasonCode } : {}),
      data: result,
    },
    ...(!ok ? { error: typeof failure?.message === 'string' ? failure.message : 'The HBS session todo mutation did not complete.' } : {}),
    auditEvents: [{
      id: `cap-event-${completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(request.invocationId).digest('hex').slice(0, 8)}`,
      capabilityId: runtimeRequest.capability.id,
      capabilityName: runtimeRequest.capability.name,
      phase: ok ? 'tool.completed' : 'tool.failed',
      timestamp: completedAt.toISOString(),
      severity: ok ? 'info' : 'warn',
      reason: ok
        ? 'HBS session todo mutation completed.'
        : 'HBS session todo mutation failed.',
    }],
  }
  const authorityFailureAfterMutation = currentAuthorityFailure(snapshot, signal)
  if (authorityFailureAfterMutation) {
    executionResult.auditEvents.push({
      id: `cap-event-${completedAt.getTime().toString(36)}-${createHash('sha256')
        .update(`${request.invocationId}:authority`).digest('hex').slice(0, 8)}`,
      capabilityId: runtimeRequest.capability.id,
      capabilityName: runtimeRequest.capability.name,
      phase: 'tool.failed',
      timestamp: completedAt.toISOString(),
      severity: 'warn',
      reason: 'Runtime authority changed after the HBS todo mutation effect.',
      data: { reasonCode: authorityFailureAfterMutation },
    })
  }
  const execution = Object.freeze({ request: runtimeRequest, result: executionResult })
  recordRuntimeExecution(snapshot, execution)
  const authorityFailure = authorityFailureAfterMutation
    ?? currentAuthorityFailure(snapshot, signal)
  if (authorityFailure) {
    return postExecutionUnknownOutcome(
      'hbs_workspace_runtime_todo_authority_changed_after_mutation',
    )
  }
  return projectRuntimeExecutionOutcome(tool, request, execution)
}

async function executeWorkspaceRuntimeToolBody(
  snapshot: Readonly<WorkspaceRuntimeToolSnapshot>,
  request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
): Promise<HbsHarnessToolHostOutcome> {
  const tool = snapshot.toolsByCapabilityId.get(request.capabilityId)
  if (!tool || tool.registration.definition.name !== request.toolName) {
    return failedOutcome('hbs_workspace_runtime_tool_binding_invalid')
  }
  if (tool.capability.kind === 'builtin.tool' && ['file_read', 'media_read', 'extract_keyframes', 'view_image', 'list_files', 'glob_files', 'search_files', 'web_fetch', 'file_write', 'file_edit', 'file_move', 'file_delete'].includes(tool.capability.name)) request.reportTargetState?.('not_started')
  const linked = linkAbortSignals([request.signal, snapshot.dispatchSignal])
  let completedExecution: MainHostRuntimeCapabilityExecutionSuccess | null = null
  let unpublishedMedia: ReturnType<typeof readChatStoredFile> = null
  try {
    const authorityFailure = currentAuthorityFailure(snapshot, linked.signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    if (tool.mcpBinding && !revalidateHostMcpServerToolBinding(tool.mcpBinding)) {
      return failedOutcome('mcp_runtime_identity_conflict')
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === CLARIFICATION_TOOL_NAME) {
      return await executeClarificationRuntimeTool(snapshot, tool, request, linked.signal)
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === TODO_WRITE_TOOL_NAME) {
      return await executeRuntimeTodoTool(snapshot, tool, request, linked.signal)
    }
    if (tool.capability.kind === 'builtin.tool') {
      const name = tool.capability.name, args = request.arguments
      if (name === 'media_read' && snapshot.providerMediaReadRoute) {
        const remote = projectRemoteMediaRead(args, snapshot.providerMediaReadRoute, snapshot.youtubeDisabled)
        if (remote) return remote
      }
      if (name === EXTRACT_KEYFRAMES_TOOL_NAME && isChatAttachmentReadAddress(args.path)) {
        const entries = readSessionAttachments(snapshot.sessionId)
        const id = parseChatAttachmentReadAddress(args.path).attachmentId
        const entry = id === undefined ? undefined : entries.find(candidate => candidate.attachmentId === id)
        if (entry?.kind !== 'file') {
          return {
            status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
            content: [{ type: 'text', text: 'Select an available video attachment in this session.' }],
          }
        }
        const file = entry.file
        const storedFile = file.storedFile ?? await retainChatStoredBytes(Buffer.from(file.content, 'base64'), linked.signal)
        try {
          const projected = await projectHbsHarnessExtractKeyframes({
            args, path: createChatAttachmentReadAddress(file.attachmentId), name: file.name, storedFile,
            providerImageMediaTypes: snapshot.providerImageMediaTypes ? [...snapshot.providerImageMediaTypes] : undefined,
            signal: linked.signal,
          })
          const failure = currentAuthorityFailure(snapshot, linked.signal)
          if (failure) return cancelledOutcome(failure)
          if (!readSessionAttachments(snapshot.sessionId).some(candidate =>
            candidate.kind === 'file' && candidate.attachmentId === file.attachmentId
            && candidate.file.content === file.content && candidate.file.storedFile?.id === file.storedFile?.id)) {
            return {
              status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
              content: [{ type: 'text', text: 'Attachment history changed while reading. Read the current attachment list again.' }],
            }
          }
          return projected
        } catch (error) {
          return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
            status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
            content: [{ type: 'text', text: error instanceof Error ? error.message : 'Keyframe extraction failed.' }],
          }
        } finally {
          if (!file.storedFile) await discardUnpublishedChatStoredFile(storedFile)
        }
      }
      const viewsSessionAttachment = name === 'view_image' && isChatAttachmentReadAddress(args.path)
      if (isAppResourcePath(args.path) && !viewsSessionAttachment) {
        if (name !== 'file_read' && name !== 'glob_files' && name !== 'search_files') return failedOutcome('app_resource_read_only')
        try {
          const result = await executeAppResourceTool({ tool: name, args, permissionState: snapshot.permissionState, signal: linked.signal,
            assertCurrent: () => { const failure = currentAuthorityFailure(snapshot, linked.signal); if (failure) throw new Error(failure) } })
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(result) }], displayJson: JSON.stringify(result), programData: JSON.parse(JSON.stringify(result)) as JsonValue }
        } catch (error) {
          return { status: linked.signal.aborted ? 'cancelled' : 'failed', retryable: false, reasonCode: 'app_resource_read_failed', content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      }
      if (['file_write', 'file_edit', 'file_move', 'file_delete', 'file_rename'].includes(name)
          && (isAppResourcePath(args.destination_path) || Array.isArray(args.paths) && args.paths.some(isAppResourcePath)
            || Array.isArray(args.items) && args.items.some((item) => isRecord(item) && (isAppResourcePath(item.path) || isAppResourcePath(item.destination_path))))) return failedOutcome('app_resource_read_only')
    }
    if (tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'file_move' || tool.capability.name === 'file_delete')) {
      const service = currentFileBatchService(), approval = currentSettingsApprovalHost(), name = tool.capability.name
      if (!service || !approval) return failedOutcome('file_batch_owner_unavailable')
      const assertCurrent = () => { const failure = currentAuthorityFailure(snapshot, linked.signal); if (failure) throw new Error(failure) }
      let observedTargetStart = false
      const result = await service.execute(name, request.arguments, { context: snapshot.executionContext, permissionState: snapshot.permissionState, invocationId: request.invocationId, signal: linked.signal, assertCurrent,
        onTargetStart: () => { observedTargetStart = true; request.reportTargetState?.('started') },
        approve: async (items) => {
          const reviewed = await approval.requestFileOperations({ tool: name, items, permissionState: snapshot.permissionState, providerToolCallIdentity: request.invocationId, signal: linked.signal, model: snapshot.model, waitForUser: request.waitForUser })
          if (reviewed.approved) return { approved: true }
          return { approved: false, status: reviewed.status === 'timed_out' ? 'unavailable' : reviewed.status, message: reviewed.message }
        },
      })
      // A retained unknown intent alone cannot prove a previous target started.
      const targetStarted = observedTargetStart || result.items.some(item => item.state === 'completed' || item.state === 'restored')
        ? true : result.items.some(item => item.state === 'unknown') ? undefined : false
      const fields = { content: [{ type: 'text' as const, text: JSON.stringify(result) }], displayJson: JSON.stringify(result), programData: JSON.parse(JSON.stringify(result)) as JsonValue, ...(targetStarted === undefined ? {} : { executed: targetStarted, targetStarted }) }
      if (result.items.some((item) => item.state === 'unknown')) return { status: 'post_execution_unknown', ...fields, reasonCode: 'file_batch_effect_unknown' }
      return result.status === 'completed' || result.status === 'undone' ? { status: 'completed', ...fields }
        : { status: result.status === 'cancelled' ? 'cancelled' : 'failed', ...fields, reasonCode: 'file_batch_incomplete', retryable: false }
    }
    let runtimeArguments: Readonly<Record<string, unknown>> = request.arguments
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command') {
      const normalized = normalizeExecCommandInput(request.arguments)
      if (normalized.status === 'rejected') {
        return failedOutcome(normalized.reasonCode)
      }
      runtimeArguments = normalized.input as unknown as Readonly<Record<string, unknown>>
    }
    const durableFileMutation = isDurableFileMutation(tool)

    const transaction = createMainHostRuntimeCapabilityExecutionTransaction({
      capabilityEntries: snapshot.capabilities,
      sessionId: snapshot.sessionId,
      turnPermissionState: snapshot.permissionState,
      executionContext: snapshot.executionContext,
      workspacePath: snapshot.workspacePath,
      ...(snapshot.model ? { model: snapshot.model } : {}),
      ...(snapshot.apiProvider && { apiProvider: snapshot.apiProvider }),
      imageFeedback: !!snapshot.providerImageMediaTypes?.size,
      ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
      // A detached recording must still observe turn cancellation after this call settles.
      executionSignal: tool.capability.name === 'browser' && request.arguments.action === 'record_start' && snapshot.dispatchSignal
        ? AbortSignal.any([request.signal, snapshot.dispatchSignal]) : linked.signal,
      waitForUser: request.waitForUser,
      onFileMutationTargetStart: () => request.reportTargetState?.('started'),
      onSearchProgress: progress => request.reportProgress?.({ ...progress }),
      onImageGenerationProgress: progress => request.reportProgress?.({ ...progress }),
      ...((tool.capability.name === 'generate_video' || tool.capability.name === 'generate_3d' || tool.capability.name === 'generate_image') && { videoInvocation: { callId: request.callId, turnId: request.turnId, modelTurn: request.modelTurn } }),
      onVideoGenerationProgress: progress => request.reportProgress?.({ ...progress }),
      isExecutionOpen: () => currentAuthorityFailure(snapshot, linked.signal) === null,
      activeMediaSidecars: new Set(),
      ...(tool.mcpBinding ? { mcpBinding: tool.mcpBinding } : {}),
      ...(snapshot.requestCommandApproval
        ? { requestCommandApproval: snapshot.requestCommandApproval }
        : {}),
      ...(snapshot.resolveDurableExecutionObserver
        ? { resolveDurableExecutionObserver: snapshot.resolveDurableExecutionObserver }
        : {}),
      // File mutations additionally use Main's durable effect/result observer.
      // Every accepted result is also appended to the Runtime audit ledger below.
    })
    const admission = transaction.admit({
      capabilityId: request.capabilityId,
      args: runtimeArguments,
      stableInvocationIdentity: request.invocationId,
    })
    if (admission.kind === 'rejected') return transactionRejectionOutcome(admission)
    const transactionExecution = await admission.execute()
    if (transactionExecution.kind === 'rejected') {
      return transactionRejectionOutcome(transactionExecution)
    }
    completedExecution = transactionExecution
    if (tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'media_read' || tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME) && transactionExecution.result.ok) {
      const output = transactionExecution.result.output
      if (isRecord(output) && isRecord(output.data)) unpublishedMedia = readChatStoredFile(output.data.hbsMultimodalStoredFile)
    }
    if (durableFileMutation && !transactionExecution.durableResultBinding) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_result_not_durable')
    }
    if (!transactionExecution.durableResultBinding && !isEffectfulTool(tool, request.arguments)) {
      const settledAuthorityFailure = currentAuthorityFailure(snapshot, linked.signal)
      if (settledAuthorityFailure) return cancelledOutcome(settledAuthorityFailure)
    }
    const execution = bindRuntimeCapabilityExecutionToHost({
      request: admission.request,
      result: transactionExecution.result,
      hostEntries: snapshot.capabilities,
      currentSessionId: snapshot.sessionId,
    })
    if (!execution) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_result_invalid')
    }
    recordRuntimeExecution(snapshot, execution)
    if (
      !transactionExecution.durableResultBinding
      && isEffectfulTool(tool, request.arguments)
      && currentAuthorityFailure(snapshot, linked.signal)
    ) {
      return postExecutionUnknownOutcome(
        'hbs_workspace_runtime_tool_authority_changed_after_effect',
      )
    }

    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === 'media_read' && execution.result.ok) {
      const output = execution.result.output
      const data = isRecord(output) && isRecord(output.data) ? output.data : undefined
      if (!unpublishedMedia || !snapshot.providerMediaReadRoute || typeof data?.name !== 'string' || typeof data.path !== 'string') {
        return failedOutcome('media_read_source_invalid')
      }
      try {
        const projected = await projectHbsHarnessMediaRead({
          path: data.path, name: data.name, args: request.arguments,
          signal: linked.signal, route: snapshot.providerMediaReadRoute, storedFile: unpublishedMedia,
        })
        const failure = currentAuthorityFailure(snapshot, linked.signal)
        if (failure) return cancelledOutcome(failure)
        unpublishedMedia = null
        return projected
      } catch (error) {
        return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
          status: 'failed', retryable: false, reasonCode: 'media_read_failed',
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Media read failed.' }],
        }
      }
    }
    if (tool.capability.kind === 'builtin.tool' && tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME && execution.result.ok) {
      const output = execution.result.output
      const data = isRecord(output) && isRecord(output.data) ? output.data : undefined
      if (!unpublishedMedia || typeof data?.name !== 'string' || typeof data.path !== 'string') {
        return failedOutcome('extract_keyframes_source_invalid')
      }
      try {
        const projected = await projectHbsHarnessExtractKeyframes({
          path: data.path, name: data.name, args: request.arguments, signal: linked.signal,
          storedFile: unpublishedMedia,
          providerImageMediaTypes: snapshot.providerImageMediaTypes ? [...snapshot.providerImageMediaTypes] : undefined,
        })
        const failure = currentAuthorityFailure(snapshot, linked.signal)
        if (failure) return cancelledOutcome(failure)
        return projected
      } catch (error) {
        return linked.signal.aborted ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled') : {
          status: 'failed', retryable: false, reasonCode: 'extract_keyframes_failed',
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'Keyframe extraction failed.' }],
        }
      }
    }
    return projectRuntimeExecutionMedia(
      tool,
      transactionExecution,
      projectRuntimeExecutionOutcome(tool, request, execution),
      snapshot.providerImageMediaTypes,
      snapshot.providerMediaReadRoute,
    )
  } catch {
    if (isEffectfulTool(tool, request.arguments)) {
      return postExecutionUnknownOutcome('hbs_workspace_runtime_tool_execution_failed')
    }
    return linked.signal.aborted
      ? cancelledOutcome('hbs_workspace_runtime_tool_cancelled')
      : failedOutcome('hbs_workspace_runtime_tool_execution_failed')
  } finally {
    if (completedExecution?.kind === 'executed') {
      completedExecution.disposeMediaSidecar()
    }
    linked.dispose()
    if (unpublishedMedia) await discardUnpublishedChatStoredFile(unpublishedMedia)
  }
}

async function executeWorkspaceRuntimeTool(snapshot: Readonly<WorkspaceRuntimeToolSnapshot>, request: Parameters<HbsHarnessToolExecutionPort['execute']>[0]): Promise<HbsHarnessToolHostOutcome> {
  const tool = snapshot.toolsByCapabilityId.get(request.capabilityId)
  if (!tool || tool.registration.definition.name !== request.toolName) return failedOutcome('hbs_workspace_runtime_tool_binding_invalid')
  const linked = linkAbortSignals([request.signal, snapshot.dispatchSignal])
  try {
    const authorityFailure = currentAuthorityFailure(snapshot, linked.signal)
    if (authorityFailure) return cancelledOutcome(authorityFailure)
    const facts = { cwd: snapshot.workspacePath, sessionId: snapshot.sessionId, turnId: snapshot.turnId,
      invocationId: request.invocationId, toolName: tool.capability.name, signal: linked.signal }
    const before = await evaluateAgentLifecycleHooks({ ...facts, event: 'before-tool', details: request.arguments, payload: { model: snapshot.model } })
    if (linked.signal.aborted) return cancelledOutcome('hbs_workspace_runtime_tool_cancelled')
    if (before.blocked) return { status: 'failed', retryable: false, reasonCode: 'agent_hook_blocked', content: [{ type: 'text', text: before.reason ?? 'agent_hook_blocked' }] }
    const wrappedWaitForUser: typeof request.waitForUser = request.waitForUser
      ? async (wait) => {
        notifyComputerUseUserWait(snapshot.sessionId, true)
        notifyBrowserUserWait(snapshot.sessionId, true)
        try {
          return await request.waitForUser!(wait)
        } finally {
          notifyBrowserUserWait(snapshot.sessionId, false)
          notifyComputerUseUserWait(snapshot.sessionId, false)
        }
      }
      : undefined
    let effective = wrappedWaitForUser ? { ...request, waitForUser: wrappedWaitForUser } : request
    if (before.updatedInput) {
      const updated = before.updatedInput
      if (!isJsonObject(updated)) return failedOutcome('agent_hook_input_invalid')
      const schema = tool.registration.definition.inputSchema
      if (tool.registration.schemaValidation !== 'host') assertObjectJsonSchema(schema)
      const validation = tool.registration.schemaValidation === 'host'
        ? await tool.registration.validate!(updated)
        : validateToolArguments(schema as Parameters<typeof validateToolArguments>[0], updated)
      if (!validation.valid) return { status: 'failed', retryable: false, reasonCode: 'agent_hook_input_invalid', content: [{ type: 'text', text: JSON.stringify(validation.issues) }] }
      effective = { ...effective, arguments: updated }
    }
    if (tool.capability.kind === 'builtin.tool' && !snapshot.providerMediaReadRoute) {
      if (tool.capability.name === 'media_read') return failedOutcome('media_read_unavailable')
      if (tool.capability.name === 'file_read' && effective.arguments.format === 'media') {
        const category = classifyGoogleMultimodalFileMimeType(undefined,
          typeof effective.arguments.path === 'string' ? effective.arguments.path : undefined)?.category
        if (category === 'audio' || category === 'video') return failedOutcome('media_read_unavailable')
      }
    }
    if (
      tool.capability.kind === 'builtin.tool'
      && tool.capability.name === 'file_read'
      && effective.arguments.format === 'media'
      && snapshot.providerMultimodalFileSupport !== true
    ) {
      return {
        status: 'failed',
        retryable: false,
        reasonCode: 'hbs_workspace_runtime_multimodal_file_route_unsupported',
        content: [{
          type: 'text',
          text: 'This model route does not accept native document slicing (format="media").',
        }],
      }
    }
    // Fresh admission and permissions see the validated effective input.
    const toolName = tool.capability.name
    const reportProgress = isComputerUseToolName(toolName) ? undefined : livePerception.bindExecutionProgress(snapshot.sessionId)
    const stepTitle = typeof effective.arguments.title === 'string' ? effective.arguments.title.trim() : ''
    if (stepTitle) reportProgress?.({ kind: 'step', toolName, stepTitle })
    let result = await executeWorkspaceRuntimeToolBody(snapshot, effective)
    if (before.updatedInput && result.guidesDelivered) result = { ...result, guidesDelivered: false }
    if (result.status === 'failed') {
      reportProgress?.({ kind: 'step', toolName, stepTitle, result: result.reasonCode ?? '失败' })
    }
    try {
      await evaluateAgentLifecycleHooks({ ...facts, event: 'PostToolUse', details: effective.arguments,
        payload: { model: snapshot.model, tool_input: effective.arguments, tool_response: result.programData ?? result.content, status: result.status } })
    } catch (error) {
      console.warn('[AgentHooks] PostToolUse hook failed after tool execution:', error)
    }
    return result
  } finally { linked.dispose() }
}

/**
 * Captures one exact, already-admitted Main tool surface. The returned binding
 * contains only Core's resolver; all permission and execution authority stays
 * in the private execution-port closure and is revalidated for every call.
 */
export function createHbsHarnessWorkspaceRuntimeToolBinding(
  input: Readonly<CreateHbsHarnessWorkspaceRuntimeToolBindingInput>,
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const turnId = requireIdentifier(input.turnId, 'turnId')
  const workspacePath = requireIdentifier(input.workspacePath, 'workspacePath')
  const model = requireOptionalIdentifier(input.model, 'model')
  const reasoningEffort = requireOptionalIdentifier(input.reasoningEffort, 'reasoningEffort')
  if (
    input.clarificationRequestHandler !== undefined
    && typeof input.clarificationRequestHandler !== 'function'
  ) throw new TypeError('clarificationRequestHandler must be a function.')
  if (
    input.updateRuntimeTodos !== undefined
    && typeof input.updateRuntimeTodos !== 'function'
  ) throw new TypeError('updateRuntimeTodos must be a function.')
  if (
    input.recordRuntimeCapabilityExecution !== undefined
    && typeof input.recordRuntimeCapabilityExecution !== 'function'
  ) throw new TypeError('recordRuntimeCapabilityExecution must be a function.')
  assertInitialAuthority(input, sessionId, workspacePath)
  const tools = snapshotAdmittedTools(input).filter(tool => tool.capability.name !== 'media_read'
    || Boolean(input.providerMediaReadRoute && !input.providerMediaReadDisabled))
  const providerImageMediaTypes = snapshotProviderImageMediaTypes(input.providerImageMediaTypes)
  if (
    tools.some((tool) => tool.capability.kind === 'builtin.tool' && (tool.capability.name === 'view_image' || tool.capability.name === EXTRACT_KEYFRAMES_TOOL_NAME))
    && (!providerImageMediaTypes || providerImageMediaTypes.size === 0)
  ) {
    throw new Error('hbs_workspace_runtime_view_image_media_types_unavailable')
  }
  if (
    tools.some((tool) => tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command')
    && typeof input.requestCommandApproval !== 'function'
  ) {
    throw new Error('hbs_workspace_runtime_command_approval_unavailable')
  }
  if ((tools.length > 0 || input.pendingMcp?.servers.length) && !input.recordRuntimeCapabilityExecution) {
    throw new Error('hbs_workspace_runtime_tool_audit_recorder_unavailable')
  }
  const capabilities = Object.freeze(tools.map((tool) => tool.capability))
  const toolsByCapabilityId = new Map(tools.map((tool) => [
    tool.capability.id,
    tool,
  ]))
  const snapshot: Readonly<WorkspaceRuntimeToolSnapshot> = Object.freeze({
    sessionId,
    turnId,
    runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
    permissionState: input.permissionState,
    executionContext: input.executionContext,
    workspacePath,
    capabilities,
    toolsByCapabilityId,
    ...(providerImageMediaTypes ? { providerImageMediaTypes } : {}),
    ...(input.providerMultimodalFileSupport === true ? { providerMultimodalFileSupport: true } : {}),
    ...(!input.providerMediaReadDisabled && input.executableToolNames.includes('media_read') && input.providerMediaReadRoute
      ? { providerMediaReadRoute: input.providerMediaReadRoute, youtubeDisabled: input.youtubeDisabled } : {}),
    ...(input.resolveDurableExecutionObserver
      ? { resolveDurableExecutionObserver: input.resolveDurableExecutionObserver }
      : {}),
    ...(input.requestCommandApproval
      ? { requestCommandApproval: input.requestCommandApproval }
      : {}),
    ...(input.clarificationRequestHandler
      ? { clarificationRequestHandler: input.clarificationRequestHandler }
      : {}),
    updateRuntimeTodos: input.updateRuntimeTodos ?? updateRuntimeTodos,
    recordRuntimeCapabilityExecution: input.recordRuntimeCapabilityExecution!,
    ...(input.dispatchSignal ? { dispatchSignal: input.dispatchSignal } : {}),
    ...(model ? { model } : {}),
    ...(input.apiProvider && { apiProvider: input.apiProvider }),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  })
  if (tools.some(tool => tool.capability.kind === 'builtin.tool' && tool.capability.name === 'run_command')) {
    let sourceWakeEpoch: number | undefined
    try {
      sourceWakeEpoch = readSessionWakeState(getDb(), sessionId).wakeEpoch
    } catch { /* Unit tests without an initialized app database default to epoch 0. */ }
    bindProviderNeutralCommandTaskOrigin(input.permissionState, {
      turnId,
      runtimeAuthorityGeneration: input.runtimeAuthorityGeneration,
      ...(sourceWakeEpoch === undefined ? {} : { sourceWakeEpoch }),
    })
  }
  const executionPort: Readonly<HbsHarnessToolExecutionPort> = Object.freeze({
    execute: (
      request: Parameters<HbsHarnessToolExecutionPort['execute']>[0],
    ) => executeWorkspaceRuntimeTool(snapshot, request),
  })
  const resolveTools = createHbsHarnessToolResolver({
    sessionId,
    turnId,
    registrations: tools.map((tool) => tool.registration),
    executionPort,
  })
  const pendingMcp = input.pendingMcp
  const resolveWithPendingMcp: HarnessToolResolver = async context => {
    const ready = await resolveTools(context)
    const definition = projectMcpServiceCatalog(pendingMcp?.servers)
    if (!pendingMcp || !definition) return ready
    const tool: HarnessTool = {
      ...definition,
      concurrency: 'serial',
      schemaValidation: 'host',
      validate: (rawValue) => {
        if (!isJsonObject(rawValue)) {
          return { valid: false, truncated: false, issues: [{ path: '', code: 'type', message: 'Arguments must be an object.' }] }
        }
        const allowedKeys = new Set(['action', 'server_id', 'tool_name', 'arguments', 'arguments_json'])
        for (const key of Object.keys(rawValue)) {
          if (!allowedKeys.has(key)) {
            return { valid: false, truncated: false, issues: [{ path: key, code: 'additional_property', message: `Unexpected property "${key}".` }] }
          }
        }
        if (rawValue.action !== 'list' && rawValue.action !== 'get' && rawValue.action !== 'call') {
          return { valid: false, truncated: false, issues: [{ path: 'action', code: 'enum', message: 'Choose list, get or call.' }] }
        }
        if (typeof rawValue.server_id !== 'string' || !rawValue.server_id) {
          return { valid: false, truncated: false, issues: [{ path: 'server_id', code: 'type', message: 'server_id must be a non-empty string.' }] }
        }
        if (rawValue.tool_name !== undefined && typeof rawValue.tool_name !== 'string') {
          return { valid: false, truncated: false, issues: [{ path: 'tool_name', code: 'type', message: 'tool_name must be a string.' }] }
        }
        if (rawValue.arguments !== undefined && !isJsonObject(rawValue.arguments)) {
          return { valid: false, truncated: false, issues: [{ path: 'arguments', code: 'type', message: 'arguments must be a JSON object.' }] }
        }
        if (rawValue.arguments_json !== undefined && typeof rawValue.arguments_json !== 'string') {
          return { valid: false, truncated: false, issues: [{ path: 'arguments_json', code: 'type', message: 'arguments_json must be a string.' }] }
        }
        return { valid: true, truncated: false, issues: [] }
      },
      execute: async execution => {
        const fail = (reason: string) => ({ status: 'failed' as const, content: [{ type: 'text' as const, text: reason }], retryable: false })
        const serverId = execution.arguments.server_id
        const serverMeta = typeof serverId === 'string'
          ? pendingMcp.servers.find(server => server.id === serverId)
          : undefined
        if (typeof serverId !== 'string' || !serverMeta) return fail('Choose a mounted MCP service from the tool description.')
        if (currentAuthorityFailure(snapshot, execution.signal)) return fail('The MCP service is no longer available to this turn.')
        const rawResolved = await pendingMcp.resolve(serverId)
        const entries = rawResolved.filter(isDiscoveredHbsMcpCapability)
        execution.signal.throwIfAborted()
        if (currentAuthorityFailure(snapshot, execution.signal)) return fail('The MCP service is no longer available to this turn.')
        if (entries.length === 0) {
          const failure = (await pendingMcp.diagnose?.(serverId)) ?? (
            serverMeta.status && serverMeta.statusSummary
              ? { status: serverMeta.status, summary: serverMeta.statusSummary }
              : undefined
          )
          if (failure) {
            return fail(failure.summary)
          }
          const schemaReasons = rawResolved
            .map(entry => entry.audit?.state === 'unresolved' ? entry.audit.reason : undefined)
            .filter((reason): reason is string => Boolean(reason))
          if (schemaReasons.length > 0) {
            return fail(schemaReasons.join('; '))
          }
          return fail('This service has no available selected MCP tools.')
        }
        let selected: ReturnType<typeof snapshotAdmittedTools>
        try {
          selected = snapshotAdmittedTools({ capabilityEntries: entries, executableToolNames: entries.map(entry => entry.name) })
        } catch {
          return fail('The MCP tool catalog changed and is no longer available to this turn.')
        }
        if (execution.arguments.action === 'list') {
          const directory = selected.map(entry => ({ name: entry.registration.definition.name, description: entry.capability.name }))
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(directory) }] }
        }
        const target = selected.find(entry => entry.registration.definition.name === execution.arguments.tool_name)
        if (!target) return fail('Choose an exact tool name listed by this service.')
        if (execution.arguments.action === 'get') {
          return { status: 'completed', content: [{ type: 'text', text: JSON.stringify(target.registration.definition) }] }
        }
        const hasObjectArgs = execution.arguments.arguments !== undefined
        const hasJsonStringArgs = typeof execution.arguments.arguments_json === 'string'
        if (!hasObjectArgs && !hasJsonStringArgs) {
          return fail('Supply a tool name from the selected service catalog and its arguments object.')
        }
        let args: unknown
        if (hasObjectArgs) {
          args = execution.arguments.arguments
        } else {
          try { args = JSON.parse(execution.arguments.arguments_json as string) } catch { return fail('The tool arguments must be valid JSON.') }
        }
        if (!isJsonObject(args)) return fail('The tool arguments must be a JSON object.')
        const mcpSnapshot: Readonly<WorkspaceRuntimeToolSnapshot> = {
          ...snapshot,
          capabilities: [target.capability],
          toolsByCapabilityId: new Map([[target.capability.id, target]]),
        }
        const resolveMcpTool = createHbsHarnessToolResolver({
          sessionId,
          turnId,
          registrations: [target.registration],
          executionPort: { execute: request => executeWorkspaceRuntimeTool(mcpSnapshot, request) },
        })
        const [leaf] = await resolveMcpTool(context)
        const bound = regexToolExecution.getStore()?.tool(leaf!) ?? leaf!
        const validation = await bound.validate!(args)
        if (!validation.valid) return fail(JSON.stringify(validation.issues))
        return await bound.execute({ ...execution, arguments: args })
      },
    }
    return Object.freeze([...ready, Object.freeze(tool)])
  }
  const binding: HbsHarnessWorkspaceRuntimeToolBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools: pendingMcp ? resolveWithPendingMcp : resolveTools,
  })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}

/**
 * Defers issuance of executable Host authority until Core's resolver phase.
 * Core invokes this phase only after its storage adapter committed the current
 * user and running Turn, and before it prepares the first Provider sample.
 */
export function createDeferredHbsHarnessWorkspaceRuntimeToolBinding(
  input: Readonly<CreateDeferredHbsHarnessWorkspaceRuntimeToolBindingInput>,
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const turnId = requireIdentifier(input.turnId, 'turnId')
  if (typeof input.resolveBinding !== 'function') {
    throw new TypeError('resolveBinding must be a function.')
  }

  let deferredBinding!: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
  let resolvedBinding: Promise<Readonly<HbsHarnessWorkspaceRuntimeToolBinding>> | undefined
  const resolveTools: HarnessToolResolver = async (context) => {
    if (
      context.sessionId !== sessionId
      || context.turnId !== turnId
      || context.session.id !== sessionId
      || context.session.turns.filter((turn) => turn.id === turnId).length !== 1
    ) {
      throw new Error('hbs_workspace_runtime_deferred_turn_identity_invalid')
    }
    resolvedBinding ??= Promise.resolve().then(() => input.resolveBinding(context)).then((binding) => {
      if (
        binding === deferredBinding
        || !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(binding)
      ) {
        throw new Error('hbs_workspace_runtime_deferred_binding_invalid')
      }
      return binding
    }).catch((error) => {
      resolvedBinding = undefined
      throw error
    })
    const binding = await resolvedBinding
    return binding.resolveTools(context)
  }
  deferredBinding = Object.freeze({
    [workspaceRuntimeToolBindingBrand]: true as const,
    resolveTools,
  })
  issuedWorkspaceRuntimeToolBindings.add(deferredBinding)
  return deferredBinding
}

export function isIssuedHbsHarnessWorkspaceRuntimeToolBinding(
  value: unknown,
): value is Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  return Boolean(value)
    && typeof value === 'object'
    && issuedWorkspaceRuntimeToolBindings.has(value as object)
}

/** Issue the separate session-read authority, optionally composing an admitted workspace surface. */
export function createHbsHarnessSessionReadToolBinding(input: Readonly<{
  sessionId: string
  turnId: string
  runtimeAuthorityGeneration: number
  workspaceBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  providerMultimodalFileSupport?: boolean | 'pdf'
  apiProvider?: string
  model?: string
  providerMediaReadRoute?: MediaReadRoute
  youtubeDisabled?: boolean
  providerMediaReadDisabled?: boolean
  sessionFileReadEnabled?: boolean
  sessionMediaReadEnabled?: boolean
  sessionExtractKeyframesEnabled?: boolean
  dispatchSignal?: AbortSignal
}>): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  const sessionId = requireIdentifier(input.sessionId, 'sessionId')
  const turnId = requireIdentifier(input.turnId, 'turnId')
  if (getMainSessionRuntimeAuthorityGeneration(sessionId) !== input.runtimeAuthorityGeneration) throw new Error('hbs_attachment_runtime_authority_revoked')
  if (input.workspaceBinding && !isIssuedHbsHarnessWorkspaceRuntimeToolBinding(input.workspaceBinding)) throw new Error('hbs_attachment_workspace_binding_invalid')
  const resolveTools: HarnessToolResolver = async (context) => {
    const workspaceTools = input.workspaceBinding ? await input.workspaceBinding.resolveTools(context) : []
    const readName = getCanonicalToolRegistryEntry('file_read')!.wireName
    const mediaName = getCanonicalToolRegistryEntry('media_read')!.wireName
    const keyframesName = getCanonicalToolRegistryEntry(EXTRACT_KEYFRAMES_TOOL_NAME)!.wireName
    const workspaceReader = workspaceTools.find(tool => tool.name === readName)
    const workspaceMediaReader = workspaceTools.find(tool => tool.name === mediaName)
    const workspaceKeyframesReader = workspaceTools.find(tool => tool.name === keyframesName)
    const resolveRead = createHbsHarnessSessionReadToolResolver({
      ...input, sessionId, turnId, workspaceReader, workspaceMediaReader, workspaceKeyframesReader,
    })
    const sessionReaders = await resolveRead(context)
    const sessionByName = new Map(sessionReaders.map(reader => [reader.name, reader]))
    const merged = workspaceTools.map(tool => sessionByName.get(tool.name) ?? tool)
    for (const reader of sessionReaders) {
      if (!workspaceTools.some(tool => tool.name === reader.name)) merged.push(reader)
    }
    return Object.freeze(merged)
  }
  const binding = Object.freeze({ [workspaceRuntimeToolBindingBrand]: true as const, resolveTools })
  issuedWorkspaceRuntimeToolBindings.add(binding)
  return binding
}
