// SPDX-License-Identifier: MPL-2.0
import type { ExtensionHookContribution } from '@shared/extensions/extensionContracts'
import { useI18n } from '@/i18n/I18nProvider'
import './ExtensionHookDetails.css'

/** Both command variants participate in trust. Keep the reviewed text verbatim. */
export function ExtensionHookDetails({ hook }: { hook: ExtensionHookContribution }) {
  const { t } = useI18n()
  return <dl className="hbs-extension-hook-details">
    <dt>{t('prototype.extensionHooks.event')}</dt><dd><code>{hook.event}</code></dd>
    {hook.matcher && <><dt>{t('prototype.hooks.matcher')}</dt><dd><code>{hook.matcher}</code></dd></>}
    {hook.type === 'command' ? <>
      <dt>{t('prototype.extensionHooks.command')}</dt><dd><pre>{hook.command}</pre></dd>
      {hook.commandWindows !== undefined && <><dt>{t('prototype.extensionHooks.windowsCommand')}</dt><dd><pre>{hook.commandWindows}</pre></dd></>}
    </> : <><dt>{t('sessionContextDrawer.workspace.mode.prompts')}</dt><dd><pre>{hook.prompt}</pre></dd></>}
  </dl>
}
