// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import '../../shared/workbench-shortcuts'
import { createRoot } from 'react-dom/client'
import { DiffApp } from './DiffApp'
import { DiffEnvironmentProvider, type DiffAppContext } from './environment'
import { applyPluginEnvironmentLanguageMessages } from '../../shared/plugin-i18n'
import { gitReviewClient, workbenchAction, listenEnvironment } from './bridge'

import type { FileIconMode } from '../../shared/FileTypeIcon'

function App() {
  const [fileIconMode, setFileIconMode] = useState<FileIconMode>('color')
  const [language, setLanguage] = useState('zh-CN')
  const [theme, setTheme] = useState('light')
  const [context, setContext] = useState<DiffAppContext>({})
  useEffect(() => listenEnvironment(message => {
    const projected = message.channel === 'hbs:app-ready' ? message.workbenchContext : message.channel === 'hbs:app-context' ? message.context : undefined
    if (projected && typeof projected === 'object') setContext(projected as DiffAppContext)
    if (message.channel !== 'hbs:ui-environment') return
    setFileIconMode(message.fileIconMode === 'mono' ? 'mono' : 'color')
    applyPluginEnvironmentLanguageMessages(message.language, (message as { languageMessages?: unknown }).languageMessages)
    if (typeof message.language === 'string') { setLanguage(message.language); document.documentElement.lang = message.language }
    if (typeof message.theme === 'string') setTheme(message.theme)
    if (message.tokens && typeof message.tokens === 'object') for (const [key, value] of Object.entries(message.tokens)) {
      if (key.startsWith('--') && typeof value === 'string') document.documentElement.style.setProperty(key, value)
    }
  }), [])
  return <DiffEnvironmentProvider value={{ client: gitReviewClient, action: workbenchAction, context, language, theme, fileIconMode }}><DiffApp /></DiffEnvironmentProvider>
}
createRoot(document.getElementById('root')!).render(<App />)
