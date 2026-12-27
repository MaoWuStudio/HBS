// SPDX-License-Identifier: MPL-2.0
import { parsePredictionPolicy, predictionChoices, type PredictionPolicy } from './predictionPolicy'
import { generationKinds, parseGenerationChoice, type GenerationKind } from './generationScopes'
import { compileSafeRegex } from '../regex/safeRegex'
import {
  auxiliaryTasks, parseAuxiliarySettings, parseCapabilityBinding, routedCapabilities,
  type AuxiliaryChoice, type AuxiliaryTask, type CapabilityBinding,
} from '../providers/auxiliaryRouting'
import { REGEX_STAGES, REGEX_SCOPE_TIERS, type RegexStage } from '../regex/regexRuleTypes'
import type { RuntimeContextCompactionPolicy, RuntimeContextPolicy, RuntimeContextSourcePolicy } from '../runtime/runtimeContextPolicy'
import { normalizeRuntimeContextCompactionPolicy, RUNTIME_CONTEXT_SOURCE_IDS } from '../runtime/runtimeContextPolicy'
import type { AgentHookDefinition } from '../agents/agentHooks'
import { AGENT_HOOK_EVENTS } from '../agents/agentHooks'
import {
  GENERATIVE_UI_POLICIES,
  IMAGE_GENERATION_EXECUTION_PREFERENCES,
  isRetiredOpenAIImageModel,
  type GenerativeUiPolicy,
  type ImageGenerationExecutionPreference,
} from './modalityRouting'

export const CONFIGURE_AGENT_TOOL_NAME = 'configure_agent'
export const personalChannels = { list: 'commands:personal:list', edit: 'commands:personal:edit' } as const
export const AGENT_MANAGEMENT_CHANGED_CHANNEL = 'agent:configuration:changed'
export const CONFIGURE_AGENT_DESCRIPTION = [
  'command: list/read personal commands; inspect for an example or validate commandJson offline. To create, save the declaration as commandJson. To edit/delete, supply id and expectedRevision from read. Store profile (default) or workspace. Does not run or grant commands.',
  'Manage persona presets, prompt modules, lifecycle hooks, capability routing and context settings.',
  'routing: read generationRoutes or save generation={kind: image|video|audio|model3d, mode: model, channelId, model}. Use mode auto or off without a target, or inherit to restore profile/session defaults. A single generation can instead name its channelId and model in the generation tool.',
  'prediction: read the effective input suggestion policy and editable prompts. Use store workspace for this project, omit store for global. Save a prediction patch, or delete this override. Use expectedRevision from read.',
  'list/read observe a target; save creates a profile/module/hook when id is omitted or patches that item; delete removes it; inspect validates profile prompt assembly or hook configuration.',
  'select applies a profile to scope=session (next turn) or scope=global (new-chat default). promptModuleIds order the prompt chain; disabledPromptModuleIds disable selected modules.',
  'For regex, inspect a sampleFilePath with character offset/length for a privacy-safe skeleton, or test a candidateRule against dryRunFilePath/dryRunText for statistics. Save regexPack, or set id to a pack and save regexRule or a builtinOverride/pluginOverride. Delete by pack id and optional ruleId.',
  'Module store is profile (default) or workspace; read supports offset and expectedRevision pagination. File-backed module bodies stay in their source files.',
  'routing/context require scope (global/profile/session; profile requires id). context=null clears the scope override; null on optional compaction fields restores runtime defaults. Changes apply to future turns/events.',
].join(' ')

