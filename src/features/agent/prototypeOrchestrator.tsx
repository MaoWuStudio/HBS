// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActionMenu } from '@/components/ui/ActionMenu'
import { Check, ChevronDown } from 'lucide-react'
import type { OrchestratorModelSlot } from '@shared/agents/orchestratorSettings'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { PrototypeFormBlockInput } from '@/features/configuration/prototypeFormModel'
import type { ModelOption } from '@/store'
import { ModelSpeedButton } from '@/features/chat/models/ModelSpeedButton'
import {
  cycleModelSpeedTier,
  resolveEffectiveModelSpeedTier,
  resolveModelSpeedCapability,
  type ModelSpeedTier,
} from '@/features/chat/models/modelSpeedTier'
import {
  useGlobalOrchestratorSettings,
  useResolvedGlobalOrchestratorSlots,
} from '@/features/chat/models/useOrchestratorState'
import {
  describeOrchestratorModelReasoning,
  formatOrchestratorModelLabel,
  type OrchestratorReasoningChoice,
} from '@/features/chat/models/orchestratorModelCatalog'
import './prototypeOrchestrator.css'

type OrchestratorPaneKind = 'orchestrator' | 'executor'

interface OpenTierMenuState {
  readonly kind: OrchestratorPaneKind
  readonly modelId: string
  readonly anchor: HTMLButtonElement
}

interface OrchestratorTierMenuProps {
  readonly anchor: HTMLButtonElement
  readonly choices: readonly OrchestratorReasoningChoice[]
  readonly activeTier: string
  readonly onSelect: (tier: OrchestratorReasoningChoice['tier']) => void
  readonly onClose: () => void
}

function OrchestratorTierMenu({
  anchor,
  choices,
  activeTier,
  onSelect,
  onClose,
}: OrchestratorTierMenuProps) {
  const uiText = usePrototypeText()
  return <ActionMenu anchor={anchor} align="end" name={uiText('推理强度')} screenLabel="推理强度" onDismiss={onClose}
    items={choices.map(choice => ({
      label: choice.label, checked: choice.tier === activeTier, selection: 'single',
      click: () => onSelect(choice.tier),
    }))} />
}

interface OrchestratorPaneProps {
  readonly kind: OrchestratorPaneKind
  readonly title: string
  readonly description: string
  readonly models: readonly ModelOption[]
  readonly activeSlot: OrchestratorModelSlot | null | undefined
  readonly draftSpeedByModel: Readonly<Record<string, ModelSpeedTier>>
  readonly active: boolean
  readonly openTierMenu: OpenTierMenuState | null
  readonly onSelectSlot: (slot: OrchestratorModelSlot) => void
  readonly onCycleSpeed: (
    model: ModelOption,
    nextSpeed: ModelSpeedTier,
    effectiveThinkingTier: OrchestratorModelSlot['thinkingTier'],
  ) => void
  readonly onToggleTierMenu: (modelId: string, anchor: HTMLButtonElement) => void
}

