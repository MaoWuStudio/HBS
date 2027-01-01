// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_COMPACTION_INSTRUCTION, type HarnessToolDefinition } from '@hongbaoshu/harness-core'
import { PROJECT_MEMORY_GUIDANCE } from '@shared/prompts/projectMemoryPolicy'
import { describeApprovalReviewerTools } from '../../tools/permissions/approval-reviewer-read-only-tool-definitions'
import { HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT } from '../../tools/permissions/approval-reviewer-prompt'
import { HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT } from '../../tools/permissions/approval-reviewer-host-authorization-overlay'
import { resolvePermissionApprovalSettings } from '../../config/permission-approval-settings'
import { resolveScopedPermissionDefaults } from '../../config/scoped-permission-defaults'
import { modelTuningForTools } from '@shared/prompts/modelTuning'
import { readProjectMemoryEnabled } from '../../workspace/project-memory-preferences'
import { inferAgentApiProvider } from '@shared/agents/agentProfiles'
import { parseAgentContextPreviewRequest, type AgentContextPreview, type AgentContextPreviewSection, type AgentContextPreviewSkillEntry } from '@shared/agents/agentContextPreview'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { compileRuntimeToolSurface } from '@shared/tools/runtimeToolSurfaceCompiler'
import { isSkillCatalogDeferred } from '../../assets/skill-discovery'
import { resolveAgentConfigurationRuntimeAssembly } from '../agents/agent-runtime-assembly'
import { buildDirectApiToolLoopGuidance } from '../../ai/direct-api-host-tool-guidance'
import { previewMediaReadRoute, projectHbsHarnessCoreRequestToolDefinitions } from '../prompts/harness-request-tool-definitions'
import { assembleRuntimeSystemPromptParts, resolveEffectiveAgentRuntimePrompt } from '../prompts/agent-runtime-prompt'
import { systemPromptBlockTitles } from '../prompts/effective-prompt-segments'
import { CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS } from '../prompts/chat-dispatch-system-prompt-inventory'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { projectAgentContextSources } from './agent-context-preview-sources'
import { readWorkspaceContextPreviewForPath } from '../../workspace/workspace-context-summary'

