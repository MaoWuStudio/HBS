// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import '../../shared/workbench-shortcuts'
import { createRoot } from 'react-dom/client'
import { terminalClient, listenEnvironment, openTerminalSettings } from './bridge'
import { TerminalEnvironmentProvider } from './environment'
import { applyPluginEnvironmentLanguageMessages } from '../../shared/plugin-i18n'
import { WorkbenchTerminalSurface } from './WorkbenchTerminalSurface'

function TerminalApp() {
  const [language, setLanguage] = useState('zh-CN')
  const [context, setContext] = useState<{ workspacePath?: string | null; sessionId?: string | null; pinnedSessionId?: string | null; visible?: boolean; narrow?: boolean; openRequestId?: string; workspaceCollectionId?: string | null }>({})
  const [ready, setReady] = useState(false)
  const [narrow, setNarrow] = useState(window.innerWidth < 500)
  useEffect(() => {
    const resize = () => setNarrow(window.innerWidth < 500)
    window.addEventListener('resize', resize)
    const stop = listenEnvironment(message => {
      if (message.channel === 'hbs:app-context' && message.context && typeof message.context === 'object') setContext(current => ({ ...current, ...message.context as object }))
      if (message.channel === 'hbs:app-ready' && message.workbenchContext && typeof message.workbenchContext === 'object') {
        setContext(current => ({ ...current, ...message.workbenchContext as object }))
        setReady(true)
      }
      if (message.channel !== 'hbs:ui-environment') return
      applyPluginEnvironmentLanguageMessages(message.language, (message as { languageMessages?: unknown }).languageMessages)
      if (typeof message.language === 'string') { setLanguage(message.language); document.documentElement.lang = message.language }
      if (message.tokens && typeof message.tokens === 'object') for (const [key, value] of Object.entries(message.tokens)) {
        if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
      }
      if (typeof message.theme === 'string') document.documentElement.dataset.hbsTheme = message.theme
    })
    return () => { stop(); window.removeEventListener('resize', resize) }
  }, [])
  return <TerminalEnvironmentProvider value={{ client: terminalClient, language, workspacePath: context.workspacePath, sessionId: context.sessionId, pinnedSessionId: typeof context.pinnedSessionId === 'string' ? context.pinnedSessionId : null, contextReady: ready && typeof context.visible === 'boolean', openRequestId: typeof context.openRequestId === 'string' ? context.openRequestId : undefined, workspaceCollectionId: typeof context.workspaceCollectionId === 'string' ? context.workspaceCollectionId : null, openSettings: openTerminalSettings }}>
    <WorkbenchTerminalSurface visible={context.visible !== false} narrow={context.narrow ?? narrow} />
  </TerminalEnvironmentProvider>
}
createRoot(document.getElementById('root')!).render(<TerminalApp />)
