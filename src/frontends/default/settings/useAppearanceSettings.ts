// SPDX-License-Identifier: MPL-2.0
import {
  createElement,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type SyntheticEvent,
} from 'react'
import { useLocation } from 'react-router-dom'
import { useI18n } from '@/i18n/I18nProvider'
import { useWorkbenchStore } from '@/store'
import { useFileIconMode, updateFileIconMode } from '@/features/content/fileIconPreferences'
import { updateReadingWidth } from '@/features/content/readingWidthPreferences'
import { useChatNavigationRailPreferences, updateChatNavigationRailPreferences } from '@/features/content/navigationRailPreferences'
import { useModelSelectorPreferences, updateModelSelectorAppearance } from '@/features/chat/models/modelSelectorPreferences'
import { type PrototypeFormBlockInput, type PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import {
  APPEARANCE_DEFAULTS,
  normalizeAppearanceClampedInt,
  normalizeAppearanceFontFamily,
  normalizeSystemFontFamilies,
  type AppearanceBootstrap,
  type AppearanceFontStyle,
} from '@shared/app/productBootstrap'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import {
  ACCENT_COLOR_PRESETS,
  ADVANCED_APPEARANCE_COLOR_ROLES,
  CORE_APPEARANCE_COLOR_ROLES,
  isAdvancedAppearanceColorSettingKey,
  normalizeUserHexDraft,
  PROTOTYPE_THEMES,
  resolveAppearanceRoleSwatch,
} from './prototypeThemes'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { BUILTIN_SETTINGS, type BuiltinSettingKey } from '@shared/settings/settingsRegistry'
import {
  APPEARANCE_COLOR_ROLES,
  normalizeAppearanceColorOverrides,
  resolveRoleColorForTheme,
  type AppearanceColorRole,
  type AppearanceColorRoleOverride,
} from '@shared/settings/appearanceColorOverrides'
import { BUILTIN_THEME_CONTRIBUTIONS, BUILTIN_THEME_EXTENSION_ID, findBuiltinThemeContribution } from '@shared/settings/builtinThemes'
import { useSettingsDraft, useSettingsDraftRef } from './settingsSectionDrafts'
import { ChannelLayoutPicker } from './ChannelLayoutPicker'
import type { SettingsSectionForm, SettingsSectionModel } from './settingsSectionForm'

export function useAppearanceSettings(form: SettingsSectionForm): SettingsSectionModel {
  const { uiText, setError, menu, setMenu, busy, run, settingRow, settingToggle, settingSegments } = form
  const location = useLocation()
  const ui = usePrototypeUi()
  const { theme, readingWidth } = form
  const { t } = useI18n()
  const { extensions } = useInstalledExtensions()
  const thinkingDisplayMode = useWorkbenchStore((state) => state.thinkingDisplayMode)
  const setThinkingDisplayMode = useWorkbenchStore((state) => state.setThinkingDisplayMode)
  const navigation = useChatNavigationRailPreferences()
  const modelSelector = useModelSelectorPreferences()
  const fileMode = useFileIconMode()
  const [colorDrafts, setColorDrafts] = useSettingsDraft<Record<string, string>>('appearance.colorDrafts', {})
  const [pxDrafts, setPxDrafts] = useSettingsDraft<Record<string, string>>('appearance.pxDrafts', {})
  const [contrastDraft, setContrastDraft] = useSettingsDraft<number | null>('appearance.contrastDraft', null)
  const [advColorsOpen, setAdvColorsOpen] = useSettingsDraft('appearance.advColorsOpen', false)
  const [accentCustomForced, setAccentCustomForced] = useSettingsDraft('appearance.accentCustomForced', false)
  const [editingModeTarget, setEditingModeTarget] = useSettingsDraft<'light' | 'dark'>('appearance.editingModeTarget', () => (
    theme.resolvedThemePreset === 'dark' ? 'dark' : 'light'
  ))
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const fontMenuOpen = menu === 'appearance.uiFontFamily' || menu === 'appearance.contentFontFamily' || menu === 'appearance.codeFontFamily'
  useEffect(() => {
    if (!fontMenuOpen) return
    let active = true
    const loadFonts = async () => {
      try {
        const localQuery = (window as Window & { queryLocalFonts?: () => Promise<Array<{ family?: string }>> }).queryLocalFonts
        if (typeof localQuery === 'function') {
          const entries = await localQuery.call(window)
          const normalized = normalizeSystemFontFamilies(entries.map((entry) => entry?.family))
          if (active && normalized.length > 0) {
            setSystemFonts(normalized)
            return
          }
        }
      } catch {
        // Fall back to main-process font enumeration when Local Font Access is unavailable or denied.
      }
      if (!active) return
      try {
        const hostFonts = await window.workbench?.listSystemFonts?.()
        const normalized = normalizeSystemFontFamilies(hostFonts ?? [])
        if (active && normalized.length > 0) setSystemFonts(normalized)
      } catch {
        // Keep system font option usable even when enumeration fails.
      }
    }
    void loadFonts()
    return () => { active = false }
  }, [fontMenuOpen])
  const resolveThemeContribution = (selection: { extensionId: string; themeId: string } | null | undefined) => (
    selection
      ? findBuiltinThemeContribution(selection)
        ?? extensions
          .find((ext) => ext.enabled && ext.id === selection.extensionId)
          ?.contributes.themes.find((item) => item.id === selection.themeId)
        ?? null
      : null
  )
  const lastLightSelection = useSettingsDraftRef<{ preset: 'light' | 'paper' | 'eink' } | { ext: { extensionId: string; themeId: string } }>('appearance.lastLightSelection', { preset: 'light' })
  const lastDarkSelection = useSettingsDraftRef<{ preset: 'dark' } | { ext: { extensionId: string; themeId: string } }>('appearance.lastDarkSelection', { preset: 'dark' })
  useEffect(() => {
    if (theme.extensionTheme) {
      const matched = resolveThemeContribution(theme.extensionTheme)
      const base = matched?.baseTheme ?? theme.activeExtensionTheme?.baseTheme
      if (base === 'dark') lastDarkSelection.current = { ext: theme.extensionTheme }
      else if (base) lastLightSelection.current = { ext: theme.extensionTheme }
    } else if (theme.themePreset === 'system') {
      lastLightSelection.current = { preset: 'light' }
      lastDarkSelection.current = { preset: 'dark' }
    } else if (theme.themePreset === 'dark') {
      lastDarkSelection.current = { preset: 'dark' }
    } else if (theme.themePreset === 'light' || theme.themePreset === 'paper' || theme.themePreset === 'eink') {
      lastLightSelection.current = { preset: theme.themePreset }
    }
  }, [extensions, theme.activeExtensionTheme?.baseTheme, theme.extensionTheme, theme.themePreset])
  useEffect(() => {
    if (!location.hash) return
    let key = ''
    try { key = decodeURIComponent(location.hash.slice(1)) } catch { return }
    if (isAdvancedAppearanceColorSettingKey(key)) setAdvColorsOpen(true)
  }, [location.hash])
  const uiFontSize = theme.uiFontSize ?? APPEARANCE_DEFAULTS.uiFontSize
  const contentFontSize = theme.contentFontSize ?? APPEARANCE_DEFAULTS.contentFontSize
  const codeFontSize = theme.codeFontSize ?? APPEARANCE_DEFAULTS.codeFontSize
  const reducedMotion = theme.reducedMotion ?? APPEARANCE_DEFAULTS.reducedMotion
  const separateModeThemes = theme.separateModeThemes ?? APPEARANCE_DEFAULTS.separateModeThemes
  const modeThemes = theme.modeThemes ?? null
  const uiFontStyle = theme.uiFontStyle ?? APPEARANCE_DEFAULTS.uiFontStyle
  const contentFontFamily = theme.contentFontFamily?.trim() || null
  const contentFontStyle = theme.contentFontStyle ?? APPEARANCE_DEFAULTS.contentFontStyle
  const codeFontFamily = theme.codeFontFamily?.trim() || null
  const codeFontStyle = theme.codeFontStyle ?? APPEARANCE_DEFAULTS.codeFontStyle
  const translucentSidebar = theme.translucentSidebar ?? APPEARANCE_DEFAULTS.translucentSidebar
  const contrast = theme.contrast ?? APPEARANCE_DEFAULTS.contrast
  const smartPunctuation = theme.smartPunctuation ?? APPEARANCE_DEFAULTS.smartPunctuation
  const fullWidthPage = theme.fullWidthPage ?? APPEARANCE_DEFAULTS.fullWidthPage
  const diffMarkers = theme.diffMarkers ?? APPEARANCE_DEFAULTS.diffMarkers
  const composerAttachmentLayout = theme.composerAttachmentLayout ?? APPEARANCE_DEFAULTS.composerAttachmentLayout
  const pasteLongTextAsAttachment = theme.pasteLongTextAsAttachment ?? APPEARANCE_DEFAULTS.pasteLongTextAsAttachment
  const showTurnEditedFilesSummary = theme.showTurnEditedFilesSummary ?? APPEARANCE_DEFAULTS.showTurnEditedFilesSummary
  const pointerCursor = theme.pointerCursor ?? APPEARANCE_DEFAULTS.pointerCursor

  const saveAppearance = (patch: Partial<AppearanceBootstrap>) => run(async () => {
    if (theme.updateAppearancePatch) {
      await theme.updateAppearancePatch(patch)
    } else {
      await window.workbench?.updateProductBootstrap?.({ appearance: patch })
    }
  })

  const availableFontFamilies = useMemo(() => fontMenuOpen ? normalizeSystemFontFamilies([
    ...systemFonts,
    ...(theme.uiFontFamily ? [theme.uiFontFamily] : []),
    ...(modeThemes?.light?.uiFontFamily ? [modeThemes.light.uiFontFamily] : []),
    ...(modeThemes?.dark?.uiFontFamily ? [modeThemes.dark.uiFontFamily] : []),
    ...(contentFontFamily ? [contentFontFamily] : []),
    ...(codeFontFamily ? [codeFontFamily] : []),
  ]) : [], [fontMenuOpen, systemFonts, theme.uiFontFamily, modeThemes?.light?.uiFontFamily, modeThemes?.dark?.uiFontFamily, contentFontFamily, codeFontFamily])

  const fontStyleChoices: readonly { id: AppearanceFontStyle; label: string }[] = [
    { id: 'normal', label: uiText('常规') },
    { id: 'medium', label: uiText('中等') },
    { id: 'semibold', label: uiText('半粗') },
  ]

  const buildFontStylePill = (
    menuId: string,
    ariaLabel: string,
    currentStyle: AppearanceFontStyle,
    onPick: (next: AppearanceFontStyle) => void,
  ) => ({
    id: menuId,
    ariaLabel,
    valueLabel: fontStyleChoices.find((item) => item.id === currentStyle)?.label ?? uiText('常规'),
    open: menu === menuId,
    toggle: () => setMenu(menu === menuId ? null : menuId),
    close: () => setMenu(null),
    options: fontStyleChoices.map((choice) => ({
      id: choice.id,
      label: choice.label,
      active: choice.id === currentStyle,
      pick: () => {
        setMenu(null)
        onPick(choice.id)
      },
    })),
  })

  const buildFontFamilyPill = (
    menuId: string,
    ariaLabel: string,
    currentFamily: string | null,
    defaultLabel: string,
    onPick: (family: string | null) => void,
  ) => ({
    id: menuId,
    ariaLabel,
    valueLabel: currentFamily ?? defaultLabel,
    maxWidth: '220px',
    open: menu === menuId,
    toggle: () => setMenu(menu === menuId ? null : menuId),
    close: () => setMenu(null),
    topOption: {
      label: defaultLabel,
      active: !currentFamily,
      pick: () => {
        setMenu(null)
        onPick(null)
      },
    },
    options: (menu === menuId ? availableFontFamilies : []).map((family) => ({
      id: family,
      label: family,
      fontFamily: family,
      active: currentFamily?.toLowerCase() === family.toLowerCase(),
      pick: () => {
        setMenu(null)
        onPick(family)
      },
    })),
  })

  const buildPxSizeRow = (
    key: 'appearance.uiFontSize' | 'appearance.contentFontSize' | 'appearance.codeFontSize',
    field: 'uiFontSize' | 'contentFontSize' | 'codeFontSize',
    currentVal: number,
  ): PrototypeFormRowInput => {
    const { min, max } = BUILTIN_SETTINGS[key]
    return {
      ...settingRow(key),
      isInput: true,
      inputW: '48px',
      inputMode: 'numeric',
      unitSuffix: 'px',
      dval: pxDrafts[key] ?? String(currentVal),
      locked: busy,
      input: (event) => {
        const val = event.currentTarget.value
        setPxDrafts((prev) => ({ ...prev, [key]: val }))
      },
      inputKeyDown: (event) => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          const delta = event.key === 'ArrowUp' ? 1 : -1
          const base = pxDrafts[key] !== undefined && Number.isFinite(Number(pxDrafts[key]))
            ? Number(pxDrafts[key])
            : currentVal
          const next = normalizeAppearanceClampedInt(base + delta, currentVal, min, max)
          setPxDrafts((prev) => { const copy = { ...prev }; delete copy[key]; return copy })
          if (next !== currentVal) void saveAppearance({ [field]: next })
        } else if (event.key === 'Enter') {
          event.currentTarget.blur()
        } else if (event.key === 'Escape') {
          setPxDrafts((prev) => { const copy = { ...prev }; delete copy[key]; return copy })
          event.currentTarget.blur()
        }
      },
      blur: (event) => {
        const rawText = event.currentTarget.value.trim()
        setPxDrafts((prev) => { const copy = { ...prev }; delete copy[key]; return copy })
        if (!rawText || !Number.isFinite(Number(rawText))) return
        const clamped = normalizeAppearanceClampedInt(Number(rawText), currentVal, min, max)
        if (clamped !== currentVal) void saveAppearance({ [field]: clamped })
      },
    }
  }
  const displayedContrast = contrastDraft ?? contrast
  const advancedBlocks: PrototypeFormBlockInput[] = [
    { compactTop: true, title: uiText('细分配色'), isColorCard: true },
    {
      isCard: true,
      rows: [
        buildPxSizeRow('appearance.uiFontSize', 'uiFontSize', uiFontSize),
        buildPxSizeRow('appearance.contentFontSize', 'contentFontSize', contentFontSize),
        buildPxSizeRow('appearance.codeFontSize', 'codeFontSize', codeFontSize),
        {
          ...settingRow('appearance.fontScale'),
          isSeg: true,
          segs: settingSegments(BUILTIN_SETTINGS['appearance.fontScale'].suggestions, theme.fontScale === 90 ? 90 : theme.fontScale === 110 ? 110 : 100, (value) => { void theme.setFontScale(value) }),
        },
      ],
    },
    {
      compactTop: true,
      isCard: true,
      rows: [
        {
          ...settingRow('appearance.reducedMotion'),
          isSeg: true,
          segs: settingSegments(BUILTIN_SETTINGS['appearance.reducedMotion'].options, reducedMotion, (next) => {
            void saveAppearance({ reducedMotion: next })
          }),
        },
        settingToggle('appearance.separateModeThemes', separateModeThemes, () => {
          const nextEnabled = !separateModeThemes
          const initialModeThemes = nextEnabled && !modeThemes
            ? {
                light: {
                  themePreset: theme.themePreset === 'paper' || theme.themePreset === 'eink' ? theme.themePreset : 'light' as const,
                  ...(theme.uiFontFamily ? { uiFontFamily: theme.uiFontFamily } : {}),
                },
                dark: {
                  themePreset: 'dark' as const,
                  ...(theme.uiFontFamily ? { uiFontFamily: theme.uiFontFamily } : {}),
                },
              }
            : modeThemes
          setEditingModeTarget(theme.resolvedThemePreset === 'dark' ? 'dark' : 'light')
          void saveAppearance({
            separateModeThemes: nextEnabled,
            ...(initialModeThemes ? { modeThemes: initialModeThemes } : {}),
          })
        }),
      ],
    },
    {
      compactTop: true,
      isCard: true,
      rows: [
        {
          settingKey: 'appearance.uiFontStyle',
          label: uiText(BUILTIN_SETTINGS['appearance.uiFontStyle'].label),
          pillSelects: [
            buildFontStylePill('appearance.uiFontStyle', uiText('界面字体样式'), uiFontStyle, (next) => {
              void saveAppearance({ uiFontStyle: next })
            }),
          ],
        },
        {
          settingKey: 'appearance.contentFontFamily',
          label: uiText(BUILTIN_SETTINGS['appearance.contentFontFamily'].label),
          pillSelects: [
            buildFontFamilyPill('appearance.contentFontFamily', uiText('内容字体'), contentFontFamily, uiText('与界面字体相同'), (family) => {
              void saveAppearance({ contentFontFamily: family })
            }),
            buildFontStylePill('appearance.contentFontStyle', uiText('内容字体样式'), contentFontStyle, (next) => {
              void saveAppearance({ contentFontStyle: next })
            }),
          ],
        },
        {
          settingKey: 'appearance.codeFontFamily',
          label: uiText(BUILTIN_SETTINGS['appearance.codeFontFamily'].label),
          pillSelects: [
            buildFontFamilyPill('appearance.codeFontFamily', uiText('代码字体'), codeFontFamily, uiText('系统'), (family) => {
              void saveAppearance({ codeFontFamily: family })
            }),
            buildFontStylePill('appearance.codeFontStyle', uiText('代码字体样式'), codeFontStyle, (next) => {
              void saveAppearance({ codeFontStyle: next })
            }),
          ],
        },
        {
          settingKey: 'appearance.translucentSidebar',
          label: uiText(BUILTIN_SETTINGS['appearance.translucentSidebar'].label),
          isToggle: true,
          on: translucentSidebar,
          locked: busy,
          click: () => { void saveAppearance({ translucentSidebar: !translucentSidebar }) },
        },
        {
          settingKey: 'appearance.contrast',
          label: uiText(BUILTIN_SETTINGS['appearance.contrast'].label),
          isRangeSlider: true,
          rangeMin: 0,
          rangeMax: 100,
          rangeStep: 1,
          rangeVal: displayedContrast,
          pct: `${displayedContrast}%`,
          valueText: String(displayedContrast),
          rangeInput: (event) => {
            const nextVal = normalizeAppearanceClampedInt(Number(event.currentTarget.value), contrast, 0, 100)
            setContrastDraft(nextVal)
            theme.previewContrast?.(nextVal)
          },
          rangeCommit: (event) => {
            const nextVal = normalizeAppearanceClampedInt(Number(event.currentTarget.value), contrast, 0, 100)
            setContrastDraft(null)
            if (nextVal !== contrast) void saveAppearance({ contrast: nextVal })
          },
        },
      ],
    },
    {
      compactTop: true,
      isCard: true,
      rows: [
        settingToggle('appearance.smartPunctuation', smartPunctuation, () => {
          void saveAppearance({ smartPunctuation: !smartPunctuation })
        }),
        settingToggle('appearance.fullWidthPage', fullWidthPage, () => {
          void saveAppearance({ fullWidthPage: !fullWidthPage })
        }),
        ...(!fullWidthPage
          ? [{
              ...settingRow('appearance.readingWidth'),
              isSlider: true,
              pct: `${(readingWidth - BUILTIN_SETTINGS['appearance.readingWidth'].min) / (BUILTIN_SETTINGS['appearance.readingWidth'].max - BUILTIN_SETTINGS['appearance.readingWidth'].min) * 100}%`,
              valueText: `${readingWidth} px`,
              slide: (event: SyntheticEvent<HTMLElement>) => {
                const mouse = event as MouseEvent<HTMLElement>, box = mouse.currentTarget.getBoundingClientRect()
                const { min, max, step } = BUILTIN_SETTINGS['appearance.readingWidth']
                const value = Math.round((min + Math.max(0, Math.min(1, (mouse.clientX - box.left) / box.width)) * (max - min)) / step) * step
                void run(() => updateReadingWidth(value))
              },
            }]
          : []),
      ],
    },
    {
      compactTop: true,
      isCard: true,
      rows: [
        {
          ...settingRow('appearance.diffMarkers'),
          isSeg: true,
          segs: settingSegments(BUILTIN_SETTINGS['appearance.diffMarkers'].options, diffMarkers, (next) => {
            void saveAppearance({ diffMarkers: next })
          }),
        },
        settingToggle('appearance.pointerCursor', pointerCursor, () => {
          void saveAppearance({ pointerCursor: !pointerCursor })
        }),
      ],
    },
    { title: uiText("Chat 导航条"), isCard: true, rows: [
      { ...settingRow('appearance.chatNavigation.show'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['appearance.chatNavigation.show'].options, navigation.show, (show) => { void run(() => updateChatNavigationRailPreferences({ show })) }, (label) => label === '关闭' ? t('thinking.offLabel') : uiText(label)) },
      { ...settingRow('appearance.chatNavigation.style'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['appearance.chatNavigation.style'].options, navigation.style, (style) => { void run(() => updateChatNavigationRailPreferences({ style })) }) },
      { ...settingRow('appearance.chatNavigation.side'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['appearance.chatNavigation.side'].options, navigation.side, (side) => { void run(() => updateChatNavigationRailPreferences({ side })) }) },
    ] },
    { title: uiText('思考显示'), isCard: true, rows: [
      { ...settingRow('appearance.thinkingDisplayMode'), isSeg: true, segs: settingSegments(BUILTIN_SETTINGS['appearance.thinkingDisplayMode'].options, thinkingDisplayMode, setThinkingDisplayMode) },
    ] },
    { title: uiText('回复变更汇总'), isCard: true, rows: [
      settingToggle('appearance.showTurnEditedFilesSummary', showTurnEditedFilesSummary, () => {
        void saveAppearance({ showTurnEditedFilesSummary: !showTurnEditedFilesSummary })
      }),
    ] },
    { title: uiText('输入器与附件'), isCard: true, rows: [
      {
        ...settingRow('appearance.composerAttachmentLayout'),
        isSeg: true,
        segs: settingSegments(BUILTIN_SETTINGS['appearance.composerAttachmentLayout'].options, composerAttachmentLayout, (next) => {
          void saveAppearance({ composerAttachmentLayout: next })
        }),
      },
      settingToggle('appearance.pasteLongTextAsAttachment', pasteLongTextAsAttachment, () => {
        void saveAppearance({ pasteLongTextAsAttachment: !pasteLongTextAsAttachment })
      }),
    ] },
  ]
  const blocks: PrototypeFormBlockInput[] = [
    { title: uiText('视觉风格'), settingKey: 'appearance.themePreset', isThemes: true },
    { title: uiText("模型选择器"), isCard: true, rows: [
      {
        ...settingRow('appearance.modelSelector.channelLayout'),
        desc: undefined,
        isRO: true,
        roValue: createElement(ChannelLayoutPicker, {
          channelLayout: modelSelector.channelLayout,
          channelBarSide: modelSelector.channelBarSide,
          onChange: (channelLayout) => { void run(() => updateModelSelectorAppearance({ channelLayout })) },
        }),
      },
    ] },
    { title: uiText(BUILTIN_SETTINGS['appearance.fileIconMode'].group), isCard: true, rows: [{ ...settingRow('appearance.fileIconMode'), isIconSeg: true, iconSegs: BUILTIN_SETTINGS['appearance.fileIconMode'].options.map(({ value: mode, label }) => ({ name: uiText(label), mode, on: fileMode === mode, bg: fileMode === mode ? 'var(--selected)' : 'transparent', bd: fileMode === mode ? 'var(--border-strong)' : 'var(--border-subtle)', color: fileMode === mode ? 'var(--text-primary)' : 'var(--text-secondary)', weight: fileMode === mode ? 500 : 400, click: () => { void run(() => updateFileIconMode(mode)) } })) }] },
    { compactTop: true, isThemeFooter: true },
    ...(advColorsOpen ? advancedBlocks : []),
  ]
  const colorOverrides = theme.colorOverrides ?? {}
  const activeExtContribution = theme.activeExtensionTheme
    ?? resolveThemeContribution(theme.extensionTheme)
  const hasActiveExtensionTheme = Boolean(activeExtContribution)
  const effectiveResolvedPreset = activeExtContribution?.baseTheme ?? theme.resolvedThemePreset
  const currentThemeMode: 'system' | 'light' | 'dark' = !hasActiveExtensionTheme && theme.themePreset === 'system'
    ? 'system'
    : effectiveResolvedPreset === 'dark'
      ? 'dark'
      : 'light'

  const activeTargetMode: 'light' | 'dark' = separateModeThemes ? editingModeTarget : (effectiveResolvedPreset === 'dark' ? 'dark' : 'light')
  const targetModeProfile = separateModeThemes ? modeThemes?.[activeTargetMode] : undefined
  const targetModeExt = separateModeThemes && targetModeProfile?.extensionTheme
    ? resolveThemeContribution(targetModeProfile.extensionTheme)
    : null
  const editingResolvedPreset = separateModeThemes
    ? (targetModeExt?.baseTheme ?? targetModeProfile?.themePreset ?? (activeTargetMode === 'dark' ? 'dark' : 'light'))
    : effectiveResolvedPreset
  const editingExtTokens = separateModeThemes ? targetModeExt?.tokens : activeExtContribution?.tokens

  const mapContributionThemeOption = (
    extensionId: string,
    contribution: (typeof BUILTIN_THEME_CONTRIBUTIONS)[number],
    displayName: string,
  ) => {
    const base = PROTOTYPE_THEMES.find((option) => option.id === contribution.baseTheme) ?? PROTOTYPE_THEMES[1]
    const isDarkOption = contribution.baseTheme === 'dark'
    const active = separateModeThemes
      ? (targetModeProfile?.extensionTheme?.extensionId === extensionId && targetModeProfile.extensionTheme.themeId === contribution.id)
      : (theme.extensionTheme?.extensionId === extensionId && theme.extensionTheme.themeId === contribution.id)
    return {
      ...base,
      isDarkOption,
      id: `ext:${extensionId}:${contribution.id}`,
      name: displayName,
      bg: contribution.tokens['--app-bg'] ?? base.bg,
      s1: contribution.tokens['--surface-1'] ?? base.s1,
      bd: contribution.tokens['--border-subtle'] ?? base.bd,
      tx: contribution.tokens['--text-secondary'] ?? base.tx,
      ac: contribution.tokens['--accent'] ?? base.ac,
      bub: contribution.tokens['--bubble'] ?? base.bub,
      active,
      cardBorder: active ? 'var(--accent)' : 'var(--border-subtle)',
      pick: () => {
        setMenu(null)
        if (separateModeThemes) {
          const nextModeThemes = {
            ...(modeThemes ?? {}),
            [activeTargetMode]: {
              ...(targetModeProfile ?? {}),
              extensionTheme: { extensionId, themeId: contribution.id },
            },
          }
          void saveAppearance({ modeThemes: nextModeThemes })
        } else {
          void run(() => theme.setExtensionTheme({ extensionId, themeId: contribution.id }))
        }
      },
    }
  }

  const allConcreteThemes = [
    ...PROTOTYPE_THEMES
      .filter((option): option is Exclude<(typeof PROTOTYPE_THEMES)[number], { id: 'system' }> => option.id !== 'system')
      .map((option) => {
        const isDarkOption = option.id === 'dark'
        const active = separateModeThemes
          ? (!targetModeExt && option.id === editingResolvedPreset)
          : (!hasActiveExtensionTheme && (
              theme.themePreset === 'system'
                ? option.id === theme.resolvedThemePreset
                : option.id === theme.themePreset
            ))
        return {
          ...option,
          isDarkOption,
          name: uiText(option.name),
          active,
          cardBorder: active ? 'var(--accent)' : 'var(--border-subtle)',
          pick: () => {
            setMenu(null)
            if (separateModeThemes) {
              const nextModeThemes = {
                ...(modeThemes ?? {}),
                [activeTargetMode]: {
                  ...(targetModeProfile ?? {}),
                  themePreset: option.id,
                  extensionTheme: null,
                },
              }
              void saveAppearance({ modeThemes: nextModeThemes })
            } else {
              void run(() => theme.setThemePreset(option.id))
            }
          },
        }
      }),
    ...BUILTIN_THEME_CONTRIBUTIONS.map((contribution) => (
      mapContributionThemeOption(BUILTIN_THEME_EXTENSION_ID, contribution, uiText(contribution.label))
    )),
    ...extensions.filter((extension) => extension.enabled).flatMap((extension) => extension.contributes.themes.map((contribution) => {
      const displayName = extension.name.trim() === contribution.label.trim()
        ? contribution.label
        : `${extension.name} · ${contribution.label}`
      return mapContributionThemeOption(extension.id, contribution, displayName)
    })),
  ]
  const concreteThemeOptions = separateModeThemes
    ? allConcreteThemes.filter((option) => (activeTargetMode === 'dark' ? option.isDarkOption : !option.isDarkOption))
    : allConcreteThemes
  const selectedThemeOption = concreteThemeOptions.find((option) => option.active) ?? concreteThemeOptions[0]
  const buildRoleOverrideValue = (role: AppearanceColorRole, hex: string): AppearanceColorRoleOverride => {
    const rawOverride = colorOverrides[role]
    if (separateModeThemes) {
      const existingMap: Record<string, string> = rawOverride && typeof rawOverride === 'object'
        ? { ...(rawOverride as Record<string, string>) }
        : typeof rawOverride === 'string'
          ? { light: rawOverride, paper: rawOverride, eink: rawOverride, dark: rawOverride }
          : {}
      if (activeTargetMode === 'dark') {
        existingMap.dark = hex
      } else {
        existingMap.light = hex
        existingMap.paper = hex
        existingMap.eink = hex
      }
      return existingMap
    }
    const isScopedMap = Boolean(rawOverride && typeof rawOverride === 'object')
    return isScopedMap
      ? { ...(rawOverride as Record<string, string>), [editingResolvedPreset]: hex }
      : hex
  }
  const clearRoleOverrideValue = (role: AppearanceColorRole): AppearanceColorRoleOverride | null => {
    if (!separateModeThemes) return null
    const rawOverride = colorOverrides[role]
    if (!rawOverride) return null
    const existingMap: Record<string, string> = typeof rawOverride === 'object'
      ? { ...(rawOverride as Record<string, string>) }
      : { light: rawOverride, paper: rawOverride, eink: rawOverride, dark: rawOverride }
    if (activeTargetMode === 'dark') {
      delete existingMap.dark
    } else {
      delete existingMap.light
      delete existingMap.paper
      delete existingMap.eink
    }
    return Object.keys(existingMap).length > 0 ? existingMap : null
  }
  const previewRoleColor = (role: AppearanceColorRole, hex: string) => {
    setColorDrafts((current) => {
      if (!(role in current)) return current
      const next = { ...current }
      delete next[role]
      return next
    })
    const nextValue = buildRoleOverrideValue(role, hex)
    if (theme.previewAppearanceColor) {
      theme.previewAppearanceColor(role, nextValue)
    } else {
      void Promise.resolve(theme.setAppearanceColor?.(role, nextValue)).catch(() => {})
    }
  }
  const commitRoleColor = (role: AppearanceColorRole, nextRaw: AppearanceColorRoleOverride | null) => {
    setError(null)
    void Promise.resolve(theme.setAppearanceColor?.(role, nextRaw))
      .then(() => {
        setColorDrafts((current) => {
          if (!(role in current)) return current
          const next = { ...current }
          delete next[role]
          return next
        })
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure))
      })
  }
  const buildAppearanceColorRow = (role: AppearanceColorRole, customLabel?: string) => {
    const key = `appearance.colors.${role}` as BuiltinSettingKey
    const label = customLabel ?? uiText(BUILTIN_SETTINGS[key].label)
    const rawOverride = colorOverrides[role]
    const resolvedForEditing = resolveRoleColorForTheme(rawOverride, editingResolvedPreset)
    const isScopedMap = Boolean(rawOverride && typeof rawOverride === 'object' && !separateModeThemes)
    const draft = colorDrafts[role]
    const committedSwatch = resolveAppearanceRoleSwatch({
      role,
      resolvedThemePreset: editingResolvedPreset,
      extensionTokens: editingExtTokens,
      overrides: colorOverrides,
    })
    const { swatchColor, pickerHex, displayHex } = draft !== undefined
      ? resolveAppearanceRoleSwatch({
          role,
          resolvedThemePreset: editingResolvedPreset,
          extensionTokens: editingExtTokens,
          overrides: colorOverrides,
          draft,
        })
      : committedSwatch
    const pickerMenuId = `hsv:${role}`
    return {
      settingKey: key,
      label,
      pickerLabel: uiText('选择{{label}}', { label }),
      desc: isScopedMap ? uiText('已按基底主题分别设置') : '',
      swatchColor,
      pickerHex,
      dval: draft ?? displayHex,
      inputW: role === 'chatBubbleFill' && displayHex.length > 7 ? '84px' : '74px',
      locked: busy,
      overridden: separateModeThemes ? Boolean(resolvedForEditing) : rawOverride !== undefined,
      resetLabel: uiText('恢复默认'),
      resetClick: () => commitRoleColor(role, clearRoleOverrideValue(role)),
      pickerOpen: menu === pickerMenuId,
      pickerToggle: () => setMenu(menu === pickerMenuId ? null : pickerMenuId),
      pickerClose: () => setMenu(null),
      previewHex: (hex: string) => previewRoleColor(role, hex),
      commitHex: (hex: string) => commitRoleColor(role, buildRoleOverrideValue(role, hex)),
      input: (event: ChangeEvent<HTMLInputElement>) => {
        const nextDraft = event.currentTarget.value
        setColorDrafts((current) => ({ ...current, [role]: nextDraft }))
      },
      keyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
        } else if (event.key === 'Escape') {
          setColorDrafts((current) => {
            const next = { ...current }
            delete next[role]
            return next
          })
          event.currentTarget.blur()
        }
      },
      blur: (event: FocusEvent<HTMLInputElement>) => {
        const normalizedText = normalizeUserHexDraft(event.currentTarget.value)
        if (!normalizedText) {
          if (role === 'accentPrimary') setAccentCustomForced(false)
          if (rawOverride !== undefined) commitRoleColor(role, clearRoleOverrideValue(role))
          else setColorDrafts((current) => { const next = { ...current }; delete next[role]; return next })
          return
        }
        if (normalizedText.toUpperCase() === committedSwatch.displayHex.toUpperCase()) {
          setColorDrafts((current) => { const next = { ...current }; delete next[role]; return next })
          return
        }
        commitRoleColor(role, buildRoleOverrideValue(role, normalizedText))
      },
    }
  }
  const defaultAccentSwatch = resolveAppearanceRoleSwatch({
    role: 'accentPrimary',
    resolvedThemePreset: editingResolvedPreset,
    extensionTokens: editingExtTokens,
    overrides: null,
  })
  const accentRow = buildAppearanceColorRow('accentPrimary', uiText('强调色'))
  const resolvedAccentOverride = resolveRoleColorForTheme(colorOverrides.accentPrimary, editingResolvedPreset)
  const matchedAccentPreset = !accentCustomForced && resolvedAccentOverride
    ? ACCENT_COLOR_PRESETS.find((preset) => preset.hex.toUpperCase() === resolvedAccentOverride.toUpperCase())
    : undefined
  const isAccentCustom = accentCustomForced || Boolean(resolvedAccentOverride && !matchedAccentPreset)
  const activeUiFont = separateModeThemes
    ? (targetModeProfile?.uiFontFamily?.trim() || null)
    : (theme.uiFontFamily?.trim() || null)
  const hasAnyColorOverride = APPEARANCE_COLOR_ROLES.some((role) => colorOverrides[role] !== undefined)
  const advColorOverrideCount = ADVANCED_APPEARANCE_COLOR_ROLES.filter((role) => colorOverrides[role] !== undefined).length
  const advExtraCount = [
    uiFontSize !== APPEARANCE_DEFAULTS.uiFontSize,
    contentFontSize !== APPEARANCE_DEFAULTS.contentFontSize,
    codeFontSize !== APPEARANCE_DEFAULTS.codeFontSize,
    reducedMotion !== APPEARANCE_DEFAULTS.reducedMotion,
    separateModeThemes !== APPEARANCE_DEFAULTS.separateModeThemes,
    uiFontStyle !== APPEARANCE_DEFAULTS.uiFontStyle,
    Boolean(contentFontFamily),
    contentFontStyle !== APPEARANCE_DEFAULTS.contentFontStyle,
    Boolean(codeFontFamily),
    codeFontStyle !== APPEARANCE_DEFAULTS.codeFontStyle,
    translucentSidebar !== APPEARANCE_DEFAULTS.translucentSidebar,
    contrast !== APPEARANCE_DEFAULTS.contrast,
    smartPunctuation !== APPEARANCE_DEFAULTS.smartPunctuation,
    fullWidthPage !== APPEARANCE_DEFAULTS.fullWidthPage,
    diffMarkers !== APPEARANCE_DEFAULTS.diffMarkers,
    composerAttachmentLayout !== APPEARANCE_DEFAULTS.composerAttachmentLayout,
    pasteLongTextAsAttachment !== APPEARANCE_DEFAULTS.pasteLongTextAsAttachment,
    showTurnEditedFilesSummary !== APPEARANCE_DEFAULTS.showTurnEditedFilesSummary,
    pointerCursor !== APPEARANCE_DEFAULTS.pointerCursor,
    theme.fontScale !== 100,
    readingWidth !== 760,
    navigation.show !== 'auto' || navigation.side !== 'left',
    thinkingDisplayMode !== 'collapsed',
  ].filter(Boolean).length
  const hasTopLevelExtraCustom = modelSelector.channelLayout !== 'row' || modelSelector.channelBarSide !== 'top' || fileMode !== 'color'
  const advOverrideCount = advColorOverrideCount + advExtraCount
  const hasVisualCustom = theme.themePreset !== 'system' || hasActiveExtensionTheme || hasAnyColorOverride || Boolean(activeUiFont) || hasTopLevelExtraCustom || advOverrideCount > 0

  const resetAllAppearanceToDefaults = async () => {
    lastLightSelection.current = { preset: 'light' }
    lastDarkSelection.current = { preset: 'dark' }
    if (theme.resetAppearanceToDefaults) {
      await theme.resetAppearanceToDefaults()
    } else {
      await theme.setThemePreset('system')
      await theme.resetAppearanceColors?.()
      await theme.setUiFontFamily?.(null)
      await theme.setFontScale(100)
    }
    setColorDrafts({})
    setPxDrafts({})
    setContrastDraft(null)
    updateReadingWidth(760)
    updateFileIconMode('color')
    updateChatNavigationRailPreferences({ show: 'auto', side: 'left' })
    updateModelSelectorAppearance({ channelLayout: 'row', channelBarSide: 'top' })
    setThinkingDisplayMode('collapsed')
  }

  const copyThemeConfig = () => {
    void (async () => {
      try {
        const payload = {
          version: 1,
          kind: 'hbs-theme',
          themePreset: theme.themePreset,
          extensionTheme: theme.extensionTheme ?? null,
          colors: colorOverrides,
          uiFontFamily: theme.uiFontFamily ?? null,
        }
        await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
        ui.notify(uiText('已复制主题配置'))
      } catch (failure) {
        ui.notify(failure instanceof Error ? failure.message : String(failure), 'error')
      }
    })()
  }

  const applyThemeConfigJson = async (rawText: string): Promise<boolean> => {
    try {
      const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ''))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false
      }
      const record = parsed as Record<string, unknown>
      const hasRecognizedKey = ['themePreset', 'extensionTheme', 'colors', 'uiFontFamily'].some((key) => key in record)
      if (!hasRecognizedKey) {
        return false
      }
      const patch: Partial<AppearanceBootstrap> = {}
      if (typeof record.themePreset === 'string' && BUILTIN_SETTINGS['appearance.themePreset'].options.some((opt) => opt.value === record.themePreset)) {
        patch.themePreset = record.themePreset as AppearanceBootstrap['themePreset']
      }
      if (record.extensionTheme === null || (record.extensionTheme && typeof record.extensionTheme === 'object' && !Array.isArray(record.extensionTheme))) {
        const ext = record.extensionTheme as Record<string, unknown> | null
        if (ext === null) patch.extensionTheme = null
        else if (typeof ext.extensionId === 'string' && typeof ext.themeId === 'string') {
          patch.extensionTheme = { extensionId: ext.extensionId, themeId: ext.themeId }
        }
      }
      if ('colors' in record) {
        patch.colors = normalizeAppearanceColorOverrides(record.colors) ?? null
      }
      if ('uiFontFamily' in record) {
        patch.uiFontFamily = normalizeAppearanceFontFamily(record.uiFontFamily)
      }
      await saveAppearance(patch)
      setAccentCustomForced(false)
      setColorDrafts({})
      ui.notify(uiText('已导入主题配置'))
      return true
    } catch {
      return false
    }
  }

  const importThemeConfigFromFile = (file: File) => {
    void (async () => {
      try {
        const ok = await applyThemeConfigJson(await file.text())
        if (!ok) ui.notify(uiText('文件中没有有效的主题配置'), 'error')
      } catch {
        ui.notify(uiText('文件中没有有效的主题配置'), 'error')
      }
    })()
  }

  const importThemeConfig = () => {
    void (async () => {
      let clipboardOk = false
      try {
        const rawText = await navigator.clipboard.readText()
        if (rawText.trim()) {
          clipboardOk = await applyThemeConfigJson(rawText)
        }
      } catch {
        clipboardOk = false
      }
      if (clipboardOk) return
      const picker = document.createElement('input')
      picker.type = 'file'
      picker.accept = '.json,application/json'
      picker.onchange = () => {
        const file = picker.files?.[0]
        if (file) importThemeConfigFromFile(file)
      }
      picker.click()
    })()
  }

  const importDroppedSettingFile = (file: File): boolean => {
    importThemeConfigFromFile(file)
    return true
  }
  return {
    blocks,
    importDroppedSettingFile,
    reset: async () => {
      setAccentCustomForced(false)
      await resetAllAppearanceToDefaults()
    },
    values: {
      themeModes: [
        {
          id: 'system',
          label: uiText('跟随系统'),
          active: currentThemeMode === 'system',
          pick: () => {
            if (currentThemeMode === 'system') return
            setMenu(null)
            void run(() => theme.setThemePreset('system'))
          },
        },
        {
          id: 'light',
          label: uiText('浅色'),
          active: currentThemeMode === 'light',
          pick: () => {
            setEditingModeTarget('light')
            if (currentThemeMode === 'light') return
            setMenu(null)
            if (separateModeThemes) {
              void run(() => theme.setThemePreset('light'))
              return
            }
            const target = lastLightSelection.current
            if ('ext' in target && resolveThemeContribution(target.ext)) {
              void run(() => theme.setExtensionTheme(target.ext))
            } else {
              void run(() => theme.setThemePreset('ext' in target ? 'light' : target.preset))
            }
          },
        },
        {
          id: 'dark',
          label: uiText('深色'),
          active: currentThemeMode === 'dark',
          pick: () => {
            setEditingModeTarget('dark')
            if (currentThemeMode === 'dark') return
            setMenu(null)
            if (separateModeThemes) {
              void run(() => theme.setThemePreset('dark'))
              return
            }
            const target = lastDarkSelection.current
            if ('ext' in target && resolveThemeContribution(target.ext)) {
              void run(() => theme.setExtensionTheme(target.ext))
            } else {
              void run(() => theme.setThemePreset('dark'))
            }
          },
        },
      ],
      themeModeSplit: {
        enabled: separateModeThemes,
        target: activeTargetMode,
        pickLight: () => { setMenu(null); setAccentCustomForced(false); setEditingModeTarget('light') },
        pickDark: () => { setMenu(null); setAccentCustomForced(false); setEditingModeTarget('dark') },
      },
      themeSelect: {
        label: selectedThemeOption?.name ?? uiText('标准白色'),
        bg: String(selectedThemeOption?.s1 ?? '#FFFFFF'),
        bd: String(selectedThemeOption?.bd ?? '#ECE8E1'),
        ac: String(selectedThemeOption?.ac ?? '#B0542F'),
        open: menu === 'appearance.themePreset',
        toggle: () => setMenu(menu === 'appearance.themePreset' ? null : 'appearance.themePreset'),
        close: () => setMenu(null),
        importLabel: uiText('导入主题配置'),
        importClick: importThemeConfig,
        copyLabel: uiText('复制主题配置'),
        copyClick: copyThemeConfig,
      },
      themeOptions: concreteThemeOptions,
      themeAccent: {
        settingKey: 'appearance.colors.accentPrimary',
        label: uiText('强调色'),
        desc: accentRow.desc,
        selectLabel: isAccentCustom
          ? uiText('自定义')
          : matchedAccentPreset
            ? uiText(matchedAccentPreset.label)
            : uiText('默认'),
        selectDotColor: matchedAccentPreset ? matchedAccentPreset.hex : defaultAccentSwatch.swatchColor,
        showSelectDot: false,
        open: menu === 'appearance.accentPreset',
        toggle: () => setMenu(menu === 'appearance.accentPreset' ? null : 'appearance.accentPreset'),
        close: () => setMenu(null),
        options: [
          {
            id: 'default',
            label: uiText('默认'),
            dotColor: defaultAccentSwatch.swatchColor,
            hasDot: true,
            active: !isAccentCustom && !matchedAccentPreset,
            pick: () => {
              setMenu(null)
              setAccentCustomForced(false)
              commitRoleColor('accentPrimary', clearRoleOverrideValue('accentPrimary'))
            },
          },
          ...ACCENT_COLOR_PRESETS.map((preset) => ({
            id: preset.id,
            label: uiText(preset.label),
            dotColor: preset.hex,
            hasDot: true,
            active: !isAccentCustom && matchedAccentPreset?.id === preset.id,
            pick: () => {
              setMenu(null)
              setAccentCustomForced(false)
              commitRoleColor('accentPrimary', buildRoleOverrideValue('accentPrimary', preset.hex))
            },
          })),
          {
            id: 'custom',
            label: uiText('自定义'),
            hasDot: false,
            active: isAccentCustom,
            pick: () => {
              setAccentCustomForced(true)
              setMenu('hsv:accentPrimary')
            },
          },
        ],
        isCustom: isAccentCustom,
        customPill: {
          inputLabel: uiText('全局强调色'),
          pickerLabel: accentRow.pickerLabel,
          swatchColor: accentRow.swatchColor,
          pickerHex: accentRow.pickerHex,
          dval: accentRow.dval,
          inputW: accentRow.inputW,
          locked: accentRow.locked,
          pickerOpen: accentRow.pickerOpen,
          pickerToggle: accentRow.pickerToggle,
          pickerClose: accentRow.pickerClose,
          previewHex: accentRow.previewHex,
          commitHex: accentRow.commitHex,
          input: accentRow.input,
          blur: accentRow.blur,
          keyDown: accentRow.keyDown,
        },
      },
      themeColorRows: CORE_APPEARANCE_COLOR_ROLES.map((role) => buildAppearanceColorRow(role, role === 'surfacePrimary' ? uiText('内容背景') : uiText('文字颜色'))),
      themeFont: {
        settingKey: 'appearance.uiFontFamily',
        label: uiText('界面字体'),
        valueLabel: activeUiFont ?? uiText('系统'),
        open: menu === 'appearance.uiFontFamily',
        toggle: () => setMenu(menu === 'appearance.uiFontFamily' ? null : 'appearance.uiFontFamily'),
        close: () => setMenu(null),
        systemOption: {
          label: uiText('系统'),
          active: !activeUiFont,
          pick: () => {
            setMenu(null)
            if (separateModeThemes) {
              const nextModeThemes = {
                ...(modeThemes ?? {}),
                [activeTargetMode]: {
                  ...(targetModeProfile ?? {}),
                  uiFontFamily: null,
                },
              }
              void saveAppearance({ modeThemes: nextModeThemes })
            } else {
              void run(() => theme.setUiFontFamily?.(null))
            }
          },
        },
        options: (menu === 'appearance.uiFontFamily' ? availableFontFamilies : []).map((family) => ({
          family,
          active: activeUiFont?.toLowerCase() === family.toLowerCase(),
          pick: () => {
            setMenu(null)
            if (separateModeThemes) {
              const nextModeThemes = {
                ...(modeThemes ?? {}),
                [activeTargetMode]: {
                  ...(targetModeProfile ?? {}),
                  uiFontFamily: family,
                },
              }
              void saveAppearance({ modeThemes: nextModeThemes })
            } else {
              void run(() => theme.setUiFontFamily?.(family))
            }
          },
        })),
      },
      themeAdvOpen: advColorsOpen,
      themeAdvCount: advOverrideCount,
      themeAdvToggle: () => setAdvColorsOpen((current) => !current),
      themeAdvRows: ADVANCED_APPEARANCE_COLOR_ROLES.map((role) => buildAppearanceColorRow(role)),
      themeHasCustom: hasVisualCustom,
      themeResetClick: () => {
        setMenu(null)
        setAccentCustomForced(false)
        void run(resetAllAppearanceToDefaults)
      },
    },
  }
}