/** Reads declaration owners only. No Provider requests, executable leases or session state are created. */
export async function readAgentContextPreview(raw: unknown): Promise<AgentContextPreview> {
  const input = parseAgentContextPreviewRequest(raw)
  const { profile, assembly, workspacePath, inventoryErrors, inventory, config, skillTiming } = input.extensionId || input.mainModelId !== undefined
    ? await resolveAgentConfigurationRuntimeAssembly(input.profileId, input.workspacePath, input)
    : await resolveAgentConfigurationRuntimeAssembly(input.profileId, input.workspacePath)
  const backendType = assembly.route?.backendType ?? profile.backendType ?? 'native_agent'
  const native = backendType === 'native_agent'
  const model = assembly.route?.model ?? profile.model
  const apiProvider = assembly.route ? assembly.route.apiProvider ?? null : profile.apiProvider ?? null
  const provider = apiProvider ?? inferAgentApiProvider(model) ?? ''
  if (input.extensionId && assembly.scene?.extensionId !== input.extensionId) throw new Error('agent_context_preview_scene_unavailable')
  const enabled = isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
  const surface = compileRuntimeToolSurface({ requestedAllowedTools: assembly.permittedTools,
    requestedAllowedToolsSource: 'profile-default', capabilityEntries: assembly.capabilityEntries, toolsSourceEnabled: enabled })
  const projectDefinition = (definition: HarnessToolDefinition) => {
    const content = JSON.stringify(definition, null, 2)
    return { name: definition.name, ...(definition.description === undefined ? {} : { description: definition.description }), content,
      estimatedTokens: estimateUtf8Tokens(JSON.stringify(definition)) }
  }
  const deferredTools: AgentContextPreview['tools'] = []
  const definitions = native ? projectHbsHarnessCoreRequestToolDefinitions({
    activeTools: surface.allowedTools, assembly, provider, model,
    providerMediaReadRoute: previewMediaReadRoute(config, provider, model),
    workspaceAvailable: workspacePath !== null, sessionReadAvailable: currentChatTurnControlService() !== undefined,
    onDeferredTools: entries => {
      for (const entry of entries) {
        if (!entry.name.startsWith('mcp_')) deferredTools.push(projectDefinition(entry))
      }
    },
  }) : []
  const tools = definitions.map(projectDefinition)
  const instructions: AgentContextPreviewSection[] = []
  const tuning = modelTuningForTools(assembly, native ? surface.executableToolNames : [])
  const disabled = new Set(tuning?.disabledPromptBlockIds)
  const add = (id: string, title: string, content: string | undefined, blockId = id) => {
    const enabled = !disabled.has(blockId) && (blockId !== 'browser-status' || !disabled.has('tool-action-surface'))
    if (assembly.envelopeMode === 'bare' || assembly.envelopeMode === 'autonomous' && blockId === 'narration-guidance') return
    instructions.push({ id, blockId, title, content: content ?? '', toggleable: true, enabled, estimatedTokens: estimateUtf8Tokens(content ?? '') })
  }
  const parts = assembleRuntimeSystemPromptParts(assembly, {}, undefined, tuning)
  const available = assembleRuntimeSystemPromptParts(assembly, {}, undefined, tuning && { ...tuning, disabledPromptBlockIds: [] })
  const memoryActive = native && !assembly.extensionAgent && !assembly.secretarySession && workspacePath && readProjectMemoryEnabled(workspacePath, config?.projectMemoryPreferences)
  add('project-memory-guidance', '项目记忆使用规则', memoryActive || disabled.has('project-memory-guidance') ? PROJECT_MEMORY_GUIDANCE : undefined)
  add('narration-guidance', '交互指引', available['narration-guidance'] ?? undefined)
  add('context-scope', '上下文状态规则', available['context-scope'] ?? undefined)
  if (native) add('tool-guidance', '工具调用指引', buildDirectApiToolLoopGuidance({ messages: [], allowedTools: surface.allowedTools,
    capabilityEntries: surface.capabilityEntries }, { exposedRuntimeToolNames: definitions.map(tool => tool.name) }), 'tool-action-surface')
  const effectivePrompt = resolveEffectiveAgentRuntimePrompt(assembly)
  add('browser-status', '浏览器控制状态', disabled.has('browser-status') ? assembly.promptParts.browserStatus : effectivePrompt.browserStatus)
  for (const { id } of CHAT_DISPATCH_SYSTEM_PROMPT_BLOCKS) {
    if (id !== 'model-tuning' && disabled.has(id) && !instructions.some(section => section.blockId === id)) add(id, systemPromptBlockTitles[id], available[id] ?? undefined)
  }
  // Keep the disabled original inspectable, but charge only the assembled prompt.
  const modelTuning = {
    family: tuning?.family ?? null,
    officialPromptId: tuning?.officialPromptId,
    unmatchedOfficialScope: tuning?.unmatchedOfficialScope,
    builtinFamilyEnabled: tuning?.builtinFamilyEnabled ?? false,
    matchedRules: tuning?.matchedRules ?? [],
    mode: assembly.envelopeMode ?? 'collab',
    enabled: !disabled.has('model-tuning'),
    content: available['model-tuning'] ?? '',
  }
  const modelTuningTokens = estimateUtf8Tokens(parts['model-tuning'] ?? '')
  const skillContent = parts['skills-catalog'] ?? ''
  const personaContent = parts['agent-preset'] ?? ''
  const persona = { content: personaContent, estimatedTokens: estimateUtf8Tokens(personaContent),
    moduleCount: personaContent ? assembly.promptAssemblySnapshot?.resolvedPromptModuleIds.length ?? 0 : 0 }
  const catalog = assembly.promptParts.skills
  const deferred = !!skillContent && !assembly.mountedSkillIds && isSkillCatalogDeferred(catalog)
  const rows = skillContent && !deferred ? catalog.rows ?? [] : []
  const skillMetadata = new Map(inventory.assets.filter(entry => entry.asset.kind === 'skill')
    .map(entry => [`${entry.scope}:${entry.asset.id}`, entry.asset.metadata]))
  const attributedSkills = rows.map(row => {
    const metadata = skillMetadata.get(`${row.scope}:${row.id}`)
    const sourceName = metadata?.extensionName
    const content = row.instructions ?? JSON.stringify(row)
    const item: AgentContextPreviewSkillEntry = {
      id: row.id, name: row.name, scope: row.scope, description: row.description, content,
      estimatedTokens: estimateUtf8Tokens(content),
      ...(typeof sourceName === 'string' && sourceName ? { sourceName } : {}),
    }
    return { item, metadata }
  })
  const skillEntries = attributedSkills.map(({ item }) => item)
    .sort((left, right) => right.estimatedTokens - left.estimatedTokens || left.name.localeCompare(right.name))
  const lookupCount = (skillTiming?.lookup ?? 0) + (deferred ? catalog.skillCount : 0)
  const skills: AgentContextPreview['skills'] = {
    content: skillContent,
    estimatedTokens: estimateUtf8Tokens(skillContent),
    skillCount: skillContent && !deferred ? catalog.skillCount : 0,
    ...(deferred ? { mode: 'deferred' } : rows.length ? { mode: assembly.mountedSkillIds ? 'instructions' : 'catalog' } : {}),
    ...(lookupCount && { lookupCount }),
    ...(skillTiming?.manual && { manualCount: skillTiming.manual }),
    ...(skillEntries.length ? { entries: skillEntries } : {}),
  }
  const omissions = ['权限说明和本轮运行状态在请求时生成，未计入预览。', '工具可用范围、调用环境及供应商转换在请求时确定，未计入预览。']
  if (!native) omissions.push('当前渠道的工具定义由外部运行时管理。')
  if (assembly.selectedMcpServerIds?.some(id => !assembly.capabilityEntries.some(entry => entry.kind === 'mcp.tool' && entry.sourceRef.id === id && entry.enabled && entry.mounted && entry.audit.executable))) {
    omissions.push('部分 MCP 服务尚无可用的工具声明，未计入预览。')
  }
  if (assembly.promptAssemblySnapshot?.promptModuleReadErrors?.length || assembly.promptAssemblySnapshot?.unresolvedPromptModuleIds.length || inventoryErrors.length) {
    omissions.push('部分配置资源未能读取，未计入预览。')
  }
  const runtimeTokens = instructions.reduce((sum, section) => sum + (section.enabled === false ? 0 : section.estimatedTokens), 0)
  const toolTokens = tools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  const workspace = workspacePath ? await readWorkspaceContextPreviewForPath(workspacePath, inventory) : undefined
  const workspaceTokens = workspace?.totalTokens ?? 0
  return {
    auxiliary: projectAuxiliaryInstructions(assembly, config, workspacePath),
    profileId: profile.id, profileName: profile.name,
    model: { id: model, provider: apiProvider, backendType },
    instructions, modelTuning, persona, skills, tools, omissions,
    ...(deferredTools.length ? { deferredTools } : {}),
    ...(workspace ? { workspace } : {}),
    sources: projectAgentContextSources(assembly, inventory, definitions, attributedSkills, native, { provider, model }),
    stats: {
      runtimeTokens,
      modelTuningTokens,
      personaTokens: persona.estimatedTokens,
      skillTokens: skills.estimatedTokens,
      toolTokens,
      ...(workspace ? { workspaceTokens } : {}),
      totalTokens: runtimeTokens + modelTuningTokens + persona.estimatedTokens + skills.estimatedTokens + toolTokens + workspaceTokens,
      complete: omissions.length === 0,
    },
  }
}

