// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Info } from 'lucide-react'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { useWorkbenchStore, type ModelOption } from '@/store'
import { projectLegacyModels } from '@/frontend-runtime/legacyModelProjection'
import { ModelMenuTemplate } from '@/frontends/default/templates/ModelMenuTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { configuredModelMenu } from './configuredModelMenu'
import { updateModelChannelOrder, useModelSelectorPreferences } from './modelSelectorPreferences'
import { resolveEffectiveReasoningTier, resolveReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type { CompactionReasoning } from '@shared/runtime/runtimeContextPolicy'
import { useReasoningMenu } from './useReasoningMenu'

export function ConfiguredModelPicker({ anchor, selection, onPick, onClose, compaction, inheritLabel }: {
  inheritLabel?: string; anchor: HTMLElement; selection?: { provider: string; model: string }
  onPick: (model: ModelOption | undefined) => void; onClose: () => void
  compaction?: {
    routing?: {
      mode: string
      parent: string
      select(mode: 'parent' | 'session' | 'inherit'): void
    }
    reasoning?: CompactionReasoning
    sessionModel?: ModelOption
    busy: boolean
    error?: string | null
    onReasoning: (reasoning: CompactionReasoning) => void
  }
}) {
  const uiText = usePrototypeText()
  const selectorPrefs = useModelSelectorPreferences()
  const [page, setPage] = useState<'root' | 'model' | 'reasoning'>(compaction ? 'root' : 'model')
  const available = useWorkbenchStore(state => state.availableModels)
  const models = projectLegacyModels(available, '', 'native_agent').items
  const selected = available.find(model => model.providerId === selection?.provider && model.modelId === selection?.model)
  const reasoningModel = selection ? selected : compaction?.sessionModel
  const capability = resolveReasoningCapability({ backendType: reasoningModel?.backendType ?? 'native_agent', provider: reasoningModel?.provider, apiProvider: selection?.provider ?? reasoningModel?.providerId, model: selection?.model ?? reasoningModel?.modelId, modelCapability: reasoningModel?.reasoningCapability, endpointFingerprint: reasoningModel?.endpointFingerprint })
  const reasoningMenu = useReasoningMenu(capability)
  const mode = compaction?.reasoning ?? (selection ? 'default' : 'inherit')
  const modeLabel = (value: CompactionReasoning) => value === 'inherit' ? uiText('跟随会话') : value === 'default' ? uiText('模型默认') : reasoningMenu.label(resolveEffectiveReasoningTier(value, capability))
  const pick = (model: ModelOption | undefined) => { if (compaction?.busy) return; onPick(model); if (compaction) setPage('root') }
  const routing = compaction?.routing
  const sources = routing && (['parent', 'session', 'inherit'] as const).map(mode => ({
    name: mode === 'parent' ? routing.parent : uiText(mode === 'session' ? '跟随会话模型' : '跟随默认辅助模型'),
    on: routing.mode === mode,
    click() { if (!compaction.busy) { routing.select(mode); setPage('root') } },
  }))
  const [vendor, setVendor] = useState<string | null>(null)
  const [position, setPosition] = useState<{ right: number; bottom?: number; top?: number; maxHeight: number }>({ right: 8, bottom: 8, maxHeight: 280 })
  const root = useRef<HTMLDivElement>(null)
  const close = useRef(onClose); close.current = onClose
  useNativeSurfaceOverlay(true, () => [root.current])
  useLayoutEffect(() => {
    const place = () => {
      if (!anchor.isConnected) { close.current(); return }
      const rect = anchor.getBoundingClientRect()
      const above = rect.top - 14, below = window.innerHeight - rect.bottom - 14
      const upwards = above >= 280 || above >= below
      setPosition({ right: Math.max(8, Math.min(window.innerWidth - 244, window.innerWidth - rect.right)),
        ...(upwards ? { bottom: Math.max(8, window.innerHeight - rect.top + 6) } : { top: Math.max(8, rect.bottom + 6) }),
        maxHeight: Math.max(40, (upwards ? above : below) - 54) })
    }
    place(); window.addEventListener('resize', place); window.addEventListener('scroll', place, true)
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [anchor])
  useEffect(() => {
    const pointer = (event: MouseEvent) => { if (event.target instanceof Node && !root.current?.contains(event.target) && !anchor.contains(event.target)) close.current() }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); close.current(); anchor.focus() } }
    document.addEventListener('mousedown', pointer); document.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('mousedown', pointer); document.removeEventListener('keydown', key, true) }
  }, [anchor])
  return createPortal(<div ref={root} data-configured-model-picker><ModelMenuTemplate values={{
    ...(page === 'root' ? { mdRoot: true, rootTitle: <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}><span>{uiText('压缩设置')}</span>
      <button type="button" aria-label={uiText('关于压缩设置')} data-hbs-tooltip={uiText('只影响压缩摘要。跟随会话的模型和推理强度可减少缓存变化；实际命中与费用取决于来源和上下文。')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, flex: 'none', color: 'var(--text-tertiary)', cursor: 'help' }}><Info size={13} aria-hidden="true" /></button>
    </span>, modelRows: [
      { label: uiText('模型'), value: selection ? selected?.name ?? selection.model : (inheritLabel ?? uiText('跟随会话模型')), click: () => setPage('model') },
      { label: uiText('推理强度'), value: modeLabel(mode), click: () => setPage('reasoning') },
    ] } : page === 'reasoning' ? { mdDrilled: true, mdTitle: uiText('推理强度'), mdBack: () => setPage('root'), mdShowItems: true,
      mdItems: [
        ...(['inherit', 'default'] as const).map(tier => ({ tier, name: modeLabel(tier), disabled: false })),
        ...reasoningMenu.items,
      ].map(({ tier: value, ...item }) => ({
        ...item, on: value === mode && !item.disabled, disabled: compaction?.busy || item.disabled,
        click: () => { if (!compaction?.busy) { compaction?.onReasoning(value); setPage('root') } },
      })),
    } : configuredModelMenu({ models, selectedId: !routing || routing.mode === 'model' ? selected?.id : undefined, sources,
      vendor, setVendor, text: uiText, back: compaction ? () => setPage('root') : onClose,
      channelOrder: selectorPrefs.channelOrder, lastModelByChannel: selectorPrefs.lastModelByChannel, onReorderChannels: updateModelChannelOrder,
      inherit: { label: inheritLabel, selected: !selection, pick: () => pick(undefined) }, pick: id => pick(available.find(model => model.id === id)) })),
    chipRight: position.right, chipBottom: position.bottom, chipTop: position.top, maxHeight: position.maxHeight,
  }} slots={{
    FileIcon: (props) => (props.kind === 'provider' || props.kind === 'model')
      ? <ProviderIcon provider={typeof props.pid === 'string' ? props.pid : undefined} model={typeof props.model === 'string' ? props.model : undefined} size={typeof props.size === 'number' ? props.size : Number(props.size) || 12} />
      : null,
    Content: <>{compaction?.error && <p role="alert" style={{ color: 'var(--danger)', padding: '6px 9px', fontSize: 12 }}>{compaction.error}</p>}{page === 'model' && <>{!models.length && <p style={{ padding: '6px 9px', color: 'var(--text-tertiary)', fontSize: 12 }}>{uiText('还没有可选模型')}</p>}<a href="#/agent?section=exec" onClick={onClose} style={{ display: 'block', padding: '8px 9px', fontSize: 12 }}>{uiText('管理模型与渠道')} ›</a></>}</>,
  }} /></div>, document.body)
}
