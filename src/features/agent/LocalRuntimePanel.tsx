// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Database, Download, Monitor, Play, RefreshCw, Server, Settings2, Square, X } from 'lucide-react'
import { isEnginePackage, publishEngineDescriptors } from '@shared/contracts/localModelCatalog'
import type { LocalDownload, LocalRuntimeModel, LocalRuntimeRequest, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { decideModel } from '@shared/providers/modelDirectory'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import type { ChannelManagerTab } from '@/frontends/default/templates/ChannelManagerTemplate'
import type { useAgentChannelCatalog } from './prototypeAgentModels'
import { AcquireModelDialog, DownloadDialog, LocalModelDialog, LocalServiceDialog, localEndpoint, runtimeError, type LocalServiceDraft } from './LocalRuntimeDialogs'
import { LocalModelLibrary } from './LocalModelLibrary'
import { LocalGenerationService } from './LocalGenerationService'
import { LiveModelProfileDialog } from './LiveModelProfileDialog'
import { localRealtimeUrl } from '@shared/contracts/localLiveVoice'
import { isLocalLiveChannelId } from '@shared/contracts/voiceRouting'
import '@/frontends/default/templates/ChannelManagerTemplate.css'
import './LocalRuntimePanel.css'

interface PanelProps {
  catalog: ReturnType<typeof useAgentChannelCatalog>
  openProvider: (id: string, tab?: ChannelManagerTab) => void
}
const ollamaRoot = 'http://127.0.0.1:11434'
const initialState: LocalRuntimeSnapshot = { status: 'unknown', owned: false, models: [] }
const tag = (name: string) => name.replace(/:latest$/iu, '')

export function LocalRuntimePanel({ catalog, openProvider }: PanelProps) {
  const text = usePrototypeText()
  const { t } = useI18n()
  const [editor, setEditor] = useState<{ id?: string; draft: LocalServiceDraft; detected?: number; external: boolean }>()
  const [library, setLibrary] = useState(false)
  const [acquiring, setAcquiring] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [error, setError] = useState('')
  const services = Object.entries(catalog.providers).filter(([, config]) => config.authType !== 'oauth' && isLoopbackProviderEndpoint(config.baseUrl))
  const [, setEngineCatalog] = useState<LocalRuntimeSnapshot>()
  const plugins = services.map(([, c]) => c.localRuntime?.managedPackage).filter(isEnginePackage).join(',')
  useEffect(() => {
    if (!plugins) return
    let disposed = false
    void window.workbench.localRuntime({ action: 'discover' }).then(snapshot => {
      if (!disposed && snapshot.discovery) {
        publishEngineDescriptors(snapshot.discovery.items.flatMap(row => row.descriptor ?? []))
        setEngineCatalog(snapshot)
      }
    }).catch(reason => { if (!disposed) setError(runtimeError(reason, text)) })
    return () => { disposed = true }
  }, [plugins, text])
  const detect = async () => {
    setDetecting(true)
    setError('')
    try {
      const state = await window.workbench.localRuntime({ action: 'detect', baseUrl: ollamaRoot })
      if (state.status !== 'online') throw new Error(state.error || text('未连接'))
      setEditor({ external: !state.owned, detected: state.models.length,
        draft: { displayName: 'Ollama', baseUrl: ollamaRoot, localRuntime: { engine: 'ollama', startup: 'connect' } } })
    } catch (failure) { setError(runtimeError(failure, text)) }
    finally { setDetecting(false) }
  }
  const save = async (draft: LocalServiceDraft, skipCheck: boolean) => {
    const { baseUrl, localRuntime } = draft
    if (!editor?.id && localRuntime.managedPackage && services.some(([, item]) =>
      item.localRuntime && item.localRuntime.managedPackage === localRuntime.managedPackage && item.localRuntime.packageSource === localRuntime.packageSource
      && Object.keys(item.localRuntime.generationModels ?? {})[0] === Object.keys(localRuntime.generationModels ?? {})[0])) {
      throw new Error(text('模型已在名单中'))
    }
    const existing = Object.entries(catalog.providers).find(([id, config]) =>
      id !== editor?.id && config.authType !== 'oauth' && localEndpoint(config.baseUrl) === baseUrl)
    if (existing) {
      if (editor?.id || localRuntime.engine === 'generation' || existing[1].localRuntime?.engine === 'generation') throw new Error(text('此地址已接入'))
      setEditor(undefined)
      openProvider(existing[0], 'catalog')
      return
    }
    const addr = new URL(baseUrl)
    const local = isLoopbackProviderEndpoint(baseUrl)
    const provider = editor?.id ?? catalog.customProviderId(local ? 'local-' + (localRuntime.managedPackage || addr.port || 'default') : addr.host)
    if (!editor?.id && !skipCheck) {
      if (localRuntime.engine === 'compatible') {
        const result = await window.workbench.readProviderModelCatalog({ provider, draft: { baseUrl }, force: true })
        if (result.status !== 'ready' && result.status !== 'empty') throw new Error(result.reason ?? t('prototype.channel.localCatalogUnavailable'))
      } else if (localRuntime.engine === 'ollama' && localRuntime.startup === 'connect') {
        const state = await window.workbench.localRuntime({ action: 'detect', baseUrl: addr.origin })
        if (state.status !== 'online') throw new Error(state.error || text('未连接'))
      }
    }
    const saved = await window.workbench.updateConfig({
      provider, baseUrl, displayName: draft.displayName || (local ? text('本地模型') : addr.host),
      ...(!editor?.id && { authType: 'api_key' }), ...(local && { localRuntime }),
    })
    catalog.saveProvider(provider, saved)
    setAcquiring(false)
    setEditor(undefined); setError('')
    if (draft.install) {
      try { await window.workbench.localRuntime({ provider, baseUrl, action: draft.install }) }
      catch (failure) { setError(runtimeError(failure, text)) }
    }
    if (!editor?.id && localRuntime.engine === 'compatible') openProvider(provider, skipCheck ? 'credentials' : 'catalog')
    await refreshAvailableModels(false)
  }

  return <div className="hbs-local">
    <div className="hbs-local__title">
      <strong>{text('本地模型')}</strong>
      <div className="hbs-local__actions">
        <button type="button" className="hbs-channel__link" aria-expanded={library} disabled={!catalog.loaded}
          onClick={() => setLibrary(!library)}><Database size={14} />{text('模型资源库')}</button>
        <button type="button" className="hbs-channel__link" disabled={!catalog.loaded || detecting}
          onClick={() => setAcquiring(true)}><Download size={14} />{text('获取模型')}</button>
        <button type="button" className="hbs-channel__link" disabled={!catalog.loaded || detecting}
          onClick={() => setEditor({ external: false, draft: { displayName: text('本地模型'),
            baseUrl: 'http://localhost:11434/v1', localRuntime: { engine: 'compatible', startup: 'connect' } } })}>
          {text('＋ 添加本地服务')}
        </button>
      </div>
    </div>
    {library && <LocalModelLibrary />}
    {!services.length && catalog.loaded && <div className="hbs-local__empty">
      <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={detecting} onClick={() => void detect()}>
        {text(detecting ? '正在连接…' : '检测 Ollama')}
      </button>
    </div>}
    {error && <div className="hbs-local-error" role="alert">{error}</div>}
    {services.map(([id, config]) => config.localRuntime?.engine === 'generation'
      ? <LocalGenerationService key={JSON.stringify([id, config.baseUrl, config.localRuntime.startup, config.localRuntime.managedPackage, config.localRuntime.idleMinutes, config.modelPolicy?.disabled])}
        catalog={catalog} id={id} config={config} openCredentials={() => openProvider(id, 'credentials')} configure={external => setEditor({
          id, external, draft: { baseUrl: config.baseUrl!, displayName: catalog.providerLabel(id), localRuntime: config.localRuntime! },
        })} />
      : <Service key={JSON.stringify([id, config.baseUrl, config.localRuntime?.engine, config.localRuntime?.startup, config.modelPolicy?.disabled])}
      catalog={catalog} id={id} config={config} openProvider={openProvider} configure={external => setEditor({
        id, external, draft: { baseUrl: config.baseUrl!, displayName: catalog.providerLabel(id), localRuntime: config.localRuntime ?? { engine: 'compatible', startup: 'connect' } },
      })} />)}
    {acquiring && <AcquireModelDialog close={() => setAcquiring(false)} save={draft => save(draft, false)} />}
    {editor && <LocalServiceDialog initial={editor.draft} editing={!!editor.id} external={editor.external} draftProvider={catalog.customProviderId('local-generation-draft')}
      {...(editor.detected !== undefined && { detected: editor.detected })} close={() => setEditor(undefined)} save={save} />}
  </div>
}

function DownloadRow({ job, cancel, busy }: { job: LocalDownload; cancel: () => void; busy: boolean }) {
  const text = usePrototypeText()
  if (job.status === 'failed' || job.error) return <div className="hbs-local-error" role="alert">{job.model} · {runtimeError(job.error || 'ollama_pull_failed', text)}</div>
  if (job.status !== 'downloading') return null
  const progress = job.total && job.total > 0 && job.completed !== undefined ? job.completed / job.total : undefined
  return <div className="hbs-local__download">
    <div>
      <span>{text('下载中…')} {job.model}</span>
      {progress !== undefined && <span>{Math.floor(progress * 100)}%</span>}
      <progress aria-label={job.model} max={1} value={progress} />
    </div>
    <button type="button" className="hbs-channel__icon" disabled={busy} aria-label={text('取消下载') + ' · ' + job.model}
      data-hbs-tooltip={text('取消下载')} onClick={cancel}><X size={15} /></button>
  </div>
}

function Service({ catalog, id, config, openProvider, configure }: PanelProps & {
  id: string; config: RendererApiProviderConfig; configure: (external: boolean) => void
}) {
  const text = usePrototypeText()
  const { locale } = useI18n()
  const baseUrl = config.baseUrl!
  const native = config.localRuntime?.engine === 'ollama'
  const disabled = !!config.modelPolicy?.disabled
  const name = catalog.providerLabel(id)
  const [snapshot, setSnapshot] = useState<LocalRuntimeSnapshot>(initialState)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [download, setDownload] = useState(false)
  const [selected, setSelected] = useState<LocalRuntimeModel>()
  const [liveModel, setLiveModel] = useState<string>()
  const liveLabel = locale === 'en-US' ? 'Groundcrawl' : '地爬接入'
  const canRegisterLive = !native && isLocalLiveChannelId(id) && !!localRealtimeUrl(baseUrl)
  const revision = useRef(0)
  const confirm = useScopedConfirmation(snapshot)
  const state = disabled ? 'disabled' : snapshot.status
  const online = state === 'online'
  const downloading = snapshot.downloads?.some(item => item.status === 'downloading')
  const canLoad = native && online
  const models = !online && !snapshot.models.length
    ? catalog.modelRows(id).map((row): LocalRuntimeModel => ({ name: row.modelId }))
    : snapshot.models
  const status = { online: '已连接', offline: '未连接', stopped: '未启动', unknown: '未检查', disabled: '已停用' }
  const settings = config.localRuntime
  const selectedModel = selected && (models.find(model => model.name === selected.name) ?? selected)
  const modelAlias = selectedModel && native
    ? (selectedModel.name.endsWith(':latest') ? tag(selectedModel.name) : selectedModel.name + ':latest') : undefined
  const preferences = settings?.models ?? {}
  const completed = JSON.stringify(snapshot.downloads?.filter(job => job.status === 'completed').map(job => job.model) ?? [])

  const record = (result: LocalRuntimeSnapshot) => {
    setSnapshot(prev => result.status !== 'online' && !result.models.length ? { ...result, models: prev.models } : result)
  }
  const request = async (payload: LocalRuntimeRequest) => {
    const current = ++revision.current
    const result = await window.workbench.localRuntime(payload)
    if (current === revision.current) record(result)
    return result
  }
  const refresh = async () => {
    if (native) return request({ action: 'refresh', provider: id, baseUrl })
    const current = ++revision.current
    const result = await window.workbench.readProviderModelCatalog({ provider: id, force: true })
    if (current !== revision.current) return
    record({
      status: ['ready', 'empty'].includes(result.status) ? 'online' : 'offline',
      owned: false, models: result.models.map(model => ({ name: model.id })),
      ...(result.reason && { error: result.reason }),
    })
  }
  const run = async (action: string, execute: () => Promise<unknown>) => {
    setBusy(action); setError('')
    try { await execute() }
    catch (failure) { setError(runtimeError(failure, text)) }
    finally { setBusy('') }
  }
  useEffect(() => {
    if (disabled) return
    void run('refresh', refresh)
    return () => { revision.current++ }
  }, [disabled, id, baseUrl, native, settings?.startup])
  // A download may have finished while the channel list was unmounted.
  useEffect(() => {
    if (completed === '[]') return
    catalog.reloadProviders(true)
    void Promise.resolve(refreshAvailableModels(false)).catch(failure => setError(runtimeError(failure, text)))
  }, [completed, catalog.reloadProviders, text])
  useEffect(() => {
    if (!downloading || busy) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const result = await request({ action: 'read', provider: id, baseUrl })
        if (!result.downloads?.some(item => item.status === 'downloading')) return
      } catch (failure) {
        if (!disposed) setError(runtimeError(failure, text))
      }
      if (!disposed) timer = setTimeout(() => void poll(), 800)
    }
    timer = setTimeout(() => void poll(), 800)
    return () => { disposed = true; clearTimeout(timer) }
  }, [downloading, busy, id, baseUrl, text])
  const setVisible = async (model: string, add: boolean) => {
    const policy = config.modelPolicy ?? {}
    const hidden = new Set(policy.hidden)
    if (add || hidden.has(model)) hidden.delete(model)
    else hidden.add(model)
    const saved = await window.workbench.updateConfig({
      provider: id, modelPolicy: { ...policy, hidden: [...hidden] },
      ...(add && { modelAllowlist: [...config.modelAllowlist ?? [], model], modelAllowlistMode: 'explicit' }),
    })
    catalog.saveProvider(id, saved)
    await refreshAvailableModels(false)
  }
  const stop = async () => {
    if (await confirm('stop', { title: text('停止服务') + ' · ' + name, body: text('将释放已加载的模型，保留已下载的文件。'), label: text('停止') },
      current => current.owned && !current.downloads?.some(item => item.status === 'downloading'))) {
      await run('stop', () => request({ action: 'stop', provider: id, baseUrl }))
    }
  }
  const pullButton = <button type="button" className="hbs-channel__link" disabled={!!busy} onClick={() => setDownload(true)}>
    <Download size={14} aria-hidden="true" />{text('下载模型')}
  </button>
  const subtitle = native ? (snapshot.owned ? text('鸿宝书启动') : online ? text('外部运行') : '') : text('OpenAI 兼容')
  const modelRow = (model: LocalRuntimeModel) => {
    const modelName = model.name
    const policy = decideModel(config, modelName)
    const listing = text('在对话列表显示')
    const spec = [!!model.size && formatBytes(model.size), model.quantization].filter(Boolean).join(' · ')
    const loaded = model.loaded
    const action = loaded ? 'release' : 'load'
    const actionKey = action + ':' + modelName
    const current = busy === actionKey
    const expiry = Date.parse(model.expiresAt ?? '')
    const detail = loaded && model.sizeVram !== undefined ? text('显存') + ' ' + formatBytes(model.sizeVram) : ''
    const stateLabel = model.cloud ? text('云端推理') : loaded === undefined ? text('未知') : text(loaded ? '已加载' : '未加载')
    const available = !disabled && !config.modelAllowlistUnavailable && !busy
    return <div className="hbs-local__model" key={modelName}>
      <div>
        <button className="hbs-local__name" type="button" onClick={() => setSelected(model)} aria-haspopup="dialog"
          disabled={!!busy || disabled} data-hbs-tooltip={modelName}>{modelName}<ChevronDown size={13} aria-hidden="true" /></button>
        {canRegisterLive && policy.visible && <button type="button" className="hbs-channel__link" aria-haspopup="dialog"
          disabled={!available} aria-label={liveLabel + ' · ' + modelName} onClick={() => setLiveModel(modelName)}>{liveLabel}</button>}
        {spec && <div className="hbs-channel__caption">{spec}</div>}
      </div>
      {canLoad && <><div className="hbs-local__state" data-cloud={model.cloud}
        data-hbs-tooltip={loaded && Number.isFinite(expiry) ? text('预计释放') + ' · ' + new Date(expiry).toLocaleString(locale) : undefined}>
        {stateLabel}{detail && <div className="hbs-channel__caption">{detail}</div>}
      </div>
      <div>{!model.cloud && loaded !== undefined && <button type="button" className="hbs-channel__link"
        aria-label={text(loaded ? '释放' : '加载') + ' · ' + modelName} disabled={!!busy}
        onClick={() => void run(actionKey, () => request({ provider: id, baseUrl, model: modelName, action }))}>
        {text(current ? loaded ? '释放中…' : '加载中…' : loaded ? '释放' : '加载')}
      </button>}</div></>}
      {policy.reason === 'model_not_allowed' && !config.modelAllowlistUnavailable
        ? <button className="hbs-channel__link" type="button" disabled={!available} aria-label={text('加入名单') + ' · ' + modelName}
          onClick={() => void run('show', () => setVisible(modelName, true))}>{text('加入名单')}</button>
        : <button role="switch" type="button" className="hbs-channel__switch" disabled={!available} aria-checked={policy.visible}
          aria-label={listing + ' · ' + modelName} data-hbs-tooltip={listing}
          onClick={() => void run('show', () => setVisible(modelName, false))} />}
    </div>
  }
  return <section className="hbs-local__service" aria-label={name}>
    <div className="hbs-local__header">
      <span className="hbs-channel__mark">{native ? <Server size={17} /> : <Monitor size={17} />}</span>
      <div className="hbs-local__identity">
        <button className="hbs-local__name" type="button" onClick={() => openProvider(id, 'credentials')} data-hbs-tooltip={text('管理渠道')}>{name}</button>
        <span className="hbs-local__status" data-state={state} role="status" data-hbs-tooltip={snapshot.version}>{text(status[state])}</span>
        <div className="hbs-channel__caption"><span>{baseUrl}</span>{subtitle && <> · <span>{subtitle}</span></>}</div>
      </div>
      <div className="hbs-local__actions">
        {canLoad && !!models.length && pullButton}
        {native && snapshot.owned && <button type="button" className="hbs-channel__icon" disabled={!!busy || downloading}
          aria-label={text('停止服务') + ' · ' + name} data-hbs-tooltip={text('停止服务')} onClick={() => void stop()}><Square size={14} /></button>}
        {native && state === 'stopped' ? <button type="button" className="hbs-channel__link" disabled={!!busy}
          onClick={() => void run('start', () => request({ action: 'start', provider: id, baseUrl }))}>
          <Play size={14} />{text(busy === 'start' ? '启动中…' : '启动')}
        </button> : !disabled && <button type="button" className={state === 'offline' ? 'hbs-channel__link' : 'hbs-channel__icon'}
          disabled={!!busy} data-hbs-tooltip={text('刷新')} aria-label={text(state === 'offline' ? '重试' : '刷新') + ' · ' + name}
          onClick={() => void run('refresh', refresh)}>{state === 'offline' ? text('重试') : <RefreshCw size={14} />}</button>}
        <button type="button" className="hbs-channel__icon" disabled={!!busy || downloading} data-hbs-tooltip={text('服务设置')}
          aria-label={text('服务设置') + ' · ' + name} onClick={() => configure(online && !snapshot.owned)}><Settings2 size={15} /></button>
      </div>
    </div>
    {(error || (snapshot.error && snapshot.error !== 'ollama_server_unavailable')) &&
      <div className="hbs-local-error" role="alert">{error || runtimeError(snapshot.error, text)}</div>}
    {snapshot.downloads?.map(job => <DownloadRow key={job.model} job={job} busy={!!busy}
      cancel={() => void run('cancel', () => request({ action: 'cancel', provider: id, baseUrl, model: job.model }))} />)}
    {models.length > 0 && <div data-running={canLoad} className="hbs-local__list">
      <div className="hbs-local__model hbs-channel__caption">
        <span>{text(online ? '模型' : '上次读取的模型')}</span>
        {canLoad && <><span>{text('运行状态')}</span><span /></>}
        <span>{text('对话列表')}</span>
      </div>
      {models.map(modelRow)}
    </div>}
    {online && !models.length && !downloading && <div className="hbs-local__empty"><span>{text('暂无模型')}</span>{native && pullButton}</div>}
    {download && <DownloadDialog name={name} close={() => setDownload(false)} start={async (model, showInChat) => {
      if (models.some(item => tag(item.name) === tag(model))) throw new Error(text('模型已在本机'))
      if (snapshot.downloads?.some(job => job.status === 'downloading' && tag(job.model) === tag(model))) throw new Error(text('已在下载'))
      await request({ action: 'pull', provider: id, baseUrl, model, showInChat })
    }} />}
    {liveModel && <LiveModelProfileDialog channelId={id} model={liveModel} localUrl={baseUrl} close={() => setLiveModel(undefined)} />}
    {selectedModel && <LocalModelDialog model={selectedModel} native={native && !selectedModel.cloud} online={online}
      initial={Object.hasOwn(preferences, selectedModel.name) ? preferences[selectedModel.name]
        : modelAlias && Object.hasOwn(preferences, modelAlias) ? preferences[modelAlias] : undefined}
      close={() => setSelected(undefined)}
      verify={async () => (await request({ action: 'verify', provider: id, baseUrl, model: selectedModel.name })).verified === true}
      save={async options => {
        const model = selectedModel.name
        const result = await window.workbench.localRuntime({ action: 'saveOptions', provider: id, baseUrl, model, options })
        if (result.status === 'disabled') throw new Error(text('已停用'))
        if (native) record(result)
        const updated = { ...preferences, [model]: options }
        if (!Object.keys(options).length) delete updated[model]
        if (modelAlias) delete updated[modelAlias]
        catalog.saveProvider(id, { ...config, localRuntime: { engine: 'compatible', startup: 'connect', ...settings, models: updated } })
      }} />}
  </section>
}