export interface AgentProfilePatch {
  name?: string; role?: string; kind?: 'coordinator' | 'implementer' | 'reviewer'; active?: boolean
  channel?: string; model?: string; backendType?: 'native_agent' | 'claude_code' | 'codex' | 'grok_build'; apiProvider?: string | null
  summary?: string; scenario?: string; systemPrompt?: string; reasoningPreference?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  generativeUiPolicy?: GenerativeUiPolicy
  promptModuleIds?: string[]; disabledPromptModuleIds?: string[]
}
export interface PromptModulePatch {
  name?: string; description?: string; enabled?: boolean; content?: string
  tags?: string[]; tokenBudgetHint?: number
}
export type AgentHookPatch = Partial<Omit<AgentHookDefinition, 'id'>>
export interface AgentContextPatch {
  globalTokenBudget?: number
  sources?: Array<Pick<RuntimeContextSourcePolicy, 'id'> & Partial<Omit<RuntimeContextSourcePolicy, 'id'>>>
  compaction?: {
    enabled?: boolean
    summaryModel?: { backendType: string; apiProvider?: string; model: string } | null
    summaryPrompt?: string | null; summaryReasoning?: RuntimeContextCompactionPolicy['summaryReasoning'] | null
  } | null
}
export interface AgentRegexPayload {
  regexPack?: Record<string, unknown>
  regexRule?: Record<string, unknown>
  ruleId?: string
  builtinOverride?: Record<string, unknown>
  pluginOverride?: Record<string, unknown>
  candidateRule?: Record<string, unknown>
  sampleFilePath?: string
  dryRunFilePath?: string
  dryRunText?: string
  stage?: RegexStage
  length?: number
}
export type AgentManagementTarget = 'profile' | 'module' | 'hook' | 'routing' | 'context' | 'regex' | 'prediction' | 'command'
export interface AgentManagementRequest extends AgentRegexPayload {
  regex?: AgentRegexPayload
  target: AgentManagementTarget
  commandJson?: string
  prediction?: PredictionPolicy
  action: 'list' | 'read' | 'save' | 'delete' | 'select' | 'inspect'
  id?: string
  scope?: 'global' | 'profile' | 'session'
  store?: 'profile' | 'workspace'
  offset?: number; expectedRevision?: string
  profile?: AgentProfilePatch; module?: PromptModulePatch; hook?: AgentHookPatch
  execution?: 'auto' | 'provider' | 'host' | 'off'
  imageExecution?: ImageGenerationExecutionPreference
  openaiImageModel?: string
  googleImageModel?: string
  generation?: { kind: GenerationKind } & ({ mode: 'model'; channelId: string; model: string } | { mode: 'auto' | 'off' | 'inherit' })
  auxiliary?: (AuxiliaryChoice & { task: AuxiliaryTask | 'default' }) | (CapabilityBinding & { task: 'capability' })
  context?: AgentContextPatch | null
}
export interface AgentManagementResult {
  status: 'completed' | 'blocked' | 'cancelled' | 'failed' | 'partial' | 'completion_unknown'
  configurationSaved?: boolean; message?: string; id?: string
  effective?: 'next_turn' | 'new_sessions' | 'future_events'
  /** Public Host projection; never contains credential values or execution grants. */
  data?: unknown
}
export interface AgentManagementChanged {
  target: AgentManagementTarget
  session?: { sessionId: string; updatedAt: number; before: Record<string, unknown>; set: Record<string, unknown>; remove: string[] }
}

