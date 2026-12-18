// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import type { ProviderConfig } from '../../ai/types'
import { resolveMainModelVersion } from './main-context-capability-registry'
import { providerAdapterEvidenceScope, readInstalledProviderAdapterProtocolSync } from '../adapters/provider-adapter-registry'
import { createProviderStructuredToolsIdentity } from './provider-structured-tools-capability'

export const modelDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** OAuth rotation retains the login identity. Replacing an API key may switch accounts. */
export function actualModelProtocol(config: Readonly<ProviderConfig>) {
  return resolveDirectModelProtocol(config, config.protocolAdapterId ? readInstalledProviderAdapterProtocolSync(config.protocolAdapterId) : undefined)
}

export function modelToolsIdentity(config: Readonly<ProviderConfig>, version?: string) {
  const protocol = actualModelProtocol(config)
  const modelVersion = version ?? resolveMainModelVersion({ provider: config.provider, model: config.model, endpoint: config.baseUrl })
  const account = config.oauthCredentials?.credentialId ?? config.apiKeyEntryId
  const key = config.oauthCredentials ? undefined : config.apiKey
  const adapter = config.protocolAdapterId
  const distinctVersion = modelVersion !== config.model ? modelVersion : undefined
  const versioned = account || key || adapter || distinctVersion || protocol !== 'openai-chat-completions'
  return createProviderStructuredToolsIdentity({
    provider: config.provider, model: config.model, endpoint: config.baseUrl,
    ...(versioned && { protocolProfile: protocol, protocolVersion: modelDigest([1, account, key, adapter, adapter && providerAdapterEvidenceScope(adapter), distinctVersion]) }),
  })
}
