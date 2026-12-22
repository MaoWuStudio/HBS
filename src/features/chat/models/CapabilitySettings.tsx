// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AudioLines, Check, ChevronDown, ChevronLeft, ChevronRight, Image, Layers, MessageSquare, Video } from 'lucide-react'
import type { DiscoveredModalityCatalogDto } from '@shared/contracts/modalityRouting'
import { sessionVoiceRoute, type SessionVoiceRoute, type VoiceSlot } from '@shared/contracts/sessionVoiceRoutes'
import { auxiliaryTargetIssue, type AuxiliaryChoice, type AuxiliaryTarget, type ConversationTask } from '@shared/providers/auxiliaryRouting'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { buildModalityPickerChannels, renderPickerButtonValue, resolveModalitySlotSelection } from '@/features/agent/modalityRoutingBlocks'
import { ModalityModelPicker, type ModalityPickerChannelOption } from '@/features/agent/ModalityModelPicker'
import { usePrototypeText, type PrototypeText } from '@/i18n/usePrototypeText'
import { auxiliaryTasks, voiceSlots, type Capability, type useComposerCapabilityRoutes } from './useComposerCapabilityRoutes'
import './ModelContextWindowSettings.css'
import './CapabilitySettings.css'

type Control = NonNullable<ReturnType<typeof useComposerCapabilityRoutes>>
type Props = {
  control: Control
  maxHeight: number
  detail: Capability | null
  onSelect: (value: Capability | null) => void
  onBack: () => void
  onClose: () => void
  dock: { width: number; right: number; bottom: number } | null
}
const entries = [
  ['voice', '语音', AudioLines], ['image', '生图', Image], ['video', '视频', Video], ['auxiliary', '辅助模型', Layers],
] as const
const targetId = (target: AuxiliaryTarget) => JSON.stringify([target.provider, target.modelId])
const routeId = (route: SessionVoiceRoute) => typeof route === 'object'
  ? JSON.stringify([route.channelId, route.model]) : route
const routeName = (route: SessionVoiceRoute, t: PrototypeText) => typeof route === 'object'
  ? route.model || route.channelId : route === 'off' ? t('已关闭') : t('自动')

function automaticName(control: Control, slot: VoiceSlot | 'image' | 'video', t: PrototypeText) {
  if (control.automatic === undefined) return t('自动')
  const model = control.automatic === null || control.automatic[slot] === null ? t('暂无法预览') : control.automatic[slot]?.model || t('暂无可用模型')
  return t('自动（{{model}}）', { model })
}

function voiceLabel(slot: VoiceSlot, t: PrototypeText) {
  return slot === 'stt' ? t('识别模型') : slot === 'live' ? t('通话模型') : t('朗读模型')
}

function effectiveVoiceRoute(control: Control, slot: VoiceSlot): SessionVoiceRoute {
  const override = sessionVoiceRoute(control.metadata, slot)
  if (override) return override
  const key = slot === 'live' ? 'liveVoiceExecution' : slot === 'stt' ? 'speechToTextExecution' : 'textToSpeechExecution'
  const execution = control.metadata?.[key] ?? control.profile?.[key]
  const current = resolveModalitySlotSelection(slot, control.settings ?? null, [], undefined, execution)
  if (current.execution === 'off' || current.execution === 'auto') return current.execution
  return { channelId: current.selectedChannelId ?? current.execution, model: current.selectedModelId ?? '' }
}

function auxiliaryName(control: Control, task: ConversationTask, t: PrototypeText) {
  const route = control.auxiliaryRoute(task)
  if (!route) return t('不可用')
  if (route.target) return route.target.modelId
  if (route.followsSession && control.chatModel) return t('自动（{{model}}）', { model: control.chatModel })
  if (route.choice.mode === 'session') return t('跟随会话模型')
  return route.followsSession ? t('自动') : t('运行时未启用')
}

