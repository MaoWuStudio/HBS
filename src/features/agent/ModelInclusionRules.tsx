// SPDX-License-Identifier: MPL-2.0
import { useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { directoryCapabilities, type DirectoryCapability, type ProviderModelPolicy } from '@shared/providers/modelDirectory'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { DirectoryLabel } from './ModelDirectoryPreferences'

type Rules = ProviderModelPolicy['autoInclude']
type RuleKind = keyof NonNullable<Rules>
const kinds: Record<RuleKind, DirectoryLabel> = { families: 'family', versions: 'versionRule', capabilities: 'usage' }
const options = Object.keys(kinds) as RuleKind[]
function entries(rules: Rules) {
  return options.flatMap(type => (rules?.[type] ?? []).map(match => ({ type, match })))
}

interface Props {
  hasRecommendations: boolean
  onFreeze: () => void
  explicit: boolean
  current: ReadonlySet<string>
  rules: Rules
  project: (rules: Rules, reset?: boolean) => string[]
  onApply: (rules: Rules, resetList: boolean) => void
}

export function ModelInclusionRules(props: Props) {
  const { t } = useI18n()
  const [panel, setPanel] = useState<'rules' | 'reset'>()
  const count = entries(props.rules).length
  return <>
    <button type="button" aria-haspopup="dialog" aria-label={t('prototype.directory.rule')}
      data-hbs-tooltip={t(props.explicit ? 'prototype.directory.explicitHint' : 'prototype.directory.ruleHint')}
      onClick={() => setPanel('rules')}>
      {count ? t(props.explicit ? 'prototype.directory.paused' : 'prototype.directory.active', { count }) : t('prototype.directory.rule')}
    </button>
    <button type="button" aria-haspopup="dialog" data-hbs-tooltip={t(props.hasRecommendations ? 'prototype.directory.restoreRecommendedHint' : 'prototype.directory.restoreHint')}
      onClick={() => setPanel('reset')}>{t(props.hasRecommendations ? 'prototype.directory.restoreRecommended' : 'prototype.directory.restore')}</button>
    {panel && <RuleDialog {...props} reset={panel === 'reset'} onClose={() => setPanel(undefined)} />}
  </>
}

function RuleDialog({ onFreeze, explicit, current, rules, project, onApply, reset, onClose, hasRecommendations }: Props & {
  reset: boolean; onClose: () => void
}) {
  const { t } = useI18n()
  const uiText = usePrototypeText()
  const label = (key: DirectoryLabel) => t(`prototype.directory.${key}`)
  const [draft, setDraft] = useState<Rules>(reset ? undefined : rules)
  const [kind, setKind] = useState<RuleKind>('families')
  const [text, setText] = useState('')
  const [capability, setCapability] = useState<DirectoryCapability>('chat')
  const value = kind === 'capabilities' ? capability : text.trim()
  const conditions = entries(draft)
  const duplicate = conditions.some(entry => entry.type === kind && entry.match === value)
  const pending = !!text.trim() && !duplicate
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const usage = useRef<HTMLSelectElement>(null)
  useNativeDialog(dialog, { onDismiss: onClose, initialFocus: reset ? cancel : input })
  const focusInput = () => (input.current ?? usage.current)?.focus({ preventScroll: true })
  // Never calculate changes from the visible page or filtered rows.
  const { added, removed } = useMemo(() => {
    const next = new Set(project(draft, reset || explicit))
    return { added: [...next].filter(id => !current.has(id)), removed: [...current].filter(id => !next.has(id)) }
  }, [project, draft, current, reset, explicit])
  const title = label(!reset ? 'rule' : hasRecommendations ? 'restoreRecommended' : 'restore')
  const lost = reset ? entries(rules).length : 0
  return <dialog ref={dialog} className="hbs-model-rules" aria-label={title} onKeyDown={event => event.stopPropagation()}>
    <header className="hbs-channel__header">
      <strong>{title}</strong>
      <button type="button" className="hbs-channel__icon" aria-label={uiText('关闭')} onClick={onClose}><X size={15} /></button>
    </header>
    <div className="hbs-model-rules__body">
      {reset && hasRecommendations && <div>{label('restoreRecommendedHint')}</div>}
      {!reset && <>
        <strong>{label('anyRule')}</strong>
        {conditions.map(({ type, match }) => {
          const name = label(kinds[type]) + ' · ' + (type === 'capabilities' ? label(match as DirectoryCapability) : match)
          return <div className="hbs-model-rules__condition" key={type + ':' + match}>
            <span>{name}</span>
            <button type="button" className="hbs-channel__icon" aria-label={label('remove') + ' · ' + name} onClick={() => {
              const rest = draft?.[type]?.filter(item => item !== match)
              const next = { ...draft }
              if (rest?.length) Object.assign(next, { [type]: rest })
              else delete next[type]
              setDraft(conditions.length === 1 ? undefined : next)
              focusInput()
            }}><X size={13} /></button>
          </div>
        })}
        <form className="hbs-model-rules__fields" onSubmit={event => {
          event.preventDefault()
          if (!value || duplicate) return
          setDraft({ ...draft, [kind]: [...draft?.[kind] ?? [], value] })
          setText('')
          focusInput()
        }}>
          <ThemedSelect aria-label={label('rule')} value={kind} onChange={event => {
            setKind(event.target.value as RuleKind)
            setText('')
          }}>
            {options.map(key => <option key={key} value={key}>{label(kinds[key])}</option>)}
          </ThemedSelect>
          {kind === 'capabilities'
            ? <ThemedSelect ref={usage} aria-label={label('capabilities')} value={capability} onChange={event => setCapability(event.target.value as DirectoryCapability)}>
                {directoryCapabilities.map(key => <option key={key} value={key}>{label(key)}</option>)}
              </ThemedSelect>
            : <input ref={input} value={text} spellCheck={false} aria-label={label(kinds[kind])} placeholder={kind === 'families' ? 'gpt-' : '2026-12-01'}
                onChange={event => setText(event.target.value)} />}
          <button type="submit" className="hbs-channel__button" disabled={!value || duplicate}>{label('add')}</button>
        </form>
      </>}
      <div className="hbs-model-rules__preview" aria-live="polite">
        <strong>{label('preview')}</strong>
        <span>{t('prototype.directory.delta', { added: added.length, removed: removed.length })}</span>
      </div>
      <div className="hbs-model-rules__models">
        {added.map(id => <div key={id}><code>{id}</code><span>{label('include')}</span></div>)}
        {removed.map(id => <div key={id}><code>{id}</code><span className="hbs-model-rules__warning">{label('exclude')}</span></div>)}
      </div>
      {(explicit || lost > 0) && <div className="hbs-model-rules__warning">
        {explicit && <div>{label(reset ? 'resetList' : 'replaceList')}</div>}
        {lost > 0 && <div>{t('prototype.directory.resetRules', { count: lost })}</div>}
      </div>}
    </div>
    <footer className="hbs-channel__footer">
      {!reset && !explicit && <button type="button" className="hbs-channel__button"
        onClick={() => { onFreeze(); onClose() }}>{label('freezeList')}</button>}
      <button type="button" className="hbs-channel__button" ref={cancel} onClick={onClose}>{uiText('取消')}</button>
      <button type="button" className="hbs-channel__button hbs-channel__button--primary" disabled={pending}
        onClick={() => { onApply(draft, reset || explicit); onClose() }}>
        {label(explicit && !reset ? 'resume' : 'applyDraft')}
      </button>
    </footer>
  </dialog>
}
