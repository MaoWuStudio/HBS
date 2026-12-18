// SPDX-License-Identifier: MPL-2.0
import type { ResolvedThemePreset } from '../app/productBootstrap'
import type { ExtensionThemeContribution } from '../extensions/extensionContracts'

export const APPEARANCE_COLOR_SCOPES = ['common', 'light', 'dark', 'paper', 'eink'] as const
export type AppearanceColorScope = (typeof APPEARANCE_COLOR_SCOPES)[number]

export const APPEARANCE_COLOR_ROLES = [
  'composerSendFill',
  'workbenchBackground',
  'surfacePrimary',
  'surfaceSecondary',
  'foregroundText',
  'chatBubbleFill',
  'accentPrimary',
] as const
export type AppearanceColorRole = (typeof APPEARANCE_COLOR_ROLES)[number]

export type AppearanceScopedColorMap = Readonly<Partial<Record<AppearanceColorScope, string>>>
export type AppearanceColorRoleOverride = string | AppearanceScopedColorMap
export type AppearanceColorOverrides = Readonly<Partial<Record<AppearanceColorRole, AppearanceColorRoleOverride>>>

interface RgbaColor {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly a: number
}

const BASE_THEME_DEFAULTS: Readonly<Record<ResolvedThemePreset, Readonly<{
  surface1: string
  surface2: string
  textPrimary: string
  textSecondary: string
  textTertiary: string
  borderSubtle: string
  borderStrong: string
}>>> = {
  light: {
    surface1: '#FFFFFF',
    surface2: '#F2F0EC',
    textPrimary: '#211F1C',
    textSecondary: '#56524B',
    textTertiary: '#8A857B',
    borderSubtle: '#ECE8E1',
    borderStrong: '#DCD6CC',
  },
  dark: {
    surface1: '#1F1F1F',
    surface2: '#262626',
    textPrimary: '#ECECEC',
    textSecondary: '#B4B4B4',
    textTertiary: '#8A8A8A',
    borderSubtle: '#2C2C2C',
    borderStrong: '#3A3A3A',
  },
  paper: {
    surface1: '#FBF8F1',
    surface2: '#EFE8D9',
    textPrimary: '#252521',
    textSecondary: '#6F6A61',
    textTertiary: '#8D8677',
    borderSubtle: '#E8E0CF',
    borderStrong: '#DDD4C6',
  },
  eink: {
    surface1: '#EAEBE6',
    surface2: '#DFE0DB',
    textPrimary: '#1E1F1C',
    textSecondary: '#4A4B47',
    textTertiary: '#636460',
    borderSubtle: '#C6C7C1',
    borderStrong: '#AEAFAA',
  },
}

const SHORT_HEX_RE = /^#([0-9a-fA-F]{3})$/u
const FULL_HEX_RE = /^#([0-9a-fA-F]{6})$/u
const ALPHA_HEX_RE = /^#([0-9a-fA-F]{8})$/u

export function isAppearanceColorRole(value: string): value is AppearanceColorRole {
  return (APPEARANCE_COLOR_ROLES as readonly string[]).includes(value)
}

export function isAppearanceColorScope(value: string): value is AppearanceColorScope {
  return (APPEARANCE_COLOR_SCOPES as readonly string[]).includes(value)
}

export function normalizeAppearanceHexColor(raw: unknown, allowAlpha = false): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const shortMatch = SHORT_HEX_RE.exec(trimmed)
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].toUpperCase().split('')
    return `#${r}${r}${g}${g}${b}${b}`
  }
  const fullMatch = FULL_HEX_RE.exec(trimmed)
  if (fullMatch) return `#${fullMatch[1].toUpperCase()}`
  if (allowAlpha) {
    const alphaMatch = ALPHA_HEX_RE.exec(trimmed)
    if (alphaMatch) {
      const upper = alphaMatch[1].toUpperCase()
      return upper.endsWith('FF') ? `#${upper.slice(0, 6)}` : `#${upper}`
    }
  }
  return null
}