function describe(control: Control, kind: Capability, t: PrototypeText): { value: string; hint?: string } {
  if (kind === 'auxiliary') {
    if (control.auxError) return { value: t('不可用') }
    if (!control.auxiliary) return { value: t('正在加载…') }
    const values = auxiliaryTasks.map(task => auxiliaryName(control, task, t))
    return { value: values[0] === values[1] ? values[0] : t('分别设置'),
      hint: [t('上下文压缩') + ' · ' + values[0], t('输入预测') + ' · ' + values[1]].join('\n') }
  }
  if (!control.settings) return { value: control.readError ? t('不可用') : t('正在加载…') }
  if (kind === 'voice') {
    const values = voiceSlots.map(slot => routeName(effectiveVoiceRoute(control, slot), t))
    const fixed = [...new Set(values.filter(value => value !== t('自动')))]
    const hint = voiceSlots.map((slot, index) => voiceLabel(slot, t) + ' · ' +
      (values[index] === t('自动') ? automaticName(control, slot, t) : values[index])).join('\n')
    if (!fixed.length) {
      const primary = control.automatic?.live ? 'live' : control.automatic?.stt ? 'stt' : 'tts'
      return { value: automaticName(control, primary, t), hint }
    }
    if (fixed.length === 1 && (fixed[0] !== t('已关闭') || values.every(v => v === fixed[0]))) return { value: fixed[0], hint }
    return { value: t('分别设置'), hint }
  }
  const state = control.generation(kind)
  const route = state.sessionBlocked ? 'off' : state.session
  return { value: route === 'auto' ? automaticName(control, kind, t) : routeName(route, t) }
}

function AuxiliaryFields({ control }: { control: Control }) {
  const t = usePrototypeText()
  const snapshot = control.auxiliary
  if (!snapshot) return null
  return <div className="hbs-route-fields">{auxiliaryTasks.map(task => {
    const current = control.auxiliaryRoute(task)!
    const label = task === 'compaction' ? t('上下文压缩') : t('输入预测')
    const { choice } = current
    const custom = !!control.scope && current.source === control.scope
    const selected = choice.target ? targetId(choice.target) : choice.mode === 'original' ? 'session' : choice.mode
    const choices = new Map<string, AuxiliaryChoice | undefined>([
      ['parent', undefined], ['session', { mode: 'session' }], ['inherit', { mode: 'inherit' }],
    ])
    const models = snapshot.models.filter(model => !model.hidden && !auxiliaryTargetIssue(model, model, !!choice.localOnly))
    for (const { provider, modelId } of models) choices.set(targetId({ provider, modelId }), { mode: 'model', target: { provider, modelId } })
    return <label key={task}>{label}
      <ThemedSelect aria-label={label} data-hbs-tooltip={auxiliaryName(control, task, t)}
        value={selected} disabled={control.busy} onChange={event => {
        const key = event.currentTarget.value
        if (choices.has(key)) void control.saveAuxiliary(task, choices.get(key))
      }}>
        <option value="session">{t('跟随会话模型')}</option>
        <option value="inherit">{t('跟随默认辅助模型')}{selected === 'inherit' && current.target && ' · ' + current.target.modelId}</option>
        {!choices.has(selected) && <option disabled value={selected}>{auxiliaryName(control, task, t)}</option>}
        {models.map(model => <option key={targetId(model)} value={targetId(model)}>{model.channel} · {model.name || model.modelId}</option>)}
        {custom && <option value="parent">{t('恢复默认')}</option>}
      </ThemedSelect>
    </label>
  })}</div>
}

