// SPDX-License-Identifier: MPL-2.0
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from 'react'
import {
  APPEARANCE_DEFAULTS,
  normalizeAppearanceClampedInt,
  normalizeAppearanceComposerAttachmentLayout,
  normalizeAppearanceDiffMarkers,
  normalizeAppearanceFontFamily,
  normalizeAppearanceFontStyle,
  normalizeAppearanceReducedMotion,
  type AppearanceBootstrap,
  type AppearanceColorOverrides,
  type AppearanceColorRole,
  type AppearanceColorRoleOverride,
  type AppearanceComposerAttachmentLayout,
  type AppearanceDiffMarkers,
  type AppearanceDockSide,
  type AppearanceFontStyle,
  type AppearanceModeThemes,
  type AppearanceReducedMotion,
  type AppearanceSidebarSide,
  type ExtensionThemeSelection,
  type ResolvedThemePreset,
  type ThemePreset,
} from '@shared/app/productBootstrap'
import {
  normalizeAppearanceColorOverrides,
  parseAppearanceColorRoleSettingInput,
  resolveAppearanceColorTokens,
} from '@shared/settings/appearanceColorOverrides'
import { resolveExtensionsCustomization } from '@shared/extensions/extensionCustomization'
import type { ExtensionThemeContribution } from '@shared/extensions/extensionContracts'
import { findBuiltinThemeContribution } from '@shared/settings/builtinThemes'
import { resolveMonoFontFallbackStack, resolveUiFontFallbackStack } from '@shared/i18n/fontStacks'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useI18n } from '@/i18n/I18nProvider'

function fontStyleToWeight(style: AppearanceFontStyle): string {
  if (style === 'medium') return '500'
  if (style === 'semibold') return '600'
  return '400'
}

interface ExtraAppearancePreferences {
  uiFontSize: number
  uiFontStyle: AppearanceFontStyle
  contentFontFamily: string | null
  contentFontSize: number
  contentFontStyle: AppearanceFontStyle
  codeFontFamily: string | null
  codeFontSize: number
  codeFontStyle: AppearanceFontStyle
  reducedMotion: AppearanceReducedMotion
  separateModeThemes: boolean
  modeThemes: AppearanceModeThemes | null
  translucentSidebar: boolean
  contrast: number
  smartPunctuation: boolean
  fullWidthPage: boolean
  diffMarkers: AppearanceDiffMarkers
  composerAttachmentLayout: AppearanceComposerAttachmentLayout
  pasteLongTextAsAttachment: boolean
  showTurnEditedFilesSummary: boolean
  pointerCursor: boolean
  customizationSafeMode: boolean
}

const DEFAULT_EXTRAS: ExtraAppearancePreferences = {
  uiFontSize: APPEARANCE_DEFAULTS.uiFontSize,
  uiFontStyle: APPEARANCE_DEFAULTS.uiFontStyle,
  contentFontFamily: null,
  contentFontSize: APPEARANCE_DEFAULTS.contentFontSize,
  contentFontStyle: APPEARANCE_DEFAULTS.contentFontStyle,
  codeFontFamily: null,
  codeFontSize: APPEARANCE_DEFAULTS.codeFontSize,
  codeFontStyle: APPEARANCE_DEFAULTS.codeFontStyle,
  reducedMotion: APPEARANCE_DEFAULTS.reducedMotion,
  separateModeThemes: APPEARANCE_DEFAULTS.separateModeThemes,
  modeThemes: null,
  translucentSidebar: APPEARANCE_DEFAULTS.translucentSidebar,
  contrast: APPEARANCE_DEFAULTS.contrast,
  smartPunctuation: APPEARANCE_DEFAULTS.smartPunctuation,
  fullWidthPage: APPEARANCE_DEFAULTS.fullWidthPage,
  diffMarkers: APPEARANCE_DEFAULTS.diffMarkers,
  composerAttachmentLayout: APPEARANCE_DEFAULTS.composerAttachmentLayout,
  pasteLongTextAsAttachment: APPEARANCE_DEFAULTS.pasteLongTextAsAttachment,
  showTurnEditedFilesSummary: APPEARANCE_DEFAULTS.showTurnEditedFilesSummary,
  pointerCursor: APPEARANCE_DEFAULTS.pointerCursor,
  customizationSafeMode: APPEARANCE_DEFAULTS.customizationSafeMode,
}

