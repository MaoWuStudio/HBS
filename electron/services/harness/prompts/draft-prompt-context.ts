// SPDX-License-Identifier: MPL-2.0
import type { DraftPromptContextRequest, DraftPromptContextPreview, RuntimeContextLedger } from '@shared/runtime/runtimeContextLedgerContract'
import { modelTuningForTools, readModelTuning, resolveModelTuning } from '@shared/prompts/modelTuning'
import { defaultModelPromptProfile } from '@shared/prompts/prompt-envelope/compiler'
import { PROJECT_MEMORY_GUIDANCE } from '@shared/prompts/projectMemoryPolicy'
import { resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { compileRuntimeToolSurface } from '@shared/tools/runtimeToolSurfaceCompiler'
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { resolveBuiltinToolWireAlias } from '@shared/tools/builtinToolWireNames'
import { buildDirectApiToolLoopGuidance, projectDirectApiProviderToolNamesForPrompt } from '../../ai/direct-api-host-tool-guidance'
import { loadConfig, withPromptPreviewConfig, type AppConfig } from '../../config/config-store'
import { buildGenUiPolicyGuidance } from '../../gen-ui/gen-ui-state-store'
import { isOpenAIAutoImageRoutingActive } from '../../tools/image-generation/runtime-image-generation-service'
import { scopedGenerationConfig } from '../../persistence/session-generation'
import { readProjectMemoryEnabled } from '../../workspace/project-memory-preferences'
import { resolveAgentConfigurationRuntimeAssembly, type SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { buildChatToolActionSurfacePrompt } from '../contracts/tool-action-surface-contract'
import { previewDraftHookContext } from '../hooks/agent-hook-runtime'
import { assembleRuntimeSystemPromptParts, resolveEffectiveAgentRuntimePrompt } from './agent-runtime-prompt'
import { buildChatDispatchSystemPromptEnvelope } from './chat-dispatch-system-prompt-inventory'
import { projectExternalPromptSegments } from './effective-prompt-segments'
import { previewMediaReadRoute, projectHbsHarnessCoreRequestToolDefinitions } from './harness-request-tool-definitions'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { resolveTerminalModelShellLanguage } from '../../terminal/terminal-model-context'
import { systemPromptTokenTotal } from './prompt-readback'
import { previewPermissionPrompt } from './runtime-permission-prompt'

export function projectPromptContextDeclarations(
  route: RuntimeContextLedger['route'], assembly: SessionRuntimeAssemblyResult | null, workspacePath: string | null,
  config: AppConfig, options: { sessionId?: string; permissionPrompt?: string; terminalShellLanguage?: Awaited<ReturnType<typeof resolveTerminalModelShellLanguage>> } = {},
) {
  const native = route.backendType === 'native_agent'
  const effective = resolveEffectiveAgentRuntimePrompt(assembly)
  const surface = compileRuntimeToolSurface({ requestedAllowedTools: assembly?.permittedTools ?? [],
    requestedAllowedToolsSource: 'profile-default', capabilityEntries: assembly?.capabilityEntries ?? [],
    toolsSourceEnabled: isRuntimeContextSourceActive(assembly?.runtimeContextPolicy, 'tools') })
  const deferred: string[] = []
  const deferredDefinitions: import('@hongbaoshu/harness-core').HarnessToolDefinition[] = []
  const modelTuning = modelTuningForTools(assembly, native ? surface.executableToolNames : []) ?? resolveModelTuning(config.modelTuning, route)
  const definitions = native ? projectHbsHarnessCoreRequestToolDefinitions({ assembly, activeTools: surface.allowedTools,
    ...(assembly?.secretarySession && { sessionId: options.sessionId }),
    onDeferredTools: entries => { deferredDefinitions.push(...entries); deferred.push(...entries.map(tool => tool.name)) },
    provider: route.apiProvider ?? '', model: route.model ?? undefined, workspaceAvailable: !!workspacePath,
    providerMediaReadRoute: previewMediaReadRoute(config, route.apiProvider ?? '', route.model ?? undefined),
    sessionReadAvailable: !!currentChatTurnControlService() }) : []
  const names = [...new Set([...definitions.map(tool => tool.name), ...deferred].map(resolveBuiltinToolWireAlias))]
  const directNames = native ? projectDirectApiProviderToolNamesForPrompt({ allowedTools: surface.allowedTools, capabilityEntries: surface.capabilityEntries })
    .filter(name => names.includes(resolveBuiltinToolWireAlias(name)) && !deferred.includes(resolveBuiltinToolWireAlias(name))) : []
  const profile = assembly?.agentID
    ? config.agentProfiles?.find((item) => item.id === assembly.agentID)
    : undefined
  const openAiAutoImageRouting = isOpenAIAutoImageRoutingActive({
    configSnapshot: scopedGenerationConfig(config, undefined, profile),
    activeChatProvider: route.apiProvider ?? undefined,
  })
  const toolActionSurface = buildChatToolActionSurfacePrompt({ compiledSurface: surface, capabilityEntries: surface.capabilityEntries,
    nativeToolNames: names, programmaticToolNames: deferred, secretary: assembly?.secretarySession, coordinator: assembly?.agentKind === 'coordinator',
    terminalShellLanguage: options.terminalShellLanguage, openAiAutoImageRouting }, effective.browserStatus,
    native ? buildDirectApiToolLoopGuidance({ messages: [], allowedTools: surface.allowedTools, capabilityEntries: surface.capabilityEntries },
      { exposedRuntimeToolNames: directNames }) : undefined,
    buildGenUiPolicyGuidance({ generativeUiPolicy: assembly?.generativeUiPolicy ?? 'auto',
      hasProjectWorkspace: !!workspacePath, publishUiAdmitted: names.includes('publish_ui') }))
  const parts = assembleRuntimeSystemPromptParts(assembly, {
    'tool-action-surface': toolActionSurface, 'runtime-permissions': options.permissionPrompt,
    'project-memory-guidance': native && workspacePath && !assembly?.secretarySession && !assembly?.extensionAgent
      && readProjectMemoryEnabled(workspacePath, config.projectMemoryPreferences) ? PROJECT_MEMORY_GUIDANCE : undefined,
  }, undefined, modelTuning)
  const envelope = buildChatDispatchSystemPromptEnvelope(parts, { personaSections: assembly?.promptParts.sections, modelTuning,
    modelProfile: defaultModelPromptProfile({ ...route, provider: route.apiProvider }) })
  return { modelTuning, effectivePromptSegments: envelope.effectivePromptSegments, definitions, deferredDefinitions, allowedTools: surface.allowedTools }
}

function draftSelection(raw: unknown): DraftPromptContextRequest {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('draft_prompt_selection_invalid')
  const result: DraftPromptContextRequest = {}
  for (const key of ['workspacePath', 'backendType', 'apiProvider', 'model', 'agentProfileId', 'extensionId', 'slotId', 'sessionProfileId', 'appId'] as const) {
    const value = (raw as Record<string, unknown>)[key]
    if (value == null) continue
    if (typeof value !== 'string') throw new Error('draft_prompt_selection_invalid')
    if (value.trim()) result[key] = value.trim()
  }
  const mode = (raw as Record<string, unknown>).envelopeMode
  if (mode !== undefined) {
    if (!result.extensionId || result.slotId || result.appId || mode !== 'collab' && mode !== 'autonomous' && mode !== 'bare') throw new Error('draft_prompt_selection_invalid')
    result.envelopeMode = mode
  }
  if (Boolean(result.extensionId) !== Boolean(result.slotId || result.appId || result.sessionProfileId || result.envelopeMode)) throw new Error('draft_prompt_slot_selection_incomplete')
  return result
}

export function previewDraftPromptContext(raw?: unknown): Promise<DraftPromptContextPreview> {
  const input = draftSelection(raw)
  return withPromptPreviewConfig(async () => {
    const { assembly, route, workspacePath, inventoryErrors } = await resolveAgentConfigurationRuntimeAssembly(input.agentProfileId, input.workspacePath, input)
    const config = loadConfig()
    const native = route.backendType === 'native_agent'
    const permissionPrompt = native && workspacePath ? previewPermissionPrompt(workspacePath, config) : undefined
    const projected = projectPromptContextDeclarations(route, assembly, workspacePath, config, {
      permissionPrompt,
      terminalShellLanguage: await resolveTerminalModelShellLanguage(native && assembly.permittedTools.some(name => name === 'read' || name === 'file_read')),
    })
    const effectivePromptSegments = [...projected.effectivePromptSegments,
      ...projectExternalPromptSegments(native && assembly.envelopeMode !== 'bare' ? previewDraftHookContext() : [], resolveTextTokenFamily(route.model))]
    const pendingPromptBlockIds = native && assembly.envelopeMode !== 'bare' && !permissionPrompt && !projected.modelTuning.disabledPromptBlockIds.includes('runtime-permissions')
      ? ['runtime-permissions'] : []
    const diagnostics = [
      ...readModelTuning(config.modelTuning).diagnostics.map(issue => ({ source: issue.path, message: issue.message })),
      ...(assembly.promptAssemblySnapshot?.promptModuleReadErrors ?? []).map(issue => ({ source: issue.id, message: issue.message })),
      ...inventoryErrors.map(issue => ({ source: issue.manifestPath, message: issue.message })),
    ]
    if (input.workspacePath && !workspacePath) diagnostics.push({ source: 'workspacePath', message: '所选工作区当前无法读取，已装配个人配置。' })
    return { route, modelTuning: projected.modelTuning, ...(assembly.scene && { scene: assembly.scene }), effectivePromptSegments, pendingPromptBlockIds, diagnostics,
      estimatedSystemPromptTokens: systemPromptTokenTotal(effectivePromptSegments) }
  })
}
