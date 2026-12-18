// SPDX-License-Identifier: MPL-2.0
import { dialog, type BrowserWindow } from 'electron'
import { createTranslator, ensureLocaleMessagesLoaded, isLocaleMessagesLoaded, type AppLocale } from '@shared/i18n/core'
import type { GrokBuildToolPermissionRequester } from '../../providers/cli/grok-build-cli'

export function createGrokBuildPermissionDialog(options: Readonly<{
  getMainWindow: () => BrowserWindow | null
  isWindowTrusted: (window: BrowserWindow) => boolean
  getLocale: () => AppLocale
}>): GrokBuildToolPermissionRequester {
  let pending = Promise.resolve()
  return (input) => {
    const decision = pending.then(async (): ReturnType<GrokBuildToolPermissionRequester> => {
      const window = options.getMainWindow()
      if (input.signal.aborted || !window || !window.isVisible() || !options.isWindowTrusted(window)) return 'cancelled'
      const { kind, name, title, rawInput, locations, content } = input.toolCall
      // Keep the action data visible without letting terminal control or bidi
      // characters disguise a command or path in the native prompt.
      const detail = JSON.stringify({ workspace: input.workspacePath, kind, name, title, rawInput, locations, content }, null, 2)
        .replace(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
          (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
      const locale = options.getLocale()
      if (!isLocaleMessagesLoaded(locale)) {
        await ensureLocaleMessagesLoaded(locale).catch(() => {})
      }
      const t = createTranslator(locale)
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        title: t('grokBuild.approval.title'),
        message: t('grokBuild.approval.message'),
        detail,
        buttons: [t('grokBuild.approval.deny'), t('grokBuild.approval.allowOnce')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal: input.signal,
      })
      if (input.signal.aborted || !options.isWindowTrusted(window)) return 'cancelled'
      return result.response === 1 ? 'allow_once' : 'reject'
    }).catch(() => 'cancelled' as const)
    pending = decision.then(() => undefined)
    return decision
  }
}
