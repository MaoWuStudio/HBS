// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  APPEARANCE_DEFAULTS,
  normalizeAppearanceClampedInt,
  normalizeAppearanceFontFamily,
  normalizeAppearanceFontStyle,
  normalizeAppearanceReducedMotion,
  type AppearanceBootstrap,
  type AppearanceFontStyle,
  type AppearanceReducedMotion,
} from '@shared/app/productBootstrap'
import { resolveUiFontFallbackStack } from '@shared/i18n/fontStacks'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { useHbsAppWindowActions } from '@hongbaoshu/frontend-api/experimental'
import { ProductLogo } from '@/components/brand/ProductLogo'
import { ReadyCelebrationLogo } from '@/components/brand/ReadyCelebrationLogo'
import { WelcomeProductLogo } from '@/components/brand/WelcomeProductLogo'
import { useI18n } from '@/i18n/I18nProvider'
import { TitleBarTemplate } from '../templates/TitleBarTemplate'
import { FirstRunChannel, type FirstRunChannelChoice, type FirstRunChannelDraft } from './FirstRunChannel'
import { FirstRunPreferencesBar, type FirstRunTypographyState } from './FirstRunPreferencesBar'
import { FirstRunSubscription, type FirstRunSubscriptionProviderId } from './FirstRunSubscription'
import { FirstRunModels, type FirstRunModelChoice } from './FirstRunModels'
import { WelcomeGreetingTicker } from './WelcomeGreetingTicker'
import { armOnboardingCoachmarks } from '@/features/workbench/onboardingCoachmarks'
import './FirstRunWelcome.css'

const DEFAULT_FIRST_RUN_TYPOGRAPHY: FirstRunTypographyState = {
  uiFontSize: APPEARANCE_DEFAULTS.uiFontSize,
  fontScale: 100,
  uiFontStyle: APPEARANCE_DEFAULTS.uiFontStyle,
  uiFontFamily: null,
}

function fontStyleToWeight(style: AppearanceFontStyle): string {
  if (style === 'medium') return '500'
  if (style === 'semibold') return '600'
  return '400'
}

function parseFirstRunAppearance(raw: Partial<AppearanceBootstrap> | null | undefined): {
  readonly typography: FirstRunTypographyState
  readonly reducedMotion: AppearanceReducedMotion
} {
  return {
    typography: {
      uiFontSize: normalizeAppearanceClampedInt(raw?.uiFontSize, APPEARANCE_DEFAULTS.uiFontSize, 11, 20),
      fontScale: normalizeAppearanceClampedInt(raw?.fontScale, 100, 85, 130),
      uiFontStyle: normalizeAppearanceFontStyle(raw?.uiFontStyle),
      uiFontFamily: normalizeAppearanceFontFamily(raw?.uiFontFamily),
    },
    reducedMotion: normalizeAppearanceReducedMotion(raw?.reducedMotion),
  }
}

const READY_PRAISE_KEYS = [
  'welcome.readyPraise.1',
  'welcome.readyPraise.2',
  'welcome.readyPraise.3',
  'welcome.readyPraise.4',
  'welcome.readyPraise.5',
  'welcome.readyPraise.6',
  'welcome.readyPraise.7',
] as const
type ReadyPraiseKey = (typeof READY_PRAISE_KEYS)[number]

function pickReadyPraiseKey(): ReadyPraiseKey {
  return READY_PRAISE_KEYS[Math.floor(Math.random() * READY_PRAISE_KEYS.length)] ?? READY_PRAISE_KEYS[0]
}

function sameModelScope(left: FirstRunChannelChoice | null, right: FirstRunChannelChoice) {
  return left?.id === right.id && left.config.activeApiKeyId === right.config.activeApiKeyId
    && left.config.activeOAuthCredentialId === right.config.activeOAuthCredentialId
    && left.config.baseUrl === right.config.baseUrl && left.config.openaiProtocol === right.config.openaiProtocol
}

