// SPDX-License-Identifier: MPL-2.0
import type { AssetReference } from '../assets/assetContracts'
import { isExecutionBackend, type ExecutionBackendType } from '../providers/executionRoute'
import { COMPUTER_USE_TOOL_NAMES } from '../computer-use/computerUseTools'
import { getCanonicalToolRegistryEntry, RUNTIME_DEFAULT_TOOL_NAMES } from '../tools/canonicalToolRegistry'
import {
  createDefaultRuntimeContextPolicy,
  normalizeRuntimeContextPolicy,
  type RuntimeContextPolicy,
} from '../runtime/runtimeContextPolicy'

export const agentToolList = [
  '文件操作',
  '场景工具',
  '状态管理',
] as const

export type AgentToolName = typeof agentToolList[number]
export type AgentProfileKind = 'coordinator' | 'implementer' | 'reviewer'
export type AgentBackendType = ExecutionBackendType
export type AgentReasoningPreference = 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'

export interface PersonaSamplingParameters {
  temperature?: number
  topP?: number
  topK?: number
  frequencyPenalty?: number
  presencePenalty?: number
  maxOutputTokens?: number
}

export const PERSONA_SAMPLING_PARAMETER_KEYS = ['temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'maxOutputTokens'] as const satisfies readonly (keyof PersonaSamplingParameters)[]

export function normalizePersonaSamplingParameters(input: unknown): PersonaSamplingParameters | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }
  const raw = input as Record<string, unknown>
  const normalized: PersonaSamplingParameters = {}

  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature)) {
    normalized.temperature = Math.round(Math.min(2, Math.max(0, raw.temperature)) * 10000) / 10000
  }
  if (typeof raw.topP === 'number' && Number.isFinite(raw.topP)) {
    normalized.topP = Math.round(Math.min(1, Math.max(0, raw.topP)) * 10000) / 10000
  }
  if (typeof raw.topK === 'number' && Number.isFinite(raw.topK) && raw.topK >= 1) {
    normalized.topK = Math.min(1000, Math.max(1, Math.round(raw.topK)))
  }
  if (typeof raw.frequencyPenalty === 'number' && Number.isFinite(raw.frequencyPenalty)) {
    normalized.frequencyPenalty = Math.round(Math.min(2, Math.max(-2, raw.frequencyPenalty)) * 10000) / 10000
  }
  if (typeof raw.presencePenalty === 'number' && Number.isFinite(raw.presencePenalty)) {
    normalized.presencePenalty = Math.round(Math.min(2, Math.max(-2, raw.presencePenalty)) * 10000) / 10000
  }
  if (typeof raw.maxOutputTokens === 'number' && Number.isFinite(raw.maxOutputTokens) && raw.maxOutputTokens >= 1) {
    normalized.maxOutputTokens = Math.max(1, Math.round(raw.maxOutputTokens))
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

export interface AgentToolCapabilityGroup {
  name: AgentToolName
  capabilities: string[]
}

export interface AgentProfile {
  id: string
  name: string
  role: string
  kind: AgentProfileKind
  active: boolean
  defaultForChat?: boolean
  channel: string
  model: string
  backendType?: AgentBackendType
  apiProvider?: string | null
  summary?: string
  scenario?: string
  systemPrompt: string
  reasoningPreference?: AgentReasoningPreference
  samplingParameters?: PersonaSamplingParameters
  /** Creation-time search default. Unknown future values are retained and resolved separately. */
  webSearchExecution?: unknown
  /** Creation-time image generation default. Unknown future values are retained and resolved separately. */
  imageGenerationExecution?: unknown
  /** Absent retains legacy settings, null explicitly follows the current channel defaults. */
  imageGenerationParameters?: unknown
  videoGenerationParameters?: unknown
  imageGenerationRoute?: unknown
  videoGenerationRoute?: unknown
  model3dGenerationRoute?: unknown
  audioGenerationRoute?: unknown
  /** Creation-time speech-to-text default. Unknown future values are retained and resolved separately. */
  speechToTextExecution?: unknown
  /** Creation-time text-to-speech default. Unknown future values are retained and resolved separately. */
  textToSpeechExecution?: unknown
  /** Creation-time full-duplex Live voice default. Unknown future values are retained and resolved separately. */
  liveVoiceExecution?: unknown
  /** Creation-time in-session generative UI policy ('auto' | 'on_demand' | 'off'). Unknown future values are retained and resolved separately. */
  generativeUiPolicy?: unknown
  promptModuleRefs?: AssetReference[]
  disabledPromptModuleRefs?: AssetReference[]
  /** Per-module user choices retained even when a stock preset and a scene choose different defaults. */
  promptModuleOverrides?: Record<string, boolean>
  tools: Record<string, boolean>
  toolPresetRefs?: AssetReference[]
  skillRefs?: AssetReference[]
  mcpRefs?: AssetReference[]
  /** Installed browser control supplies its headless service unless explicitly disabled. */
  headlessBrowserEnabled?: boolean
  knowledgeRefs?: AssetReference[]
  /** null explicitly inherits the Host context policy. Omitted legacy values retain their defaults. */
  runtimeContextPolicy?: RuntimeContextPolicy | null
}

const AGENT_TOOL_CAPABILITY_MAP: Record<AgentToolName, string[]> = {
  文件操作: [
    'ask_user_question',
    'glob_files',
    'search_files',
    'list_files',
    'file_read',
    'view_image',
    'media_read',
    'extract_keyframes',
    'deliver_artifact',
    'generate_image',
    'generate_video',
    'generate_audio',
    'generate_3d',
    'transcribe_media',
    'web_fetch',
    'web_search',
    'file_write',
    'file_edit',
    'file_move',
    'file_delete',
    'create_destructive_action_candidate',
    'run_command',
    'task_output',
  ],
  场景工具: [
    'live_watch',
    'runtime.list_domains',
    'runtime.get_status',
  ],
  状态管理: [
    'todo_write',
  ],
}

export function getAgentToolCapabilityGroups(): AgentToolCapabilityGroup[] {
  return agentToolList.map((name) => ({
    name,
    capabilities: [...AGENT_TOOL_CAPABILITY_MAP[name]],
  }))
}

function defaultRole(kind: AgentProfileKind) {
  switch (kind) {
    case 'coordinator':
      return '通用协作'
    case 'reviewer':
      return '审查检查'
    default:
      return '执行者'
  }
}

function defaultName(kind: AgentProfileKind) {
  switch (kind) {
    case 'coordinator':
      return '基础协作'
    case 'reviewer':
      return '审查'
    default:
      return '执行者'
  }
}

function defaultChannel(kind: AgentProfileKind) {
  switch (kind) {
    case 'coordinator':
      return 'general'
    case 'reviewer':
      return 'review'
    default:
      return 'dev'
  }
}

function normalizeSystemPrompt(input: unknown, fallback: string): string {
  if (typeof input !== 'string') {
    return fallback
  }

  return input
}

function cloneAssetReferences(refs: AssetReference[] | undefined): AssetReference[] | undefined {
  return refs ? refs.map((ref) => ({ ...ref })) : undefined
}

function defaultToolPresetRefs(profileId: string): AssetReference[] {
  if (profileId === 'master' || profileId === 'coder' || profileId === 'reviewer') {
    return [{ kind: 'tool-preset', id: 'safe-readonly' }]
  }
  return []
}

function defaultSkillRefs(kind: AgentProfileKind, profileId: string): AssetReference[] {
  if (kind !== 'reviewer' && (profileId === 'master' || profileId === 'coder')) {
    return [{ kind: 'skill', id: 'repo-onboarding' }]
  }
  return []
}

function defaultMcpRefs(profileId: string): AssetReference[] {
  if (profileId === 'master' || profileId === 'coder') {
    return [{ kind: 'mcp-server', id: 'workspace-docs-browser' }]
  }
  return []
}

const DEFAULT_PROFILE_IDS = new Set(['master', 'coder', 'reviewer'])
const BASELINE_POLICY_PROMPT_MODULE_REFS: AssetReference[] = []

function appendMissingPromptModuleRefs(
  refs: AssetReference[],
  additions: AssetReference[] = BASELINE_POLICY_PROMPT_MODULE_REFS,
): AssetReference[] {
  const seen = new Set(refs.map((ref) => ref.id))
  const next = [...refs]
  for (const ref of additions) {
    if (seen.has(ref.id)) {
      continue
    }
    seen.add(ref.id)
    next.push({ ...ref })
  }
  return next
}

function defaultPromptModuleRefs(kind: AgentProfileKind): AssetReference[] {
  return appendMissingPromptModuleRefs([
    { kind: 'prompt-module', id: 'identity-core' },
    { kind: 'prompt-module', id: 'pragmatic-style' },
    ...(kind === 'reviewer' ? [{ kind: 'prompt-module' as const, id: 'review-style' }] : []),
    { kind: 'prompt-module', id: 'safe-runtime-boundary' },
    { kind: 'prompt-module', id: 'output-contract' },
  ])
}

function defaultKnowledgeRefs(profileId: string): AssetReference[] {
  if (profileId === 'master' || profileId === 'coder' || profileId === 'reviewer') {
    return [{ kind: 'knowledge-pack', id: 'engineering-glossary' }]
  }
  return []
}

function isReferenceOfKind(value: unknown, kind: AssetReference['kind']): value is AssetReference {
  if (!value || typeof value !== 'object') {
    return false
  }

  const record = value as Record<string, unknown>
  return record.kind === kind && typeof record.id === 'string' && record.id.trim().length > 0
}

function normalizeAssetReferences(
  input: unknown,
  kind: AssetReference['kind'],
  fallback: AssetReference[] = [],
): AssetReference[] {
  if (!Array.isArray(input)) {
    return cloneAssetReferences(fallback) ?? []
  }

  const normalized: AssetReference[] = []
  const seen = new Set<string>()

  for (const item of input) {
    if (!isReferenceOfKind(item, kind)) {
      continue
    }

    const id = item.id.trim()
    if (!id || seen.has(id)) {
      continue
    }

    seen.add(id)
    normalized.push({ ...item, kind, id })
  }

  return normalized
}

export function inferAgentBackendType(_model: string | null | undefined): AgentBackendType {
  return 'native_agent'
}

export function inferAgentApiProvider(model: string | null | undefined): string | null {
  const normalized = (model ?? '').trim().toLowerCase()
  if (!normalized) return null
  const apiModelMatch = normalized.match(/^api_([^:]+)::/)
  if (apiModelMatch?.[1]) return apiModelMatch[1]
  if (normalized.includes('deepseek')) return 'deepseek'
  if (normalized.includes('gemini')) return 'google'
  if (
    normalized.includes('claude')
    || normalized === 'sonnet'
    || normalized === 'opus'
    || normalized === 'haiku'
  ) return 'anthropic'
  if (normalized.includes('gpt') || normalized.startsWith('o3') || normalized.startsWith('o4')) {
    return 'openai'
  }
  return null
}

export function resolveAgentAllowedTools(
  profile: Pick<AgentProfile, 'tools'>,
  candidateTools: readonly string[] = RUNTIME_DEFAULT_TOOL_NAMES,
): string[] {
  const permitted = new Set(resolveAgentPermittedToolNames(profile))
  const seen = new Set<string>()
  return candidateTools.filter((capability) => {
    const normalized = capability.trim()
    if (!normalized || seen.has(normalized) || !permitted.has(normalized)) {
      return false
    }
    seen.add(normalized)
    return true
  })
}

export function resolveAgentPermittedToolNames(
  profile: Pick<AgentProfile, 'tools'>,
): string[] {
  // Installation/runtime readiness decides availability. Skill selection never
  // unlocks browser/desktop tools; an explicit per-persona false still disables them.
  const permitted = new Set<string>(['browser', ...COMPUTER_USE_TOOL_NAMES])
  for (const toolName of agentToolList) {
    if (!profile.tools[toolName]) continue
    for (const capability of AGENT_TOOL_CAPABILITY_MAP[toolName]) {
      permitted.add(capability)
    }
  }
  // Individual tool choices override the earlier group defaults. Unknown keys
  // remain persisted so a newer provider/tool installation can interpret them.
  for (const [name, enabled] of Object.entries(profile.tools)) {
    if (!getCanonicalToolRegistryEntry(name)) continue
    if (enabled) permitted.add(name)
    else permitted.delete(name)
  }
  return [...permitted]
}

function defaultTools(kind: AgentProfileKind): Record<string, boolean> {
  return {
    文件操作: true,
    场景工具: kind !== 'reviewer',
    状态管理: kind === 'coordinator',
    交互工具: false,
  }
}

function createDefaultAgentProfile(
  kind: AgentProfileKind,
  overrides: Partial<AgentProfile> = {},
): AgentProfile {
  const id = overrides.id ?? (kind === 'coordinator' ? 'master' : kind === 'reviewer' ? 'reviewer' : 'coder')
  const model = overrides.model ?? 'sonnet'
  return {
    id,
    name: overrides.name ?? defaultName(kind),
    role: overrides.role ?? defaultRole(kind),
    kind,
    active: overrides.active ?? true,
    defaultForChat: overrides.defaultForChat ?? id === 'master',
    channel: overrides.channel ?? defaultChannel(kind),
    model,
    backendType: overrides.backendType ?? inferAgentBackendType(model),
    apiProvider: overrides.apiProvider ?? inferAgentApiProvider(model),
    summary: overrides.summary,
    scenario: overrides.scenario,
    systemPrompt: overrides.systemPrompt ?? '',
    reasoningPreference: overrides.reasoningPreference ?? 'mid',
    ...(normalizePersonaSamplingParameters(overrides.samplingParameters)
      ? { samplingParameters: normalizePersonaSamplingParameters(overrides.samplingParameters) }
      : {}),
    promptModuleRefs: cloneAssetReferences(overrides.promptModuleRefs) ?? defaultPromptModuleRefs(kind),
    disabledPromptModuleRefs: cloneAssetReferences(overrides.disabledPromptModuleRefs) ?? [],
    tools: {
      ...defaultTools(kind),
      ...(overrides.tools ?? {}),
    },
    toolPresetRefs: cloneAssetReferences(overrides.toolPresetRefs) ?? defaultToolPresetRefs(id),
    skillRefs: cloneAssetReferences(overrides.skillRefs) ?? defaultSkillRefs(kind, id),
    mcpRefs: cloneAssetReferences(overrides.mcpRefs) ?? defaultMcpRefs(id),
    headlessBrowserEnabled: overrides.headlessBrowserEnabled,
    knowledgeRefs: cloneAssetReferences(overrides.knowledgeRefs) ?? defaultKnowledgeRefs(id),
    runtimeContextPolicy: overrides.runtimeContextPolicy
      ? normalizeRuntimeContextPolicy(overrides.runtimeContextPolicy)
      : createDefaultRuntimeContextPolicy(),
  }
}

export const defaultAgentProfiles: AgentProfile[] = [
  // Stable persisted IDs retain existing session bindings; display names are provider-neutral.
  createDefaultAgentProfile('coordinator'),
  createDefaultAgentProfile('reviewer'),
]

export function isStockPlaceholderAgentRoute(
  profile: Pick<AgentProfile, 'model' | 'backendType' | 'apiProvider'> | null | undefined,
): boolean {
  return Boolean(
    profile
    && profile.backendType === 'native_agent'
    && profile.apiProvider === 'anthropic'
    && profile.model === 'sonnet',
  )
}

/** Remember a deliberate re-mount of a stock module even if the resulting ref list equals the factory preset. */
export function retainPresetPromptChoices(profile: AgentProfile, previous?: AgentProfile): AgentProfile {
  if (!previous) return profile
  const before = new Set(previous.promptModuleRefs?.map(ref => ref.id))
  const disabledBefore = new Set(previous.disabledPromptModuleRefs?.map(ref => ref.id))
  const selected = new Set(profile.promptModuleRefs?.map(ref => ref.id))
  const disabled = new Set(profile.disabledPromptModuleRefs?.map(ref => ref.id))
  const choices = new Map(Object.entries(profile.promptModuleOverrides ?? {}))
  let changed = false
  const stockPreset = defaultAgentProfiles.some(preset => preset.id === profile.id)
  for (const id of selected) {
    if (stockPreset && (!before.has(id) || disabledBefore.has(id)) && !disabled.has(id) && !choices.has(id)) {
      choices.set(id, true)
      changed = true
    }
  }
  for (const id of before) {
    if (!selected.has(id) && choices.get(id) === true) {
      choices.delete(id)
      changed = true
    }
  }
  return changed ? { ...profile, promptModuleOverrides: Object.fromEntries(choices) } : profile
}

function normalizeKind(value: unknown): AgentProfileKind {
  return value === 'coordinator' || value === 'implementer' || value === 'reviewer'
    ? value
    : 'implementer'
}

export function normalizeAgentProfiles(input: unknown): AgentProfile[] {
  if (!Array.isArray(input) || input.length === 0) {
    return defaultAgentProfiles.map((profile) => ({
      ...profile,
      tools: { ...profile.tools },
      runtimeContextPolicy: normalizeRuntimeContextPolicy(profile.runtimeContextPolicy),
    }))
  }

  const seenIds = new Set<string>()
  const normalized: AgentProfile[] = []

  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const kind = normalizeKind(record.kind)
    const fallback = createDefaultAgentProfile(kind, {
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
    })
    const rawId = typeof record.id === 'string' && record.id.trim().length > 0
      ? record.id.trim()
      : fallback.id
    const id = seenIds.has(rawId) ? `${rawId}-${normalized.length + 1}` : rawId
    seenIds.add(id)
    const fallbackToolPresetRefs = defaultToolPresetRefs(rawId)
    const fallbackPromptModuleRefs = defaultPromptModuleRefs(kind)
    const fallbackSkillRefs = defaultSkillRefs(kind, rawId)
    const fallbackMcpRefs = defaultMcpRefs(rawId)
    const fallbackKnowledgeRefs = defaultKnowledgeRefs(rawId)
    const model = typeof record.model === 'string' && record.model.trim().length > 0
      ? record.model.trim()
      : fallback.model
    // An unknown explicit runtime must not turn into permission to use a paid API.
    const backendType = record.backendType === undefined ? inferAgentBackendType(model)
      : isExecutionBackend(record.backendType) ? record.backendType : undefined
    const apiProvider = !backendType
      ? null
      : typeof record.apiProvider === 'string'
      ? record.apiProvider.trim() || null
      : record.apiProvider === null
        ? null
        : inferAgentApiProvider(model)

    const tools = record.tools && typeof record.tools === 'object'
      ? { ...Object.fromEntries(Object.entries(record.tools).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')),
          ...Object.fromEntries(agentToolList.map((tool) => [tool, Boolean((record.tools as Record<string, unknown>)[tool])])),
        }
      : fallback.tools

    const promptModuleRefs = normalizeAssetReferences(record.promptModuleRefs, 'prompt-module', fallbackPromptModuleRefs)
    const samplingParameters = normalizePersonaSamplingParameters(record.samplingParameters)

    normalized.push({
      ...record,
      id,
      name: typeof record.name === 'string' && record.name.trim().length > 0 ? record.name.trim() : fallback.name,
      role: typeof record.role === 'string' && record.role.trim().length > 0 ? record.role.trim() : fallback.role,
      kind,
      active: Boolean(backendType) && (typeof record.active === 'boolean' ? record.active : fallback.active),
      defaultForChat: typeof record.defaultForChat === 'boolean' ? record.defaultForChat : fallback.defaultForChat,
      channel: typeof record.channel === 'string' && record.channel.trim().length > 0 ? record.channel.trim() : fallback.channel,
      model,
      backendType,
      apiProvider,
      summary: typeof record.summary === 'string' ? record.summary : fallback.summary,
      scenario: typeof record.scenario === 'string' ? record.scenario : fallback.scenario,
      systemPrompt: normalizeSystemPrompt(record.systemPrompt, fallback.systemPrompt),
      reasoningPreference: record.reasoningPreference === 'off'
        || record.reasoningPreference === 'low'
        || record.reasoningPreference === 'mid'
        || record.reasoningPreference === 'high'
        || record.reasoningPreference === 'xhigh'
        || record.reasoningPreference === 'max'
        ? record.reasoningPreference
        : fallback.reasoningPreference,
      samplingParameters,
      promptModuleRefs: DEFAULT_PROFILE_IDS.has(rawId) && !Array.isArray(record.promptModuleRefs)
        ? appendMissingPromptModuleRefs(promptModuleRefs)
        : promptModuleRefs,
      disabledPromptModuleRefs: normalizeAssetReferences(record.disabledPromptModuleRefs, 'prompt-module', []),
      tools,
      toolPresetRefs: normalizeAssetReferences(record.toolPresetRefs, 'tool-preset', fallbackToolPresetRefs),
      skillRefs: normalizeAssetReferences(record.skillRefs, 'skill', fallbackSkillRefs),
      mcpRefs: normalizeAssetReferences(record.mcpRefs, 'mcp-server', fallbackMcpRefs),
      headlessBrowserEnabled: typeof record.headlessBrowserEnabled === 'boolean' ? record.headlessBrowserEnabled : undefined,
      knowledgeRefs: normalizeAssetReferences(record.knowledgeRefs, 'knowledge-pack', fallbackKnowledgeRefs),
      runtimeContextPolicy: record.runtimeContextPolicy === null ? null : normalizeRuntimeContextPolicy(record.runtimeContextPolicy ?? fallback.runtimeContextPolicy),
    })
  }

  if (normalized.length === 0) {
    return defaultAgentProfiles.map((profile) => ({
      ...profile,
      tools: { ...profile.tools },
      runtimeContextPolicy: normalizeRuntimeContextPolicy(profile.runtimeContextPolicy),
    }))
  }

  return normalized
}

export function createEmptyAgentProfile(index: number): AgentProfile {
  return createDefaultAgentProfile('implementer', {
    id: `agent-${index}`,
    name: `Agent ${index}`,
    channel: 'general',
  })
}

export function resolveDefaultAgentProfile(profiles: AgentProfile[]): AgentProfile | null {
  return profiles.find((profile) => profile.defaultForChat && profile.active !== false)
    ?? profiles.find((profile) => profile.id === 'master' && profile.active !== false)
    ?? profiles.find((profile) => profile.active !== false)
    ?? profiles[0]
    ?? null
}
