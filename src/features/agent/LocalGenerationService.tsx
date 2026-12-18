// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { Box, ChevronDown, Film, Image, Lock, LockOpen, Play, Plus, RefreshCw, Settings2, Square } from 'lucide-react'
import type { LocalGenerationModel, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { GenerationKind, generationLabels, readGenerationCatalog } from './LocalGenerationFields'
import { Field, LocalDialog, runtimeError, startupLabels } from './LocalRuntimeDialogs'
import type { useAgentChannelCatalog } from './prototypeAgentModels'

interface Selection { id: string; options: LocalGenerationModel }

function ModelDialog({ initial, service, close, save }: {
  initial: Selection; service: string; close: () => void; save: (selection: Selection) => Promise<void>
}) {
  const text = usePrototypeText()
  const [id, setId] = useState(initial.id)
  const [name, setName] = useState(initial.options.name ?? '')
  const [kind, setKind] = useState(initial.options.kind)
  const [seed, setSeed] = useState(initial.options.seed?.toString() ?? '')
  const [locked, setLocked] = useState(initial.options.locked ?? false)
  const [size, setSize] = useState(initial.options.size ?? '')
  const [resolution, setResolution] = useState(initial.options.resolution ?? '')
  const [mode, setMode] = useState(initial.options.mode ?? '')
  const video = kind === 'video'
  const scene = kind === 'model3d'
  const parameter = scene ? mode : video ? resolution : size
  const label = text(scene ? '表面' : video ? '分辨率' : '画面尺寸')
  const presets = scene ? ['geometry','textured'] : video ? ['480p','720p','1080p'] : ['1024x1024','896x1152','1152x896']
  const submit = async () => {
    if (!id.trim()) throw new Error(text('请输入模型名称'))
    if (!scene && seed && !Number.isSafeInteger(Number(seed))) throw new Error(text('请检查推理参数'))
    await save({ id: id.trim(), options: {
      kind, enabled: initial.options.enabled, ...(name.trim() && { name: name.trim() }),
      ...(!scene && seed && { seed: Number(seed) }), ...(locked && parameter && { locked: true }),
      ...(scene ? (mode === 'geometry' || mode === 'textured' ? { mode } : {}) : video
        ? resolution ? { resolution } : {} : size ? { size } : {}),
    } })
  }
  return <LocalDialog title={text(initial.id ? '模型设置' : '添加模型')} submit={submit}
    confirm={text(initial.id ? '保存' : '添加')} close={close}>
    <Field label={text('所属服务')}><span>{service}</span></Field>
    <Field label={text('模型 ID')}>{initial.id ? <span>{initial.id}</span>
      : <input aria-label={text('模型 ID')} value={id} required onChange={event => setId(event.target.value)} />}</Field>
    <Field label={text('显示名称')}><input aria-label={text('显示名称')} value={name} placeholder={id}
      onChange={event => setName(event.target.value)} /></Field>
    <Field label={text('用途')}><GenerationKind kind={kind} label={text('用途')} change={setKind} /></Field>
    <div className="hbs-channel__field">
      <span>{label}</span>
      <ThemedSelect aria-label={label} value={parameter} onChange={event => {
        const value = event.target.value
        if (scene) setMode(value)
        else if (video) setResolution(value)
        else setSize(value)
      }}>
        <option value="">{text('跟随服务')}</option>
        {parameter && !presets.includes(parameter) && <option value={parameter}>{parameter}</option>}
        {presets.map(item => <option key={item} value={item}>{item === 'textured' ? text('纹理') : item === 'geometry' ? text('白模') : item.replace('x', ' × ')}</option>)}
      </ThemedSelect>
      <button type="button" className="hbs-channel__link" disabled={!parameter} aria-pressed={locked && !!parameter}
        data-hbs-tooltip={text('固定后智能体不能更改此参数')} onClick={() => setLocked(!locked)}>
        {locked && parameter ? <><Lock size={14} />{text('固定')}</> : <><LockOpen size={14} />{text('可调')}</>}
      </button>
    </div>
    {!scene && <Field label={text('种子')}><input type="number" aria-label={text('种子')} placeholder={text('跟随服务')}
      step="1" value={seed} onChange={event => setSeed(event.target.value)} /></Field>}
  </LocalDialog>
}

export function LocalGenerationService({ id, config, catalog, configure, openCredentials }: {
  id: string; config: RendererApiProviderConfig; catalog: ReturnType<typeof useAgentChannelCatalog>
  configure: (external: boolean) => void; openCredentials: () => void
}) {
  const text = usePrototypeText()
  const settings = config.localRuntime!
  const baseUrl = config.baseUrl!
  const name = catalog.providerLabel(id)
  const registered = settings.generationModels ?? {}
  const scene = settings.generationProtocol === 'model3d'
  const disabled = config.modelPolicy?.disabled === true
  const [found, setFound] = useState<Record<string, LocalGenerationModel>>({})
  const [editing, setEditing] = useState<Selection>()
  const [state, setState] = useState<LocalRuntimeSnapshot>({ owned: false, status: 'unknown', models: [] })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const revision = useRef(0)
  const confirm = useScopedConfirmation(state.owned)
  const models = Object.entries({ ...registered, ...Object.fromEntries(Object.entries(found)
    .filter(([model]) => !Object.hasOwn(registered, model)).map(([model, value]) => [model, { ...value, enabled: false }])) })
  const polling = state.status === 'unknown' && state.owned
  const inspect = async (action: 'read' | 'refresh' | 'start' | 'stop') => {
    const ticket = ++revision.current
    setError('')
    setBusy(true)
    try {
      const next = await window.workbench.localRuntime({ action, provider: id, baseUrl })
      if (ticket !== revision.current) return
      setState(next)
      if (action === 'refresh') {
        const fresh = await readGenerationCatalog(id, baseUrl, scene, true)
        if (ticket === revision.current) setFound(fresh)
      }
    } catch (failure) {
      if (ticket === revision.current) setError(runtimeError(failure, text))
    } finally { if (ticket === revision.current) setBusy(false) }
  }
  useEffect(() => {
    if (!disabled) void inspect('read')
    return () => { revision.current++ }
  }, [disabled, id, baseUrl])
  useEffect(() => {
    if (!polling || busy || error) return
    const handle = setTimeout(() => void inspect('read'), 500)
    return () => clearTimeout(handle)
  }, [polling, busy, error])
  const store = async ({ id: model, options }: Selection) => {
    const next = await window.workbench.localRuntime({ action: 'saveGenerationModel', provider: id, baseUrl, model, options })
    if (next.status === 'disabled') throw new Error(text('已停用'))
    catalog.saveProvider(id, { ...config, localRuntime: { ...settings, generationModels: { ...registered, [model]: options } } })
    setEditing(undefined)
    setError('')
    await refreshAvailableModels(false)
  }
  const toggle = async (model: string, options: LocalGenerationModel) => {
    setBusy(true)
    try { await store({ id: model, options: { ...options, enabled: !options.enabled } }) }
    catch (failure) { setError(runtimeError(failure, text)) }
    finally { setBusy(false) }
  }
  const stop = async () => {
    if (await confirm('stop', { title: text('停止服务') + ' · ' + name,
      body: text('停止后会中断正在生成的任务。'), label: text('停止') }, owned => owned)) await inspect('stop')
  }
  const stateLabel = disabled ? '已停用' : polling ? '启动中…' : state.status === 'online'
    ? state.owned ? '运行中' : '外部运行' : state.status === 'stopped' ? '未启动' : state.status === 'offline' ? '未连接' : '未检查'
  const edit = () => configure(state.status === 'online' && !state.owned)
  return <section className="hbs-local__service" aria-label={name}>
    <div className="hbs-local__header">
      <span className="hbs-channel__mark">{scene ? <Box size={17} /> : models[0]?.[1].kind === 'video' ? <Film size={17} /> : <Image size={17} />}</span>
      <div className="hbs-local__identity">
        <button className="hbs-local__name" type="button" onClick={openCredentials} data-hbs-tooltip={text('管理渠道')}>{name}</button>
        <span className="hbs-local__status" data-state={state.status} role="status">{text(stateLabel)}</span>
        <div className="hbs-channel__caption"><span>{baseUrl}</span>
          <button type="button" className="hbs-local__mode" onClick={edit} aria-label={text('启动方式') + ' · ' + name}>
            {text(startupLabels[settings.startup])}<ChevronDown size={12} />
          </button>
        </div>
      </div>
      <div className="hbs-local__actions">
        {state.owned ? <button type="button" className="hbs-channel__icon" disabled={busy} aria-label={text('停止服务') + ' · ' + name}
          data-hbs-tooltip={text('停止服务')} onClick={() => void stop()}><Square size={14} /></button>
          : !disabled && state.status === 'stopped' && <button type="button" className="hbs-channel__icon" disabled={busy}
            aria-label={text('启动') + ' · ' + name} data-hbs-tooltip={text('启动')} onClick={() => void inspect('start')}><Play size={15} /></button>}
        <button type="button" className="hbs-channel__icon" disabled={busy || disabled} aria-label={text('添加模型') + ' · ' + name}
          data-hbs-tooltip={text('添加模型')} onClick={() => setEditing({ id: '', options: { kind: scene ? 'model3d' : models[0]?.[1].kind ?? 'image', enabled: true } })}>
          <Plus size={15} />
        </button>
        <button type="button" className="hbs-channel__icon" disabled={busy || disabled} aria-label={text('刷新模型目录') + ' · ' + name}
          data-hbs-tooltip={text('刷新模型目录')} onClick={() => void inspect('refresh')}><RefreshCw size={14} /></button>
        <button type="button" className="hbs-channel__icon" disabled={busy} aria-label={text('服务设置') + ' · ' + name}
          data-hbs-tooltip={text('服务设置')} onClick={edit}><Settings2 size={15} /></button>
      </div>
    </div>
    {(error || state.error) && <div role="alert" className="hbs-local-error">{error || runtimeError(state.error, text)}</div>}
    {models.length ? <div className="hbs-local__list hbs-local__list--generation">
      <div className="hbs-local__model hbs-channel__caption"><span>{text('模型')}</span><span>{text('用途')}</span><span>{text('启用')}</span></div>
      {models.map(([model, options]) => <div className="hbs-local__model" key={model}>
        <div><button className="hbs-local__name" type="button" disabled={busy || disabled} data-hbs-tooltip={model}
          onClick={() => setEditing({ id: model, options })}>{options.name || model}<ChevronDown size={13} aria-hidden="true" /></button></div>
        <span className="hbs-channel__caption">{text(generationLabels[options.kind])}</span>
        <button type="button" role="switch" className="hbs-channel__switch" disabled={busy || disabled} aria-checked={options.enabled}
          aria-label={text('启用模型') + ' · ' + model} onClick={() => void toggle(model, options)} />
      </div>)}
    </div> : <div className="hbs-local__empty">{text('暂无模型')}</div>}
    {editing && <ModelDialog initial={editing} service={name} close={() => setEditing(undefined)} save={selection => {
      if (!editing.id && Object.hasOwn(registered, selection.id)) throw new Error(text('模型已在名单中'))
      return store(selection)
    }} />}
  </section>
}