export function projectAuxiliaryInstructions(
  assembly: import('../agents/agent-runtime-assembly').SessionRuntimeAssemblyResult,
  config: import('../../config/config-store').AppConfig | undefined, workspacePath: string | null,
): NonNullable<AgentContextPreview['auxiliary']> {
  const policy = assembly.runtimeContextPolicy.compaction
  const compression = assembly.compactionPrompt
  const mode = compression?.mode ?? policy?.mode ?? 'host_summary'
  const instruction = compression?.instruction ?? policy?.summaryPrompt ?? DEFAULT_COMPACTION_INSTRUCTION
  const workspaceId = config?.workspaces?.find(item => item.path === workspacePath)?.id
  const reviewer = config && resolvePermissionApprovalSettings(config, workspaceId).reviewerModel
  const reviewTools = describeApprovalReviewerTools().map(definition => ({
    name: definition.name, description: definition.description, content: JSON.stringify(definition, null, 2),
    estimatedTokens: estimateUtf8Tokens(JSON.stringify(definition)),
  }))
  return {
    compaction: { enabled: mode === 'host_summary' && policy?.enabled !== false, mode, modelLabel: policy?.summaryModel
      ? [policy.summaryModel.apiProvider ?? policy.summaryModel.backendType, policy.summaryModel.model].join('/') : '跟随会话模型',
      source: compression?.source === 'session' ? 'profile' : compression?.source ?? 'builtin', sourceLabel: compression?.title ?? '宿主压缩指令',
      ...(compression?.promptModuleId && { promptModuleId: compression.promptModuleId }), instruction, estimatedTokens: estimateUtf8Tokens(instruction) },
    approvalReviewer: { permissionMode: (config && resolveScopedPermissionDefaults(config, workspaceId).newSessionPermissionMode) ?? 'request',
      reviewerModelLabel: reviewer ? `${reviewer.providerId}/${reviewer.modelId}` : '跟随会话模型',
      systemPrompt: HBS_APPROVAL_REVIEWER_SYSTEM_PROMPT, hostOverlayPrompt: HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT,
      estimatedPromptTokens: estimateUtf8Tokens(HBS_APPROVAL_REVIEWER_HOST_SYSTEM_PROMPT), tools: reviewTools,
      estimatedToolTokens: reviewTools.reduce((total, tool) => total + tool.estimatedTokens, 0) },
  }
}
