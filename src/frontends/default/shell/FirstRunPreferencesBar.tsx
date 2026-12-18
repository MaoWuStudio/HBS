// SPDX-License-Identifier: MPL-2.0
import { SearchField } from '@/components/ui/SearchField'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Globe, Minus, Plus, RotateCcw, Type } from 'lucide-react'
import {
  APPEARANCE_DEFAULTS,
  normalizeAppearanceClampedInt,
  normalizeSystemFontFamilies,
  type AppearanceBootstrap,
  type AppearanceFontStyle,
} from '@shared/app/productBootstrap'
import {
  isAppLocale,
  type AppLocale,
  type LocalePreference,
} from '@shared/i18n/core'
import { resolveUiFontFallbackStack } from '@shared/i18n/fontStacks'
import { BUILTIN_SETTINGS } from '@shared/settings/settingsRegistry'
import { useI18n } from '@/i18n/I18nProvider'

export interface FirstRunTypographyState {
  readonly uiFontSize: number
  readonly fontScale: number
  readonly uiFontStyle: AppearanceFontStyle
  readonly uiFontFamily: string | null
}

interface ExtensionLanguageChoice {
  readonly id: LocalePreference
  readonly label: string
}

const FONT_SIZE_MIN = BUILTIN_SETTINGS['appearance.uiFontSize'].min
const FONT_SIZE_MAX = BUILTIN_SETTINGS['appearance.uiFontSize'].max
const FONT_SIZE_PRESETS = [12, 14, 16, 18] as const

const FONT_SCALE_OPTIONS = [
  { value: 90, labelKey: 'welcome.scaleCompact' },
  { value: 100, labelKey: 'welcome.scaleStandard' },
  { value: 110, labelKey: 'welcome.scaleComfortable' },
] as const

const FONT_STYLE_OPTIONS: readonly { readonly value: AppearanceFontStyle; readonly labelKey: 'welcome.fontStyleNormal' | 'welcome.fontStyleMedium' | 'welcome.fontStyleSemibold'; readonly weight: number }[] = [
  { value: 'normal', labelKey: 'welcome.fontStyleNormal', weight: 400 },
  { value: 'medium', labelKey: 'welcome.fontStyleMedium', weight: 500 },
  { value: 'semibold', labelKey: 'welcome.fontStyleSemibold', weight: 600 },
]

const BUILTIN_LOCALE_OPTIONS: readonly { readonly value: AppLocale; readonly label: string }[] =
  BUILTIN_SETTINGS.localePreference.options.flatMap((option) => (
    isAppLocale(option.value) ? [{ value: option.value, label: option.label }] : []
  ))

export function getLocaleNativeLabel(locale: AppLocale): string {
  return BUILTIN_LOCALE_OPTIONS.find((option) => option.value === locale)?.label ?? locale
}

