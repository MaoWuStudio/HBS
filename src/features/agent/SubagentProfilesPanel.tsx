// SPDX-License-Identifier: MPL-2.0
import { useSectionDraft } from '@/features/configuration/sectionDrafts'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ListChecks, Plus } from 'lucide-react'
import type { SubagentProfile } from '@shared/agents/subagentProfiles'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './SubagentProfilesPanel.css'

interface SubagentProfilesPanelProps {
  profiles: readonly SubagentProfile[]
  selected?: SubagentProfile
  canCreate: boolean
  available: (profile: SubagentProfile) => boolean
  modelName: (profile: SubagentProfile) => string
  onSelect: (id: string) => void
  onCreate: () => void
  onEdit: (id: string, update: Partial<SubagentProfile>) => void
  onEnabled: (ids: readonly string[], enabled: boolean) => void
  onDelete: (ids: readonly string[]) => Promise<boolean>
}

function InlineField({ value, label, placeholder, multiline, onCommit }: {
  value: string; label: string; placeholder?: string; multiline?: boolean; onCommit: (value: string) => void
}) {
  const text = usePrototypeText()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  const cancelled = useRef(false)
  const finish = () => {
    setEditing(false)
    const next = multiline ? draft : draft.trim()
    if (!cancelled.current && (multiline || next) && next !== value) onCommit(next)
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault(); cancelled.current = true; setEditing(false)
    } else if (event.key === 'Enter' && (!multiline || event.ctrlKey || event.metaKey)) {
      event.preventDefault(); event.currentTarget.blur()
    }
  }
  const className = `hbs-subagents__inline ${multiline ? 'hbs-subagents__description' : 'hbs-subagents__name'}`
  return editing
    ? multiline
      ? <textarea autoFocus className={className} aria-label={label} value={draft} onChange={event => setDraft(event.currentTarget.value)} onBlur={finish} onKeyDown={keyDown} />
      : <input autoFocus className={className} aria-label={label} value={draft} onFocus={event => event.currentTarget.select()} onChange={event => setDraft(event.currentTarget.value)} onBlur={finish} onKeyDown={keyDown} />
    : <button type="button" className={className} aria-label={label} data-hbs-tooltip={text('点击编辑')} data-empty={!value} onClick={() => { setDraft(value); cancelled.current = false; setEditing(true) }}>{value || placeholder}</button>
}

