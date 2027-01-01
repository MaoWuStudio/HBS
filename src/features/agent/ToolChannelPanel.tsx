// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { SearchField } from '@/components/ui/SearchField'
import { ChevronDown, ChevronRight, Info } from 'lucide-react'
import { inferAgentApiProvider } from '@shared/agents/agentProfiles'
import { isStandardWebSearchProvider, type WebSearchSettingsDto } from '@shared/contracts/webSearch'
import { previewDirectModelRoute } from '@shared/providers/directModelProtocol'
import {
  isOfficialGoogleGenerateContentBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl,
  resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint, OFFICIAL_API_PROVIDER_PRESETS,
} from '@shared/providers/providerDefaults'
import { resolveProviderHostedToolCandidate, resolveProviderHostedToolProtocol } from '@shared/providers/providerHostedTools'
import { mediaReadImplementationKey, resolveMediaReadRoute, type MediaReadRoute } from '@shared/tools/mediaRead'
import { compileToolExecutionPlan, resolveWebSearchExecutionPreference } from '@shared/tools/toolExecutionPlan'
import { useWorkbenchStore } from '@/store'
import { selectSessionById } from '@/store/sessionIndexSelectors'
import { useAgentChannelCatalog } from './prototypeAgentModels'
import type { PrototypeAgentResources } from './prototypeAgentResources'
import { useAgentConfigurationRevision } from './useAgentConfigurationRevision'
import { useAgentToolsText } from './useAgentToolsText'
import { SEARCH_DISCLOSURE, SEARCH_EXECUTION_LABELS, webSearchPreferenceRows } from './webSearchPreferenceRows'

export function ToolSwitch({ label, checked, disabled, onClick }: {
  label: string; checked: boolean; disabled: boolean; onClick: () => void
}) {
  return <button type="button" role="switch" className="hbs-plugins-switch" aria-label={label}
    aria-checked={checked} disabled={disabled} onClick={onClick}>
    <span className="hbs-plugins-switch-track"><span className="hbs-plugins-switch-thumb" /></span>
  </button>
}

type Catalog = ReturnType<typeof useAgentChannelCatalog>
type Model = ReturnType<typeof configuredModels>[number]

function isKnownEndpoint(route: NonNullable<ReturnType<typeof previewDirectModelRoute>>) {
  if (route.provider === 'openai') return Boolean(resolveOfficialOpenAIEndpoint(route.baseUrl))
  if (route.provider === 'openai-codex') return Boolean(resolveOfficialOpenAICodexEndpoint(route.baseUrl))
  if (route.provider === 'google') return isOfficialGoogleGenerateContentBaseUrl(route.baseUrl)
  if (route.provider === 'google-vertex') return isOfficialGoogleVertexOpenApiBaseUrl(route.baseUrl)
  return OFFICIAL_API_PROVIDER_PRESETS.some(preset => preset.id === route.provider
    && preset.defaultEndpoint === route.baseUrl?.replace(/\/+$/u, ''))
}

function configuredModels(catalog: Catalog, owner: PrototypeAgentResources) {
  const provider = owner.profile?.apiProvider ?? inferAgentApiProvider(owner.profile?.model)
  return catalog.allModels.flatMap(model => {
    const channel = model.providerId
    if (model.channelType !== 'api' || !channel || !model.available) return []
    const config = catalog.providers[channel]
    const route = previewDirectModelRoute(channel, model.modelId, config)
    const profile = channel === provider && (owner.profile?.model === model.modelId || owner.profile?.model === model.id)
    return [{ id: model.id, label: catalog.providerLabel(channel), model: model.modelId,
      profile, route, arkWebSearch: model.arkWebSearch, oauth: config?.authType === 'oauth', adapter: config?.protocolAdapterId, verifiedEndpoint: route && isKnownEndpoint(route),
      media: route && resolveMediaReadRoute(route) }]
  }).sort((a, b) => Number(b.profile) - Number(a.profile))
}

function ChannelRow({ title, subtitle, status, open, toggle, children, highlight }: {
  title: string; subtitle: string; status: string; open: boolean; toggle: () => void; children: ReactNode; highlight?: boolean
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (highlight) ref.current?.focus() }, [highlight])
  return <div className="hbs-tool-channel">
    <button type="button" ref={ref} aria-expanded={open} className="hbs-tool-channel-row" onClick={toggle}>
      <span>{title}<small>{subtitle}</small></span>
      <span className="hbs-tool-channel-status">{status}{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</span>
    </button>
    {open && <div className="hbs-tool-channel-contents">{children}</div>}
  </div>
}

const mediaRoutes = [
  { id: 'openai', label: 'OpenAI', subtitle: 'Responses · video_read · input_audio',
    note: '视频按模型请求提供画面与声音，音频通过 input_audio 输入。停用后也无法手动复核附件。' },
  { id: 'google', label: 'Google', subtitle: 'Gemini · videoMetadata · audioMetadata',
    note: '可选择时间和音视频轨道。按区间分析时，渠道仍可能接收整个文件。' },
] as const

