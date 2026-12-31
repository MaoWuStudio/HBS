// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { Check, FolderOpen, Plus, RefreshCw, X } from 'lucide-react'
import type { LocalGenerationModel } from '@shared/contracts/localRuntime'
import { localLiveCatalogBaseUrl, localLiveProfile } from '@shared/contracts/localLiveVoice'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export const generationLabels = { live: '实时通话', image: '生图', 'image-edit': '生图与编辑', video: '视频', audio: '音频', model3d: '3D' }
type Models = Record<string, LocalGenerationModel>
type Kind = LocalGenerationModel['kind']

export function GenerationKind({ kind, label, change, workflows }: { kind: Kind; label: string; change: (kind: Kind) => void; workflows?: boolean }) {
  const text = usePrototypeText()
  if (kind === 'live') return <span>{text('实时通话')}</span>
  if (!workflows && kind === 'audio') return <span>{text('音频')}</span>
  if (!workflows && kind === 'model3d') return <span>3D</span>
  return <ThemedSelect aria-label={label} value={kind} onChange={event => change(event.currentTarget.value as Kind)}>
    {(['image', 'image-edit', 'video'] as const).map(value => <option key={value} value={value}>{text(generationLabels[value])}</option>)}
    {workflows && <option value="audio">{text('音频')}</option>}
    {workflows && <option value="model3d">3D</option>}
  </ThemedSelect>
}

export function GenerationProgram({ value, set }: { value: string; set: (path: string) => void }) {
  const text = usePrototypeText()
  const [failed, setFailed] = useState(false)
  const pick = async () => {
    try {
      const result = await window.workbench.localRuntime({ action: 'chooseGenerationProgram' })
      if (result.executable) { set(result.executable); setFailed(false) }
    } catch { setFailed(true) }
  }
  return <>
    <div className="hbs-channel__field">
      <span>{text('启动程序')}</span>
      <input aria-label={text('启动程序')} required value={value} onChange={event => { set(event.target.value); setFailed(false) }} />
      <button type="button" className="hbs-channel__icon" aria-label={text('选择启动程序')}
        data-hbs-tooltip={text('选择启动程序')} onClick={() => void pick()}><FolderOpen size={15} /></button>
    </div>
    {failed && <div role="alert" className="hbs-local-error">{text('请检查启动程序路径')}</div>}
  </>
}

export async function readGenerationCatalog(provider: string, baseUrl: string, scene: boolean, saved: boolean, audio = false, live = false) {
  const endpoint = live ? localLiveCatalogBaseUrl(baseUrl) : baseUrl
  if (!endpoint || !isLoopbackProviderEndpoint(endpoint)) throw new Error('local_endpoint_invalid')
  const result = await window.workbench.readProviderModelCatalog({
    provider, force: true, ...(!saved && { draft: { baseUrl: endpoint } }),
  })
  if (result.status !== 'ready' && result.status !== 'empty') throw new Error('local_generation_catalog_error')
  const items: Models = Object.create(null)
  for (const row of result.models) {
    if (row.catalogSource === 'official_reference' || row.availability === 'removed' || row.ollamaCloud
      || !live && row.outputModalities?.length && (audio ? !row.outputModalities.some(kind => kind.toLowerCase() === 'audio')
        : row.outputModalities.every(kind => /^(?:text|audio)$/iu.test(kind)))
      || audio && row.capabilities?.length && !row.capabilities.includes('audio') && !row.outputModalities?.includes('audio')
      || !row.id.trim() || /[\r\n\0]/u.test(row.id)) continue
    const kind = live ? 'live' : audio ? 'audio' : scene ? 'model3d' : row.capabilities?.includes('video') || row.outputModalities?.some(type => type.toLowerCase() === 'video') ? 'video'
      : row.capabilities?.includes('image-edit') ? 'image-edit' : 'image'
    // A shared /models catalog can include ordinary chat, transcription and synthesis models.
    const enabled = !live || row.capabilities?.includes('live') || !row.outputModalities && !row.declaredOperations
      && localLiveProfile(row.id, undefined, row.inputModalities).suggested
    items[row.id] = { kind, enabled, ...(live && row.inputModalities && { inputModalities: row.inputModalities }),
      ...(row.displayName && row.displayName !== row.id && { name: row.displayName }) }
  }
  return items
}

