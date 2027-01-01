// SPDX-License-Identifier: MPL-2.0
import { endCallDefinition, inviteCallDefinition } from '../tool-bindings/live-call-tool'
import { runtimeToolNames } from '@shared/gen-ui/runtimePreview'
import { assertObjectJsonSchema, type HarnessToolDefinition } from '@hongbaoshu/harness-core'
import { AGENT_TASK_TOOL_NAMES, buildAgentTaskToolDescription, createAgentTaskToolParameters } from '@shared/agents/agentTaskTools'
import { ASYNC_TASK_V2_TOOL_SPECS, type AsyncTaskSurfaceVersion } from '@shared/agents/asyncTaskToolContractsV2'
import { STAGE_WORKFLOW_TOOL_NAMES, STAGE_WORKFLOW_TOOL_DESCRIPTIONS, stageWorkflowToolParameters } from '@shared/workflows/stageWorkflows'
import { GET_CHAT_GOAL_TOOL_NAME, GET_CHAT_GOAL_DESCRIPTION, CREATE_CHAT_GOAL_TOOL_NAME, CREATE_CHAT_GOAL_DESCRIPTION, UPDATE_CHAT_GOAL_TOOL_NAME, UPDATE_CHAT_GOAL_DESCRIPTION, createChatGoalReadParameters, createChatGoalCreateParameters, createChatGoalUpdateParameters } from '@shared/chat/chatGoalTools'
import { SKILL_TOOL_NAMES, SKILL_TOOL_DESCRIPTIONS, skillToolParameters } from '@shared/assets/skillToolContract'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { ADDITIONAL_SESSION_TOOL_NAMES, isSessionToolSelected, mcpToolPreferenceKey } from '@shared/tools/toolConfiguration'
import { CLARIFICATION_TOOL_NAME, createClarificationToolParameters } from '@shared/tools/clarification'
import { previewDirectModelRoute } from '@shared/providers/directModelProtocol'
import { bindMediaReader, restrictMediaReader } from '../../workspace/media/media-review'
import { disabledMediaReadRoutes, resolveMediaReadRoute, type MediaReader } from '@shared/tools/mediaRead'
import type { AppConfig } from '../../config/config-store'
import { resolveBuiltinToolLogicalName, resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { shouldDeclareSkillsListDirectly } from './agent-runtime-prompt'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { currentStageWorkflowService } from '../agents/stage-workflow-service'
import { readNativeAgentTaskProfiles } from '../agents/agent-task-session'
import type { SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { currentChatGoalController } from '../sessions/chat-goal-controller'
import { projectAsyncMediaReview } from '../tool-bindings/media-read-tool'
import { projectAsyncToolsV2Definitions } from '../tool-bindings/async-task-tools'
import { createHbsHarnessGenUiToolRegistrations } from '../tool-bindings/gen-ui-tools'
import {
  ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS,
  ORCHESTRATOR_READ_ONLY_FILE_TOOLS,
  projectHbsHarnessOrchestratorToolDefinitions,
} from '../tool-bindings/orchestrator-tools'
import type { OrchestratorPhase } from '@shared/agents/orchestratorSettings'
import { createHbsHarnessSettingsToolRegistrations, resolveManagementTools } from '../tool-bindings/settings-tools'
import { createHbsHarnessInteractionTools, asyncToolModeForRoute } from '../tool-bindings/interaction-tools'
import { createHbsFileEditingTools } from '../tool-bindings/file-editing-tools'
import { createSecretaryTools } from '../../secretary/secretary-tools'
import { secretaryCatalogEnabled } from '../../secretary/secretary-tool-disclosure'
import { createHbsScheduleTools } from '../tool-bindings/schedule-tools'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import { projectToolAccessDefinitions, isProgrammaticToolCandidate, secretaryDeferredTools, toolPolicyAllows } from '../tool-bindings/programmatic-catalog'
import { projectHbsMcpToolDefinition, projectMcpServiceCatalog, type MountedMcpServiceSummary } from '../tool-bindings/mcp-tools'
import { orderHbsToolDeclarations, projectHbsHarnessWorkspaceToolDefinitions } from '../tool-bindings/workspace-runtime-tools'
import { projectHbsHarnessSessionReadToolDefinition } from '../tool-bindings/session-attachment-tools'

function schema(value: Record<string, unknown>) {
  assertObjectJsonSchema(value)
  return value
}

export function previewMediaReadRoute(config: AppConfig | undefined, provider: string, model?: string) {
  const route = previewDirectModelRoute(provider, model, config?.providers?.[provider])
  return route && bindMediaReader(config, resolveMediaReadRoute(route))
}

/** Rebuild declarations from their current owners without creating a tool binding. */
export function projectHbsHarnessCoreRequestToolDefinitions(input: Readonly<{
  sessionId?: string
  activeTools: readonly string[]
  assembly: SessionRuntimeAssemblyResult | null
  provider: string
  model?: string
  endpoint?: string
  protocolAdapterId?: string | null
  providerMediaReadRoute?: MediaReader
  promotedTool?: string
  promotedTools?: ReadonlySet<string> | readonly string[]
  liveCallId?: string
  liveLeanDisclosure?: boolean
  deferredHostedNames?: readonly string[]
  allowCallInvite?: boolean
  onDeferredTools?: (tools: readonly HarnessToolDefinition[]) => void
  sessionReadAvailable?: boolean
  userMessagesEnabled?: boolean
  workspaceAvailable?: boolean
  mcpServices?: readonly MountedMcpServiceSummary[]
  asyncToolSurfaceVersion?: AsyncTaskSurfaceVersion
  orchestratorPhase?: OrchestratorPhase
}>): readonly HarnessToolDefinition[] {
  const { assembly } = input
  const isV2Surface = input.asyncToolSurfaceVersion === 'v2'
  const enabled = isRuntimeContextSourceActive(assembly?.runtimeContextPolicy, 'tools')
  const catalogAllowed = !assembly?.extensionAgent && sceneAllowsBuiltin(assembly?.builtinTools, 'access_tool_catalog')
    && toolPolicyAllows(assembly?.capabilityPolicy, 'access_tool_catalog')
  const policyAllows = (name: string) => toolPolicyAllows(assembly?.capabilityPolicy, name, catalogAllowed)
  const mcpAllowed = (id: string) => !assembly?.capabilityPolicy?.mcpDisabled.includes(id)
  if (assembly?.extensionAgent) {
    if (!enabled) return []
    return [
      ...projectHbsHarnessWorkspaceToolDefinitions(input.activeTools.filter(name => (name === 'web_search' || name === 'live_watch') && policyAllows(name) && assembly.permittedTools.includes(name))),
      ...assembly.capabilityEntries.filter(entry => entry.kind === 'mcp.tool' && entry.enabled && entry.mounted && entry.audit.executable && mcpAllowed(entry.sourceRef.id) && assembly.selectedMcpServerIds?.includes(entry.sourceRef.id))
        .map(entry => projectHbsMcpToolDefinition(entry, entry.name, 'catalog')),
    ]
  }
  const readOnly = input.orchestratorPhase === 'planning' || input.orchestratorPhase === 'review'
  const selected = (name: string) => enabled && policyAllows(name)
    && (name.startsWith('mcp-tool:') || sceneAllowsBuiltin(assembly?.builtinTools, name))
    && (!assembly?.secretarySession || assembly.permittedTools.includes(name) || name.startsWith('mcp_'))
    && !(readOnly && (ORCHESTRATOR_READ_ONLY_FILE_TOOLS.has(name) || ORCHESTRATOR_READ_ONLY_BLOCKED_SESSION_TOOLS.has(name)))
    && isSessionToolSelected(name, assembly?.toolPreferences, { provider: input.provider, model: input.model })
  const runCodeEnabled = selected('run_code')
  const asyncToolsEnabled = asyncToolModeForRoute(input.provider, input.model, input.endpoint, input.protocolAdapterId)
  const mediaRoute = input.orchestratorPhase ? undefined
    : restrictMediaReader(input.providerMediaReadRoute, disabledMediaReadRoutes(assembly?.toolPreferences))
  const leaves: HarnessToolDefinition[] = [...projectHbsHarnessWorkspaceToolDefinitions(
    enabled ? input.activeTools.filter(name => (name !== 'media_read' || mediaRoute)
      && selected(name) && (!assembly || assembly.permittedTools.includes(name))) : [],
    mediaRoute,
  ).map(tool => {
    if (!assembly?.secretarySession && tool.name === 'ask_user_question' && asyncToolsEnabled === true) {
      return { ...tool, inputSchema: schema(createClarificationToolParameters({ includeTaskHandle: true })) }
    }
    if (isV2Surface && tool.name === 'exec_command') {
      return {
        ...tool,
        description: ASYNC_TASK_V2_TOOL_SPECS.exec_command.description,
        inputSchema: schema(ASYNC_TASK_V2_TOOL_SPECS.exec_command.createInputSchema()),
      }
    }
    if (isV2Surface && tool.name === 'write_stdin') {
      return {
        ...tool,
        name: 'control_command',
        description: ASYNC_TASK_V2_TOOL_SPECS.control_command.description,
        inputSchema: schema(ASYNC_TASK_V2_TOOL_SPECS.control_command.createInputSchema()),
      }
    }
    return tool
  })]
  for (const entry of assembly?.capabilityEntries ?? []) {
    if (enabled && entry.kind === 'mcp.tool' && entry.enabled && entry.mounted && entry.audit.executable && mcpAllowed(entry.sourceRef.id)
      && (assembly?.secretarySession ? assembly.selectedMcpServerIds?.includes(entry.sourceRef.id)
        : selected(mcpToolPreferenceKey(entry.sourceRef.id, entry.name)))) leaves.push(projectHbsMcpToolDefinition(entry, entry.name, 'catalog'))
  }
  const services = (input.mcpServices ?? (input.workspaceAvailable ? assembly?.mcpServerAssets : undefined))?.filter(service => mcpAllowed(service.id))
  const mcpCatalog = enabled && (!assembly?.secretarySession || services?.every(service => assembly.selectedMcpServerIds?.includes(service.id)))
    ? projectMcpServiceCatalog(services) : undefined
  if (mcpCatalog) leaves.push(mcpCatalog)
  if (input.sessionReadAvailable && policyAllows('file_read')) {
    const readerIndex = leaves.findIndex(tool => tool.name === 'read')
    const workspaceReader = readerIndex < 0 ? undefined : leaves.splice(readerIndex, 1)[0]
    leaves.push(projectHbsHarnessSessionReadToolDefinition(enabled && input.workspaceAvailable ? workspaceReader : undefined))
  }
  const agentTasks = currentAgentTaskService()
  const childTask = input.sessionId ? agentTasks?.documentForChild(input.sessionId) : undefined
  const isChildTask = Boolean(childTask)
  if (!isChildTask && selected(CREATE_CHAT_GOAL_TOOL_NAME) && currentChatGoalController()) {
    leaves.push(...[{ name: GET_CHAT_GOAL_TOOL_NAME, description: GET_CHAT_GOAL_DESCRIPTION, inputSchema: schema(createChatGoalReadParameters()) },
      { name: CREATE_CHAT_GOAL_TOOL_NAME, description: CREATE_CHAT_GOAL_DESCRIPTION, inputSchema: schema(createChatGoalCreateParameters()) },
      { name: UPDATE_CHAT_GOAL_TOOL_NAME, description: UPDATE_CHAT_GOAL_DESCRIPTION, inputSchema: schema(createChatGoalUpdateParameters()) }].filter(tool => selected(tool.name)))
  }
  if (!isChildTask && input.orchestratorPhase) {
    leaves.push(...projectHbsHarnessOrchestratorToolDefinitions(input.orchestratorPhase))
  }
  if (enabled && !assembly?.secretarySession) {
    leaves.push(...createHbsScheduleTools().filter(tool => selected(tool.name)))
  }
  for (const name of SKILL_TOOL_NAMES.filter(selected)) leaves.push({ name, description: SKILL_TOOL_DESCRIPTIONS[name], inputSchema: schema(skillToolParameters(name)) })
  const allowPublish = selected('publish_ui')
  if (!isChildTask && (allowPublish || assembly?.secretarySession) && (assembly?.generativeUiPolicy ?? 'auto') !== 'off') {
    leaves.push(...createHbsHarnessGenUiToolRegistrations({
      allowPublish, previewTools: runtimeToolNames.filter(name => selected(name) && !((readOnly || assembly?.secretarySession) && name === 'control_runtime')),
    }).map(entry => entry.definition))
  }
  if (!readOnly && !isChildTask) leaves.push(...createHbsHarnessSettingsToolRegistrations(
    resolveManagementTools(enabled, selected).flags,
  ).map(entry => entry.definition))
  if (enabled && agentTasks) {
    const inherited = childTask ? new Set((childTask.settings.allowedTools ?? []).map(resolveBuiltinToolLogicalName)) : undefined
    const taskSelected = (name: string) => selected(name) && (!inherited || inherited.has(resolveBuiltinToolLogicalName(name)))
    const profiles = taskSelected('spawn_agent') ? readNativeAgentTaskProfiles({
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
    }) : undefined
    if (isV2Surface) {
      const workflows = currentStageWorkflowService()
      leaves.push(...projectAsyncToolsV2Definitions({
        spawnEnabled: taskSelected('spawn_agent'),
        workflowStartEnabled: Boolean(workflows) && taskSelected('start_workflow'),
        includeCommands: false,
        profiles: profiles?.profiles,
        profileError: profiles?.profileError,
      }).filter(tool => taskSelected(tool.name) && (Boolean(workflows) || (tool.name !== 'start_workflow' && tool.name !== 'control_workflow'))))
    } else {
      for (const name of AGENT_TASK_TOOL_NAMES.filter(taskSelected)) leaves.push({ name: resolveBuiltinToolWireAlias(name),
        description: buildAgentTaskToolDescription(name, profiles?.profiles, profiles?.profileError),
        inputSchema: schema(createAgentTaskToolParameters(name, profiles?.profiles)),
      })
      const workflows = currentStageWorkflowService()
      if (workflows) {
        for (const name of STAGE_WORKFLOW_TOOL_NAMES.filter(taskSelected)) {
          leaves.push({ name: resolveBuiltinToolWireAlias(name), description: STAGE_WORKFLOW_TOOL_DESCRIPTIONS[name], inputSchema: schema(stageWorkflowToolParameters(name)) })
        }
      }
    }
  }
  const disclosure = {
    capabilityPolicy: assembly?.capabilityPolicy,
    promotedTool: input.promotedTool,
    promotedTools: input.promotedTools,
    liveLeanDisclosure: input.liveLeanDisclosure,
    directSkillsList: shouldDeclareSkillsListDirectly(assembly),
  }
  // The dispatch pins this capability. Execution still checks the exact live lease.
  if (enabled && input.liveCallId && input.sessionId && policyAllows(endCallDefinition.name)) leaves.push(endCallDefinition)
  if (enabled && input.allowCallInvite && input.sessionId && selected(inviteCallDefinition.name)) leaves.push(inviteCallDefinition)
  if (assembly?.secretarySession) {
    if (!enabled || !input.sessionId) return []
    const allowed = new Set(assembly.permittedTools.filter(selected))
    const firstParty = leaves.filter(tool => tool === endCallDefinition || allowed.has(resolveBuiltinToolLogicalName(tool.name)) || allowed.has(tool.name)
      || tool.name.startsWith('mcp_') || tool === mcpCatalog)
    const names = new Set(secretaryDeferredTools(firstParty.map(tool => tool.name), secretaryCatalogEnabled(assembly, true), disclosure))
    const deferred = firstParty.filter(tool => names.has(tool.name))
    input.onDeferredTools?.(deferred)
    return [...firstParty.filter(tool => !names.has(tool.name)), ...createSecretaryTools(input.sessionId, [...allowed], 0),
      ...(deferred.length ? projectToolAccessDefinitions(deferred, false) : [])]
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  }
  const programmatic = catalogAllowed ? leaves.filter(tool => isProgrammaticToolCandidate(tool, disclosure)) : []
  input.onDeferredTools?.(programmatic)
  const deferred = new Set(programmatic)
  const direct = leaves.filter(tool => !deferred.has(tool))
    .map(tool => asyncToolsEnabled ? { ...tool, ...projectAsyncMediaReview(tool) } : tool)
  const directFileEditing = !input.liveLeanDisclosure
    || (direct.some(tool => tool.name === 'read') && direct.some(tool => tool.name === 'edit'))
  const orchestration: HarnessToolDefinition[] = [
    ...(directFileEditing ? createHbsFileEditingTools(leaves) : []),
    ...createHbsHarnessInteractionTools({
      asyncToolsEnabled,
      userMessageModel: !isChildTask && input.userMessagesEnabled !== false && selected('send_user_message')
        && direct.some(tool => tool.name === CLARIFICATION_TOOL_NAME) ? input.model : undefined,
    }),
    ...(enabled ? projectToolAccessDefinitions(programmatic, runCodeEnabled, {
      mcpServiceAvailable: Boolean(mcpCatalog), asyncScripts: Boolean(asyncToolsEnabled), hostedNames: input.deferredHostedNames,
    }) : []),
  ]
  return orderHbsToolDeclarations([...direct, ...orchestration]
    .filter(tool => tool.name.startsWith('mcp_') || policyAllows(tool.name) && sceneAllowsBuiltin(assembly?.builtinTools, tool.name))
    .filter(tool => !(ADDITIONAL_SESSION_TOOL_NAMES as readonly string[]).includes(resolveBuiltinToolLogicalName(tool.name)) || selected(tool.name))
    .map(tool => Object.freeze({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }), inputSchema: tool.inputSchema,
      ...(tool.async === undefined ? {} : { async: tool.async }),
    })))
}