function VoiceFields({ control, ready, onClose, refresh, refreshing }: Pick<Props, 'control' | 'onClose'> & {
  ready: (slot: VoiceSlot) => ModalityPickerChannelOption[]
  refresh: () => void
  refreshing: boolean
}) {
  const t = usePrototypeText()
  const [picker, setPicker] = useState<{ slot: VoiceSlot; anchor: HTMLButtonElement }>()
  const closePicker = () => {
    setPicker(undefined)
    picker?.anchor.focus({ preventScroll: true })
  }
  return <div className="hbs-route-fields">{voiceSlots.map(slot => {
    const label = voiceLabel(slot, t)
    const channels = ready(slot)
    const route = effectiveVoiceRoute(control, slot)
    const target = route === 'auto' ? control.automatic?.[slot] : route === 'off' ? undefined : route
    const activeChannel = channels.find(channel => channel.channelId === target?.channelId)
    const activeModel = activeChannel?.models.find(model => model.id === target?.model)
    const resolved = {
      execution: typeof route === 'object' ? 'model' as const : route,
      selectedChannelId: target?.channelId, selectedModelId: target?.model, activeChannel, activeModel,
    }
    const hint = route === 'auto' ? automaticName(control, slot, t) : routeName(route, t)
    const open = picker?.slot === slot
    const save = (next: SessionVoiceRoute) => {
      if (routeId(next) !== routeId(route)) void control.saveVoice(slot, next)
    }
    const custom = sessionVoiceRoute(control.metadata, slot) !== undefined
    return <div className="hbs-route-field" key={slot}>
      <span>{label}</span>
      <button type="button" className="hbs-route-picker" aria-label={label} aria-description={hint}
        data-hbs-tooltip={open ? undefined : hint} disabled={control.busy} aria-expanded={open} aria-haspopup="listbox"
        onClick={event => open ? closePicker() : setPicker({ slot, anchor: event.currentTarget })}>
        <span>{renderPickerButtonValue(resolved, t)}</span><ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && <ModalityModelPicker title={label} anchor={picker.anchor} channels={channels} busy={control.busy}
        execution={resolved.execution} selectedChannelId={resolved.selectedChannelId} selectedModelId={resolved.selectedModelId}
        scopeItems={custom ? [{ name: t('恢复默认'), on: false, click: () => void control.saveVoice(slot, null) }] : []}
        onSelectAuto={() => save('auto')} onSelectOff={() => save('off')}
        onSelectModel={({ channelId, modelId }) => save({ channelId, model: modelId })}
        onRefreshCatalog={refresh} refreshing={refreshing}
        onManageChannels={() => { onClose(); window.location.hash = '#/agent?section=exec' }}
        onClose={closePicker} />}
    </div>
  })}</div>
}

function ModalityFields({ control, detail, onClose }: Pick<Props, 'control' | 'onClose'> & { detail: Exclude<Capability, 'auxiliary'> }) {
  const t = usePrototypeText()
  const [catalog, setCatalog] = useState<DiscoveredModalityCatalogDto | null>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    if (!window.workbench.discoverModalityCatalog) { setCatalog(null); return }
    let active = true
    setRefreshing(true)
    void window.workbench.discoverModalityCatalog(refresh ? { force: true } : {}).then(
      value => {
        if (!active) return
        setCatalog(value)
        setError('')
        if (refresh) control.refreshPreview()
      },
      failure => { if (active) { setCatalog(null); setError(failure instanceof Error ? failure.message : String(failure)) } },
    ).finally(() => { if (active) setRefreshing(false) })
    return () => { active = false }
  }, [refresh, control.refreshPreview])
  const { settings, busy } = control
  if (!settings || catalog === undefined) return null
  const ready = (slot: VoiceSlot | 'image' | 'video') => error ? []
    : buildModalityPickerChannels(slot, settings, catalog, t).filter(channel => channel.ready && channel.models.length)
  if (detail === 'voice') return <>
    <VoiceFields control={control} ready={ready} onClose={onClose} refreshing={refreshing} refresh={() => setRefresh(n => n + 1)} />
    {error && <p role="alert">{error}</p>}
  </>
  const { session, sessionBlocked } = control.generation(detail)
  const selected = sessionBlocked ? 'off' : routeId(session)
  const channels = ready(detail)
  const option = (route: SessionVoiceRoute, name: string) => {
    const id = routeId(route)
    const checked = selected === id
    return <button key={id} type="button" className="hbs-route-option" aria-pressed={checked}
      disabled={busy || sessionBlocked} onClick={() => { if (!checked) void control.saveGeneration(detail, route) }}>
      <span>{name}</span>{checked && <Check size={14} aria-hidden="true" />}
    </button>
  }
  const fixed = typeof session === 'object' && !sessionBlocked ? session : null
  const missing = fixed && !channels.some(c => c.channelId === fixed.channelId && c.models.some(m => m.id === fixed.model))
  return <>
    {sessionBlocked && <p>{t('上级设置已关闭此能力')}</p>}
    {option('auto', automaticName(control, detail, t))}
    {missing && <p>{fixed.model} · {t('运行时未启用')}</p>}
    {channels.map(channel => <div key={channel.channelId} role="group" aria-label={channel.displayName}>
      <div className="hbs-route-channel">{channel.displayName}</div>
      {channel.models.map(model => option({ channelId: channel.channelId, model: model.id }, model.label))}
    </div>)}
    {option('off', t('已关闭'))}
    {error && <p role="alert">{error}</p>}
  </>
}

