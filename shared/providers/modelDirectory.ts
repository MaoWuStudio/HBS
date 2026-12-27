// SPDX-License-Identifier: MPL-2.0
import { packageForModel } from '../contracts/localModelCatalog'
import { isRetiringModel, type ProviderCatalogModel } from './providerModelCatalog'

export const directoryCapabilities = ['chat', 'vision', 'image', 'image-edit', 'video', 'model3d', 'audio', 'tts', 'stt', 'stt-stream', 'live', 'tools', 'structured', 'reasoning', 'stream'] as const
export type DirectoryCapability = typeof directoryCapabilities[number]
export interface DirectoryOrigin {
  scope: string
  capabilities: readonly DirectoryCapability[]
  evidence: 'metadata' | 'reference' | 'inferred' | 'declaration' | 'manual' | 'observation'
  updatedAt: number | null
  status: 'current' | 'stale' | 'removed'
  protocol?: string
  version?: string
  reason?: string
}
export interface DirectoryItem {
  provider: string
  model: string
  label: string
  source: 'local' | 'lan' | 'remote' | 'official' | 'plugin'
  capabilities: readonly DirectoryCapability[]
  /** Credential and model revision, valid for the current inspection only. */
  identity: string
  /** Stable address for user preferences, independent of credential rotation. */
  targetId?: string
  available: boolean
  visible: boolean
  automatic: boolean
  reason?: string
  thinkingTiers?: readonly string[]
  maxOutputTokens?: number
  contextWindow?: number
}
export interface ProviderModelPolicy {
  selection?: { preset: 'recommended' | 'current' | 'rules'; pinned?: string[]; excluded?: string[] }
  disabled?: boolean
  hidden?: string[]
  manualOnly?: string[]
  favorites?: string[]
  maxTokensByModel?: Record<string, number>
  autoInclude?: { families?: string[]; versions?: string[]; capabilities?: DirectoryCapability[] }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim() || id.trim() !== id)) {
    throw new Error('invalid_model_policy_list')
  }
  return [...new Set<string>(value)]
}

/** Only accept finite positive generation limits. No credential, provider or route fields are copied. */
export function parseModelPolicy(input: unknown): ProviderModelPolicy {
  if (!record(input)) throw new Error('invalid_model_policy')
  const policy: ProviderModelPolicy = {}
  if (input.selection !== undefined) {
    const selection = input.selection
    if (!record(selection) || (selection.preset !== 'current' && selection.preset !== 'recommended' && selection.preset !== 'rules')) throw new Error('invalid_model_selection')
    policy.selection = { preset: selection.preset }
    for (const key of ['pinned', 'excluded'] as const) {
      if (selection[key] !== undefined) policy.selection[key] = strings(selection[key])
    }
  }
  if (input.disabled !== undefined) {
    if (typeof input.disabled !== 'boolean') throw new Error('invalid_model_policy_disabled')
    policy.disabled = input.disabled
  }
  for (const key of ['hidden', 'manualOnly', 'favorites'] as const) {
    if (input[key] !== undefined) policy[key] = strings(input[key])
  }
  if (input.maxTokensByModel !== undefined) {
    if (!record(input.maxTokensByModel)) throw new Error('invalid_model_limits')
    policy.maxTokensByModel = Object.fromEntries(Object.entries(input.maxTokensByModel).map(([id, limit]) => {
      if (!id || id !== id.trim() || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_model_limit')
      return [id, limit]
    }))
  }
  if (input.autoInclude !== undefined) {
    const rule = input.autoInclude
    if (!record(rule)) throw new Error('invalid_model_rule')
    policy.autoInclude = {}
    if (rule.families !== undefined) policy.autoInclude.families = strings(rule.families)
    if (rule.versions !== undefined) policy.autoInclude.versions = strings(rule.versions)
    if (rule.capabilities !== undefined) {
      const capabilities = strings(rule.capabilities)
      if (!capabilities.every((id): id is DirectoryCapability => directoryCapabilities.some(c => c === id))) throw new Error('invalid_model_capability')
      policy.autoInclude.capabilities = capabilities
    }
  }
  return policy
}

export function matchesModelRule(model: Pick<ProviderCatalogModel, 'id' | 'capabilities' | 'modelVersion' | 'availability' | 'shutdownDate' | 'lifecycle'>, rule?: ProviderModelPolicy['autoInclude']): boolean {
  if (isRetiringModel(model) || model.availability === 'removed') return false
  return Boolean(rule && (rule.families?.some(prefix => model.id.toLowerCase().startsWith(prefix.toLowerCase()))
    || (model.modelVersion && rule.versions?.includes(model.modelVersion))
    || rule.capabilities?.some(kind => model.capabilities?.includes(kind))))
}

export interface ModelSelectionSettings {
  modelPolicy?: ProviderModelPolicy
  modelAllowlist?: readonly string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  modelAllowlistUnavailable?: boolean
}

/** Explicit directory capabilities take precedence. An unlisted deployment
 * remains manually selectable unless its ID identifies a dedicated endpoint. */
export function isChatCatalogModel(model: Pick<ProviderCatalogModel, 'id' | 'capabilities'>): boolean {
  if (model.capabilities) return model.capabilities.includes('chat')
  const id = model.id.split('/').at(-1) ?? model.id
  return !packageForModel(id) && !/(?:^|[-_.])(?:embeddings?|rerank(?:er)?|moderation)(?:$|[-_.])/iu.test(id)
    && !/^(?:whisper|tts|doubao-seed-audio|deepseek-(?:asr|tts)|gpt-(?:image|realtime|transcribe)|chatgpt-image|dall-e|imagen|veo|sora|gemini-nano-banana)(?:$|[-_.])/iu.test(id)
    && !/^(?:speech-[\d.]+-(?:hd|turbo)|mimo-v[\d.]+-(?:asr|tts))(?:$|-)/iu.test(id)
    && !/^(?:grok-voice-|doubao-(?:seeduplex|seed-realtime)-|qwen[\d.]+-omni-.*-realtime|qwen-audio-[\d.]+-realtime-)/iu.test(id)
    && !/^muse-(?:(?:image|video)-2\.0|realtime-voice-1\.0)$/iu.test(id)
    && !/^(?:gpt|gemini)-.*(?:tts|transcribe|realtime|live)(?:$|[-_.])/iu.test(id)
}

/** Fixed targets survive being hidden. Automatic selection is evaluated independently. */
export function decideModel(settings: ModelSelectionSettings, id: string, issue?: string) {
  const policy = settings.modelPolicy
  const restricted = settings.modelAllowlistUnavailable || settings.modelAllowlistMode === 'explicit'
    || (!settings.modelAllowlistMode && !!settings.modelAllowlist?.length)
  const reason = policy?.disabled ? 'channel_disabled'
    : policy?.selection?.excluded?.includes(id) || restricted && !settings.modelAllowlist?.includes(id) ? 'model_not_allowed' : issue
  return {
    available: !reason,
    visible: !reason && !policy?.hidden?.includes(id),
    automatic: !reason && !policy?.manualOnly?.includes(id),
    ...(reason ? { reason } : {}),
  }
}

export function modelOutputLimit(settings: ModelSelectionSettings & { maxTokens?: number }, model?: string) {
  const limits = settings.modelPolicy?.maxTokensByModel
  return model && limits && Object.hasOwn(limits, model) ? limits[model] : settings.maxTokens
}
