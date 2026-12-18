// SPDX-License-Identifier: MPL-2.0
import { renderBrowserControlActivity, renderBrowserControlPlaceholder } from '../../shared/browser-activity'
import { applyPluginEnvironmentLanguageMessages } from '../../shared/plugin-i18n'

let latestContext = null

window.addEventListener('message', (event) => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const main = document.querySelector('main')
  if (!main) return
  if (event.data.channel === 'hbs:ui-environment') {
    applyPluginEnvironmentLanguageMessages(event.data.language, event.data.languageMessages)
    const language = typeof event.data.language === 'string' ? event.data.language : undefined
    if (latestContext?.session) {
      renderBrowserControlActivity(main, { ...latestContext, locale: language ?? latestContext.locale })
    } else {
      renderBrowserControlPlaceholder(main, language)
    }
    return
  }
  if (event.data.channel === 'hbs:app-context') {
    latestContext = event.data.context
    renderBrowserControlActivity(main, event.data.context)
  }
})
