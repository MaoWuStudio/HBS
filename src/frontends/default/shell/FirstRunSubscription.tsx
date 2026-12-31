// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type FormEvent } from 'react'
import { Check } from 'lucide-react'
import type { RendererApiProviderConfig } from '@shared/contracts/providerConfig'
import { xaiChannels, type ProviderOAuthLoginMethod } from '@shared/providers/providerOAuth'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { ProviderOAuthLoginPanel } from '@/features/configuration/components/ProviderOAuthLoginPanel'
import { useProviderOAuthLogin } from '@/hooks/useProviderOAuthLogin'
import { useI18n } from '@/i18n/I18nProvider'
import type { FirstRunChannelChoice } from './FirstRunChannel'
import { FirstRunActions } from './FirstRunActions'

const SUBSCRIPTION_PROVIDERS = [
  { id: 'openai-codex', name: 'OpenAI Codex', supportsBrowser: true },
  { id: 'xai', name: 'xAI', supportsBrowser: false },
] as const

export type FirstRunSubscriptionProviderId = typeof SUBSCRIPTION_PROVIDERS[number]['id']

export function FirstRunSubscription({ provider, onSelectProvider, onBack, onSkip, onSaved }: {
  provider: FirstRunSubscriptionProviderId
  onSelectProvider: (provider: FirstRunSubscriptionProviderId) => void
  onBack: () => void
  onSkip: () => void
  onSaved: (channel: FirstRunChannelChoice) => void
}) {
  const { t } = useI18n()
  const [configs, setConfigs] = useState<Record<string, RendererApiProviderConfig> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const authentication = useProviderOAuthLogin(provider)

  useEffect(() => {
    if (!window.workbench?.loadConfig) {
      setError(t('welcome.channelReadFailed'))
      return
    }
    let current = true
    void window.workbench.loadConfig().then((value) => {
      if (current) setConfigs(value.providers)
    }).catch(() => {
      if (current) setError(t('welcome.channelReadFailed'))
    })
    return () => { current = false }
  }, [attempt, t])

  const selectedProvider = SUBSCRIPTION_PROVIDERS.find((item) => item.id === provider) ?? SUBSCRIPTION_PROVIDERS[0]
  const selectedId = selectedProvider.id === 'xai' ? xaiChannels(configs ?? {}).subscription : selectedProvider.id
  const config = configs?.[selectedId]
  const configured = config?.oauthConfigured === true
  const accountCount = config?.oauthAccounts?.length ?? (configured ? 1 : 0)

  const runLogin = async (method: ProviderOAuthLoginMethod) => {
    if (authentication.pending) return
    setError('')
    const result = await authentication.login(method)
    if (!result) return
    try {
      const latest = (await window.workbench.loadConfig()).providers
      if (!result.isCurrent()) return
      setConfigs(latest)
      const id = selectedProvider.id === 'xai' ? xaiChannels(latest).subscription : selectedProvider.id
      const savedConfig = latest[id]
      if (!savedConfig) {
        setError(t('welcome.subscriptionLoadFailed'))
        return
      }
      onSaved({ id, name: selectedProvider.name, config: savedConfig })
    } catch {
      if (result.isCurrent()) setError(t('welcome.subscriptionLoadFailed'))
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (authentication.pending) return
    if (configured && config) {
      onSaved({ id: selectedId, name: selectedProvider.name, config })
      return
    }
    void runLogin(selectedProvider.supportsBrowser ? 'browser' : 'device_code')
  }

  const primaryLabel = configured
    ? t('welcome.continueModels')
    : selectedProvider.supportsBrowser
      ? t('welcome.browserLogin')
      : t('welcome.deviceCodeLogin')

  return <form className="first-run-form first-run-subscription" onSubmit={submit}>
    <fieldset className="first-run-providers" disabled={!configs || authentication.pending}>
      <legend>
        <span>{t('welcome.subscriptionProvider')}</span>
      </legend>
      <div className="first-run-providers__list first-run-providers__list--compact">
        {SUBSCRIPTION_PROVIDERS.map((item) => {
          const saved = configs?.[item.id === 'xai' ? xaiChannels(configs).subscription : item.id]
          const meta = saved?.oauthConfigured === null
            ? t('apiConfig.credentialStatusUnavailable')
            : saved?.oauthConfigured
              ? t('welcome.subscriptionAccounts', { count: saved.oauthAccounts?.length ?? 1 })
              : t('welcome.subscriptionNotSignedIn')
          return <label key={item.id} className="first-run-providers__row">
            <input
              type="radio"
              className="hbs-sr-only"
              name="welcome-subscription-provider"
              value={item.id}
              checked={item.id === selectedProvider.id}
              onChange={() => {
                setError('')
                onSelectProvider(item.id)
              }}
            />
            <span className="first-run-providers__logo" aria-hidden="true">
              <ProviderIcon provider={`${item.id} ${item.name}`} size={23} variant="color" fallback={Array.from(item.name)[0]} />
            </span>
            <span className="first-run-providers__name">{item.name}</span>
            <span className="first-run-providers__meta">{meta}</span>
            <Check size={16} className="first-run-providers__check" aria-hidden="true" />
          </label>
        })}
      </div>
    </fieldset>

    <div className="first-run-subscription__panel">
      <p className="first-run-subscription__hint">
        {configured
          ? t('welcome.subscriptionSignedInHint', { provider: selectedProvider.name, count: accountCount })
          : t(selectedProvider.supportsBrowser ? 'welcome.subscriptionBrowserHint' : 'welcome.subscriptionDeviceHint', { provider: selectedProvider.name })}
      </p>
      <div className="first-run-subscription__actions">
        {configured && selectedProvider.supportsBrowser && (
          <button
            type="button"
            className="first-run-secondary-btn"
            disabled={!configs || authentication.pending}
            onClick={() => { void runLogin('browser') }}
          >
            {t('welcome.addSubscriptionAccount')}
          </button>
        )}
        {(selectedProvider.supportsBrowser || configured) && (
          <button
            type="button"
            className="first-run-secondary-btn"
            disabled={!configs || authentication.pending}
            onClick={() => { void runLogin('device_code') }}
          >
            {t('welcome.deviceCodeLogin')}
          </button>
        )}
      </div>
      <ProviderOAuthLoginPanel login={authentication} onDeviceLogin={() => { void runLogin('device_code') }} />
    </div>

    {error && <p role="alert">{error} {!configs && <button type="button" className="first-run-link" onClick={() => { setError(''); setAttempt(attempt + 1) }}>{t('welcome.retry')}</button>}</p>}
    <FirstRunActions
      label={primaryLabel}
      disabled={!configs || authentication.pending}
      busy={authentication.pending}
      onBack={() => { authentication.cancel(); onBack() }}
      onSkip={onSkip}
    />
  </form>
}
