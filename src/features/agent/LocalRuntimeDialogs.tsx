// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { LocalGenerationModel, LocalModelOptions, LocalRuntimeModel, LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import { formatBytes } from '@/features/files/components/fileViewerFormatting'
import { GenerationCatalogFields, GenerationProgram } from './LocalGenerationFields'

export const startupLabels = { connect: '仅连接已有服务', manual: '手动启动', 'on-demand': '首次使用时启动', app: '随鸿宝书启动' }
export function runtimeError(error: unknown, text: PrototypeText) {
  const raw = error instanceof Error ? error.message : String(error)
  const labels: Record<string, string> = {
    local_endpoint_changed: '服务地址已更改，请重新打开',
    local_model_options_unsupported: '当前模型不支持此设置',
    local_runtime_invalid_id: '请输入模型名称',
    local_settings_invalid: '请检查服务设置',
    local_service_protocol_conflict: '请检查服务设置',
    local_model_options_invalid: '请检查推理参数',
    local_preload_requires_residency: '预加载需要驻留时间',
    local_endpoint_invalid: '请填写本机服务地址',
    local_generation_program_invalid: '请检查启动程序路径',
    local_generation_start_failed: '启动失败',
    local_generation_stop_failed: '停止失败',
    local_generation_not_owned: '外部运行',
    local_generation_busy: '服务正在使用中',
    local_generation_probe_failed: '未连接',
    local_generation_catalog_error: '目录读取失败，可手动添加模型',
    ollama_start_endpoint_invalid: '自动启动需要本机 HTTP 地址',
    ollama_endpoint_invalid: '请填写本机服务地址',
    ollama_model_directory_invalid: '请检查模型目录',
    model_not_allowed: '模型未启用',
    ollama_local_endpoint_required: '请填写本机服务地址',
    ollama_server_unavailable: '未连接',
    ollama_server_not_owned: '外部运行',
    ollama_executable_invalid: '请检查 Ollama 程序路径',
    ollama_executable_not_found: '未找到 Ollama 程序',
    ollama_start_failed: '启动失败',
    ollama_stop_failed: '停止失败',
    ollama_busy: '服务正在使用中',
    ollama_model_missing: '未找到模型',
    ollama_model_not_added: '下载完成，未加入对话列表',
    ollama_cloud_model: '云端推理',
    ollama_load_failed: '加载失败',
    ollama_release_failed: '释放失败',
    ollama_pull_failed: '下载失败',
    ollama_response_invalid: '服务返回无效数据',
  }
  const code = /\b(?:(?:ollama|local)_\w+|model_not_allowed)/u.exec(raw)?.[0]
  if (code?.startsWith('ollama_http_')) return 'Ollama · HTTP ' + code.slice(12)
  return code && Object.hasOwn(labels, code) ? text(labels[code]!) : raw
}

export function LocalDialog({ title, children, submit, confirm, close, before, locked = false }: {
  title: string; children: ReactNode; submit: () => Promise<void>; confirm: string
  close: () => void; before?: ReactNode; locked?: boolean
}) {
  const text = usePrototypeText()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const focus = usePrototypeModalFocus(true)
  useNativeSurfaceOverlay(true)
  const busy = saving || locked
  return <>
    <div className="hbs-channel-backdrop" aria-hidden="true" onClick={() => { if (!saving) close() }} />
    <div ref={focus.rootRef} className="hbs-channel hbs-local-dialog" data-hbs-modal="svc" role="dialog" aria-modal="true"
      aria-label={title} tabIndex={-1} onKeyDownCapture={focus.onKeyDownCapture} onKeyDown={focus.onKeyDown}>
      <header className="hbs-channel__header"><strong>{title}</strong>
        <button ref={focus.closeRef} className="hbs-channel__icon" type="button" disabled={saving} onClick={close}
          aria-label={text('关闭')} data-hbs-tooltip={text('关闭')}><X size={16} /></button>
      </header>
      <form onSubmit={event => {
        event.preventDefault()
        if (busy) return
        // Disabling a focused form control returns keyboard ownership to the page.
        focus.rootRef.current?.focus({ preventScroll: true })
        setSaving(true)
        setError('')
        void submit().catch(failure => setError(runtimeError(failure, text))).finally(() => setSaving(false))
      }} onChange={() => setError('')}>
        <fieldset disabled={saving} className="hbs-channel__body">{children}
          {error && <div role="alert" className="hbs-local-error">{error}</div>}
        </fieldset>
        <footer className="hbs-channel__footer">
          {before}<span />
          <button type="button" className="hbs-channel__button" disabled={saving} onClick={close}>{text('取消')}</button>
          <button type="submit" className="hbs-channel__button hbs-channel__button--primary" disabled={busy}>{confirm}</button>
        </footer>
      </form>
    </div>
  </>
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="hbs-channel__field"><span>{label}</span>{children}</label>
}

