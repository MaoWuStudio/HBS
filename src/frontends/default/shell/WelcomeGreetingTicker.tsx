// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { SUPPORTED_APP_LOCALES, type AppLocale } from '@shared/i18n/core'
import { useI18n } from '@/i18n/I18nProvider'

export const WELCOME_GREETING_BY_LOCALE: Readonly<Record<AppLocale, string>> = {
  'zh-CN': '欢迎使用',
  'zh-TW': '歡迎使用',
  'en-US': 'Welcome',
  'ja-JP': 'ようこそ',
  'ko-KR': '환영합니다',
  'fr-FR': 'Bienvenue',
  'de-DE': 'Willkommen',
  'es-ES': 'Bienvenido',
  'ru-RU': 'Добро пожаловать',
  'pt-BR': 'Bem-vindo',
  'it-IT': 'Benvenuto',
}

interface GreetingEntry {
  readonly locale: AppLocale
  readonly text: string
}

const ROTATE_INTERVAL_MS = 3040
const TRANSITION_CLEANUP_MS = 640

function isCjkLocale(locale: AppLocale): boolean {
  return locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja-JP' || locale === 'ko-KR'
}

const GREETING_SHOWCASE_ORDER: readonly AppLocale[] = [
  'zh-CN',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ru-RU',
  'pt-BR',
  'it-IT',
  'zh-TW',
]

export function buildWelcomeGreetingSequence(activeLocale: AppLocale): readonly GreetingEntry[] {
  const orderedLocales: AppLocale[] = [
    activeLocale,
    ...GREETING_SHOWCASE_ORDER.filter((candidate) => candidate !== activeLocale),
    ...SUPPORTED_APP_LOCALES.filter(
      (candidate) => candidate !== activeLocale && !GREETING_SHOWCASE_ORDER.includes(candidate),
    ),
  ]
  return orderedLocales.map((locale) => ({
    locale,
    text: WELCOME_GREETING_BY_LOCALE[locale],
  }))
}

export function WelcomeGreetingTicker({
  reducedMotion = false,
}: {
  readonly reducedMotion?: boolean
}) {
  const { locale, t } = useI18n()
  const sequence = useMemo(() => buildWelcomeGreetingSequence(locale), [locale])
  const [activeIndex, setActiveIndex] = useState(0)
  const [exitingEntry, setExitingEntry] = useState<GreetingEntry | null>(null)
  const [transitionId, setTransitionId] = useState(0)
  const [osReducedMotion, setOsReducedMotion] = useState(() => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ))
  const currentEntryRef = useRef<GreetingEntry>(sequence[0]!)
  const previousLocaleRef = useRef<AppLocale>(locale)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setOsReducedMotion(query.matches)
    sync()
    query.addEventListener?.('change', sync)
    return () => query.removeEventListener?.('change', sync)
  }, [])

  const motionDisabled = reducedMotion || osReducedMotion

  // When the active app locale changes, jump back to index 0 so the newly selected
  // language is shown immediately before continuing the international cycle.
  useEffect(() => {
    if (previousLocaleRef.current === locale) return
    previousLocaleRef.current = locale
    setActiveIndex(0)
    setExitingEntry(null)
    setTransitionId((value) => value + 1)
  }, [locale])

  const currentEntry = sequence[activeIndex] ?? sequence[0]!
  currentEntryRef.current = currentEntry

  useEffect(() => {
    if (motionDisabled || sequence.length <= 1) return
    const timer = window.setInterval(() => {
      setExitingEntry(currentEntryRef.current)
      setActiveIndex((current) => (current + 1) % sequence.length)
      setTransitionId((value) => value + 1)
    }, ROTATE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [motionDisabled, sequence.length])

  useEffect(() => {
    if (!exitingEntry) return
    const cleanup = window.setTimeout(() => {
      setExitingEntry(null)
    }, TRANSITION_CLEANUP_MS)
    return () => window.clearTimeout(cleanup)
  }, [exitingEntry, transitionId])

  const animateEnter = !motionDisabled && transitionId > 0 && exitingEntry !== null

  return (
    <div className="first-run-greeting">
      <p className="first-run-greeting__viewport" aria-label={t('welcome.greeting')}>
        {exitingEntry && !motionDisabled && (
          <span
            key={`exit-${transitionId}-${exitingEntry.locale}`}
            lang={exitingEntry.locale}
            data-script={isCjkLocale(exitingEntry.locale) ? 'cjk' : 'latin'}
            aria-hidden="true"
            className="first-run-greeting__line first-run-greeting__line--exit"
          >
            {exitingEntry.text}
          </span>
        )}
        <span
          key={`active-${transitionId}-${currentEntry.locale}`}
          lang={currentEntry.locale}
          data-script={isCjkLocale(currentEntry.locale) ? 'cjk' : 'latin'}
          data-greeting-locale={currentEntry.locale}
          className={animateEnter
            ? 'first-run-greeting__line first-run-greeting__line--enter'
            : 'first-run-greeting__line'}
        >
          {currentEntry.text}
        </span>
      </p>
    </div>
  )
}
