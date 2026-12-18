// SPDX-License-Identifier: MPL-2.0
import { useState, type ReactNode } from 'react'
import { Check, ChevronDown, MousePointerClick, PanelsTopLeft } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { SearchField } from '@/components/ui/SearchField'
import { useAgentToolsText } from '../useAgentToolsText'
import type { CapabilitySettings } from '@shared/workspace/capabilityPolicy'
import type { SkillSlot } from '@shared/assets/skillCatalog'
import './CapabilitySurfaceSettings.css'

type Item = { id: string; name: string; unavailable?: boolean; hint?: string }
type Selection = string[] | null
function Picker({ label, items, value, commit, slots, disabled, reset, summary, mixed, restricted }: {
  label: string; items: Item[]; value: Selection; commit: (value: Selection) => void
  slots?: boolean; disabled?: boolean; reset?: () => void; summary?: string; mixed?: boolean; restricted?: boolean
}) {
  const t = useAgentToolsText()
  const [menu, setMenu] = useState<{ anchor: HTMLButtonElement; draft: Selection; query: string }>()
  const close = () => { setMenu(undefined); menu?.anchor.focus({ preventScroll: true }) }
  const done = () => { if (menu && JSON.stringify(menu.draft) !== JSON.stringify(value)) commit(menu.draft); close() }
  const choices = items.concat((value ?? []).filter(id => !items.some(item => item.id === id)).map(id =>
    ({ id, name: id, unavailable: true })))
  const active = choices.filter(item => value?.includes(item.id) && !item.unavailable)
  const empty = slots ? t('不显示') : t('未选择')
  const all = slots ? t('不显示快捷入口') : restricted ? t('本插件全部工作面') : t('全部工作面')
  const title = summary ?? (mixed ? t('各项设置不同') : value === null ? all : !active.length ? empty :
    active.length <= 2 ? active.map(item => item.name).join('、') : t('已选 {{count}} 项', { count: active.length }))
  const shown = choices.filter(item => (item.name + ' ' + (item.hint ?? '')).toLowerCase().includes(menu?.query.trim().toLowerCase() ?? ''))
  const checkedAll = slots ? menu?.draft?.length === 0 : menu?.draft === null
  return <>
    <button type="button" className="hbs-scope-trigger" aria-haspopup="dialog" aria-expanded={!!menu}
      disabled={disabled} aria-label={label + ' · ' + title} data-hbs-tooltip={label + ' · ' + title}
      onClick={event => menu ? done() : setMenu({ anchor: event.currentTarget, draft: value, query: '' })}>
      {slots ? <MousePointerClick size={14} /> : <PanelsTopLeft size={14} />}<span>{title}</span><ChevronDown size={14} />
    </button>
    {menu && <AnchoredPopup anchor={menu.anchor} role="dialog" aria-label={label} className="hbs-scope-popup"
      style={{ width: 288, maxHeight: 352 }} initialFocus={choices.length > 6 ? 'input' : 'button[aria-pressed="true"]:not(:disabled), button:not(:disabled)'}
      onDismiss={() => setMenu(undefined)} onEscape={close}>
      {choices.length > 6 && <SearchField value={menu.query} aria-label={t('搜索')} placeholder={t('搜索')}
        onValueChange={query => setMenu({ ...menu, query })} />}
      <button type="button" aria-pressed={checkedAll} onClick={() => { commit(slots ? [] : null); close() }}>
        {all}{!slots && !restricted && <small>{t('含新建')}</small>}{checkedAll && <Check size={14} />}
      </button>
      <div className="hbs-scope-caption">{slots ? t('选择入口') : t('指定工作面')}</div>
      {shown.map(item => {
        const selected = menu.draft?.includes(item.id) ?? false
        return <button key={item.id} type="button" aria-pressed={selected} disabled={item.unavailable && !selected}
          onClick={() => setMenu({ ...menu, draft: selected ? menu.draft!.filter(id => id !== item.id) : [...menu.draft ?? [], item.id] })}>
          <span>{item.name}</span>{(item.unavailable || item.hint) && <small>{item.hint ?? t('当前不可用')}</small>}{selected && <Check size={14} />}
        </button>
      })}
      {!shown.length && <span role="status">{t('没有匹配结果')}</span>}
      <div className="hbs-choice-footer">
        <small role="status">{menu.draft ? t('已选 {{count}} 项', { count: menu.draft.length }) : all}</small>
        {reset && <button type="button" onClick={() => { reset(); close() }}>{t('恢复默认')}</button>}
        <button type="button" onClick={done}>{t('完成')}</button>
      </div>
    </AnchoredPopup>}
  </>
}

export function SurfacePicker(props: Omit<Parameters<typeof Picker>[0], 'slots'>) {
  return <Picker {...props} />
}

export type ShortcutProps = {
  slots: readonly SkillSlot[]
  selected: readonly string[]
  change: (next: string[]) => void
  reset?: () => void
  settings?: CapabilitySettings
  surfaces?: readonly string[]
  disabled?: boolean
  mixed?: boolean
  name?: string
  skillId?: string
}

export function ShortcutPicker({ slots, selected, change, reset, settings, surfaces, disabled, mixed, name, skillId }: ShortcutProps) {
  const t = useAgentToolsText()
  const items = slots.filter(slot => slot.kind === 'ui').map(slot => {
    const owners = settings?.surfaces.filter(s => s.skillSlots?.includes(slot.id)) ?? []
    const builtin = slot.id === 'chat.composer' || slot.id === 'files.selection'
    const applies = !surfaces || (builtin ? surfaces.some(id => !settings?.surfaces.find(s => s.id === id)?.independent)
      : owners.some(s => surfaces.includes(s.id) && (!skillId || !s.mountedSkillIds || s.mountedSkillIds.includes(skillId))))
    return { id: slot.id, name: slot.ownerName + ' · ' + slot.name, unavailable: slot.dead || !applies }
  }).filter(item => !item.unavailable || selected.includes(item.id))
  const ui = new Set(slots.filter(s => s.kind !== 'ui').map(s => s.id))
  return <Picker label={name ?? t('快捷入口')} items={items} slots disabled={disabled} mixed={mixed} reset={reset}
    value={selected.filter(id => !ui.has(id))}
    commit={value => change([...selected.filter(id => ui.has(id)), ...value ?? []])} />
}

export function TimingPicker({ label, children, disabled, onOpen, cancel }: {
  label: string; children: ReactNode; disabled: boolean; onOpen?: () => void; cancel: () => void
}) {
  const t = useAgentToolsText()
  const [anchor, setAnchor] = useState<HTMLButtonElement>()
  const close = () => { setAnchor(undefined); anchor?.focus({ preventScroll: true }) }
  return <>
    <button className="hbs-scope-trigger" type="button" disabled={disabled} aria-expanded={!!anchor} aria-haspopup="dialog"
      onClick={event => {
        if (anchor) setAnchor(undefined)
        else { onOpen?.(); setAnchor(event.currentTarget) }
      }}>{t('分别设置')}</button>
    {anchor && <AnchoredPopup align="end" anchor={anchor} role="dialog" aria-label={label} onDismiss={() => setAnchor(undefined)}
      onEscape={() => { cancel(); close() }} initialFocus="select" className="hbs-scope-popup hbs-timing-popup" style={{ width: 344, maxHeight: 352 }}>
      {children}
      <div className="hbs-choice-footer"><button type="button" onClick={close}>{t('完成')}</button></div>
    </AnchoredPopup>}
  </>
}