/** Strict validator for settings writes: rejects unknown scopes or malformed hex strings. */
export function parseAppearanceColorRoleSettingInput(
  role: AppearanceColorRole,
  raw: unknown,
): AppearanceColorRoleOverride | null {
  if (raw === null) return null
  const allowAlpha = role === 'chatBubbleFill'
  if (typeof raw === 'string') {
    const hex = normalizeAppearanceHexColor(raw, allowAlpha)
    if (!hex) throw new TypeError(`settings_appearance_color_invalid:${role}`)
    return hex
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`settings_appearance_color_invalid:${role}`)
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  const scoped: Partial<Record<AppearanceColorScope, string>> = {}
  for (const [scope, item] of entries) {
    if (!isAppearanceColorScope(scope)) throw new TypeError(`settings_appearance_color_scope_invalid:${role}:${scope}`)
    if (item === null || item === undefined) continue
    const hex = normalizeAppearanceHexColor(item, allowAlpha)
    if (!hex) throw new TypeError(`settings_appearance_color_invalid:${role}:${scope}`)
    scoped[scope] = hex
  }
  const keys = APPEARANCE_COLOR_SCOPES.filter((scope) => scoped[scope] !== undefined)
  if (!keys.length) return null
  if (keys.length === 1 && keys[0] === 'common') return scoped.common!
  return Object.freeze(Object.fromEntries(keys.map((scope) => [scope, scoped[scope]!])) as AppearanceScopedColorMap)
}

/** Lenient normalizer for persisted config: drops invalid entries without crashing startup. */
export function normalizeAppearanceColorOverrides(raw: unknown): AppearanceColorOverrides | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const normalized: Partial<Record<AppearanceColorRole, AppearanceColorRoleOverride>> = {}
  for (const role of APPEARANCE_COLOR_ROLES) {
    const candidate = record[role]
    if (candidate === undefined || candidate === null) continue
    const allowAlpha = role === 'chatBubbleFill'
    if (typeof candidate === 'string') {
      const hex = normalizeAppearanceHexColor(candidate, allowAlpha)
      if (hex) normalized[role] = hex
      continue
    }
    if (typeof candidate === 'object' && !Array.isArray(candidate)) {
      const scoped: Partial<Record<AppearanceColorScope, string>> = {}
      for (const scope of APPEARANCE_COLOR_SCOPES) {
        const hex = normalizeAppearanceHexColor((candidate as Record<string, unknown>)[scope], allowAlpha)
        if (hex) scoped[scope] = hex
      }
      const keys = APPEARANCE_COLOR_SCOPES.filter((scope) => scoped[scope] !== undefined)
      if (keys.length === 1 && keys[0] === 'common') normalized[role] = scoped.common!
      else if (keys.length > 0) normalized[role] = Object.fromEntries(keys.map((scope) => [scope, scoped[scope]!]))
    }
  }
  return Object.keys(normalized).length ? normalized : undefined
}

export function resolveRoleColorForTheme(
  override: AppearanceColorRoleOverride | null | undefined,
  theme: ResolvedThemePreset,
): string | null {
  if (!override) return null
  if (typeof override === 'string') return normalizeAppearanceHexColor(override, true)
  const themeSpecific = normalizeAppearanceHexColor(override[theme], true)
  if (themeSpecific) return themeSpecific
  return normalizeAppearanceHexColor(override.common, true)
}

function parseHexToRgba(hex: string): RgbaColor | null {
  const normalized = normalizeAppearanceHexColor(hex, true)
  if (!normalized) return null
  const body = normalized.slice(1)
  const r = Number.parseInt(body.slice(0, 2), 16)
  const g = Number.parseInt(body.slice(2, 4), 16)
  const b = Number.parseInt(body.slice(4, 6), 16)
  const a = body.length === 8 ? Number.parseInt(body.slice(6, 8), 16) / 255 : 1
  return { r, g, b, a }
}

