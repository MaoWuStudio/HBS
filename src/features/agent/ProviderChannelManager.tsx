// SPDX-License-Identifier: MPL-2.0
import { subscriptionPreset } from '@shared/providers/subscriptionPresets'
import { chatRouteParameters } from '@shared/providers/capabilities/resolve'
import { isBailianTokenPlanEndpoint } from '@shared/providers/capabilities/qwen'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { ModelDirectoryActions } from './ModelDirectoryActions'
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import {
  allowedChannelProtocolPreferences,
  allowedExplicitModelProtocols,
  resolveAutoChannelProtocolMode,
  resolveEffectiveChannelProtocolPreference,
  supportsByModelProtocolSelection,
  supportsModelProtocolOverrides,
  supportsGoogleProtocolSelection,
  type ExplicitModelProtocol,
} from '@shared/providers/openaiProtocol'
import { GoogleProtocolInfo, ProviderProtocolSelect } from '@/features/configuration/components/ProviderProtocolSelect'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { isOfficialAnthropicMessagesBaseUrl, isOfficialGoogleGenerateContentBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl, OFFICIAL_API_PROVIDER_PRESETS, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import { isLiveVoiceProviderId, isLocalLiveChannelId } from '@shared/contracts/voiceRouting'
import { LiveModelProfileDialog } from './LiveModelProfileDialog'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { parseProviderRequestMode, providerRequestEndpointKey } from '@shared/providers/providerRequestMode'
import { ArrowUp, Check, Copy, Pencil, Trash2, X } from 'lucide-react'
import { previewDirectModelRoute } from '@shared/providers/directModelProtocol'
import { isStockPlaceholderAgentRoute, type AgentProfile } from '@shared/agents/agentProfiles'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { findCredentialQuotaChannel, type ProviderQuotaChannel } from '@shared/providers/providerQuota'
import type { ModelOption } from '@/store'
import { useWorkbenchStore } from '@/store'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import type { ApiKeyDraft } from '@/features/configuration/components/apiConfigCredentialDrafts'
import { maskProviderApiKey } from '@shared/providers/providerApiKeyPreview'
import { useI18n } from '@/i18n/I18nProvider'
import { CredentialStorageNotice } from './CredentialStorageNotice'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ChannelManagerTemplate, type ChannelManagerTab } from '@/frontends/default/templates/ChannelManagerTemplate'
import { PrototypeApiModelSelection, useChannelCatalogView } from './PrototypeApiModelSelection'
import { ChannelCacheSettings } from './ChannelCacheSettings'
import { ChannelEndpointField, VertexProjectChanges } from './ChannelEndpointField'
import { ChannelAdvice, ChannelError, ChannelTestButton, ConnectionFailure } from './ChannelFeedback'
import { ChannelImportDialog } from './ChannelImportDialog'
import { presentProviderQuota } from './providerQuotaPresentation'
import { useProviderChannelManager } from './useProviderChannelManager'
import { ProviderProtocolAdapterField } from './ProviderProtocolAdapterField'
import { GOOGLE_VERTEX_PROVIDER_ID, resolveProviderCredentialRouteBaseUrl, tryReadGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { ModelCapabilityDialog } from './ModelCapabilityDialog'
import { ChannelImpact } from './ChannelImpact'
import { ProviderCredentialEditor } from './ProviderCredentialEditor'
import { ProviderOAuthLoginPanel } from '@/features/configuration/components/ProviderOAuthLoginPanel'
import { OpenAIBillingSettings, type BillingDraftState } from './OpenAIBillingSettings'
import { discardBillingConfirmation } from './openaiBillingConfirmations'
import { OpenAIBillingCredentialActions } from './OpenAIBillingCredentialActions'
import { OpenAIBillingBalance } from './OpenAIBillingBalance'
import { isOfficialOpenAIBillingEndpoint, OPENAI_BILLING_URL, OPENAI_USAGE_URL } from '@shared/providers/openaiBilling'

export interface ProviderChannelManagerProps {
  provider: string; name: string; config: RendererApiProviderConfig; fresh?: boolean; initialTab?: ChannelManagerTab
  models: ModelOption[]; currentModelId?: string
  presets?: { id: string; name: string }[]; onPreset?: (id: string) => void
  resolveId: (name: string) => string; onSaved: (id: string, config: RendererApiProviderConfig) => void
  onClose: () => void; onOpenBilling?: () => void; onModelUsed?: () => void; onOpenCapabilityRouting?: (model?: string, kind?: 'model3d') => void
}

function subscribeViewport(update: () => void) {
  window.addEventListener('resize', update)
  return () => window.removeEventListener('resize', update)
}

export function ProviderChannelManager(props: ProviderChannelManagerProps) {
  const text = usePrototypeText(), { locale, t } = useI18n(), strategyHeadingId = useId(), protocolSelectId = useId()
  const state = useProviderChannelManager(props)
  const { draft, patch, provider, oauth, quotas, enabledIds } = state
  const outputId = useId()
  const plan = subscriptionPreset(provider)
  const cancelLogin = useRef<HTMLButtonElement>(null)
  const pendingLogin = state.authentication.pending
  useEffect(() => {
    // The original button is hidden while the browser is handling the login.
    // Keep keyboard ownership (including Escape) inside the active dialog.
    if (pendingLogin) cancelLogin.current?.focus()
  }, [pendingLogin])
  const resumptionId = useId()
  const editEndpoint = useRef<() => void>(null)
  const [endpointRevision, setEndpointRevision] = useState(0)
  const catalogView = useChannelCatalogView()
  const narrow = useSyncExternalStore(subscribeViewport, () => window.innerWidth <= 480)
  const [tab, setTab] = useSectionDraft<ChannelManagerTab>('tab', props.initialTab ?? (props.fresh ? 'info' : 'credentials'))
  const [detail, setDetail] = useSectionDraft<string | null>('detail', null)
  const [inspectedModel, setInspectedModel] = useState<string>()
  const [liveModel, setLiveModel] = useState<string>()
  const [importing, setImporting] = useState(false)
  const [billingKeyId, setBillingKeyId] = useState<string | null>(null)
  const [billingDraft, setBillingDraft] = useState<BillingDraftState | null>(null)
  const billingKey = draft.keys.find(item => item.id === billingKeyId)
  const owner = {
    provider: props.provider, draft, tab, detail, billingKeyId, billingDraft, keyEditor: state.keyEditor,
    busy: state.busy, changed: state.hasChanges, presets: props.presets, canRoute: Boolean(props.onOpenCapabilityRouting),
  }
  const confirm = useScopedConfirmation(owner)
  const isCurrent = (latest: typeof owner) =>
    latest.provider === owner.provider && latest.draft === draft && latest.tab === tab && latest.detail === detail
    && latest.keyEditor === owner.keyEditor && !latest.busy && latest.changed === owner.changed
    && latest.billingKeyId === billingKeyId && latest.billingDraft === billingDraft && !latest.billingDraft?.busy
  const leave = async (target: 'close' | 'back' | 'routing' | { preset: string }, model?: string, kind?: 'model3d') => {
    if (state.busy || billingDraft?.busy) return
    if (pendingLogin) state.authentication.cancel()
    if (billingKey && billingDraft?.dirty && !await confirm('leave', discardBillingConfirmation(text, billingKey.name), isCurrent)) return
    if (target === 'back') { setBillingKeyId(null); return }
    if (state.hasChanges) {
      const ok = await confirm('leave', {
        title: text('未保存的修改'), body: t('prototype.channel.discardChanges'), label: text('放弃修改'), tone: 'danger',
      }, latest => {
        if (!isCurrent(latest)) return false
        if (typeof target !== 'string') return latest.presets?.some(preset => preset.id === target.preset) === true
        return target !== 'routing' || latest.canRoute
      })
      if (!ok) return
    }
    if (target === 'close') props.onClose()
    else if (target === 'routing') {
      if (model === undefined) props.onOpenCapabilityRouting?.()
      else if (kind) props.onOpenCapabilityRouting?.(model, kind)
      else props.onOpenCapabilityRouting?.(model)
    }
    else props.onPreset?.(target.preset)
  }
  const openRouting = props.onOpenCapabilityRouting ? () => { void leave('routing') } : undefined
  const [inspectRoles, setInspectRoles] = useState(false)
  const [loadedPersonas, setLoadedPersonas] = useState<AgentProfile[]>([])
  useEffect(() => {
    setLoadedPersonas([])
    if (state.fresh || (!draft.policy.disabled && !inspectRoles) || !window.workbench?.loadAgentProfiles) return
    let disposed = false
    void window.workbench.loadAgentProfiles().then(rows => {
      if (!disposed) setLoadedPersonas(rows.filter(row => row.apiProvider === provider && row.backendType === 'native_agent'))
    }).catch(() => { /* The channel editor remains available if usage references cannot be loaded. */ })
    return () => { disposed = true }
  }, [provider, state.fresh, draft.policy.disabled, inspectRoles])
  const personas = useMemo(
    () => loadedPersonas.filter(row => !isStockPlaceholderAgentRoute(row)
      || state.saved.defaultModel === row.model
      || enabledIds.includes(row.model)),
    [loadedPersonas, state.saved.defaultModel, enabledIds],
  )
  const { extensions } = useInstalledExtensions()
  const adapter = draft.protocolAdapterId
    ? extensions.filter(extension => extension.enabled).flatMap(extension =>
        (extension.contributes.providerAdapters ?? []).map(adapter => [`${extension.packageId}:${adapter.id}`, adapter] as const),
      ).find(([id]) => id === draft.protocolAdapterId)?.[1]
    : undefined
  const selectedAdapterProtocol = adapter?.baseProtocol
  const vertex = provider === GOOGLE_VERTEX_PROVIDER_ID
  const savedEndpointUnavailable = state.saved.baseUrlUnavailable && !draft.url.trim()
  const nativeApi = !oauth && !draft.protocolAdapterId && !savedEndpointUnavailable
  const official = isLiveVoiceProviderId(provider) && !isLocalLiveChannelId(provider) || vertex
  const custom = !official && !OFFICIAL_API_PROVIDER_PRESETS.some(item => item.id === provider)
  const liveId = custom && !isLocalLiveChannelId(provider) ? 'api_' + provider : provider
  const officialOpenAI = nativeApi && provider === 'openai' && resolveOfficialOpenAIEndpoint(draft.url) !== undefined
  const vertexHasOfficialCredentialEndpoint = vertex && !draft.url.trim()
    && draft.keys.some(key => key.enabled !== false
      && (isOfficialGoogleVertexOpenApiBaseUrl(key.baseUrl) || Boolean(key.serviceAccountProjectId?.trim())))
  const officialVertex = nativeApi && vertex && (isOfficialGoogleVertexOpenApiBaseUrl(draft.url) || vertexHasOfficialCredentialEndpoint)
  const autoByModel = nativeApi
    && supportsByModelProtocolSelection(provider)
    && draft.openaiProtocol === 'auto'
    && resolveAutoChannelProtocolMode(provider, draft.url) === 'by_model'
  const adapterLimitKey = provider === 'openai' && resolveOfficialOpenAIEndpoint(draft.url) && selectedAdapterProtocol === 'openai-compatible'
    ? 'max_completion_tokens' : 'max_tokens'
  const omitsLimit = !adapter?.script && Boolean(adapter?.declarative?.omitParameters?.includes(adapterLimitKey)
    || Object.hasOwn(adapter?.declarative?.extraBody ?? {}, adapterLimitKey))
  const unavailableOutput = omitsLimit || savedEndpointUnavailable || draft.protocolAdapterId === null || Boolean(draft.protocolAdapterId && !selectedAdapterProtocol)
  const standardOutput = officialOpenAI || officialVertex
    || (nativeApi && provider === 'google' && isOfficialGoogleGenerateContentBaseUrl(draft.url))
    || (nativeApi && provider === 'anthropic' && isOfficialAnthropicMessagesBaseUrl(draft.url))
  const outputWire = (model: string) => {
    if (unavailableOutput) return ''
    if (adapter) return adapter.script ? t('prototype.directory.server') : adapter.declarative?.outputLimitField ?? adapterLimitKey
    const route = previewDirectModelRoute(provider, model, {
      authType: oauth ? 'oauth' : 'api_key', baseUrl: draft.url, apiKeys: draft.keys,
      activeApiKeyId: draft.activeKeyId, keyRotationMode: draft.mode,
      modelProtocols: draft.modelProtocols, openaiProtocol: draft.openaiProtocol,
    })
    switch (route?.providerName) {
      case 'openai-responses': return 'max_output_tokens'
      case 'openai-chat-completions': return chatRouteParameters(route).outputLimit
      case 'anthropic-messages': return 'max_tokens'
      case 'google-generate-content': return 'generationConfig.maxOutputTokens / generation_config.max_output_tokens'
      default: return t('prototype.directory.perRoute')
    }
  }
  const outputWarning = omitsLimit ? t('prototype.directory.omitted')
    : unavailableOutput ? t('prototype.directory.unavailable')
    : draft.protocolAdapterId ? t('prototype.directory.adapter')
    : !standardOutput ? t('prototype.directory.unverified') : ''
  const outputHint = outputWarning || t('prototype.channel.maxOutputTokensHint')
  const outputField = <div className="hbs-channel__field">
    <span className="hbs-channel__field-label" data-warning={!!outputWarning || undefined}>
      <label htmlFor={outputId}>{t('prototype.channel.maxOutputTokens')}</label>
      <FieldInfo hint={outputHint} label={t('prototype.channel.maxOutputTokens')} />
    </span>
    <input id={outputId} aria-label={t('prototype.channel.maxOutputTokens')} type="number" min="1" step="1" value={draft.maxOutputTokens} placeholder={text('按模型自动')}
      disabled={unavailableOutput} aria-description={outputHint}
      onChange={event => patch({ maxOutputTokens: event.target.value })} />
  </div>
  const protocolExceptions = Object.keys(draft.modelProtocols).length
  const showModelProtocolRouting = !oauth && !draft.protocolAdapterId && supportsModelProtocolOverrides(provider)
    && ((supportsByModelProtocolSelection(provider) && (draft.openaiProtocol === 'by_model' || autoByModel))
      || protocolExceptions > 0)
  const modelProtocolRouting = showModelProtocolRouting
    ? {
        allowedProtocols: allowedExplicitModelProtocols(provider),
        overrides: draft.modelProtocols,
        resolveDefaultProtocol: (modelId: string) => resolveEffectiveChannelProtocolPreference({
          provider,
          baseUrl: savedEndpointUnavailable ? undefined : draft.url,
          model: modelId,
          openaiProtocol: draft.openaiProtocol,
        }),
        onChange: (modelId: string, nextProtocol: ExplicitModelProtocol | null) => {
          const next = { ...draft.modelProtocols }
          if (nextProtocol) next[modelId] = nextProtocol
          else delete next[modelId]
          const sorted = Object.fromEntries(Object.entries(next).sort(([left], [right]) => left.localeCompare(right)))
          patch({ modelProtocols: sorted })
        },
      }
    : undefined
  let requestEndpointKey: string | undefined
  if (!savedEndpointUnavailable) {
    try { requestEndpointKey = providerRequestEndpointKey(provider, draft.url) } catch { /* An in-progress address is not a route. */ }
  }
  let savedEndpointKey: string | undefined
  if (!state.saved.baseUrlUnavailable) {
    try { savedEndpointKey = providerRequestEndpointKey(provider, state.saved.baseUrl) } catch { /* Unreadable saved routes cannot own a billing binding. */ }
  }
  const billingEndpointMatches = Boolean(requestEndpointKey && requestEndpointKey === savedEndpointKey)
  const openaiBillingAvailable = provider === 'openai' && !oauth && isOfficialOpenAIBillingEndpoint(draft.url)
  const requestMode = requestEndpointKey ? draft.requestModes[requestEndpointKey] : undefined
  const requiresStreaming = provider === 'openai-codex'
  const requestModeUnavailable = Boolean(requestEndpointKey && (requestMode === undefined
    ? state.saved.requestModeIssues?.unreadableMap || state.saved.requestModeIssues?.invalidEndpointKeys?.includes(requestEndpointKey)
    : requiresStreaming && requestMode === 'non_streaming'))
  const members = oauth ? draft.accounts : draft.keys
  const credentialsUnavailable = oauth ? state.saved.oauthConfigured === null : state.saved.apiKeysUnavailable === true
  const active = oauth ? draft.activeAccountId : draft.activeKeyId
  const marked = draft.mode === 'manual' ? active : draft.mode === 'failover' ? members[0]?.id : undefined
  const key = draft.keys.find(item => item.id === state.keyEditor)
  const member = members.find(item => item.id === detail)
  const account = oauth ? draft.accounts.find(item => item.id === detail) : undefined
  const channels = quotas.snapshot?.channels.filter(channel => channel.provider === provider) ?? []
  const channelFor = (id: string, costsOnly = false) => {
    const keyDraft = draft.keys.find(item => item.id === id)
    if (!oauth && keyDraft && (!keyDraft.configured || keyDraft.apiKey.trim())) return undefined
    if (provider === 'openai' && !billingEndpointMatches) return undefined
    return findCredentialQuotaChannel(costsOnly && provider === 'openai' ? channels.filter(channel => channel.source === 'openai_costs') : channels, provider, id, oauth ? 'oauth' : 'key')
  }
  const stamp = (value: number | null | undefined) => value == null ? text('尚未更新') : new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(value)
  const setActive = (id: string) => patch(oauth ? { activeAccountId: id } : { activeKeyId: id })
  const prioritize = (id: string) => oauth
    ? patch({ accounts: [...draft.accounts.filter(account => account.id === id), ...draft.accounts.filter(account => account.id !== id)] })
    : patch({ keys: [...draft.keys.filter(key => key.id === id), ...draft.keys.filter(key => key.id !== id)] })
  const setEnabled = (id: string, enabled: boolean) => oauth ? patch({ accounts: draft.accounts.map(account => account.id === id ? { ...account, enabled } : account) }) : state.patchKey(id, { enabled })
  const removeKey = async (id: string) => {
    const target = draft.keys.find(item => item.id === id)
    if (!target || state.busy) return
    const ok = await confirm(`remove:${id}`, {
      title: t('apiConfig.deleteKey'), body: t('apiConfig.confirmRemoveKeyDraft', { name: target.name }),
      label: text('移除'), tone: 'danger',
    }, isCurrent)
    if (!ok) return
    state.removeKey(id)
    if (detail === id) setDetail(null)
  }
  const moveUp = (id: string) => {
    if (oauth) { const accounts = [...draft.accounts], index = accounts.findIndex(item => item.id === id); if (index > 0) { [accounts[index - 1], accounts[index]] = [accounts[index], accounts[index - 1]]; patch({ accounts }) } }
    else { const keys = [...draft.keys], index = keys.findIndex(item => item.id === id); if (index > 0) { [keys[index - 1], keys[index]] = [keys[index], keys[index - 1]]; patch({ keys }) } }
  }
  const showQuota = (channel?: ProviderQuotaChannel) => {
    if (!channel) return <span className="hbs-channel__caption">{text('待查询')}</span>
    const view = presentProviderQuota(channel, locale, text)
    return <div>
      {view.windows.map((window, index) => <div key={index}>
        <div className="hbs-channel__metric"><span>{window.name}</span><strong>{window.value}</strong>{window.note && <small>{window.note}</small>}</div>
        <div className="hbs-channel__progress"><span style={{ width: `${Math.max(0, Math.min(100, 100 - window.usedPercent))}%` }} /></div>
      </div>)}
      {view.balances.map((balance, index) => <div key={index}><div className="hbs-channel__metric"><span>{balance.name}</span><strong>{balance.value}</strong></div>{balance.parts.map(part => <div className="hbs-channel__metric" key={part.name}><span>{part.name}</span><strong>{part.value}</strong></div>)}</div>)}
      {view.costs.map((cost, index) => <div className="hbs-channel__metric" key={index}><span>{cost.name}</span><strong>{cost.value}</strong>{cost.note && <small>{cost.note}</small>}</div>)}
      {!view.windows.length && !view.balances.length && !view.costs.length && <div className="hbs-channel__metric"><strong>{view.summary}</strong></div>}
      {view.notice && <div className={channel.reason === 'rate_limited' && channel.reading ? 'hbs-channel__caption' : 'hbs-channel__notice'}>{view.notice}</div>}
      {view.updated && <div className="hbs-channel__caption">{view.updated}</div>}
    </div>
  }
  const status = (id: string) => {
    const channel = channelFor(id)
    if (!channel || channel.status === 'not_integrated') return ''
    return [presentProviderQuota(channel, locale, text).summary, channel.reading && channel.status !== 'ready' ? text('未更新') : ''].filter(Boolean).join(' · ')
  }
  const resolveCredentialEndpoint = (credential: ApiKeyDraft, ignoreExplicit = false): string | undefined => {
    try {
      return resolveProviderCredentialRouteBaseUrl({
        provider,
        channelBaseUrl: savedEndpointUnavailable ? undefined : draft.url,
        credential: ignoreExplicit
          ? { apiKey: credential.apiKey, serviceAccountProjectId: credential.serviceAccountProjectId }
          : credential,
        credentialCount: draft.keys.length,
      })
    } catch {
      return undefined
    }
  }
  const tokenPlanKey = (credential: ApiKeyDraft) => nativeApi && !credential.baseUrlUnavailable
    && isBailianTokenPlanEndpoint(resolveCredentialEndpoint(credential))
  const credentialEndpointSummary = (credential: ApiKeyDraft): string => {
    if (credential.baseUrlUnavailable && !credential.baseUrl?.trim()) return t('apiConfig.endpointUnavailable')
    const resolved = resolveCredentialEndpoint(credential)
    if (vertex) {
      const parsed = tryReadGoogleVertexEndpoint(resolved)
      if (parsed) return parsed.location === 'global' ? parsed.projectId : `${parsed.projectId} (${parsed.location})`
      return credential.baseUrl?.trim() ?? ''
    }
    if (!credential.baseUrl?.trim()) return ''
    try { return new URL(resolved ?? credential.baseUrl.trim()).host } catch { return credential.baseUrl.trim() }
  }
  const detailQuota = detail ? channelFor(detail) : undefined
  const detailEndpointSummary = !oauth && member && 'apiKey' in member ? credentialEndpointSummary(member) : ''
  const currencies = [...new Set([...channels.flatMap(channel => channel.reading?.balances.filter(balance => balance.currency && !balance.unit).map(balance => balance.currency!) ?? []), ...Object.keys(draft.pool.balanceThresholds ?? {})])]
  const catalogModels = useMemo(() => state.catalog
    ? state.catalog.models.map(model => ({ ...model, label: model.displayName, description: model.id, vendor: model.provider }))
    : props.models.map(model => ({ id: model.modelId, label: model.name, description: model.modelId, vendor: model.provider, contextWindow: model.contextWindow, advertisedContextWindow: model.advertisedContextWindow, releaseDate: model.releaseDate, modelVersion: model.modelVersion })),
  [state.catalog, props.models])
  const channelTest = state.connectionFor()
  const catalogIssue = state.catalogError || state.catalog?.reason
  const saveStatus = state.dirty ? text('未保存的修改') : draft.policy.disabled ? t('prototype.directory.channelOff') : ''
  const keyTest = key ? state.connectionFor(key.id) : null
  const editingVertexKey = vertex && !oauth && key && (detail || tab === 'credentials')
  const separateKeySave = state.saved.baseUrl && state.saved.baseUrl !== draft.url
  const openTab = (next: ChannelManagerTab) => {
    setTab(next)
    document.getElementById(`channel-tab-${next}`)?.focus()
  }
  const editor = key && keyTest && <ProviderCredentialEditor key={key.id} provider={provider} credential={key} defaultEndpoint={resolveCredentialEndpoint(key, true)} fresh={state.fresh} busy={state.busy} testDisabled={state.adapterChanged} connection={keyTest}
    tokenPlan={tokenPlanKey(key)}
    projectChanges={vertex && <VertexProjectChanges state={state} keysOnly />}
    onPatch={update => state.patchKey(key.id, update)} onImport={(contents, projectId) => state.importVertexKey(key.id, contents, projectId)}
    onTest={() => { void state.testConnection(key.id) }} onSave={() => { void state.saveKeys() }} onCancel={state.cancelKey} />
  return <><ChannelManagerTemplate provider={`${provider} ${draft.name || props.name}`.trim()} title={billingKey?.name ?? member?.name ?? (draft.name || text('添加渠道'))} subtitle={billingKey ? text('OpenAI 账务授权') : detail ? text('身份详情') : text(oauth ? '订阅登录' : plan ? '订阅密钥' : vertex ? 'Cloud API Key / JSON' : 'API 密钥')} tab={tab} onTab={next => {
      if (next !== tab && pendingLogin) state.authentication.cancel()
      setTab(next)
    }} onClose={() => { void leave('close') }} onBack={billingKey ? () => { void leave('back') } : detail ? () => {
      if (pendingLogin) state.authentication.cancel()
      setDetail(null); state.setKeyEditor(null)
    } : undefined}
    customIcon={draft.customIcon}
    onPickIcon={!billingKey && !detail ? file => { void state.pickCustomIcon(file) } : undefined}
    onResetIcon={!billingKey && !detail ? state.resetCustomIcon : undefined}
    iconDisabled={state.busy || pendingLogin}
    headerStatus={narrow && !billingKey ? saveStatus : undefined}
    headerAction={<label className="hbs-channel__enabled">{text('启用')}
      <button type="button" role="switch" className="hbs-channel__switch" disabled={state.busy || pendingLogin} aria-checked={!draft.policy.disabled}
        aria-label={t('prototype.directory.toggle')} onClick={() => patch({ policy: { ...draft.policy, disabled: !draft.policy.disabled } })} />
    </label>}
    footer={pendingLogin ? <button ref={cancelLogin} type="button" className="hbs-channel__button" onClick={state.authentication.cancel}>{text('取消登录')}</button> : !billingKey && <>
      <div className="hbs-channel__notices">
        {state.error && <ChannelError message={state.error} />}
        {!state.error && tab === 'info' && !detail && <ConnectionFailure result={channelTest.result}
          onCredentials={() => openTab('credentials')} onEndpoint={() => editEndpoint.current?.()} />}
        {vertex && (!editingVertexKey || separateKeySave) && <VertexProjectChanges state={state} />}
      </div>
      {tab === 'info' && provider !== 'doubao_voice' && !detail && <div className="hbs-channel__connection-test">
        <ChannelTestButton {...channelTest} disabled={state.busy || state.adapterChanged} onTest={() => { void state.testConnection() }} />
        {channelTest.result?.success && <button className="hbs-channel__link" type="button" disabled={state.busy} onClick={() => {
          openTab('catalog'); void state.refreshCatalog()
        }}>{t('prototype.channel.chooseModel')}</button>}
      </div>}
      {!narrow && <span role="status">{saveStatus}</span>}
      <button type="button" className="hbs-channel__button" disabled={state.busy || !state.dirty} onClick={() => {
        if (state.fresh) props.onClose()
        else { state.cancel(); setEndpointRevision(value => value + 1) }
      }}>{text('取消编辑')}</button>
      <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={state.busy || !state.dirty} onClick={() => { void state.save() }}>{text(state.busy ? '正在保存…' : '保存')}</button>
    </>}>
    {oauth && <ProviderOAuthLoginPanel login={state.authentication} cancelInFooter onDeviceLogin={() => { void state.login('device_code') }} />}
    <fieldset hidden={pendingLogin} disabled={state.busy || pendingLogin} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <div className="hbs-channel__section">
        {state.adapterChanged && !billingKey && <div role="status" className="hbs-channel__notice">{t('prototype.directory.saveAdapter')}</div>}
        {billingKey ? <OpenAIBillingSettings key={billingKey.id} keyId={billingKey.id} name={billingKey.name} onDraftChange={setBillingDraft} onSaved={() => { setBillingKeyId(null); void quotas.refresh(false) }} /> : detail && member ? <>
          <label className="hbs-channel__field"><span>{text('名称')}</span><input aria-label={text('身份名称')} value={member.name} onChange={event => oauth ? patch({ accounts: draft.accounts.map(account => account.id === detail ? { ...account, name: event.target.value } : account) }) : state.patchKey(detail, { name: event.target.value })} /></label>
          {account?.accountId && <div className="hbs-channel__caption">{account.accountId}</div>}
          {detailEndpointSummary && <div className="hbs-channel__caption">{detailEndpointSummary}</div>}
          {account?.expires && <div className="hbs-channel__caption">{text('凭据有效期')} · {stamp(account.expires < 1e12 ? account.expires * 1000 : account.expires)}</div>}
          <div className="hbs-channel__actions">{draft.mode !== 'round_robin' && <button className="hbs-channel__button" type="button" onClick={() => draft.mode === 'manual' ? setActive(detail) : prioritize(detail)}>{text(marked === detail ? draft.mode === 'manual' ? '当前选择' : '首选' : draft.mode === 'manual' ? '固定使用' : '优先使用')}</button>}<button className="hbs-channel__button" type="button" onClick={() => setEnabled(detail, !member.enabled)}>{text(member.enabled ? '停用' : '启用')}</button><button className="hbs-channel__button" type="button" onClick={() => oauth ? void state.login() : state.setKeyEditor(detail)}>{text(oauth ? '重新授权' : '替换密钥')}</button>{provider === 'openai-codex' && <button className="hbs-channel__button" type="button" onClick={() => { void state.login('device_code') }}>{text('设备码登录')}</button>}<button className="hbs-channel__button" type="button" onClick={() => { if (oauth) void state.removeAccount(detail).then(() => setDetail(null)); else void removeKey(detail) }}>{text('移除')}</button></div>
          {!oauth && editor}
          {detailQuota && detailQuota.status !== 'not_integrated' && showQuota(detailQuota)}
        </> : <>
          {draft.policy.disabled && <ChannelImpact key={provider} provider={provider} fresh={state.fresh} personas={personas.map(row => row.name)} />}
          {plan && (tab === 'info' || tab === 'credentials') && <div className="hbs-channel__notice">
            {text('请使用此套餐的订阅密钥，仅用于个人交互。')}
            <button type="button" className="hbs-channel__link" onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: plan.docs }) }}>{text('接入说明 ↗')}</button>
          </div>}
          {provider === 'moonshotai' && tab === 'credentials' && <div className="hbs-channel__notice">{text('此处使用开放平台密钥。会员订阅请在「订阅额度」中选择 Kimi Code。')}</div>}
          {provider === 'doubao_voice' && (tab === 'info' || tab === 'credentials') && <div className="hbs-channel__notice">
            {text('请在豆包语音控制台开通通话模型，填入同一项目的 API Key。方舟密钥单独管理，模型目录不验证权限。')}
            {tab === 'info' && <button type="button" className="hbs-channel__link" onClick={() => openTab('credentials')}>{text('身份与凭据')} ›</button>}
          </div>}
          {tab === 'info' && <>
            {state.fresh && !plan && <div className="hbs-channel__field">
              {props.presets && props.presets.length > 1 && <>
                <span>{text('服务商')}</span>
                <ThemedSelect aria-label={text('服务商')} value={provider} onChange={event => { void leave({ preset: event.currentTarget.value }) }}>
                  {props.presets.map(preset => <option value={preset.id} key={preset.id}>{preset.name}</option>)}
                </ThemedSelect>
              </>}
              {!oauth && provider !== 'doubao_voice' && <button type="button" className="hbs-channel__link" onClick={() => setImporting(true)}>
                {t('prototype.channel.import.title')}
              </button>}
            </div>}
            <label className="hbs-channel__field"><span>{text('渠道名称')}</span><input aria-label={text('渠道名称')} value={draft.name} onChange={event => patch({ name: event.target.value })} placeholder={text('例如：我的中转')} /></label>
            {provider !== 'doubao_voice' && <>
            <ChannelEndpointField key={endpointRevision} state={state} editRef={editEndpoint} />
            {draft.importedModel !== undefined && <label className="hbs-channel__field">
              <span>{t('prototype.channel.import.model')}</span>
              <input value={draft.importedModel} aria-label={t('prototype.channel.import.model')} spellCheck={false}
                onChange={event => patch({ importedModel: event.target.value })} />
            </label>}
            {savedEndpointUnavailable && <div role="status" className="hbs-channel__notice">{t('apiConfig.endpointUnavailable')}</div>}
            {!oauth && draft.protocolAdapterId === '' && allowedChannelProtocolPreferences(provider).length > 0 && <div className="hbs-channel__field">
              <span className="hbs-channel__field-label">
                <label htmlFor={protocolSelectId}>{t('prototype.channel.protocol')}</label>
                {supportsGoogleProtocolSelection(provider) ? <GoogleProtocolInfo />
                  : <FieldInfo label={t('prototype.channel.protocolInfoLabel')} hint={text('自动根据服务地址选择协议。模型目录中的单独设置优先。')} />}
              </span>
              <ProviderProtocolSelect id={protocolSelectId} provider={provider} baseUrl={savedEndpointUnavailable ? undefined : draft.url}
                value={draft.openaiProtocol} onChange={openaiProtocol => patch({ openaiProtocol })} />
              {modelProtocolRouting && protocolExceptions > 0 && <button type="button" className="hbs-channel__link hbs-channel__overrides"
                onClick={() => openTab('catalog')}>{text('协议例外 · {{count}}', { count: protocolExceptions })}</button>}
            </div>}
            <ProviderProtocolAdapterField provider={provider} oauth={oauth} value={draft.protocolAdapterId} onChange={protocolAdapterId => patch({ protocolAdapterId })} />
            {(!requiresStreaming || requestModeUnavailable) && <label className="hbs-channel__field">
              <span>{text('请求方式')}</span>
              <ThemedSelect aria-label={text('请求方式')} disabled={!requestEndpointKey}
                value={!requestEndpointKey || requestModeUnavailable ? '' : requestMode ?? 'streaming'} onChange={event => {
                  if (requestEndpointKey) patch({ requestModes: { ...draft.requestModes, [requestEndpointKey]: parseProviderRequestMode(event.target.value) } })
                }}>
                {(!requestEndpointKey || requestModeUnavailable) && <option value="" disabled>{t('apiConfig.requestModeUnavailable')}</option>}
                <option value="streaming">{text('流式')}</option>{!requiresStreaming && <option value="non_streaming">{text('非流式')}</option>}
              </ThemedSelect>
            </label>}
            {provider === 'anthropic' && !oauth && !draft.protocolAdapterId && isOfficialAnthropicMessagesBaseUrl(draft.url)
              && <div className="hbs-channel__actions">
                <button className="hbs-channel__switch" type="button" role="switch" aria-label="Claude 5.6 Thinking Titles"
                  disabled={state.busy || requestMode === 'non_streaming' || requestModeUnavailable}
                  aria-checked={draft.anthropicThinkingTitles}
                  onClick={() => patch({ anthropicThinkingTitles: !draft.anthropicThinkingTitles })} />
                <span>Claude 5.6 · Thinking Titles (Beta)</span>
              </div>}
            <ChannelCacheSettings state={state} />
            {outputField}
            </>}
            {provider === 'anthropic' && !oauth && draft.protocolAdapterId === '' && !savedEndpointUnavailable
              && isOfficialAnthropicMessagesBaseUrl(draft.url) && <div className="hbs-channel__field">
                <span className="hbs-channel__field-label">
                  <label htmlFor={resumptionId}>{t('prototype.channel.resumptionTokens')}</label>
                  <FieldInfo label={t('prototype.channel.resumptionTokens')} hint={t('prototype.channel.resumptionHint')} />
                </span>
                <input id={resumptionId} type="number" min="1" step="1" placeholder={text('关闭')}
                  aria-label={t('prototype.channel.resumptionTokens')} aria-description={t('prototype.channel.resumptionHint')}
                  value={draft.anthropicResumptionTokens} onChange={event => patch({ anthropicResumptionTokens: event.target.value })} />
              </div>}
          </>}
          {tab === 'credentials' && <>
            <CredentialStorageNotice className="hbs-channel__caption" />
            <div className="hbs-channel__section-head"><h3>{text(oauth ? '订阅账号' : plan ? '订阅密钥' : vertex ? 'Cloud 凭证' : 'API 密钥')}{credentialsUnavailable ? '' : ` · ${members.length}`}</h3><div className="hbs-channel__actions"><button className="hbs-channel__link" type="button" onClick={() => oauth ? void state.login() : state.addKey()}>{text(oauth ? '＋ 添加账号' : '＋ 添加密钥')}</button>{provider === 'openai-codex' && <button className="hbs-channel__button" type="button" onClick={() => { void state.login('device_code') }}>{text('设备码登录')}</button>}</div></div>
            {!oauth && editor}
            {credentialsUnavailable ? <div role="status" className="hbs-channel__caption">{t('apiConfig.credentialStatusUnavailable')}</div>
              : !members.length && <div className="hbs-channel__caption">{text(oauth ? '尚未登录订阅账号。' : '尚未添加密钥。')}</div>}
            <div>{members.map(item => {
              const credential = 'apiKey' in item ? item : undefined
              const baseHint = credential
                ? credential.apiKey.trim() ? maskProviderApiKey(credential.apiKey) : credential.maskedKey ?? '••••••••'
                : draft.accounts.find(account => account.id === item.id)?.accountId
              const hint = credential
                ? [baseHint, credentialEndpointSummary(credential), tokenPlanKey(credential) && credential.quotaGroup].filter(Boolean).join(' · ')
                : baseHint
              return <div className="hbs-channel__member" key={item.id}>
              <button type="button" className="hbs-channel__member-main" onClick={() => { setDetail(item.id); state.setKeyEditor(null) }}><span><strong>{item.name}</strong>{marked === item.id && <span className="hbs-channel__badge">{text(draft.mode === 'manual' ? '固定' : '首选')}</span>}{!item.enabled && <span className="hbs-channel__caption">{text('已停用')}</span>}</span><span className="hbs-channel__caption">{hint}</span></button>
              <div className="hbs-channel__member-tools">
                {status(item.id) && <span className="hbs-channel__member-state">{status(item.id)}</span>}
                {credential ? <ProviderKeyActions provider={provider} credential={credential} onEdit={() => state.setKeyEditor(item.id)} onDelete={() => { void removeKey(item.id) }} />
                  : <button className="hbs-channel__link" type="button" onClick={() => setDetail(item.id)}>{text('管理')}</button>}
              </div>
            </div>})}</div>
            <div className="hbs-channel__subsection">
              <div className="hbs-channel__section-head"><h3 id={strategyHeadingId}>{text('使用方式')}</h3></div>
              <div role="radiogroup" aria-labelledby={strategyHeadingId}>{([
                ['manual', '固定使用', '只使用选定身份；低额度时提示。'], ['failover', '优先使用', '按优先顺序选择可用身份。'], ['round_robin', '轮询使用', '新会话轮流分配，已有会话保持当前身份。'],
              ] as const).map(([mode, label, description]) => <label className="hbs-channel__strategy" key={mode}><input type="radio" name="channel-strategy" value={mode} checked={draft.mode === mode} onChange={() => patch({ mode })} /><span><strong>{text(label)}</strong><span className="hbs-channel__caption">{text(description)}</span></span></label>)}</div>
              {draft.mode === 'manual' ? <label className="hbs-channel__field"><span>{text('固定为')}</span><ThemedSelect aria-label={text('固定为')} value={active} onChange={event => setActive(event.target.value)}><option value="">{text('请选择')}</option>{members.map(item => <option value={item.id} key={item.id}>{item.name}{!item.enabled ? ` · ${text('已停用')}` : ''}</option>)}</ThemedSelect></label> : <div>{members.map((item, index) => <div className="hbs-channel__order" key={item.id}><span className="hbs-channel__caption">{index + 1}</span><span>{item.name}</span><button type="button" className="hbs-channel__icon" aria-label={text('上移 {{name}}', { name: item.name })} disabled={index === 0} onClick={() => moveUp(item.id)}><ArrowUp size={12} /></button><button type="button" className="hbs-channel__switch" role="switch" aria-label={text('启用 {{name}}', { name: item.name })} aria-checked={item.enabled} onClick={() => setEnabled(item.id, !item.enabled)} /></div>)}</div>}
              <div className="hbs-channel__card"><div className="hbs-channel__actions"><button className="hbs-channel__switch" type="button" role="switch" aria-label={text('低额度避让')} aria-checked={draft.pool.lowQuotaAvoidance} onClick={() => patch({ pool: { ...draft.pool, lowQuotaAvoidance: !draft.pool.lowQuotaAvoidance } })} /><span>{text('低额度避让')}</span></div>
                {(oauth || channels.some(channel => channel.reading?.windows.length)) && <label className="hbs-channel__field"><span>{text('剩余阈值')}</span><input type="number" aria-label={text('剩余百分比阈值')} min={0} max={100} value={draft.pool.thresholdPercent} onChange={event => { if (Number.isFinite(event.target.valueAsNumber)) patch({ pool: { ...draft.pool, thresholdPercent: event.target.valueAsNumber } }) }} /><span>%</span></label>}
                {currencies.map(currency => <label className="hbs-channel__field" key={currency}><span>{text('余额阈值')}</span><input type="number" aria-label={text('{{currency}} 余额阈值', { currency })} step="any" min={0} placeholder={text('未设置')} value={draft.pool.balanceThresholds?.[currency] ?? ''} onChange={event => { const thresholds = { ...draft.pool.balanceThresholds }; if (event.target.value === '') delete thresholds[currency]; else if (Number.isFinite(event.target.valueAsNumber)) thresholds[currency] = event.target.valueAsNumber; patch({ pool: { ...draft.pool, balanceThresholds: thresholds } }) }} /><span>{currency}</span></label>)}
                <div className="hbs-channel__caption">{text(draft.mode === 'manual' ? '固定使用时只提示，不自动切换。' : '低于阈值时优先避让；全部偏低仍继续，正在进行的请求不受影响。')}</div>
              </div>
            </div>
          </>}
          {tab === 'catalog' && <>
            {state.saved.modelAllowlistUnavailable && <div role="status" className="hbs-channel__notice">{t('apiConfig.modelAllowlistUnavailable')}</div>}
            {state.catalog?.source === 'official_reference' && <div role="status" className="hbs-channel__caption">{text('官方参考目录 · 未验证账号可用性')}{state.catalog.models[0]?.catalogReviewedAt && ` · ${state.catalog.models[0].catalogReviewedAt}`}</div>}
            {vertex && <div className="hbs-channel__caption">{text('使用 Cloud API Key 时，目录列出官方参考模型。可添加其他模型 ID，实际可用性以 Vertex 返回为准。')}</div>}
            <div className="hbs-channel__section-head">
              <div className="hbs-channel__section-title">
                <h3>{text('模型目录')}</h3>
                {state.catalogPreview && <span className="hbs-channel__badge">{text('草稿预览')}</span>}
                {openRouting && <button type="button" className="hbs-channel__link"
                  onClick={openRouting}>{t('prototype.channel.findImageOrVoiceModels')}</button>}
              </div>
              <ModelDirectoryActions updated={stamp(state.catalog?.updatedAt)} loading={state.catalogLoading}
                blocked={state.adapterChanged} refresh={state.refreshCatalog} enabled={enabledIds} models={catalogModels}
                explicit={state.explicitList || !!state.selectedPolicy.selection} add={id => state.changeSelection([...enabledIds, id])} />
            </div>
            {catalogIssue && <div className="hbs-channel__notice">
              <span role="status">{catalogIssue}</span>
              <ChannelAdvice message={catalogIssue} />
            </div>}
            {state.suggestion && <div className="hbs-channel__notice">
              {t('prototype.directory.singleSuggestion', { model: state.suggestion })}
              <button type="button" className="hbs-channel__link" onClick={() => state.suggestion && state.changeSelection([state.suggestion])}>
                {t('prototype.directory.include')} · {state.suggestion}
              </button>
            </div>}
            <PrototypeApiModelSelection view={catalogView} changes={state.catalog?.changes} openRouting={openRouting} onInspect={setInspectedModel} inspectDisabled={state.fresh || state.hasChanges || state.catalogPreview}
              {...(nativeApi && !plan && (official || custom) && { liveAccess: { custom, open: setLiveModel } })}
              models={catalogModels} explicit={state.explicitList} enabled={enabledIds}
              {...(openRouting && { onVideoRoute: (id: string) => { void leave('routing', id) } })}
              {...(openRouting && { onModel3dRoute: (id: string) => { void leave('routing', id, 'model3d') } })}
              newModelIds={state.catalog?.newModelIds} modelProtocolRouting={modelProtocolRouting} policy={state.selectedPolicy}
              onPolicyChange={policy => patch({ policy })} projectDefaultIds={state.projectDefaultIds}
              onUseDefaults={state.applyRules} hasRecommendations={state.hasRecommendations}
              output={{ provider, wire: outputWire, channel: draft.maxOutputTokens, unavailable: unavailableOutput, warning: outputWarning, personas, loadPersonas: () => setInspectRoles(true) }}
              onChange={state.changeSelection} />
          </>}
          {tab === 'quota' && <>
            <div className="hbs-channel__section-head"><h3>{text('额度与账务')}</h3><button type="button" className="hbs-channel__link" disabled={quotas.loading || state.fresh} onClick={() => { void quotas.refresh() }}>{text(quotas.loading ? '正在刷新…' : provider === 'openai' ? '刷新费用' : '刷新额度')}</button></div>
            {provider === 'google' && props.onOpenBilling && <div className="hbs-channel__actions"><span>{text('Google 账务连接')}</span><button className="hbs-channel__button" type="button" onClick={props.onOpenBilling}>{text('管理账务')}</button></div>}
            {quotas.failed && <div className="hbs-channel__notice">{text('额度暂时刷新失败。')}</div>}
            {members.map(item => <div key={item.id} className="hbs-channel__section">
              {openaiBillingAvailable
                ? <OpenAIBillingCredentialActions keyId={item.id} name={item.name} enabled={!state.fresh && 'apiKey' in item && Boolean(item.configured) && !item.apiKey.trim() && billingEndpointMatches} onEdit={() => setBillingKeyId(item.id)} onChanged={() => { void quotas.refresh(false) }} />
                : <div className="hbs-channel__section-head"><h3>{item.name}</h3><button className="hbs-channel__link" type="button" onClick={() => setDetail(item.id)}>{text('管理')}</button></div>}
              {openaiBillingAvailable && <OpenAIBillingBalance keyId={item.id} name={item.name} enabled={!state.fresh && 'apiKey' in item && Boolean(item.configured) && !item.apiKey.trim() && billingEndpointMatches} />}
              {showQuota(channelFor(item.id, true))}
            </div>)}
            {!members.length && (channels.length ? channels.map(channel => <div key={channel.id}>{showQuota(channel)}</div>) : <span className="hbs-channel__caption">{text('待查询')}</span>)}
            {provider === 'openai' && !oauth ? <div className="hbs-channel__actions"><button className="hbs-channel__link" type="button" onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: OPENAI_BILLING_URL }) }}>{text('余额 / 账单 ↗')}</button><button className="hbs-channel__link" type="button" onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url: OPENAI_USAGE_URL }) }}>{text('用量明细 ↗')}</button></div> : [...new Set(channels.flatMap(channel => channel.billingUrl ? [channel.billingUrl] : []))].map(url => <button className="hbs-channel__link" type="button" key={url} onClick={() => { void window.workbench.browserWorkbenchOpenExternalLink({ url }) }}>{text('官网账单 / 用量 ↗')}</button>)}
          </>}
        </>}
      </div>
    </fieldset>
  </ChannelManagerTemplate>
  {importing && <ChannelImportDialog replace={state.hasChanges} onClose={() => setImporting(false)} onApply={value => {
    state.importChannel(value)
    setImporting(false)
    setEndpointRevision(revision => revision + 1)
    if (!value.apiKey) openTab('credentials')
  }} />}
  {inspectedModel && <ModelCapabilityDialog key={provider + ':' + inspectedModel} provider={provider} model={inspectedModel}
    members={members} onClose={() => setInspectedModel(undefined)} />}
  {liveModel && <LiveModelProfileDialog key={provider + ':' + liveModel} channelId={liveId} model={liveModel}
    remoteUrl={draft.url} {...(liveId !== provider && { providerId: provider })} close={() => setLiveModel(undefined)} />}
  </>
}

