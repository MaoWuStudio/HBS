// SPDX-License-Identifier: MPL-2.0
import { openDesktopCommands } from './desktop-command-stream'
import { readToolObject, ToolObjectInputError } from '@shared/tools/toolObjectInput'
import { inviteCallTool, liveCallTools } from './live-call-tool'
import { regexToolExecution } from '../regex/session-regex-runtime'
import { hasRequiredControlPlugin } from '../../host/control-tool-availability'
import { isDiscoveredHbsMcpCapability, projectMcpServiceCatalog } from './mcp-tools'
import { createHbsFileEditingTools } from './file-editing-tools'
import { bindSecretaryTools, type SecretaryToolBindingOptions } from './secretary-tools'
import { createHbsScheduleTools, type HbsScheduleToolOptions } from './schedule-tools'
import { ADDITIONAL_SESSION_TOOL_NAMES } from '@shared/tools/toolConfiguration'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import { isDeepStrictEqual } from 'node:util'
import { createHbsHarnessGoalToolResolver, type HbsHarnessGoalToolOptions } from './goal-tools'
import { createHbsHarnessOrchestratorToolResolver, type HbsHarnessOrchestratorToolOptions } from './orchestrator-tools'
import { EXIT_PLAN_MODE_TOOL_NAME, REQUEST_ORCHESTRATOR_REVIEW_TOOL_NAME } from '@shared/chat/chatOrchestratorTools'
import { createHbsHarnessGenUiToolResolver, type HbsHarnessGenUiToolOptions } from './gen-ui-tools'
import { createHbsHarnessSettingsToolResolver, type HbsHarnessSettingsToolOptions } from './settings-tools'
import { createHbsHarnessSkillToolResolver, type HbsHarnessSkillToolOptions } from './skill-tools'
import { createHbsHarnessProgrammaticTools } from './programmatic-tools'
import { isProgrammaticToolCandidate, type HbsToolDisclosureOptions } from './programmatic-catalog'
import { createHbsHarnessInteractionTools } from './interaction-tools'
import { createHbsHarnessAgentTaskToolResolver, type HbsHarnessAgentTaskToolOptions } from './agent-tools'
import { adaptWorkspaceToolsForAsyncSurfaceV2, createHbsHarnessAsyncToolsV2Resolver } from './async-task-tools'
import { createHbsHarnessStageWorkflowToolResolver } from './stage-workflow-tools'
import type { AsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import type { StageWorkflowService } from '../agents/stage-workflow-service'
import { resolveAgentTaskWork } from '../agents/agent-task-authority'
import {
  assertObjectJsonSchema,
  isJsonObject,
  type HarnessToolDefinition,
  type HarnessTool,
  type HarnessSessionSnapshot,
  type HarnessToolResolver,
  type HarnessToolResolverContext,
} from '@hongbaoshu/harness-core'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import type { MediaReader } from '@shared/tools/mediaRead'
import { EXTRACT_KEYFRAMES_TOOL_NAME } from '@shared/tools/extractKeyframes'
import { getCanonicalToolRegistryEntry } from '@shared/tools/canonicalToolRegistry'
import { CLARIFICATION_TOOL_NAME, createClarificationToolParameters } from '@shared/tools/clarification'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { bindAsyncMediaReview } from './media-read-tool'
import { createHbsHarnessSessionReadToolResolver } from './session-attachment-tools'
import { bindProviderNeutralCommandTaskOrigin } from '../../tools/runtime-command/provider-neutral-command-executor'
import { getMainSessionRuntimeAuthorityGeneration } from '../../persistence/session-runtime-authority-lifecycle'
import { getDb } from '../../persistence/database/app-database'
import { readSessionWakeState } from '../../persistence/database/session-async-state-store'
import { createHbsHarnessToolResolver, type HbsHarnessToolExecutionPort } from './tool-resolver'
import { HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES } from './workspace-runtime-tool-contract'
import {
  type CreateHbsHarnessWorkspaceRuntimeToolBindingInput,
  type WorkspaceRuntimeToolSnapshot,
  requireToolBindingIdentifier,
  snapshotAdmittedTools,
  currentAuthorityFailure,
  admitWorkspaceRuntimeTools,
} from './workspace-tool-admission'
import { executeWorkspaceRuntimeTool } from './workspace-tool-execution'

export type { CreateHbsHarnessWorkspaceRuntimeToolBindingInput } from './workspace-tool-admission'
export { isMcpContentEquivalentToStructuredContent } from './workspace-tool-outcomes'
export {
  HBS_HARNESS_WORKSPACE_RUNTIME_TOOL_NAMES,
  type HbsHarnessWorkspaceRuntimeToolName,
} from './workspace-runtime-tool-contract'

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
  selectedSessionTool: (name: string) => boolean = () => true, options?: Readonly<HbsToolDisclosureOptions & SecretaryToolBindingOptions & Pick<HbsScheduleToolOptions, 'getGoalWork' | 'canRetainWaitingGoal'> & {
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
        ...(options?.getGoalWork && { getGoalWork: options.getGoalWork }),
        ...(options?.canRetainWaitingGoal && { canRetainWaitingGoal: options.canRetainWaitingGoal }),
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
      const directFileEditing = !options?.liveLeanDisclosure
        || (leaves.some(tool => tool.name === 'read' && tool.modelVisibility !== 'programmatic')
          && leaves.some(tool => tool.name === 'edit' && tool.modelVisibility !== 'programmatic'))
      const additional = [...(directFileEditing ? createHbsFileEditingTools(leaves) : []), ...createHbsHarnessInteractionTools({ asyncToolsEnabled, userMessageModel })]
        .filter(tool => !(ADDITIONAL_SESSION_TOOL_NAMES as readonly string[]).includes(resolveBuiltinToolLogicalName(tool.name)) || selectedSessionTool(resolveBuiltinToolLogicalName(tool.name)))
      const entryPoints = options?.catalogEnabled === false ? [] : createHbsHarnessProgrammaticTools(leaves, runCodeEnabled,
        options?.delegatedTask, options?.discoveryRules, options?.activeModel, Boolean(options?.asyncToolsEnabled), options?.getHostTurnPermissionState,
        options?.deferredHosted)
      const scheduled = options?.asyncToolsEnabled ? leaves.map(tool => bindAsyncMediaReview(tool)) : leaves
      return orderHbsToolDeclarations([...scheduled, ...additional, ...entryPoints].filter(tool => !options?.sceneToolAllowed || options.sceneToolAllowed(tool.name)))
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

/** Rebuilds the normal Host schema projection without issuing executable authority. */
export function projectHbsHarnessWorkspaceToolDefinitions(
  activeToolNames: readonly string[],
  providerMediaReadRoute?: MediaReader,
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

/**
 * Captures one exact, already-admitted Main tool surface. The returned binding
 * contains only Core's resolver; all permission and execution authority stays
 * in the private execution-port closure and is revalidated for every call.
 */
export function createHbsHarnessWorkspaceRuntimeToolBinding(
  input: Readonly<CreateHbsHarnessWorkspaceRuntimeToolBindingInput>,
): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  const { tools, snapshot } = admitWorkspaceRuntimeTools(input)
  const { sessionId, turnId } = snapshot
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
  const resolveRegistered = createHbsHarnessToolResolver({
    sessionId,
    turnId,
    registrations: tools.map((tool) => tool.registration),
    executionPort,
  })
  const resolveTools: HarnessToolResolver = async context => {
    const registered = await resolveRegistered(context)
    if (process.platform !== 'win32') return registered
    return Object.freeze(registered.map(tool => tool.name === 'act'
      ? Object.freeze({ ...tool, openCommandStream: openDesktopCommands(snapshot.permissionState) }) : tool))
  }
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
        let args: unknown
        try { args = readToolObject(execution.arguments, 'arguments', 'arguments_json') } catch (error) {
          if (error instanceof ToolObjectInputError) return fail(JSON.stringify(error.diagnostic))
          throw error
        }
        if (!isJsonObject(args)) return fail('Supply a tool name from the selected service catalog and its arguments object.')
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
  const sessionId = requireToolBindingIdentifier(input.sessionId, 'sessionId')
  const turnId = requireToolBindingIdentifier(input.turnId, 'turnId')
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
  providerMediaReadRoute?: MediaReader
  youtubeDisabled?: boolean
  providerMediaReadDisabled?: boolean
  sessionFileReadEnabled?: boolean
  sessionMediaReadEnabled?: boolean
  sessionExtractKeyframesEnabled?: boolean
  dispatchSignal?: AbortSignal
}>): Readonly<HbsHarnessWorkspaceRuntimeToolBinding> {
  const sessionId = requireToolBindingIdentifier(input.sessionId, 'sessionId')
  const turnId = requireToolBindingIdentifier(input.turnId, 'turnId')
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