export function localEndpoint(raw?: string) {
  if (!raw || !URL.canParse(raw)) return
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
  return url.origin + url.pathname.replace(/\/+$/u, '')
}

export interface LocalServiceDraft { displayName: string; baseUrl: string; localRuntime: LocalRuntimeSettings }
export function LocalServiceDialog({ initial, editing, external, detected, close, save, draftProvider }: {
  initial: LocalServiceDraft; editing: boolean; external: boolean; detected?: number
  draftProvider: string
  close: () => void; save: (draft: LocalServiceDraft, skipCheck: boolean) => Promise<void>
}) {
  const text = usePrototypeText()
  const { t } = useI18n()
  const [engine, setEngine] = useState(initial.localRuntime.engine)
  const [name, setName] = useState(initial.displayName)
  const [url, setUrl] = useState(initial.baseUrl)
  const [startup, setStartup] = useState(initial.localRuntime.startup)
  const [program, setProgram] = useState(initial.localRuntime.executable ?? '')
  const [directory, setDirectory] = useState(initial.localRuntime.modelDirectory ?? '')
  const [protocol, setProtocol] = useState(initial.localRuntime.generationProtocol ?? 'openai')
  const [models, setModels] = useState<Record<string, LocalGenerationModel>>({})
  const [pending, setPending] = useState(false)
  const generation = engine === 'generation'
  const registered = initial.localRuntime.engine === 'generation'
  const ollama = engine === 'ollama'
  const managed = (ollama || generation) && startup !== 'connect'
  const [allowSave, setAllowSave] = useState(false)
  const [skipCheck, setSkipCheck] = useState(false)
  const submit = async () => {
    let baseUrl = localEndpoint(url.trim())
    if (!baseUrl) throw new Error(t('prototype.channel.localAddress'))
    if (ollama) {
      if (!isLoopbackProviderEndpoint(baseUrl) || !['/', '/v1'].includes(new URL(baseUrl).pathname)) throw new Error(text('请填写本机服务地址'))
      baseUrl = new URL(baseUrl).origin + '/v1'
    }
    if ((editing || generation) && !isLoopbackProviderEndpoint(baseUrl)) throw new Error(text('请填写本机服务地址'))
    if (managed && generation && !program.trim()) throw new Error(text('请检查启动程序路径'))
    const generationModels = registered ? initial.localRuntime.generationModels ?? {}
      : Object.fromEntries(Object.entries(models).filter(([, item]) => item.enabled))
    const localRuntime: LocalRuntimeSettings = {
      engine, startup: managed ? startup : 'connect',
      ...(managed && program.trim() && { executable: program.trim() }),
      ...(managed && ollama && directory.trim() && { modelDirectory: directory.trim() }),
      ...(generation && { generationProtocol: protocol,
        ...((!registered || baseUrl !== initial.baseUrl) && { generationModels }) }),
    }
    try {
      await save({ baseUrl, displayName: name.trim(), localRuntime }, skipCheck)
    } catch (failure) {
      if (!editing && !managed && !generation) setAllowSave(true)
      throw failure
    }
  }
  return <LocalDialog title={text(editing ? '服务设置' : '添加本地服务')} submit={submit} close={close} locked={pending}
    confirm={text(editing || skipCheck ? '保存' : managed || generation ? '添加' : '连接本地服务')}>
    {!registered && <Field label={text('服务类型')}>
      <ThemedSelect value={engine} disabled={pending} onChange={event => {
        const next = event.target.value as LocalRuntimeSettings['engine']
        setEngine(next)
        if (name === 'Ollama' || name === text('本地模型') || name === text('本地生成')) {
          setName(next === 'ollama' ? 'Ollama' : text(next === 'generation' ? '本地生成' : '本地模型'))
        }
        if (!editing && (url === 'http://localhost:11434/v1' || url === 'http://127.0.0.1:9090/v1')) {
          setUrl(next === 'generation' ? 'http://127.0.0.1:9090/v1' : 'http://localhost:11434/v1')
        }
        setProgram(initial.localRuntime.engine === next ? initial.localRuntime.executable ?? '' : '')
        setStartup(initial.localRuntime.engine === next ? initial.localRuntime.startup : 'connect')
        setAllowSave(false); setSkipCheck(false)
      }}>
        <option value="ollama">Ollama</option><option value="compatible">{text('OpenAI 兼容')}</option>
        <option value="generation">{text('本地生成')}</option>
      </ThemedSelect>
    </Field>}
    {generation && <Field label={text('服务协议')}>
      {registered ? <span>{protocol === 'openai' ? text('OpenAI 兼容') : 'HBS 3D'}</span>
        : <ThemedSelect value={protocol} disabled={pending} onChange={event => {
          setModels({}); setProtocol(event.target.value === 'model3d' ? 'model3d' : 'openai')
        }}>
          <option value="openai">{text('OpenAI 兼容')}</option><option value="model3d">HBS 3D</option>
        </ThemedSelect>}
    </Field>}
    <Field label={text('名称')}><input value={name} onChange={event => setName(event.target.value)} /></Field>
    <Field label={text('服务地址')}><input aria-label={text('服务地址')} disabled={pending} value={url} onChange={event => {
      setUrl(event.target.value); setAllowSave(false); setSkipCheck(false)
    }} /></Field>
    {(ollama || generation) && <Field label={text('启动方式')}><ThemedSelect value={startup} onChange={event => {
      setStartup(event.target.value as LocalRuntimeSettings['startup']); setAllowSave(false); setSkipCheck(false)
    }}>{Object.entries(startupLabels).map(([value, label]) => <option key={value} value={value}>{text(label)}</option>)}</ThemedSelect></Field>}
    {managed && generation && <GenerationProgram value={program} set={setProgram} />}
    {managed && ollama && <>
      <Field label={text('程序')}><input value={program} placeholder="Ollama" onChange={event => setProgram(event.target.value)} /></Field>
      <Field label={text('模型存储目录')}><input value={directory} placeholder={text('跟随服务')} onChange={event => setDirectory(event.target.value)} /></Field>
      {external && url === initial.baseUrl && <p className="hbs-channel__caption">{text('当前复用外部服务，启动配置下次生效。')}</p>}
    </>}
    {generation && !registered && <GenerationCatalogFields key={protocol} provider={draftProvider}
      baseUrl={localEndpoint(url) ?? ''} scene={protocol === 'model3d'} models={models} change={setModels} pending={setPending} />}
    {ollama && detected !== undefined && url === initial.baseUrl && <p className="hbs-channel__caption">{text('已连接')} · {text('{{count}} 个模型', { count: detected })}</p>}
    {allowSave && <label className="hbs-local-check"><input type="checkbox" checked={skipCheck} onChange={event => setSkipCheck(event.target.checked)} />{text('仅保存配置')}</label>}
  </LocalDialog>
}

