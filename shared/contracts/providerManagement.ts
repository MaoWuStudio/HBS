// SPDX-License-Identifier: MPL-2.0
import {
  EXPLICIT_MODEL_PROTOCOLS,
  isExplicitModelProtocol,
  isOpenAIProtocolPreference,
  OPENAI_PROTOCOL_PREFERENCES,
  type ExplicitModelProtocol,
  type OpenAIProtocolPreference,
} from '../providers/openaiProtocol'
import { adjustableCapabilities, modelProbeItems, readModelGovernanceRequest, type ModelCapabilitySnapshot, type ModelGovernanceRequest, type ModelProbe } from '../providers/providerModelGovernance'
import type { RendererApiProviderConfig } from './providerConfig'
import { normalizeProtocolAdapterId } from '../providers/providerAdapterContracts'
import type { ProviderConnectionTestResult, ProviderModelCatalogSnapshot } from '../providers/providerModelCatalog'
import { browserCredentialTargetSchema, credentialImportSourceSchema, readCredentialBrowserTarget, readCredentialImportSource, type CredentialFieldInventory, type CredentialImportSource } from './credentialImport'
import type { BrowserPageTarget } from '../browser/browserPresentation'

/** Portable intents. Credentials stay in the platform Host, outside tool arguments/results. */
export type ProviderManagementRequest =
  | { action: 'list' }
  | { action: 'register_generation'; provider: string; baseUrl: string; displayName?: string; model: string; name?: string; generationKind: 'image' | 'image-edit' | 'video' | 'model3d' | 'audio' }
  | { action: 'configure'; provider: string; displayName?: string; baseUrl?: string; authType?: 'api_key' | 'oauth'; model?: string; openaiProtocol?: OpenAIProtocolPreference; modelProtocols?: Record<string, ExplicitModelProtocol>; protocolAdapterId?: string | null; requestMode?: 'streaming' | 'non_streaming'; activeApiKeyId?: string; activeOAuthCredentialId?: string; modelAllowlist?: string[] }
  | { action: 'models' | 'test' | 'authenticate'; provider: string }
  | { action: 'credential'; provider: string; environmentVariable?: string; source?: CredentialImportSource; keyId?: string; name?: string; baseUrl?: string }
  | { action: 'credential_fields'; provider: string; target: BrowserPageTarget; selector?: string }
  | { action: 'verify'; provider: string; model: string; keyId?: string; item?: ModelProbe }
  | Extract<ModelGovernanceRequest, { action: 'inspect' | 'save' }>
  | { action: 'select_model'; provider: string; model: string; scope: 'session' | 'provider_default' }
  | { action: 'cancel_auth'; provider: string; operationId: string }
  | { action: 'logout'; provider: string; credentialId: string }

export interface ProviderLoginState {
  operationId: string
  provider: string
  state: 'authorizing' | 'completed' | 'cancelled' | 'failed' | 'completion_unknown'
  authorizationUrl?: string
  userCode?: string
  credentialId?: string
  message?: string
}

export interface ProviderModelSelection {
  sessionId: string
  provider: string
  model: string
  selectionId: string
  updatedAt: number
}
export interface ProviderManagementResult {
  status: 'completed' | 'needs_input' | 'blocked' | 'cancelled' | 'failed' | 'partial' | 'completion_unknown'
  configurationSaved?: boolean
  message?: string
  providers?: Record<string, RendererApiProviderConfig>
  provider?: RendererApiProviderConfig
  logins?: ProviderLoginState[]
  login?: ProviderLoginState
  catalog?: ProviderModelCatalogSnapshot
  verification?: ProviderConnectionTestResult
  selection?: ProviderModelSelection
  credentialId?: string
  scope?: 'provider_default'
  effective?: 'next_turn'
  capabilities?: ModelCapabilitySnapshot
  credentialFields?: CredentialFieldInventory
  inference?: { model: string; harnessCompleted: boolean; toolCalled: boolean; toolResultConsumed: boolean; ok: boolean; failure?: { code?: string; message: string } }
}
export function readProviderModelSelection(value: unknown): ProviderModelSelection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (['sessionId', 'provider', 'model', 'selectionId'].some(key => typeof row[key] !== 'string' || !row[key])
    || typeof row.updatedAt !== 'number' || !Number.isFinite(row.updatedAt)
    || row.selectionId !== `api_${String(row.provider)}::${String(row.model)}`) return undefined
  return { sessionId: String(row.sessionId), provider: String(row.provider), model: String(row.model), selectionId: String(row.selectionId), updatedAt: row.updatedAt }
}

