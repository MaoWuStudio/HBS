// SPDX-License-Identifier: MPL-2.0
import { SectionDraftContext, useSectionDraft, useSectionDraftRef } from '@/features/configuration/sectionDrafts'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { createElement, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { isLoopbackProviderEndpoint as isLocalUrl } from '@shared/providers/providerSourceKind'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import type { ChannelManagerTab } from '@/frontends/default/templates/ChannelManagerTemplate'
import { segList, type PrototypeFormBlockInput, type PrototypeFormValues } from '@/features/configuration/prototypeFormModel'
import { prototypeInputValue } from './prototypeAgentResources'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { AuxiliaryRouting } from './AuxiliaryRouting'
import { LocalRuntimePanel } from './LocalRuntimePanel'
import { useAuxiliaryText } from './auxiliaryRoutingText'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { setProviderCustomIcon, syncProviderCustomIcons } from '@/components/brand/providerCustomIcons'

const ProviderChannelManager = lazy(() => import('./ProviderChannelManager').then(module => ({ default: module.ProviderChannelManager })))

const providerLabels: Record<string, string> = { ...Object.fromEntries(OFFICIAL_API_PROVIDER_PRESETS.map(preset => [preset.id, preset.name])), doubao_voice: '豆包语音 / Doubao Voice', 'openai-codex': 'OpenAI Codex' }
const emptyProvider = (): RendererApiProviderConfig => ({ apiKeys: [], legacyContextWindowOverridesPresent: false })
const CUSTOM_ID = 'custom'
const providerCache = createConfigurationReadCache<Record<string, RendererApiProviderConfig>>((bridge, invalidate) => {
  bridge.onConfigAck?.(ack => { if (ack.success && ack.modelCatalogInvalidated !== false) invalidate() })
})
export interface AgentChannelSelection { id: string; fresh?: boolean; tab?: ChannelManagerTab; oauth?: boolean }

export function useAgentChannelCatalog() {
  const modelCatalog = useWorkbenchStore((state) => state.modelCatalog)
  const availableModels = useWorkbenchStore((state) => state.availableModels)
  const selectedModel = useWorkbenchStore((state) => state.selectedModel)
  const selectedBackendType = useWorkbenchStore((state) => state.selectedBackendType)
  const configurationRevision = useAgentConfigurationRevision()
  const [providers, setProviders] = useState(() => providerCache.peek('providers') ?? {})
  const [loaded, setLoaded] = useState(() => Boolean(providerCache.peek('providers')))
  const [error, setError] = useState<string | null>(null)
  const revision = useRef(0)
  const reloadProviders = useCallback((force = false) => {
    const read = ++revision.current
    void providerCache.read('providers', async () => (await window.workbench.loadConfig()).providers, force).then(next => {
      syncProviderCustomIcons(next)
      if (read === revision.current) { setProviders(next); setLoaded(true); setError(null) }
    }).catch(failure => { if (read === revision.current) setError(failure instanceof Error ? failure.message : String(failure)) })
  }, [])
  useEffect(() => {
    const stop = providerCache.subscribeChanges(reloadProviders)
    reloadProviders()
    return () => { ++revision.current; stop() }
  }, [configurationRevision, reloadProviders])
  const saveProvider = (id: string, config: RendererApiProviderConfig) => {
    ++revision.current
    setProviderCustomIcon(id, config)
    const next = { ...(providerCache.peek('providers') ?? providers), [id]: config }
    providerCache.write('providers', next)
    setProviders(next)
  }
  const allModels = modelCatalog.length ? modelCatalog : availableModels
  const modelRows = (provider: string) => allModels.filter((model) => model.channelType === 'api' && model.providerId === provider)
  const providerIds = [...new Set([...Object.keys(providerLabels), ...Object.keys(providers)])]
  const isConfigured = (id: string) => Boolean(providers[id]?.apiKeys?.length || providers[id]?.baseUrl || providers[id]?.apiKeysUnavailable)
  const chatApiIds = providerIds.filter((id) => providers[id]?.authType !== 'oauth' && id !== 'openai-codex' && !isLocalUrl(providers[id]?.baseUrl))
  const addableIds = chatApiIds.filter((id) => !isConfigured(id))
  const providerLabel = (id: string) => providers[id]?.displayName ?? providerLabels[id] ?? id
  const customProviderId = (name: string) => { const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom'; let id = stem; let suffix = 2; while (providerIds.includes(id)) { id = stem + '-' + suffix; suffix += 1 }; return id }
  const activeModel = resolveSelectedModelOption(allModels, selectedModel, selectedBackendType)
  return { providers, loaded, error, saveProvider, reloadProviders, allModels, modelRows, activeModel, isConfigured, chatApiIds, addableIds, providerLabel, customProviderId }
}

export function usePrototypeAgentModels(catalog: ReturnType<typeof useAgentChannelCatalog>, setChannel: (channel: AgentChannelSelection) => void, requestedProvider: string | null, requestedTab: string | null, requestLocation: string) {
  const { providers, loaded, allModels, modelRows, isConfigured, chatApiIds, addableIds, providerLabel } = catalog
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const backendStatus = useWorkbenchStore((state) => state.backendStatus)
  const [tab, setTab] = useSectionDraft('tab', 'Chat API')
  const [selection, setSelection] = useSectionDraft<string | null>('selection', null)
  const openedRequest = useSectionDraftRef<string | null>('channelRequest', null)
  const [error, setError] = useSectionDraft<string | null>('error', null)
  const [busy, setBusy] = useSectionDraft('busy', false)
  const [cliOpen, setCliOpen] = useSectionDraft('cliOpen', false)
  const [cliId, setCliId] = useSectionDraft('cliId', 'claude_code')
  const [cliQuery, setCliQuery] = useSectionDraft('cliQuery', '')
  const [cliAllowlist, setCliAllowlist] = useSectionDraft<string[] | undefined>('cliAllowlist', undefined)
  useEffect(() => {
    const request = JSON.stringify([requestLocation, requestedProvider, requestedTab])
    if (!requestedProvider) {
      if (requestedTab === 'auxiliary' && openedRequest.current !== request) {
        setTab('辅助模型')
        setSelection(null)
        openedRequest.current = request
      } else if (requestedTab !== 'auxiliary') openedRequest.current = null
      return
    }
    if (!loaded || openedRequest.current === request) return
    openedRequest.current = request
    const config = providers[requestedProvider]
    const targetTab: ChannelManagerTab = requestedTab === 'info' || requestedTab === 'credentials' || requestedTab === 'catalog' || requestedTab === 'quota'
      ? requestedTab
      : 'credentials'
    const isOauth = config?.authType === 'oauth'
      || requestedProvider === 'openai-codex'
      || (config?.oauthConfigured === true && !config?.apiKeys?.length)
    const isLocal = !isOauth && isLocalUrl(config?.baseUrl)
    setTab(isOauth ? '订阅登录' : isLocal ? '本地模型' : 'Chat API')
    setSelection(requestedProvider)
    setChannel({ id: requestedProvider, tab: targetTab, ...(isOauth ? { oauth: true } : {}) })
  }, [loaded, providers, requestLocation, requestedProvider, requestedTab, setChannel, openedRequest, setTab, setSelection])
  const openProvider = (id: string, initialTab: ChannelManagerTab = 'credentials') => { setChannel({ id, tab: initialTab }); setError(null) }
  const run = async (callback: () => Promise<void>) => { if (busy) return; setBusy(true); try { await callback(); setError(null) } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) } finally { setBusy(false) } }
  const selectCli = (id: string) => { setCliId(id); setCliAllowlist(backendStatus?.backends.find((backend) => backend.id === id)?.modelAllowlist) }
  const cli = backendStatus?.backends.find((backend) => backend.id === cliId)
  const cliModels = allModels.filter((model) => model.channelType === 'cli' && model.backendType === cliId)
  const filteredCliModels = cliModels.filter((model) => `${model.name} ${model.modelId} ${model.provider}`.toLowerCase().includes(cliQuery.toLowerCase()))
  const cliModelsEmptyText = cliModels.length > 0
    ? t('cliConfig.modelAllowlistNoMatches')
    : cli?.installed
      ? cli.healthMessage ?? t('cliConfig.modelAllowlistEmpty')
      : uiText('未检测到该 CLI，暂无可用模型')
  const beginAdd = () => { setError(null); setChannel({ id: addableIds[0] ?? CUSTOM_ID, fresh: true, tab: 'info' }) }
  const subscriptionIds = ['openai-codex', 'xai'] as const
  const openSubscription = (id: typeof subscriptionIds[number]) => setChannel({ id, tab: 'credentials', oauth: true })
  const beginSubscriptionLogin = () => openSubscription(subscriptionIds.find((id) => {
    const status = providers[id]?.oauthConfigured
    return status !== true && status !== null
  }) ?? subscriptionIds[0])
  const auxiliaryText = useAuxiliaryText()
  const blocks: PrototypeFormBlockInput[] = [{ isSeg: true, segs: segList(['Chat API', '订阅登录', 'CLI 派遣', '本地模型', '辅助模型'], tab, (next) => { setTab(next); setSelection(null) }, auxiliaryText) }]
  if (tab === '辅助模型') {
    blocks.push({ content: createElement(AuxiliaryRouting) })
  } else if (tab === '本地模型') {
    blocks.push({ content: createElement(LocalRuntimePanel, { catalog, openProvider }) })
  } else {
    const sections: NonNullable<PrototypeFormBlockInput['sections']> = tab === 'Chat API' ? [{ title: 'Chat API', hasAct: true, act: uiText('＋ 添加服务商'), actClick: beginAdd, isEmpty: !chatApiIds.some(isConfigured), empty: uiText('还没有接入任何 Chat API 服务商 —— 点右上「＋ 添加服务商」'), rows: chatApiIds.filter(isConfigured).map((id) => { const config = providers[id]; const rowName = config?.displayName ?? providerLabels[id] ?? id; return { name: rowName, on: selection === id, click: () => { setSelection(id); openProvider(id) }, hasIco: true, pid: `${id} ${config?.displayName ?? ''}`.trim(), noIco: false, meta: config?.modelPolicy?.disabled ? uiText('已停用') : config?.apiKeysUnavailable ? t('apiConfig.credentialStatusUnavailable') : config?.apiKeys?.length ? uiText("{{p0}} 个密钥", { p0: String(config.apiKeys.length) }) : uiText("未配置"), tags: [{ t: id === 'doubao_voice' ? uiText('实时语音通话') : uiText('{{count}} 个模型', { count: modelRows(id).length }), c: 'var(--text-tertiary)' }], bg: selection === id ? 'var(--selected)' : 'transparent', dim: 1, mbg: 'var(--surface-2)', mfg: 'var(--text-secondary)' } }) }]
      : tab === '订阅登录' ? [{ title: uiText("订阅登录"), hasAct: true, act: uiText('＋ 登录订阅'), actClick: beginSubscriptionLogin, rows: subscriptionIds.map((id) => ({ name: providerLabels[id], on: selection === id, click: () => { setSelection(id); openSubscription(id) }, hasIco: true, pid: id, noIco: false, meta: providers[id]?.modelPolicy?.disabled ? uiText('已停用') : providers[id]?.oauthConfigured === null ? t('apiConfig.credentialStatusUnavailable') : providers[id]?.oauthConfigured ? uiText('{{count}} 个账号', { count: providers[id]?.oauthAccounts?.length ?? 1 }) : uiText("未登录"), tags: [{ t: uiText('订阅'), c: 'var(--text-tertiary)' }], bg: selection === id ? 'var(--selected)' : 'transparent', dim: 1, mbg: 'var(--surface-2)', mfg: 'var(--text-secondary)' })) }]
      : [{ title: uiText("CLI 派遣"), hasNote: true, note: uiText("CLI 凭据由自身保管。") + ' ' + t('prototype.directory.runtime'), hasAct: true, act: uiText('CLI 派遣设置'), actClick: () => { selectCli(cliId); setCliOpen(true) }, rows: backendStatus?.backends.filter((backend) => backend.id !== 'native_agent').map((backend) => ({ name: backend.name, on: selection === backend.id, click: () => { setSelection(backend.id); selectCli(backend.id); setCliOpen(true) }, noIco: true, mark: '>_', mbg: 'var(--surface-2)', mfg: 'var(--text-secondary)', meta: backend.installed ? `${backend.version ?? ''} · ${backend.authStatus ?? (backend.available ? uiText("就绪") : uiText("未登录"))}` : uiText("未检测到"), tags: [{ t: backend.available ? uiText('就绪') : backend.healthMessage ?? uiText('未就绪'), c: backend.available ? 'var(--success)' : 'var(--text-faint)' }], bg: selection === backend.id ? 'var(--selected)' : 'transparent', dim: backend.installed ? 1 : 0.62 })) ?? [] }]
    blocks.push({ isExec: true, cols: '1fr', sections })
  }
  if (error || catalog.error) blocks.push({ isCaption: true, caption: error ?? catalog.error })
  const values: PrototypeFormValues = {
    cliOpen, cliClose: () => setCliOpen(false), cliSub: uiText('管理本机 CLI 登录与模型目录'), cliList: backendStatus?.backends.filter((backend) => backend.id !== 'native_agent').map((backend) => ({ name: backend.name, sub: backend.version ?? uiText("未检测到"), on: backend.id === cliId, click: () => selectCli(backend.id), bg: backend.id === cliId ? 'var(--selected)' : 'transparent', dot: backend.available ? 'var(--success)' : 'var(--disabled)' })), cliName: cli?.name ?? cliId, cliDesc: cli?.healthMessage ?? uiText('凭据由 CLI 自身保存'),
    cliRows: [{ k: uiText('安装'), v: cli?.installed ? cli.version ?? uiText('已安装') : uiText('未检测到'), c: 'var(--text-secondary)' }, { k: uiText('认证'), v: cli?.authStatus ?? (cli?.available ? uiText('已连接') : uiText('未知')), c: 'var(--text-secondary)' }], cliQ: cliQuery, cliQInput: setCliQuery, cliWlCount: cliModels.length, cliWlOnCount: cliAllowlist?.length ?? cliModels.length, cliWlNote: uiText('空列表沿用渠道默认模型目录。'),
    cliModels: filteredCliModels.map((model) => { const on = !cliAllowlist?.length || cliAllowlist.includes(model.modelId); return { id: model.modelId, name: model.name, vendor: model.provider, on, cBg: on ? 'var(--accent)' : 'transparent', cBd: on ? 'var(--accent)' : 'var(--border-strong)', click: () => setCliAllowlist(on ? (cliAllowlist?.length ? cliAllowlist : cliModels.map((item) => item.modelId)).filter((id) => id !== model.modelId) : [...(cliAllowlist ?? []), model.modelId]) } }), cliModelsEmpty: filteredCliModels.length === 0, cliModelsEmptyText, cliShowAll: () => setCliAllowlist(undefined), cliKeepCur: () => { const model = useWorkbenchStore.getState().selectedModel; setCliAllowlist(model ? [model] : undefined) },
    cliSaveWl: () => { void run(async () => { await window.workbench.updateCliConfig({ modelAllowlist: { [cliId]: cliAllowlist ?? [] } }); await refreshAvailableModels(true) }) }, cliLogin: () => { void run(async () => { const result = await window.workbench.loginCli(cliId); if (!result.success) throw new Error(result.message); await refreshAvailableModels(true) }) }, cliRefresh: () => { void run(async () => { await window.workbench.detectSingleCli(cliId); await refreshAvailableModels(true) }) },
  }
  return { blocks, values }
}