export function SubagentProfilesPanel({ profiles, selected, canCreate, available, modelName, onSelect, onCreate, onEdit, onEnabled, onDelete }: SubagentProfilesPanelProps) {
  const text = usePrototypeText()
  const [managing, setManaging] = useSectionDraft('managing', false)
  const [checked, setChecked] = useSectionDraft<readonly string[]>('checked', [])
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const list = listRef.current
    const row = list?.querySelector<HTMLElement>('[data-selected="true"]')
    if (!list || !row) return
    const viewport = list.getBoundingClientRect(), item = row.getBoundingClientRect()
    if (item.top < viewport.top) list.scrollTop += item.top - viewport.top
    else if (item.bottom > viewport.bottom) list.scrollTop += item.bottom - viewport.bottom
  }, [selected?.id])
  const editable = profiles.filter(profile => !profile.extensionAgent)
  const chosen = checked.filter(id => editable.some(profile => profile.id === id))
  const allChecked = editable.length > 0 && chosen.length === editable.length
  const toggleChecked = (id: string) => setChecked(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  return <section className="hbs-subagents" aria-label={text('子智能体配置')}>
    <div className="hbs-subagents__toolbar">
      <span className="hbs-subagents__caption">{text('已配置')}</span>
      <button type="button" className="hbs-subagents__icon" aria-label={text('新建子智能体')} data-hbs-tooltip={text('新建子智能体')} disabled={!canCreate} onClick={onCreate}><Plus size={16} /></button>
      <button type="button" className="hbs-subagents__icon" aria-label={text(managing ? '完成管理' : '管理配置')} data-hbs-tooltip={text(managing ? '完成管理' : '管理配置')} aria-pressed={managing} disabled={!editable.length && !managing} onClick={() => { setManaging(!managing); setChecked([]) }}><ListChecks size={16} /></button>
    </div>
    {managing && <div className="hbs-subagents__batch" role="group" aria-label={text('批量管理子智能体')}>
      <label><input type="checkbox" checked={allChecked} ref={element => { if (element) element.indeterminate = chosen.length > 0 && !allChecked }} onChange={() => setChecked(allChecked ? [] : editable.map(profile => profile.id))} />{text('全选')}</label>
      <span className="hbs-subagents__spacer" />
      <button type="button" disabled={!chosen.length} onClick={() => onEnabled(chosen, true)}>{text('启用')}</button>
      <button type="button" disabled={!chosen.length} onClick={() => onEnabled(chosen, false)}>{text('停用')}</button>
      <button type="button" className="hbs-subagents__delete" disabled={!chosen.length} onClick={() => { void onDelete(chosen).then(deleted => { if (deleted) { setChecked([]); if (chosen.length === editable.length) setManaging(false) } }) }}>{text('删除')}</button>
    </div>}
    <div className="hbs-subagents__list" ref={listRef} role="list" aria-label={text('子智能体列表')}>
      {profiles.map(profile => {
        const status = text(!profile.enabled ? '已停用' : !available(profile) ? '人格预设不可用' : '可派遣')
        const active = profile.id === selected?.id
        return <div className="hbs-subagents__row" key={profile.id} role="listitem" data-selected={active}>
          {managing && !profile.extensionAgent && <input type="checkbox" aria-label={text('选择 {{name}}', { name: profile.name })} checked={chosen.includes(profile.id)} onChange={() => toggleChecked(profile.id)} />}
          <button type="button" className="hbs-subagents__select" aria-current={active ? 'true' : undefined} onClick={() => managing && !profile.extensionAgent ? toggleChecked(profile.id) : onSelect(profile.id)}>
            <span className="hbs-subagents__kind">{profile.extensionAgent ? text('插件') : 'API'}</span>
            <span className="hbs-subagents__row-name" title={profile.name}>{profile.name}</span>
            <span className="hbs-subagents__meta">{modelName(profile)} · {profile.enabled && available(profile) ? text(profile.permissionMode === 'request' ? '请求批准' : profile.permissionMode === 'approve_for_me' ? '帮我批准' : '跟随父会话权限') : status}</span>
          </button>
          {!profile.extensionAgent && <button type="button" className="hbs-subagents__switch" role="switch" aria-label={text('启用 {{name}}', { name: profile.name })} aria-checked={profile.enabled} onClick={() => onEnabled([profile.id], !profile.enabled)}><span /></button>}
          <span className="hbs-subagents__dot" role="img" aria-label={status} title={status} data-ready={available(profile)} />
        </div>
      })}
      {!profiles.length && <p className="hbs-subagents__empty">{text('暂无子智能体，点击 + 新建。')}</p>}
    </div>
    {selected && <div className="hbs-subagents__detail" key={selected.id}>
      <div className="hbs-subagents__heading">
        {selected.extensionAgent ? <span className="hbs-subagents__name">{selected.name}</span> : <InlineField value={selected.name} label={text('子智能体名称')} onCommit={name => onEdit(selected.id, { name })} />}
        <span className="hbs-subagents__badge">{selected.extensionAgent?.packageId ?? text('API 型')}</span>
      </div>
      <div className="hbs-subagents__caption">{text('派遣说明 · 主智能体据此选择何时使用')}</div>
      {selected.extensionAgent ? <p className="hbs-subagents__description">{selected.description}</p> : <InlineField value={selected.description} label={text('派遣说明')} placeholder={text('说明适合派遣的任务和期望交付的结果…')} multiline onCommit={description => onEdit(selected.id, { description })} />}
    </div>}
  </section>
}
