// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CornerUpLeft, Info, X } from 'lucide-react'
import type { ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import type { GenerationParameterSource } from '@shared/contracts/generationParameters'
import { model3dViewNames } from '@shared/tools/model3dGeneration'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { reusableSettings, turnGenerationHistory, type GenerationEntry } from '@/features/chat/attachments/generationHistory'
import { insertComposerReference, type ComposerInsertionTarget } from '@/features/chat/composer/composerInsertion'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import './GenerationDetails.css'

type Source = ToolCall | ChatDeliveredArtifact
type Action = { label: string; click: () => void }
const History = createContext<(source: Source) => Action | undefined>(() => undefined)

export function useGenerationAction() {
  return useContext(History)
}

export function GenerationDetailsButton({ source }: { source: Source }) {
  const action = useGenerationAction()(source)
  return action ? <button type="button" className="hbs-generation-link" onClick={event => {
    event.stopPropagation()
    action.click()
  }}><Info size={13} />{action.label}</button> : null
}

/** The same turn owns both activity readback and media menus, including file-only intermediates. */
export function GenerationHistory({ messages, sessionId, scope, readOnly, visible, children }: {
  messages: readonly ChatMessage[]
  sessionId: string | null
  scope: 'main' | 'side'
  readOnly: boolean
  visible: boolean
  children: ReactNode
}) {
  const t = usePrototypeText()
  const history = useMemo(() => turnGenerationHistory(messages), [messages])
  const [key, setKey] = useState<string>()
  const active = key && history.entries.find(entry => entry.key === key)
  useLayoutEffect(() => { if (!visible || !active) setKey(undefined) }, [active, visible])
  const menu = useMemo(() => (source: Source) => {
    const item = history.find(source)
    if (item) return { label: t('生成详情'), click: () => setKey(item.key) }
  }, [history, t])
  return <History.Provider value={menu}>{children}
    {visible && active && createPortal(<Details entry={active} entries={history.entries}
      select={setKey} close={() => setKey(undefined)} target={readOnly || !sessionId ? null : { scope, sessionId }} />, document.body)}
  </History.Provider>
}

function sourceName(from: GenerationParameterSource, t: PrototypeText) {
  return {
    global: t('全局默认'), agent: t('Agent 默认'), created: t('创建时保留'), session: t('当前会话'),
    call: t('本次调用'), auto: t('自动匹配'), protocol: t('协议默认'), local: t('本地模型'),
  }[from]
}

function fieldLabels(t: PrototypeText): Record<string, string> {
  return {
    kind: t('用途'), steps: t('采样步数'), operation: t('操作'), layerCount: t('图层数'), deliveredFiles: t('交付文件数'),
    size: t('尺寸'), quality: t('质量'), outputFormat: t('文件格式'), background: t('背景模式'),
    consistentEdit: t('连续编辑'),
    imageSize: t('分辨率'), aspectRatio: t('画幅'), thinkingLevel: t('思考强度'),
    frameCount: t('帧数'), frameDurationMs: t('每帧时长'), seed: t('种子'), resolution: t('分辨率'),
    durationSec: t('时长'), generateAudio: t('生成音频'), fps: t('帧率'), mode: t('生成模式'),
    faceCount: t('面数'), pbr: 'PBR', textureResolution: t('纹理分辨率'),
  }
}

function fieldValue(field: string, value: string | boolean | number, t: PrototypeText) {
  if (field === 'kind') return value === 'sfx' ? t('音效') : value === 'ambience' ? t('环境声') : t('纯配乐')
  if (field === 'operation') return value === 'upscale' ? t('原生放大') : value === 'svg_layering' ? t('分层 SVG') : t('栅格拆层')
  if (typeof value === 'boolean') return value ? t('是') : t('否')
  if (field === 'durationSec') return value === -1 ? t('自动') : t('{{seconds}} 秒', { seconds: value })
  if (field === 'frameDurationMs') return value + ' ms'
  if (field === 'fps') return value + ' fps'
  if (field === 'outputFormat') return String(value).toUpperCase()
  if (field === 'mode' && value === 'textured') return t('带纹理')
  if (field === 'mode' && value === 'geometry') return t('白模')
  const words: Record<string, string> = { auto: t('自动'), adaptive: t('自适应'), low: t('低'), medium: t('中'), high: t('高'), transparent: t('透明'), opaque: t('不透明') }
  return Object.hasOwn(words, value) ? words[String(value)] : String(value)
}

const MODEL3D_VIEW_ROLES = new Set<string>(model3dViewNames)

function inputSummary(inputs: readonly string[], t: PrototypeText) {
  const referenceLabel = t('参考图')
  const labels: Record<string, string> = {
    firstFrame: t('首帧'), lastFrame: t('尾帧'), reference: referenceLabel, sourceImage: t('源图'),
    markup: t('批注'), mask: t('蒙版'), referenceVideo: t('参考视频'), referenceAudio: t('参考音频'), previousVideo: t('续拍原片'),
  }
  const counts = new Map<string, number>()
  for (const input of inputs) {
    const role = input.replace(/\d+$/u, '')
    const label = Object.hasOwn(labels, role) ? labels[role]! : MODEL3D_VIEW_ROLES.has(role) ? referenceLabel : input
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([label, n]) => n > 1 ? label + ' × ' + n : label).join(' · ')
}

function Details({ entry, entries, select, target, close }: {
  entry: GenerationEntry
  entries: readonly GenerationEntry[]
  select: (id: string) => void
  target: ComposerInsertionTarget | null
  close: () => void
}) {
  const t = usePrototypeText()
  const ref = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  useNativeSurfaceOverlay(true)
  useNativeDialog(ref, { onDismiss: close, initialFocus: closeButton })
  const { record } = entry
  const { result } = record
  const labels = fieldLabels(t)
  const count = result?.files?.length ?? record.parameters.deliveredFiles
  const status = [
    result?.recovered && t('已从本地恢复'), result?.partial && t('部分交付'),
    result?.upstreamError && t('服务返回错误'),
  ].filter(Boolean).join(' · ')
  const kind = (item: GenerationEntry) => item.record.kind === 'audio' ? t('音频') : item.record.kind === 'video' ? t('视频') : item.record.kind === 'image' ? t('图片') : '3D'
  const settings = reusableSettings(record)
  const insert = () => {
    if (!target || !settings) return
    ref.current?.close?.()
    close()
    insertComposerReference({ kind: 'text', text: t('本次生成{{kind}}请沿用这些参数。{{settings}}', { kind: kind(entry), settings }) }, target)
  }
  const row = (name: string, value: string, from?: GenerationParameterSource) => <div key={name}>
    <dt>{name}</dt><dd>{from && from !== record.modelSource && <small>{sourceName(from, t)}</small>}<span>{value}</span></dd>
  </div>
  const file = [
    result?.mimeType ?? entry.mimeType,
    result?.sampleRate && result.sampleRate + ' Hz', result?.channels && result.channels + ' ch',
    result?.width && result.height ? result.width + ' × ' + result.height : '',
    entry.byteLength !== undefined ? entry.byteLength.toLocaleString() + ' B' : '',
  ].filter(Boolean).join(' · ')
  return <dialog className="hbs-generation-details" ref={ref} aria-label={t('生成详情')} {...({ closedby: 'any' } as Record<string, string>)}>
    <header>
      <strong>{t('生成详情')}</strong>
      {target && settings && <button type="button" className="hbs-generation-link" onClick={insert}><CornerUpLeft size={14} />{t('带入草稿')}</button>}
      <button type="button" ref={closeButton} onClick={close} aria-label={t('关闭')} data-hbs-tooltip={t('关闭')}><X size={16} /></button>
    </header>
    <section>
      {entries.length > 1 ? <ThemedSelect aria-label={t('本轮生成')} value={entry.key} onChange={event => select(event.currentTarget.value)}>
        {entries.map((item, i) => <option key={item.key} value={item.key}>{i + 1} · {kind(item)} · {item.name}</option>)}
      </ThemedSelect> : <strong>{entry.name}</strong>}
      <small className="hbs-generation-path" data-hbs-tooltip={entry.path}>{entry.path}</small>
      <h3>{t('本次提交')}<span>{sourceName(record.modelSource, t)}</span></h3>
      <dl>
        {row(t('模型'), [record.channelId, record.model].filter(Boolean).join(' · '))}
        {Object.entries(record.parameters).filter(([key]) => key !== 'deliveredFiles').map(([key, value]) => row(labels[key] ?? key, fieldValue(key, value, t), record.sources[key]))}
        {record.inputs?.length ? row(t('输入素材'), inputSummary(record.inputs, t)) : null}
      </dl>
      <h3>{t('生成结果')}</h3>
      <dl>
        {status && row(t('交付状态'), status)}
        {file && row(t('本地文件'), file)}
        {typeof count === 'number' && row(t('交付文件数'), result?.expected ? count + ' / ' + result.expected : String(count))}
        {result?.files?.map(item => {
          const pixels = item.width && item.height && item.width + ' × ' + item.height
          const expected = item.expectedWidth && item.expectedHeight && t('预期尺寸') + ' ' + item.expectedWidth + ' × ' + item.expectedHeight
          return row(item.name, [pixels, item.sizeMismatch && t('尺寸或比例不符'), expected].filter(Boolean).join(' · ') || t('已保存'))
        })}
        {result?.missing?.length ? row(t('缺少文件'), result.missing.join(' · ')) : null}
        {result?.stepId && row(t('步骤编号'), result.stepId)}
        {result?.inputImageCount !== undefined && row(t('输入图片数'), String(result.inputImageCount))}
        {result?.outputImageCount !== undefined && row(t('输出图片数'), String(result.outputImageCount))}
        {result?.billableMs !== undefined && row(t('计费时长'), fieldValue('durationSec', result.billableMs / 1000, t))}
        {result?.durationSec !== undefined && row(record.kind === 'audio' ? t('时长') : t('服务返回时长'), fieldValue('durationSec', result.durationSec, t))}
        {row(t('交付方式'), entry.fileOnly ? t('仅保存文件') : t('自动交付'))}
      </dl>
    </section>
  </dialog>
}