function ProviderKeyActions({ provider, credential, onEdit, onDelete }: {
  provider: string; credential: ApiKeyDraft; onEdit: () => void; onDelete: () => void
}) {
  const { t } = useI18n()
  const { copied, copy } = useCopyFeedback(JSON.stringify([provider, credential.id, credential.apiKey, credential.updatedAt]))
  const copyLabel = t(copied ? 'messageList.copied' : 'apiConfig.copyKey')
  const copyKey = () => {
    const value = credential.apiKey.trim()
    void copy(() => value
      ? navigator.clipboard.writeText(value)
      : window.workbench.copyProviderApiKey({ provider, keyId: credential.id }))
      .catch(() => useWorkbenchStore.getState().addToast({ message: t('apiConfig.toast.keyCopyFailed'), type: 'error' }))
  }
  return <div className="hbs-channel__key-actions">
    <button type="button" className="hbs-channel__icon" aria-label={`${t('apiConfig.editKey')} · ${credential.name}`} data-hbs-tooltip={t('apiConfig.editKey')} onClick={onEdit}><Pencil size={15} aria-hidden="true" /></button>
    <button type="button" className="hbs-channel__icon" aria-label={`${copyLabel} · ${credential.name}`} data-hbs-tooltip={copyLabel} data-copied={copied ? '' : undefined} disabled={!credential.configured && !credential.apiKey.trim()} onClick={copyKey}>{copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}</button>
    <button type="button" className="hbs-channel__icon hbs-channel__icon--danger" aria-label={`${t('apiConfig.deleteKey')} · ${credential.name}`} data-hbs-tooltip={t('apiConfig.deleteKey')} onClick={onDelete}><Trash2 size={15} aria-hidden="true" /></button>
  </div>
}
