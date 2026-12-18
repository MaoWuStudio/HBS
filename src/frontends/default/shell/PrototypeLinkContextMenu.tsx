// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { ActionMenu, contextMenuAnchor, isContextMenuKey } from '@/components/ui/ActionMenu'
import type { PopupAnchor } from '@/components/ui/AnchoredPopup'
import { useNavigate } from 'react-router-dom'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { openBrowserWorkbench } from '@/features/browser/browserWorkbenchBridge'
import { usePrototypeUi } from './PrototypeUi'

interface LinkTarget { anchor: PopupAnchor; url: string; text: string; host: string; sessionId: string | null }

/** Renderer links share one user menu; embedded web pages keep their own owner. */
export function PrototypeLinkContextMenu() {
  const { t } = useI18n(), ui = usePrototypeUi(), navigate = useNavigate()
  const [target, setTarget] = useState<LinkTarget>()
  useEffect(() => {
    const open = (event: MouseEvent | KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event instanceof KeyboardEvent && !isContextMenuKey(event)) return
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
      const href = anchor?.getAttribute('href')
      if (!anchor || !href) return
      let url: URL
      try { url = new URL(href) } catch { return }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return
      event.preventDefault(); event.stopPropagation()
      const owner = anchor.closest<HTMLElement>('[data-hbs-link-session]')
      const position = event instanceof MouseEvent ? contextMenuAnchor(event, anchor) : anchor
      setTarget({ anchor: position, url: href, text: anchor.innerText || anchor.textContent || href, host: url.hostname,
        sessionId: owner ? owner.dataset.hbsLinkSession || null : useWorkbenchStore.getState().currentSessionId,
      })
    }
    document.addEventListener('contextmenu', open, true)
    document.addEventListener('keydown', open, true)
    return () => {
      document.removeEventListener('contextmenu', open, true)
      document.removeEventListener('keydown', open, true)
    }
  }, [])
  if (!target) return null
  const run = (action: () => Promise<unknown>) => {
    void Promise.resolve().then(action).catch(() => ui.notify(t('prototype.chat.linkActionFailed'), 'error'))
  }
  const internal = async () => {
    const state = useWorkbenchStore.getState()
    if (!state.builtinModules.modules.browser) throw new Error('browser_module_disabled')
    state.openWorkbenchSurface('browser'); navigate('/')
    const result = await openBrowserWorkbench({ url: target.url, sessionId: target.sessionId })
    if (result.lastError) throw new Error(result.lastError)
  }
  return <ActionMenu anchor={target.anchor} name={target.host} heading screenLabel="文件右键菜单"
    onDismiss={() => setTarget(undefined)} items={[
    {label:t('prototype.chat.linkOpenPanel'),click:()=>run(internal)},
    {label:t('prototype.chat.linkOpenExternal'),click:()=>run(async()=>{if(!window.workbench?.browserWorkbenchOpenExternalLink)throw new Error('unavailable');await window.workbench.browserWorkbenchOpenExternalLink({url:target.url})})},
    {sep:true,label:t('prototype.chat.linkCopyAddress'),click:()=>run(()=>navigator.clipboard.writeText(target.url))},
    {label:t('prototype.chat.linkCopyText'),click:()=>run(()=>navigator.clipboard.writeText(target.text))},
    {sep:true,label:t('prototype.chat.linkSaveAs'),click:()=>run(async()=>{if(!window.workbench?.browserWorkbenchSaveLink)throw new Error('unavailable');const saved=await window.workbench.browserWorkbenchSaveLink({url:target.url});if(saved)ui.notify(t('prototype.chat.linkSaved'),'info')})},
  ]}/>
}