export function DownloadDialog({ name, close, start }: { name: string; close: () => void; start: (model: string, show: boolean) => Promise<void> }) {
  const text = usePrototypeText()
  const [model, setModel] = useState('')
  const [show, setShow] = useState(false)
  return <LocalDialog title={text('下载模型') + ' · ' + name} close={close} confirm={text('下载')} submit={async () => {
    if (!model.trim() || /\s/u.test(model.trim())) throw new Error(text('请输入模型名称'))
    await start(model.trim(), show)
    close()
  }}>
    <Field label={text('模型名')}><input value={model} placeholder="qwen3:4b" onChange={event => setModel(event.target.value)} /></Field>
    <label className="hbs-local-check"><input type="checkbox" checked={show} onChange={event => setShow(event.target.checked)} />{text('下载后在对话列表显示')}</label>
  </LocalDialog>
}

const sampleFields = {
  temperature: '温度', topP: 'Top P', topK: 'Top K', frequencyPenalty: '频率惩罚',
  presencePenalty: '存在惩罚', repeatPenalty: '重复惩罚', seed: '种子',
}
type SampleKey = keyof typeof sampleFields
const sampleKeys = Object.keys(sampleFields) as SampleKey[]
const periods = [300, 900, 1800]
const durationChoice = (value?: number) => value === undefined ? 'default' : periods.includes(value) || value === 0 || value === -1 ? String(value) : 'custom'
export function LocalModelDialog({ model, initial, native, online, close, save, verify }: {
  model: LocalRuntimeModel; initial?: LocalModelOptions | undefined; native: boolean; online: boolean
  close: () => void; save: (options: LocalModelOptions) => Promise<void>; verify: () => Promise<boolean>
}) {
  const text = usePrototypeText()
  const { locale } = useI18n()
  const [runtime, setRuntime] = useState(native)
  const [options, setOptions] = useState<LocalModelOptions>(initial ?? {})
  const [duration, setDuration] = useState(durationChoice(initial?.keepAlive))
  const [pending, setPending] = useState(false)
  const [verification, setVerification] = useState('')
  const verifyModel = () => {
    if (pending) return
    setPending(true)
    void verify().then(ok => setVerification(text(ok ? '验证通过' : '验证失败')))
      .catch(error => setVerification(runtimeError(error, text))).finally(() => setPending(false))
  }
  const num = (key: SampleKey | 'numCtx' | 'keepAlive', label: string, hint: string) => {
    const integer = ['topK', 'numCtx', 'keepAlive', 'seed'].includes(key)
    const raw = options[key]
    const minutes = key === 'keepAlive'
    return <Field key={key} label={label}>
      <input type="number" aria-label={label} placeholder={hint} step={minutes ? 'any' : integer ? 1 : 'any'} required={minutes}
        min={key === 'numCtx' || key === 'topK' ? 1 : minutes ? 1 / 60 : key === 'topP' || key === 'repeatPenalty' || key === 'temperature' ? 0 : undefined}
        max={key === 'topP' ? 1 : undefined}
        value={raw === undefined ? '' : minutes ? raw / 60 : raw}
        onChange={event => {
          const next = { ...options }
          if (!event.currentTarget.value) delete next[key]
          else next[key] = minutes ? Math.round(event.currentTarget.valueAsNumber * 60) : event.currentTarget.valueAsNumber
          setOptions(next)
        }} />
    </Field>
  }
  const reset = () => {
    const next = { ...options }
    if (runtime) {
      delete next.keepAlive; delete next.numCtx; delete next.preload
      setDuration('default')
    } else {
      for (const key of sampleKeys) delete next[key]
    }
    setOptions(next)
  }
  return <LocalDialog title={model.name} close={close} confirm={text('保存')} locked={pending}
    before={<button className="hbs-channel__link" type="button" disabled={pending} onClick={reset}>{text('恢复本页默认')}</button>}
    submit={async () => {
      if (duration === 'custom' && (!options.keepAlive || options.keepAlive < 0)) throw new Error(text('请填写驻留时间'))
      if (options.preload && options.keepAlive === 0) throw new Error(text('预加载需要驻留时间'))
      await save(options)
      close()
    }}>
    {native && <div className="hbs-channel__tabs">
      <button type="button" aria-pressed={runtime} onClick={() => setRuntime(true)}>{text('运行')}</button>
      <button type="button" aria-pressed={!runtime} onClick={() => setRuntime(false)}>{text('推理参数')}</button>
    </div>}
    {runtime ? <>
      <div className="hbs-channel__field"><span>{text('当前加载')}</span><span>{!online || model.loaded === undefined ? text('未知') : !model.loaded ? text('未加载')
        : [model.sizeVram !== undefined && text('显存') + ' ' + formatBytes(model.sizeVram),
          model.contextLength && text('上下文窗口') + ' ' + model.contextLength.toLocaleString(locale)].filter(Boolean).join(' · ') || text('已加载')}</span></div>
      <Field label={text('加载时机')}><ThemedSelect value={options.preload ? 'preload' : 'demand'} onChange={event => setOptions({ ...options, preload: event.target.value === 'preload' })}>
        <option value="demand">{text('按需加载')}</option><option value="preload">{text('连接后预加载')}</option>
      </ThemedSelect></Field>
      <Field label={text('空闲驻留')}><ThemedSelect value={duration} onChange={event => {
        const value = event.target.value
        const next = { ...options }
        if (value === 'default') delete next.keepAlive
        else next.keepAlive = value === 'custom' ? 600 : Number(value)
        setDuration(value); setOptions(next)
      }}>
        <option value="default">{text('跟随服务')}</option><option value="0">{text('用完即释放')}</option>
        {periods.map(seconds => <option key={seconds} value={seconds}>{text('{{count}} 分钟', { count: seconds / 60 })}</option>)}
        <option value="custom">{text('自定义')}</option><option value="-1">{text('持续保留')}</option>
      </ThemedSelect></Field>
      {duration === 'custom' && num('keepAlive', text('驻留时间') + ' (' + text('分钟') + ')', '')}
      {num('numCtx', text('引擎窗口'), text('跟随服务'))}
      <div className="hbs-channel__field"><span>{text('工具调用')}</span>
        <span role="status">{verification}</span>
        <button type="button" className="hbs-channel__link" onClick={verifyModel} disabled={!online} aria-disabled={pending}>
          {text(pending ? '验证中…' : '验证')}
        </button>
      </div>
    </> : <div className="hbs-local-samples">
      {sampleKeys.filter(key => native || key === 'temperature' || key === 'topP')
        .map(key => num(key, text(sampleFields[key]), text(key === 'seed' ? '随机' : key === 'repeatPenalty' ? '模型默认' : '沿用人格')))}
    </div>}
  </LocalDialog>
}