export const CONFIGURE_PROVIDER_TOOL_NAME = 'configure_provider'
export const CONFIGURE_PROVIDER_DESCRIPTION = 'Manage model API channels and subscription sign-in. list reads public channel configuration and login status; configure saves public channel settings without overwriting untouched credentials. models refreshes the model catalog. inspect reads saved model capabilities. save replaces model overrides using the inspected revision ({} restores defaults, contextWindow=0 resets its window). test checks catalog discovery. verify runs one selected test (default tool-result continuation) with the saved model/key (incurs API usage without changing conversation selection). credential opens secure Host input, reads a user-named environment variable, or imports source (file, browser_download, or browser_field from credential_fields; optional baseUrl binds that key to a project/endpoint). credential_fields returns opaque field IDs/labels on an owned browser target without exposing secret values. For google-vertex, configure first, then import a Service Account JSON via credential source (auto-infers global baseUrl from project_id when unset and binds multi-key pools per project_id) or set Vertex OpenAPI baseUrl with a Service Account JSON or Cloud API key. authenticate starts browser/device subscription login; poll list, cancel_auth with operationId, or logout one credentialId. select_model sets the raw model ID for scope=session (next turn) or scope=provider_default.'

const nullable = <const T extends object>(schema: T) => ({ anyOf: [schema, { type: 'null' as const }] as const })

export function providerManagementToolParameters() {
  return { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['list', 'configure', 'register_generation', 'models', 'test', 'credential', 'credential_fields', 'verify', 'inspect', 'save', 'authenticate', 'cancel_auth', 'logout', 'select_model'] },
    generationKind: nullable({ type: 'string', enum: ['image', 'image-edit', 'video', 'model3d', 'audio'],
      description: 'register_generation: register one model on a loopback service. Use a local- provider ID, baseUrl, model, optional name. image-edit also generates images. Image/video require compatible endpoints, model3d requires the HBS GLB endpoint. audio uses an HBS Audio compatible service at /v1/audio/generations. No process launch.' }),
    provider: nullable({ type: 'string' }), displayName: nullable({ type: 'string' }), baseUrl: nullable({ type: 'string' }), model: nullable({ type: 'string' }),
    item: nullable({ type: 'string', enum: modelProbeItems }), revision: nullable({ type: 'string' }),
    contextWindow: nullable({ type: 'integer', minimum: 0 }),
    overrides: nullable({ type: 'object', additionalProperties: false, properties: {
      ...Object.fromEntries(adjustableCapabilities.map(key => [key, nullable({ type: 'string', enum: ['supported', 'unsupported', 'auto'] })])),
      mediaTypes: nullable({ type: 'array', items: { type: 'string' } }),
      imageRequestMaxBytes: nullable({ type: 'integer', minimum: 1 }),
    } }),
    openaiProtocol: nullable({ type: 'string', enum: OPENAI_PROTOCOL_PREFERENCES }),
    modelProtocols: nullable({
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['model', 'protocol'],
        properties: {
          model: { type: 'string' },
          protocol: { type: 'string', enum: EXPLICIT_MODEL_PROTOCOLS },
        },
      },
      description: 'configure: per-model wire protocol overrides ([{ model, protocol }]). Omit to preserve existing overrides, or pass [] to clear them.',
    }),
    protocolAdapterId: nullable({ type: 'string', description: 'configure: bind this channel to an installed packageId:adapterId (openai-compatible or anthropic-messages), including its optional catalog mapping. models and test contact the saved endpoint. Offline mapping examples do not verify model access. Omit to preserve the binding, or use an empty string or null to clear it.' }),
    authType: nullable({ type: 'string', enum: ['api_key', 'oauth'] }), requestMode: nullable({ type: 'string', enum: ['streaming', 'non_streaming'] }),
    activeApiKeyId: nullable({ type: 'string' }), activeOAuthCredentialId: nullable({ type: 'string' }), modelAllowlist: nullable({ type: 'array', items: { type: 'string' } }),
    environmentVariable: nullable({ type: 'string' }), keyId: nullable({ type: 'string' }), name: nullable({ type: 'string' }),
    source: nullable(credentialImportSourceSchema), target: nullable(browserCredentialTargetSchema), selector: nullable({ type: 'string' }),
    scope: nullable({ type: 'string', enum: ['session', 'provider_default'] }), operationId: nullable({ type: 'string' }), credentialId: nullable({ type: 'string' }),
  } } as const
}

