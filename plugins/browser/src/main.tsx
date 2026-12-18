// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import '../../shared/workbench-shortcuts'
import { createRoot } from 'react-dom/client'
import { listenEnvironment } from './bridge'
import { BrowserEnvironmentProvider, type BrowserEnvironment } from './environment'
import { applyPluginEnvironmentLanguageMessages } from '../../shared/plugin-i18n'
import { WorkbenchBrowserSurface } from './WorkbenchBrowserSurface'
import { browserUserApi } from './browserApi'
import './style.css'
import type { HbsBrowserPageTarget } from '@hongbaoshu/frontend-api/plugin'
function BrowserApp() {
  const [environment, setEnvironment] = useState<BrowserEnvironment>({ language: 'zh-CN', sessionId: null, workspaceId: null, workspacePath: null, nativeVisible: false, fileIconMode: 'color' })
  const [presentation, setPresentation] = useState({ visible: false, layoutKey: '' })
  useEffect(() => listenEnvironment(message => {
    if (message.channel === 'hbs:app-ready' && message.workbenchContext && typeof message.workbenchContext === 'object') setEnvironment(current => ({ ...current, ...message.workbenchContext as object }))
    if (message.channel === 'hbs:app-context' && message.context && typeof message.context === 'object') {
      const context = message.context as Record<string, unknown>
      setPresentation(current => ({ visible: typeof context.visible === 'boolean' ? context.visible : current.visible, layoutKey: typeof context.layoutKey === 'string' ? context.layoutKey : current.layoutKey }))
      if (typeof context.nativeVisible === 'boolean') setEnvironment(current => current.nativeVisible === context.nativeVisible ? current : ({ ...current, nativeVisible: context.nativeVisible as boolean }))
      const target = context.pageTarget as Partial<HbsBrowserPageTarget> | null | undefined
      if (target && typeof target.tabId === 'string' && (
        target.engine === 'embedded'
        || target.engine === 'headless' && typeof target.sessionId === 'string' && typeof target.connectionId === 'string'
        || target.engine === 'companion' && typeof target.profileId === 'string'
      )) setEnvironment(current => JSON.stringify(current.pageTarget) === JSON.stringify(target) ? current : ({ ...current, pageTarget: target as HbsBrowserPageTarget }))
    }
    if (message.channel !== 'hbs:ui-environment') return
    applyPluginEnvironmentLanguageMessages(message.language, (message as { languageMessages?: unknown }).languageMessages)
    if (typeof message.language === 'string') { setEnvironment(current => ({ ...current, language: message.language as string })); document.documentElement.lang = message.language }
    if (message.tokens && typeof message.tokens === 'object') for (const [key, value] of Object.entries(message.tokens)) if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
    if (typeof message.theme === 'string') document.documentElement.dataset.hbsTheme = message.theme
    if (message.fileIconMode === 'color' || message.fileIconMode === 'mono') setEnvironment(current => ({ ...current, fileIconMode: message.fileIconMode as 'color' | 'mono' }))
  }), [])
  return <BrowserEnvironmentProvider value={environment}><WorkbenchBrowserSurface visible={presentation.visible} layoutKey={presentation.layoutKey} userApi={browserUserApi} /></BrowserEnvironmentProvider>
}
createRoot(document.getElementById('root')!).render(<BrowserApp />)
