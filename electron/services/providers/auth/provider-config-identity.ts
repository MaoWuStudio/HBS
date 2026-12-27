// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { projectPromptCacheSettings, promptCacheIdentity } from '../../config/provider-prompt-cache'
import { resolveModelProtocolOverride } from '@shared/providers/openaiProtocol'
import type { ProviderConfig } from '../../ai/types'

const functionIdentities = new WeakMap<Function, string>()
const transportIdentities = new WeakMap<Function, string>()

function functionIdentity(value: Function | undefined): string | null {
  if (!value) return null
  let identity = functionIdentities.get(value)
  if (!identity) {
    identity = randomUUID()
    functionIdentities.set(value, identity)
  }
  return identity
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Auth implementations describe their closure inputs; arbitrary fetch hooks keep exact identity. */
export function bindProviderConfigTransportIdentity(
  transport: typeof fetch,
  input: Readonly<{
    implementationRevision: string
    principalIdentity: string
    baseTransport: typeof fetch
    onCredentialsUpdated?: Function
  }>,
): void {
  const identity = digest({
    implementationRevision: input.implementationRevision,
    principalIdentity: input.principalIdentity,
    baseTransport: functionIdentity(input.baseTransport),
    onCredentialsUpdated: functionIdentity(input.onCredentialsUpdated),
  })
  const previous = transportIdentities.get(transport)
  if (previous && previous !== identity) {
    throw new Error('Provider transport identity cannot change after admission.')
  }
  transportIdentities.set(transport, identity)
}

/** The revision describes immutable runtime configuration, never display metadata or a closure allocation. */
export function resolveProviderRuntimeConfigIdentity(
  config: Readonly<ProviderConfig>,
  oauthRotation: 'exact_credentials' | 'same_principal' = 'exact_credentials',
): Readonly<{ principalIdentity: string; transportIdentity: string | null; configRevision: string }> {
  const principalIdentity = config.credentialIdentity ?? digest({
    apiKey: config.apiKey ?? null,
    authToken: config.authToken ?? null,
  })
  const transportIdentity = config.providerFetch
    ? transportIdentities.get(config.providerFetch) ?? functionIdentity(config.providerFetch)
    : null
  const provider = config.provider.trim().toLowerCase()
  const secretDigest = (value: string | undefined) => value
    ? createHash('sha256').update(value).digest('hex') : null
  // Preserve existing owner revisions for ordinary API configs and OAuth
  // snapshots. Only an auth-issued transport description replaces closure identity.
  const configRevision = provider === 'openai-codex'
    ? digest({
        provider,
        credentialIdentity: config.credentialIdentity ?? null,
        credentialId: config.oauthCredentials?.credentialId ?? null,
        oauthProvider: config.oauthCredentials?.provider ?? null,
        reviewerCredentialSnapshot: oauthRotation === 'exact_credentials'
          ? digest({
              oauthCredentials: config.oauthCredentials ?? null,
              authToken: config.authToken ?? null,
            })
          : null,
        onOauthCredentialsUpdated: functionIdentity(config.onOauthCredentialsUpdated),
        baseUrl: config.baseUrl?.trim() ?? null,
        model: config.model ?? null,
        maxTokens: config.maxTokens ?? null,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        ...(config.finalOutputJsonSchemaCapabilityOverride === undefined ? {} : { finalOutputJsonSchemaCapabilityOverride: config.finalOutputJsonSchemaCapabilityOverride }),
        providerToolResultBudget: config.providerToolResultBudget ?? null,
        contextWindowTokens: config.contextWindowTokens ?? null,
        modelCapabilityOverrides: config.modelCapabilityOverrides,
        visionCapabilityOverride: config.visionCapabilityOverride ?? null,
        visionMediaTypesOverride: config.visionMediaTypesOverride ?? null,
        streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? null,
      })
    : digest({
        provider,
        apiKey: secretDigest(config.apiKey),
        authToken: secretDigest(config.authToken),
        oauthCredentials: config.oauthCredentials ? digest(config.oauthCredentials) : null,
        credentialIdentity: config.credentialIdentity ?? null,
        providerFetch: transportIdentity,
        onOauthCredentialsUpdated: functionIdentity(config.onOauthCredentialsUpdated),
        baseUrl: config.baseUrl?.trim() ?? null,
        model: config.model ?? null,
        temperature: config.temperature ?? null,
        ...(config.localRuntime && { localRuntime: config.localRuntime, localOnly: config.localOnly === true }),
        ...(config.topP === undefined ? {} : { topP: config.topP }),
        ...(config.topK === undefined ? {} : { topK: config.topK }),
        ...(config.frequencyPenalty === undefined ? {} : { frequencyPenalty: config.frequencyPenalty }),
        ...(config.presencePenalty === undefined ? {} : { presencePenalty: config.presencePenalty }),
        ...(config.openaiProtocol && config.openaiProtocol !== 'auto' ? { openaiProtocol: config.openaiProtocol } : {}),
        ...(() => {
          const override = resolveModelProtocolOverride(config.modelProtocols, config.model, provider)
          return override ? { modelProtocolOverride: override } : {}
        })(),
        ...(config.protocolAdapterId ? { protocolAdapterId: config.protocolAdapterId } : {}),
        ...promptCacheIdentity(projectPromptCacheSettings(provider, config)),
        ...(provider === 'anthropic' && config.anthropicThinkingTitles ? { anthropicThinkingTitles: true } : {}),
        ...(provider === 'anthropic' && config.anthropicResumptionTokens ? { anthropicResumptionTokens: config.anthropicResumptionTokens } : {}),
        ...(config.requestMode === undefined ? {} : { requestMode: config.requestMode }),
        ...(config.store === undefined ? {} : { store: config.store }),
        maxTokens: config.maxTokens ?? null,
        ...(config.imageRequestMaxBytes === undefined ? {} : { imageRequestMaxBytes: config.imageRequestMaxBytes }),
        ...(config.finalOutputJsonSchemaCapabilityOverride === undefined ? {} : { finalOutputJsonSchemaCapabilityOverride: config.finalOutputJsonSchemaCapabilityOverride }),
        providerToolResultBudget: config.providerToolResultBudget ?? null,
        contextWindowTokens: config.contextWindowTokens ?? null,
        modelCapabilityOverrides: config.modelCapabilityOverrides,
        visionCapabilityOverride: config.visionCapabilityOverride ?? null,
        visionMediaTypesOverride: config.visionMediaTypesOverride ?? null,
        streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? null,
      })
  return Object.freeze({ principalIdentity, transportIdentity, configRevision })
}