export function MediaChannels({ owner, selected, alias }: { owner: PrototypeAgentResources; selected: boolean; alias?: string }) {
  const text = useAgentToolsText()
  const catalog = useAgentChannelCatalog()
  const models = configuredModels(catalog, owner)
  const initial = alias && (alias === 'video_read' || alias === 'input_audio' ? 'openai' : 'google')
  const [expanded, setExpanded] = useState<MediaReadRoute | 'absent' | 'unknown' | null>(initial || null)
  const absent = models.filter(model => !model.media && (model.adapter || model.verifiedEndpoint))
  const unknown = models.filter(model => !model.media && !model.adapter && !model.verifiedEndpoint)
  const details = (items: Model[]) => items.map(model => <div className="hbs-tool-model" key={model.id}>
    <span>{model.label} · {model.model}{model.profile && <em>{text('助手默认')}</em>}</span>
    <span>{model.adapter ? text('协议适配器 · {{name}}', { name: model.adapter }) : model.route?.providerName ?? text('无法确定协议')}
      {model.media && !model.verifiedEndpoint && <em>{text('兼容性未验证')}</em>}
    </span>
  </div>)
  return <>
    {mediaRoutes.map(({ id, label, subtitle, note }) => {
      const key = mediaReadImplementationKey(id)
      const enabled = owner.profile?.tools[key] !== false
      const matches = models.filter(model => model.media === id)
      const status = !enabled ? text('已停用') : !catalog.loaded ? '…' : !matches.length ? text('无匹配模型')
        : !selected ? text(id === 'openai' ? '仅手动复核' : '未分配') : text('{{count}} 个匹配模型', { count: matches.length })
      return <ChannelRow key={id} title={label} subtitle={subtitle} status={status} open={expanded === id}
        toggle={() => setExpanded(expanded === id ? null : id)} highlight={id === initial}>
        <div className="hbs-tool-model">
          <span>{text('使用此渠道实现')}</span>
          <ToolSwitch label={text('允许 {{provider}} 音视频读取', { provider: label })}
            checked={enabled} disabled={!owner.profile || owner.saving} onClick={() => {
              void owner.updateProfile(profile => ({ ...profile, tools: { ...profile.tools, [key]: !enabled } }))
            }} />
        </div>
        <p className="hbs-tool-note">{text(note)}</p>
        {details(matches)}
      </ChannelRow>
    })}
    {catalog.loaded && absent.length > 0 && <ChannelRow title={text('未接入')}
      subtitle={text('鸿宝书尚未为这些模型或协议适配器接入音视频读取。')}
      status={String(absent.length)} open={expanded === 'absent'} toggle={() => setExpanded(expanded === 'absent' ? null : 'absent')}>
      {details(absent)}
    </ChannelRow>}
    {catalog.loaded && unknown.length > 0 && <ChannelRow title={text('兼容性未验证')}
      subtitle={text('当前配置无法确认这些渠道的音视频支持。')}
      status={String(unknown.length)} open={expanded === 'unknown'} toggle={() => setExpanded(expanded === 'unknown' ? null : 'unknown')}>
      {details(unknown)}
    </ChannelRow>}
    {catalog.error && <p role="alert">{catalog.error}</p>}
  </>
}

function searchProjection(model: Model, selected: boolean, settings: WebSearchSettingsDto, preference: unknown) {
  const route = model.route
  if (!route) return
  const hostedCandidate = resolveProviderHostedToolCandidate({
    capability: 'web.search',
    protocol: route.providerName === 'openai-chat-completions' && route.provider === 'deepseek'
      ? 'openai-compatible-chat-completions' : resolveProviderHostedToolProtocol(route.providerName),
    provider: route.provider, endpoint: route.baseUrl, model: route.model, oauth: model.oauth, arkWebSearch: model.arkWebSearch,
  })
  const host = settings.providers.find(entry => entry.providerId === settings.activeProviderId && isStandardWebSearchProvider(entry.providerId))
  const hostSearchExecutable = Boolean(host && !host.configurationIssue && host.runtimeAvailable !== false
    && host.hasApiKey && (host.status === 'enabled' || host.reusesChannelApiKey))
  const plan = compileToolExecutionPlan({
    preference: resolveWebSearchExecutionPreference(preference), searchPermitted: selected,
    hostSearchExecutable, hostedCandidate,
    identity: { provider: route.provider, model: route.model, endpoint: route.baseUrl },
  })
  return { plan, host, candidate: hostedCandidate }
}