function parseExtraAppearance(raw: Partial<AppearanceBootstrap> | null | undefined): ExtraAppearancePreferences {
  return {
    uiFontSize: normalizeAppearanceClampedInt(raw?.uiFontSize, APPEARANCE_DEFAULTS.uiFontSize, 11, 20),
    uiFontStyle: normalizeAppearanceFontStyle(raw?.uiFontStyle),
    contentFontFamily: normalizeAppearanceFontFamily(raw?.contentFontFamily),
    contentFontSize: normalizeAppearanceClampedInt(raw?.contentFontSize, APPEARANCE_DEFAULTS.contentFontSize, 12, 24),
    contentFontStyle: normalizeAppearanceFontStyle(raw?.contentFontStyle),
    codeFontFamily: normalizeAppearanceFontFamily(raw?.codeFontFamily),
    codeFontSize: normalizeAppearanceClampedInt(raw?.codeFontSize, APPEARANCE_DEFAULTS.codeFontSize, 10, 22),
    codeFontStyle: normalizeAppearanceFontStyle(raw?.codeFontStyle),
    reducedMotion: normalizeAppearanceReducedMotion(raw?.reducedMotion),
    separateModeThemes: typeof raw?.separateModeThemes === 'boolean' ? raw.separateModeThemes : APPEARANCE_DEFAULTS.separateModeThemes,
    modeThemes: raw?.modeThemes && typeof raw.modeThemes === 'object' ? raw.modeThemes : null,
    translucentSidebar: typeof raw?.translucentSidebar === 'boolean' ? raw.translucentSidebar : APPEARANCE_DEFAULTS.translucentSidebar,
    contrast: normalizeAppearanceClampedInt(raw?.contrast, APPEARANCE_DEFAULTS.contrast, 0, 100),
    smartPunctuation: typeof raw?.smartPunctuation === 'boolean' ? raw.smartPunctuation : APPEARANCE_DEFAULTS.smartPunctuation,
    fullWidthPage: typeof raw?.fullWidthPage === 'boolean' ? raw.fullWidthPage : APPEARANCE_DEFAULTS.fullWidthPage,
    diffMarkers: normalizeAppearanceDiffMarkers(raw?.diffMarkers),
    composerAttachmentLayout: normalizeAppearanceComposerAttachmentLayout(raw?.composerAttachmentLayout),
    pasteLongTextAsAttachment: typeof raw?.pasteLongTextAsAttachment === 'boolean' ? raw.pasteLongTextAsAttachment : APPEARANCE_DEFAULTS.pasteLongTextAsAttachment,
    showTurnEditedFilesSummary: typeof raw?.showTurnEditedFilesSummary === 'boolean' ? raw.showTurnEditedFilesSummary : APPEARANCE_DEFAULTS.showTurnEditedFilesSummary,
    pointerCursor: typeof raw?.pointerCursor === 'boolean' ? raw.pointerCursor : APPEARANCE_DEFAULTS.pointerCursor,
    customizationSafeMode: typeof raw?.customizationSafeMode === 'boolean'
      ? raw.customizationSafeMode
      : APPEARANCE_DEFAULTS.customizationSafeMode,
  }
}

