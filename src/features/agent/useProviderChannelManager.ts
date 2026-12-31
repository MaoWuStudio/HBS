// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ProviderConfigUpdate, ProviderPromptCacheSettings, RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { primaryCatalog, projectCatalogSelection } from '@shared/providers/catalogSelection'
import { initialCatalogPreset } from '@shared/providers/catalogRecommendations'
import type { ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { channelCacheControls } from '@shared/providers/promptCacheOptions'
import { effectiveOpenAIChatCacheTtl } from '@shared/providers/openaiPromptCacheTtl'
import type { ExplicitModelProtocol } from '@shared/providers/openaiProtocol'
import { resolveProviderModelCatalogEnabledIds, resolveProviderModelCatalogSelectionMode } from '@shared/providers/providerModelCatalog'
import {
  resolveProviderRouteBaseUrl,
  UNREADABLE_PROVIDER_ROUTE_ENDPOINT,
  type ProviderRouteEndpoint,
} from '@shared/providers/providerDefaults'
import { providerRequestEndpointKey, type EndpointProviderRequestModes } from '@shared/providers/providerRequestMode'
import { buildProviderApiKeyMutations, createApiKeyDraft, getPersistableApiKeys, normalizeApiKeyDrafts, type ApiKeyDraft } from '@/features/configuration/components/apiConfigCredentialDrafts'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { singleChatDeployment } from './firstRunModelSelection'
import { useProviderQuotas } from './useProviderQuotas'
import { useProviderModelCatalog } from '@/hooks/useProviderModelCatalog'
import { googleVertexBaseUrl, resolveProviderCredentialRouteBaseUrl, tryReadGoogleVertexEndpoint, validateProviderCredentialRouteChanges } from '@shared/providers/googleVertex'
import { oauthOwner, type ProviderOAuthLoginMethod } from '@shared/providers/providerOAuth'
import { useProviderOAuthLogin } from '@/hooks/useProviderOAuthLogin'
import { subscriptionPreset, subscriptionRoute } from '@shared/providers/subscriptionPresets'
import { useWorkbenchStore } from '@/store'
import type { ChannelImport } from './channelImport'
import { channelIconThumbnail } from './channelIconThumbnail'

function canonicalizeModelProtocols(
  map: Readonly<Record<string, ExplicitModelProtocol>> | undefined,
): Record<string, ExplicitModelProtocol> {
  if (!map) return {}
  return Object.fromEntries(
    Object.entries(map).sort(([left], [right]) => left.localeCompare(right)),
  )
}

function editConfig(provider: string, config: RendererApiProviderConfig, name: string) {
  return {
    name: config.displayName ?? name, customIcon: config.customIcon ?? null, url: config.baseUrlUnavailable ? '' : resolveProviderRouteBaseUrl(provider, config.baseUrl) ?? '',
    importedModel: undefined as string | undefined,
    keys: normalizeApiKeyDrafts(config, provider, name), deleted: [] as string[],
    accounts: config.oauthAccounts ?? [], activeKeyId: config.activeApiKeyId ?? config.apiKeys[0]?.id ?? '',
    activeAccountId: config.activeOAuthCredentialId ?? config.oauthAccounts?.[0]?.id ?? '',
    mode: config.keyRotationMode ?? 'manual',
    pool: { ...config.credentialPool, lowQuotaAvoidance: config.credentialPool?.lowQuotaAvoidance ?? true, thresholdPercent: config.credentialPool?.thresholdPercent ?? 5 },
    allowlist: config.modelAllowlist, allowlistMode: config.modelAllowlistMode,
    policy: config.modelPolicy ?? {} as ProviderModelPolicy,
    maxOutputTokens: config.maxTokens?.toString() ?? '',
    openaiProtocol: config.openaiProtocol ?? 'auto',
    modelProtocols: canonicalizeModelProtocols(config.modelProtocols),
    protocolAdapterId: config.protocolAdapterIdUnavailable ? null : config.protocolAdapterId ?? '',
    openaiPromptCacheTtl: config.openaiPromptCacheTtl ?? '30m',
    openaiChatPromptCacheTtl: effectiveOpenAIChatCacheTtl(config),
    metaPromptCacheRetention: config.metaPromptCacheRetention ?? 'default',
    openaiPromptCacheRetention: config.openaiPromptCacheRetention ?? 'default',
    anthropicPromptCacheTtl: config.anthropicPromptCacheTtl ?? '5m',
    anthropicThinkingTitles: config.anthropicThinkingTitles === true,
    anthropicResumptionTokens: config.anthropicResumptionTokens?.toString() ?? '',
    kimiPromptCacheTtl: config.kimiPromptCacheTtl ?? '5m',
    kimiChatPromptCacheTtl: config.kimiChatPromptCacheTtl ?? '5m',
    kimiMessagesPromptCacheTtl: config.kimiMessagesPromptCacheTtl ?? '5m',
    qwenPromptCacheTtl: config.qwenPromptCacheTtl ?? 'default',
    qwenKimiPromptCacheTtl: config.qwenKimiPromptCacheTtl ?? 'default',
    geminiCacheWritesEnabled: config.geminiCacheWritesEnabled !== false,
    requestModes: { ...config.requestModesByEndpoint } as EndpointProviderRequestModes,
  }
}
type ProviderChannelDraft = ReturnType<typeof editConfig>
type Catalog = Awaited<ReturnType<typeof window.workbench.readProviderModelCatalog>>
type Connection = Awaited<ReturnType<typeof window.workbench.testProviderConnection>>
type ConnectionTest = { token: symbol; result?: Connection }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

export function useProviderChannelManager(options: {
  provider: string; config: RendererApiProviderConfig; name: string; fresh?: boolean
  models: readonly { modelId: string }[]
  resolveId: (name: string) => string; onSaved: (id: string, config: RendererApiProviderConfig) => void
}) {
  const text = usePrototypeText()
  const [provider, setProvider] = useSectionDraft('provider', options.provider)
  const [saved, setSaved] = useSectionDraft('saved', options.config)
  const [fresh, setFresh] = useSectionDraft('fresh', Boolean(options.fresh))
  const [draft, setDraft] = useSectionDraft('draft', () => editConfig(provider, saved, options.name))
  const [keyEditor, setKeyEditorId] = useSectionDraft<string | null>('keyEditor', null)
  const [keyBeforeEdit, setKeyBeforeEdit] = useSectionDraft<ApiKeyDraft | null>('keyBeforeEdit', null)
  const setKeyEditor = (id: string | null) => { setKeyEditorId(id); setKeyBeforeEdit(draft.keys.find(key => key.id === id) ?? null) }
  const [busy, setBusy] = useSectionDraft('busy', false)
  const busyRef = useSectionDraftRef('channel.busy', false)
  const [error, setError] = useSectionDraft('error', '')
  const authentication = useProviderOAuthLogin(oauthOwner(provider) ?? provider)
  const { catalog: savedCatalog, refresh: refreshSavedCatalog } = useProviderModelCatalog(fresh ? undefined : provider, 'cached')
  const [preview, setPreview] = useState<Catalog | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [connectionTests, setConnectionTests] = useState<ReadonlyMap<string | undefined, ConnectionTest>>(() => new Map())
  const generation = useRef(0)
  const catalogRequest = useRef(0)
  const hasChanges = JSON.stringify(draft) !== JSON.stringify(editConfig(provider, saved, options.name))
  const dirty = fresh || hasChanges
  const oauth = saved.authType === 'oauth' || provider === 'openai-codex'
  const nativeApi = !oauth && draft.protocolAdapterId === '' && !(saved.baseUrlUnavailable && !draft.url.trim())
  const quotas = useProviderQuotas(!fresh, saved, provider, 'cached')
  const invalidatePreview = () => { ++generation.current; ++catalogRequest.current; setPreview(null); setCatalogLoading(false); setCatalogError(''); setConnectionTests(new Map()) }
  const patch = (update: Partial<ProviderChannelDraft>) => {
    setError('')
    if (update.mode !== undefined || update.accounts !== undefined || update.name !== undefined || update.url !== undefined || update.keys !== undefined || update.activeKeyId !== undefined || update.activeAccountId !== undefined || update.openaiProtocol !== undefined || update.protocolAdapterId !== undefined) invalidatePreview()
    setDraft(current => ({ ...current, ...update }))
  }
  const patchKey = (id: string, update: Partial<ApiKeyDraft>) => {
    setError('')
    invalidatePreview()
    setDraft(current => ({ ...current, keys: current.keys.map(key => key.id === id ? { ...key, ...update } : key) }))
  }
  const importChannel = (input: ChannelImport) => {
    if (!fresh || oauth || busyRef.current) return
    // Always start a new custom channel. Never reuse the selected preset's credentials or routes.
    const empty: RendererApiProviderConfig = { apiKeys: [], legacyContextWindowOverridesPresent: false }
    const key = input.apiKey ? { ...createApiKeyDraft('custom', input.name, 1, true), apiKey: input.apiKey } : undefined
    invalidatePreview()
    setKeyEditor(null)
    setError('')
    setProvider('custom')
    setSaved(empty)
    setDraft({
      ...editConfig('custom', empty, input.name), url: input.baseUrl, openaiProtocol: input.protocol,
      keys: key ? [key] : [], activeKeyId: key?.id ?? '', importedModel: input.model,
    })
  }
  const importVertexKey = (id: string, apiKey: string, projectId?: string) => {
    setError('')
    invalidatePreview()
    setDraft(current => {
      const channelUrl = current.url.trim()
      const target = current.keys.find(key => key.id === id)
      const bindKeyEndpoint = Boolean(projectId && channelUrl && (current.keys.length > 1 || Boolean(target?.baseUrl?.trim())))
      const location = tryReadGoogleVertexEndpoint(channelUrl)?.location ?? 'global'
      return {
        ...current,
        keys: current.keys.map(key => key.id === id ? {
          ...key,
          apiKey,
          serviceAccountProjectId: projectId,
          ...(bindKeyEndpoint && projectId ? { baseUrl: googleVertexBaseUrl(projectId, location), baseUrlUnavailable: undefined } : {}),
        } : key),
        // An import can fill an empty endpoint, but must not replace a chosen project/region.
        url: channelUrl || !projectId ? current.url : googleVertexBaseUrl(projectId),
      }
    })
  }
  const loadSavedCatalog = useCallback(async (force = false) => {
    const request = ++catalogRequest.current
    setCatalogLoading(true); setCatalogError('')
    try {
      await refreshSavedCatalog(force)
    } catch (failure) { if (request === catalogRequest.current) setCatalogError(errorText(failure)) }
    finally { if (request === catalogRequest.current) setCatalogLoading(false) }
  }, [refreshSavedCatalog])
  useEffect(() => {
    return () => { ++catalogRequest.current; ++generation.current }
  }, [])

  const resolveDraftEndpoint = (key: ApiKeyDraft | undefined): string => {
    if (oauth || !key) return draft.url
    if (key.baseUrlUnavailable && !key.baseUrl?.trim()) return ''
    const channelBaseUrl = saved.baseUrlUnavailable && !draft.url.trim() ? undefined : draft.url
    if (saved.baseUrlUnavailable && !draft.url.trim() && !key.baseUrl?.trim() && provider !== 'google-vertex') {
      return ''
    }
    try {
      return resolveProviderCredentialRouteBaseUrl({
        provider,
        channelBaseUrl,
        credential: key,
        credentialCount: draft.keys.length,
      }) ?? draft.url
    } catch {
      return key.baseUrl?.trim() || draft.url
    }
  }
  const scopePreview = useMemo(() => {
    const previous = editConfig(provider, saved, options.name)
    const select = (value: ProviderChannelDraft) => {
      const items = oauth ? value.accounts : value.keys
      return { ids: items.filter(item => item.enabled !== false).map(item => item.id),
        pool: value.mode !== 'manual', active: (oauth ? value.activeAccountId : value.activeKeyId) || undefined }
    }
    const scope = select(draft), last = select(previous)
    if (fresh || !scope.ids.length || scope.ids.some(id => !last.ids.includes(id))
      || JSON.stringify(scope) === JSON.stringify(last)) return
    return scope
  }, [provider, saved, options.name, oauth, draft.keys, draft.accounts, draft.mode, draft.activeKeyId, draft.activeAccountId, fresh])
  const [projected, setProjected] = useState<{ scope: typeof scopePreview; value: Catalog }>()
  useEffect(() => {
    if (!scopePreview || !window.workbench?.readProviderModelCatalog) return
    let current = true
    void window.workbench.readProviderModelCatalog({ provider, cachedOnly: true, scopePreview })
      .then(value => { if (current) setProjected({ scope: scopePreview, value }) })
      .catch(failure => { if (current) setCatalogError(errorText(failure)) })
    return () => { current = false }
  }, [provider, scopePreview, savedCatalog])
  const catalog = preview ?? (scopePreview && projected?.scope === scopePreview ? projected.value : savedCatalog)
  const effectiveKeys = oauth ? [] : draft.keys.filter(key => key.enabled &&
    (draft.mode !== 'manual' || !draft.activeKeyId || key.id === draft.activeKeyId))
  const direct = (!hasChanges && catalog?.direct !== undefined) ? catalog.direct : !saved.baseUrlUnavailable && (effectiveKeys.length
    ? effectiveKeys.every(key => !key.baseUrlUnavailable && primaryCatalog(provider, resolveDraftEndpoint(key), draft.protocolAdapterId))
    : primaryCatalog(provider, draft.url.trim(), draft.protocolAdapterId))
  const explicitList = resolveProviderModelCatalogSelectionMode(draft.allowlist, draft.allowlistMode) === 'explicit'
  const preset = initialCatalogPreset(provider, direct)
  const selectedPolicy = useMemo<ProviderModelPolicy>(() => {
    if (explicitList || draft.policy.selection || saved.localRuntime) return draft.policy
    if (draft.policy.autoInclude || fresh || !saved.apiKeys.length && !saved.oauthConfigured && direct) {
      return { ...draft.policy, selection: { preset: draft.policy.autoInclude && direct && !fresh ? 'current' : preset } }
    }
    return draft.policy
  }, [explicitList, draft.policy, saved, direct, fresh, preset])
  const candidates = useMemo(() => catalog?.models ?? options.models.map(item => ({ id: item.modelId })),
    [catalog, options.models])
  const selection = !explicitList ? selectedPolicy.selection : undefined
  const selectionFor = (next: string[]) => selection
    ? { policy: { ...selectedPolicy, selection: projection.edit(enabledIds, next) } }
    : { allowlist: next, allowlistMode: 'explicit' as const }
  const projection = useMemo(() => projectCatalogSelection(provider, candidates, selectedPolicy, direct, saved.defaultModel),
    [provider, candidates, selectedPolicy, direct, saved.defaultModel])
  // The rules editor previews the same complete selection that feeds the catalog and cache controls.
  const projectDefaultIds = useCallback((rules: ProviderModelPolicy['autoInclude'], reset = false) => {
    return projectCatalogSelection(provider, candidates, { ...draft.policy, autoInclude: rules,
      selection: reset || !selection ? { preset } : selection }, direct, saved.defaultModel).enabled
  }, [candidates, provider, direct, selection, draft.policy, saved.defaultModel, preset])
  const enabledIds = useMemo(() => explicitList ? [...new Set(draft.allowlist)] : selection ? projection.enabled
    : catalog?.defaultModelIds ?? catalog?.enabledModelIds ?? resolveProviderModelCatalogEnabledIds({ models: candidates }),
  [explicitList, draft.allowlist, selection, projection, catalog, candidates])
  const suggestion = !direct && !explicitList && !enabledIds.length && !saved.defaultModel && !draft.importedModel
    ? singleChatDeployment(catalog, selectedPolicy) : undefined
  const changeSelection = (ids: string[], freeze = false) => patch(freeze
    ? { allowlist: ids, allowlistMode: 'explicit', policy: { ...draft.policy, selection: undefined } }
    : selectionFor(ids))
  const applyRules = (autoInclude: ProviderModelPolicy['autoInclude'], reset: boolean) => patch({
    ...(reset ? { allowlist: [], allowlistMode: 'implicit' } : {}),
    policy: { ...draft.policy, autoInclude, selection: reset || !selection ? { preset } : selection },
  })
  const cacheControls = useMemo(() => {
    if (!nativeApi) return []
    const targets = enabledIds.length || explicitList ? enabledIds : [saved.defaultModel]
    return channelCacheControls(provider, targets, {
      ...draft, authType: saved.authType, baseUrl: draft.url.trim(), apiKeys: draft.keys, apiKeysUnavailable: saved.apiKeysUnavailable,
      activeApiKeyId: draft.activeKeyId, keyRotationMode: draft.mode,
    })
  }, [enabledIds, explicitList, draft, nativeApi, provider, saved])
  const requestInput = (keyId?: string) => {
    const key = draft.keys.find(item => item.id === (keyId ?? draft.activeKeyId))
    const baseUrl = resolveDraftEndpoint(key)
    if (subscriptionPreset(provider) && (!subscriptionRoute(provider, draft.url) || !subscriptionRoute(provider, baseUrl))) {
      throw new Error(text('服务地址与订阅套餐不匹配，请使用套餐专属地址。'))
    }
    const protocol = draft.protocolAdapterId ? 'auto' : draft.openaiProtocol
    const savedProtocol = saved.protocolAdapterId ? 'auto' : saved.openaiProtocol ?? 'auto'
    return { provider, ...((dirty || keyId) ? { draft: {
      baseUrl,
      ...(protocol !== savedProtocol ? { openaiProtocol: protocol } : {}),
      ...(oauth ? { oauthCredentialId: draft.activeAccountId || undefined }
        : key?.apiKey.trim() ? { apiKey: key.apiKey.trim() } : key?.configured ? { keyId: key.id } : {}),
    } } : {}) }
  }
  const adapterChanged = draft.protocolAdapterId !== (saved.protocolAdapterIdUnavailable ? null : saved.protocolAdapterId ?? '')
  const refreshCatalog = async () => {
    if (adapterChanged) return
    if (!dirty || !fresh && !keyEditor && draft.url === editConfig(provider, saved, options.name).url
      && draft.openaiProtocol === (saved.openaiProtocol ?? 'auto')
      && !draft.keys.some(key => key.apiKey.trim())) { await loadSavedCatalog(true); return }
    const request = ++catalogRequest.current, version = generation.current
    setCatalogLoading(true); setCatalogError('')
    try {
      const result = await window.workbench.readProviderModelCatalog({ ...requestInput(), force: true })
      if (request === catalogRequest.current && version === generation.current) setPreview(result)
    } catch (failure) { if (request === catalogRequest.current && version === generation.current) setCatalogError(errorText(failure)) }
    finally { if (request === catalogRequest.current) setCatalogLoading(false) }
  }
  const testConnection = async (keyId?: string) => {
    if (adapterChanged) return
    const version = generation.current
    const token = Symbol()
    setConnectionTests(current => new Map(current).set(keyId, { token }))
    let result: Connection
    try {
      result = await window.workbench.testProviderConnection({ ...requestInput(keyId), force: true })
    } catch (failure) { result = { success: false, message: errorText(failure), checkedAt: Date.now() } }
    if (version === generation.current) {
      setConnectionTests(current => current.get(keyId)?.token === token
        ? new Map(current).set(keyId, { token, result }) : current)
    }
  }
  const connectionFor = (keyId?: string) => {
    const test = connectionTests.get(keyId)
    return { testing: Boolean(test && !test.result), result: test?.result ?? null }
  }
  const run = async (action: () => Promise<void>) => {
    if (busyRef.current) return
    busyRef.current = true; setBusy(true); setError('')
    try { await action() } catch (failure) { const message = errorText(failure); setError(message.includes('config_api_key_duplicate_credential') ? text('重复密钥：此凭据已存在，请使用已有密钥。') : message) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const refreshModelsAfterSave = () => {
    const version = generation.current
    void refreshAvailableModels(false).catch(failure => {
      if (version === generation.current) setCatalogError(errorText(failure))
    })
  }
  const savedEndpoint = saved.baseUrlUnavailable ? UNREADABLE_PROVIDER_ROUTE_ENDPOINT : saved.baseUrl
  const validateKeyRoutes = (id: string, baseUrl: ProviderRouteEndpoint | undefined, apiKeys: ApiKeyDraft[]) => {
    if (oauth) return
    try {
      validateProviderCredentialRouteChanges(id,
        { baseUrl: savedEndpoint, apiKeys: fresh ? [] : normalizeApiKeyDrafts(saved, provider, options.name) },
        { baseUrl, apiKeys })
    } catch {
      if (subscriptionPreset(id)) throw new Error(text('服务地址与订阅套餐不匹配，请使用套餐专属地址。'))
      throw new Error(text('请填写渠道服务地址，或为启用的密钥设置凭据服务地址。'))
    }
  }
  const save = (useModel?: { modelId: string; enabledIds: readonly string[]; onUsed?: () => void }) => run(async () => {
    const targetSessionId = useWorkbenchStore.getState().currentSessionId
    const name = draft.name.trim(), url = draft.url.trim()
    const keys = getPersistableApiKeys(draft.keys)
    if (!name || (fresh && provider === 'custom' && !url && !keys.some(key => key.enabled))) throw new Error(text('填写服务商名称与端点地址。'))
    if (draft.keys.some(key => !key.configured && !key.apiKey.trim())) throw new Error(text('请填写新密钥，或取消添加。'))
    const id = fresh && provider === 'custom' ? options.resolveId(name) : provider
    validateKeyRoutes(id, saved.baseUrlUnavailable && !url ? savedEndpoint : url, keys)
    const previous = editConfig(provider, saved, options.name)
    const accountsChanged = JSON.stringify(draft.accounts) !== JSON.stringify(previous.accounts)
    const keysChanged = draft.deleted.length > 0 || JSON.stringify(draft.keys) !== JSON.stringify(previous.keys)
    const applied = useModel ? { ...draft, ...selectionFor([...new Set([...useModel.enabledIds, useModel.modelId])]) }
      : { ...draft, policy: selectedPolicy }
    const { allowlist, allowlistMode } = applied
    const policy = fresh && draft.importedModel && applied.policy.selection ? {
      ...applied.policy, selection: projection.edit(enabledIds, [...enabledIds, draft.importedModel], applied.policy.selection),
    } : applied.policy
    const modelSelectionChanged = allowlistMode !== previous.allowlistMode
      || JSON.stringify(allowlist) !== JSON.stringify(previous.allowlist)
    const maxOutputTokens = draft.maxOutputTokens.trim() === '' ? null : Number(draft.maxOutputTokens)
    const resumptionChanged = id === 'anthropic' && draft.anthropicResumptionTokens !== previous.anthropicResumptionTokens
    const resumptionTokens = draft.anthropicResumptionTokens.trim() === '' ? null : Number(draft.anthropicResumptionTokens)
    if (resumptionChanged && resumptionTokens !== null && (!Number.isSafeInteger(resumptionTokens) || resumptionTokens <= 0)) {
      throw new Error(text('请输入正整数作为最大输出令牌数。'))
    }
    if (draft.maxOutputTokens !== previous.maxOutputTokens && maxOutputTokens !== null
      && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)) {
      throw new Error(text('请输入正整数作为最大输出令牌数。'))
    }
    if (Object.values(draft.policy.maxTokensByModel ?? {}).some(n => !Number.isSafeInteger(n) || n <= 0)) {
      throw new Error(text('请输入正整数作为最大输出令牌数。'))
    }
    const endpointUnavailable = saved.baseUrlUnavailable && !url
    const endpointKey = endpointUnavailable ? undefined : providerRequestEndpointKey(id, url)
    const mode = endpointKey ? draft.requestModes[endpointKey] : undefined
    const cacheChanges: ProviderPromptCacheSettings = {}
    for (const { route } of cacheControls) {
      const field = route.field
      if (draft[field] !== previous[field]) Object.assign(cacheChanges, { [field]: draft[field] })
    }
    const update: ProviderConfigUpdate = {
      ...cacheChanges,
      ...(resumptionChanged ? { anthropicResumptionTokens: resumptionTokens } : {}),
      ...(id === 'anthropic' && draft.anthropicThinkingTitles !== previous.anthropicThinkingTitles
        ? { anthropicThinkingTitles: draft.anthropicThinkingTitles } : {}),
      provider: id, displayName: name,
      ...(draft.customIcon !== previous.customIcon ? { customIcon: draft.customIcon } : {}),
      ...(endpointUnavailable ? {} : { baseUrl: url }), authType: oauth ? 'oauth' : 'api_key',
      ...(fresh && draft.importedModel && (allowlistMode !== 'explicit' || allowlist?.includes(draft.importedModel))
        ? { model: draft.importedModel } : {}),
      ...(draft.openaiProtocol !== previous.openaiProtocol ? { openaiProtocol: draft.openaiProtocol } : {}),
      ...(JSON.stringify(canonicalizeModelProtocols(draft.modelProtocols)) !== JSON.stringify(canonicalizeModelProtocols(previous.modelProtocols))
        ? { modelProtocols: canonicalizeModelProtocols(draft.modelProtocols) } : {}),
      ...(draft.protocolAdapterId !== previous.protocolAdapterId ? { protocolAdapterId: draft.protocolAdapterId || null } : {}),
      ...(endpointKey && mode !== undefined && mode !== previous.requestModes[endpointKey] ? { requestMode: mode } : {}),
      keyRotationMode: draft.mode, credentialPool: draft.pool,
      ...(oauth ? {
        ...(accountsChanged ? { oauthAccounts: draft.accounts.map(({ id: accountId, name: accountName, enabled }) => ({ id: accountId, name: accountName, enabled })) } : {}),
        ...(draft.activeAccountId && draft.activeAccountId !== previous.activeAccountId ? { activeOAuthCredentialId: draft.activeAccountId } : {}),
      } : {
        ...(keysChanged ? { apiKeyMutations: buildProviderApiKeyMutations(keys), apiKeyOrder: keys.map(key => key.id), deletedApiKeyIds: draft.deleted } : {}),
        ...(draft.activeKeyId && draft.activeKeyId !== previous.activeKeyId ? { activeApiKeyId: draft.activeKeyId } : {}),
      }),
      ...(modelSelectionChanged && allowlist !== undefined ? { modelAllowlist: allowlist } : {}),
      ...(modelSelectionChanged && allowlistMode !== undefined ? { modelAllowlistMode: allowlistMode } : {}),
      ...(JSON.stringify(policy) !== JSON.stringify(previous.policy) ? { modelPolicy: policy } : {}),
      ...(draft.maxOutputTokens !== previous.maxOutputTokens ? { maxTokens: maxOutputTokens } : {}),
    }
    const config = await window.workbench.updateConfig(update)
    invalidatePreview(); ++catalogRequest.current
    setProvider(id); setSaved(config); setDraft(editConfig(id, config, name)); setFresh(false); setKeyEditor(null)
    setCatalogLoading(false); setCatalogError('')
    options.onSaved(id, config)
    // The Host reads/promotes the saved source; a preview is never installed as application state.
    if (id === provider && !fresh) void loadSavedCatalog()
    if (useModel) {
      await refreshAvailableModels(false)
      const store = useWorkbenchStore.getState()
      if (store.currentSessionId !== targetSessionId) return
      const outcome = await store.selectModelAndWait(`api_${id}::${useModel.modelId}`)
      if (outcome === 'unavailable') throw new Error(text('模型已保存，请回到聊天选择模型。'))
      if (outcome === 'selected') useModel.onUsed?.()
    } else refreshModelsAfterSave()
  })
  const saveKeys = () => run(async () => {
    if (draft.keys.some(key => !key.configured && !key.apiKey.trim())) throw new Error(text('请填写新密钥，或取消添加。'))
    if (fresh) { setKeyEditor(null); return }
    const keys = getPersistableApiKeys(draft.keys)
    const autoVertexBaseUrl = provider === 'google-vertex' && !savedEndpoint && draft.url.trim()
      ? draft.url.trim()
      : undefined
    validateKeyRoutes(provider, autoVertexBaseUrl ?? savedEndpoint, keys)
    const savedOrder = saved.apiKeys.filter(key => keys.some(item => item.id === key.id)).map(key => key.id)
    const config = await window.workbench.updateConfig({
      provider,
      ...(!saved.apiKeys.length && direct && !explicitList && !saved.modelPolicy?.selection && !saved.localRuntime
        && { modelPolicy: { ...saved.modelPolicy, selection: { preset } } }),
      ...(autoVertexBaseUrl ? { baseUrl: autoVertexBaseUrl } : {}),
      apiKeyMutations: buildProviderApiKeyMutations(keys), deletedApiKeyIds: draft.deleted,
      apiKeyOrder: [...savedOrder, ...keys.filter(key => !savedOrder.includes(key.id)).map(key => key.id)],
      ...(saved.activeApiKeyId && keys.some(key => key.id === saved.activeApiKeyId) ? { activeApiKeyId: saved.activeApiKeyId } : {}),
    })
    const nextKeys = normalizeApiKeyDrafts(config, provider, config.displayName ?? options.name)
    invalidatePreview(); setSaved(config); setKeyEditor(null)
    // Rebase only credentials. Pending connection and strategy edits remain local.
    setDraft(current => ({ ...current,
      policy: current.policy.selection || !config.modelPolicy?.selection ? current.policy : { ...current.policy, selection: config.modelPolicy.selection },
      keys: current.keys.flatMap(key => nextKeys.filter(savedKey => savedKey.id === key.id)), deleted: [],
      activeKeyId: nextKeys.some(key => key.id === current.activeKeyId) ? current.activeKeyId : config.activeApiKeyId ?? '',
    }))
    options.onSaved(provider, config)
    void loadSavedCatalog(); refreshModelsAfterSave()
  })
  const cancel = () => { invalidatePreview(); setDraft(editConfig(provider, saved, options.name)); setKeyEditor(null); setError(''); setCatalogError('') }
  const addKey = () => {
    const key = createApiKeyDraft(provider, draft.name || text('自定义'), draft.keys.length + 1, true)
    patch({ keys: [...draft.keys, key], activeKeyId: draft.activeKeyId || key.id }); setKeyEditor(key.id)
  }
  const removeKey = (id: string) => {
    const keys = draft.keys.filter(key => key.id !== id)
    patch({ keys, deleted: saved.apiKeys.some(key => key.id === id) ? [...new Set([...draft.deleted, id])] : draft.deleted,
      activeKeyId: draft.activeKeyId === id ? keys[0]?.id ?? '' : draft.activeKeyId })
    setKeyEditor(null)
  }
  const cancelKey = () => {
    if (!keyEditor) return
    if (keyBeforeEdit?.configured) { patchKey(keyEditor, keyBeforeEdit); setKeyEditor(null) }
    else removeKey(keyEditor)
  }
  const login = async (method?: ProviderOAuthLoginMethod) => {
    if (busyRef.current || authentication.pending) return
    setError('')
    const attempt = await authentication.login(method)
    if (!attempt) return
    try {
      const config = (await window.workbench.loadConfig()).providers[provider]
      if (!attempt.isCurrent()) return
      if (!config) throw new Error(text('尚未取得登录后的渠道配置。'))
      setSaved(config); setFresh(false); options.onSaved(provider, config)
      setDraft(current => ({ ...current,
        policy: current.policy.selection || !config.modelPolicy?.selection ? current.policy : { ...current.policy, selection: config.modelPolicy.selection },
        accounts: [...current.accounts.filter(account => config.oauthAccounts?.some(item => item.id === account.id)).map(account => ({ ...config.oauthAccounts!.find(item => item.id === account.id)!, name: account.name, enabled: account.enabled })), ...(config.oauthAccounts ?? []).filter(account => !current.accounts.some(item => item.id === account.id))],
        activeAccountId: current.activeAccountId || config.activeOAuthCredentialId || '',
      }))
      await loadSavedCatalog(true); await refreshAvailableModels(false)
    } catch (failure) { if (attempt.isCurrent()) setError(errorText(failure)) }
  }
  const removeAccount = (id: string) => run(async () => {
    const owner = oauthOwner(provider)
    if (!owner) return
    const config = await window.workbench.removeProviderOAuthAccount(owner, id)
    setSaved(config); options.onSaved(provider, config)
    setDraft(current => ({ ...current, accounts: current.accounts.filter(account => account.id !== id), activeAccountId: current.activeAccountId === id ? config.activeOAuthCredentialId ?? '' : current.activeAccountId }))
    await refreshAvailableModels(false)
  })
  const pickCustomIcon = async (file: File) => {
    if (busyRef.current) return
    setError('')
    try {
      const thumbnail = await channelIconThumbnail(file)
      setDraft(current => ({ ...current, customIcon: thumbnail }))
    } catch {
      setError(text('无法读取这张图片，请选择其他图片。'))
    }
  }
  const resetCustomIcon = () => {
    if (busyRef.current) return
    setError('')
    setDraft(current => ({ ...current, customIcon: null }))
  }
  return { provider, saved, fresh, draft, dirty, hasChanges, oauth, patch, patchKey, pickCustomIcon, resetCustomIcon, importVertexKey, importChannel, keyEditor, setKeyEditor, addKey, removeKey, cancelKey,
    busy, error, authentication, save, saveKeys, cancel, login, removeAccount, quotas,
    catalog, suggestion, savedCatalog, catalogPreview: preview !== null, catalogLoading, catalogError, refreshCatalog, enabledIds, explicitList, projectDefaultIds, changeSelection, applyRules, selectedPolicy,
    hasRecommendations: preset === 'recommended',
    adapterChanged, connectionFor, testConnection, cacheControls }
}
