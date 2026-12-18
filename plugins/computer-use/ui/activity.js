// SPDX-License-Identifier: MPL-2.0
import {
  applyPluginEnvironmentLanguageMessages,
  ensurePluginLocaleLoaded,
  isPluginLocaleLoaded,
  resolvePluginLocale,
  translatePluginText,
} from '../../shared/plugin-i18n'

const COMPUTER_USE_ENGLISH = {
  '桌面控制已就绪': 'Desktop Control Ready',
  '当会话操控本机窗口时，标题栏状态胶囊与对话时间线会实时展示当前步骤，并支持随时暂停、继续或结束操控。':
    'While a conversation controls native windows, the titlebar status pill and chat timeline show live steps and let you pause, resume, or stop at any time.',
  '空闲': 'Idle',
  '正在操控桌面': 'Controlling desktop',
  '已暂停': 'Paused',
}

let latestContext = null

function applyThemeTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return
  for (const key of ['--surface-1', '--text-primary', '--text-secondary', '--border-subtle', '--danger']) {
    if (typeof tokens[key] === 'string') {
      document.documentElement.style.setProperty(key, tokens[key])
    }
  }
}

function renderComputerUsePlaceholder(main, rawLocale) {
  const locale = resolvePluginLocale(rawLocale)
  document.documentElement.lang = locale
  main.replaceChildren()
  const card = document.createElement('div')
  card.className = 'hbs-cu-card'
  const heading = document.createElement('strong')
  heading.textContent = translatePluginText(locale, '桌面控制已就绪', COMPUTER_USE_ENGLISH)
  const meta = document.createElement('p')
  meta.className = 'hbs-cu-meta'
  meta.textContent = translatePluginText(
    locale,
    '当会话操控本机窗口时，标题栏状态胶囊与对话时间线会实时展示当前步骤，并支持随时暂停、继续或结束操控。',
    COMPUTER_USE_ENGLISH,
  )
  card.append(heading, meta)
  main.append(card)
  if (!isPluginLocaleLoaded(locale)) {
    void ensurePluginLocaleLoaded(locale).then(() => {
      if (main.isConnected && document.documentElement.lang === locale && !latestContext?.session) {
        renderComputerUsePlaceholder(main, locale)
      }
    })
  }
}

function renderComputerUseContext(main, context) {
  if (!context || typeof context !== 'object') return
  applyThemeTokens(context.theme)
  const session = context.session
  const locale = resolvePluginLocale(context.locale || document.documentElement.lang)
  document.documentElement.lang = locale
  if (!session || typeof session !== 'object') {
    renderComputerUsePlaceholder(main, locale)
    return
  }
  if (!isPluginLocaleLoaded(locale)) {
    void ensurePluginLocaleLoaded(locale).then(() => {
      if (main.isConnected && document.documentElement.lang === locale) {
        renderComputerUseContext(main, { ...context, locale })
      }
    })
  }
  const text = (cn) => translatePluginText(locale, cn, COMPUTER_USE_ENGLISH)
  main.replaceChildren()
  const card = document.createElement('div')
  card.className = 'hbs-cu-card'
  const heading = document.createElement('strong')
  const statusLabels = {
    idle: text('空闲'),
    running: text('正在操控桌面'),
    paused: text('已暂停'),
  }
  heading.textContent = `${statusLabels[session.status] ?? session.status}${session.targetWindowTitle ? ` · ${session.targetWindowTitle}` : ''}`
  card.append(heading)
  if (typeof session.activeStepTitle === 'string' && session.activeStepTitle) {
    const step = document.createElement('p')
    step.className = 'hbs-cu-meta'
    step.textContent = session.activeStepTitle
    card.append(step)
  }
  if (typeof session.error === 'string' && session.error) {
    const err = document.createElement('p')
    err.className = 'hbs-cu-error'
    err.textContent = session.error
    card.append(err)
  }
  main.append(card)
}

window.addEventListener('message', (event) => {
  if (event.source !== parent || !event.data || typeof event.data !== 'object') return
  const main = document.querySelector('main')
  if (event.data.channel === 'hbs:ui-environment') {
    applyThemeTokens(event.data.tokens)
    applyPluginEnvironmentLanguageMessages(event.data.language, event.data.languageMessages)
    const language = typeof event.data.language === 'string' ? event.data.language : undefined
    if (main) {
      if (latestContext?.session) {
        renderComputerUseContext(main, { ...latestContext, locale: language ?? latestContext.locale })
      } else {
        renderComputerUsePlaceholder(main, language)
      }
    }
    return
  }
  if (event.data.channel === 'hbs:app-context') {
    latestContext = event.data.context
    if (main) renderComputerUseContext(main, event.data.context)
  }
})
