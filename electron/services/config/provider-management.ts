// SPDX-License-Identifier: MPL-2.0
import { isGeminiTranscribe1Model, isHunyuan3dModel } from '@shared/contracts/modalityRouting'
import { primaryCatalog } from '@shared/providers/catalogSelection'
import { initialCatalogPreset } from '@shared/providers/catalogRecommendations'
import { isChatCatalogModel } from '@shared/providers/modelDirectory'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { parseProviderManagementRequest, type ProviderLoginState, type ProviderManagementResult, type ProviderModelSelection } from '@shared/contracts/providerManagement'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { resolveProviderModelCatalogSelectionMode } from '@shared/providers/providerModelCatalog'
import { isUnreadableProviderRouteEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import type { SettingValue } from '@shared/settings/settingsOperations'
import { ConfigStorePersistenceError, getProviderApiKeyEntries, loadConfig } from './config-store'
import { applyProviderConfiguration, applyProviderOAuthLogin, projectConfigForRenderer, removeProviderOAuthAccount } from './provider-configuration-store'
import { currentServiceConfigurationService } from './service-configuration'
import type { SettingsExecutionContext } from './app-settings-service'
import { isProviderOAuthId } from '../providers/auth/provider-oauth'
import { loginProviderOAuth } from '../providers/auth/provider-oauth-service'
import { currentProviderModelCatalogService } from '../providers/catalog/provider-model-catalog'
import { buildProviderModelSources } from '../providers/catalog/provider-model-catalog-sources'
import type { CredentialFieldInventory, CredentialImportSource } from '@shared/contracts/credentialImport'
import type { BrowserPageTarget } from '@shared/browser/browserPresentation'
import { GOOGLE_VERTEX_PROVIDER_ID, googleVertexBaseUrl, readGoogleVertexServiceAccount, tryReadGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { createGoogleVertexFetch } from '../providers/auth/google-vertex-auth'
import { localEndpoint } from '../providers/local/runtime-options'

export interface ProviderManagementContext extends SettingsExecutionContext {
  readCredentialSource?: (source: CredentialImportSource) => Promise<string>
  inspectCredentialFields?: (target: BrowserPageTarget, selector?: string) => Promise<CredentialFieldInventory>
}

export interface ProviderManagementPorts {
  changed: () => void
  selectModel: (sessionId: string, provider: string, model: string) => ProviderModelSelection
  readSelection: (sessionId: string) => unknown
  login?: typeof loginProviderOAuth
  verify?: (provider: string, model: string, keyId: string | undefined, signal?: AbortSignal, item?: import('@shared/providers/providerModelGovernance').ModelProbe) => Promise<NonNullable<ProviderManagementResult['inference']>>
}
type Login = { state: ProviderLoginState; controller: AbortController }
const json = (value: unknown): SettingValue => JSON.parse(JSON.stringify(value ?? null)) as SettingValue
const READ_ONLY_OR_CANCEL_PROVIDER_ACTIONS = new Set(['list', 'models', 'test', 'inspect', 'credential_fields', 'cancel_auth'])

export function sanitizeProviderManagementError(error: unknown): string {
  if (!(error instanceof Error)) return 'provider_operation_failed'
  const raw = error.message.trim()
  if (!raw) return 'provider_operation_failed'
  return raw
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/("(?:private_key|client_secret|access_token|refresh_token|api_?key)"\s*:\s*")[^"]*"/gi, '$1[REDACTED]"')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|xai-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|ya29\.[0-9A-Za-z._-]+)\b/g, '[REDACTED]')
    .replace(/([?&](?:api_?key|key|token|access_token|refresh_token|client_secret|secret|password|sig|signature)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
}

/** The same configuration/credential/catalog owners as the GUI; this adds agent intent and approval. */
export class ProviderManagementService {
  private readonly logins = new Map<string, Login>()
  constructor(private readonly ports: ProviderManagementPorts) {}

  notifyLibraryChange() { this.ports.changed() }

  private publicProviders(): Record<string, RendererApiProviderConfig> {
    const providers = projectConfigForRenderer(loadConfig()).providers
    return Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
      const apiKeys = provider.apiKeys.map(entry => entry.baseUrlUnavailable || !entry.baseUrl
        ? entry
        : { ...entry, baseUrl: projectWebSourceUrl(entry.baseUrl) ?? '[invalid endpoint]' })
      if (provider.baseUrlUnavailable) return [id, { ...provider, apiKeys }]
      const endpoint = resolveProviderRouteBaseUrl(id, provider.baseUrl)
      return [id, { ...provider, apiKeys, ...(endpoint ? { baseUrl: projectWebSourceUrl(endpoint) ?? '[invalid endpoint]' } : {}) }]
    }))
  }
  async execute(raw: unknown, context: ProviderManagementContext): Promise<ProviderManagementResult> {
    let saved = false
    let writeStarted = false
    try {
      context.assertCurrent()
      const input = parseProviderManagementRequest(structuredClone(raw))
      if (input.action === 'list') return { status: 'completed', providers: this.publicProviders(), logins: [...this.logins.values()].map(login => ({ ...login.state })) }
      const provider = input.provider, before = structuredClone(loadConfig().providers[provider])
      const selectionBefore = input.action === 'select_model' && input.scope === 'session' ? this.ports.readSelection(context.sessionId) : undefined
      if (!['configure', 'register_generation', 'authenticate', 'cancel_auth', 'credential_fields'].includes(input.action) && !before) throw new Error('provider_not_configured')
      if (input.action === 'register_generation') localEndpoint(input.baseUrl)
      if (before?.localRuntime?.engine === 'generation' && (input.action === 'select_model' || input.action === 'verify')) throw new Error('provider_generation_only')
      if (input.action === 'select_model') {
        const catalogEntry = before
          ? currentProviderModelCatalogService()
              ?.snapshot(provider, buildProviderModelSources(provider, before))
              .models.find(entry => entry.id === input.model)
          : undefined
        if (
          isGeminiTranscribe1Model(input.model)
          || isHunyuan3dModel(provider, input.model)
          || !isChatCatalogModel(catalogEntry ?? { id: input.model })
        ) {
          throw new Error('provider_model_not_chat_capable: 该模型仅用于实时语音、转写或媒体生成，不能选为主对话模型；请在语音或多模态设置中配置。')
        }
      }
      if ((input.action === 'configure' || input.action === 'credential') && input.baseUrl !== undefined) {
        const url = new URL(input.baseUrl)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('provider_endpoint_invalid')
      }
      if (input.action === 'configure' && input.authType === 'oauth' && !isProviderOAuthId(provider)) throw new Error('provider_oauth_unavailable')
      if (input.action === 'credential_fields') {
        if (!context.inspectCredentialFields) throw new Error('credential_browser_unavailable')
        const credentialFields = await context.inspectCredentialFields(input.target, input.selector)
        return { status: 'completed', credentialFields }
      }
      if (input.action === 'models' || input.action === 'test') {
        const catalog = currentProviderModelCatalogService()
        if (!catalog) throw new Error('provider_catalog_unavailable')
        const config = loadConfig().providers[provider]!, sources = buildProviderModelSources(provider, config)
        const result = input.action === 'test' ? await catalog.testConnection(provider, sources)
          : await catalog.read(provider, sources, { force: true, modelAllowlistMode: resolveProviderModelCatalogSelectionMode(config.modelAllowlist, config.modelAllowlistMode) })
        return { status: 'completed', [input.action === 'test' ? 'verification' : 'catalog']: result }
      }
      if (input.action === 'cancel_auth') {
        if (!isProviderOAuthId(provider)) throw new Error('provider_oauth_unavailable')
        const login = this.logins.get(input.operationId)
        if (!login || login.state.provider !== provider) throw new Error('provider_login_not_found')
        login.controller.abort(); if (login.state.state === 'authorizing') login.state.state = 'cancelled'
        return { status: 'completed', login: { ...login.state } }
      }
      if (!READ_ONLY_OR_CANCEL_PROVIDER_ACTIONS.has(input.action)) {
        const approval = await context.approve([{ key: `provider.${provider}`, label: `模型渠道 · ${provider}`,
          before: json(this.publicProviders()[provider]), after: json(input) }], false)
        if (!approval.approved) return { status: approval.status === 'cancelled' ? 'cancelled' : 'blocked', message: approval.message ?? 'provider_approval_required' }
      }
      const assertUnchanged = () => {
        context.assertCurrent()
        if (!isDeepStrictEqual(before, loadConfig().providers[provider])) throw new Error('provider_changed_since_review')
      }
      assertUnchanged()
      if (input.action === 'inspect' || input.action === 'save') {
        const { governProviderModel } = await import('./model-governance')
        assertUnchanged()
        const capabilities = await governProviderModel(input)
        if (input.action === 'save') { saved = true; this.ports.changed() }
        return { status: 'completed', capabilities, ...(saved && { configurationSaved: true }) }
      }
      if (input.action === 'verify') {
        if (!this.ports.verify) throw new Error('provider_verification_unavailable')
        const inference = input.item
          ? await this.ports.verify(provider, input.model, input.keyId, context.signal, input.item)
          : await this.ports.verify(provider, input.model, input.keyId, context.signal)
        return { status: 'completed', inference }
      }
      if (input.action === 'register_generation') {
        const endpoint = localEndpoint(input.baseUrl)
        const generationProtocol = input.generationKind === 'audio' ? 'audio' : input.generationKind === 'model3d' ? 'model3d' : 'openai'
        const runtime = before?.localRuntime
        if (before && (runtime?.engine !== 'generation' || runtime.managedPackage || runtime.generationProtocol !== generationProtocol
          || localEndpoint(before.baseUrl) !== endpoint)) throw new Error('provider_generation_conflict')
        if (Object.entries(loadConfig().providers).some(([id, entry]) => id !== provider && typeof entry.baseUrl === 'string'
          && entry.baseUrl.replace(/\/+$/u, '') === endpoint)) throw new Error('provider_endpoint_in_use')
        const models = runtime?.generationModels ?? {}
        const existing = Object.hasOwn(models, input.model) ? models[input.model] : undefined
        if (existing && existing.kind !== input.generationKind) throw new Error('provider_generation_conflict')
        writeStarted = true
        applyProviderConfiguration({ provider, baseUrl: endpoint, ...(input.displayName && { displayName: input.displayName }),
          localRuntime: { engine: 'generation', startup: 'connect', ...runtime, generationProtocol,
            generationModels: { ...models, [input.model]: { enabled: true, ...existing, kind: input.generationKind, ...(input.name && { name: input.name }) } },
          },
        })
        saved = true; this.ports.changed()
        return { status: 'completed', configurationSaved: true, provider: this.publicProviders()[provider] }
      }
      if (input.action === 'configure') {
        const { action: _action, ...patch } = input
        writeStarted = true
        applyProviderConfiguration({ ...patch, ...(patch.modelAllowlist ? { modelAllowlistMode: 'explicit' } : {}) })
        saved = true; this.ports.changed()
        return { status: 'completed', configurationSaved: true, provider: this.publicProviders()[provider], message: '渠道已保存；尚未验证模型推理。' }
      }
      if (input.action === 'credential') {
        const configuredEndpoint = before?.baseUrl
        const current = getProviderApiKeyEntries(before), existing = input.keyId ? current.find(key => key.id === input.keyId) : undefined
        if (input.keyId && !existing) throw new Error('provider_credential_not_found')
        if (isUnreadableProviderRouteEndpoint(existing?.baseUrl) && !input.baseUrl) throw new Error('provider_endpoint_invalid')
        if (isUnreadableProviderRouteEndpoint(configuredEndpoint) && !input.baseUrl && typeof existing?.baseUrl !== 'string') throw new Error('provider_endpoint_invalid')
        const inputService = currentServiceConfigurationService()
        if (input.source && !context.readCredentialSource) throw new Error('credential_source_unavailable')
        if (!input.source && !input.environmentVariable && !inputService) throw new Error('service_credential_input_unavailable')
        const destinationEndpoint = input.baseUrl
          ?? (typeof existing?.baseUrl === 'string' ? existing.baseUrl : undefined)
          ?? (isUnreadableProviderRouteEndpoint(configuredEndpoint) ? undefined : resolveProviderRouteBaseUrl(provider, configuredEndpoint))
        const credential = input.source ? await context.readCredentialSource!(input.source) : input.environmentVariable ? process.env[input.environmentVariable]
          : await inputService!.requestCredential({ title: '模型渠道密钥', destination: `${provider} · ${destinationEndpoint ?? ''}` }, context.signal)
        assertUnchanged()
        if (!credential?.trim()) return { status: input.environmentVariable || input.source ? 'failed' : 'cancelled', message: input.environmentVariable || input.source ? 'provider_credential_source_empty' : 'provider_credential_not_submitted' }
        let importedBaseUrl: string | undefined
        let credentialBaseUrl: string | undefined = input.baseUrl
        if (provider === GOOGLE_VERTEX_PROVIDER_ID) {
          const channelEndpoint = typeof configuredEndpoint === 'string' && configuredEndpoint.trim() ? configuredEndpoint.trim() : undefined
          const location = tryReadGoogleVertexEndpoint(channelEndpoint)?.location ?? 'global'
          if (credential.trim().startsWith('{')) {
            const account = readGoogleVertexServiceAccount(credential)
            if (account.project_id && !credentialBaseUrl) {
              if (!channelEndpoint) {
                importedBaseUrl = googleVertexBaseUrl(account.project_id)
              } else if ((!existing && current.length >= 1) || typeof existing?.baseUrl === 'string') {
                credentialBaseUrl = googleVertexBaseUrl(account.project_id, location)
              }
            }
          } else if (credentialBaseUrl && !channelEndpoint) {
            importedBaseUrl = credentialBaseUrl
          }
          const effectiveEndpoint = credentialBaseUrl
            ?? importedBaseUrl
            ?? (typeof existing?.baseUrl === 'string' ? existing.baseUrl : undefined)
            ?? channelEndpoint
          // Validate the destination and JSON RSA key locally, before persisting either.
          createGoogleVertexFetch(credential, effectiveEndpoint, fetch)
        }
        const keyId = existing?.id ?? randomUUID()
        writeStarted = true
        const initialize = !current.length && !before?.modelPolicy?.selection && !before?.localRuntime
          && before?.modelAllowlistMode !== 'explicit' && !before?.modelAllowlist?.length && !before?.modelAllowlistUnavailable
        applyProviderConfiguration({ provider,
          ...(initialize && { modelPolicy: { ...before?.modelPolicy, selection: {
            preset: initialCatalogPreset(provider, primaryCatalog(provider, credentialBaseUrl ?? importedBaseUrl ?? destinationEndpoint, before?.protocolAdapterId)),
          } } }),
          ...(importedBaseUrl ? { baseUrl: importedBaseUrl } : {}), apiKeyMutations: [{ action: 'replace', id: keyId, apiKey: credential,
          name: input.name ?? existing?.name ?? 'API Key', enabled: existing?.enabled !== false,
          ...(credentialBaseUrl !== undefined ? { baseUrl: credentialBaseUrl } : {}) }], ...(!current.length ? { activeApiKeyId: keyId } : {}) })
        saved = true; this.ports.changed()
        return { status: 'completed', configurationSaved: true, credentialId: keyId, provider: this.publicProviders()[provider] }
      }
      if (input.action === 'select_model') {
        writeStarted = true
        if (input.scope === 'provider_default') applyProviderConfiguration({ provider, model: input.model })
        else {
          if (!isDeepStrictEqual(selectionBefore, this.ports.readSelection(context.sessionId))) throw new Error('provider_selection_changed_since_review')
          const selection = this.ports.selectModel(context.sessionId, provider, input.model)
          saved = true
          return { status: 'completed', configurationSaved: true, selection, effective: 'next_turn' }
        }
        saved = true; this.ports.changed()
        return { status: 'completed', configurationSaved: true, provider: this.publicProviders()[provider], scope: input.scope }
      }
      if (!isProviderOAuthId(provider)) throw new Error('provider_oauth_unavailable')
      if (input.action === 'logout') {
        for (const login of this.logins.values()) if (login.state.provider === provider && login.state.state === 'authorizing') login.controller.abort()
        writeStarted = true
        removeProviderOAuthAccount(provider, input.credentialId)
        saved = true; this.ports.changed()
        return { status: 'completed', configurationSaved: true, provider: this.publicProviders()[provider] }
      }
      const active = [...this.logins.values()].find(login => login.state.provider === provider && login.state.state === 'authorizing')
      if (active) return { status: 'needs_input', login: { ...active.state } }
      const controller = new AbortController(), operationId = randomUUID()
      const login: Login = { controller, state: { provider, operationId, state: 'authorizing' } }
      this.logins.set(operationId, login)
      let credentialsSaved = false
      const safeNotifyChanged = () => {
        try { this.ports.changed() } catch { /* Notification failure does not uncommit OAuth state. */ }
      }
      void (this.ports.login ?? loginProviderOAuth)(provider, { signal: controller.signal,
        beforeCommit: () => {
          controller.signal.throwIfAborted()
        },
        onAuthorizationUrl: url => { login.state.authorizationUrl = url; safeNotifyChanged() },
        onDeviceCode: notice => { login.state.userCode = notice.userCode },
      }).then(credentials => {
        credentialsSaved = true
        controller.signal.throwIfAborted()
        applyProviderOAuthLogin(provider, credentials)
        login.state = { operationId, provider, state: 'completed', credentialId: credentials.credentialId }
        safeNotifyChanged()
      }).catch(error => {
        login.state = { operationId, provider, state: credentialsSaved ? 'completion_unknown' : controller.signal.aborted ? 'cancelled' : 'failed', message: sanitizeProviderManagementError(error) }
      })
      return { status: 'needs_input', login: { ...login.state }, message: '登录已发起；用户完成授权后用 list 核对结果，不会自动重放业务请求。' }
    } catch (error) {
      if (!saved && writeStarted && error instanceof ConfigStorePersistenceError && error.reasonCode === 'config_store_write_failed') {
        return { status: 'completion_unknown', message: 'provider_persistence_unknown: read configuration and credential metadata before retrying' }
      }
      return { status: saved ? 'partial' : context.signal?.aborted ? 'cancelled' : 'failed', configurationSaved: saved, message: sanitizeProviderManagementError(error) }
    }
  }
  dispose() { for (const login of this.logins.values()) login.controller.abort() }
}
let hostService: ProviderManagementService | undefined
export function installProviderManagementService(service: ProviderManagementService) { hostService = service; return () => { if (hostService === service) hostService = undefined; service.dispose() } }
export function currentProviderManagementService() { return hostService }
