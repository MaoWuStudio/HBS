// SPDX-License-Identifier: MPL-2.0
import { useRef, useState, type ReactNode } from 'react'
import { Folder, Info, ListFilter } from 'lucide-react'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from './PrototypeUi'
import { updateSidebarOrganization, useSidebarOrganization } from './sidebarOrganization'

export function SidebarIconButton({ label, shortcut, children, onClick, pressed, disabled }: { label: string; shortcut?: string; children: ReactNode; onClick: () => void; pressed?: boolean; disabled?: boolean }) {
  return <button type="button" className="hbs-sidebar-icon" aria-label={label} data-hbs-tooltip={label} data-hbs-tooltip-shortcut={shortcut || undefined} aria-pressed={pressed} disabled={disabled} onClick={event => { event.stopPropagation(); onClick() }}>{children}</button>
}

export function SidebarSettings({ onNewProject }: { onNewProject?: () => void }) {
  const text = usePrototypeText(), ui = usePrototypeUi(), preferences = useSidebarOrganization()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLSpanElement>(null)
  const update = (operation: Parameters<typeof updateSidebarOrganization>[0]) => {
    try { updateSidebarOrganization(operation); return true } catch (error) { ui.notify(String(error), 'error'); return false }
  }
  return <span className="hbs-sidebar-popup-anchor" ref={trigger}>
    <SidebarIconButton label={text('整理侧栏')} onClick={() => setOpen(!open)} pressed={open}><ListFilter /></SidebarIconButton>
    {open && <AnchoredPopup className="hbs-sidebar-popup" style={{ width: 228 }} role="dialog" aria-label={text('整理侧栏')} initialFocus="input" onDismiss={() => setOpen(false)}>
      <fieldset><legend>{text('显示方式')}</legend>{([['projects', '按工作区显示'], ['combined', '合并显示']] as const).map(([value, label]) => <label key={value}><input type="radio" name="sidebar-view" checked={preferences.view === value} onChange={() => update(current => ({ ...current, view: value }))} /><Folder size={15} />{text(label)}</label>)}</fieldset>
      <fieldset><legend>{text('对话排序')}</legend>{([['recent', '最近更新'], ['manual', '手动排序']] as const).map(([value, label]) => <label key={value}><input type="radio" name="sidebar-sort" checked={preferences.sort === value} onChange={() => update(current => ({ ...current, sort: value }))} />{text(label)}</label>)}</fieldset>
      {onNewProject && <button type="button" className="hbs-sidebar-popup-action" onClick={() => { setOpen(false); onNewProject() }}><Folder size={16} />{text('新建工作区')}</button>}
      <span className="hbs-sidebar-organization-info" tabIndex={0} aria-label={text('分类只调整侧栏位置，工作目录保持不变。')} data-hbs-tooltip={text('分类只调整侧栏位置，工作目录保持不变。')}><Info size={14} /></span>
    </AnchoredPopup>}
  </span>
}
