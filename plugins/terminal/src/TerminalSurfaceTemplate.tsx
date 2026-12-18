// SPDX-License-Identifier: MPL-2.0
import type { ReactNode } from 'react'
import { AnchoredPopup } from '../../shared/AnchoredPopup'
import { usePrototypeText } from './environment'
import './style.css'

interface MenuItem { name: ReactNode; note?: ReactNode; title?: string; disabled?: boolean; bg?: string; click?: () => void }
export interface WorkbenchSurfaceTemplateValues {
  singleTabMode?: boolean
  statusBadge?: ReactNode
  instName?: ReactNode
  instMenuOpen?: boolean
  toggleInstMenu?: () => void
  closeInstMenu?: () => void
  instances?: readonly MenuItem[]
  shellRows?: readonly MenuItem[]
  newInst?: () => void
  newInstDisabled?: boolean
  openSettings?: () => void
  showShellInfo?: boolean
  shellLabel?: ReactNode
  shellTitle?: string
  cwdLabel?: string
  interrupt?: () => void
  interruptDisabled?: boolean
  quoteOutput?: () => void
  quoteDisabled?: boolean
  clear?: () => void
  clearDisabled?: boolean
  actions?: readonly MenuItem[]
  actionsOpen?: boolean
  toggleActions?: () => void
  closeActions?: () => void
}
function Icon({ path }: { path: string }) {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
}
function Menu({ label, close, children }: { label: string; close?: () => void; children: ReactNode }) {
  return <AnchoredPopup role="menu" aria-label={label} onDismiss={close} initialFocus="button:not(:disabled)" className="hbs-terminal-menu" style={{ width: 248 }}
    onKeyDown={event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault(); event.stopPropagation()
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const at = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      items[next]?.focus()
    }}>{children}</AnchoredPopup>
}
function Items({ items }: { items?: readonly MenuItem[] }) {
  return <>{items?.map((item, index) => <button key={index} type="button" role="menuitem" disabled={item.disabled} onClick={item.click} title={item.title} style={{ background: item.bg }}>
    <span>{item.name}</span>{item.note && <small>{item.note}</small>}
  </button>)}</>
}
export function WorkbenchSurfaceTemplate({ values: v, slots }: { values: WorkbenchSurfaceTemplateValues; slots: { TerminalOutput?: ReactNode } }) {
  const t = usePrototypeText()
  return <div className="hbs-terminal-surface">
    <div className="hbs-terminal-toolbar">
      {!v.singleTabMode && (
        <div className="hbs-terminal-menu-anchor">
          <button type="button" className="hbs-terminal-instance-picker" aria-label={t('切换终端实例')} title={t('切换终端实例')} aria-haspopup="menu" aria-expanded={v.instMenuOpen} onClick={v.toggleInstMenu}>
            <Icon path="m4 17 6-6-6-6M12 19h8" /><span>{v.instName}</span><Icon path="m6 9 6 6 6-6" />
          </button>
          {v.instMenuOpen && <Menu label={t('终端实例')} close={v.closeInstMenu}>
            <Items items={v.instances} />
            <button type="button" role="menuitem" disabled={v.newInstDisabled} onClick={v.newInst}>{t('新建终端')}</button>
            {!!v.shellRows?.length && <><div className="hbs-terminal-menu-label">{t('用其他 Shell 新建')}</div><Items items={v.shellRows} /></>}
            <div role="separator" /><button type="button" role="menuitem" onClick={v.openSettings}>{t('设置默认 Shell…')}</button>
          </Menu>}
        </div>
      )}
      <div className="hbs-terminal-info">
        {v.showShellInfo && <><span className="hbs-terminal-shell" title={v.shellTitle}>{v.shellLabel}</span><span className="hbs-terminal-cwd" title={v.cwdLabel}>{v.cwdLabel}</span>{v.singleTabMode && v.statusBadge}</>}
      </div>
      <button type="button" className="hbs-terminal-icon" aria-label={t('发送 Ctrl+C')} title={t('中断当前命令（Ctrl+C）')} disabled={v.interruptDisabled} onClick={v.interrupt}><Icon path="M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M5.6 5.6l12.8 12.8" /></button>
      <button type="button" className="hbs-terminal-icon" aria-label={t('引用到会话')} title={t('引用到会话')} disabled={v.quoteDisabled} onClick={v.quoteOutput}><Icon path="M4 5h6v7H4zM10 12c0 4-2 6-5 7M14 5h6v7h-6zM20 12c0 4-2 6-5 7" /></button>
      <button type="button" className="hbs-terminal-icon" aria-label={t('清屏')} title={t('清屏 · 保留实例与日志')} disabled={v.clearDisabled} onClick={v.clear}><Icon path="M19 20H8.5L3 14.5 12.5 5l6.5 6.5zM14 20 7 13" /></button>
      <div className="hbs-terminal-menu-anchor">
        <button type="button" className="hbs-terminal-icon" aria-label={t('终端操作')} title={t('终端操作')} aria-haspopup="menu" aria-expanded={v.actionsOpen} onClick={v.toggleActions}><Icon path="M4 12h1M11.5 12h1M19 12h1" /></button>
        {v.actionsOpen && <Menu label={t('终端操作')} close={v.closeActions}>
          <Items items={v.actions} />
          {v.singleTabMode && !!v.shellRows?.length && <><div role="separator" /><div className="hbs-terminal-menu-label">{t('用其他 Shell 新建')}</div><Items items={v.shellRows} /></>}
          {v.singleTabMode && <><div role="separator" /><button type="button" role="menuitem" onClick={v.openSettings}>{t('设置默认 Shell…')}</button></>}
        </Menu>}
      </div>
    </div>
    <div className="hbs-terminal-output">{slots.TerminalOutput}</div>
  </div>
}
