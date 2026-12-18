// SPDX-License-Identifier: MPL-2.0
import type { ResolvedThemePreset } from '@shared/app/productBootstrap'
import {
  normalizeAppearanceHexColor,
  resolveAppearanceColorTokens,
  resolveRoleColorForTheme,
  type AppearanceColorOverrides,
  type AppearanceColorRole,
} from '@shared/settings/appearanceColorOverrides'
import { APPEARANCE_SETTINGS } from '@shared/settings/appearanceSettings'

/** Presentation constants from the prototype, with the r54 light palette. */
export const PROTOTYPE_THEMES = ([{
  id: 'system',
  bg: '#F8F7F4',
  s1: 'linear-gradient(100deg,#FFFFFF 50%,#1F1F1F 50%)',
  bd: '#DCD6CC',
  tx: '#56524B',
  ac: '#B0542F',
  bub: 'rgba(90,72,45,0.05)'
}, {
  id: 'light',
  bg: '#F8F7F4',
  s1: '#FFFFFF',
  bd: '#ECE8E1',
  tx: '#211F1C',
  ac: '#B0542F',
  bub: 'rgba(90,72,45,0.05)'
}, {
  id: 'dark',
  bg: '#181818',
  s1: '#1F1F1F',
  bd: '#3A3A3A',
  tx: '#ECECEC',
  ac: '#D97A4E',
  bub: 'rgba(255,255,255,0.09)'
}, {
  id: 'paper',
  bg: '#F5F0E6',
  s1: '#FBF8F1',
  bd: '#DDD4C6',
  tx: '#252521',
  ac: '#C8703F',
  bub: 'rgba(120,95,55,0.12)'
}, {
  id: 'eink',
  bg: '#E3E4DF',
  s1: '#EAEBE6',
  bd: '#AEAFAA',
  tx: '#1E1F1C',
  ac: '#2B2C29',
  bub: 'rgba(30,31,28,0.10)'
}] as const).map((theme) => ({ ...theme, name: APPEARANCE_SETTINGS['appearance.themePreset'].options.find((option) => option.value === theme.id)!.label }))

export const ACCENT_COLOR_PRESETS = [
  { id: 'blue', label: '蓝色', hex: '#0169CC' },
  { id: 'green', label: '绿色', hex: '#00A870' },
  { id: 'yellow', label: '黄色', hex: '#EAB308' },
  { id: 'pink', label: '粉色', hex: '#EC4899' },
  { id: 'orange', label: '橙色', hex: '#F97316' },
  { id: 'purple', label: '紫色', hex: '#8B5CF6' },
  { id: 'black', label: '黑色', hex: '#18181B' },
] as const

/** Core rows directly under Theme + Accent in the primary Visual Style card (Background + Foreground). */
export const CORE_APPEARANCE_COLOR_ROLES = [
  'surfacePrimary',
  'foregroundText',
] as const satisfies readonly AppearanceColorRole[]

/** Granular surface/button roles folded under the "高级" disclosure. */
export const ADVANCED_APPEARANCE_COLOR_ROLES = [
  'workbenchBackground',
  'surfaceSecondary',
  'chatBubbleFill',
  'composerSendFill',
] as const satisfies readonly AppearanceColorRole[]

const TOP_LEVEL_APPEARANCE_SETTING_KEYS = new Set<string>([
  'appearance.themePreset',
  'appearance.extensionTheme',
  'appearance.colors.accentPrimary',
  'appearance.colors.surfacePrimary',
  'appearance.colors.foregroundText',
  'appearance.uiFontFamily',
  'appearance.modelSelector.channelLayout',
  'appearance.modelSelector.channelBarSide',
  'appearance.fileIconMode',
])

export function isAdvancedAppearanceColorSettingKey(settingKey: string): boolean {
  return settingKey.startsWith('appearance.') && !TOP_LEVEL_APPEARANCE_SETTING_KEYS.has(settingKey)
}

const THEME_ROLE_DEFAULTS: Readonly<
  Record<ResolvedThemePreset, Readonly<Record<AppearanceColorRole, { display: string; pickerHex: string }>>>