export function FirstRunPreferencesBar({
  typography,
  onUpdateAppearance,
}: {
  readonly typography: FirstRunTypographyState
  readonly onUpdateAppearance: (patch: Partial<AppearanceBootstrap>) => void
}) {
  const { locale, languageTag, localePreference, systemLocale, setLocalePreference, t } = useI18n()
  const [openPanel, setOpenPanel] = useState<'language' | 'typography' | null>(null)
  const [extensionChoices, setExtensionChoices] = useState<readonly ExtensionLanguageChoice[]>([])
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const [fontsLoaded, setFontsLoaded] = useState(false)
  const [fontsLoading, setFontsLoading] = useState(false)
  const [fontQuery, setFontQuery] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const langTriggerRef = useRef<HTMLButtonElement>(null)
  const typoTriggerRef = useRef<HTMLButtonElement>(null)
  const langPanelId = useId()
  const typoPanelId = useId()

  // Close open popover on outside pointerdown or Escape.
  useEffect(() => {
    if (!openPanel) return
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) {
        setOpenPanel(null)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      event.stopPropagation()
      const trigger = openPanel === 'language' ? langTriggerRef.current : typoTriggerRef.current
      setOpenPanel(null)
      trigger?.focus()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [openPanel])

  // Lazily check enabled extension language packs when the language panel opens.
  useEffect(() => {
    if (openPanel !== 'language') return
    let active = true
    window.workbench?.extensionsList?.()
      .then((result) => {
        if (!active || !result?.ok) return
        const choices: ExtensionLanguageChoice[] = result.value.extensions
          .filter((extension) => extension.enabled)
          .flatMap((extension) => (extension.contributes.languagePacks ?? []).map((pack) => ({
            id: `ext:${extension.id}:${pack.id}` as LocalePreference,
            label: pack.label,
          })))
        setExtensionChoices(choices)
      })
      .catch(() => {})
    return () => { active = false }
  }, [openPanel])

  // Lazily enumerate installed OS fonts when the typography panel opens.
  useEffect(() => {
    if (openPanel !== 'typography' || fontsLoaded) return
    let active = true
    setFontsLoading(true)
    const loadFonts = async () => {
      try {
        const localQuery = (window as Window & { queryLocalFonts?: () => Promise<Array<{ family?: string }>> }).queryLocalFonts
        if (typeof localQuery === 'function') {
          const entries = await localQuery.call(window)
          const normalized = normalizeSystemFontFamilies(entries.map((entry) => entry?.family))
          if (active && normalized.length > 0) {
            setSystemFonts(normalized)
            setFontsLoaded(true)
            return
          }
        }
      } catch {
        // Fall back to main-process font enumeration when Local Font Access is unavailable or denied.
      }
      try {
        const hostFonts = await window.workbench?.listSystemFonts?.()
        const normalized = normalizeSystemFontFamilies(hostFonts ?? [])
        if (active) {
          setSystemFonts(normalized)
          setFontsLoaded(true)
        }
      } catch {
        if (active) setFontsLoaded(true)
      } finally {
        if (active) setFontsLoading(false)
      }
    }
    void loadFonts()
    return () => { active = false }
  }, [fontsLoaded, openPanel])

  const activeLanguageLabel = useMemo(() => {
    if (localePreference === 'system') return getLocaleNativeLabel(locale)
    const extMatch = extensionChoices.find((choice) => choice.id === localePreference)
    if (extMatch) return extMatch.label
    if (isAppLocale(localePreference)) return getLocaleNativeLabel(localePreference)
    return getLocaleNativeLabel(locale)
  }, [extensionChoices, locale, localePreference])

  const detectedSystemLabel = getLocaleNativeLabel(systemLocale)
  const fallbackFontStack = resolveUiFontFallbackStack(languageTag || locale)

  const availableFonts = useMemo(() => normalizeSystemFontFamilies([
    ...systemFonts,
    ...(typography.uiFontFamily ? [typography.uiFontFamily] : []),
  ]), [systemFonts, typography.uiFontFamily])

  const normalizedQuery = fontQuery.trim().toLowerCase()
  const filteredFonts = useMemo(() => (
    normalizedQuery
      ? availableFonts.filter((family) => family.toLowerCase().includes(normalizedQuery))
      : availableFonts
  ), [availableFonts, normalizedQuery])

  const isTypographyCustomized = typography.uiFontSize !== APPEARANCE_DEFAULTS.uiFontSize
    || typography.fontScale !== 100
    || typography.uiFontStyle !== APPEARANCE_DEFAULTS.uiFontStyle
    || typography.uiFontFamily !== null

  const activeScaleValue = typography.fontScale === 90 ? 90 : typography.fontScale === 110 ? 110 : 100

  function pickLocale(next: LocalePreference) {
    setOpenPanel(null)
    void setLocalePreference(next)
    langTriggerRef.current?.focus()
  }

  function stepFontSize(delta: number) {
    const next = normalizeAppearanceClampedInt(
      typography.uiFontSize + delta,
      APPEARANCE_DEFAULTS.uiFontSize,
      FONT_SIZE_MIN,
      FONT_SIZE_MAX,
    )
    if (next !== typography.uiFontSize) {
      onUpdateAppearance({ uiFontSize: next })
    }
  }

  function resetTypography() {
    setFontQuery('')
    onUpdateAppearance({
      uiFontSize: APPEARANCE_DEFAULTS.uiFontSize,
      fontScale: 100,
      uiFontStyle: APPEARANCE_DEFAULTS.uiFontStyle,
      uiFontFamily: null,
    })
  }

  return (
    <div
      ref={rootRef}
      className="first-run-prefs"
      data-hbs-window-drag="false"
    >
      <div className="first-run-prefs__dock">
        <button
          ref={langTriggerRef}
          type="button"
          className="first-run-prefs__trigger first-run-prefs__trigger--lang"
          aria-label={`${t('welcome.languageButton')} (${activeLanguageLabel})`}
          data-hbs-tooltip={t('welcome.languageButton')}
          aria-expanded={openPanel === 'language'}
          aria-controls={langPanelId}
          data-open={openPanel === 'language' ? 'true' : undefined}
          data-active-language={activeLanguageLabel}
          onClick={() => setOpenPanel((current) => (current === 'language' ? null : 'language'))}
        >
          <Globe className="first-run-prefs__icon" size={14} strokeWidth={1.65} aria-hidden="true" />
          <span className="first-run-prefs__label">{activeLanguageLabel}</span>
        </button>

        <span className="first-run-prefs__sep" aria-hidden="true" />

        <button
          ref={typoTriggerRef}
          type="button"
          className="first-run-prefs__trigger first-run-prefs__trigger--typo"
          aria-label={t('welcome.typographyPanel')}
          data-hbs-tooltip={t('welcome.typographyPanel')}
          aria-expanded={openPanel === 'typography'}
          aria-controls={typoPanelId}
          data-open={openPanel === 'typography' ? 'true' : undefined}
          onClick={() => setOpenPanel((current) => (current === 'typography' ? null : 'typography'))}
        >
          <Type className="first-run-prefs__icon" size={14} strokeWidth={1.65} aria-hidden="true" />
          <span className="first-run-prefs__label">{t('welcome.typographyButton')}</span>
        </button>
      </div>

      {openPanel === 'language' && (
        <div
          id={langPanelId}
          role="region"
          aria-label={t('welcome.languageButton')}
          className="first-run-prefs__popover first-run-prefs__popover--lang"
        >
          <button
            type="button"
            className="first-run-prefs__option first-run-prefs__option--system"
            aria-pressed={localePreference === 'system'}
            data-active={localePreference === 'system' ? 'true' : undefined}
            onClick={() => pickLocale('system')}
          >
            <span className="first-run-prefs__option-main">
              <span className="first-run-prefs__option-label">{t('welcome.languageFollowSystem')}</span>
              <span className="first-run-prefs__option-badge" lang={systemLocale}>
                {t('welcome.languageDetected', { language: detectedSystemLabel })}
              </span>
            </span>
            {localePreference === 'system' && (
              <Check className="first-run-prefs__check" size={14} strokeWidth={2} aria-hidden="true" />
            )}
          </button>

          <div className="first-run-prefs__divider" role="separator" />

          <div className="first-run-prefs__scroll first-run-prefs__lang-grid">
            {BUILTIN_LOCALE_OPTIONS.map((option) => {
              const isSelected = localePreference === option.value
              const isSystemEffective = localePreference === 'system' && locale === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  lang={option.value}
                  className="first-run-prefs__option"
                  aria-pressed={isSelected}
                  data-active={isSelected ? 'true' : undefined}
                  onClick={() => pickLocale(option.value)}
                >
                  <span className="first-run-prefs__option-label">{option.label}</span>
                  {isSelected ? (
                    <Check className="first-run-prefs__check" size={14} strokeWidth={2} aria-hidden="true" />
                  ) : isSystemEffective ? (
                    <span className="first-run-prefs__dot" aria-hidden="true" />
                  ) : null}
                </button>
              )
            })}
          </div>

          {extensionChoices.length > 0 && (
            <>
              <div className="first-run-prefs__divider" role="separator" />
              <div className="first-run-prefs__lang-grid">
                {extensionChoices.map((choice) => {
                  const isSelected = localePreference === choice.id
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      className="first-run-prefs__option"
                      aria-pressed={isSelected}
                      data-active={isSelected ? 'true' : undefined}
                      onClick={() => pickLocale(choice.id)}
                    >
                      <span className="first-run-prefs__option-label">{choice.label}</span>
                      {isSelected && (
                        <Check className="first-run-prefs__check" size={14} strokeWidth={2} aria-hidden="true" />
                      )}
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>
      )}

      {openPanel === 'typography' && (
        <div
          id={typoPanelId}
          role="region"
          aria-label={t('welcome.typographyPanel')}
          className="first-run-prefs__popover first-run-prefs__popover--typo"
        >
          <div className="first-run-typo__columns">
            <div className="first-run-typo__col">
              <div className="first-run-typo__section">
                <div className="first-run-typo__row">
                  <span className="first-run-typo__label">{t('welcome.fontSize')}</span>
                  <div className="first-run-typo__stepper">
                    <button
                      type="button"
                      className="first-run-typo__step-btn"
                      aria-label={t('welcome.fontSizeDecrease')}
                      disabled={typography.uiFontSize <= FONT_SIZE_MIN}
                      onClick={() => stepFontSize(-1)}
                    >
                      <Minus size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                    <span className="first-run-typo__size-value" data-testid="welcome-font-size-value">
                      {typography.uiFontSize}px
                    </span>
                    <button
                      type="button"
                      className="first-run-typo__step-btn"
                      aria-label={t('welcome.fontSizeIncrease')}
                      disabled={typography.uiFontSize >= FONT_SIZE_MAX}
                      onClick={() => stepFontSize(1)}
                    >
                      <Plus size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="first-run-typo__segments first-run-typo__segments--four" role="group" aria-label={t('welcome.fontSize')}>
                  {FONT_SIZE_PRESETS.map((size) => {
                    const active = typography.uiFontSize === size
                    return (
                      <button
                        key={size}
                        type="button"
                        className="first-run-typo__seg"
                        aria-pressed={active}
                        data-active={active ? 'true' : undefined}
                        onClick={() => {
                          if (!active) onUpdateAppearance({ uiFontSize: size })
                        }}
                      >
                        {size}px
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="first-run-typo__section">
                <div className="first-run-typo__row">
                  <span className="first-run-typo__label">{t('welcome.windowScale')}</span>
                  <span className="first-run-typo__meta">{typography.fontScale}%</span>
                </div>
                <div className="first-run-typo__segments" role="group" aria-label={t('welcome.windowScale')}>
                  {FONT_SCALE_OPTIONS.map((option) => {
                    const active = activeScaleValue === option.value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className="first-run-typo__seg"
                        aria-pressed={active}
                        data-active={active ? 'true' : undefined}
                        onClick={() => {
                          if (typography.fontScale !== option.value) {
                            onUpdateAppearance({ fontScale: option.value })
                          }
                        }}
                      >
                        {t(option.labelKey)}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="first-run-typo__section">
                <div className="first-run-typo__row">
                  <span className="first-run-typo__label">{t('welcome.fontStyle')}</span>
                </div>
                <div className="first-run-typo__segments" role="group" aria-label={t('welcome.fontStyle')}>
                  {FONT_STYLE_OPTIONS.map((option) => {
                    const active = typography.uiFontStyle === option.value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className="first-run-typo__seg"
                        style={{ fontWeight: option.weight }}
                        aria-pressed={active}
                        data-active={active ? 'true' : undefined}
                        onClick={() => {
                          if (!active) onUpdateAppearance({ uiFontStyle: option.value })
                        }}
                      >
                        {t(option.labelKey)}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="first-run-typo__col first-run-typo__col--fonts">
              <div className="first-run-typo__section first-run-typo__section--fill">
                <div className="first-run-typo__row">
                  <span className="first-run-typo__label">{t('welcome.fontFamily')}</span>
                  <span className="first-run-typo__meta first-run-typo__meta--truncate">
                    {typography.uiFontFamily ?? t('welcome.fontFamilySystem')}
                  </span>
                </div>
                <SearchField shellClassName="first-run-typo__search"
                  value={fontQuery}
                  placeholder={t('welcome.fontFamilySearch')}
                  aria-label={t('welcome.fontFamilySearch')}
                  onValueChange={setFontQuery}
                />
                <div className="first-run-typo__font-list" role="group" aria-label={t('welcome.fontFamily')}>
                  {!normalizedQuery && (
                    <button
                      type="button"
                      className="first-run-prefs__option"
                      aria-pressed={typography.uiFontFamily === null}
                      data-active={typography.uiFontFamily === null ? 'true' : undefined}
                      onClick={() => {
                        if (typography.uiFontFamily !== null) onUpdateAppearance({ uiFontFamily: null })
                      }}
                    >
                      <span className="first-run-prefs__option-label">{t('welcome.fontFamilySystem')}</span>
                      {typography.uiFontFamily === null && (
                        <Check className="first-run-prefs__check" size={14} strokeWidth={2} aria-hidden="true" />
                      )}
                    </button>
                  )}

                  {fontsLoading && availableFonts.length === 0 ? (
                    <div className="first-run-typo__empty">{t('welcome.fontFamilyLoading')}</div>
                  ) : filteredFonts.length === 0 && normalizedQuery ? (
                    <div className="first-run-typo__empty">{t('welcome.fontFamilyEmpty')}</div>
                  ) : (
                    filteredFonts.map((family) => {
                      const active = typography.uiFontFamily?.toLowerCase() === family.toLowerCase()
                      return (
                        <button
                          key={family}
                          type="button"
                          className="first-run-prefs__option"
                          aria-pressed={active}
                          data-active={active ? 'true' : undefined}
                          onClick={() => {
                            if (!active) onUpdateAppearance({ uiFontFamily: family })
                          }}
                        >
                          <span
                            className="first-run-prefs__option-label"
                            style={{ fontFamily: `${JSON.stringify(family)}, ${fallbackFontStack}` }}
                          >
                            {family}
                          </span>
                          {active && (
                            <Check className="first-run-prefs__check" size={14} strokeWidth={2} aria-hidden="true" />
                          )}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            </div>
          </div>

          {isTypographyCustomized && (
            <div className="first-run-typo__footer">
              <button type="button" className="first-run-typo__reset" onClick={resetTypography}>
                <RotateCcw size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>{t('welcome.fontReset')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
