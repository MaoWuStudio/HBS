// SPDX-License-Identifier: MPL-2.0
import { type SpeechChannel } from '@shared/providers/capabilities/speech'
import { type RealtimeChannel } from '@shared/providers/capabilities/realtimeVoice'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { RefreshCw } from 'lucide-react'
import { supportsVideoModelForChannel, type Model3dExecutionPreference, type VideoGenerationExecutionPreference } from '@shared/contracts/modalityRouting'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { ModelMenuTemplate } from '@/frontends/default/templates/ModelMenuTemplate'
import { useAuxiliaryText } from './auxiliaryRoutingText'
import {
  groupModalityModelsByFamily,
  shouldDisplayModalityFamilyGroups,
  type ModelCatalogGroup,
} from './modelCatalogGrouping'

export type ModalitySlotId = 'stt' | 'tts' | 'live' | 'image' | 'video' | 'model3d' | 'audio'

export interface ModalityPickerModelItem {
  readonly id: string
  readonly label: string
  readonly inputModalities?: readonly string[]
  readonly note?: string | undefined
}

export interface ModalityPickerChannelOption {
  readonly channelId: string
  readonly displayName: string
  readonly defaultModelId?: string
  readonly automaticAllowed?: boolean
  readonly defaultModelLabel?: string | undefined
  readonly providerFamily: SpeechChannel | RealtimeChannel | 'meta_muse' | 'google' | 'openai' | 'deepseek' | 'volcengine' | 'tencent_hunyuan' | 'plugin'
  readonly kind?: 'builtin' | 'custom-api' | 'plugin' | undefined
  readonly isLocal?: boolean | undefined
  readonly isRelay: boolean
  readonly ready: boolean
  readonly manualVideo?: boolean
  readonly directoryOnly?: boolean
  readonly statusHint: string
  readonly models: readonly ModalityPickerModelItem[]
}

export interface ModalityModelPickerProps {
  readonly anchor: HTMLElement
  readonly title: string
  readonly execution: VideoGenerationExecutionPreference | Model3dExecutionPreference | SpeechChannel | RealtimeChannel | 'deepseek' | 'model'
  readonly scopeItems?: readonly { name: string; on: boolean; click: () => void }[]
  readonly video?: boolean
  readonly model3d?: boolean
  readonly generation?: boolean
  readonly selectedChannelId?: string | undefined
  readonly selectedModelId?: string | undefined
  readonly channels: readonly ModalityPickerChannelOption[]
  readonly busy?: boolean | undefined
  readonly refreshing?: boolean | undefined
  readonly onSelectAuto: () => void
  readonly onSelectOff: () => void
  readonly onSelectModel: (selection: {
    providerFamily: ModalityPickerChannelOption['providerFamily']
    channelId: string
    modelId: string
  }) => void
  readonly onRefreshCatalog?: (() => void) | undefined
  readonly onManageChannels: () => void
  readonly onClose: () => void
}

