// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import type { ModelCapabilitySnapshot, ModelGovernanceRequest } from '@shared/providers/providerModelGovernance'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { normalizeEndpointScopedProviderVisionOverrides } from '@shared/providers/providerVisionOverrides'
import { ProviderManager } from '../ai/provider-manager'
import { resolveProviderVisionCapability } from '../providers/capabilities/provider-vision-capability'
import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { actualModelProtocol, modelDigest, modelToolsIdentity } from '../providers/capabilities/model-evidence-identity'
import { acceptsModelMedia } from '../providers/capabilities/model-input-capabilities'
import { resolveMainModelInputModalities } from '../providers/capabilities/main-context-capability-registry'
import { resolveMainDispatchContextWindowCapability } from '../providers/capabilities/main-context-capability-resolution'
import { getProviderApiKeyEntries, loadConfig, saveConfigOrThrow } from './config-store'
import { resolveEndpointScopedContextWindowOverrides, updateEndpointScopedContextWindowOverride } from './endpoint-scoped-context-window-overrides'

export type Target = Pick<ModelGovernanceRequest, 'provider' | 'model' | 'keyId'>

export function resolveModelTarget({ provider, model, keyId }: Target) {
  const app = structuredClone(loadConfig())
  const channel = app.providers[provider]
  if (!channel) throw new Error('provider_not_configured')
  if (keyId) {
    const oauth = channel.authType === 'oauth'
    const accounts = oauth ? channel.oauthAccounts : getProviderApiKeyEntries(channel)
    if ((!oauth || accounts) && !accounts?.some(entry => entry.id === keyId && entry.enabled !== false)) {
      throw new Error('provider_credential_not_found')
    }
    app.providers[provider] = {
      ...channel, keyRotationMode: 'manual',
      ...(oauth ? { activeOAuthCredentialId: keyId } : { activeApiKeyId: keyId }),
    }
  }
  const config = resolveApiProviderConfig(provider, model, app)
  if (!config) throw new Error('provider_credentials_unavailable')
  const account = config.oauthCredentials?.credentialId ?? config.apiKeyEntryId
  if (keyId && keyId !== account) throw new Error('provider_credential_not_found')
  const local = !!config.localRuntime && !config.oauthCredentials && !config.protocolAdapterId && isLoopbackProviderEndpoint(config.baseUrl)
  const identity = modelToolsIdentity(config)
  const scope = modelDigest(identity.key)
  const endpoint = fingerprintProviderEndpoint(config.baseUrl)
  const route = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: provider, modelId: model } as const
  const endpointScopedOverrides = resolveEndpointScopedContextWindowOverrides(channel, config.baseUrl)
  const context = resolveMainDispatchContextWindowCapability({ executionRoute: route, modelId: model, canonicalBaseUrl: config.baseUrl, protocolConfig: config, endpointScopedOverrides })
  const modelVersion = context.identity?.modelVersion
  const selection = (modelVersion && modelVersion !== model ? endpointScopedOverrides?.[model + '@' + modelVersion] : undefined)
    ?? endpointScopedOverrides?.[model]
  const contextOverride = typeof selection === 'number' ? selection : selection?.mode === 'custom' ? selection.tokens : undefined
  const overrides = config.modelCapabilityOverrides ?? {}
  const protocol = actualModelProtocol(config)
  const present = !!channel.modelPolicy?.selection || !!channel.modelAllowlist?.includes(model) || channel.modelAllowlistMode !== 'explicit' && channel.defaultModel === model
  const revision = modelDigest([scope, protocol, modelVersion, overrides, selection, config.requestMode, config.maxTokens, config.temperature, present])
  return { config, scope, identity, route, present, local, protocol, endpoint, overrides, context, contextOverride, modelVersion, revision, account }
}

