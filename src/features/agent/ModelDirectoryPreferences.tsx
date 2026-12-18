// SPDX-License-Identifier: MPL-2.0
import { normalizeProviderDispatchRecordMetadata } from '@shared/providers/messageMetadata'
import { useWorkbenchStore } from '@/store'
import type { TranslationKey } from '@shared/i18n/core'
import { useId, useState, type ReactNode } from 'react'
import { Check, Copy, TextSearch } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { FieldInfo } from '@/components/ui/FieldInfo'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { useI18n } from '@/i18n/I18nProvider'
import type { ProviderModelPolicy } from '@shared/providers/modelDirectory'
import type { ProviderCatalogModel } from '@shared/providers/providerModelCatalog'
import type { AgentProfile } from '@shared/agents/agentProfiles'

export interface ModelOutputSettings {
  provider: string
  wire: (id: string) => string
  channel: string
  warning: string
  unavailable: boolean
  personas: AgentProfile[]
  loadPersonas: () => void
}

export type DirectoryLabel = Extract<TranslationKey, `prototype.directory.${string}`> extends `prototype.directory.${infer Name}` ? Name : never

function IdentifierPopup({ id, trigger, close }: { id: string; trigger: HTMLElement; close: () => void }) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const { copied, copy } = useCopyFeedback(id)
  const write = async () => {
    setFailed(false)
    try { await copy(() => navigator.clipboard.writeText(id)) }
    catch { setFailed(true) }
  }
  return <AnchoredPopup anchor={trigger} className="hbs-model-id" role="dialog" aria-label={t('prototype.directory.modelId')}
    initialFocus="button" onDismiss={close} onEscape={() => { close(); trigger.focus({ preventScroll: true }) }} style={{ width: 348 }}>
    <code>{id}</code>
    <button type="button" className="hbs-channel__icon" aria-label={t('prototype.directory.copyId')} onClick={() => void write()}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
    {failed && <small role="alert">{t('prototype.directory.copyIdError')}</small>}
    {copied && <small role="status">{t('prototype.directory.copied')}</small>}
  </AnchoredPopup>
}

export function ModelIdentifier({ id, name, checked, onToggle, children }: {
  id: string; name: string; checked: boolean; onToggle: () => void; children: ReactNode
}) {
  const { t } = useI18n()
  const checkbox = useId()
  const [trigger, setTrigger] = useState<HTMLElement | null>(null)
  const view = t('prototype.directory.viewId')
  return <>
    <input id={checkbox} type="checkbox" checked={checked} aria-label={id} onChange={onToggle} />
    <div className="prototype-api-models__identity">
      <label htmlFor={checkbox} className="prototype-api-models__name" data-hbs-tooltip={name}>{name}</label>
      <button type="button" className={id === name ? 'hbs-model-id-trigger' : 'prototype-api-models__id'} aria-label={view + ' · ' + id}
        aria-expanded={!!trigger} aria-haspopup="dialog" data-hbs-tooltip={!trigger ? id : undefined}
        onClick={event => setTrigger(trigger ? null : event.currentTarget)}>
        {id === name ? <TextSearch size={14} /> : id}
      </button>
      {children}
    </div>
    {trigger && <IdentifierPopup id={id} trigger={trigger} close={() => setTrigger(null)} />}
  </>
}

type RowModel = Pick<ProviderCatalogModel, 'id' | 'retainedBy' | 'modelVersion' | 'capabilities' | 'aliases' | 'origins' | 'reasoningCapability' | 'maxOutputTokens'>

