// SPDX-License-Identifier: MPL-2.0
/** The one binding table consumed by shell, composer and shortcut preferences. */
export const KEY_DEFAULTS = {
  'search.open': { key: 'Ctrl+K', label: '搜索', en: 'Search' },
  'quick-open.open': { key: 'Ctrl+P', label: '快速打开', en: 'Quick open' },
  'find.open': { key: 'Alt+F', label: '页内查找', en: 'Find in page' },
  'conversation.new': { key: 'Ctrl+N', label: '新对话', en: 'New conversation' },
  'sidebar.toggle': { key: 'Ctrl+B', label: '展开或收起侧栏', en: 'Toggle sidebar' },
  'appearance.css-safe-mode': { key: 'Ctrl+Alt+Shift+S', label: '切换界面定制安全模式', en: 'Toggle UI customization safe mode' },
  'agent.open': { key: 'Ctrl+Shift+A', label: '智能体', en: 'Agent' },
  'plugins.open': { key: 'Ctrl+Shift+X', label: '插件', en: 'Plugins' },
  'help.open': { key: '', label: '帮助与说明', en: 'Help and documentation' },
  'settings.open': { key: 'Ctrl+,', label: '设置', en: 'Settings' },
  'surface.diff': { key: 'Ctrl+Shift+G', label: '变更审阅', en: 'Changes' },
  'surface.session': { key: 'Ctrl+Alt+S', label: '会话详情', en: 'Session details' },
  'surface.terminal': { key: 'Ctrl+`', label: '终端', en: 'Terminal' },
  'surface.browser': { key: 'Ctrl+T', label: '浏览器', en: 'Browser' },
  'surface.ledger': { key: 'Ctrl+Alt+L', label: '账本', en: 'Ledger' },
  'surface.tasks': { key: 'Ctrl+Alt+K', label: '任务', en: 'Tasks' },
  'surface.images': { key: 'Ctrl+Alt+I', label: '图像画布', en: 'Image canvas' },
  'composer.send': { key: 'Enter', label: '发送消息', en: 'Send message' },
  'composer.send-expanded': { key: 'Ctrl+Enter', label: '发送（任何状态）', en: 'Send from any composer mode' },
  'composer.predict': { key: 'Ctrl+J', label: '智能预测 / 续写指令', en: 'Predict or complete instruction' },
  'composer.dictate-hold': { key: '', label: '按住说话听写', en: 'Hold to dictate' },
  'composer.dictate-toggle': { key: '', label: '单击免提听写', en: 'Toggle hands-free dictation' },
  'voice.live-call': { key: '', label: '实时语音通话', en: 'Start or end live voice call' },
} as const

export type WorkbenchCommandId = keyof typeof KEY_DEFAULTS

export function matchesShortcut(event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }, binding: string): boolean {
  if (!binding) return false
  const parts = binding.toLowerCase().split('+').map(part => part.trim())
  const key = parts.pop()
  const control = parts.includes('ctrl') || parts.includes('control')
  return Boolean(key)
    && (event.ctrlKey || event.metaKey) === control
    && event.altKey === parts.includes('alt')
    && event.shiftKey === parts.includes('shift')
    && (event.key === '+' ? 'plus' : event.key.toLowerCase()) === key
}