const KNOWN_PROVIDER_REQUEST_KEYS = new Set([
  'action', 'item', 'revision', 'overrides', 'contextWindow', 'provider', 'displayName', 'baseUrl', 'model', 'authType', 'requestMode', 'openaiProtocol', 'modelProtocols', 'protocolAdapterId',
  'activeApiKeyId', 'activeOAuthCredentialId', 'modelAllowlist', 'environmentVariable',
  'keyId', 'name', 'source', 'target', 'selector', 'scope', 'operationId', 'credentialId', 'generationKind',
])

export function parseProviderManagementRequest(value: unknown): ProviderManagementRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('provider_arguments_invalid')
  const raw = value as Record<string, unknown>, action = raw.action
  if (Object.keys(raw).some(key => !KNOWN_PROVIDER_REQUEST_KEYS.has(key))) throw new Error('provider_arguments_invalid')
  const row: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(raw)) {
    if (key === 'protocolAdapterId' && action === 'configure' && entry !== undefined) {
      row[key] = normalizeProtocolAdapterId(entry)
      continue
    }
    if (key !== 'action' && (entry === null || entry === undefined)) continue
    row[key] = entry
  }
  if (action === 'inspect' || action === 'save') {
    const allowed = action === 'save' ? ['revision', 'overrides', 'contextWindow'] : []
    if (Object.keys(row).some(key => !['action', 'provider', 'model', 'keyId', ...allowed].includes(key))) throw new Error('provider_arguments_invalid')
    const parsed = readModelGovernanceRequest({ ...row, contextWindow: row.contextWindow === 0 ? null : row.contextWindow })
    if (parsed.action === 'inspect' || parsed.action === 'save') return parsed
    throw new Error('provider_arguments_invalid')
  }
  if (row.item !== undefined && !modelProbeItems.some(item => item === row.item)) throw new Error('provider_arguments_invalid')
  const fields: Record<string, string[]> = {
    register_generation: ['provider', 'displayName', 'baseUrl', 'model', 'name', 'generationKind'],
    list: [], configure: ['provider', 'displayName', 'baseUrl', 'authType', 'model', 'requestMode', 'openaiProtocol', 'modelProtocols', 'protocolAdapterId', 'activeApiKeyId', 'activeOAuthCredentialId', 'modelAllowlist'],
    models: ['provider'], test: ['provider'], authenticate: ['provider'],
    credential: ['provider', 'environmentVariable', 'source', 'keyId', 'name', 'baseUrl'], credential_fields: ['provider', 'target', 'selector'], verify: ['provider', 'model', 'keyId', 'item'], select_model: ['provider', 'model', 'scope'],
    cancel_auth: ['provider', 'operationId'], logout: ['provider', 'credentialId'],
  }
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) || Object.keys(row).some(key => key !== 'action' && !fields[action]!.includes(key))) throw new Error('provider_arguments_invalid')
  for (const [key, entry] of Object.entries(row)) {
    if (key === 'protocolAdapterId') continue
    if (key === 'modelProtocols') {
      const cleaned: Record<string, ExplicitModelProtocol> = {}
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('provider_arguments_invalid')
          const pair = item as Record<string, unknown>
          const pairKeys = Object.keys(pair)
          if (pairKeys.some(pairKey => pairKey !== 'model' && pairKey !== 'protocol')) {
            throw new Error('provider_arguments_invalid')
          }
          const modelKey = typeof pair.model === 'string' ? pair.model.trim() : ''
          if (!modelKey || /[\0\r\n]/.test(modelKey) || ['__proto__', 'prototype', 'constructor'].includes(modelKey)
            || !isExplicitModelProtocol(pair.protocol)) {
            throw new Error('provider_arguments_invalid')
          }
          cleaned[modelKey] = pair.protocol
        }
        row.modelProtocols = cleaned
        continue
      }
      if (!entry || typeof entry !== 'object') throw new Error('provider_arguments_invalid')
      for (const [rawModel, rawProtocol] of Object.entries(entry as Record<string, unknown>)) {
        const modelKey = rawModel.trim()
        if (!modelKey || /[\0\r\n]/.test(modelKey) || ['__proto__', 'prototype', 'constructor'].includes(modelKey)
          || !isExplicitModelProtocol(rawProtocol)) {
          throw new Error('provider_arguments_invalid')
        }
        cleaned[modelKey] = rawProtocol
      }
      row.modelProtocols = cleaned
      continue
    }
    if (key === 'source') row.source = readCredentialImportSource(entry)
    else if (key === 'target') row.target = readCredentialBrowserTarget(entry)
    else if (key === 'modelAllowlist') {
      if (!Array.isArray(entry) || entry.some(item => typeof item !== 'string' || !item.trim())) throw new Error('provider_model_list_invalid')
    } else if (typeof entry !== 'string' || !entry.trim() || /[\0\r\n]/.test(entry)) throw new Error('provider_arguments_invalid')
  }
  if (action !== 'list' && typeof row.provider !== 'string') throw new Error('provider_required')
  if (action === 'register_generation' && (typeof row.model !== 'string' || typeof row.baseUrl !== 'string'
    || !/^local-[^\s:]+$/u.test(String(row.provider)) || !['image', 'image-edit', 'video', 'model3d', 'audio'].includes(String(row.generationKind)))) {
    throw new Error('provider_arguments_invalid')
  }
  if (typeof row.provider === 'string' && ['__proto__', 'prototype', 'constructor'].includes(row.provider.trim())) throw new Error('provider_id_invalid')
  if (row.authType !== undefined && row.authType !== 'api_key' && row.authType !== 'oauth'
    || row.openaiProtocol !== undefined && !isOpenAIProtocolPreference(row.openaiProtocol)
    || row.requestMode !== undefined && row.requestMode !== 'streaming' && row.requestMode !== 'non_streaming') throw new Error('provider_arguments_invalid')
  if (action === 'select_model' && (typeof row.model !== 'string' || !['session', 'provider_default'].includes(String(row.scope)))) throw new Error('provider_model_selection_invalid')
  if (action === 'cancel_auth' && typeof row.operationId !== 'string' || action === 'logout' && typeof row.credentialId !== 'string') throw new Error('provider_login_identity_required')
  if (row.environmentVariable !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(row.environmentVariable))) throw new Error('provider_environment_name_invalid')
  if (row.environmentVariable !== undefined && row.source !== undefined) throw new Error('provider_credential_source_conflict')
  if (action === 'credential_fields' && row.target === undefined || action === 'verify' && typeof row.model !== 'string') throw new Error('provider_arguments_invalid')
  return { ...row, ...(typeof row.provider === 'string' ? { provider: row.provider.trim() } : {}) } as unknown as ProviderManagementRequest
}