export interface ThemeContextValue extends ExtraAppearancePreferences {
  themePreset: ThemePreset
  resolvedThemePreset: ResolvedThemePreset
  extensionTheme: ExtensionThemeSelection | null
  activeExtensionTheme: ExtensionThemeContribution | null
  colorOverrides: AppearanceColorOverrides | null
  fontScale: number
  uiFontFamily: string | null
  sidebarSide: AppearanceSidebarSide
  dockSide: AppearanceDockSide
  setCustomizationSafeMode: (safeMode: boolean) => Promise<void>
  setThemePreset: (themePreset: ThemePreset) => Promise<void>
  setThemePreview: (theme: ExtensionThemeSelection | null) => void
  activeMode: 'dark' | 'light'
  setExtensionTheme: (theme: ExtensionThemeSelection | null) => Promise<void>
  previewAppearanceColor: (role: AppearanceColorRole, value: AppearanceColorRoleOverride | null) => void
  setAppearanceColor: (role: AppearanceColorRole, value: AppearanceColorRoleOverride | null) => Promise<void>
  resetAppearanceColors: () => Promise<void>
  setFontScale: (fontScale: number) => Promise<void>
  setUiFontFamily: (fontFamily: string | null) => Promise<void>
  previewContrast: (contrast: number) => void
  updateAppearancePatch: (patch: Partial<AppearanceBootstrap>) => Promise<void>
  resetAppearanceToDefaults: () => Promise<void>
}

export const ThemeContext = (import.meta.hot?.data.context as ReturnType<typeof createContext<ThemeContextValue | null>> | undefined)
  ?? createContext<ThemeContextValue | null>(null)
if (import.meta.hot) import.meta.hot.data.context = ThemeContext