function srgbToLinear(channel255: number): number {
  const c = Math.max(0, Math.min(255, channel255)) / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb255(linear: number): number {
  const clamped = Math.max(0, Math.min(1, linear))
  const encoded = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}

function toHexByte(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0').toUpperCase()
}

function rgbToHex(color: Pick<RgbaColor, 'r' | 'g' | 'b'>): string {
  return `#${toHexByte(color.r)}${toHexByte(color.g)}${toHexByte(color.b)}`
}

export function relativeLuminance(color: Pick<RgbaColor, 'r' | 'g' | 'b'>): number {
  return 0.2126 * srgbToLinear(color.r) + 0.7152 * srgbToLinear(color.g) + 0.0722 * srgbToLinear(color.b)
}

export function wcagContrastRatio(
  foreground: Pick<RgbaColor, 'r' | 'g' | 'b'>,
  background: Pick<RgbaColor, 'r' | 'g' | 'b'>,
): number {
  const l1 = relativeLuminance(foreground)
  const l2 = relativeLuminance(background)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function compositeOver(foreground: RgbaColor, background: Pick<RgbaColor, 'r' | 'g' | 'b'>): RgbaColor {
  const alpha = Math.max(0, Math.min(1, foreground.a))
  return {
    r: Math.round(foreground.r * alpha + background.r * (1 - alpha)),
    g: Math.round(foreground.g * alpha + background.g * (1 - alpha)),
    b: Math.round(foreground.b * alpha + background.b * (1 - alpha)),
    a: 1,
  }
}

/** Mixes in linear RGB (gamut-safe, avoids Chromium oklch neutral powerless-hue tinting). */
function mixLinearRgb(
  source: Pick<RgbaColor, 'r' | 'g' | 'b'>,
  target: Pick<RgbaColor, 'r' | 'g' | 'b'>,
  targetWeight: number,
): string {
  const w = Math.max(0, Math.min(1, targetWeight))
  const r = linearToSrgb255(srgbToLinear(source.r) * (1 - w) + srgbToLinear(target.r) * w)
  const g = linearToSrgb255(srgbToLinear(source.g) * (1 - w) + srgbToLinear(target.g) * w)
  const b = linearToSrgb255(srgbToLinear(source.b) * (1 - w) + srgbToLinear(target.b) * w)
  return rgbToHex({ r, g, b })
}

export function selectReadableForeground(backgroundHex: string, preferredDark = '#141414'): string {
  const bg = parseHexToRgba(backgroundHex)
  if (!bg) return '#FFFFFF'
  const white = { r: 255, g: 255, b: 255 }
  const darkCandidate = parseHexToRgba(preferredDark) ?? { r: 20, g: 20, b: 20, a: 1 }
  const black = { r: 0, g: 0, b: 0 }
  const whiteRatio = wcagContrastRatio(white, bg)
  const darkRatio = wcagContrastRatio(darkCandidate, bg)
  if (darkRatio >= 4.5 && darkRatio >= whiteRatio) return rgbToHex(darkCandidate)
  if (whiteRatio >= 4.5) return '#FFFFFF'
  return wcagContrastRatio(black, bg) >= whiteRatio ? '#000000' : '#FFFFFF'
}

function deriveInteractiveHover(fillHex: string, theme: ResolvedThemePreset): string {
  const fill = parseHexToRgba(fillHex)
  if (!fill) return fillHex
  const lum = relativeLuminance(fill)
  if (theme === 'eink') {
    return lum > 0.08 ? mixLinearRgb(fill, { r: 0, g: 0, b: 0 }, 0.28) : mixLinearRgb(fill, { r: 255, g: 255, b: 255 }, 0.22)
  }
  if (theme === 'dark') {
    return lum > 0.72
      ? mixLinearRgb(fill, { r: 0, g: 0, b: 0 }, 0.14)
      : mixLinearRgb(fill, { r: 255, g: 255, b: 255 }, 0.16)
  }
  return lum < 0.05
    ? mixLinearRgb(fill, { r: 255, g: 255, b: 255 }, 0.16)
    : mixLinearRgb(fill, { r: 0, g: 0, b: 0 }, 0.14)
}

/**
 * Resolves personal semantic color overrides after built-in preset and active extension theme tokens.
 * Returns exact CSS custom property pairs to apply on the document root.
 */
export function resolveAppearanceColorTokens(input: Readonly<{
  resolvedThemePreset: ResolvedThemePreset
  extensionTokens?: Readonly<Record<string, string>> | null
  overrides?: AppearanceColorOverrides | null
  contrast?: number
}>): Readonly<Record<string, string>> {
  const { resolvedThemePreset: theme, extensionTokens, overrides, contrast } = input
  const hasContrastDelta = typeof contrast === 'number' && Number.isFinite(contrast) && Math.round(contrast) !== 45
  if (!overrides && !hasContrastDelta) return {}
  const tokens: Record<string, string> = {}
  const baseDefaults = BASE_THEME_DEFAULTS[theme]

  const workbenchBg = resolveRoleColorForTheme(overrides?.workbenchBackground, theme)
  if (workbenchBg) tokens['--app-bg'] = workbenchBg

  const surface1 = resolveRoleColorForTheme(overrides?.surfacePrimary, theme)
  if (surface1) tokens['--surface-1'] = surface1

  const surface2 = resolveRoleColorForTheme(overrides?.surfaceSecondary, theme)
  if (surface2) tokens['--surface-2'] = surface2

  const effectiveSurfaceHex = surface1
    ?? normalizeAppearanceHexColor(extensionTokens?.['--surface-1'])
    ?? workbenchBg
    ?? normalizeAppearanceHexColor(extensionTokens?.['--app-bg'])
    ?? baseDefaults.surface1
  const effectiveSurfaceRgb = parseHexToRgba(effectiveSurfaceHex) ?? { r: 255, g: 255, b: 255, a: 1 }

  const baseTextHex = normalizeAppearanceHexColor(extensionTokens?.['--text-primary']) ?? baseDefaults.textPrimary
  const baseTextRgb = parseHexToRgba(baseTextHex) ?? { r: 33, g: 31, b: 28, a: 1 }

  const foreground = resolveRoleColorForTheme(overrides?.foregroundText, theme)
  if (foreground) {
    const fgRgb = parseHexToRgba(foreground)!
    tokens['--text-primary'] = foreground
    tokens['--text-secondary'] = mixLinearRgb(fgRgb, effectiveSurfaceRgb, 0.34)
    tokens['--text-tertiary'] = mixLinearRgb(fgRgb, effectiveSurfaceRgb, 0.54)
  } else if ((surface1 || workbenchBg) && wcagContrastRatio(baseTextRgb, effectiveSurfaceRgb) < 4.5) {
    // Protect main surface readability only if a custom surface color breaks WCAG 4.5:1 against default text.
    tokens['--text-primary'] = selectReadableForeground(rgbToHex(effectiveSurfaceRgb), '#1E1F1C')
  }

  const effectiveTextHex = tokens['--text-primary'] ?? baseTextHex
  const effectiveTextRgb = parseHexToRgba(effectiveTextHex) ?? baseTextRgb

  if (hasContrastDelta) {
    const clampedContrast = Math.max(0, Math.min(100, Math.round(contrast!)))
    const baseSubtleRgb = parseHexToRgba(extensionTokens?.['--border-subtle'] ?? '') ?? parseHexToRgba(baseDefaults.borderSubtle)!
    const baseStrongRgb = parseHexToRgba(extensionTokens?.['--border-strong'] ?? '') ?? parseHexToRgba(baseDefaults.borderStrong)!
    const baseSecondaryRgb = parseHexToRgba(tokens['--text-secondary'] ?? extensionTokens?.['--text-secondary'] ?? '') ?? parseHexToRgba(baseDefaults.textSecondary)!
    const baseTertiaryRgb = parseHexToRgba(tokens['--text-tertiary'] ?? extensionTokens?.['--text-tertiary'] ?? '') ?? parseHexToRgba(baseDefaults.textTertiary)!
    const baseSurface2Rgb = parseHexToRgba(extensionTokens?.['--surface-2'] ?? '') ?? parseHexToRgba(baseDefaults.surface2)!

    if (clampedContrast > 45) {
      const strength = (clampedContrast - 45) / 55
      tokens['--border-subtle'] = mixLinearRgb(baseSubtleRgb, effectiveTextRgb, strength * 0.28)
      tokens['--border-strong'] = mixLinearRgb(baseStrongRgb, effectiveTextRgb, strength * 0.36)
      tokens['--text-secondary'] = mixLinearRgb(baseSecondaryRgb, effectiveTextRgb, strength * 0.45)
      tokens['--text-tertiary'] = mixLinearRgb(baseTertiaryRgb, effectiveTextRgb, strength * 0.40)
      if (!surface2) {
        tokens['--surface-2'] = mixLinearRgb(baseSurface2Rgb, effectiveTextRgb, strength * 0.06)
      }
    } else {
      const softness = (45 - clampedContrast) / 45
      tokens['--border-subtle'] = mixLinearRgb(baseSubtleRgb, effectiveSurfaceRgb, softness * 0.65)
      tokens['--border-strong'] = mixLinearRgb(baseStrongRgb, effectiveSurfaceRgb, softness * 0.55)
      tokens['--text-secondary'] = mixLinearRgb(baseSecondaryRgb, effectiveSurfaceRgb, softness * 0.35)
      tokens['--text-tertiary'] = mixLinearRgb(baseTertiaryRgb, effectiveSurfaceRgb, softness * 0.35)
      if (!surface2) {
        tokens['--surface-2'] = mixLinearRgb(baseSurface2Rgb, effectiveSurfaceRgb, softness * 0.50)
      }
    }
  }

  const bubbleFill = resolveRoleColorForTheme(overrides?.chatBubbleFill, theme)
  if (bubbleFill) {
    tokens['--bubble'] = bubbleFill
    const parsedBubble = parseHexToRgba(bubbleFill)
    if (parsedBubble) {
      const compositedBubble = compositeOver(parsedBubble, effectiveSurfaceRgb)
      if (wcagContrastRatio(effectiveTextRgb, compositedBubble) < 4.5) {
        tokens['--bubble-text'] = selectReadableForeground(rgbToHex(compositedBubble), '#1E1F1C')
      }
    }
  }

  const accent = resolveRoleColorForTheme(overrides?.accentPrimary, theme)
  if (accent) {
    const parsed = parseHexToRgba(accent)!
    const hover = deriveInteractiveHover(accent, theme)
    const contrast = selectReadableForeground(accent, theme === 'eink' ? '#1E1F1C' : '#141414')
    const softAlpha = theme === 'dark' ? 0.14 : theme === 'paper' ? 0.12 : 0.10
    tokens['--accent'] = accent
    tokens['--accent-hover'] = hover
    tokens['--accent-contrast'] = contrast
    tokens['--accent-soft'] = `rgba(${parsed.r},${parsed.g},${parsed.b},${softAlpha})`
    tokens['--accent-glow'] = theme === 'eink' ? 'transparent' : `rgba(${parsed.r},${parsed.g},${parsed.b},0.22)`
    tokens['--focus-ring'] = `rgba(${parsed.r},${parsed.g},${parsed.b},0.16)`
    tokens['--focus-border'] = `rgba(${parsed.r},${parsed.g},${parsed.b},0.55)`
    tokens['--brand-bg'] = theme === 'eink'
      ? accent
      : `linear-gradient(135deg,${mixLinearRgb(parsed, { r: 255, g: 255, b: 255 }, 0.08)},${hover})`
  }

  const sendFill = resolveRoleColorForTheme(overrides?.composerSendFill, theme)
  if (sendFill) {
    const parsed = parseHexToRgba(sendFill)!
    const hover = deriveInteractiveHover(sendFill, theme)
    const contrast = selectReadableForeground(sendFill, theme === 'eink' ? '#1E1F1C' : '#141414')
    tokens['--composer-send-bg'] = sendFill
    tokens['--composer-send-hover'] = hover
    tokens['--composer-send-contrast'] = contrast
    if (theme === 'eink') {
      tokens['--composer-send-glow'] = 'transparent'
      tokens['--composer-send-shadow'] = 'none'
      const borderContrast = wcagContrastRatio(parsed, effectiveSurfaceRgb)
      tokens['--composer-send-border'] = borderContrast < 3 ? `1px solid ${effectiveTextHex}` : 'none'
    } else {
      tokens['--composer-send-glow'] = `rgba(${parsed.r},${parsed.g},${parsed.b},0.24)`
      tokens['--composer-send-shadow'] = `0 3px 10px rgba(${parsed.r},${parsed.g},${parsed.b},0.24)`
      const borderContrast = wcagContrastRatio(parsed, effectiveSurfaceRgb)
      tokens['--composer-send-border'] = borderContrast < 3 ? '1px solid var(--border-strong)' : 'none'
    }
  }

  return tokens
}

/** Projects personal color overrides into standard HBS theme contributions for plugin export. */
export function exportAppearanceColorsToExtensionThemes(
  overrides: AppearanceColorOverrides | null | undefined,
  options?: Readonly<{ idPrefix?: string; labelPrefix?: string }>,
): readonly ExtensionThemeContribution[] {
  const normalized = normalizeAppearanceColorOverrides(overrides)
  if (!normalized) return []
  const idPrefix = options?.idPrefix?.trim() || 'custom'
  const labelPrefix = options?.labelPrefix?.trim() || '自定义外观'
  const presetLabels: Readonly<Record<ResolvedThemePreset, string>> = {
    light: '标准白色',
    dark: '深色科技',
    paper: '茅坞纸墨',
    eink: '墨水屏',
  }
  const themes: ExtensionThemeContribution[] = []
  for (const baseTheme of ['light', 'dark', 'paper', 'eink'] as const) {
    const tokens = resolveAppearanceColorTokens({ resolvedThemePreset: baseTheme, overrides: normalized })
    if (!Object.keys(tokens).length) continue
    themes.push({
      id: `${idPrefix}-${baseTheme}`,
      label: `${labelPrefix}（${presetLabels[baseTheme]}）`,
      baseTheme,
      tokens,
    })
  }
  return themes
}