export function ModelDirectoryPreferences({ model, enabled, policy, output, onChange, openRouting, replacements }: {
  openRouting?: () => void
  replacements?: string[]
  enabled: boolean
  model: RowModel
  policy: ProviderModelPolicy
  output: ModelOutputSettings
  onChange: (policy: ProviderModelPolicy) => void
}) {
  const { t, locale } = useI18n()
  const label = (key: DirectoryLabel) => t(`prototype.directory.${key}`)
  const id = model.id
  const limitId = useId()
  const selection = policy.selection
  const pinned = selection?.pinned?.includes(id) === true
  const [alternative, setAlternative] = useState<{ id: string; trigger: HTMLElement }>()
  const dependencyLabels = { session: 'dependsSession', profile: 'dependsProfile', task: 'dependsTask',
    plugin: 'dependsPlugin', route: 'dependsRoute' } as const
  // Only project metadata already visible in this session. A different channel's
  // same-name model and historical messages without an output field are not evidence.
  const lastLimit = useWorkbenchStore(state => {
    if (!state.currentSessionId) return
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const row = state.messages[index]
      if (row.role !== 'assistant' || !row.meta?.providerDispatchRecord) continue
      const record = normalizeProviderDispatchRecordMetadata(row.meta.providerDispatchRecord)
      if (record?.stage === 'request' && record.source !== 'chat_dispatch'
        && record.provider === output.provider && record.model === id) return record.maxTokensSent
    }
  })
  const field = output.wire(id)
  const limits = policy.maxTokensByModel
  const override = limits && Object.hasOwn(limits, id) ? limits[id] : undefined
  const hasChat = !model.capabilities?.length || model.capabilities.includes('chat')
  const toggle = (field: 'manualOnly' | 'hidden' | 'favorites', name: DirectoryLabel) => {
    const items = policy[field] ?? []
    const active = items.includes(id)
    return <button type="button" className="hbs-model-preferences__toggle" role="switch"
      aria-label={label(name) + ' · ' + id} aria-checked={field === 'favorites' ? active : !active}
      onClick={() => onChange({ ...policy, [field]: active ? items.filter(item => item !== id) : [...items, id] })}>
      <span className="hbs-channel__switch" aria-hidden="true" />{label(name)}
    </button>
  }
  const overrides = output.personas.filter(row => row.model === id && row.samplingParameters?.maxOutputTokens)
  const format = (n: number | undefined) => n?.toLocaleString(locale) ?? label('auto')
  const limitHint = [
    label('priority'),
    label('published') + ' · ' + (model.maxOutputTokens ? format(model.maxOutputTokens) : label('unknown')),
    label('channel') + ' · ' + (output.channel || label('auto')),
    field && label('wire') + ' · ' + field,
  ].filter(Boolean).join('　')
  return <div className="hbs-model-preferences" role="group" aria-label={label('adjust') + ' · ' + id}>
    <div className="hbs-channel__actions">
      {toggle('hidden', 'showLabel')}
      {toggle('manualOnly', 'autoLabel')}
      {toggle('favorites', 'starLabel')}
      {enabled && selection && <button type="button" className="hbs-model-preferences__toggle" role="switch"
        aria-label={label('pinnedModel') + ' · ' + id} aria-checked={pinned}
        onClick={() => onChange({ ...policy, selection: { ...selection, pinned: pinned
          ? selection.pinned?.filter(item => item !== id) : [...selection.pinned ?? [], id].sort() } })}>
        <span className="hbs-channel__switch" aria-hidden="true" />{label('pinnedModel')}
      </button>}
    </div>
    <div className="hbs-channel__caption">
      {!!model.retainedBy?.length && <div>{t('prototype.directory.retainedHint', {
        sources: model.retainedBy.map(kind => label(dependencyLabels[kind])).join(' · '),
      })}</div>}
      {!!model.retainedBy?.length && <div className="hbs-channel__actions">
        {!!replacements?.length && <span>{label('currentModels')}</span>}
        {replacements?.map(target => <button type="button" className="hbs-channel__link" key={target}
          aria-label={label('viewId') + ' · ' + target} aria-haspopup="dialog" aria-expanded={alternative?.id === target}
          onClick={event => setAlternative({ id: target, trigger: event.currentTarget })}>{target}</button>)}
        {openRouting && <button type="button" className="hbs-channel__link" onClick={openRouting}>{label('dependsRoute')}</button>}
        {alternative && replacements?.includes(alternative.id) && <IdentifierPopup id={alternative.id} trigger={alternative.trigger}
          close={() => setAlternative(undefined)} />}
      </div>}
      {model.capabilities?.length ? model.capabilities.map(label).join(' · ') : label('notRecognized')}
      {model.modelVersion && <div>{label('version')} · {model.modelVersion}</div>}
      {!!model.aliases?.length && <div>{label('alias')} · {model.aliases.join(' / ')}</div>}
      {!!model.reasoningCapability?.supportedTiers.length && <div>{label('tiers')} · {model.reasoningCapability.supportedTiers.join(' / ')}</div>}
      {!!model.origins?.length && <ul>
        {model.origins.map((origin, index) => <li key={origin.scope + index}>
          {[label(origin.evidence), label(origin.status), origin.protocol, origin.version, origin.capabilities.map(label).join(' / '),
            origin.updatedAt && new Date(origin.updatedAt).toLocaleString(locale), origin.reason].filter(Boolean).join(' · ')}
        </li>)}
      </ul>}
    </div>
    {hasChat || override !== undefined ? <>
      <div className="hbs-channel__field">
        <span className="hbs-channel__field-label">
          <label htmlFor={limitId}>{label('limit')}</label>
          <FieldInfo label={label('limit')} hint={limitHint} />
        </span>
        <input id={limitId} type="number" min="1" step="1" value={override ?? ''} placeholder={output.channel || label('auto')}
          aria-label={label('limit') + ' · ' + id} disabled={output.unavailable} onChange={event => {
            const map = { ...limits, [id]: event.target.valueAsNumber }
            if (!event.target.value) delete map[id]
            onChange({ ...policy, maxTokensByModel: map })
          }} />
      </div>
      {(override !== undefined || output.channel || overrides.length > 0 || lastLimit || output.warning) && <div className="hbs-channel__caption">
        {(override !== undefined || output.channel) && <div>
          {label('estimated')} · {format(override ?? Number(output.channel))} ({label(override !== undefined ? 'byModel' : 'channel')})
        </div>}
        {overrides.map(persona => <div key={persona.id}>{label('roleSetting')} · {persona.name} · {format(persona.samplingParameters?.maxOutputTokens)}</div>)}
        {!!lastLimit && <div>{label('lastRequest')} · {format(lastLimit)}</div>}
        {output.warning && <div role="status">{output.warning}</div>}
      </div>}
    </> : <div className="hbs-channel__caption">{label('nonText')}</div>}
  </div>
}