> = {
  light: {
    accentPrimary: { display: '#B0542F', pickerHex: '#b0542f' },
    workbenchBackground: { display: '#F8F7F4', pickerHex: '#f8f7f4' },
    surfacePrimary: { display: '#FFFFFF', pickerHex: '#ffffff' },
    surfaceSecondary: { display: '#F2F0EC', pickerHex: '#f2f0ec' },
    foregroundText: { display: '#211F1C', pickerHex: '#211f1c' },
    chatBubbleFill: { display: 'rgba(90,72,45,0.05)', pickerHex: '#f4f1ec' },
    composerSendFill: { display: '#B0542F', pickerHex: '#b0542f' },
  },
  dark: {
    accentPrimary: { display: '#D97A4E', pickerHex: '#d97a4e' },
    workbenchBackground: { display: '#181818', pickerHex: '#181818' },
    surfacePrimary: { display: '#1F1F1F', pickerHex: '#1f1f1f' },
    surfaceSecondary: { display: '#262626', pickerHex: '#262626' },
    foregroundText: { display: '#ECECEC', pickerHex: '#ececec' },
    chatBubbleFill: { display: 'rgba(255,255,255,0.06)', pickerHex: '#2c2c2c' },
    composerSendFill: { display: '#D97A4E', pickerHex: '#d97a4e' },
  },
  paper: {
    accentPrimary: { display: '#C8703F', pickerHex: '#c8703f' },
    workbenchBackground: { display: '#F5F0E6', pickerHex: '#f5f0e6' },
    surfacePrimary: { display: '#FBF8F1', pickerHex: '#fbf8f1' },
    surfaceSecondary: { display: '#EFE8D9', pickerHex: '#efe8d9' },
    foregroundText: { display: '#252521', pickerHex: '#252521' },
    chatBubbleFill: { display: 'rgba(120,95,55,0.09)', pickerHex: '#efe7d6' },
    composerSendFill: { display: '#C8703F', pickerHex: '#c8703f' },
  },
  eink: {
    accentPrimary: { display: '#2B2C29', pickerHex: '#2b2c29' },
    workbenchBackground: { display: '#E3E4DF', pickerHex: '#e3e4df' },
    surfacePrimary: { display: '#EAEBE6', pickerHex: '#eaebe6' },
    surfaceSecondary: { display: '#DFE0DB', pickerHex: '#dfe0db' },
    foregroundText: { display: '#1E1F1C', pickerHex: '#1e1f1c' },
    chatBubbleFill: { display: 'rgba(30,31,28,0.07)', pickerHex: '#dadbd6' },
    composerSendFill: { display: '#2B2C29', pickerHex: '#2b2c29' },
  },
}

const ROLE_EXTENSION_TOKENS: Readonly<Record<AppearanceColorRole, readonly string[]>> = {
  accentPrimary: ['--accent'],
  workbenchBackground: ['--app-bg'],
  surfacePrimary: ['--surface-1'],
  surfaceSecondary: ['--surface-2'],
  foregroundText: ['--text-primary'],
  chatBubbleFill: ['--bubble'],
  composerSendFill: ['--composer-send-bg', '--accent'],
}

export function normalizeUserHexDraft(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return /^[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?$/u.test(trimmed) ? `#${trimmed}` : trimmed
}

export function resolveAppearanceRoleSwatch(input: Readonly<{
  role: AppearanceColorRole
  resolvedThemePreset: ResolvedThemePreset
  extensionTokens?: Readonly<Record<string, string>> | null
  overrides?: AppearanceColorOverrides | null
  draft?: string
}>): { swatchColor: string; pickerHex: string; displayHex: string } {
  const { role, resolvedThemePreset, extensionTokens, overrides, draft } = input
  const allowAlpha = role === 'chatBubbleFill'
  const fallback = THEME_ROLE_DEFAULTS[resolvedThemePreset]?.[role] ?? THEME_ROLE_DEFAULTS.light[role]
  const fallbackUpper = fallback.pickerHex.toUpperCase()

  if (draft !== undefined && draft.trim() !== '') {
    const draftHex = normalizeAppearanceHexColor(normalizeUserHexDraft(draft), allowAlpha)
    if (draftHex) {
      return {
        swatchColor: draftHex,
        pickerHex: `#${draftHex.slice(1, 7).toLowerCase()}`,
        displayHex: draftHex,
      }
    }
  }

  const resolvedOverride = resolveRoleColorForTheme(overrides?.[role], resolvedThemePreset)
  if (resolvedOverride) {
    return {
      swatchColor: resolvedOverride,
      pickerHex: `#${resolvedOverride.slice(1, 7).toLowerCase()}`,
      displayHex: resolvedOverride,
    }
  }

  if (role === 'composerSendFill') {
    const accentOverride = resolveRoleColorForTheme(overrides?.accentPrimary, resolvedThemePreset)
    if (accentOverride) {
      return {
        swatchColor: accentOverride,
        pickerHex: `#${accentOverride.slice(1, 7).toLowerCase()}`,
        displayHex: accentOverride,
      }
    }
  }

  if (role === 'foregroundText' && overrides) {
    const derivedText = resolveAppearanceColorTokens({
      resolvedThemePreset,
      extensionTokens,
      overrides,
    })['--text-primary']
    const derivedHex = normalizeAppearanceHexColor(derivedText)
    if (derivedHex) {
      return {
        swatchColor: derivedHex,
        pickerHex: `#${derivedHex.slice(1, 7).toLowerCase()}`,
        displayHex: derivedHex,
      }
    }
  }

  for (const tokenName of ROLE_EXTENSION_TOKENS[role]) {
    const extValue = extensionTokens?.[tokenName]?.trim()
    if (extValue) {
      const extHex = normalizeAppearanceHexColor(extValue, true)
      return {
        swatchColor: extValue,
        pickerHex: extHex ? `#${extHex.slice(1, 7).toLowerCase()}` : fallback.pickerHex,
        displayHex: extHex ?? fallbackUpper,
      }
    }
  }

  return {
    swatchColor: fallback.display,
    pickerHex: fallback.pickerHex,
    displayHex: fallbackUpper,
  }
}