export function CapabilitySettings({ control, maxHeight, detail, onSelect, onBack, onClose, dock }: Props) {
  const t = usePrototypeText()
  const panel = useRef<HTMLDivElement>(null)
  const last = useRef<Capability | null>(null)
  useLayoutEffect(() => {
    const root = panel.current
    const command = detail ? 'header button' : '[data-route="' + (last.current ?? 'voice') + '"]'
    root?.querySelector<HTMLButtonElement>(command)?.focus({ preventScroll: true })
    last.current = detail
  }, [detail, !!dock])
  const title = entries.find(([key]) => key === detail)?.[1] ?? '能力路由'
  const error = control.error || (detail === 'auxiliary' ? control.auxError : detail ? control.readError : '')
  const waiting = detail && (detail === 'auxiliary' ? !control.auxiliary : !control.settings)
  return <div ref={panel} className={'hbs-model-context-page hbs-capability-settings' + (dock ? ' hbs-route-dock' : '')}
    role="group" aria-label={t(title)} style={{ ...dock, maxHeight }} onKeyDown={event => {
      if (event.target instanceof HTMLSelectElement || event.defaultPrevented || event.nativeEvent.isComposing) return
      const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
      if (!step) return
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled,select:enabled')]
      if (!items.length) return
      event.preventDefault()
      items[(items.indexOf(event.target as HTMLButtonElement) + step + items.length) % items.length]?.focus()
    }}>
    <header>
      {(detail || !dock) && <button type="button" aria-label={t('返回')} onClick={() => detail ? onSelect(null) : onBack()}>
        <ChevronLeft size={16} aria-hidden="true" /></button>}
      <strong>{t(title)}</strong>
      <span><MessageSquare size={12} aria-hidden="true" />{t('仅当前会话')}</span>
    </header>
    <div className="hbs-model-context-body" aria-busy={control.busy} key={detail}>
      {!detail && entries.map(([kind, label, Icon]) => {
        const { value, hint = value } = describe(control, kind, t)
        return <button type="button" className="hbs-route-option" data-route={kind} key={kind}
          data-hbs-tooltip={hint} aria-label={[t(label), hint, control.custom[kind] && t('自定义')].filter(Boolean).join(' · ')}
          onClick={() => onSelect(kind)}>
          <Icon size={14} aria-hidden="true" /><span className="hbs-route-label">{t(label)}</span>
          {control.custom[kind] && <i aria-hidden="true" />}
          <small>{value}</small><ChevronRight size={13} aria-hidden="true" />
        </button>
      })}
      {detail === 'auxiliary' ? <AuxiliaryFields control={control} /> : detail && <ModalityFields control={control} detail={detail} onClose={onClose} />}
      {waiting && !error && <p role="status">{t('正在加载…')}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    {detail && <footer>
      {(detail === 'image' || detail === 'video') && control.custom[detail] &&
        <button type="button" disabled={control.busy} onClick={() => void control.saveGeneration(detail, null)}>{t('恢复默认')}</button>}
      <button type="button" disabled={control.busy} onClick={() => onSelect(null)}>{t('完成')}</button>
    </footer>}
  </div>
}