const str = { type: 'string' } as const
const bool = { type: 'boolean' } as const
const num = { type: 'number' } as const
const int = { type: 'integer' } as const
const nonNegInt = { type: 'integer', minimum: 0 } as const
const strings = { type: 'array', items: str } as const
const choice = <const T extends readonly string[]>(values: T) => ({ type: 'string' as const, enum: values })
const nullable = <T extends object>(value: T) => ({ anyOf: [value, { type: 'null' as const }] })
const object = <const T extends Record<string, object>>(properties: T, required?: string[]) => ({ type: 'object' as const, additionalProperties: false as const, properties, ...(required ? { required } : {}) })
const profileFields = {
  name: str, role: str, kind: choice(['coordinator', 'implementer', 'reviewer']), active: bool, channel: str, model: str,
  backendType: choice(['native_agent', 'claude_code', 'codex', 'grok_build']), apiProvider: nullable(str), summary: str, scenario: str,
  systemPrompt: str, reasoningPreference: choice(['off', 'low', 'mid', 'high', 'xhigh', 'max']),
  generativeUiPolicy: choice(GENERATIVE_UI_POLICIES), promptModuleIds: strings, disabledPromptModuleIds: strings,
}
const moduleFields = {
  name: str, description: str, enabled: bool, content: str, tags: strings, tokenBudgetHint: nonNegInt,
}
const hookFields = { name: str, event: choice(AGENT_HOOK_EVENTS.filter(event => event !== 'PermissionRequest')), command: str, commandWindows: str, matcher: str, enabled: bool, timeoutSeconds: num }
const contextFields = {
  globalTokenBudget: { type: 'integer' as const, minimum: 1000 },
  sources: { type: 'array', items: object({ id: choice(RUNTIME_CONTEXT_SOURCE_IDS), enabled: bool, priority: { type: 'integer' as const, minimum: 1, maximum: 999 }, tokenBudget: nonNegInt, reason: str }, ['id']) },
  compaction: nullable(object({ enabled: bool,
    summaryModel: nullable(object({ backendType: str, apiProvider: str, model: str }, ['backendType', 'model'])),
    summaryPrompt: nullable(str), summaryReasoning: nullable(choice(['inherit', 'default', 'off', 'low', 'mid', 'high', 'xhigh', 'max'])),
  })),
}
const profileSchemaFields = {
  name: nullable(str), role: nullable(str), kind: nullable(choice(['coordinator', 'implementer', 'reviewer'])), active: nullable(bool), channel: nullable(str), model: nullable(str),
  backendType: nullable(choice(['native_agent', 'claude_code', 'codex', 'grok_build'])), apiProvider: nullable(str), summary: nullable(str), scenario: nullable(str),
  systemPrompt: nullable(str), reasoningPreference: nullable(choice(['off', 'low', 'mid', 'high', 'xhigh', 'max'])),
  generativeUiPolicy: nullable(choice(GENERATIVE_UI_POLICIES)), promptModuleIds: nullable(strings), disabledPromptModuleIds: nullable(strings),
}
const moduleSchemaFields = {
  name: nullable(str), description: nullable(str), enabled: nullable(bool), content: nullable(str), tags: nullable(strings), tokenBudgetHint: nullable(nonNegInt),
}
const hookSchemaFields = {
  name: nullable(str), event: nullable(choice(AGENT_HOOK_EVENTS.filter(event => event !== 'PermissionRequest'))),
  command: nullable(str), commandWindows: nullable(str), matcher: nullable(str), enabled: nullable(bool), timeoutSeconds: nullable(num),
}
const contextSchemaFields = {
  globalTokenBudget: nullable({ type: 'integer' as const, minimum: 1000 }),
  sources: nullable({ type: 'array', items: object({ id: choice(RUNTIME_CONTEXT_SOURCE_IDS), enabled: nullable(bool), priority: nullable({ type: 'integer' as const, minimum: 1, maximum: 999 }), tokenBudget: nullable(nonNegInt), reason: nullable(str) }, ['id']) }),
  compaction: nullable(object({ enabled: bool,
    summaryModel: nullable(object({ backendType: str, apiProvider: nullable(str), model: str }, ['backendType', 'model'])),
    summaryPrompt: nullable(str), summaryReasoning: nullable(choice(['inherit', 'default', 'off', 'low', 'mid', 'high', 'xhigh', 'max'])),
  })),
}
const regexScope = object({ tier: choice(REGEX_SCOPE_TIERS), sceneMatchers: strings, workspacePaths: strings,
  fileGlobs: strings, modelMatchers: strings, minDepth: nonNegInt, maxDepth: nonNegInt })
const regexRule = object({ id: str, name: str, description: str, enabled: bool, matchMode: choice(['regex', 'dictionary']),
  pattern: str, flags: str, dictionary: strings, stages: { type: 'array', items: choice(REGEX_STAGES) },
  skipCodeBlocks: bool, scope: regexScope, action: object({ type: choice(['replace', 'vault', 'hook']), replacement: str,
    category: str, remoteOnly: bool, effect: choice(['block', 'inject_context']), reason: str, additionalContext: str }) })
