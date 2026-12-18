// SPDX-License-Identifier: MPL-2.0
import { useId, useState } from 'react'
import type { ExtensionHookContribution, ExtensionHookTrustRequest, InstalledExtension } from '@shared/extensions/extensionContracts'
import { ExtensionHookDetails } from '@/features/extensions/ExtensionHookDetails'
import { useI18n } from '@/i18n/I18nProvider'

type SetTrust = (input: ExtensionHookTrustRequest) => Promise<void>

function HookRow({ extension, hook, setTrust }: { extension: InstalledExtension; hook: ExtensionHookContribution; setTrust: SetTrust }) {
  const { t } = useI18n()
  const control = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const trust = extension.hookTrust?.[hook.id]
  async function toggle() {
    if (!trust || busy) return
    setBusy(true)
    setError('')
    try {
      await setTrust({ extensionId: extension.id, generation: extension.generation ?? 0, hookId: hook.id,
        commandDigest: trust.commandDigest, trusted: !trust.trusted })
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  return <article className="hbs-plugin-card hbs-plugin-hook">
    <h3 id={`${control}-name`} className="hbs-plugin-doc-h3">{hook.name}</h3>
    <ExtensionHookDetails hook={hook} />
    {hook.type === 'command' && <div className="hbs-plugin-kv-row">
      <label id={`${control}-label`} htmlFor={control}>{t('prototype.extensionHooks.trustControl')}</label>
      <button id={control} type="button" role="switch" className="hbs-plugins-switch"
        aria-labelledby={`${control}-label ${control}-name`}
        aria-checked={trust?.trusted === true} disabled={busy || !trust} onClick={() => { void toggle() }}>
        <span className="hbs-plugins-switch-track"><span className="hbs-plugins-switch-thumb" /></span>
      </button>
    </div>}
    {error && <p role="alert" className="hbs-plugin-hook-error">{error}</p>}
  </article>
}

export function PluginHooksPanel({ extension, setTrust }: { extension: InstalledExtension; setTrust: SetTrust }) {
  return <div className="hbs-plugin-hooks">{extension.contributes.hooks?.map(hook =>
    <HookRow key={JSON.stringify([extension.id, hook.id])} extension={extension} hook={hook} setTrust={setTrust} />)}</div>
}
