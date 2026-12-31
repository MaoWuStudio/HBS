// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { AudioLines, Download, X, Box, ChevronDown, Film, Image, Lock, LockOpen, Play, Plus, RefreshCw, Settings2, Square } from 'lucide-react'
import { audioKinds, packageById, type AudioKind } from '@shared/contracts/localModelCatalog'
import { DEFAULT_MODEL_IDLE_MINUTES } from '@shared/contracts/localRuntime'
import type { GenerationProtocol, LocalGenerationModel, LocalRuntimeSnapshot } from '@shared/contracts/localRuntime'
import { readLocalMediaOperation, type LocalMediaOperation } from '@shared/contracts/localMedia'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { refreshAvailableModels } from '@/app/workbenchBridge'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { GenerationKind, generationLabels, readGenerationCatalog } from './LocalGenerationFields'
import { LocalDimensionInput } from './LocalDimensionInput'
import { LiveModelProfileDialog } from './LiveModelProfileDialog'
import { useI18n } from '@/i18n/I18nProvider'
import { Field, LocalDialog, runtimeError, startupLabels } from './LocalRuntimeDialogs'
import type { useAgentChannelCatalog } from './prototypeAgentModels'

interface Selection { id: string; options: LocalGenerationModel }

function ModelDialog({ initial, service, packageId, serviceProtocol, close, save }: {
  serviceProtocol: GenerationProtocol | undefined
  packageId: string | undefined
  initial: Selection; service: string; close: () => void; save: (selection: Selection) => Promise<void>
}) {
  const text = usePrototypeText()
  const [id, setId] = useState(initial.id)
  const [name, setName] = useState(initial.options.name ?? '')
  const [kind, setKind] = useState(initial.options.kind)
  const [kinds, setKinds] = useState<AudioKind[]>(initial.options.audioKinds ?? ['sfx', 'ambience'])
  const canSetKinds = kind === 'audio' && !packageId
  const visual = packageById(packageId)?.visual
  const [seed, setSeed] = useState(initial.options.seed?.toString() ?? '')
  const [locked, setLocked] = useState(initial.options.locked ?? false)
  const [size, setSize] = useState(initial.options.size ?? '')
  const [resolution, setResolution] = useState(initial.options.resolution ?? '')
  const [mode, setMode] = useState(initial.options.mode ?? '')
  const media = initial.options.media
  const [choice, setProtocol] = useState(media?.protocol === 'vllm-videos' ? media.mode : media?.protocol ?? '')
  const [template, setTemplate] = useState(() => media?.protocol === 'comfyui' ? JSON.stringify(media, null, 2) : '')
  const video = kind === 'video'
  const scene = kind === 'model3d'
  const canChoose = !packageId && kind !== 'live'
  const workflows = canChoose && (serviceProtocol === 'comfyui' || serviceProtocol === 'openai')
  const onlyWorkflow = serviceProtocol === 'comfyui' || workflows && (scene || kind === 'audio')
  const protocol = onlyWorkflow ? 'comfyui' : choice
  const vllm = video && (protocol === 'sync' || protocol === 'async')
  const parameter = kind === 'audio' || kind === 'live' ? '' : scene ? mode : video ? resolution : size
  const label = text(scene ? '表面' : video ? '分辨率' : '画面尺寸')
  const presets: readonly string[] = scene ? visual?.modes ?? ['geometry','textured']
    : vllm ? ['1280x720', '720x1280', '1920x1080', '1080x1920']
    : video ? visual?.resolution ? [visual.resolution] : ['480p','720p','1080p']
      : visual?.sizes ?? ['1024x1024','896x1152','1152x896']
  const submit = async () => {
    if (!id.trim()) throw new Error(text('请输入模型名称'))
    if ((kind === 'image' || kind === 'image-edit') && size && !/^[1-9]\d*x[1-9]\d*$/u.test(size)) throw new Error(text('请检查推理参数'))
    if (!scene && seed && !Number.isSafeInteger(Number(seed))) throw new Error(text('请检查推理参数'))
    if (canSetKinds && !kinds.length) throw new Error(text('请检查推理参数'))
    let operation: LocalMediaOperation | undefined
    if (canChoose && protocol === 'comfyui') {
      try {
        operation = readLocalMediaOperation(JSON.parse(template), kind)
        if (operation.protocol !== 'comfyui') throw new Error('invalid_protocol')
      } catch { throw new Error(text('请检查 ComfyUI 模板版本、节点、输入绑定和输出位置。')) }
    } else if (vllm) {
      if (resolution && !/^[1-9]\d*x[1-9]\d*$/u.test(resolution)) throw new Error(text('请检查推理参数'))
      operation = { protocol: 'vllm-videos', mode: protocol }
    }
    await save({ id: id.trim(), options: {
      ...(operation && { media: operation }),
      ...(canSetKinds && (initial.options.audioKinds || kinds.length !== 2 || kinds.includes('instrumental')) && { audioKinds: kinds }),
      kind, enabled: initial.options.enabled, ...(name.trim() && { name: name.trim() }),
      ...(kind === 'live' && initial.options.inputModalities && { inputModalities: initial.options.inputModalities }),
      ...(!scene && seed && { seed: Number(seed) }), ...(locked && parameter && { locked: true }),
      ...(kind === 'audio' || kind === 'live' ? {} : scene ? (mode === 'geometry' || mode === 'textured' ? { mode } : {}) : video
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
    <Field label={text('用途')}><GenerationKind kind={kind} label={text('用途')} workflows={workflows} change={value => {
      if (value !== 'video' && vllm) setProtocol('')
      setKind(value)
    }} /></Field>
    {canChoose && <Field label={text('生成接口')}>
      {onlyWorkflow ? <span>ComfyUI</span> : <ThemedSelect aria-label={text('生成接口')} value={protocol} onChange={event => setProtocol(event.target.value)}>
        <option value="">{text('默认标准协议')}</option>
        {video && <option value="async">vLLM-Omni · /videos</option>}
        {video && <option value="sync">vLLM-Omni · /videos/sync</option>}
        <option value="comfyui">ComfyUI</option>
      </ThemedSelect>}
    </Field>}
    {canChoose && protocol === 'comfyui' && <Field label={text('工作流模板')} hint={[
      text('使用服务根地址。仅粘贴可信的 API 工作流，移除密钥和私人内容。'),
      kind === 'image-edit' ? text('按顺序绑定 reference0、reference1 等参考图，可另绑 mask 或 markup。') : video ? text('在 files 中按需绑定 firstFrame、lastFrame 和 reference0 等素材。')
        : scene ? text('在 files 中绑定 sourceImage，输出选择保存 GLB 的节点。') : kind === 'audio' ? text('绑定 prompt 和需要的音频参数，按工作流实际用途勾选音频类型。') : '',
    ].join(' ').trim()}>
      <textarea rows={6} spellCheck={false} aria-label={text('工作流模板')} value={template}
        placeholder='{"protocol":"comfyui","version":"1","graph":{},"bindings":{"prompt":["4","prompt"]},"output":{"node":"9"}}'
        onChange={event => setTemplate(event.target.value)} />
    </Field>}
    {canSetKinds && <div className="hbs-local__actions">
      {audioKinds.map(value => <label key={value} className="hbs-local-check">
        <input type="checkbox" checked={kinds.includes(value)}
          onChange={event => setKinds(event.target.checked ? [...kinds, value] : kinds.filter(item => item !== value))} />
        {text(value === 'sfx' ? '音效' : value === 'ambience' ? '环境声' : '纯器乐')}
      </label>)}
    </div>}
    {kind !== 'audio' && kind !== 'live' && <div className="hbs-channel__field">
      <span>{label}</span>
      {canChoose && !scene ? <LocalDimensionInput aria-label={label} presets={presets}
        placeholder={text('跟随服务')} value={parameter} onValue={video ? setResolution : setSize} />
        : <ThemedSelect aria-label={label} value={parameter} onChange={event => {
        const value = event.target.value
        if (scene) setMode(value)
        else if (video) setResolution(value)
        else setSize(value)
      }}>
        <option value="">{text('跟随服务')}</option>
        {parameter && !presets.includes(parameter) && <option value={parameter}>{parameter}</option>}
        {presets.map(item => <option key={item} value={item}>{item === 'textured' ? text('纹理') : item === 'geometry' ? text('白模') : item.replace('x', ' × ')}</option>)}
      </ThemedSelect>}
      <button type="button" className="hbs-channel__link" disabled={!parameter} aria-pressed={locked && !!parameter}
        data-hbs-tooltip={text('固定后智能体不能更改此参数')} onClick={() => setLocked(!locked)}>
        {locked && parameter ? <><Lock size={14} />{text('固定')}</> : <><LockOpen size={14} />{text('可调')}</>}
      </button>
    </div>}
    {!scene && kind !== 'live' && <Field label={text('种子')}><input type="number" aria-label={text('种子')} placeholder={text('跟随服务')}
      step="1" value={seed} onChange={event => setSeed(event.target.value)} /></Field>}
  </LocalDialog>
}

export function LocalGenerationService({ id, config, catalog, configure, openCredentials }: {
  id: string; config: RendererApiProviderConfig; catalog: ReturnType<typeof useAgentChannelCatalog>
  configure: (external: boolean) => void; openCredentials: () => void
}) {
  const text = usePrototypeText()
  const settings = config.localRuntime!
  const { locale } = useI18n()
  const liveLabel = locale === 'en-US' ? 'Groundcrawl' : '地爬接入'
  const [liveModel, setLiveModel] = useState<string>()
  const baseUrl = config.baseUrl!
  const name = catalog.providerLabel(id)
  const registered = settings.generationModels ?? {}
  const live = settings.generationProtocol === 'live'
  const comfy = settings.generationProtocol === 'comfyui'
  const audio = settings.generationProtocol === 'audio'
  const descriptor = packageById(settings.managedPackage)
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
  const managed = !!settings.managedPackage
  const phase = state.modelPackage?.phase
  const installing = phase === 'environment' || phase === 'code' || phase === 'weights' || phase === 'verifying'
  const polling = state.status === 'unknown' && state.owned
  const idle = settings.idleMinutes ?? DEFAULT_MODEL_IDLE_MINUTES
  const inspect = async (action: 'read' | 'refresh' | 'start' | 'stop' | 'installPackage' | 'importPackage' | 'cancelPackage') => {
    const ticket = ++revision.current
    setError('')
    setBusy(true)
    try {
      const next = await window.workbench.localRuntime({ action, provider: id, baseUrl })
      if (ticket !== revision.current) return
      setState(next)
      if (action === 'refresh' && !managed && !comfy) {
        const fresh = await readGenerationCatalog(id, baseUrl, scene, true, audio, live)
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
    if ((!polling && !managed) || disabled || busy || error) return
    const handle = setTimeout(() => void inspect('read'), installing || polling ? 650 : 3000)
    return () => clearTimeout(handle)
  }, [polling, managed, installing, disabled, busy, error, state])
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
  const stateLabel = disabled ? '已停用' : managed
    ? state.maintenance ? '正在处理…' : installing ? '安装中…' : state.activeRequests ? '正在生成…' : state.queuedRequests ? '等待显存' : state.owned ? '已加载' : phase === 'ready' ? '按需启动' : '未安装'
    : polling ? '启动中…' : state.status === 'online'
    ? state.owned ? '运行中' : '外部运行' : state.status === 'stopped' ? '未启动' : state.status === 'offline' ? '未连接' : '未检查'
  const stopLabel = text(managed ? '释放显存' : '停止服务')
  const edit = () => configure(state.status === 'online' && !state.owned)
  return <section className="hbs-local__service" aria-label={name}>
    <div className="hbs-local__header">
      <span className="hbs-channel__mark">{audio || live ? <AudioLines size={17} /> : scene ? <Box size={17} /> : models[0]?.[1].kind === 'video' ? <Film size={17} /> : <Image size={17} />}</span>
      <div className="hbs-local__identity">
        <button className="hbs-local__name" type="button" onClick={openCredentials} data-hbs-tooltip={text('管理渠道')}>{name}</button>
        <span className="hbs-local__status" data-state={state.status} role="status">{text(stateLabel)}</span>
        <div className="hbs-channel__caption"><span>{descriptor ? text('鸿宝书托管') + ' · ' + descriptor.engine : baseUrl}</span>
          <button type="button" className="hbs-local__mode" onClick={edit} aria-label={text('启动方式') + ' · ' + name}>
            {managed ? idle ? text('空闲 {{count}} 分钟后释放', { count: idle }) : text('生成后立即释放') : text(startupLabels[settings.startup])}<ChevronDown size={12} />
          </button>
        </div>
      </div>
      <div className="hbs-local__actions">
        {state.owned ? <button type="button" className="hbs-channel__icon" disabled={busy} aria-label={stopLabel + ' · ' + name}
          data-hbs-tooltip={stopLabel} onClick={() => void stop()}><Square size={14} /></button>
          : !managed && !disabled && state.status === 'stopped' && <button type="button" className="hbs-channel__icon" disabled={busy}
            aria-label={text('启动') + ' · ' + name} data-hbs-tooltip={text('启动')} onClick={() => void inspect('start')}><Play size={15} /></button>}
        {!managed && <button type="button" className="hbs-channel__icon" disabled={busy || disabled} aria-label={text('添加模型') + ' · ' + name}
          data-hbs-tooltip={text('添加模型')} onClick={() => setEditing({ id: '', options: { kind: live ? 'live' : audio ? 'audio' : scene ? 'model3d' : models[0]?.[1].kind ?? 'image', enabled: true } })}>
          <Plus size={15} />
        </button>}
        <button type="button" className="hbs-channel__icon" disabled={busy || disabled} aria-label={text('刷新模型目录') + ' · ' + name}
          data-hbs-tooltip={text('刷新模型目录')} onClick={() => void inspect('refresh')}><RefreshCw size={14} /></button>
        <button type="button" className="hbs-channel__icon" disabled={busy} aria-label={text('服务设置') + ' · ' + name}
          data-hbs-tooltip={text('服务设置')} onClick={edit}><Settings2 size={15} /></button>
      </div>
    </div>
    {managed && !disabled && installing && <div className="hbs-local__download">
      <div role="status">
        <span>{text(({ environment: '配置 Python 和推理环境…', code: '下载推理代码…', weights: '下载模型权重…', verifying: '校验文件和运行环境…' })[phase])}</span>
        {state.modelPackage?.dependency && <span>{packageById(state.modelPackage.dependency)?.model}</span>}
        {!!state.modelPackage?.total && <span>{Math.floor(100 * (state.modelPackage.completed ?? 0) / state.modelPackage.total)}%</span>}
        <progress aria-label={text('安装进度')} max={state.modelPackage?.total || 1} value={state.modelPackage?.completed} />
      </div>
      <button type="button" disabled={busy} aria-label={text('取消安装')} className="hbs-channel__icon"
        onClick={() => void inspect('cancelPackage')}><X size={15} /></button>
    </div>}
    {managed && !state.maintenance && !disabled && !installing && phase !== 'ready' && <div className="hbs-local__actions">
      {settings.packageSource !== 'local' && settings.packageSource !== 'file' && <button type="button"
        className="hbs-channel__link" disabled={busy} onClick={() => void inspect('installPackage')}>
        <Download size={14} />{text('下载并配置')} · {descriptor?.sizeGB} GB</button>}
      {(!settings.packageSource || settings.packageSource === 'local' || settings.packageSource === 'file') && <button type="button"
        className="hbs-channel__link" disabled={busy} onClick={() => void inspect('importPackage')}>{text('导入已有权重')}</button>}
    </div>}
    {managed && phase === 'cancelled' && <div role="status" className="hbs-channel__caption">{text('已取消安装')}</div>}
    {managed && phase === 'ready' && !state.owned && <div role="status" className="hbs-channel__caption">
      {text(state.modelPackage?.imported ? '已引用本地权重' : '环境已就绪')}
    </div>}
    {state.modelPackage?.error && <div role="alert" className="hbs-local-error">{runtimeError(state.modelPackage.error, text)}</div>}
    {(error || state.error) && <div role="alert" className="hbs-local-error">{error || runtimeError(state.error, text)}</div>}
    {models.length ? <div className="hbs-local__list hbs-local__list--generation">
      <div className="hbs-local__model hbs-channel__caption"><span>{text('模型')}</span><span>{text('用途')}</span><span>{text('启用')}</span></div>
      {models.map(([model, options]) => <div className="hbs-local__model" key={model}>
        <div><button className="hbs-local__name" type="button" disabled={busy || disabled} data-hbs-tooltip={model}
          onClick={() => setEditing({ id: model, options })}>{options.name || model}<ChevronDown size={13} aria-hidden="true" /></button></div>
        <span className="hbs-channel__caption hbs-live-profile__entry">{text(generationLabels[options.kind])}
          {live && Object.hasOwn(registered, model) && <button className="hbs-channel__link" type="button"
            aria-haspopup="dialog" aria-label={liveLabel + ' · ' + model} disabled={disabled || busy || !options.enabled}
            onClick={() => setLiveModel(model)}>{liveLabel}</button>}
        </span>
        <button type="button" role="switch" className="hbs-channel__switch" disabled={busy || disabled} aria-checked={options.enabled}
          aria-label={text('启用模型') + ' · ' + model} onClick={() => void toggle(model, options)} />
      </div>)}
    </div> : <div className="hbs-local__empty">{text('暂无模型')}</div>}
    {liveModel && <LiveModelProfileDialog channelId={id} model={liveModel} localUrl={baseUrl} close={() => setLiveModel(undefined)} />}
    {editing && <ModelDialog initial={editing} serviceProtocol={settings.generationProtocol} packageId={settings.managedPackage} service={name} close={() => setEditing(undefined)} save={selection => {
      if (!editing.id && Object.hasOwn(registered, selection.id)) throw new Error(text('模型已在名单中'))
      return store(selection)
    }} />}
  </section>
}
