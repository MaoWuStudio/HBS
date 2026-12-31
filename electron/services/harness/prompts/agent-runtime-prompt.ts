// SPDX-License-Identifier: MPL-2.0
import { isRuntimeContextSourceActive } from '@shared/runtime/runtimeContextPolicy'
import { isSessionToolSelected } from '@shared/tools/toolConfiguration'
import { sceneAllowsBuiltin } from '@shared/workspace/workspaceCollections'
import { isSkillCatalogDeferred } from '../../assets/skill-discovery'
import type { SessionRuntimeAssemblyResult } from '../agents/agent-runtime-assembly'
import { ABOUT_YOU_SETTINGS_POLICY, UPDATE_SETTINGS_TOOL_NAME } from '@shared/settings/settingsOperations'
import { buildChatDispatchSystemPromptParts, type ChatDispatchSystemPromptParts } from './chat-dispatch-system-prompt-inventory'
import { toolPolicyAllows } from '../tool-bindings/programmatic-catalog'
import { RUNTIME_CONTEXT_HYDRATION_AUTHORITY_INSTRUCTION } from '../context/runtime-context-hydration'
import { buildNarrationGuidance, buildAgentPresetSystemPrompt } from './runtime-instruction-guidance'

type PromptAssembly = (Pick<SessionRuntimeAssemblyResult, 'promptParts' | 'runtimeContextPolicy' | 'modelTuning' | 'envelopeMode' | 'capabilityPolicy'>
  & Partial<Pick<SessionRuntimeAssemblyResult, 'secretarySession' | 'extensionAgent' | 'builtinTools' | 'toolPreferences' | 'route' | 'liveLeanDisclosure'>>) | null | undefined

function shouldIncludeAboutYouSettingsPolicy(assembly: PromptAssembly, childTask = false): boolean {
  if (childTask || assembly?.secretarySession || assembly?.extensionAgent || assembly?.liveLeanDisclosure) return false
  if (!isRuntimeContextSourceActive(assembly?.runtimeContextPolicy, 'tools')) return false
  if (!sceneAllowsBuiltin(assembly?.builtinTools, UPDATE_SETTINGS_TOOL_NAME)) return false
  const catalogAllowed = sceneAllowsBuiltin(assembly?.builtinTools, 'access_tool_catalog')
    && toolPolicyAllows(assembly?.capabilityPolicy, 'access_tool_catalog')
  if (!toolPolicyAllows(assembly?.capabilityPolicy, UPDATE_SETTINGS_TOOL_NAME, catalogAllowed)) return false
  return isSessionToolSelected(UPDATE_SETTINGS_TOOL_NAME, assembly?.toolPreferences, {
    provider: assembly?.route?.apiProvider ?? '',
    model: assembly?.route?.model ?? undefined,
  })
}

export function assembleRuntimeSystemPromptParts(
  assembly: PromptAssembly,
  current: ChatDispatchSystemPromptParts,
  narration = buildNarrationGuidance,
  modelTuning = assembly?.modelTuning,
  options?: { childTask?: boolean },
): ChatDispatchSystemPromptParts {
  const effective = resolveEffectiveAgentRuntimePrompt(assembly)
  if (assembly?.envelopeMode === 'bare') return buildChatDispatchSystemPromptParts({
    'agent-preset': effective.persona, 'skills-catalog': effective.skills.content,
  }, modelTuning?.disabledPromptBlockIds)
  return buildChatDispatchSystemPromptParts({
    'agent-preset': effective.persona,
    'skills-catalog': effective.skills.content,
    'model-tuning': modelTuning?.content,
    'narration-guidance': [
      narration(),
      shouldIncludeAboutYouSettingsPolicy(assembly, options?.childTask) && ABOUT_YOU_SETTINGS_POLICY,
    ].filter(Boolean).join('\n\n'),
    'context-scope': RUNTIME_CONTEXT_HYDRATION_AUTHORITY_INSTRUCTION,
    ...current,
    ...(assembly?.envelopeMode === 'autonomous' && { 'narration-guidance': undefined }),
  }, modelTuning?.disabledPromptBlockIds)
}

export function shouldDeclareSkillsListDirectly(assembly: PromptAssembly): boolean {
  return !isRuntimeContextSourceActive(assembly?.runtimeContextPolicy, 'skills') || isSkillCatalogDeferred(assembly?.promptParts.skills)
    || Object.values(assembly?.capabilityPolicy?.skills ?? {}).includes('lookup')
}

/** Select the same automatic prompt content for dispatch, configuration preview and current ledger estimates. */
export function resolveEffectiveAgentRuntimePrompt(
  assembly: PromptAssembly,
) {
  const personaBody = assembly && isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'agent-preset')
    ? assembly.promptParts.persona : ''
  const browserStatus = assembly && !assembly.modelTuning?.disabledPromptBlockIds.includes('browser-status') && isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'tools')
    ? assembly.promptParts.browserStatus : ''
  const skills = assembly && isRuntimeContextSourceActive(assembly.runtimeContextPolicy, 'skills')
    ? assembly.promptParts.skills : { content: '', skillCount: 0 }
  return {
    persona: buildAgentPresetSystemPrompt(personaBody, assembly?.envelopeMode) ?? '',
    browserStatus,
    skills,
    // Preserve the ledger's existing unwrapped append estimate scope.
    append: [personaBody, skills.content, browserStatus].filter(Boolean).join('\n\n'),
  }
}
