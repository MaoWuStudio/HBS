// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { useMemo, useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { isRetiringModel } from '@shared/providers/providerModelCatalog'
import { supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { isChatCatalogModel, type DirectoryCapability } from '@shared/providers/modelDirectory'
import { automaticModalityModels, automaticModalityTarget } from '@shared/providers/modelDefaults'
import { catalogProduct, primaryCatalog, projectCatalogSelection, referenceOnly } from '@shared/providers/catalogSelection'
import type { ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { firstRunModelSelection, firstRunPolicy } from '@/features/agent/firstRunModelSelection'
import { useWorkbenchStore } from '@/store'
import { useProviderModelCatalog } from '@/hooks/useProviderModelCatalog'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { ChannelInfoTooltip } from '@/features/agent/ChannelInfoTooltip'
import {
  formatCatalogModelDisplayName,
  groupCatalogModelsByFamily,
  shouldDisplayFamilyGroups,
  type ModelCatalogGroup,
} from '@/features/agent/modelCatalogGrouping'
import type { FirstRunChannelChoice } from './FirstRunChannel'
import { FirstRunActions } from './FirstRunActions'

export interface FirstRunModelChoice { enabled: string[]; defaultId: string; selection?: ProviderModelPolicy['selection'] }

interface WelcomeModelRow {
  id: string
  label: string
  displayName: string
  vendor: string
  capabilities?: readonly DirectoryCapability[]
  lifecycle?: 'active' | 'deprecated' | 'retired'
  shutdownDate?: string | null
  removed?: boolean
  reference?: boolean
  inferred?: boolean
  unsupported?: boolean
  incompleteScope?: boolean
  releaseDate?: string
  modelVersion?: string
}

export function FirstRunModels({ channel, choice, onChange, onBack, onSaved }: {
  channel: FirstRunChannelChoice
  choice: FirstRunModelChoice | null
  onChange: (next: FirstRunModelChoice) => void
  onBack: () => void
  onSaved: () => void
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const { catalog, refresh } = useProviderModelCatalog(channel.id)
  const [refreshing, setRefreshing] = useState(false)
  const [retryFailed, setRetryFailed] = useState(false)
  const loading = !catalog || catalog.status === 'loading' || refreshing
  const readFailed = retryFailed || catalog?.status === 'error' || catalog?.status === 'stale'
  const [query, setQuery] = useState('')
  const [selectedOnly, setSelectedOnly] = useState(false)
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [added, setAdded] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  async function retry() {
    setRefreshing(true)
    setRetryFailed(false)
    try { await refresh() } catch { setRetryFailed(true) }
    finally { setRefreshing(false) }
  }

  const { config } = channel
  const models = catalog?.models ?? []
  const initial = useMemo(() => firstRunModelSelection(channel.id, config, catalog), [catalog, channel.id, config])
  const initiallySelected = useMemo(() => new Set(initial.enabled), [initial])
  const policy = firstRunPolicy(channel.id, config, catalog)
  const selection = choice?.selection ?? policy?.selection
  const defaultId = choice?.defaultId ?? initial.defaultId
  const projection = useMemo(() => projectCatalogSelection(channel.id, models, { ...config.modelPolicy, selection },
    catalog?.direct ?? (!config.baseUrlUnavailable && primaryCatalog(channel.id, config.baseUrl, config.protocolAdapterId)), defaultId),
  [channel.id, config, selection, models, catalog?.direct, defaultId])
  const enabled = choice?.selection ? projection.enabled : (choice ?? initial).enabled

  const rows = useMemo<WelcomeModelRow[]>(() => {
    const map = new Map<string, WelcomeModelRow>()
    for (const model of models) {
      const label = model.displayName || model.id
      map.set(model.id, {
        id: model.id,
        label,
        displayName: formatCatalogModelDisplayName(model.id, label),
        vendor: model.provider || channel.id,
        capabilities: model.capabilities,
        reference: referenceOnly(model),
        inferred: model.origins?.some(origin => origin.evidence === 'inferred'),
        unsupported: model.capabilities?.length === 0 && Object.values(model.declaredOperations ?? {}).includes(true),
        incompleteScope: model.incompleteScope,
        lifecycle: model.lifecycle,
        shutdownDate: model.shutdownDate,
        removed: model.availability === 'removed' || model.lifecycle === 'retired',
        releaseDate: model.releaseDate,
        modelVersion: model.modelVersion,
      })
    }
    for (const id of [...(config.modelAllowlist ?? []), ...added, ...enabled, ...(config.defaultModel ? [config.defaultModel] : [])]) {
      if (!map.has(id)) {
        map.set(id, {
          id,
          label: id,
          displayName: formatCatalogModelDisplayName(id, id),
          vendor: channel.id,
        })
      }
    }
    return [...map.values()]
  }, [added, channel.id, config.defaultModel, config.modelAllowlist, enabled, models])

  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows])
  const selected = useMemo(() => new Set(enabled), [enabled])
  const shownCount = useMemo(() => rows.filter((row) => selected.has(row.id)).length, [rows, selected])

  const groupLabel = (group: Pick<ModelCatalogGroup<WelcomeModelRow>, 'kind' | 'familyName'>): string => {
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

  const term = query.trim()
  const normalizedQuery = term.toLowerCase()
  const searching = normalizedQuery.length > 0

  const visibleGroups = useMemo(() => {
    const filtered = rows.filter((row) => {
      if (selectedOnly && !selected.has(row.id)) return false
      if (!selected.has(row.id) && (row.removed || (isRetiringModel(row) && !normalizedQuery))) return false
      if (!normalizedQuery) return true
      const groupTitle = groupTitleByModelId.get(row.id) ?? ''
      const haystack = `${row.displayName} ${row.label} ${row.id} ${row.vendor} ${groupTitle}`.toLowerCase()
      return haystack.includes(normalizedQuery)
    })
    return groupCatalogModelsByFamily(filtered)
  }, [groupTitleByModelId, normalizedQuery, rows, selected, selectedOnly])

  const visible = useMemo(() => visibleGroups.flatMap((group) => group.models), [visibleGroups])
  const defaultRow = defaultId ? rowById.get(defaultId) : undefined
  const canDefault = (id: string) => {
    const row = rowById.get(id)
    return !row?.removed && !row?.incompleteScope && !config.modelPolicy?.disabled && !config.modelPolicy?.hidden?.includes(id)
      && isChatCatalogModel(row ?? { id })
  }
  const specialtiesOnly = !defaultId && !enabled.some(canDefault) && !config.modelAllowlistUnavailable && !config.modelPolicy?.disabled
    && enabled.some(id => {
      const row = rowById.get(id)
      return row && !row.removed && !row.incompleteScope && !isChatCatalogModel(row)
        && row.capabilities?.some(kind => ['stt', 'stt-stream', 'tts', 'live', 'image', 'video', 'model3d'].includes(kind))
    })
  const canFinish = !refreshing && (specialtiesOnly || !!defaultRow && selected.has(defaultId) && canDefault(defaultId))

  const updateSelection = (nextEnabled: string[], preferredDefault = defaultId) => {
    const deduped = [...new Set(nextEnabled)]
    const nextDefault = deduped.includes(preferredDefault) && canDefault(preferredDefault) ? preferredDefault : ''
    onChange({ enabled: deduped, defaultId: nextDefault, selection: selection &&
      projection.edit(projection.enabled, deduped) })
  }

  const addModel = () => {
    if (!term || rowById.has(term)) return
    setAdded((current) => [...current, term])
    updateSelection([...enabled, term])
  }

  const toggle = (id: string) => {
    const next = selected.has(id) ? enabled.filter((item) => item !== id) : [...enabled, id]
    updateSelection(next)
  }

  const isGroupExpanded = (group: ModelCatalogGroup<WelcomeModelRow>): boolean => {
    if (searching || selectedOnly) return true
    return expandedOverrides[group.key] ?? group.models.every(row => initiallySelected.has(row.id))
  }

  const toggleGroupExpanded = (group: ModelCatalogGroup<WelcomeModelRow>) => {
    const currentlyExpanded = isGroupExpanded(group)
    setExpandedOverrides((prev) => ({ ...prev, [group.key]: !currentlyExpanded }))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !canFinish) return
    setBusy(true)
    setSaveFailed(false)
    try {
      const saveSelection = !config.modelAllowlistUnavailable && (specialtiesOnly || !!choice
        || catalog?.status === 'ready' || !!policy && models.some(row => row.id === defaultId && row.availability === 'current'))
      await window.workbench.updateConfig({
        provider: channel.id, ...(!specialtiesOnly && { model: defaultId, initializeChatDefaults: true }),
        ...(saveSelection && (selection ? {
          modelAllowlist: [], modelAllowlistMode: 'implicit',
          modelPolicy: { ...policy, selection: projection.edit(projection.enabled, enabled) },
        } : { modelAllowlist: enabled, modelAllowlistMode: 'explicit' })),
      })
      // The wizard precedes the bridge catalog. Bind the user's explicit
      // channel + ID now, without changing any restored conversation.
      if (!specialtiesOnly && !useWorkbenchStore.getState().currentSessionId) {
        useWorkbenchStore.setState({ selectedModel: `api_${channel.id}::${defaultId}`, selectedBackendType: 'native_agent' })
      }
      onSaved()
    } catch { setSaveFailed(true) }
    finally { setBusy(false) }
  }

  const renderModelRow = (row: WelcomeModelRow, grouped: boolean) => {
    const checked = selected.has(row.id)
    const isDefault = defaultId === row.id && canDefault(row.id)
    const purposes = row.capabilities?.filter(kind =>
      kind === 'stt' || kind === 'tts' || kind === 'live' || kind === 'image' || kind === 'video' || kind === 'model3d')
    return <div className={grouped ? 'first-run-models__row first-run-models__row--grouped' : 'first-run-models__row'} key={row.id}>
      <label className="first-run-models__choice">
        <input type="checkbox" checked={checked} disabled={busy || (!checked && row.removed)} onChange={() => toggle(row.id)} />
        <span className="first-run-models__identity">
          <span className="first-run-models__name" title={row.displayName}>{row.displayName}</span>
          {row.reference && <span className="first-run-models__id" data-hbs-tooltip={t('providerCatalog.referenceNotVerified')}>{t('prototype.directory.reference')}</span>}
          {row.inferred && !row.removed && <span className="first-run-models__id">{t('prototype.directory.inferred')}</span>}
          {row.incompleteScope && <span className="first-run-models__id">{t('prototype.directory.partialScope')}</span>}
          {catalogProduct(channel.id, row).preview && <span className="first-run-models__id">{t('prototype.directory.previewModel')}</span>}
          {row.removed && !row.shutdownDate && <span className="first-run-models__id">{t('prototype.directory.removed')}</span>}
          {isRetiringModel(row) && !row.shutdownDate && <span className="first-run-models__id">{t('prototype.directory.retiring')}</span>}
          {row.shutdownDate && <time dateTime={row.shutdownDate}>{t(row.removed ? 'prototype.directory.retiredOn' : row.lifecycle === 'deprecated' ? 'prototype.directory.scheduledRetirement' : 'prototype.directory.retiresOn', { date: row.shutdownDate })}</time>}
          {row.displayName !== row.id && <span className="first-run-models__id" title={row.id}>{row.id}</span>}
        </span>
      </label>
      {!row.removed && !isChatCatalogModel(row) ? <span className="first-run-models__purpose">
        {purposes?.map(kind => t(`prototype.directory.${kind}`)).join(' · ')
          || t(row.unsupported ? 'prototype.directory.unsupportedOperation' : 'prototype.directory.notRecognized')}
      </span> : <label className={isDefault ? 'first-run-models__default first-run-models__default--active' : 'first-run-models__default'}>
        <input
          type="radio"
          name="default-model"
          aria-label={t('welcome.setDefault', { model: row.displayName })}
          checked={isDefault}
          disabled={busy || !canDefault(row.id)}
          onChange={() => updateSelection(checked ? enabled : [...enabled, row.id], row.id)}
        />
        <span>{isDefault ? t('welcome.defaultBadge') : t('welcome.defaultAction')}</span>
      </label>}
    </div>
  }

  const automaticTarget = (kind: 'stt' | 'tts' | 'live' | 'image') => {
    const preset = automaticModalityModels.get(channel.id)?.find(([purpose]) => purpose === kind)
    return preset && automaticModalityTarget(channel.id, kind, preset[1], models, selected,
      { ...config.modelPolicy, selection }, policy ? 'implicit' : 'explicit')
  }

  return <form className="first-run-form first-run-models" onSubmit={submit}>
    <div className="first-run-models__bar">
      <span className="first-run-models__summary">
        <span>{t('prototype.directory.enabledCount', { shown: shownCount, total: rows.length })}</span>
        <ChannelInfoTooltip label={t('welcome.enabled')} content={<span className="first-run-models__routes">
          <span>{t('prototype.directory.selectionHint')}</span>
          <strong>{channel.name} · {t('prototype.directory.autoLabel')}</strong>
          {(['stt', 'tts', 'live', 'image'] as const).map(kind => {
            const target = automaticTarget(kind)
            const row = target ? rowById.get(target) : undefined
            const available = kind !== 'live' || channel.id !== 'openai' || target && supportsLiveVideoInput(channel.id, target)
              || automaticTarget('stt')
            return <span key={kind}>{t(`prototype.directory.${kind}`)} · {available && row ? row.displayName : t('apiConfig.notConfigured')}</span>
          })}
        </span>} />
      </span>
      <span className="first-run-models__bar-meta">
        {defaultRow && canDefault(defaultId) ? (
          <span className="first-run-models__current-default" title={defaultRow.id}>
            {t('welcome.currentDefault', { model: defaultRow.displayName })}
          </span>
        ) : !loading && !specialtiesOnly && rows.length > 0 && <span role="status">{t('welcome.chooseDefault')}</span>}
        <button type="button" className="first-run-link first-run-models__refresh" disabled={busy || refreshing} onClick={() => { void retry() }}>
          {uiText(refreshing ? '正在刷新…' : '刷新模型')}
        </button>
      </span>
    </div>

    <div className="first-run-models__controls">
      <SearchField shellClassName="first-run-models__search"
        aria-label={t('welcome.searchModels')}
        placeholder={t('welcome.searchModels')}
        value={query}
        disabled={busy}
        onValueChange={setQuery}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!visible.length) addModel()
          }
        }}
      />
      <button
        type="button"
        className="first-run-models__filter-pill"
        aria-pressed={selectedOnly}
        disabled={busy}
        onClick={() => setSelectedOnly((prev) => !prev)}
      >
        {t('welcome.onlyEnabled', { count: shownCount })}
      </button>
    </div>

    <div className="first-run-models__head"><span>{t('welcome.enabled')}</span><span>{t('welcome.default')}</span></div>
    <div className="first-run-models__list" role="group" aria-label={t('welcome.modelsTitle')} aria-describedby="welcome-model-context">
      {useGroups ? visibleGroups.map((group) => {
        const expanded = isGroupExpanded(group)
        const groupIds = group.models.filter(model => !model.removed || selected.has(model.id)).map(model => model.id)
        const selectedInGroup = group.models.filter((model) => selected.has(model.id)).length
        const allSelectedInGroup = selectedInGroup === group.models.length && group.models.length > 0
        const title = groupLabel(group)
        return <div className="first-run-models__group" key={group.key}>
          <div className="first-run-models__group-head">
            <button
              type="button"
              className="first-run-models__group-toggle"
              aria-expanded={expanded}
              onClick={() => toggleGroupExpanded(group)}
            >
              {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              <span className="first-run-models__group-title">{title}</span>
              <span className={selectedInGroup > 0 ? 'first-run-models__group-count first-run-models__group-count--active' : 'first-run-models__group-count'}>
                {selectedInGroup} / {group.models.length}
              </span>
            </button>
            <button
              type="button"
              className="first-run-models__group-action"
              disabled={busy}
              onClick={() => {
                if (allSelectedInGroup) {
                  updateSelection(enabled.filter((id) => !groupIds.includes(id)))
                } else {
                  updateSelection([...enabled, ...groupIds])
                }
              }}
            >
              {uiText(allSelectedInGroup ? '取消全选' : '全选')}
            </button>
          </div>
          {expanded && <div className="first-run-models__group-body">
            {group.models.map((row) => renderModelRow(row, true))}
          </div>}
        </div>
      }) : visible.map((row) => renderModelRow(row, false))}
      {!visible.length && rows.length > 0 && !term && selectedOnly && (
        <p className="first-run-models__notice" role="status">{t('welcome.noEnabled')}</p>
      )}
      {term && !rowById.has(term) && <button className="first-run-link first-run-models__add" type="button" disabled={busy} onClick={addModel}>{t('welcome.addModel', { model: term })}</button>}
      {!rows.length && !term && !readFailed && <p className="first-run-models__notice" role="status">{t(loading ? 'welcome.loadingModels' : 'welcome.manualModel')}</p>}
    </div>

    {readFailed && <p className="first-run-models__notice" role="status">{t('welcome.catalogFailed')} <button type="button" className="first-run-link" disabled={busy || refreshing} onClick={retry}>{t('welcome.retry')}</button></p>}
    {config.modelAllowlistUnavailable && <p className="first-run-models__notice" role="status">{t('apiConfig.modelAllowlistUnavailable')}</p>}
    {saveFailed && <p role="alert">{t('welcome.modelsSaveFailed')}</p>}
    <FirstRunActions label={t(specialtiesOnly ? 'prototype.directory.saveSpecialties' : 'welcome.finishSetup')} disabled={!canFinish} busy={busy} onBack={onBack} />
  </form>
}