const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)'
const SYSTEM_REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function subscribeToSystemTheme(onChange: () => void) {
  const query = window.matchMedia?.(SYSTEM_DARK_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

function systemPrefersDark() {
  return typeof window !== 'undefined' && !!window.matchMedia?.(SYSTEM_DARK_QUERY).matches
}

function subscribeToSystemReducedMotion(onChange: () => void) {
  const query = window.matchMedia?.(SYSTEM_REDUCED_MOTION_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

function systemPrefersReducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.(SYSTEM_REDUCED_MOTION_QUERY).matches
}

export function ThemeProvider({ children }: PropsWithChildren) {
  const { locale, languageTag } = useI18n()
  const activeFontTag = languageTag || locale
  const [themePreset, setThemePresetState] = useState<ThemePreset>('light')
  const [fontScale, setFontScaleState] = useState(100)
  const [uiFontFamily, setUiFontFamilyState] = useState<string | null>(null)
  const [themePreview, setThemePreview] = useState<ExtensionThemeSelection | null>(null)
  const [extensionTheme, setExtensionThemeState] = useState<ExtensionThemeSelection | null>(null)
  const [colorOverrides, setColorOverridesState] = useState<AppearanceColorOverrides | null>(null)
  const [extras, setExtras] = useState<ExtraAppearancePreferences>(DEFAULT_EXTRAS)
  const { extensions } = useInstalledExtensions()
  const themeRevision = useRef(0)
  const colorRevision = useRef(0)
  const committedColorOverrides = useRef<AppearanceColorOverrides | null>(null)
  const fontRevision = useRef(0)
  const fontFamilyRevision = useRef(0)
  const extrasRevision = useRef(0)
  const committedExtras = useRef<ExtraAppearancePreferences>(DEFAULT_EXTRAS)
  const darkSystemTheme = useSyncExternalStore(subscribeToSystemTheme, systemPrefersDark, () => false)
  const osReducedMotion = useSyncExternalStore(subscribeToSystemReducedMotion, systemPrefersReducedMotion, () => false)

  const findExtTheme = (sel: ExtensionThemeSelection | null | undefined) => (
    sel
      ? findBuiltinThemeContribution(sel)
        ?? extensions
          .find((extension) => extension.enabled && extension.id === sel.extensionId)
          ?.contributes.themes.find((theme) => theme.id === sel.themeId)
        ?? null
      : null
  )

  const globalExtensionTheme = findExtTheme(extensionTheme)
  const isDarkPolarity = extras.separateModeThemes
    ? (themePreset === 'system'
        ? darkSystemTheme
        : (globalExtensionTheme ? globalExtensionTheme.baseTheme === 'dark' : themePreset === 'dark'))
    : false
  const activeModeProfile = extras.separateModeThemes
    ? (isDarkPolarity ? extras.modeThemes?.dark : extras.modeThemes?.light)
    : undefined

  const effectiveExtensionSelection = extras.separateModeThemes && activeModeProfile?.extensionTheme !== undefined
    ? activeModeProfile.extensionTheme
    : extensionTheme
  const activeExtensionTheme = findExtTheme(themePreview) ?? findExtTheme(effectiveExtensionSelection)

  const resolvedThemePreset: ResolvedThemePreset = activeExtensionTheme?.baseTheme
    ?? (extras.separateModeThemes
        ? (activeModeProfile?.themePreset ?? (isDarkPolarity ? 'dark' : 'light'))
        : (themePreset === 'system' ? (darkSystemTheme ? 'dark' : 'light') : themePreset))

  const effectiveUiFontFamily = extras.separateModeThemes
    ? (activeModeProfile?.uiFontFamily ?? uiFontFamily)
    : uiFontFamily

  const effectiveReducedMotion = extras.reducedMotion === 'on'
    ? true
    : extras.reducedMotion === 'off'
      ? false
      : osReducedMotion

  useEffect(() => {
    let disposed = false
    const initialThemeRevision = themeRevision.current
    const initialColorRevision = colorRevision.current
    const initialFontRevision = fontRevision.current
    const initialFontFamilyRevision = fontFamilyRevision.current
    const initialExtrasRevision = extrasRevision.current
    const stop = window.workbench?.onProductBootstrapChanged?.((bootstrap) => {
      if (disposed) return
      themeRevision.current += 1
      colorRevision.current += 1
      fontRevision.current += 1
      fontFamilyRevision.current += 1
      extrasRevision.current += 1
      const normalizedColors = normalizeAppearanceColorOverrides(bootstrap.appearance.colors) ?? null
      const nextExtras = parseExtraAppearance(bootstrap.appearance)
      committedColorOverrides.current = normalizedColors
      committedExtras.current = nextExtras
      setThemePresetState(bootstrap.appearance.themePreset)
      setExtensionThemeState(bootstrap.appearance.extensionTheme ?? null)
      setColorOverridesState(normalizedColors)
      setFontScaleState(bootstrap.appearance.fontScale)
      setUiFontFamilyState(normalizeAppearanceFontFamily(bootstrap.appearance.uiFontFamily))
      setExtras(nextExtras)
    })

    window.workbench?.getProductBootstrap?.()
      .then((bootstrap) => {
        if (!disposed) {
          if (themeRevision.current === initialThemeRevision) {
            setThemePresetState(bootstrap?.appearance?.themePreset ?? 'light')
            setExtensionThemeState(bootstrap?.appearance?.extensionTheme ?? null)
          }
          if (colorRevision.current === initialColorRevision) {
            const normalizedColors = normalizeAppearanceColorOverrides(bootstrap?.appearance?.colors) ?? null
            committedColorOverrides.current = normalizedColors
            setColorOverridesState(normalizedColors)
          }
          if (fontRevision.current === initialFontRevision) {
            setFontScaleState(bootstrap?.appearance?.fontScale ?? 100)
          }
          if (fontFamilyRevision.current === initialFontFamilyRevision) {
            setUiFontFamilyState(normalizeAppearanceFontFamily(bootstrap?.appearance?.uiFontFamily))
          }
          if (extrasRevision.current === initialExtrasRevision) {
            const nextExtras = parseExtraAppearance(bootstrap?.appearance)
            committedExtras.current = nextExtras
            setExtras(nextExtras)
          }
        }
      })
      .catch(() => {})

    return () => {
      disposed = true
      stop?.()
    }
  }, [])

  const resolvedCustomization = useMemo(
    () => resolveExtensionsCustomization(extensions, extras.customizationSafeMode),
    [extensions, extras.customizationSafeMode],
  )

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.hbsCustomizationSafeMode = extras.customizationSafeMode ? 'true' : 'false'
    const head = document.head
    if (!head) return

    const activeKeys = new Set(resolvedCustomization.stylesheets.map((sheet) => sheet.key))
    const existingNodes = new Map<string, HTMLStyleElement>()
    for (const element of head.querySelectorAll<HTMLStyleElement>('style[data-hbs-extension-style]')) {
      const key = element.dataset.hbsExtensionStyle
      if (!key || !activeKeys.has(key) || existingNodes.has(key)) {
        element.remove()
      } else {
        existingNodes.set(key, element)
      }
    }

    for (const sheet of resolvedCustomization.stylesheets) {
      let styleNode = existingNodes.get(sheet.key)
      if (!styleNode) {
        styleNode = document.createElement('style')
        styleNode.dataset.hbsExtensionStyle = sheet.key
        styleNode.dataset.hbsExtensionPackage = sheet.packageId
        styleNode.textContent = sheet.css
        head.append(styleNode)
      } else {
        styleNode.dataset.hbsExtensionPackage = sheet.packageId
        if (styleNode.textContent !== sheet.css) {
          styleNode.textContent = sheet.css
        }
        if (head.lastElementChild !== styleNode) {
          head.append(styleNode)
        }
      }
    }
  }, [extras.customizationSafeMode, resolvedCustomization.stylesheets])

  useLayoutEffect(() => () => {
    delete document.documentElement.dataset.hbsCustomizationSafeMode
    for (const element of document.head?.querySelectorAll('style[data-hbs-extension-style]') ?? []) {
      element.remove()
    }
  }, [])

  useLayoutEffect(() => {
    const root = document.documentElement
    const changed = root.dataset.hbsTheme && root.dataset.hbsTheme !== resolvedThemePreset
    root.dataset.hbsTheme = resolvedThemePreset
    // Keep existing CSS consumers on the same resolved theme during migration.
    root.dataset.themePreset = resolvedThemePreset
    if (changed && !effectiveReducedMotion) root.classList.add('hbs-anim')
    const timer = window.setTimeout(() => root.classList.remove('hbs-anim'), 300)
    return () => {
      window.clearTimeout(timer)
      root.classList.remove('hbs-anim')
    }
  }, [effectiveReducedMotion, resolvedThemePreset])

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.hbsReducedMotion = effectiveReducedMotion ? 'reduce' : 'no-preference'
    root.dataset.hbsTranslucentSidebar = extras.translucentSidebar ? 'true' : 'false'
    root.dataset.hbsFullWidth = extras.fullWidthPage ? 'true' : 'false'
    root.dataset.hbsDiffMarkers = extras.diffMarkers
    root.dataset.hbsPointerCursor = extras.pointerCursor ? 'true' : 'false'
    root.dataset.hbsSidebarSide = resolvedCustomization.sidebarSide
    root.dataset.hbsDockSide = resolvedCustomization.dockSide
    return () => {
      delete root.dataset.hbsReducedMotion
      delete root.dataset.hbsTranslucentSidebar
      delete root.dataset.hbsFullWidth
      delete root.dataset.hbsDiffMarkers
      delete root.dataset.hbsPointerCursor
      delete root.dataset.hbsSidebarSide
      delete root.dataset.hbsDockSide
    }
  }, [
    effectiveReducedMotion,
    extras.diffMarkers,
    extras.fullWidthPage,
    extras.pointerCursor,
    extras.translucentSidebar,
    resolvedCustomization.dockSide,
    resolvedCustomization.sidebarSide,
  ])

  useLayoutEffect(() => {
    const style = document.documentElement.style
    const derivedTokens = resolveAppearanceColorTokens({
      resolvedThemePreset,
      extensionTokens: activeExtensionTheme?.tokens,
      overrides: colorOverrides,
      contrast: extras.contrast,
    })
    const uiScaleRatio = Number((extras.uiFontSize / APPEARANCE_DEFAULTS.uiFontSize).toFixed(4))
    const userContentSize = Number((extras.contentFontSize - 1.5).toFixed(2))
    const tokens = Object.entries({
      ...(activeExtensionTheme?.tokens ?? {}),
      ...derivedTokens,
      ...(effectiveUiFontFamily ? { '--font-family': `${JSON.stringify(effectiveUiFontFamily)}, ${resolveUiFontFallbackStack(activeFontTag)}` } : {}),
      ...(extras.codeFontFamily ? { '--font-mono': `${JSON.stringify(extras.codeFontFamily)}, ${resolveMonoFontFallbackStack(activeFontTag)}` } : {}),
      ...(extras.contentFontFamily ? { '--hbs-content-font-family': `${JSON.stringify(extras.contentFontFamily)}, var(--font-family)` } : {}),
      ...(extras.uiFontStyle !== 'normal' ? { '--hbs-ui-font-weight': fontStyleToWeight(extras.uiFontStyle) } : {}),
      ...(extras.contentFontStyle !== 'normal' ? { '--hbs-content-font-weight': fontStyleToWeight(extras.contentFontStyle) } : {}),
      ...(extras.codeFontStyle !== 'normal' ? { '--hbs-code-font-weight': fontStyleToWeight(extras.codeFontStyle) } : {}),
      ...(extras.contentFontSize !== APPEARANCE_DEFAULTS.contentFontSize
        ? {
            '--hbs-content-font-size': `${extras.contentFontSize}px`,
            '--hbs-user-content-font-size': `${userContentSize}px`,
          }
        : {}),
      ...(extras.codeFontSize !== APPEARANCE_DEFAULTS.codeFontSize
        ? { '--hbs-code-font-size': `${extras.codeFontSize}px` }
        : {}),
      ...(extras.uiFontSize !== APPEARANCE_DEFAULTS.uiFontSize
        ? { '--hbs-ui-font-size': `${extras.uiFontSize}px` }
        : {}),
    })
    const previous = tokens.map(([name]) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])
    for (const [name, value] of tokens) style.setProperty(name, value)
    // Native page zoom owns fontScale density; --ui-scale carries explicit UI pixel font size ratio (1 at default 14px).
    style.setProperty('--ui-scale', String(uiScaleRatio))
    return () => {
      for (const [name, value, priority] of previous) {
        if (value) style.setProperty(name, value, priority)
        else style.removeProperty(name)
      }
      style.setProperty('--ui-scale', '1')
    }
  }, [
    activeExtensionTheme,
    colorOverrides,
    effectiveUiFontFamily,
    extras.codeFontFamily,
    extras.codeFontSize,
    extras.codeFontStyle,
    extras.contentFontFamily,
    extras.contentFontSize,
    extras.contentFontStyle,
    extras.contrast,
    extras.uiFontSize,
    extras.uiFontStyle,
    fontScale,
    locale,
    resolvedThemePreset,
  ])

  const applyAppearancePatch = useCallback(async (patch: Partial<AppearanceBootstrap>) => {
    const previousExtras = committedExtras.current
    const previousTheme = themePreset
    const previousExt = extensionTheme
    const previousFont = uiFontFamily
    const previousColors = committedColorOverrides.current
    const revision = ++extrasRevision.current

    const mergedExtras = parseExtraAppearance({
      ...committedExtras.current,
      ...patch,
    })
    setExtras(mergedExtras)
    if (patch.themePreset !== undefined) setThemePresetState(patch.themePreset)
    if (patch.extensionTheme !== undefined) setExtensionThemeState(patch.extensionTheme ?? null)
    if (patch.uiFontFamily !== undefined) setUiFontFamilyState(normalizeAppearanceFontFamily(patch.uiFontFamily))
    if (patch.colors !== undefined) {
      setColorOverridesState(normalizeAppearanceColorOverrides(patch.colors) ?? null)
    }

    try {
      await window.workbench?.updateProductBootstrap?.({ appearance: patch })
      if (extrasRevision.current === revision) {
        committedExtras.current = mergedExtras
        if (patch.colors !== undefined) {
          committedColorOverrides.current = normalizeAppearanceColorOverrides(patch.colors) ?? null
        }
      }
    } catch (error) {
      if (extrasRevision.current === revision) {
        setExtras(previousExtras)
        if (patch.themePreset !== undefined) setThemePresetState(previousTheme)
        if (patch.extensionTheme !== undefined) setExtensionThemeState(previousExt)
        if (patch.uiFontFamily !== undefined) setUiFontFamilyState(previousFont)
        if (patch.colors !== undefined) setColorOverridesState(previousColors)
      }
      throw error
    }
  }, [extensionTheme, themePreset, uiFontFamily])

  const value = useMemo<ThemeContextValue>(() => ({
    themePreset,
    resolvedThemePreset,
    extensionTheme,
    activeExtensionTheme,
    colorOverrides,
    fontScale,
    uiFontFamily,
    ...extras,
    sidebarSide: resolvedCustomization.sidebarSide,
    dockSide: resolvedCustomization.dockSide,
    setCustomizationSafeMode: async (safeMode) => {
      await applyAppearancePatch({ customizationSafeMode: safeMode })
    },
    setThemePreset: async (nextThemePreset) => {
      const previous = themePreset
      const previousExtension = extensionTheme
      const revision = ++themeRevision.current
      setThemePresetState(nextThemePreset)
      setExtensionThemeState(null)
      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: {
            themePreset: nextThemePreset,
            extensionTheme: null,
          },
        })
      } catch {
        if (themeRevision.current === revision) {
          setThemePresetState(previous)
          setExtensionThemeState(previousExtension)
        }
      }
    },
    activeMode: isDarkPolarity ? 'dark' : 'light',
    setThemePreview,
    setExtensionTheme: async (nextTheme) => {
      const previous = extensionTheme
      const revision = ++themeRevision.current
      setExtensionThemeState(nextTheme)
      try {
        await window.workbench?.updateProductBootstrap?.({ appearance: { extensionTheme: nextTheme } })
      } catch (error) {
        if (themeRevision.current === revision) setExtensionThemeState(previous)
        throw error
      }
    },
    previewAppearanceColor: (role, rawValue) => {
      try {
        const parsed = parseAppearanceColorRoleSettingInput(role, rawValue)
        colorRevision.current += 1
        setColorOverridesState((current) => {
          const merged: Record<string, AppearanceColorRoleOverride> = { ...(current ?? {}) }
          if (parsed === null) delete merged[role]
          else merged[role] = parsed
          return normalizeAppearanceColorOverrides(merged) ?? null
        })
      } catch {
        // Ignore transient invalid drafts during interactive preview.
      }
    },
    setAppearanceColor: async (role, rawValue) => {
      const parsed = parseAppearanceColorRoleSettingInput(role, rawValue)
      const previous = committedColorOverrides.current
      const revision = ++colorRevision.current
      const merged: Record<string, AppearanceColorRoleOverride> = { ...(colorOverrides ?? {}) }
      if (parsed === null) delete merged[role]
      else merged[role] = parsed
      const next = normalizeAppearanceColorOverrides(merged) ?? null
      setColorOverridesState(next)
      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: { colors: next },
        })
        if (colorRevision.current === revision) committedColorOverrides.current = next
      } catch (error) {
        if (colorRevision.current === revision) setColorOverridesState(previous)
        throw error
      }
    },
    resetAppearanceColors: async () => {
      const previous = committedColorOverrides.current
      const revision = ++colorRevision.current
      setColorOverridesState(null)
      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: { colors: null },
        })
        if (colorRevision.current === revision) committedColorOverrides.current = null
      } catch (error) {
        if (colorRevision.current === revision) setColorOverridesState(previous)
        throw error
      }
    },
    setFontScale: async (nextFontScale) => {
      const previous = fontScale
      const revision = ++fontRevision.current
      const normalized = Math.min(130, Math.max(85, Math.round(nextFontScale)))
      setFontScaleState(normalized)
      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: {
            fontScale: normalized,
          },
        })
      } catch {
        if (fontRevision.current === revision) setFontScaleState(previous)
      }
    },
    setUiFontFamily: async (nextFontFamily) => {
      const normalized = normalizeAppearanceFontFamily(nextFontFamily)
      const previous = uiFontFamily
      const revision = ++fontFamilyRevision.current
      setUiFontFamilyState(normalized)
      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: {
            uiFontFamily: normalized,
          },
        })
      } catch (error) {
        if (fontFamilyRevision.current === revision) setUiFontFamilyState(previous)
        throw error
      }
    },
    previewContrast: (nextContrast) => {
      const clamped = normalizeAppearanceClampedInt(nextContrast, APPEARANCE_DEFAULTS.contrast, 0, 100)
      extrasRevision.current += 1
      setExtras((current) => ({ ...current, contrast: clamped }))
    },
    updateAppearancePatch: applyAppearancePatch,
    resetAppearanceToDefaults: async () => {
      const previousExtras = committedExtras.current
      const previousTheme = themePreset
      const previousExt = extensionTheme
      const previousFont = uiFontFamily
      const previousColors = committedColorOverrides.current
      const previousScale = fontScale
      const revision = ++extrasRevision.current
      themeRevision.current += 1
      colorRevision.current += 1
      fontRevision.current += 1
      fontFamilyRevision.current += 1

      setThemePresetState('system')
      setExtensionThemeState(null)
      setColorOverridesState(null)
      setUiFontFamilyState(null)
      setFontScaleState(100)
      setExtras(DEFAULT_EXTRAS)

      try {
        await window.workbench?.updateProductBootstrap?.({
          appearance: {
            themePreset: 'system',
            extensionTheme: null,
            colors: null,
            uiFontFamily: null,
            fontScale: 100,
            uiFontSize: APPEARANCE_DEFAULTS.uiFontSize,
            uiFontStyle: APPEARANCE_DEFAULTS.uiFontStyle,
            contentFontFamily: null,
            contentFontSize: APPEARANCE_DEFAULTS.contentFontSize,
            contentFontStyle: APPEARANCE_DEFAULTS.contentFontStyle,
            codeFontFamily: null,
            codeFontSize: APPEARANCE_DEFAULTS.codeFontSize,
            codeFontStyle: APPEARANCE_DEFAULTS.codeFontStyle,
            reducedMotion: APPEARANCE_DEFAULTS.reducedMotion,
            separateModeThemes: APPEARANCE_DEFAULTS.separateModeThemes,
            modeThemes: null,
            translucentSidebar: APPEARANCE_DEFAULTS.translucentSidebar,
            contrast: APPEARANCE_DEFAULTS.contrast,
            smartPunctuation: APPEARANCE_DEFAULTS.smartPunctuation,
            fullWidthPage: APPEARANCE_DEFAULTS.fullWidthPage,
            diffMarkers: APPEARANCE_DEFAULTS.diffMarkers,
            composerAttachmentLayout: APPEARANCE_DEFAULTS.composerAttachmentLayout,
            pasteLongTextAsAttachment: APPEARANCE_DEFAULTS.pasteLongTextAsAttachment,
            showTurnEditedFilesSummary: APPEARANCE_DEFAULTS.showTurnEditedFilesSummary,
            pointerCursor: APPEARANCE_DEFAULTS.pointerCursor,
            customizationSafeMode: APPEARANCE_DEFAULTS.customizationSafeMode,
          },
        })
        if (extrasRevision.current === revision) {
          committedExtras.current = DEFAULT_EXTRAS
          committedColorOverrides.current = null
        }
      } catch (error) {
        if (extrasRevision.current === revision) {
          setThemePresetState(previousTheme)
          setExtensionThemeState(previousExt)
          setColorOverridesState(previousColors)
          setUiFontFamilyState(previousFont)
          setFontScaleState(previousScale)
          setExtras(previousExtras)
        }
        throw error
      }
    },
  }), [
    activeExtensionTheme,
    isDarkPolarity,
    applyAppearancePatch,
    colorOverrides,
    extensionTheme,
    extras,
    fontScale,
    resolvedCustomization.dockSide,
    resolvedCustomization.sidebarSide,
    resolvedThemePreset,
    themePreset,
    uiFontFamily,
  ])

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  )
}

export function useThemeOptional() {
  return useContext(ThemeContext)
}

export function useTheme() {
  const context = useContext(ThemeContext)
  if (!context) {
    throw new Error('useTheme must be used within ThemeProvider')
  }
  return context
}