export function WebSearchChannels({ owner, selected, alias, settingsOnly, configure }: {
  owner: PrototypeAgentResources; selected: boolean; alias?: string; settingsOnly: boolean; configure: () => void
}) {
  const text = useAgentToolsText()
  const catalog = useAgentChannelCatalog()
  const revision = useAgentConfigurationRevision()
  const session = useWorkbenchStore(state => selectSessionById(state, state.currentSessionId) ?? null)
  const [settings, setSettings] = useState<WebSearchSettingsDto | null>(null)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState<string | null>()
  const [query, setQuery] = useState('')
  const catalogErrorId = useId()
  useEffect(() => {
    let active = true
    void window.workbench.getWebSearchSettings().then(result => {
      if (active) { setSettings(result); setError(undefined) }
    }).catch(failure => { if (active) setError(String(failure)) })
    return () => { active = false }
  }, [revision])
  const run = async (callback: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    try { await callback(); setError(undefined) }
    catch (failure) { setError(String(failure)) }
    finally { setBusy(false) }
  }
  const rows = webSearchPreferenceRows(owner, session, settings, setSettings, run, text)
  const preference = owner.profile?.webSearchExecution ?? settings?.execution
  const disclosure = text(SEARCH_DISCLOSURE)
  const models = settings && !settingsOnly ? configuredModels(catalog, owner).map(model => ({
    ...model, search: searchProjection(model, selected, settings, preference),
  })).filter(model => [model.label, model.model, model.route?.providerName, model.search?.candidate?.profile.wireName]
    .join(' ').toLowerCase().includes(query.toLowerCase().trim())) : []
  const highlight = alias && models.find(model => model.search?.candidate?.profile.wireName === alias)?.id
  if (!settings) return <p role="status">{error || text('正在加载…')}</p>
  return <>
    {error && <p role="alert">{error}</p>}
    {settingsOnly ? <>
      <div className="hbs-tool-section-label">{text('搜索执行方式')}
        <button type="button" aria-label={text('关于搜索执行方式')} aria-description={disclosure}
          data-hbs-tooltip={disclosure}><Info size={14} /></button>
      </div>
      {rows.map(row => <div className="hbs-tool-search-setting" key={row.label}>
        <span>{row.label}<small>{row.description}</small></span>
        <div role="group" aria-label={row.label} aria-description={row.hint}>
          {row.options.map(option => <button type="button" key={option.name} disabled={busy || owner.saving}
            aria-pressed={option.on} onClick={option.click}>{option.name}</button>)}
        </div>
      </div>)}
      <button type="button" className="hbs-tool-link" onClick={configure}>{text('管理外部搜索服务')} ›</button>
    </> : <>
      <div className="hbs-tool-search-setting">
        <span>{text('智能体默认')} · {text(SEARCH_EXECUTION_LABELS[resolveWebSearchExecutionPreference(preference)])}
          <small>{text('按配置预览，实际执行还取决于会话偏好与权限。')}</small>
        </span>
        <SearchField value={query} placeholder={text('搜索渠道或模型')} aria-label={text('搜索渠道或模型')}
          aria-busy={!catalog.loaded && !catalog.error} aria-describedby={catalog.error ? catalogErrorId : undefined}
          onValueChange={setQuery} />
      </div>
      {catalog.error && <p id={catalogErrorId} role="alert">{catalog.error}</p>}
      {catalog.loaded && !models.length && <p className="hbs-tool-note">{text('无匹配模型')}</p>}
      {models.map(model => {
        const result = model.search
        const route = result?.plan.search.route
        const status = !selected ? text('未分配') : !result ? text(model.adapter ? '未接入' : '兼容性未验证') : route === 'hosted'
          ? text(result.plan.hostedSelections[0]?.compatibility === 'unknown' ? '供应商搜索 · 未验证' : '供应商搜索')
          : route === 'host' ? text('自备搜索') : text(result.plan.preference === 'off' ? '关闭搜索' : '不可用')
        const support = result?.candidate?.evidence.support
        const detail = support === 'supported' ? text('支持') : support === 'unsupported' ? text('不支持')
          : !model.adapter && (!model.verifiedEndpoint || support === 'unknown') ? text('兼容性未验证') : text('未接入')
        const wireName = route === 'host' ? 'web_search' : result?.plan.hostedSelections[0]?.wireName
        return <ChannelRow key={model.id} title={model.label} subtitle={model.model} status={status}
          open={(expanded === undefined ? highlight : expanded) === model.id}
          toggle={() => setExpanded((expanded === undefined ? highlight : expanded) === model.id ? null : model.id)}
          highlight={highlight === model.id}>
          {model.route && <div className="hbs-tool-model">{text('协议')}<code>{model.route.providerName}</code></div>}
          {model.adapter && <div className="hbs-tool-model">{text('协议适配器 · {{name}}', { name: model.adapter })}</div>}
          <div className="hbs-tool-model">{text('供应商搜索')}<span>{detail}</span></div>
          {result?.host && <div className="hbs-tool-model">{text('自备搜索')}<span>{result.host.displayName}</span></div>}
          {wireName && <div className="hbs-tool-model">{text('预计声明')}<code>{wireName}</code></div>}
        </ChannelRow>
      })}
    </>}
  </>
}