export function modelSnapshot(target: ReturnType<typeof resolveModelTarget>): Pick<ModelCapabilitySnapshot,
  'automatic' | 'sources' | 'effective' | 'contextOverride' | 'contextWindow' | 'contextSource' | 'modelVersion' | 'revision' | 'local' | 'endpoint' | 'protocol' | 'overrides' | 'account'> {
  const { config, route, context, contextOverride, modelVersion, endpoint, protocol, revision, local, overrides, account } = target
  const { modelCapabilityOverrides: _overrides, finalOutputJsonSchemaCapabilityOverride: _schema,
    visionCapabilityOverride: _vision, visionMediaTypesOverride: _media, ...automaticConfig } = config
  const manager = new ProviderManager()
  const sessionId = 'provider-capability-inspection'
  const inspect = (providerConfig: typeof config) => {
    manager.configureForExecutionRoute(route, { providerConfig, sessionId })
    const lease = manager.acquireHarnessCoreSessionModelLease({ executionRoute: route, sessionId, model: config.model })
    try { return lease.model?.capabilities }
    finally { lease.release() }
  }
  try {
    const native = inspect(automaticConfig)
    const selected = overrides.strictJson ? inspect(config) : native
    const automatic: ModelCapabilitySnapshot['automatic'] = {
      image: resolveProviderVisionCapability({ provider: config.provider, model: config.model, endpoint: config.baseUrl }),
      audio: acceptsModelMedia(automaticConfig, 'audio/wav') ? 'supported' : 'unsupported',
      video: acceptsModelMedia(automaticConfig, 'video/mp4') ? 'supported' : 'unsupported',
      tools: native?.toolCalls === false ? 'unsupported' : 'unknown',
      strictJson: native?.finalOutputJsonSchema ? 'supported' : 'unknown',
    }
    const effective: ModelCapabilitySnapshot['effective'] = {
      image: overrides.mediaTypes?.length === 0 ? 'unsupported' : overrides.image ?? automatic.image,
      audio: acceptsModelMedia(config, 'audio/wav') ? 'supported' : 'unsupported',
      video: acceptsModelMedia(config, 'video/mp4') ? 'supported' : 'unsupported',
      tools: native?.toolCalls === false ? 'unsupported' : overrides.tools ?? automatic.tools,
      strictJson: selected?.finalOutputJsonSchema ? 'supported' : overrides.strictJson ? 'unsupported' : 'unknown',
    }
    const metadata = resolveMainModelInputModalities({ provider: config.provider, model: config.model, endpoint: config.baseUrl })
    const sources: ModelCapabilitySnapshot['sources'] = {
      image: automatic.image === 'unknown' ? 'unknown' : context.source === 'maintained_catalog' ? 'maintained_catalog'
        : metadata ? 'provider_metadata' : 'official_reference',
      tools: 'protocol', audio: 'protocol', video: 'protocol', strictJson: 'protocol',
    }
    return { automatic, sources, effective, contextWindow: context.tokens || undefined, contextOverride, contextSource: context.source,
      revision, local, endpoint, modelVersion, protocol, overrides, account }
  } finally { manager.destroyAll() }
}

/** One guarded update preserves every other model, endpoint, future field and credential. */
export function saveModelOverrides(input: Extract<ModelGovernanceRequest, { action: 'save' }>, target: ReturnType<typeof resolveModelTarget>) {
  const { provider, model, overrides } = input
  const { endpoint, config, modelVersion } = target
  const app = loadConfig(), channel = app.providers[provider]
  const scoped = channel.capabilityOverridesByEndpoint?.[endpoint] ?? {}
  const prior = scoped[model]
  const extra = prior && typeof prior === 'object' && !Array.isArray(prior) ? { ...prior as Record<string, unknown> } : {}
  for (const key of ['tools', 'audio', 'video', 'strictJson', 'mediaTypes', 'imageRequestMaxBytes']) delete extra[key]
  const { image, mediaTypes, ...rest } = overrides
  channel.capabilityOverridesByEndpoint = {
    ...channel.capabilityOverridesByEndpoint, [endpoint]: { ...scoped, [model]: { ...extra, ...rest, ...((!image || image === 'unsupported') && mediaTypes && { mediaTypes }) } },
  }
  const vision = normalizeEndpointScopedProviderVisionOverrides(channel.visionOverridesByEndpoint)
  const rules = { ...vision[endpoint] }
  if (image) {
    rules[model] = { capability: image, ...(mediaTypes && { mediaTypes }) }
  } else delete rules[model]
  channel.visionOverridesByEndpoint = normalizeEndpointScopedProviderVisionOverrides({ ...vision, [endpoint]: rules })
  if (image && !channel.visionOverridesByEndpoint[endpoint]?.[model]) throw new Error('provider_image_types_invalid')
  if (input.contextWindow !== undefined) {
    channel.contextWindowOverridesByEndpoint = updateEndpointScopedContextWindowOverride(channel, config.baseUrl, {
      model, modelVersion, endpointFingerprint: endpoint,
      value: input.contextWindow === null ? null : { mode: 'custom', tokens: input.contextWindow },
    })
  }
  saveConfigOrThrow(app, { id: provider, persistApiKeys: false })
}