const regexOverride = object({ enabled: bool, enabledRuleIds: strings, disabledRuleIds: strings, scope: nullable(regexScope) })
const regexFields = { regexPack: nullable(object({ id: str, name: str, description: str, enabled: bool, scope: regexScope,
  rules: { type: 'array', items: regexRule } })), regexRule: nullable(regexRule), ruleId: nullable(str),
  builtinOverride: nullable(regexOverride), pluginOverride: nullable(regexOverride), candidateRule: nullable(regexRule),
  stage: nullable(choice(REGEX_STAGES)), sampleFilePath: nullable(str), dryRunFilePath: nullable(str), dryRunText: nullable(str),
  length: nullable({ type: 'integer', minimum: 1 }) }

export function agentManagementToolParameters() {
  return object({ target: choice(['profile', 'module', 'hook', 'routing', 'context', 'regex', 'prediction', 'command']), action: choice(['list', 'read', 'save', 'delete', 'select', 'inspect']),
    commandJson: nullable(str),
    prediction: nullable(object({ direction: choice(predictionChoices.direction), contextMode: choice(predictionChoices.contextMode),
      resources: choice(predictionChoices.resources), profileScope: choice(predictionChoices.profileScope), route: choice(predictionChoices.route),
      reasoning: choice(predictionChoices.reasoning), learningEnabled: bool, localOnly: bool, chatEnabled: bool, pluginEnabled: bool, count: int, inputBudget: int,
      guidance: str, prompts: object({ next_turn: str, completion: str, thinking: str, multiple: str, profile: str }) })),
    id: nullable(str), scope: nullable(choice(['global', 'profile', 'session'])), store: nullable(choice(['profile', 'workspace'])), offset: nullable({ type: 'integer', minimum: 0 }), expectedRevision: nullable(str),
    profile: nullable(object(profileSchemaFields)), module: nullable(object(moduleSchemaFields)), hook: nullable(object(hookSchemaFields)),
    execution: nullable(choice(['auto', 'provider', 'host', 'off'])),
    imageExecution: nullable(choice(IMAGE_GENERATION_EXECUTION_PREFERENCES)),
    openaiImageModel: nullable(str),
    googleImageModel: nullable(str),
    generation: nullable(object({ kind: choice(generationKinds), mode: choice(['model', 'auto', 'off', 'inherit']),
      channelId: nullable(str), model: nullable(str) }, ['kind', 'mode'])),
    auxiliary: nullable(object({
      task: choice(['default', ...auxiliaryTasks, 'capability']), mode: choice(['original', 'inherit', 'model', 'group', 'off', 'session', 'tier']), tier: nullable(choice(['fast', 'balanced', 'deep'])),
      capability: nullable(choice(routedCapabilities)), installationId: nullable(str), taskId: nullable(str), purposeId: nullable(str),
      target: nullable(object({ provider: str, modelId: str }, ['provider', 'modelId'])),
      groupId: nullable(str), localOnly: nullable(bool), thinkingTier: nullable(str),
    }, ['task', 'mode'])),
    context: nullable(object(contextSchemaFields)), regex: nullable(object(regexFields)), ...regexFields,
  }, ['target', 'action'])
}
function record(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function keys(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('agent_management_arguments_invalid')
}
function stripNullOptionalKeys(value: Record<string, unknown>, preserveNullKeys: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (entry === null && !preserveNullKeys.has(key)) continue
    cleaned[key] = entry
  }
  return cleaned
}
function scalarFields(value: Record<string, unknown>, fields: Record<string, unknown>) {
  keys(value, Object.keys(fields))
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    const schema = fields[key] as { type?: string; enum?: string[]; anyOf?: unknown[]; minimum?: number; maximum?: number }
    if (schema.anyOf && key === 'apiProvider') { if (entry !== null && typeof entry !== 'string') throw new Error('agent_management_value_invalid'); continue }
    if (schema.type === 'array') { if (!Array.isArray(entry) || entry.some(item => typeof item !== 'string' || !item.trim()) || new Set(entry).size !== entry.length) throw new Error('agent_management_list_invalid') }
    else if (
      (schema.type === 'integer'
        ? typeof entry !== 'number' || !Number.isSafeInteger(entry)
        : typeof entry !== schema.type || (schema.type === 'number' && !Number.isFinite(entry)))
      || (schema.minimum !== undefined && Number(entry) < schema.minimum)
      || (schema.maximum !== undefined && Number(entry) > schema.maximum)
      || (schema.enum && !schema.enum.includes(String(entry)))
    ) throw new Error('agent_management_value_invalid')
  }
}
export function parseAgentManagementRequest(rawInput: unknown): AgentManagementRequest {
  keys(rawInput, ['commandJson', 'target', 'prediction', 'action', 'id', 'scope', 'store', 'offset', 'expectedRevision', 'profile', 'module', 'hook', 'execution', 'imageExecution', 'openaiImageModel', 'googleImageModel', 'generation', 'auxiliary', 'context', 'regex', ...Object.keys(regexFields)])
  const target = rawInput.target, action = rawInput.action
  if (!['profile', 'module', 'hook', 'routing', 'context', 'regex', 'prediction', 'command'].includes(String(target)) || !['list', 'read', 'save', 'delete', 'select', 'inspect'].includes(String(action))) throw new Error('agent_management_target_invalid')
  const value = stripNullOptionalKeys(rawInput, new Set(target === 'context' && action === 'save' ? ['target', 'action', 'context'] : ['target', 'action']))
  if (target === 'command') {
    keys(value, ['target', 'action', 'store', 'id', 'expectedRevision', 'commandJson'])
    if (typeof action !== 'string' || !['list', 'read', 'inspect', 'save', 'delete'].includes(action)
      || (value.store !== undefined && value.store !== 'profile' && value.store !== 'workspace')
      || (value.expectedRevision !== undefined && typeof value.expectedRevision !== 'string')
      || (value.id !== undefined && typeof value.id !== 'string') || (['delete', 'read'].includes(action) && !value.id)
      || (value.commandJson !== undefined && (typeof value.commandJson !== 'string' || !['save', 'inspect'].includes(action)))
      || (action === 'save' && !value.commandJson)) throw new Error('agent_management_arguments_invalid')
    return value as unknown as AgentManagementRequest
  }
  if (target === 'prediction') {
    if (!['read', 'save', 'delete'].includes(String(action))) throw new Error('agent_management_action_invalid')
    keys(value, ['target', 'action', 'store', 'expectedRevision', ...(action === 'save' ? ['prediction'] : [])])
    if (value.store !== undefined && value.store !== 'workspace' || value.expectedRevision !== undefined && typeof value.expectedRevision !== 'string') throw new Error('agent_management_arguments_invalid')
    if (action === 'save') {
      if (!record(value.prediction)) throw new Error('prediction_policy_invalid')
      const patch = stripNullOptionalKeys(value.prediction)
      if (record(patch.prompts)) patch.prompts = stripNullOptionalKeys(patch.prompts)
      value.prediction = parsePredictionPolicy(patch)
    }
    return value as unknown as AgentManagementRequest
  }
  if (target === 'regex' && value.regex !== undefined) {
    keys(value.regex, Object.keys(regexFields))
    const nested = stripNullOptionalKeys(value.regex)
    delete value.regex
    for (const [key, entry] of Object.entries(nested)) {
      if (key in value) throw new Error('agent_management_arguments_invalid')
      value[key] = entry
    }
  }
  const common = ['target', 'action', 'id']
  const allowed = target === 'regex' ? [...common, ...(action === 'inspect' ? ['stage', 'sampleFilePath', 'offset', 'length', 'dryRunFilePath', 'dryRunText', 'candidateRule']
    : action === 'save' ? ['regexPack', 'regexRule', 'builtinOverride', 'pluginOverride'] : action === 'delete' ? ['ruleId'] : [])]
    : target === 'profile' ? [...common, ...(action === 'save' ? ['profile'] : []), ...(action === 'select' ? ['scope'] : [])]
    : target === 'module' ? [...common, 'store', ...(action === 'read' ? ['offset', 'expectedRevision'] : []), ...(action === 'save' ? ['module'] : [])]
      : target === 'hook' ? [...common, ...(action === 'save' ? ['hook'] : [])]
        : [...common, 'scope', ...(action === 'save' ? (target === 'routing' ? ['execution', 'imageExecution', 'openaiImageModel', 'googleImageModel', 'generation', 'auxiliary'] : ['context']) : [])]
  keys(value, allowed)
  if (value.id !== undefined && (typeof value.id !== 'string' || !value.id.trim() || /[\0\r\n]/.test(value.id))) throw new Error('agent_management_id_invalid')
  if (value.store !== undefined && value.store !== 'profile' && value.store !== 'workspace') throw new Error('agent_management_store_invalid')
  if (['routing', 'context'].includes(String(target)) || action === 'select') {
    if (!['global', 'profile', 'session'].includes(String(value.scope)) || action === 'select' && value.scope === 'profile') throw new Error('agent_management_scope_required')
    if (value.scope === 'profile' && !value.id) throw new Error('agent_management_id_required')
    if (action !== 'select' && value.scope !== 'profile' && value.id !== undefined) throw new Error('agent_management_arguments_invalid')
  }
  const actions = target === 'profile' ? ['list', 'read', 'save', 'delete', 'select', 'inspect'] : target === 'module' ? ['list', 'read', 'save', 'delete'] : target === 'hook' || target === 'regex' ? ['list', 'read', 'save', 'delete', 'inspect'] : ['read', 'save']
  if (!actions.includes(String(action))) throw new Error('agent_management_action_invalid')
  if (['profile', 'module', 'hook'].includes(String(target)) && !['list', 'save'].includes(String(action)) && !value.id) throw new Error('agent_management_id_required')
  if (action === 'list' && value.id !== undefined) throw new Error('agent_management_arguments_invalid')
  if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || Number(value.offset) < 0) || value.expectedRevision !== undefined && typeof value.expectedRevision !== 'string') throw new Error('agent_management_page_invalid')
  if (target === 'regex') {
    if (['read', 'delete'].includes(String(action)) && !value.id) throw new Error('agent_management_id_required')
    for (const key of ['ruleId', 'sampleFilePath', 'dryRunFilePath', 'dryRunText']) {
      if (value[key] !== undefined && typeof value[key] !== 'string') throw new Error('agent_regex_text_invalid')
    }
    for (const key of ['regexRule', 'regexPack', 'candidateRule', 'builtinOverride', 'pluginOverride']) {
      if (value[key] !== undefined && !record(value[key])) throw new Error('agent_regex_object_invalid')
    }
    if (value.length !== undefined && (!Number.isSafeInteger(value.length) || Number(value.length) <= 0)) throw new Error('agent_management_page_invalid')
    if (value.stage !== undefined && !REGEX_STAGES.some(stage => stage === value.stage)) throw new Error('agent_regex_stage_invalid')
    if (action === 'save' && [value.regexPack, value.regexRule, value.builtinOverride, value.pluginOverride].filter(Boolean).length !== 1) throw new Error('agent_regex_patch_required')
    if (action === 'inspect' && [value.sampleFilePath, value.dryRunFilePath, value.dryRunText].filter(item => item !== undefined).length !== 1) throw new Error('agent_regex_sample_required')
  }
  if (action === 'save' && ['profile', 'module', 'hook'].includes(String(target))) {
    const rawPatch = value[String(target)]; keys(rawPatch, Object.keys(target === 'profile' ? profileFields : target === 'module' ? moduleFields : hookFields))
    const patch = stripNullOptionalKeys(rawPatch, new Set(target === 'profile' ? ['apiProvider'] : []))
    value[String(target)] = patch
    scalarFields(patch, target === 'profile' ? profileFields : target === 'module' ? moduleFields : hookFields)
    const definedKeys = Object.keys(patch).filter(key => patch[key] !== undefined)
    if (!definedKeys.length || patch.name !== undefined && !String(patch.name).trim()) throw new Error('agent_management_patch_empty')
    if (!value.id && (typeof patch.name !== 'string' || target === 'module' && typeof patch.content !== 'string' || target === 'hook' && (typeof patch.command !== 'string' || typeof patch.event !== 'string'))) throw new Error('agent_management_create_fields_required')
    if (target === 'hook') {
      if (patch.command !== undefined && !String(patch.command).trim() || patch.timeoutSeconds !== undefined && Number(patch.timeoutSeconds) <= 0) throw new Error('agent_hook_invalid')
      if (typeof patch.matcher === 'string' && patch.matcher) {
        const compiled = compileSafeRegex(patch.matcher, { forceFlags: 'u', parseSlashLiteral: false, allowLegacyEscapeFallback: false })
        if (!compiled.ok) throw new SyntaxError(compiled.message)
      }
      if (patch.event !== undefined && !hookFields.event.enum.some(event => event === patch.event)) throw new Error('agent_hook_event_unsupported')
    }
  }
  if (target === 'routing' && action === 'save') {
    const hasSearch = value.execution !== undefined
    const hasImage = value.imageExecution !== undefined
    const hasOpenAiModel = value.openaiImageModel !== undefined
    const hasGoogleModel = value.googleImageModel !== undefined
    if (value.generation !== undefined) {
      if (hasSearch || hasImage || hasOpenAiModel || hasGoogleModel || value.auxiliary !== undefined) throw new Error('generation_route_conflict')
      keys(value.generation, ['kind', 'mode', 'channelId', 'model'])
      const { kind, mode, ...fields } = stripNullOptionalKeys(value.generation)
      const media = generationKinds.find(key => key === kind)
      if (!media || typeof mode !== 'string' || mode !== 'model' && Object.keys(fields).length ||
        mode === 'inherit' && value.scope === 'global') throw new Error('generation_route_invalid')
      if (mode !== 'inherit') parseGenerationChoice(media, mode === 'model' ? fields : mode)
      value.generation = { kind, mode, ...fields }
    } else if (value.auxiliary !== undefined) {
      if (value.scope !== 'global' || hasSearch || hasImage || hasOpenAiModel || hasGoogleModel) throw new Error('agent_auxiliary_scope_invalid')
      keys(value.auxiliary, ['task', 'mode', 'target', 'groupId', 'localOnly', 'thinkingTier', 'tier', 'capability', 'installationId', 'taskId', 'purposeId'])
      const { task, ...binding } = stripNullOptionalKeys(value.auxiliary)
      if (binding.target !== undefined) keys(binding.target, ['provider', 'modelId'])
      if (task === 'capability') value.auxiliary = { task, ...parseCapabilityBinding(binding) }
      else {
        if (typeof task !== 'string' || !['default', ...auxiliaryTasks].includes(task)
          || binding.tier || binding.capability || binding.installationId || binding.taskId || binding.purposeId) throw new Error('invalid_auxiliary_task')
        const settings = parseAuxiliarySettings({ groups: [], default: task === 'default' ? binding : undefined,
          tasks: { [task]: binding } })
        value.auxiliary = { task, ...(task === 'default' ? settings.default : settings.tasks[task as AuxiliaryTask]) }
      }
    } else if (!hasSearch && !hasImage && !hasOpenAiModel && !hasGoogleModel) {
      throw new Error('agent_routing_execution_required')
    }
    if (hasSearch && !['auto', 'provider', 'host', 'off'].includes(String(value.execution))) {
      throw new Error('agent_routing_execution_required')
    }
    if (hasImage && !(IMAGE_GENERATION_EXECUTION_PREFERENCES as readonly string[]).includes(String(value.imageExecution))) {
      throw new Error('agent_routing_image_execution_invalid')
    }
    if ((hasOpenAiModel || hasGoogleModel) && value.scope !== 'global') {
      throw new Error('agent_routing_model_global_scope_only')
    }
    if (hasOpenAiModel && (typeof value.openaiImageModel !== 'string' || !value.openaiImageModel.trim() || /[\0\r\n]/.test(value.openaiImageModel) || isRetiredOpenAIImageModel(value.openaiImageModel))) {
      throw new Error('agent_routing_openai_image_model_invalid')
    }
    if (hasGoogleModel && (typeof value.googleImageModel !== 'string' || !value.googleImageModel.trim() || /[\0\r\n]/.test(value.googleImageModel))) {
      throw new Error('agent_routing_google_image_model_invalid')
    }
  }
  if (target === 'context' && action === 'save') {
    if (value.context === undefined) throw new Error('agent_context_patch_required')
    if (value.context !== null) {
      keys(value.context, Object.keys(contextFields))
      const patch = stripNullOptionalKeys(value.context, new Set(['compaction']))
      value.context = patch
      if (patch.globalTokenBudget !== undefined && (!Number.isSafeInteger(patch.globalTokenBudget) || Number(patch.globalTokenBudget) < 1000)) throw new Error('agent_context_budget_invalid')
      if (patch.sources !== undefined) {
        if (!Array.isArray(patch.sources)) throw new Error('agent_context_sources_invalid')
        const ids = new Set<string>()
        const normalizedSources: Record<string, unknown>[] = []
        for (const rawSource of patch.sources) {
          keys(rawSource, ['id', 'enabled', 'priority', 'tokenBudget', 'reason'])
          const source = stripNullOptionalKeys(rawSource, new Set(['id']))
          if (!RUNTIME_CONTEXT_SOURCE_IDS.includes(source.id as typeof RUNTIME_CONTEXT_SOURCE_IDS[number]) || ids.has(String(source.id))) throw new Error('agent_context_sources_invalid')
          ids.add(String(source.id)); scalarFields(source, { id: str, enabled: bool, priority: int, tokenBudget: int, reason: str })
          if (source.priority !== undefined && (!Number.isInteger(source.priority) || Number(source.priority) < 1 || Number(source.priority) > 999) || source.tokenBudget !== undefined && (!Number.isSafeInteger(source.tokenBudget) || Number(source.tokenBudget) < 0)) throw new Error('agent_context_source_budget_invalid')
          normalizedSources.push(source)
        }
        patch.sources = normalizedSources
      }
      if (patch.compaction !== undefined && patch.compaction !== null) {
        keys(patch.compaction, ['enabled', 'summaryModel', 'summaryPrompt', 'summaryReasoning'])
        let compaction: Record<string, unknown> = patch.compaction
        if (compaction.enabled === null) throw new Error('agent_context_compaction_invalid')
        if (compaction.summaryModel !== undefined && compaction.summaryModel !== null) {
          keys(compaction.summaryModel, ['backendType', 'apiProvider', 'model'])
          compaction = {
            ...compaction,
            summaryModel: stripNullOptionalKeys(compaction.summaryModel, new Set(['backendType', 'model'])),
          }
          patch.compaction = compaction
        }
        normalizeRuntimeContextCompactionPolicy(Object.fromEntries(Object.entries(compaction).filter(([, item]) => item !== null && item !== undefined)))
      }
    }
  }
  return value as unknown as AgentManagementRequest
}

/** Patch understood fields while retaining future compaction fields and explicit source choices. */
export function patchAgentContext(current: RuntimeContextPolicy, patch: AgentContextPatch): RuntimeContextPolicy {
  const next = { ...current, ...(patch.globalTokenBudget === undefined ? {} : { globalTokenBudget: patch.globalTokenBudget }),
    sources: current.sources.map(source => {
      const sourcePatch = patch.sources?.find(item => item.id === source.id)
      if (!sourcePatch) return { ...source }
      const definedSourcePatch = Object.fromEntries(Object.entries(sourcePatch).filter(([, entry]) => entry !== undefined))
      return { ...source, ...definedSourcePatch }
    }),
  }
  if (patch.compaction === null) delete next.compaction
  else if (patch.compaction) {
    const compaction: Record<string, unknown> = { enabled: true, ...current.compaction }
    for (const [key, value] of Object.entries(patch.compaction)) {
      if (value === undefined) continue
      if (value === null) delete compaction[key]
      else compaction[key] = value
    }
    next.compaction = normalizeRuntimeContextCompactionPolicy(compaction)
  }
  return next
}
