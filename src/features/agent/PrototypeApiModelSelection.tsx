// SPDX-License-Identifier: MPL-2.0
import { catalogProduct, referenceOnly } from '@shared/providers/catalogSelection'
import { classifyModalityModelCapabilities, supportsLiveModelForChannel } from '@shared/contracts/modalityRouting'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { SearchField } from '@/components/ui/SearchField'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Settings2 } from 'lucide-react'
import { isExplicitModelProtocol, type ExplicitModelProtocol } from '@shared/providers/openaiProtocol'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { resolveAllowlistedModelViews, type SettingsModelView } from '@/features/configuration/components/modelFilterUtils'
import { directoryCapabilities, type ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { isRetiringModel, type ProviderCatalogModel, type ProviderModelCatalogSnapshot } from '@shared/providers/providerModelCatalog'
import { ModelDirectoryPreferences, ModelIdentifier, type DirectoryLabel, type ModelOutputSettings } from './ModelDirectoryPreferences'
import { ModelInclusionRules } from './ModelInclusionRules'
import { ChannelInfoTooltip } from './ChannelInfoTooltip'
import {
  formatCatalogContextWindow,
  formatCatalogModelDisplayName,
  groupCatalogModelsByFamily,
  shouldDisplayFamilyGroups,
  type ModelCatalogGroup,
} from './modelCatalogGrouping'
import './PrototypeApiModelSelection.css'

interface CatalogModel extends SettingsModelView, Pick<ProviderCatalogModel,
  'declaredOperations' | 'productLine' | 'catalogHints' |
  'retainedBy' | 'incompleteScope' | 'catalogSource' | 'origins' | 'capabilities' | 'aliases' | 'availability' | 'lifecycle' | 'shutdownDate' | 'reasoningCapability'> {
  contextWindow?: number
  advertisedContextWindow?: number
  maxOutputTokens?: number
  releaseDate?: string
  modelVersion?: string
}

interface CatalogRow extends CatalogModel {
  known: boolean
  displayName: string
}

export interface ModelProtocolRoutingControl {
  allowedProtocols: readonly ExplicitModelProtocol[]
  overrides: Readonly<Record<string, ExplicitModelProtocol>>
  resolveDefaultProtocol: (modelId: string) => ExplicitModelProtocol
  onChange: (modelId: string, protocol: ExplicitModelProtocol | null) => void
}

// Pagination only affects mounting. Searches, counts and edits always refer to the full result.
const pageSize = 100
const states = ['available', 'inactive', 'visible', 'hidden', 'manualOnly', 'favorites', 'new', 'stale', 'removed', 'aliases', 'versions'] as const
const origins = ['metadata', 'reference', 'inferred', 'declaration', 'manual', 'observation'] as const

/** Keep only the catalog view in the active dialog while its other tabs are mounted. */
export function useChannelCatalogView() {
  const [query, setQuery] = useState('')
  const [selectedOnly, setSelectedOnly] = useState(false)
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [usage, setUsage] = useState('')
  const [source, setSource] = useState('')
  const [state, setState] = useState('')
  const [adjusting, setAdjusting] = useState('')
  const [page, setPage] = useState(0)
  const position = useRef<{ view: string; offset: number }>(null)
  useLayoutEffect(() => { setPage(0) }, [query, usage, source, state, selectedOnly])
  return { query, setQuery, selectedOnly, setSelectedOnly, expandedOverrides, setExpandedOverrides, usage, setUsage,
    source, setSource, state, setState, adjusting, setAdjusting, page, setPage, position }
}

/** The allowlist controls eligibility. Visibility, routing and output preferences never rewrite it. */
export function PrototypeApiModelSelection({
  models, explicit, enabled, changes, openRouting, modelProtocolRouting, onChange, onInspect, inspectDisabled, onVideoRoute, onModel3dRoute, liveAccess,
  policy, onPolicyChange, projectDefaultIds, onUseDefaults, hasRecommendations, newModelIds, output, view,
}: {
  view: ReturnType<typeof useChannelCatalogView>
  changes?: ProviderModelCatalogSnapshot['changes']
  openRouting?: () => void
  policy: ProviderModelPolicy
  onPolicyChange: (policy: ProviderModelPolicy) => void
  projectDefaultIds: (rules: ProviderModelPolicy['autoInclude'], reset?: boolean) => string[]
  onUseDefaults: (rules: ProviderModelPolicy['autoInclude'], resetList: boolean) => void
  hasRecommendations: boolean
  newModelIds?: readonly string[]
  output: ModelOutputSettings
  models: CatalogModel[]
  explicit: boolean
  enabled: readonly string[]
  modelProtocolRouting?: ModelProtocolRoutingControl
  onInspect?: (id: string) => void
  liveAccess?: { custom: boolean; open: (model: string) => void }
  onVideoRoute?: (id: string) => void
  onModel3dRoute?: (id: string) => void
  inspectDisabled?: boolean
  onChange: (ids: string[], freeze?: boolean) => void
}) {
  const { t, locale } = useI18n()
  const uiText = usePrototypeText()
  const { query, setQuery, selectedOnly, setSelectedOnly, expandedOverrides, setExpandedOverrides, usage, setUsage,
    source, setSource, state, setState, adjusting, setAdjusting, page, setPage, position } = view
  const label = (key: DirectoryLabel) => t(`prototype.directory.${key}`)
  const selected = useMemo(() => new Set(enabled), [enabled])
  const hidden = useMemo(() => new Set(policy.hidden), [policy.hidden])
  const visibleInMenu = useMemo(() => new Set(enabled.filter(id => !hidden.has(id))), [enabled, hidden])
  const shownCount = visibleInMenu.size
  const defaultChanged = changes?.previousDefault !== changes?.defaultModel
  const changed = changes && (changes.added.length || changes.removed.length || defaultChanged)
  const replacements = useMemo(() => {
    const result = new Map<string, string[]>()
    if (!models.some(row => row.retainedBy?.length)) return result
    for (const row of models) {
      if (!selected.has(row.id) || row.retainedBy?.length || row.incompleteScope || referenceOnly(row)
        || row.availability === 'removed' || isRetiringModel(row) || policy.selection?.pinned?.includes(row.id)) continue
      const product = catalogProduct(output.provider, row)
      if (!product.preview && product.variantKind === 'general') {
        const group = result.get(product.branchId) ?? []
        group.push(row.id)
        result.set(product.branchId, group)
      }
    }
    return result
  }, [models, selected, output.provider, policy.selection])

  const rows = useMemo<CatalogRow[]>(() => {
    const known = [...new Map(models.map((model) => [model.id, model])).values()]
    const ids = new Set(known.map((model) => model.id))
    // Keep manual entries editable even after they disappear from the remote catalog.
    const retainedIds = new Set([...enabled, ...policy.selection?.excluded ?? [], ...policy.hidden ?? [], ...policy.manualOnly ?? [], ...policy.favorites ?? [],
      ...Object.keys(policy.maxTokensByModel ?? {}), ...Object.keys(modelProtocolRouting?.overrides ?? {})])
    const retained = resolveAllowlistedModelViews([...retainedIds], known)
      .filter((model) => !ids.has(model.id))
      .map((model) => ({
        ...model,
        contextWindow: undefined,
        advertisedContextWindow: undefined,
        maxOutputTokens: undefined,
        releaseDate: undefined,
        modelVersion: undefined,
        known: false,
      }))
    return [...known.map((model) => ({ ...model, known: model.availability !== 'removed' })), ...retained].map((model) => ({
      ...model,
      displayName: formatCatalogModelDisplayName(model.id, model.label),
    }))
  }, [enabled, models, policy, modelProtocolRouting?.overrides])

  const groupLabel = (group: Pick<ModelCatalogGroup<CatalogRow>, 'kind' | 'familyName'>): string => {
    if (group.kind === 'family' && group.familyName) {
      return uiText('{{family}} 模型家族', { family: group.familyName })
    }
    if (group.kind === 'aliases') return uiText('动态别名')
    if (group.kind === 'specialized') return uiText('专项与预览')
    return uiText('其他模型')
  }

  const allGroups = useMemo(() => groupCatalogModelsByFamily(rows), [rows])
  const useGroups = useMemo(() => shouldDisplayFamilyGroups(allGroups), [allGroups])
  const groupTitleByModelId = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of allGroups) {
      const title = groupLabel(group)
      for (const model of group.models) map.set(model.id, title)
    }
    return map
  }, [allGroups, uiText])

  const normalizedQuery = query.trim().toLowerCase()
  const searching = Boolean(normalizedQuery || state || usage || source)
  const hasRetiring = rows.some(isRetiringModel)
  const visibleGroups = useMemo(() => {
    if (!selectedOnly && !searching && !rows.some(row => isRetiringModel(row) || row.availability === 'removed')) return allGroups
    const aliases = new Set(allGroups.flatMap(group => group.kind === 'aliases' ? group.models.map(row => row.id) : []))
    const fresh = new Set(newModelIds)
    const favorites = new Set(policy.favorites)
    const manualOnly = new Set(policy.manualOnly)
    const filtered = rows.filter((model) => {
      if (selectedOnly && !visibleInMenu.has(model.id)) return false
      // Users can opt in before shutdown and remove previously saved IDs afterwards.
      if (!selected.has(model.id) && (model.availability === 'removed'
        || (isRetiringModel(model) && !normalizedQuery && state !== 'retiring'))) return false
      if (usage && !model.capabilities?.some(value => value === usage)) return false
      if (source && !(model.origins?.some(origin => origin.evidence === source) || (!model.known && source === 'manual'))) return false
      switch (state) {
        case 'available': if (!selected.has(model.id)) return false; break
        case 'inactive': if (selected.has(model.id)) return false; break
        case 'visible': if (!visibleInMenu.has(model.id)) return false; break
        case 'hidden': if (!hidden.has(model.id)) return false; break
        case 'favorites': if (!favorites.has(model.id)) return false; break
        case 'manualOnly': if (!manualOnly.has(model.id)) return false; break
        case 'new': if (!fresh.has(model.id)) return false; break
        case 'retiring': if (!isRetiringModel(model) || !model.known) return false; break
        case 'removed': if (model.known) return false; break
        case 'stale': if (model.availability !== 'stale' && !model.origins?.some(origin => origin.status === 'stale')) return false; break
        case 'aliases': if (!model.aliases?.length && !aliases.has(model.id)) return false; break
        case 'versions': if (!model.modelVersion && !model.releaseDate) return false; break
      }
      if (!normalizedQuery) return true
      const groupTitle = groupTitleByModelId.get(model.id) ?? ''
      const haystack = `${model.displayName} ${model.label} ${model.id} ${model.description} ${model.vendor} ${groupTitle} ${model.modelVersion ?? ''} ${model.releaseDate ?? ''} ${model.aliases?.join(' ') ?? ''}`.toLowerCase()
      return haystack.includes(normalizedQuery)
    })
    const included = new Set(filtered.map(row => row.id))
    return allGroups.flatMap(group => {
      const models = group.models.filter(row => included.has(row.id))
      return models.length ? [{ ...group, models }] : []
    })
  }, [allGroups, groupTitleByModelId, hidden, newModelIds, normalizedQuery, policy, rows, searching, selected, selectedOnly, source, state, usage, visibleInMenu])

  const visible = useMemo(() => visibleGroups.flatMap((group) => group.models), [visibleGroups])
  const visibleIds = useMemo(() => new Set(visible.map((model) => model.id)), [visible])

  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize))
  const currentPage = Math.min(pageCount - 1, page)
  const pageRows = visible.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  const pageIds = new Set(pageRows.map(item => item.id))
  const matchingEnabled = visible.filter(model => selected.has(model.id)).length
  const listView = JSON.stringify([currentPage, normalizedQuery, state, usage, source, selectedOnly])
  const list = useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    element.scrollTop = position.current?.view === listView ? position.current.offset : 0
    return () => { position.current = { view: listView, offset: element.scrollTop } }
  }, [listView, position])

  const apply = (ids: string[]) => onChange([...new Set(ids)])
  const only = (ids: string[]) => {
    apply(ids)
    if (ids.length) {
      setSelectedOnly(true)
      setQuery(''); setSource(''); setUsage(''); setState('')
    }
  }
  const isGroupExpanded = (group: ModelCatalogGroup<CatalogRow>): boolean => {
    return expandedOverrides[(searching || selectedOnly ? 'filtered:' : '') + group.key] ?? (searching || selectedOnly)
  }
  const toggleGroup = (group: ModelCatalogGroup<CatalogRow>) => {
    const next = !isGroupExpanded(group)
    setExpandedOverrides((prev) => ({ ...prev, [(searching || selectedOnly ? 'filtered:' : '') + group.key]: next }))
  }

  const renderRow = (model: CatalogRow, grouped: boolean) => {
    const totalContextWindow = model.advertisedContextWindow ?? model.contextWindow
    const metaTitle = model.maxOutputTokens
      ? uiText('输出上限 {{tokens}}', { tokens: model.maxOutputTokens.toLocaleString() })
      : totalContextWindow
        ? `${totalContextWindow.toLocaleString()} tokens`
        : undefined
    const explicitProtocol = modelProtocolRouting && Object.prototype.hasOwnProperty.call(modelProtocolRouting.overrides, model.id)
      ? modelProtocolRouting.overrides[model.id]
      : undefined
    const inheritedProtocol = modelProtocolRouting ? modelProtocolRouting.resolveDefaultProtocol(model.id) : undefined
    const shortProtocolLabel = (protocol: ExplicitModelProtocol) => {
      switch (protocol) {
        case 'chat_completions': return t('prototype.channel.modelProtocolShort.chat_completions')
        case 'responses': return t('prototype.channel.modelProtocolShort.responses')
        case 'anthropic_messages': return t('prototype.channel.modelProtocolShort.anthropic_messages')
        case 'google_generate_content': return t('prototype.channel.modelProtocolShort.google_generate_content')
      }
    }
    const fullProtocolLabel = (protocol: ExplicitModelProtocol) =>
      protocol === 'chat_completions'
        ? 'OpenAI Chat Completions'
        : protocol === 'responses'
          ? 'OpenAI Responses'
          : protocol === 'anthropic_messages'
            ? 'Anthropic Messages'
            : t('prototype.channel.protocolGoogleGenerateContent')
    const status = [referenceOnly(model) && label('reference'), model.incompleteScope && label('partialScope'),
      model.known && model.origins?.some(origin => origin.evidence === 'inferred') && label('inferred'),
      model.known && model.capabilities?.length === 0 && label(
        Object.values(model.declaredOperations ?? {}).includes(true) ? 'unsupportedOperation' : 'notRecognized'),
      model.retainedBy?.length && label('routes'), catalogProduct(model.vendor ?? '', model).preview && label('previewModel'),
      policy.selection?.excluded?.includes(model.id) && label('excludedModel'),
      policy.selection?.pinned?.includes(model.id) && label('pinnedModel'),
      policy.favorites?.includes(model.id) && label('favorites'), hidden.has(model.id) && label('hidden'),
      policy.manualOnly?.includes(model.id) && label('manualOnly'), newModelIds?.includes(model.id) && label('new'),
      model.availability === 'stale' && label('stale')].filter(Boolean).join(' · ')
    const adjusts = adjusting === model.id
    const canConfigureLive = liveAccess && model.availability !== 'removed' && !policy.disabled
      && (liveAccess.custom || supportsLiveModelForChannel(output.provider, model.id)
        && (model.capabilities ?? classifyModalityModelCapabilities({ id: model.id, providerHint: output.provider })).includes('live'))
    const liveLabel = locale === 'en-US' ? 'Groundcrawl' : '地爬接入'
    return <div key={model.id} className="prototype-api-models__item">
      <div className={grouped ? 'prototype-api-models__row prototype-api-models__row--grouped' : 'prototype-api-models__row'}>
      <div className="prototype-api-models__choice">
        <ModelIdentifier id={model.id} name={model.displayName} checked={selected.has(model.id)}
          onToggle={() => apply(selected.has(model.id) ? enabled.filter((id) => id !== model.id) : [...enabled, model.id])}>
          {isRetiringModel(model) && !model.shutdownDate && <span className="prototype-api-models__id">{label('retiring')}</span>}
          {model.shutdownDate && <time dateTime={model.shutdownDate}>
            {t(!model.known ? 'prototype.directory.retiredOn' : model.lifecycle === 'deprecated' ? 'prototype.directory.scheduledRetirement' : 'prototype.directory.retiresOn', { date: model.shutdownDate })}
          </time>}
        </ModelIdentifier>
        {status && <span className="prototype-api-models__flags" data-hbs-tooltip={status}>{status}</span>}
        {(!model.known || totalContextWindow || metaTitle) && <span className="prototype-api-models__meta" data-hbs-tooltip={metaTitle}>
          {!model.known ? uiText('目录外 · 保留的模型 ID') : totalContextWindow ? formatCatalogContextWindow(totalContextWindow) : metaTitle}
        </span>}
      </div>
      {!model.capabilities?.includes('model3d') && modelProtocolRouting && inheritedProtocol && modelProtocolRouting.allowedProtocols.length > 1 && <ThemedSelect
        className="prototype-api-models__protocol"
        aria-label={t('prototype.channel.modelProtocolLabel', { model: model.id })}
        data-overridden={explicitProtocol ? 'true' : undefined}
        title={explicitProtocol
          ? fullProtocolLabel(explicitProtocol)
          : t('prototype.channel.modelProtocolReset', { protocol: fullProtocolLabel(inheritedProtocol) })}
        value={explicitProtocol ?? ''}
        onChange={(event) => {
          const next = event.target.value
          modelProtocolRouting.onChange(model.id, isExplicitModelProtocol(next) ? next : null)
        }}
      >
        <option value="">{t('prototype.channel.modelProtocolInherit', { protocol: shortProtocolLabel(inheritedProtocol) })}</option>
        {modelProtocolRouting.allowedProtocols.map((protocol) => (
          <option key={protocol} value={protocol}>{shortProtocolLabel(protocol)}</option>
        ))}
      </ThemedSelect>}
      {onVideoRoute && model.capabilities?.includes('video') && visibleInMenu.has(model.id) && model.availability !== 'removed'
        && !policy.disabled && <button type="button" className="hbs-channel__link"
          aria-label={label('video') + ' · ' + model.id} disabled={inspectDisabled}
          data-hbs-tooltip={inspectDisabled ? (locale === 'en-US' ? 'Save channel changes first' : '请先保存渠道修改') : t('prototype.channel.findImageOrVoiceModels')}
          onClick={() => onVideoRoute(model.id)}>{label('video')}</button>}
      {onModel3dRoute && model.capabilities?.includes('model3d') && visibleInMenu.has(model.id) && model.availability !== 'removed'
        && !policy.disabled && <button type="button" className="hbs-channel__link"
          aria-label={label('model3d') + ' · ' + model.id} disabled={inspectDisabled}
          data-hbs-tooltip={inspectDisabled ? (locale === 'en-US' ? 'Save channel changes first' : '请先保存渠道修改') : label('model3d')}
          onClick={() => onModel3dRoute(model.id)}>{label('model3d')}</button>}
      {canConfigureLive && <button className="hbs-channel__link" type="button" aria-haspopup="dialog"
        aria-label={liveLabel + ' · ' + model.id} disabled={inspectDisabled}
        data-hbs-tooltip={inspectDisabled ? (locale === 'en-US' ? 'Save channel changes first' : '请先保存渠道修改') : undefined}
        onClick={() => liveAccess.open(model.id)}>{liveLabel}</button>}
      {onInspect && !model.capabilities?.includes('model3d') && <button className="hbs-channel__link" type="button"
        aria-label={(locale === 'en-US' ? 'Capabilities' : '模型能力') + ' · ' + model.id} disabled={inspectDisabled}
        data-hbs-tooltip={inspectDisabled ? (locale === 'en-US' ? 'Save channel changes first' : '请先保存渠道修改') : undefined}
        onClick={() => onInspect(model.id)}>{locale === 'en-US' ? 'Details' : '能力'}</button>}
      <button type="button" className="hbs-channel__icon" aria-expanded={adjusts}
        aria-label={label('adjust') + ' · ' + model.id} data-hbs-tooltip={label('adjust')}
        onClick={() => { setAdjusting(adjusts ? '' : model.id); if (!adjusts) output.loadPersonas() }}><Settings2 size={14} /></button>
      </div>
      {adjusts && <ModelDirectoryPreferences enabled={selected.has(model.id)} openRouting={openRouting}
        replacements={model.retainedBy?.length ? replacements.get(catalogProduct(output.provider, model).branchId) : undefined} policy={policy} model={model} output={output} onChange={onPolicyChange} />}
    </div>
  }

  return <div className="prototype-api-models">
    <div className="prototype-api-models__head">
      <span className="prototype-api-models__summary">
        <strong>{label(explicit ? 'manualList' : hasRecommendations && policy.selection?.preset === 'recommended'
          ? 'recommendedList' : policy.selection?.preset === 'current' ? 'currentModels' : 'defaultList')}</strong>
        <span>{uiText('已显示 {{shown}} / {{total}}', { shown: shownCount, total: rows.length })}</span>
        <ChannelInfoTooltip label={uiText('模型显示说明')} content={<span>{label('selectionHint')}
          {changed && changes && <span className="hbs-directory-diff">
            <strong>{label('changes')}</strong>
            {changes.added.map(id => <span key={'+' + id}>+ {id}</span>)}
            {changes.removed.map(id => <span key={'-' + id}>− {id}</span>)}
            {defaultChanged && <span>{label('channel')} · {changes.previousDefault || '—'} → {changes.defaultModel || '—'}</span>}
          </span>}
        </span>} />
        {shownCount !== selected.size && <span className="prototype-api-models__counts">{t('prototype.directory.enabledCount', { shown: selected.size, total: rows.length })}</span>}
      </span>
      <div className="prototype-api-models__actions">
        <ModelInclusionRules hasRecommendations={hasRecommendations} onFreeze={() => onChange([...enabled], true)} explicit={explicit}
          current={selected} rules={policy.autoInclude} project={projectDefaultIds} onApply={onUseDefaults} />
        <button type="button" aria-label={label('clear')} disabled={!enabled.length && explicit}
          onClick={() => onChange([], true)}>{t('prototype.directory.clearCount', { count: enabled.length })}</button>
      </div>
    </div>
    <div className="prototype-api-models__controls">
      <SearchField
        shellClassName="prototype-api-models__search"
        aria-label={t('apiConfig.modelAllowlistSearchPlaceholder')}
        placeholder={t('apiConfig.modelAllowlistSearchPlaceholder')}
        value={query}
        onValueChange={setQuery}
      />
      <button
        type="button"
        className="prototype-api-models__filter-pill"
        aria-pressed={selectedOnly}
        onClick={() => setSelectedOnly((prev) => !prev)}
      >
        {uiText('仅看已显示 {{count}}', { count: shownCount })}
      </button>
    </div>
    <div className="hbs-model-filters">
      <ThemedSelect aria-label={label('usage')} value={usage} onChange={event => setUsage(event.target.value)}>
        <option value="">{label('allUsage')}</option>
        {directoryCapabilities.map(key => <option key={key} value={key}>{label(key)}</option>)}
      </ThemedSelect>
      <ThemedSelect aria-label={label('status')} value={state} onChange={event => setState(event.target.value)}>
        <option value="">{label('allStates')}</option>
        {(hasRetiring || state === 'retiring') && <option value="retiring">{label('retiring')}</option>}
        {states.map(key => <option key={key} value={key}>{label(key)}</option>)}
      </ThemedSelect>
      <ThemedSelect aria-label={label('origin')} value={source} onChange={event => setSource(event.target.value)}>
        <option value="">{label('allSources')}</option>
        {origins.map(key => <option key={key} value={key}>{label(key)}</option>)}
      </ThemedSelect>
    </div>
    <div className="prototype-api-models__toolbar">
      {pageCount > 1 && <div className="prototype-api-models__pager" data-hbs-tooltip={label('pageHint')}>
        <button type="button" aria-label={label('previous')} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft size={13} /></button>
        <span aria-live="polite" aria-label={t('prototype.directory.searchPage', { page: currentPage + 1, total: pageCount })}>{currentPage + 1} / {pageCount}</span>
        <button type="button" aria-label={label('next')} disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}><ChevronRight size={13} /></button>
      </div>}
      {(searching || selectedOnly || visible.length !== rows.length) && <span>{uiText('匹配 {{visible}} / {{total}}', { visible: visible.length, total: rows.length })}</span>}
      <div className="prototype-api-models__actions">
        <button type="button" disabled={matchingEnabled === visible.length} onClick={() => apply([...enabled, ...visibleIds])}>{uiText('选中匹配项')}</button>
        <button type="button" disabled={!matchingEnabled} data-hbs-tooltip={t('prototype.directory.excludeHint', { count: matchingEnabled })} onClick={() => apply(enabled.filter((id) => !visibleIds.has(id)))}>{uiText('排除匹配项')}</button>
        {searching && <button type="button" disabled={!visible.length} onClick={() => only([...visibleIds])}>{uiText('仅选匹配项')}</button>}
      </div>
    </div>
    <div ref={list} className="prototype-api-models__list">
      {useGroups
        ? visibleGroups.map((group) => {
          const members = group.models.filter(row => pageIds.has(row.id))
          if (!members.length) return null
          const title = groupLabel(group)
          const expanded = isGroupExpanded(group)
          const groupIds = new Set(group.models.map((model) => model.id))
          const selectedInGroup = group.models.filter((model) => selected.has(model.id)).length
          const allSelected = selectedInGroup === group.models.length
          return <div key={group.key} className="prototype-api-models__group">
            <div className="prototype-api-models__group-head">
              <button
                type="button"
                className="prototype-api-models__group-toggle"
                aria-expanded={expanded}
                onClick={() => toggleGroup(group)}
              >
                {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                <span className="prototype-api-models__group-title">{title}</span>
                <span className={selectedInGroup > 0 ? 'prototype-api-models__group-count prototype-api-models__group-count--active' : 'prototype-api-models__group-count'}>
                  {selectedInGroup} / {group.models.length}
                </span>
              </button>
              <button
                type="button"
                className="prototype-api-models__group-action"
                aria-label={allSelected ? uiText('清空 {{family}}', { family: title }) : uiText('全选 {{family}}', { family: title })}
                onClick={() => apply(allSelected ? enabled.filter((id) => !groupIds.has(id)) : [...enabled, ...groupIds])}
              >
                {allSelected ? uiText('清空') : uiText('全选')}
              </button>
            </div>
            {expanded && <div className="prototype-api-models__group-body">
              {members.map((model) => renderRow(model, true))}
            </div>}
          </div>
        })
        : pageRows.map((model) => renderRow(model, false))}
      {!visible.length && <div className="prototype-api-models__empty">
        {!rows.length
          ? uiText('尚未取得模型目录，仍可添加渠道支持的模型 ID。')
          : selectedOnly && !searching
            ? uiText('尚未勾选任何显示模型，关闭「仅看已显示」可从完整目录中选择。')
            : t('apiConfig.modelAllowlistNoMatches')}
      </div>}
    </div>
  </div>
}
