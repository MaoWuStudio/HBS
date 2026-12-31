// SPDX-License-Identifier: MPL-2.0
import { packageById, type PackageDescriptor } from '@shared/contracts/localModelCatalog'
import { useRef, useState } from 'react'
import { Lock, RotateCcw, X } from 'lucide-react'
import {
  generationParameterFields, generationParameterIssue, generationParameterState,
  updateGenerationParameters, type ParameterKind, type GenerationParameters,
} from '@shared/contracts/generationParameters'
import { GEMINI_IMAGE_ASPECT_RATIO_VALUES, googleVideoProtocol, supportedGeminiImageSizes } from '@shared/contracts/modalityRouting'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import { useAuxiliaryText } from './auxiliaryRoutingText'
import { LocalDimensionInput } from './LocalDimensionInput'
import type { ModalityRoutingBlocksInput } from './modalityRoutingBlocks'

type Value = GenerationParameters[number]['values'][string]
type Props = {
  kind: ParameterKind
  level: 'global' | 'agent' | 'session'
  target: { channelId: string; model: string }
  input: ModalityRoutingBlocksInput
  title: string
  modelName: string
  stale: boolean
  close: () => void
}

function optionsFor(key: string, { kind, target }: Props, t: PrototypeText, visual: PackageDescriptor['visual']): [string, string][] {
  const google = googleVideoProtocol(target.channelId, target.model)
  const local = target.channelId.startsWith('local-')
  const items = (values: readonly string[]): [string, string][] =>
    values.map(value => [value, value.replace(/(\d)x(\d)/u, '$1 × $2')])
  switch (key) {
    case 'size': return visual?.sizes ? items(visual.sizes) : items(local ? ['1024x1024', '896x1152', '1152x896'] : ['1024x1024', '1024x1536', '1536x1024'])
    case 'quality': return [['low', t('低')], ['medium', t('中')], ['high', t('高')], ['xhigh', t('极高')], ['max', t('最大')]]
    case 'background': return [['transparent', t('透明')], ['opaque', t('不透明')]]
    case 'outputFormat': return [['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']]
    case 'aspectRatio': {
      if (visual?.ratios) return items(visual.ratios)
      if (kind === 'image') return items(GEMINI_IMAGE_ASPECT_RATIO_VALUES)
      if (google) return items(['16:9', '9:16'])
      const options = items(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'])
      if (target.channelId === 'volcengine') options.push(['adaptive', t('自适应')])
      return options
    }
    case 'imageSize': return items(supportedGeminiImageSizes(target.model))
    case 'generateAudio': return [['true', t('开启')], ['false', t('关闭')]]
    case 'resolution': return visual?.resolution ? items([visual.resolution]) : target.channelId === 'meta_muse' ? items(['720p']) : target.channelId === 'openai'
      ? items(['1280x720', '720x1280'])
      : items(google === 'veo' ? ['720p', '1080p', '4k'] : ['360p', '480p', '720p', '1080p', '4k'])
    default: return []
  }
}

export function GenerationParametersDialog(props: Props) {
  const { kind, level, input, title, modelName, target, close } = props
  const t = useAuxiliaryText()
  const { profile, sessionProfile = profile, session, modalitySettings } = input
  const owner = level === 'session' ? sessionProfile : profile
  const registered = input.discoveredCatalog?.channels.find(channel => channel.channelId === target.channelId && channel.generationOnly)
    ?.models.find(row => row.id === target.model)
  const local = registered?.localGeneration
  const visual = packageById(registered?.managedPackage)?.visual
  const fields = generationParameterFields(kind, target)
    .filter(key => !visual || key !== 'quality' && key !== 'background' && !(key === 'generateAudio' && visual.audio === false))
    .filter(key => key !== 'seed' || kind === 'video' || local)
  const key = kind === 'image' ? 'imageGenerationParameters' : 'videoGenerationParameters'
  const state = generationParameterState(kind, target, modalitySettings, owner, session?.metadata, level)
  // Re-resolve with just this level cleared. Session fallback may be a snapshot
  // from creation, or the agent for older conversations and new model choices.
  const inherited = generationParameterState(kind, target, level === 'global' ? null : modalitySettings,
    level === 'agent' ? null : owner, level === 'session' ? { ...session?.metadata, [key]: [] } : session?.metadata, level)
  const revision = JSON.stringify([state.stored, inherited.values, inherited.sources, owner?.id, local])
  const [opened] = useState(revision)
  const [draft, setDraft] = useState(state.own)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const stale = props.stale || opened !== revision
  const busy = saving || input.busy
  const dirty = fields.some(field => state.own[field] !== draft[field])
  const frames = typeof draft.durationSec === 'number' && visual?.fps ? draft.durationSec * visual.fps : undefined
  const issue = frames !== undefined && (!Number.isInteger(frames) || frames < 2 || visual?.maxFrames && frames > visual.maxFrames)
    ? 'durationSec' : generationParameterIssue(kind, target, draft)
  const dialog = useRef<HTMLDialogElement>(null)
  const first = useRef<HTMLSelectElement>(null)
  useNativeDialog(dialog, { onDismiss: close, canDismiss: () => !busy, initialFocus: first })
  useNativeSurfaceOverlay(true, () => [dialog.current])
  const labels: Record<string, string> = {
    size: t('画面尺寸'), quality: t('质量'), outputFormat: t('文件格式'), background: t('背景模式'),
    aspectRatio: t('画幅'), imageSize: t('分辨率'), resolution: t('分辨率'),
    durationSec: t('时长（秒）'), generateAudio: t('生成音频'), seed: t('种子'),
  }
  const sources: Record<string, string> = {
    global: t('全局默认'), agent: t('Agent 默认'), created: t('创建时保留'), local: t('本地模型'),
  }
  const resetLabel = level === 'global' ? t('恢复默认') : t('恢复继承')
  const save = async () => {
    if (busy || issue || stale || !dirty) return
    setSaving(true)
    setFailed(false)
    try {
      const next = updateGenerationParameters(state.stored, target, draft)
      const patch = { [key]: next }
      const ok = level === 'global'
        ? await input.onUpdateSettings(kind === 'image' ? { imageGeneration: { parameters: next } } : { videoGeneration: { parameters: next } })
        : level === 'agent'
          ? await input.onUpdateProfile(value => ({ ...value, ...patch }))
          : await input.onPatchSession(patch)
      if (ok === false) setFailed(true)
      else close()
    } catch { setFailed(true) }
    finally { setSaving(false) }
  }
  const row = (field: string, index: number) => {
    const label = labels[field]!
    const configured = field === 'size' || field === 'resolution' || field === 'seed' ? local?.[field] : undefined
    const locked = local?.locked && field !== 'seed' && configured !== undefined
    const own = Object.hasOwn(draft, field)
    const preference = own ? draft[field] : inherited.values[field]
    const value = locked ? configured : preference ?? configured
    const source = locked ? t('本地模型固定') : preference == null && configured !== undefined
      ? t('本地模型') : !own ? sources[inherited.sources[field] ?? ''] : undefined
    const selected = value == null ? '' : String(value)
    const change = (next: Value | undefined) => {
      const result = { ...draft }
      if (next === undefined) delete result[field]
      else result[field] = next
      setDraft(result); setFailed(false)
    }
    const attrs = { 'aria-label': label, 'aria-description': source, 'aria-invalid': issue === field, disabled: !!locked || busy || stale }
    const options = optionsFor(field, props, t, visual).filter(([item]) =>
      !generationParameterIssue(kind, target, { [field]: field === 'generateAudio' ? item === 'true' : item }))
    if (selected && !options.some(([item]) => item === selected)) options.push([selected, selected])
    const reset = label + ' · ' + resetLabel
    return <div className="gen-parameter" key={field} data-field={field}>
      <span>{label}</span>
      <span className="gen-source">{locked && <Lock size={12} aria-hidden="true" />}{source}</span>
      {target.channelId.startsWith('local-') && !registered?.managedPackage && !locked && (field === 'size' || field === 'resolution')
        ? <LocalDimensionInput {...attrs} value={selected} presets={options.map(([id]) => id)}
          placeholder={t('按模型决定')} onValue={next => change(next || null)} />
        : field === 'durationSec' || field === 'seed'
        ? <input type="number" className="hbs-input" step={field === 'seed' ? 1 : 'any'} {...attrs} value={selected}
          placeholder={t('按模型决定')} onChange={event => change(event.currentTarget.value === '' ? null : event.currentTarget.valueAsNumber)} />
        : <ThemedSelect {...attrs} ref={index === 0 ? first : undefined} value={selected} onChange={event => {
          const raw = event.currentTarget.value
          change(raw === '' ? null : field === 'generateAudio' ? raw === 'true' : raw)
        }}>
          <option value="">{t('按模型决定')}</option>
          {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </ThemedSelect>}
      {own && !locked && <button type="button" className="aux-icon" disabled={busy || stale} aria-label={reset} data-hbs-tooltip={reset}
        onClick={event => {
          event.currentTarget.parentElement?.querySelector<HTMLElement>('select,input')?.focus({ preventScroll: true })
          change(undefined)
        }}><RotateCcw size={14} /></button>}
    </div>
  }
  const name = title + ' · ' + t('生成参数')
  return <dialog className="gen-parameters" ref={dialog} aria-label={name} onKeyDown={event => event.stopPropagation()}>
    <header className="aux-flex"><h2>{name}</h2>
      <button type="button" className="aux-icon" disabled={busy} aria-label={t('关闭')} onClick={close}><X size={16} /></button>
    </header>
    <form onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="gen-parameter-body">
        <div className="gen-model-name">{modelName}</div>
        {fields.map(row)}
        {(failed || stale || issue) && <p role="alert" className="aux-error">{stale
          ? t('设置已在别处更新。取消更改后查看最新设置。') : failed ? t('保存失败，请检查配置后重试')
            : labels[issue!] + ' · ' + t('请检查推理参数')}</p>}
      </div>
      <footer className="aux-flex">
        <button type="button" className="aux-new" disabled={busy} onClick={close}>{t('取消')}</button>
        <button type="submit" className="hbs-button" disabled={!dirty || busy || stale || !!issue}>{t('保存')}</button>
      </footer>
    </form>
  </dialog>
}
