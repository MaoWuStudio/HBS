// SPDX-License-Identifier: MPL-2.0
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, Cog, Monitor, Plus, X } from 'lucide-react'
import { SearchField } from '@/components/ui/SearchField'
import type { SkillSlot, SkillTag } from '@shared/assets/skillCatalog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './SkillPresentationControls.css'

const Popover = createContext<{ open: string | null; toggle: (id: string) => void; close: (id?: string) => void }>({ open: null, toggle: () => undefined, close: () => undefined })
export function SkillPresentationPopoverProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<string | null>(null)
  const toggle = useCallback((id: string) => setOpen((current) => current === id ? null : id), [])
  const close = useCallback((id?: string) => setOpen((current) => !id || current === id ? null : current), [])
  useNativeSurfaceOverlay(Boolean(open))
  useEffect(() => {
    if (!open) return
    const pointer = (event: PointerEvent) => { if (!(event.target instanceof Element) || event.target.closest('[data-skill-popover-id]')?.getAttribute('data-skill-popover-id') !== open) close() }
    document.addEventListener('pointerdown', pointer, true)
    return () => document.removeEventListener('pointerdown', pointer, true)
  }, [close, open])
  return <Popover.Provider value={{ open, toggle, close }}>{children}</Popover.Provider>
}

export function SkillPopover({ id, label, children, trigger, disabled = false }: { id: string; label: string; children: ReactNode; trigger: ReactNode; disabled?: boolean }) {
  const popover = useContext(Popover)
  const anchor = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: 0, top: 0 })
  const open = popover.open === id
  useEffect(() => () => popover.close(id), [id, popover.close])
  useLayoutEffect(() => {
    if (!open || !anchor.current || !panel.current) return
    const trigger = anchor.current, content = panel.current
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      if (content.contains(document.activeElement)) trigger.focus({ preventScroll: true })
      popover.close(id)
    }
    document.addEventListener('keydown', key, true)
    const place = () => {
      if (!anchor.current || !panel.current) return
      const bounds = anchor.current.getBoundingClientRect(), height = panel.current.offsetHeight
      setPosition({ left: Math.max(8, Math.min(bounds.left, window.innerWidth - panel.current.offsetWidth - 8)), top: bounds.bottom + height + 8 > window.innerHeight ? Math.max(8, bounds.top - height - 6) : bounds.bottom + 6 })
    }
    place(); window.addEventListener('resize', place); window.addEventListener('scroll', place, true)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null; observer?.observe(panel.current)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [id, open, popover.close])
  return <><button ref={anchor} type="button" className="skill-presentation-trigger" aria-label={label} aria-expanded={open} data-skill-popover-id={id} disabled={disabled} onClick={() => popover.toggle(id)}>{trigger}</button>{open && createPortal(<div ref={panel} role="dialog" aria-label={label} className="skill-presentation-popup" data-skill-popover-id={id} style={position} onPointerDown={(event) => event.stopPropagation()}>{children}</div>, document.body)}</>
}

function groupedSlots(slots: readonly SkillSlot[]) {
  const groups = new Map<string, { name: string; slots: SkillSlot[] }>()
  for (const slot of slots) { const group = groups.get(slot.ownerId) ?? { name: slot.ownerName, slots: [] }; group.slots.push(slot); groups.set(slot.ownerId, group) }
  return [...groups]
}

export function SkillSlotChips({ selected, slots, onRemove, disabled = false }: { selected: readonly string[]; slots: readonly SkillSlot[]; onRemove?: (id: string) => void; disabled?: boolean }) {
  const uiText = usePrototypeText()
  const missingOwnerName = uiText('未安装')
  const groups = groupedSlots(selected.map((id) => slots.find((slot) => slot.id === id) ?? { id, name: id, ownerId: 'missing', ownerName: missingOwnerName, dead: true, kind: 'ui' as const }))
  return <span className="skill-mount-chips">{groups.length ? groups.map(([id, group]) => <span className="skill-mount-chip" key={id}><span>{group.name} · </span>{group.slots.map((slot, index) => <span key={slot.id} className={slot.dead ? 'is-unavailable' : undefined}>{index > 0 && <span>/</span>}{slot.kind === 'agent' && <Cog size={12} />}{slot.name}{onRemove && <button type="button" aria-label={uiText('移除挂载 {{owner}} · {{slot}}', { owner: slot.ownerName, slot: slot.name })} data-hbs-tooltip={uiText('移除 {{owner}} · {{slot}}', { owner: slot.ownerName, slot: slot.name })} disabled={disabled} onClick={() => onRemove(slot.id)}><X size={11} /></button>}</span>)}</span>) : <span className="skill-mount-empty">{uiText('未挂载 · /skill 可呼出')}</span>}</span>
}