export function ModalityModelPicker({
  anchor,
  title,
  execution,
  scopeItems,
  video,
  model3d,
  generation,
  selectedChannelId,
  selectedModelId,
  channels,
  busy = false,
  refreshing = false,
  onSelectAuto,
  onSelectOff,
  onSelectModel,
  onRefreshCatalog,
  onManageChannels,
  onClose,
}: ModalityModelPickerProps) {
  const uiText = useAuxiliaryText()
  const [vendor, setVendor] = useState<string | null>(null)
  const [customModelDraft, setCustomModelDraft] = useState('')
  const [position, setPosition] = useState<{
    right: number
    bottom?: number
    top?: number
    maxHeight: number
  }>({ right: 8, top: 48, maxHeight: 320 })

  const rootRef = useRef<HTMLDivElement>(null)
  const previousVendor = useRef<string | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useNativeSurfaceOverlay(true, () => [rootRef.current])

  const hasDefaultModelHint = !generation && channels.some((item) => Boolean(item.defaultModelLabel))
  const menuWidthPx = hasDefaultModelHint ? 348 : 272

  useLayoutEffect(() => {
    if (vendor === previousVendor.current) return
    const buttons = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])
    const previous = previousVendor.current
    previousVendor.current = vendor
    const focus = vendor ? buttons[0] : buttons.find(button => button.dataset.vendorId === previous)
    focus?.focus({ preventScroll: true })
  }, [vendor])

  useLayoutEffect(() => {
    const place = () => {
      if (!anchor.isConnected) {
        closeRef.current()
        return
      }
      const rect = anchor.getBoundingClientRect()
      const above = rect.top - 14
      const below = window.innerHeight - rect.bottom - 14
      const upwards = below < 260 && above > below
      setPosition({
        right: Math.max(8, Math.min(window.innerWidth - (menuWidthPx + 8), window.innerWidth - rect.right)),
        ...(upwards
          ? { bottom: Math.max(8, window.innerHeight - rect.top + 6) }
          : { top: Math.max(8, rect.bottom + 6) }),
        maxHeight: Math.max(1, (upwards ? above : below) - 54),
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [anchor, menuWidthPx])

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (
        event.target instanceof Node
        && !rootRef.current?.contains(event.target)
        && !anchor.contains(event.target)
      ) {
        closeRef.current()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || rootRef.current?.querySelector('input:focus') && event.key !== 'Escape') return
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (vendor) {
          setVendor(null)
          setCustomModelDraft('')
          return
        }
        closeRef.current()
        anchor.focus()
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)
        && (document.activeElement === anchor || rootRef.current?.contains(document.activeElement))) {
        const buttons = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? [])
        if (!buttons.length) return
        event.preventDefault()
        const index = buttons.findIndex(button => button === document.activeElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : event.key === 'ArrowUp' ? index <= 0 ? buttons.length - 1 : index - 1 : (index + 1) % buttons.length
        buttons[next]?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [anchor, vendor])

  const activeChannel = vendor ? channels.find((item) => item.channelId === vendor) ?? null : null
  const activeSelection = execution !== 'off' && activeChannel?.channelId === selectedChannelId

  const describeVendorTag = (channel: ModalityPickerChannelOption): string => {
    if (channel.manualVideo) return uiText('手动添加')
    if (!channel.ready) return uiText('未配置')
    if (channel.kind === 'plugin') return channel.isLocal ? uiText('本地插件') : uiText('插件')
    if (channel.isLocal) return uiText('本地')
    return channel.isRelay ? uiText('兼容') : 'API'
  }

  const vendorTag = (channel: ModalityPickerChannelOption) =>
    execution === 'auto' && selectedChannelId === channel.channelId ? uiText('自动匹配') : describeVendorTag(channel)
  const unsupportedVideo = video && activeChannel && customModelDraft.trim()
    && !supportsVideoModelForChannel(activeChannel.channelId, customModelDraft)
    ? uiText('模型不适用于此渠道') : undefined
  const canSubmitCustom = !busy && !!customModelDraft.trim() && !unsupportedVideo

  const groupedChannelModels = useMemo(() => {
    if (!activeChannel) return null
    const items = [...activeChannel.models]
    // A governed directory can omit a working default. Show its route without making it a manual option.
    const automatic = execution === 'auto'
    if (
      activeSelection
      && !model3d && !activeChannel.directoryOnly
      && selectedModelId
      && (!video || supportsVideoModelForChannel(activeChannel.channelId, selectedModelId))
      && !items.some((item) => item.id.toLowerCase() === selectedModelId.toLowerCase())
    ) {
      items.unshift({
        id: selectedModelId,
        label: automatic ? activeChannel.defaultModelLabel ?? selectedModelId : `${selectedModelId} (${uiText('自定义')})`,
      })
    }
    const groups = groupModalityModelsByFamily(items)
    return {
      groups,
      showHeaders: shouldDisplayModalityFamilyGroups(groups),
    }
  }, [activeChannel, activeSelection, execution, selectedModelId, uiText, video, model3d])

  const formatModalityGroupLabel = (
    group: Pick<ModelCatalogGroup<ModalityPickerModelItem>, 'kind' | 'familyName'>,
  ): string => {
    if (group.kind === 'family' && group.familyName) return group.familyName
    if (group.kind === 'aliases') return uiText('动态别名')
    if (group.kind === 'specialized') return uiText('专项与预览')
    return uiText('其他模型')
  }

  const handleSubmitCustomModel = (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmitCustom || !activeChannel) return
    const trimmed = customModelDraft.trim()
    onSelectModel({
      providerFamily: activeChannel.providerFamily,
      channelId: activeChannel.channelId,
      modelId: trimmed,
    })
    onClose()
  }

  return createPortal(
    <div ref={rootRef} data-configured-model-picker data-modality-model-picker>
      <ModelMenuTemplate
        values={{
          width: `min(${menuWidthPx}px, calc(100vw - 16px))`,
          chipRight: position.right,
          chipBottom: position.bottom,
          chipTop: position.top,
          maxHeight: position.maxHeight,
          mdDrilled: true,
          mdTitle: activeChannel ? activeChannel.displayName : title,
          mdTag: activeChannel ? vendorTag(activeChannel) : '',
          mdBack: () => {
            if (vendor) {
              setVendor(null)
              setCustomModelDraft('')
            } else {
              onClose()
            }
          },
          mdShowVendors: !activeChannel && channels.length > 0,
          mdVendors: !activeChannel
            ? channels.map((channel) => {
                const sample = channel.models[0]
                const isChannelActive =
                  execution !== 'off'
                  && selectedChannelId === channel.channelId
                const defaultHint = hasDefaultModelHint && channel.defaultModelLabel
                  ? `(${uiText('默认')} ${channel.defaultModelLabel})`
                  : undefined
                return {
                  id: channel.channelId,
                  hasIco: true,
                  mid: `${channel.channelId} ${channel.displayName}`,
                  model: sample?.id,
                  name: defaultHint ? (
                    <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 4, minWidth: 0, maxWidth: '100%' }}>
                      <span style={{ flex: 'none' }}>{channel.displayName}</span>
                      <span
                        style={{
                          fontSize: 11,
                          color: 'var(--text-tertiary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {defaultHint}
                      </span>
                    </span>
                  ) : channel.displayName,
                  title: defaultHint ? `${channel.displayName} ${defaultHint}` : channel.displayName,
                  tag: vendorTag(channel),
                  has: isChannelActive,
                  click: () => {
                    setVendor(channel.channelId)
                    setCustomModelDraft('')
                  },
                }
              })
            : undefined,
          mdShowItems: true,
          mdItems: activeChannel && groupedChannelModels
            ? groupedChannelModels.groups.flatMap((group) => {
                const groupHeader = groupedChannelModels.showHeaders
                  ? formatModalityGroupLabel(group)
                  : undefined
                return group.models.map((model, index) => {
                  const isModelActive = activeSelection && selectedModelId?.toLowerCase() === model.id.toLowerCase()
                  const previewOnly = execution === 'auto' && isModelActive && !activeChannel.models.includes(model)
                  const displayLabel = model.label === model.id
                    ? model.id
                    : `${model.label} (${model.id})`
                  return {
                    ...(groupHeader && index === 0 ? { groupHeader } : {}),
                    name: displayLabel,
                    title: model.note ? uiText(model.note) : model.id,
                    on: isModelActive,
                    disabled: busy || previewOnly,
                    click: () => {
                      if (busy || previewOnly) return
                      onSelectModel({
                        providerFamily: activeChannel.providerFamily,
                        channelId: activeChannel.channelId,
                        modelId: model.id,
                      })
                      onClose()
                    },
                  }
                })
              })
            : [
                ...(scopeItems ?? []).map(item => ({
                  name: item.name,
                  on: item.on,
                  disabled: busy,
                  click: () => { if (busy) return; item.click(); onClose() },
                })),
                {
                  name: generation || video || model3d ? uiText('自动匹配') : uiText('自动跟随会话渠道'),
                  on: execution === 'auto' && !scopeItems?.some(item => item.on),
                  disabled: busy,
                  click: () => {
                    if (busy) return
                    onSelectAuto()
                    onClose()
                  },
                },
                {
                  name: uiText('已关闭'),
                  on: execution === 'off' && !scopeItems?.some(item => item.on),
                  disabled: busy,
                  click: () => {
                    if (busy) return
                    onSelectOff()
                    onClose()
                  },
                },
              ],
        }}
        slots={{
          FileIcon: (props) =>
            props.kind === 'provider' || props.kind === 'model' ? (
              <ProviderIcon
                provider={typeof props.pid === 'string' ? props.pid : undefined}
                model={typeof props.model === 'string' ? props.model : undefined}
                variant="color"
                size={typeof props.size === 'number' ? props.size : Number(props.size) || 12}
              />
            ) : null,
          Content: activeChannel ? (
            <div style={{ borderTop: '1px solid var(--border-subtle)', marginTop: 4, paddingTop: 5 }}>
              {!generation && execution === 'auto' && !activeSelection && activeChannel.defaultModelLabel && !activeChannel.models.length && (
                <p style={{ margin: '0 9px 6px', fontSize: 11, color: 'var(--text-tertiary)' }}>
                  {uiText('默认')} · {activeChannel.defaultModelLabel}
                  {activeChannel.automaticAllowed === false && ` · ${uiText('自动匹配')}${uiText('不可用')}`}
                </p>
              )}
              {!activeChannel.ready && !activeChannel.manualVideo && !!activeChannel.statusHint && (
                <p style={{ margin: 0, padding: '3px 9px 6px', fontSize: 11, lineHeight: 1.45, color: 'var(--text-tertiary)' }}>
                  {activeChannel.statusHint}
                </p>
              )}
              {!model3d && !activeChannel.directoryOnly && <form
                onSubmit={handleSubmitCustomModel}
                style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '3px 6px 4px' }}
              >
                <input
                  type="text"
                  value={customModelDraft}
                  onChange={(event) => setCustomModelDraft(event.currentTarget.value)}
                  placeholder={activeChannel.channelId === 'volcengine' ? uiText('模型 ID 或 Endpoint ID') : uiText('输入自定义模型 ID…')}
                  aria-label={activeChannel.channelId === 'volcengine' ? uiText('模型 ID 或 Endpoint ID') : uiText('自定义模型 ID')}
                  aria-invalid={unsupportedVideo ? true : undefined}
                  aria-description={unsupportedVideo}
                  data-hbs-tooltip={unsupportedVideo}
                  disabled={busy}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: 26,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-2)',
                    color: 'var(--text-primary)',
                    fontSize: 11.5,
                    outline: 'none',
                  }}
                />
                <button
                  type="submit"
                  disabled={!canSubmitCustom}
                  style={{
                    flex: 'none',
                    height: 26,
                    padding: '0 9px',
                    borderRadius: 6,
                    border: '1px solid var(--border-subtle)',
                    background: canSubmitCustom ? 'var(--surface-2)' : 'transparent',
                    color: canSubmitCustom ? 'var(--text-primary)' : 'var(--text-faint)',
                    fontSize: 11.5,
                    cursor: canSubmitCustom ? 'pointer' : 'default',
                  }}
                >
                  {uiText('使用')}
                </button>
              </form>}
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onManageChannels()
                }}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: '6px 9px',
                  borderRadius: 6,
                  fontSize: 11.5,
                  color: 'var(--accent)',
                  cursor: 'pointer',
                }}
              >
                {uiText('去「模型与渠道」›')}
              </button>
            </div>
          ) : (
            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                marginTop: 4,
                paddingTop: 3,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 4,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onManageChannels()
                }}
                style={{
                  padding: '6px 9px',
                  borderRadius: 6,
                  fontSize: 11.5,
                  color: 'var(--accent)',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                {uiText('管理模型与渠道')} ›
              </button>
              {onRefreshCatalog && (
                <button
                  type="button"
                  disabled={refreshing}
                  aria-label={uiText('刷新模型目录')}
                  data-hbs-tooltip={uiText('重新扫描已接入渠道的可用模型')}
                  onClick={() => onRefreshCatalog()}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '5px 8px',
                    borderRadius: 6,
                    fontSize: 11,
                    color: 'var(--text-tertiary)',
                    cursor: refreshing ? 'default' : 'pointer',
                    opacity: refreshing ? 0.55 : 1,
                  }}
                >
                  <RefreshCw size={11} aria-hidden="true" />
                  <span>{uiText(refreshing ? '刷新中…' : '刷新')}</span>
                </button>
              )}
            </div>
          ),
        }}
      />
    </div>,
    document.body,
  )
}