function OrchestratorPane({
  kind,
  title,
  description,
  models,
  activeSlot,
  draftSpeedByModel,
  active,
  openTierMenu,
  onSelectSlot,
  onCycleSpeed,
  onToggleTierMenu,
}: OrchestratorPaneProps) {
  const uiText = usePrototypeText()
  const listRef = useRef<HTMLDivElement>(null)
  const hasScrolledRef = useRef(false)

  useEffect(() => {
    if (!active) {
      hasScrolledRef.current = false
      return
    }
    if (hasScrolledRef.current || models.length === 0) return
    const selectedOption = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (selectedOption && typeof selectedOption.scrollIntoView === 'function') {
      selectedOption.scrollIntoView({ block: 'nearest' })
    }
    hasScrolledRef.current = true
  }, [active, models.length])

  return (
    <section className="hbs-orchestrator__pane" aria-label={title}>
      <div className="hbs-orchestrator__pane-head">
        <div className="hbs-orchestrator__pane-title">{title}</div>
        <div className="hbs-orchestrator__pane-desc">{description}</div>
      </div>
      <div
        ref={listRef}
        role="listbox"
        aria-label={title}
        data-orchestrator-slot={kind}
        className="hbs-orchestrator__list"
      >
        {models.length === 0 ? (
          <div className="hbs-orchestrator__empty">
            <span>{uiText('还没有可选模型')}</span>
            <a href="#/agent?section=exec" className="hbs-orchestrator__empty-link">
              {uiText('管理模型与渠道')} ›
            </a>
          </div>
        ) : (
          models.map((model) => {
            const isSelected = activeSlot?.provider === model.providerId && activeSlot?.model === model.modelId
            const displayLabel = formatOrchestratorModelLabel(model, models)
            const channelLabel = model.channelName || model.provider
            const reasoning = describeOrchestratorModelReasoning(
              model,
              {
                provider: model.providerId!,
                model: model.modelId,
                thinkingTier: isSelected ? activeSlot?.thinkingTier : 'default',
              },
              uiText,
            )
            const hasTierChoices = reasoning.tierChoices.length > 0
            const speedCapability = resolveModelSpeedCapability(model.modelId, model.serviceTierRoute)
            const effectiveSpeedTier = resolveEffectiveModelSpeedTier(
              isSelected ? (activeSlot?.speedTier ?? draftSpeedByModel[model.id]) : draftSpeedByModel[model.id],
              speedCapability,
            )
            const isTierMenuOpen = openTierMenu?.kind === kind && openTierMenu.modelId === model.id

            return (
              <div
                key={model.id}
                className="hbs-orchestrator__row"
                data-selected={isSelected ? 'true' : undefined}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-orchestrator-model-option={model.id}
                  className="hbs-orchestrator__option"
                  title={channelLabel && channelLabel !== model.name ? `${model.name} · ${channelLabel}` : model.name}
                  onClick={() => {
                    onSelectSlot({
                      provider: model.providerId!,
                      model: model.modelId,
                      ...(hasTierChoices ? { thinkingTier: reasoning.effectiveTier } : {}),
                      ...(speedCapability.supported ? { speedTier: effectiveSpeedTier } : {}),
                    })
                  }}
                >
                  <ProviderIcon
                    provider={model.providerId ?? model.provider}
                    model={model.modelId}
                    variant="color"
                    size={16}
                  />
                  <span className="hbs-orchestrator__option-text">
                    <span className="hbs-orchestrator__option-name">{model.name}</span>
                    {channelLabel && (
                      <span className="hbs-orchestrator__option-channel">{channelLabel}</span>
                    )}
                  </span>
                </button>
                {speedCapability.supported && (
                  <span
                    data-orchestrator-speed-trigger={model.id}
                    style={{ flex: 'none', display: 'inline-flex', alignItems: 'center' }}
                  >
                    <ModelSpeedButton
                      tier={effectiveSpeedTier}
                      capability={speedCapability}
                      onCycle={() => {
                        const nextSpeed = cycleModelSpeedTier(effectiveSpeedTier, speedCapability)
                        onCycleSpeed(model, nextSpeed, hasTierChoices ? reasoning.effectiveTier : undefined)
                      }}
                    />
                  </span>
                )}
                {hasTierChoices && (
                  <button
                    type="button"
                    data-orchestrator-tier-trigger={model.id}
                    aria-label={`${displayLabel} ${uiText('推理强度')}`}
                    aria-haspopup="menu"
                    aria-expanded={isTierMenuOpen}
                    className="hbs-orchestrator__tier-btn"
                    onClick={(event) => {
                      event.stopPropagation()
                      onToggleTierMenu(model.id, event.currentTarget)
                    }}
                  >
                    <span>{reasoning.tierLabel}</span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </button>
                )}
                <span className="hbs-orchestrator__check" aria-hidden="true">
                  {isSelected && <Check size={14} />}
                </span>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

export function usePrototypeOrchestrator(active: boolean) {
  const uiText = usePrototypeText()
  const { settings, saving, error, update } = useGlobalOrchestratorSettings(active)
  const {
    selectableModels,
    resolvedOrchestratorSlot,
    resolvedExecutorSlot,
  } = useResolvedGlobalOrchestratorSlots(settings)
  const [openTierMenu, setOpenTierMenu] = useState<OpenTierMenuState | null>(null)
  const [draftSpeedByPane, setDraftSpeedByPane] = useSectionDraft<
    Readonly<Record<OrchestratorPaneKind, Readonly<Record<string, ModelSpeedTier>>>>
  >('draftSpeedByPane', {
    orchestrator: {},
    executor: {},
  })

  useEffect(() => {
    if (!active) setOpenTierMenu(null)
  }, [active])

  const closeTierMenu = useCallback(() => setOpenTierMenu(null), [])

  const toggleTierMenu = useCallback((
    kind: OrchestratorPaneKind,
    modelId: string,
    anchor: HTMLButtonElement,
  ) => {
    setOpenTierMenu((current) => (
      current?.kind === kind && current.modelId === modelId
        ? null
        : { kind, modelId, anchor }
    ))
  }, [])

  const handleSelectSlot = useCallback((kind: OrchestratorPaneKind, next: OrchestratorModelSlot) => {
    setOpenTierMenu(null)
    void update(
      kind === 'orchestrator'
        ? { orchestratorModel: next }
        : { executorModel: next },
    )
  }, [update])

  const handleCycleSpeed = useCallback((
    kind: OrchestratorPaneKind,
    model: ModelOption,
    nextSpeed: ModelSpeedTier,
    effectiveThinkingTier: OrchestratorModelSlot['thinkingTier'],
  ) => {
    setDraftSpeedByPane((current) => ({
      ...current,
      [kind]: {
        ...current[kind],
        [model.id]: nextSpeed,
      },
    }))
    handleSelectSlot(kind, {
      provider: model.providerId!,
      model: model.modelId,
      ...(effectiveThinkingTier !== undefined ? { thinkingTier: effectiveThinkingTier } : {}),
      speedTier: nextSpeed,
    })
  }, [handleSelectSlot])

  const activeTierModel = openTierMenu
    ? selectableModels.find((model) => model.id === openTierMenu.modelId)
    : undefined
  const activeTierPaneSlot = openTierMenu?.kind === 'orchestrator'
    ? resolvedOrchestratorSlot
    : resolvedExecutorSlot
  const activeTierIsSelected = Boolean(
    activeTierModel
    && activeTierPaneSlot?.provider === activeTierModel.providerId
    && activeTierPaneSlot?.model === activeTierModel.modelId,
  )
  const activeTierReasoning = activeTierModel
    ? describeOrchestratorModelReasoning(
        activeTierModel,
        {
          provider: activeTierModel.providerId!,
          model: activeTierModel.modelId,
          thinkingTier: activeTierIsSelected ? activeTierPaneSlot?.thinkingTier : 'default',
        },
        uiText,
      )
    : null
  const activeTierSpeedCapability = activeTierModel
    ? resolveModelSpeedCapability(activeTierModel.modelId, activeTierModel.serviceTierRoute)
    : null
  const activeTierSpeedTier = openTierMenu && activeTierModel && activeTierSpeedCapability?.supported
    ? resolveEffectiveModelSpeedTier(
        activeTierIsSelected
          ? (activeTierPaneSlot?.speedTier ?? draftSpeedByPane[openTierMenu.kind][activeTierModel.id])
          : draftSpeedByPane[openTierMenu.kind][activeTierModel.id],
        activeTierSpeedCapability,
      )
    : undefined

  const blocks: PrototypeFormBlockInput[] = [
    {
      content: (
        <div data-hbs-orchestrator-settings="true" className="hbs-orchestrator">
          <div className="hbs-orchestrator__header">
            <h2 className="hbs-orchestrator__title">{uiText('双模协作设置')}</h2>
            <p className="hbs-orchestrator__subtitle">
              {uiText('选择双模协作使用的模型。以更强推理能力的规划模型配合更快、更经济的执行模型，用更少的 Token 获得高质量结果。')}
            </p>
          </div>

          <div className="hbs-orchestrator__split" data-hbs-orchestrator-split="true">
            <OrchestratorPane
              kind="orchestrator"
              title={uiText('规划模型')}
              description={uiText('负责规划工作、做出设计决策并审查结果。建议选择顶级模型。')}
              models={selectableModels}
              activeSlot={resolvedOrchestratorSlot}
              draftSpeedByModel={draftSpeedByPane.orchestrator}
              active={active}
              openTierMenu={openTierMenu}
              onSelectSlot={(slot) => handleSelectSlot('orchestrator', slot)}
              onCycleSpeed={(model, nextSpeed, thinkingTier) => handleCycleSpeed('orchestrator', model, nextSpeed, thinkingTier)}
              onToggleTierMenu={(modelId, anchor) => toggleTierMenu('orchestrator', modelId, anchor)}
            />
            <OrchestratorPane
              kind="executor"
              title={uiText('执行模型')}
              description={uiText('负责执行计划：搜索、编辑、构建与测试。建议选择更快、更经济的模型。')}
              models={selectableModels}
              activeSlot={resolvedExecutorSlot}
              draftSpeedByModel={draftSpeedByPane.executor}
              active={active}
              openTierMenu={openTierMenu}
              onSelectSlot={(slot) => handleSelectSlot('executor', slot)}
              onCycleSpeed={(model, nextSpeed, thinkingTier) => handleCycleSpeed('executor', model, nextSpeed, thinkingTier)}
              onToggleTierMenu={(modelId, anchor) => toggleTierMenu('executor', modelId, anchor)}
            />
          </div>

          {active
            && openTierMenu
            && activeTierModel
            && activeTierReasoning
            && activeTierReasoning.tierChoices.length > 0 && (
              <OrchestratorTierMenu
                anchor={openTierMenu.anchor}
                choices={activeTierReasoning.tierChoices}
                activeTier={activeTierReasoning.effectiveTier}
                onSelect={(tier) => {
                  handleSelectSlot(openTierMenu.kind, {
                    provider: activeTierModel.providerId!,
                    model: activeTierModel.modelId,
                    thinkingTier: tier,
                    ...(activeTierSpeedTier !== undefined ? { speedTier: activeTierSpeedTier } : {}),
                  })
                }}
                onClose={closeTierMenu}
              />
            )}
        </div>
      ),
    },
  ]

  if (saving) blocks.push({ isCaption: true, caption: uiText('正在保存…') })
  if (error) blocks.push({ isCaption: true, caption: error })

  return { blocks, values: { formBodyMax: 'clamp(760px, 60% + 200px, 1120px)' } }
}