export function SkillSlotPicker({ id, slots, value, disabled = false, onChange, label, trigger = <Plus size={13} /> }: { id: string; slots: readonly SkillSlot[]; value: readonly string[]; disabled?: boolean; onChange: (slots: string[]) => void; label?: string; trigger?: ReactNode }) {
  const uiText = usePrototypeText()
  const resolvedLabel = label ?? uiText('挂载技能')
  const [query, setQuery] = useState('')
  const filtered = slots.filter((slot) => `${slot.ownerName} ${slot.name} ${slot.id}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
  return <SkillPopover id={id} label={resolvedLabel} disabled={disabled} trigger={trigger}>
    <SearchField autoFocus type="text" shellClassName="skill-presentation-search" aria-label={uiText('搜索槽位')} placeholder={uiText('搜索槽位')} value={query} onValueChange={setQuery} />
    <div className="skill-presentation-options">{groupedSlots(filtered).map(([owner, group]) => <section key={owner}><strong>{group.name}</strong>{group.slots.map((slot) => <button key={slot.id} type="button" role="menuitemcheckbox" aria-checked={value.includes(slot.id)} disabled={disabled || slot.dead} data-hbs-tooltip={slot.dead ? uiText('所属扩展已停用') : slot.description} onClick={() => onChange(value.includes(slot.id) ? value.filter((item) => item !== slot.id) : [...value, slot.id])}>{slot.kind === 'agent' ? <Cog size={13} /> : <Monitor size={13} />}<span>{slot.name}</span>{value.includes(slot.id) && <Check size={13} />}</button>)}</section>)}{!filtered.length && <p>{uiText('没有匹配的槽位')}</p>}</div>
  </SkillPopover>
}

export function SkillSlotChecklist({ slots, value, disabled, onChange }: { slots: readonly SkillSlot[]; value: readonly string[]; disabled?: boolean; onChange: (slots: string[]) => void }) {
  const uiText = usePrototypeText()
  return <div className="skill-slot-checklist">{groupedSlots(slots).map(([owner, group]) => <section key={owner}><strong>{group.name}</strong>{group.slots.map((slot) => <label key={slot.id}><input type="checkbox" checked={value.includes(slot.id)} disabled={disabled || slot.dead} onChange={(event) => onChange(event.target.checked ? [...value, slot.id] : value.filter((id) => id !== slot.id))} />{slot.kind === 'agent' ? <Cog size={12} /> : <Monitor size={12} />}<span>{slot.name}<small>{slot.dead ? uiText('所属扩展已停用') : slot.description}</small></span></label>)}</section>)}</div>
}

export function SkillTagPicker({ id, tags, value, disabled, onChange, onCreate }: { id: string; tags: readonly SkillTag[]; value: readonly string[]; disabled?: boolean; onChange: (ids: string[]) => void; onCreate: (name: string) => Promise<string | undefined> }) {
  const uiText = usePrototypeText()
  const [creating, setCreating] = useState(false), [name, setName] = useState('')
  const active = tags.filter((tag) => !tag.deleted)
  const selected = active.filter((tag) => value.includes(tag.id))
  return <SkillPopover id={id} label={uiText('选择技能标签')} disabled={disabled} trigger={<span className="skill-tag-label">{selected.length ? selected.map((tag) => tag.name).join(' · ') : uiText('添加标签')}</span>}>
    <div className="skill-presentation-options">{active.map((tag) => <button type="button" key={tag.id} role="menuitemcheckbox" aria-checked={value.includes(tag.id)} disabled={disabled} onClick={() => onChange(value.includes(tag.id) ? value.filter((item) => item !== tag.id) : [...value, tag.id])}><span>{tag.name}</span>{value.includes(tag.id) && <Check size={13} />}</button>)}</div>
    {creating ? <input className="skill-tag-new" autoFocus aria-label={uiText('新标签名称')} placeholder={uiText('标签名，回车创建')} value={name} disabled={disabled} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && name.trim()) { event.preventDefault(); void onCreate(name.trim()).then((tagId) => { if (tagId) { setName(''); setCreating(false); onChange([...value, tagId]) } }).catch(() => undefined) } }} /> : <button className="skill-presentation-create" type="button" onClick={() => setCreating(true)}><Plus size={13} />{uiText('新建标签…')}</button>}
  </SkillPopover>
}

export function SkillTagManager({ tags, count, disabled, onCreate, onRename, onDelete }: { tags: readonly SkillTag[]; count: (id: string) => number; disabled?: boolean; onCreate: (name: string) => Promise<unknown>; onRename: (id: string, name: string) => Promise<unknown>; onDelete: (id: string) => Promise<unknown> }) {
  const uiText = usePrototypeText()
  const [name, setName] = useState(''), [editing, setEditing] = useState<{ id: string; name: string } | null>(null), [pendingDelete, setPendingDelete] = useState<SkillTag | null>(null)
  return <div className="skill-tag-manager">{pendingDelete ? <div role="alertdialog" aria-label={uiText('删除标签')}><strong>{uiText('删除“{{name}}”？', { name: pendingDelete.name })}</strong><p>{uiText('将从所有技能移除此标签；当前目录中有 {{count}} 条技能。', { count: count(pendingDelete.id) })}</p><div><button type="button" onClick={() => setPendingDelete(null)}>{uiText('取消')}</button><button type="button" disabled={disabled} onClick={() => { void onDelete(pendingDelete.id).then(() => setPendingDelete(null)).catch(() => undefined) }}>{uiText('删除标签')}</button></div></div> : <>
    {tags.filter((tag) => !tag.deleted).map((tag) => <div key={tag.id}>{editing?.id === tag.id ? <><input aria-label={uiText('重命名标签')} value={editing.name} onChange={(event) => setEditing({ id: tag.id, name: event.target.value })} /><button type="button" disabled={disabled || !editing.name.trim()} onClick={() => { void onRename(tag.id, editing.name.trim()).then(() => setEditing(null)).catch(() => undefined) }}>{uiText('保存')}</button></> : <><span>{tag.name}</span><button type="button" disabled={disabled} onClick={() => setEditing({ id: tag.id, name: tag.name })}>{uiText('改名')}</button><button type="button" disabled={disabled} onClick={() => setPendingDelete(tag)}>{uiText('删除')}</button></>}</div>)}
    <input className="skill-tag-new" aria-label={uiText('创建标签名称')} placeholder={uiText('新标签，回车创建')} value={name} disabled={disabled} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && name.trim()) { event.preventDefault(); void onCreate(name.trim()).then(() => setName('')).catch(() => undefined) } }} />
  </>}</div>
}
