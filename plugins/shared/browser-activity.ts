// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserControlSession } from '@hongbaoshu/frontend-api/plugin'
import { ensurePluginLocaleLoaded, isPluginLocaleLoaded, resolvePluginLocale, translatePluginText } from './plugin-i18n'
import './browser-activity.css'

const BROWSER_ACTIVITY_ENGLISH: Readonly<Record<string, string>> = {
  '请在当前会话的浏览器面板查看活动。': 'View activity in the current conversation’s Browser panel.',
  '正在操作': 'Running',
  '已完成': 'Completed',
  '等待处理': 'Waiting',
  '结果待确认': 'Outcome unknown',
  '操作失败': 'Failed',
  '已连接': 'Connected',
  '会话已结束': 'Session ended',
  '最近观测到的标签页': 'Last observed tabs',
  '尚未收到标签页观测结果。': 'No tab observations yet.',
  '最近截图': 'Last screenshot',
  '无头浏览器最近截图': 'Last headless browser screenshot',
  '执行截图操作后，这里会显示页面预览。': 'A preview appears here after a screenshot operation.',
}

export function renderBrowserControlPlaceholder(main: HTMLElement, locale?: string) {
  const resolved = resolvePluginLocale(locale)
  document.documentElement.lang = resolved
  main.replaceChildren()
  const paragraph = document.createElement('p')
  paragraph.textContent = translatePluginText(resolved, '请在当前会话的浏览器面板查看活动。', BROWSER_ACTIVITY_ENGLISH)
  main.append(paragraph)
  if (!isPluginLocaleLoaded(resolved)) {
    void ensurePluginLocaleLoaded(resolved).then(() => {
      if (main.isConnected && document.documentElement.lang === resolved) {
        renderBrowserControlPlaceholder(main, resolved)
      }
    })
  }
}

/** One presentation source, independently bundled into both installed packages. */
export function renderBrowserControlActivity(
  main: HTMLElement,
  context: { session?: HbsBrowserControlSession; locale?: string; theme?: Record<string, string> },
) {
  const session = context?.session
  if (!session || !Array.isArray(session.tabs) || typeof session.activity?.action !== 'string') return
  const locale = resolvePluginLocale(context.locale || document.documentElement.lang)
  document.documentElement.lang = locale
  if (!isPluginLocaleLoaded(locale)) {
    void ensurePluginLocaleLoaded(locale).then(() => {
      if (main.isConnected && document.documentElement.lang === locale) {
        renderBrowserControlActivity(main, { ...context, locale })
      }
    })
  }
  const text = (chinese: string) => translatePluginText(locale, chinese, BROWSER_ACTIVITY_ENGLISH)
  for (const key of ['--surface-1', '--text-primary', '--text-secondary', '--border-subtle', '--danger']) {
    if (typeof context.theme?.[key] === 'string') document.documentElement.style.setProperty(key, context.theme[key])
  }
  main.replaceChildren()
  const add = (tag: string, value: string, className = '') => {
    const element = document.createElement(tag)
    element.textContent = value
    if (className) element.className = className
    main.append(element)
    return element
  }
  const labels: Record<string, string> = {
    running: text('正在操作'),
    completed: text('已完成'),
    pending: text('等待处理'),
    unknown: text('结果待确认'),
    failed: text('操作失败'),
  }
  add(
    'p',
    `AI · ${session.activity.action} · ${labels[session.activity.status] ?? session.activity.status} · ${session.connected ? text('已连接') : text('会话已结束')}`,
    ['unknown', 'failed'].includes(session.activity.status) ? 'error' : '',
  )
  add('p', text('最近观测到的标签页'))
  for (const tab of session.tabs) {
    const item = add('div', `${tab.active ? '● ' : ''}${tab.title || tab.url}`, 'tab')
    const url = document.createElement('small')
    url.textContent = tab.url
    item.append(url)
  }
  if (!session.tabs.length) add('p', text('尚未收到标签页观测结果。'))
  if (typeof session.screenshotDataUrl === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(session.screenshotDataUrl)) {
    add('p', `${text('最近截图')} · ${new Date(session.screenshotAt ?? 0).toLocaleTimeString(locale)}`)
    const image = document.createElement('img')
    image.alt = text('无头浏览器最近截图')
    image.src = session.screenshotDataUrl
    main.append(image)
  } else {
    add('p', text('执行截图操作后，这里会显示页面预览。'))
  }
  if (typeof session.activity.error === 'string') add('p', session.activity.error, 'error')
}
