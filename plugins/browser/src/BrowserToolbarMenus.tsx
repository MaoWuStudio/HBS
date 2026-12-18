// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Crosshair, MoreHorizontal, MousePointer2, Pencil } from 'lucide-react'
import type { HbsBrowserSearchEngine } from '@hongbaoshu/frontend-api/plugin'
import { AnchoredPopup } from '../../shared/AnchoredPopup'
import { useNativeSurfaceOverlay, usePrototypeText } from './environment'
import type { BrowserUserPreferences } from './types'
import type { WorkbenchSurfaceTemplateValues } from './WorkbenchSurfaceTemplate'
import { BrowserLibraryMenus } from './BrowserLibraryMenus'
import { BrowserExtensionsMenu } from './BrowserExtensionsMenu'
import './BrowserToolbarMenus.css'

const SEARCH_ENGINES: readonly { id: HbsBrowserSearchEngine; label: string }[] = [
  { id: 'bing', label: 'Bing' },
  { id: 'google', label: 'Google' },
  { id: 'baidu', label: '百度' },
  { id: 'duckduckgo', label: 'DuckDuckGo' },
]

function menuKeys(event: KeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!items.length) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus()
}
export function BrowserMenuPopup({ label, close, children, focus = false, width = 260 }: { label: string; close: () => void; children: ReactNode; focus?: boolean; width?: CSSProperties['width'] }) {
  return <AnchoredPopup className="hbs-browser-menu" role="menu" aria-label={label} onDismiss={close} initialFocus={focus ? 'button:not(:disabled)' : undefined} onKeyDown={menuKeys} style={{ width, top: 28, right: 0 }}>{children}</AnchoredPopup>
}
export function BrowserToolbarMenus({ values: v, mode, disabled, busy, close, extra, openSettings, visible, preferences, presetAuto = true, onUpdatePreferences, onOpenDevTools, onExternalAuthHandoff, externalAuthDisabled = false }: {
  values: WorkbenchSurfaceTemplateValues; mode: string; disabled: boolean; busy: boolean; close: () => void; extra: ReactNode
  openSettings: () => void; visible: boolean
  preferences?: BrowserUserPreferences | null
  presetAuto?: boolean
  onUpdatePreferences?: (patch: Partial<Omit<BrowserUserPreferences, 'downloadDirectory' | 'unavailable'>>) => void
  onOpenDevTools?: () => void
  onExternalAuthHandoff?: () => void
  externalAuthDisabled?: boolean
}) {
  const t = usePrototypeText(), [actions, setActions] = useState(false)
  const [library, setLibrary] = useState<'downloads' | 'history' | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  useEffect(() => { if (!visible || v.moreOpen) setActions(false) }, [visible, v.moreOpen])
  useEffect(() => { if (!visible || v.moreOpen || actions) setLibrary(null) }, [visible, v.moreOpen, actions])
  useEffect(() => { if (!visible || !v.moreOpen) setSearchOpen(false) }, [visible, v.moreOpen])
  const openLibrary = (view: 'downloads' | 'history') => { close(); setActions(false); setLibrary(view) }
  useNativeSurfaceOverlay(actions)
  const modes = [{ id: 'browse', name: '浏览', Icon: MousePointer2, action: v.mBrowse }, { id: 'inspect', name: '检查', Icon: Crosshair, action: v.mInspect }, { id: 'annotate', name: '批注', Icon: Pencil, action: v.mAnno }]
  const current = modes.find(item => item.id === mode) ?? (mode === 'region' ? { name: '框选网页区域', Icon: Crosshair } : modes[0])
  const currentEngine = SEARCH_ENGINES.find(item => item.id === preferences?.searchEngine)
  return <>
    <div data-web-pop="actions" className="hbs-browser-toolbar-anchor">
      <button type="button" className="hbs-browser-toolbar-action" aria-label={t('网页操作')} aria-description={t(current.name)} title={t('网页操作')} aria-haspopup="menu" aria-expanded={actions} disabled={disabled} onClick={() => { close(); setActions(!actions) }} onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); close(); setActions(true) } }}>
        <current.Icon size={14} aria-hidden="true" /><span>{t(current.name)}</span><ChevronDown size={11} aria-hidden="true" />
      </button>
      {actions && <BrowserMenuPopup label={t('网页操作')} close={() => setActions(false)} focus width="max-content">
        {modes.map(({ id, name, Icon, action }) => <button key={id} type="button" role="menuitemradio" aria-checked={mode === id} disabled={busy || !!v.headless} onClick={event => { setActions(false); action?.click?.(event) }}><Icon size={14} aria-hidden="true" /><span>{t(name)}</span>{mode === id && <Check size={13} aria-hidden="true" />}</button>)}
      </BrowserMenuPopup>}
    </div>
    <BrowserLibraryMenus visible={visible} open={library} onOpen={openLibrary} onClose={() => setLibrary(null)} openSettings={openSettings} />
    {!v.headless && <BrowserExtensionsMenu visible={visible} closeSignal={Boolean(v.moreOpen || actions || library)} onOpen={() => { close(); setActions(false); setLibrary(null) }} />}
    <div data-web-pop="more" className="hbs-browser-toolbar-anchor">
      <button type="button" className="hbs-browser-toolbar-action is-icon" aria-label={t('更多')} title={t('更多')} aria-haspopup="menu" aria-expanded={v.moreOpen} onClick={v.toggleMore} onKeyDown={event => { if (event.key === 'ArrowDown' && !v.moreOpen) { event.preventDefault(); v.toggleMore?.(event) } }}><MoreHorizontal size={16} aria-hidden="true" /></button>
      {v.moreOpen && <BrowserMenuPopup label={t('更多')} close={close} focus>
        {!v.webWide && !v.headless && (
          <button
            type="button"
            role="menuitem"
            disabled={disabled || Boolean(v.navigationDisabled || v.webForwardDisabled)}
            onClick={event => {
              close()
              v.webForward?.(event)
            }}
          >
            {t('前进')}
          </button>
        )}
        {extra}
        {!v.headless && <>
          <button type="button" role="menuitem" onClick={v.mnOpenFile}>{t('打开本地文件…')}</button>
          <button type="button" role="menuitem" disabled={disabled} onClick={v.mnShot}>{t('保存截图')}</button>
          {onExternalAuthHandoff && (
            <button
              type="button"
              role="menuitem"
              disabled={disabled || externalAuthDisabled}
              onClick={() => {
                close()
                onExternalAuthHandoff()
              }}
            >
              {t('外部 Chrome 登录并返回')}
            </button>
          )}
          {onOpenDevTools && <button type="button" role="menuitem" disabled={disabled} onClick={() => { close(); onOpenDevTools() }}>
            {t('开发者工具 (Chrome DevTools)')}
          </button>}
          <button type="button" role="menuitem" aria-expanded={v.vpOpen} onClick={event => { setSearchOpen(false); v.toggleVp?.(event) }}><span>{t('页面尺寸')}</span><small>{v.vpName}</small><ChevronRight size={12} aria-hidden="true" /></button>
          {v.vpOpen && <div className="hbs-browser-menu-options" role="group" aria-label={t('页面尺寸')}>
            {v.vps?.map((item, index) => <button key={index} type="button" role="menuitemradio" aria-checked={item.on} disabled={disabled} onClick={item.click}><span>{item.name}</span>{item.on && <Check size={13} aria-hidden="true" />}</button>)}
            {onUpdatePreferences && <button type="button" role="menuitemcheckbox" aria-checked={Boolean(preferences?.autoFitWidth)} disabled={disabled || !presetAuto} onClick={() => onUpdatePreferences({ autoFitWidth: !preferences?.autoFitWidth })}><span>{t('自动缩宽桌面宽页')}</span>{preferences?.autoFitWidth && <Check size={13} aria-hidden="true" />}</button>}
          </div>}
          {!!v.devServers?.length && <><button type="button" role="menuitem" aria-expanded={v.subIsDev} onClick={event => { setSearchOpen(false); v.subDev?.(event) }}><span>{t('启动开发服务器')}</span><ChevronRight size={12} aria-hidden="true" /></button>{v.subIsDev && <div className="hbs-browser-menu-options">{v.devServers.map((server, index) => <button key={index} type="button" role="menuitem" onClick={server.run}><span>{server.name}</span><small>{server.port}</small></button>)}</div>}</>}
        </>}
        <div role="separator" />
        <button type="button" role="menuitem" onClick={() => openLibrary('history')}>{t('历史记录')}</button>
        <button type="button" role="menuitem" onClick={openSettings}>{t('浏览器设置')}</button>
        {!v.headless && <>
          <div role="separator" />
          {onUpdatePreferences && <>
            <button type="button" role="menuitem" aria-expanded={searchOpen} onClick={() => setSearchOpen(open => !open)}><span>{t('默认搜索引擎')}</span><small>{currentEngine ? t(currentEngine.label) : t('正在读取…')}</small><ChevronRight size={12} aria-hidden="true" /></button>
            {searchOpen && <div className="hbs-browser-menu-options" role="group" aria-label={t('默认搜索引擎')}>
              {SEARCH_ENGINES.map(engine => (
                <button key={engine.id} type="button" role="menuitemradio" aria-checked={preferences?.searchEngine === engine.id} onClick={() => { setSearchOpen(false); onUpdatePreferences({ searchEngine: engine.id }) }}>
                  <span>{t(engine.label)}</span>
                  {preferences?.searchEngine === engine.id && <Check size={13} aria-hidden="true" />}
                </button>
              ))}
            </div>}
          </>}
          <button type="button" role="menuitemcheckbox" aria-checked={v.openInPanel} onClick={v.toggleOpenInPanel}><span>{t('在浏览器面板中打开链接')}</span>{v.openInPanel && <Check size={13} aria-hidden="true" />}</button>
          <button type="button" role="menuitem" onClick={v.mnAllow}>{t('允许访问的站点…')}</button>
          <button type="button" role="menuitem" aria-expanded={v.subIsKeep} onClick={event => { setSearchOpen(false); v.subKeep?.(event) }}><span>{t('会话保持')}</span><small>{v.keepName}</small><ChevronRight size={12} aria-hidden="true" /></button>
          {v.subIsKeep && <div className="hbs-browser-menu-options">{v.keeps?.map((item, index) => <button key={index} type="button" role="menuitemradio" aria-checked={item.on} title={typeof item.note === 'string' ? item.note : undefined} onClick={item.click}><span>{item.name}</span>{item.on && <Check size={13} aria-hidden="true" />}</button>)}</div>}
          <button type="button" role="menuitem" onClick={v.mnClear}>{t('清除浏览数据')}</button>
        </>}
      </BrowserMenuPopup>}
    </div>
  </>
}
