// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { ChevronDown, Clock3, Info, Link2, RotateCcw, Server, SlidersHorizontal } from 'lucide-react'
import {
  generationOverride, generationScope, generationUpdate, type GenerationChoice, type GenerationKind,
} from '@shared/contracts/generationScopes'
import {
  captureGenerationParameters, createdGenerationParameters, generationParameterFields,
  readGenerationParameters, type GenerationParameters, updateGenerationParameters,
} from '@shared/contracts/generationParameters'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { useAuxiliaryText } from './auxiliaryRoutingText'
import { GenerationParametersDialog } from './GenerationParametersDialog'
import { ModalityModelPicker, type ModalityPickerChannelOption } from './ModalityModelPicker'
import type { ModalityRoutingBlocksInput, ResolvedSlotSelection } from './modalityRoutingBlocks'
import './AuxiliaryRouting.css'

type Level = 'global' | 'agent' | 'session'
type Target = Extract<GenerationChoice, object>
type Props = {
  kind: GenerationKind
  channels: ModalityPickerChannelOption[]
  input: ModalityRoutingBlocksInput
  autoImage?: ResolvedSlotSelection | undefined
}

/** Adopt the effective values, not a live link. In auto mode the candidate
 * depends on the request, so include saved targets beyond today's preview. */
function sessionParameterPatch(kind: GenerationKind, input: ModalityRoutingBlocksInput,
  choice: GenerationChoice, adopt: boolean, createdChoice?: GenerationChoice, preview?: Target) {
  if (kind === 'audio' || kind === 'model3d' || choice === 'off') return {}
  const { modalitySettings, profile, sessionProfile = profile, session } = input
  const key = kind === 'image' ? 'imageGenerationParameters' : 'videoGenerationParameters'
  const stored = readGenerationParameters(kind, session?.metadata?.[key])
  const snapshot = captureGenerationParameters(kind, modalitySettings, sessionProfile, choice)
  const created = createdGenerationParameters(kind, session?.metadata)
  const targets = choice === 'auto' ? [...(created ?? []), ...snapshot, ...(preview ? [preview] : [])] : [choice]
  const matches = (a: Target, b: Target) => a.channelId === b.channelId && a.model === b.model
  let next: GenerationParameters = stored.filter(row => !targets.some(target => matches(row, target)))
  if (!adopt) return next.length === stored.length ? {} : { [key]: next }
  for (const target of targets) {
    const values = snapshot.find(row => matches(row, target))?.values ?? {}
    const original = created?.find(row => matches(row, target))?.values
    // Only save differences from a frozen snapshot. For a live parent, pin
    // even the omitted values to keep later edits out of this conversation.
    const frozen = original !== undefined || (created !== undefined && createdChoice === 'auto')
    const copied = Object.fromEntries(generationParameterFields(kind, target)
      .filter(field => !frozen || (original?.[field] ?? null) !== (values[field] ?? null))
      .map(field => [field, values[field] ?? null]))
    next = updateGenerationParameters(next, target, copied)
  }
  return next.length || stored.length ? { [key]: next } : {}
}