export function FirstRunWelcome({ children, showOnEveryLaunch = false }: { children: ReactNode; showOnEveryLaunch?: boolean }) {
  const { locale, languageTag, t } = useI18n()
  const windows = useHbsAppWindowActions()
  const [completed, setCompleted] = useState<boolean | null>(showOnEveryLaunch ? false : null)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [step, setStep] = useState<'welcome' | 'channel' | 'custom' | 'subscription' | 'models' | 'ready'>('welcome')
  const [readyPraise, setReadyPraise] = useState<ReadyPraiseKey | null>(null)
  const [modelsReturnStep, setModelsReturnStep] = useState<'channel' | 'subscription'>('channel')
  const [draft, setDraft] = useState<FirstRunChannelDraft>({ provider: OFFICIAL_API_PROVIDER_PRESETS[0].id, apiKey: '', endpoint: '' })
  const [subscriptionProvider, setSubscriptionProvider] = useState<FirstRunSubscriptionProviderId>('openai-codex')
  const [channel, setChannel] = useState<FirstRunChannelChoice | null>(null)
  const [customDraft, setCustomDraft] = useState<FirstRunChannelDraft | null>(null)
  const [choice, setChoice] = useState<FirstRunModelChoice | null>(null)
  const [typography, setTypography] = useState<FirstRunTypographyState>(DEFAULT_FIRST_RUN_TYPOGRAPHY)
  const [reducedMotion, setReducedMotion] = useState<AppearanceReducedMotion>(APPEARANCE_DEFAULTS.reducedMotion)
  const typographyRevision = useRef(0)
  const committedTypography = useRef<FirstRunTypographyState>(DEFAULT_FIRST_RUN_TYPOGRAPHY)
  const heading = useRef<HTMLHeadingElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const updateIntroTime = useCallback((ms: number) => {
    content.current?.style.setProperty('--welcome-elapsed-ms', String(ms))
  }, [])
  const previousStep = useRef(step)
  useEffect(() => {
    if (previousStep.current !== step) heading.current?.focus()
    previousStep.current = step
  }, [step])

  useEffect(() => {
    let active = true
    const initialTypographyRevision = typographyRevision.current
    const stopBootstrap = window.workbench?.onProductBootstrapChanged?.((bootstrap) => {
      if (!active) return
      const parsed = parseFirstRunAppearance(bootstrap?.appearance)
      typographyRevision.current += 1
      committedTypography.current = parsed.typography
      setTypography(parsed.typography)
      setReducedMotion(parsed.reducedMotion)
    })

    if (!window.workbench?.getProductBootstrap) {
      if (!showOnEveryLaunch) setCompleted(true)
      return () => {
        active = false
        stopBootstrap?.()
      }
    }

    void window.workbench.getProductBootstrap().then((bootstrap) => {
      if (!active) return
      if (!showOnEveryLaunch) setCompleted(bootstrap.account.firstRunCompleted)
      if (typographyRevision.current === initialTypographyRevision && bootstrap.appearance) {
        const parsed = parseFirstRunAppearance(bootstrap.appearance)
        committedTypography.current = parsed.typography
        setTypography(parsed.typography)
        setReducedMotion(parsed.reducedMotion)
      }
    }).catch((error: unknown) => {
      // A config read failure must still allow access to the workbench.
      console.error('Could not read first-run state.', error)
      if (active && !showOnEveryLaunch) setCompleted(true)
    })
    return () => {
      active = false
      stopBootstrap?.()
    }
  }, [showOnEveryLaunch])

  const updateAppearance = useCallback((patch: Partial<AppearanceBootstrap>) => {
    const previous = committedTypography.current
    const next = parseFirstRunAppearance({
      ...previous,
      ...patch,
    }).typography
    const revision = ++typographyRevision.current
    setTypography(next)
    if (!window.workbench?.updateProductBootstrap) {
      committedTypography.current = next
      return
    }
    void window.workbench.updateProductBootstrap({ appearance: patch })
      .then(() => {
        if (typographyRevision.current === revision) {
          committedTypography.current = next
        }
      })
      .catch((error: unknown) => {
        console.error('Could not save welcome appearance preference.', error)
        if (typographyRevision.current === revision) {
          setTypography(previous)
        }
      })
  }, [])

  async function start() {
    if (saving) return
    setSaving(true)
    setSaveFailed(false)
    try {
      if (!showOnEveryLaunch) await window.workbench.updateProductBootstrap({ account: { firstRunCompleted: true } })
      armOnboardingCoachmarks({ reset: showOnEveryLaunch })
      setCompleted(true)
    } catch (error) {
      console.error('Could not save first-run state.', error)
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  if (completed === null) return null
  if (completed) return <>{children}</>
  const bookend = step === 'welcome' || step === 'ready'
  const titles = {
    welcome: 'common.appName',
    channel: 'welcome.channelTitle',
    custom: 'welcome.customTitle',
    subscription: 'welcome.subscriptionTitle',
    models: 'welcome.modelsTitle',
    ready: 'welcome.ready',
  } as const
  const contentClass = bookend
    ? 'first-run-welcome__content'
    : step === 'models'
      ? 'first-run-welcome__content first-run-welcome__setup first-run-welcome__setup--models'
      : 'first-run-welcome__content first-run-welcome__setup'

  const uiScaleRatio = Number((typography.uiFontSize / APPEARANCE_DEFAULTS.uiFontSize).toFixed(4))
  const rootStyle = {
    '--ui-scale': String(uiScaleRatio),
    '--hbs-ui-font-size': `${typography.uiFontSize}px`,
    '--hbs-ui-font-weight': fontStyleToWeight(typography.uiFontStyle),
    ...(typography.uiFontFamily
      ? { '--font-family': `${JSON.stringify(typography.uiFontFamily)}, ${resolveUiFontFallbackStack(languageTag || locale)}` }
      : {}),
  } as CSSProperties

  return (
    <div
      className="first-run-welcome"
      data-hbs-theme="light"
      data-font-style={typography.uiFontStyle}
      style={rootStyle}
    >
      <div className="first-run-welcome__stage">
        <main className="first-run-welcome__main" aria-labelledby="welcome-title">
          <div key={step} ref={content} className={contentClass} data-step={step} data-celebrate={step === 'ready' && readyPraise ? 'true' : undefined}>
            {step === 'welcome'
              ? <WelcomeProductLogo className="first-run-welcome__logo" playOnMount
                replayLabel={t('prototype.chat.activityLogoReplay')} onIntroTime={updateIntroTime} />
              : step === 'ready' && readyPraise
                ? <ReadyCelebrationLogo className="first-run-welcome__logo" replayLabel={t('prototype.chat.activityLogoReplay')} />
                : <ProductLogo decorative size={128} className="first-run-welcome__logo" />}
            {step === 'ready' && readyPraise && (
              <p className="first-run-welcome__praise">{t(readyPraise)}</p>
            )}
            <h1 ref={heading} id="welcome-title" tabIndex={-1}>
              {t(step === 'ready' && readyPraise ? 'welcome.readyConfigured' : titles[step])}
            </h1>
            {bookend && <>
              {step === 'welcome'
                ? <WelcomeGreetingTicker reducedMotion={reducedMotion === 'on'} />
                : <p>{t('welcome.readyText')}</p>}
              <button className="first-run-welcome__start" type="button" disabled={saving} onClick={step === 'ready' ? start : () => setStep('channel')}>
                {t(step === 'ready' ? 'welcome.start' : 'welcome.continue')}
              </button>
            </>}
            {(step === 'channel' || step === 'custom') && <FirstRunChannel
              draft={step === 'custom' && customDraft ? customDraft : draft}
              onChange={step === 'custom' ? setCustomDraft : setDraft}
              onSubscription={() => setStep('subscription')}
              onCustom={() => {
                if (!customDraft) setCustomDraft({ provider: 'custom-' + crypto.getRandomValues(new Uint32Array(4)).join('-'), customName: '', apiKey: '', endpoint: '' })
                setStep('custom')
              }}
              onBack={() => setStep(step === 'custom' ? 'channel' : 'welcome')}
              onSkip={() => { setDraft({ ...draft, apiKey: '', endpoint: '', endpointEdited: undefined }); setCustomDraft(null); setReadyPraise(null); setStep('ready') }}
              onSaved={next => {
                if (!sameModelScope(channel, next) || draft.apiKey.trim() || customDraft?.apiKey.trim()) setChoice(null)
                setDraft({ provider: next.id, apiKey: '', endpoint: '' })
                setCustomDraft(null)
                setChannel(next)
                setModelsReturnStep('channel')
                setStep('models')
              }}
            />}
            {step === 'subscription' && <FirstRunSubscription
              provider={subscriptionProvider}
              onSelectProvider={setSubscriptionProvider}
              onBack={() => setStep('channel')}
              onSkip={() => { setReadyPraise(null); setStep('ready') }}
              onSaved={next => {
                if (!sameModelScope(channel, next)) setChoice(null)
                setChannel(next)
                setModelsReturnStep('subscription')
                setStep('models')
              }}
            />}
            {step === 'models' && channel && <>
              <p className="first-run-welcome__context" id="welcome-model-context">{t('welcome.modelContext', { provider: channel.name })}</p>
              <FirstRunModels channel={channel} choice={choice} onChange={setChoice} onBack={() => setStep(modelsReturnStep)} onSaved={() => { setReadyPraise(pickReadyPraiseKey()); setStep('ready') }} />
            </>}
            {saveFailed && <p role="alert">{t('welcome.saveFailed')}</p>}
          </div>
        </main>
        <footer className="first-run-welcome__footer">
          <FirstRunPreferencesBar
            typography={typography}
            onUpdateAppearance={updateAppearance}
          />
        </footer>
      </div>
      <div className="first-run-welcome__chrome">
        <TitleBarTemplate values={{
          windowControlsOnly: true,
          minimizeWindow: () => { void windows.minimize() },
          maximizeWindow: () => { void windows.toggleMaximized() },
          closeWindow: () => windows.requestClose(),
        }} />
      </div>
    </div>
  )
}