/** Discovery can propose entries. Only the checked IDs become generation models on save. */
export function GenerationCatalogFields({ provider, baseUrl, scene, audio = false, live = false, models, change, pending }: {
  provider: string; baseUrl: string; scene: boolean; audio?: boolean; live?: boolean; models: Models; change: (values: Models) => void; pending: (value: boolean) => void
}) {
  const text = usePrototypeText()
  const [manual, setManual] = useState(false)
  const [id, setId] = useState('')
  const [kind, setKind] = useState<Kind>(live ? 'live' : audio ? 'audio' : scene ? 'model3d' : 'image')
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const read = useRef(0)
  const revision = useRef({ provider, baseUrl, scene })
  revision.current = { provider, baseUrl, scene }
  const refresh = async () => {
    const current = ++read.current
    setReading(true); pending(true); setError('')
    try {
      const found = await readGenerationCatalog(provider, baseUrl, scene, false, audio, live)
      const next = revision.current
      if (current !== read.current || next.baseUrl !== baseUrl || next.provider !== provider || next.scene !== scene) return
      if (!Object.keys(found).length) setError(text('暂无模型'))
      change({ ...found, ...models })
    } catch { setError(text('目录读取失败，可手动添加模型')) }
    finally { if (current === read.current) { setReading(false); pending(false) } }
  }
  const toggle = (visible: boolean) => {
    setManual(visible); pending(visible); setError(''); setId('')
  }
  const insert = () => {
    const model = id.trim()
    if (!model) return setError(text('请输入模型名称'))
    if (Object.hasOwn(models, model)) return setError(text('模型已在名单中'))
    change({ ...models, [model]: { kind, enabled: true } })
    toggle(false)
  }
  const entries = Object.entries(models)
  return <div className="hbs-local-gen-catalog">
    <div className="hbs-local__title"><strong>{text('模型')}</strong>
      <div className="hbs-local__actions">
        <button type="button" className="hbs-channel__link" disabled={reading || manual || !baseUrl} onClick={() => void refresh()}>
          <RefreshCw size={14} />{text(reading ? '读取中…' : '读取目录')}
        </button>
        <button type="button" className="hbs-channel__link" disabled={reading || manual} onClick={() => toggle(true)}>
          <Plus size={14} />{text('手动添加')}
        </button>
      </div>
    </div>
    {manual && <div className="hbs-local-gen-manual">
      <input aria-label={text('模型 ID')} placeholder={text('模型 ID')} value={id} autoFocus
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); insert() }
        }} onChange={event => setId(event.target.value)} />
      <GenerationKind kind={kind} label={text('用途')} change={setKind} />
      <div className="hbs-local__actions">
        <button type="button" aria-label={text('取消添加')} data-hbs-tooltip={text('取消添加')}
          className="hbs-channel__icon" onClick={() => toggle(false)}><X size={15} /></button>
        <button type="button" aria-label={text('加入名单')} data-hbs-tooltip={text('加入名单')}
          className="hbs-channel__icon" onClick={insert}><Check size={15} /></button>
      </div>
    </div>}
    {error && <div role="alert" className="hbs-local-error">{error}</div>}
    {entries.map(([model, item]) => <div className="hbs-local-gen-item" key={model}>
      <label data-hbs-tooltip={model} className="hbs-local-check"><input type="checkbox" disabled={reading} checked={item.enabled}
        onChange={event => change({ ...models, [model]: { ...item, enabled: event.target.checked } })} />{item.name || model}</label>
      <GenerationKind kind={item.kind} label={text('用途') + ' · ' + model}
        change={kind => change({ ...models, [model]: { ...item, kind } })} />
    </div>)}
  </div>
}