export function AgentChannelDialog({ channel, catalog, onPreset, onClose, onOpenBilling, onModelUsed, onOpenCapabilityRouting }: {
  channel: AgentChannelSelection
  catalog: ReturnType<typeof useAgentChannelCatalog>
  onPreset: (selection: AgentChannelSelection) => void
  onClose: () => void
  onOpenBilling: () => void
  onModelUsed: () => void
  onOpenCapabilityRouting: (model?: string, kind?: 'model3d') => void
}) {
  const uiText = usePrototypeText()
  const { providers, modelRows, activeModel, addableIds, providerLabel, customProviderId, saveProvider } = catalog
  useEffect(() => {
    if (!catalog.loaded && catalog.error) {
      useWorkbenchStore.getState().addToast({ type: 'error', message: catalog.error })
      onClose()
    }
  }, [catalog.loaded, catalog.error, onClose])
  if (!catalog.loaded) return null
  return createElement(SectionDraftContext.Provider, { value: null }, createElement(Suspense, { fallback: null }, createElement(ProviderChannelManager, {
    key: channel.id, provider: channel.id, name: channel.id === CUSTOM_ID ? '' : providerLabel(channel.id),
    config: { ...(providers[channel.id] ?? emptyProvider()), ...(channel.oauth ? { authType: 'oauth' as const } : {}) },
    fresh: channel.fresh, initialTab: channel.tab, models: modelRows(channel.id),
    currentModelId: activeModel?.channelType === 'api' && activeModel.providerId === channel.id ? activeModel.modelId : providers[channel.id]?.defaultModel,
    presets: [...addableIds.map(id => ({ id, name: providerLabel(id) })), { id: CUSTOM_ID, name: uiText('自定义') }],
    onPreset: id => onPreset({ id, fresh: true, tab: 'info' }), resolveId: customProviderId,
    onSaved: saveProvider,
    onClose, onOpenBilling, onModelUsed, onOpenCapabilityRouting,
  })))
}