export function GenerationRouting({ kind, input, channels, autoImage }: Props) {
  const t = useAuxiliaryText()
  const { profile, session, sessionProfile = profile, modalitySettings, busy } = input
  const globalButton = useRef<HTMLButtonElement>(null)
  const agentButton = useRef<HTMLButtonElement>(null)
  const sessionButton = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState<{ level: Level; anchor: HTMLButtonElement; history?: boolean }>()
  const [editor, setEditor] = useState<{ level: Level; target: Target }>()
  const [invalid, setInvalid] = useState(false)
  const state = generationScope(kind, modalitySettings, profile, session?.metadata)
  // The selected editor profile and the active conversation can belong to different agents.
  const current = profile === sessionProfile ? state : generationScope(kind, modalitySettings, sessionProfile, session?.metadata)
  const image = kind === 'image'
  const video = kind === 'video'
  const title = t(kind === 'audio' ? '音频生成' : image ? '图像生成' : video ? '视频生成' : '3D 生成')
  const globalLabel = t(kind === 'audio' ? '默认音频模型' : image ? '默认生图模型' : video ? '默认生视频模型' : '默认 3D 模型')
  const labels = { global: globalLabel, agent: t('Agent 默认'), session: t('当前会话') }
  const refs = { global: globalButton, agent: agentButton, session: sessionButton }
  const choices = { global: state.global, agent: state.agent, session: current.session }
  const inherited = { global: false, agent: state.agentInherited, session: current.sessionSource === 'agent' }
  const blocked = { global: false, agent: state.agentBlocked, session: current.sessionBlocked }
  const parameterTarget = (choice: GenerationChoice): Target | undefined => {
    if (!modalitySettings || choice === 'off' || kind === 'audio' || kind === 'model3d') return
    if (typeof choice === 'object' && choice.model) return choice
    if (image && choice === 'auto' && autoImage?.selectedChannelId && autoImage.selectedModelId) {
      return { channelId: autoImage.selectedChannelId, model: autoImage.selectedModelId }
    }
    const route = modalitySettings.videoRoute
    if (video && route?.channelId && route.model && !route.reason &&
      (choice === 'auto' ? state.global === 'auto' : route.channelId === choice.channelId)) {
      return { channelId: route.channelId, model: route.model }
    }
  }
  const titleHint = image ? t('同一模型按请求处理生图或编辑。新会话保留创建时的选择。') : t('新会话保留创建时的选择，可单独修改。')
  const target = image || kind === 'audio' ? undefined : video ? input.videoTarget : input.model3dTarget
  const candidate = target && channels.find(item => item.channelId === target.channelId && item.ready
    && item.models.some(model => model.id === target.modelId))
  const preview = candidate && target && (typeof state.global === 'string'
    || state.global.channelId !== target.channelId || state.global.model !== target.modelId)
  const describe = (choice: GenerationChoice) => {
    if (choice === 'off') return { label: t('已关闭') }
    if (choice === 'auto') return {
      label: [t('自动匹配'), autoImage?.activeChannel?.displayName].filter(Boolean).join(' · '),
      model: autoImage?.activeModel?.label ?? autoImage?.activeChannel?.defaultModelLabel ?? autoImage?.selectedModelId,
    }
    const channel = channels.find(row => row.channelId === choice.channelId)
    const model = channel?.models.find(row => row.id === choice.model)
    return { label: [channel?.displayName || choice.channelId, model?.label || choice.model].filter(Boolean).join(' · '),
      provider: choice.channelId, model: choice.model, local: channel?.isLocal === true }
  }
  const close = () => {
    setOpen(undefined)
    open?.anchor.focus({ preventScroll: true })
  }
  const submit = (level: Level, choice: GenerationChoice | null, adopt = false) => {
    if (busy || blocked[level]) return
    setInvalid(false)
    try {
      if (level === 'global') {
        if (choice) input.onUpdateSettings(generationUpdate(kind, choice))
      } else {
        const patch = generationOverride(kind, choice)
        if (level === 'agent') input.onUpdateProfile(value => ({ ...value, ...patch }))
        else {
          // Restore the destination even when the conversation is currently off.
          // Keep independent edits to other models for a later explicit choice.
          const destination = choice ?? current.created ?? current.agent
          const parameters = adopt || !choice
            ? sessionParameterPatch(kind, input, destination, adopt, current.created, parameterTarget(destination)) : {}
          input.onPatchSession({ ...patch, ...parameters })
        }
      }
    } catch {
      setInvalid(true)
    }
    refs[level].current?.focus({ preventScroll: true })
  }
  const resetText = (level: Level) => level === 'agent' ? t('跟随全局默认')
    : current.created !== undefined ? t('恢复创建时选择') : sessionProfile ? t('恢复跟随 Agent 默认') : t('跟随全局默认')
  const row = (level: Level) => {
    const label = labels[level]
    const choice = describe(choices[level])
    const target = !blocked[level] && parameterTarget(choices[level])
    const adjust = label + ' · ' + t('生成参数')
    const fromGlobal = level === 'agent' || !sessionProfile
    const source = fromGlobal ? t('全局默认') : labels.agent
    const linked = fromGlobal ? globalButton : agentButton
    const sameAgent = sessionProfile?.id === profile?.id
    const created = level === 'session' && current.sessionSource === 'created'
    const override = level === 'agent' ? !state.agentInherited : level === 'session' &&
      (current.sessionSource === 'override' || current.sessionSource === 'legacy')
    const control = blocked[level] ? t('已关闭') : choice.label
    const hint = blocked[level] ? t('上级已关闭此能力') + ' · ' + choice.label
      : choices[level] === 'auto' && choice.model ? control + ' · ' + choice.model : control
    const sourceLabel = level === 'session' && !sameAgent ? sessionProfile?.name ?? t('全局默认') : source
    return <div key={level} className="aux-row aux-choice generation-choice" data-scope={level}>
      <span className="aux-label"><strong>{label}</strong></span>
      {created ? <button type="button" className="aux-source" aria-haspopup="dialog" data-hbs-tooltip={t('创建时的选择保留在本会话。更改 Agent 默认值只影响新会话。')}
        onClick={event => setOpen({ level, anchor: event.currentTarget, history: true })}>
        <Clock3 size={13} /><span>{t('创建时保留')}</span>
      </button> : inherited[level] && (fromGlobal || sameAgent)
        ? <button type="button" className="aux-source" aria-label={t('查看{{source}}', { source })} onClick={() => linked.current?.focus()}>
          <Link2 size={13} /><span>{source}</span></button>
        : <span className="aux-source">{inherited[level] ? sourceLabel : level === 'session' && current.sessionSource === 'legacy' ? t('旧会话选择') : ''}</span>}
      <button className="aux-selection generation-picker" type="button" aria-label={label + ' · ' + control}
        data-hbs-tooltip={hint} aria-description={blocked[level] ? hint : undefined}
        disabled={busy || !modalitySettings || blocked[level]} ref={refs[level]} aria-expanded={open?.level === level && !open.history}
        onClick={event => setOpen({ level, anchor: event.currentTarget })}>
        {!blocked[level] && choice.provider && (choice.local ? <Server size={13} />
          : <ProviderIcon provider={choice.provider} model={choice.model} variant="color" size={13} />)}
        <span>{control}</span><ChevronDown size={14} />
      </button>
      <div className="aux-actions">
        {override && !blocked[level] && <button type="button" className="aux-icon" disabled={busy} data-hbs-tooltip={resetText(level)}
          aria-label={label + ' · ' + resetText(level)} onClick={() => submit(level, null)}><RotateCcw size={14} /></button>}
        {target && kind !== 'audio' && kind !== 'model3d' && generationParameterFields(kind, target).length > 0 &&
          <button type="button" className="aux-icon gen-adjust" disabled={busy} aria-label={adjust} data-hbs-tooltip={adjust}
            aria-haspopup="dialog" aria-expanded={editor?.level === level}
            onClick={() => setEditor({ level, target })}><SlidersHorizontal size={15} /></button>}
      </div>
    </div>
  }
  const selected = open && choices[open.level]
  const pickerTarget = selected === 'auto' && autoImage ? autoImage : undefined
  const reset = open && open.level !== 'global' ? [{
    name: resetText(open.level),
    on: inherited[open.level] || open.level === 'session' && current.sessionSource === 'created',
    click: () => submit(open.level, null),
  }] : []
  const adoptLabel = sessionProfile ? t('采用 Agent 当前值') : t('全局默认') + ' · ' + describe(current.agent).label
  if (open?.level === 'session' && current.created !== undefined &&
    (typeof current.agent === 'string' || current.agent.model)) {
    reset.push({ name: adoptLabel, on: false, click: () => submit('session', current.agent, true) })
  }
  const activeTarget = editor && parameterTarget(choices[editor.level])
  return <section className="hbs-aux" aria-label={title}>
    <header className="aux-flex"><h2>{title}</h2><button type="button" className="aux-icon"
      aria-label={image ? t('关于图像生成路由') : title} aria-description={titleHint} data-hbs-tooltip={titleHint}><Info size={14} /></button></header>
    <fieldset>
      {row('global')}
      {profile && row('agent')}
      {session && row('session')}
      {preview && <div className="aux-row aux-flex"><span>{candidate.displayName} · {target.modelId}</span>
        <button type="button" className="aux-new" disabled={busy} onClick={() => submit('global', { channelId: target.channelId, model: target.modelId })}>{t('设为默认')}</button>
      </div>}
    </fieldset>
    {invalid && <p role="alert" className="aux-error">{t('模型不适用于此渠道')}</p>}
    {editor && kind !== 'audio' && kind !== 'model3d' && <GenerationParametersDialog kind={kind} level={editor.level} input={input}
      title={labels[editor.level]} modelName={describe(editor.target).label} target={editor.target}
      stale={blocked[editor.level] || activeTarget?.channelId !== editor.target.channelId || activeTarget.model !== editor.target.model}
      close={() => setEditor(undefined)} />}
    {open?.history && current.created !== undefined && <AnchoredPopup anchor={open.anchor} className="aux-popup" align="end" role="dialog"
      aria-label={t('会话创建时的选择')} initialFocus="button" onEscape={close} onDismiss={() => setOpen(undefined)}>
      <div className="aux-details">
        <div className="aux-flex"><strong>{t('会话创建时的选择')}</strong><span>{describe(current.created).label}</span></div>
        <div className="aux-flex"><strong>{sessionProfile ? t('Agent 现在使用') : t('全局默认')}</strong><span>{describe(current.agent).label}</span></div>
        <div className="aux-flex"><button type="button" className="aux-new" onClick={close}>{t('关闭')}</button>
          <button type="button" className="hbs-button" disabled={busy || current.sessionBlocked || typeof current.agent === 'object' && !current.agent.model}
            onClick={() => { close(); submit('session', current.agent, true) }}>{sessionProfile ? t('采用 Agent 当前值') : t('使用')}</button>
        </div>
      </div>
    </AnchoredPopup>}
    {open && !open.history && selected && !blocked[open.level] && <ModalityModelPicker channels={channels} video={video}
      model3d={kind === 'model3d' || kind === 'audio'} generation title={labels[open.level]} anchor={open.anchor} scopeItems={reset}
      execution={typeof selected === 'string' ? selected : 'model'} busy={busy}
      selectedChannelId={typeof selected === 'object' ? selected.channelId : pickerTarget?.selectedChannelId}
      selectedModelId={typeof selected === 'object' ? selected.model : pickerTarget?.selectedModelId}
      refreshing={input.refreshing} onRefreshCatalog={input.onRefreshCatalog}
      onSelectAuto={() => submit(open.level, 'auto')} onSelectOff={() => submit(open.level, 'off')}
      onSelectModel={({ channelId, modelId }) => submit(open.level, { channelId, model: modelId })}
      onClose={close} onManageChannels={() => input.onSectionChange('exec')} />}
  </section>
}
