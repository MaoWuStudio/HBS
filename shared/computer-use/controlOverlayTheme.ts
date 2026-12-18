// SPDX-License-Identifier: MPL-2.0
import type { AppearanceBootstrap, ResolvedThemePreset } from '../app/productBootstrap'
import { resolveRoleColorForTheme } from '../settings/appearanceColorOverrides'
import { findBuiltinThemeContribution } from '../settings/builtinThemes'

export type ControlOverlayShieldStyle = 'warm-veil' | 'transparent'

export type BuiltinControlOverlayPresetId =
  | 'hbs-aurora'
  | 'amber-pulse'
  | 'jade-calm'
  | 'minimal-frame'

export type ControlOverlayPresetChoice = BuiltinControlOverlayPresetId | 'custom'

export interface ControlOverlayThemeSpec {
  readonly id: string
  readonly extensionId?: string
  readonly label: string
  readonly description?: string
  /** Primary border, shimmer & ghost cursor accent hex `#rrggbb`. */
  readonly primaryColor: string
  /** Foreground hardware-action accent hex `#rrggbb`. */
  readonly activeColor: string
  /** Soft inward glow feather width in px (`2..64`). */
  readonly glowRadiusPx: number
  /** Sine breathing cycle in ms (`0` disables breathing, otherwise `600..12000`). */
  readonly breathingPeriodMs: number
  /** Circulating perimeter shimmer cycle in ms (`0` disables shimmer, otherwise `600..16000`). */
  readonly shimmerPeriodMs: number
  /** Circulating shimmer highlight strength (`0..1`). */
  readonly shimmerIntensity: number
  /** Interior veil tint hex `#rrggbb` when `shieldStyle === 'warm-veil'`. */
  readonly veilColor: string
  /** Interior veil opacity (`0.005..0.12`, default `~0.026`). */
  readonly veilOpacity: number
  /** Ghost pointer fill hex `#rrggbb`. */
  readonly cursorColor: string
}

export interface ResolvedControlOverlayConfig {
  readonly enabled: boolean
  readonly lockInput: boolean
  readonly shieldStyle: ControlOverlayShieldStyle
  readonly theme: Readonly<ControlOverlayThemeSpec>
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/u

export function isHexColorString(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim())
}

export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback
}

export function hexColorToRgbTuple(hex: string): readonly [number, number, number] {
  const normalized = normalizeHexColor(hex, '#bc562f').slice(1)
  const r = Number.parseInt(normalized.slice(0, 2), 16)
  const g = Number.parseInt(normalized.slice(2, 4), 16)
  const b = Number.parseInt(normalized.slice(4, 6), 16)
  return [r, g, b] as const
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function clampPeriodMs(value: unknown, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  if (value <= 0) return 0
  return Math.round(Math.min(max, Math.max(600, value)))
}

export const BUILTIN_CONTROL_OVERLAY_PRESETS: Readonly<
  Record<BuiltinControlOverlayPresetId, Readonly<ControlOverlayThemeSpec>>
> = Object.freeze({
  'hbs-aurora': Object.freeze({
    id: 'hbs-aurora',
    label: '暖陶呼吸流光（默认）',
    description: '鸿宝书标志暖陶色微光呼吸边框，搭配沿窗口边缘循环游走的柔和流光。',
    primaryColor: '#bc562f',
    activeColor: '#f59e0b',
    glowRadiusPx: 15,
    breathingPeriodMs: 2600,
    shimmerPeriodMs: 3000,
    shimmerIntensity: 0.88,
    veilColor: '#bc562f',
    veilOpacity: 0.026,
    cursorColor: '#bc562f',
  }),
  'amber-pulse': Object.freeze({
    id: 'amber-pulse',
    label: '琥珀流光脉冲',
    description: '更鲜明的暖琥珀色呼吸光晕与流光轨迹，适合高对比度或多显示器环境。',
    primaryColor: '#d97706',
    activeColor: '#f59e0b',
    glowRadiusPx: 19,
    breathingPeriodMs: 2100,
    shimmerPeriodMs: 2400,
    shimmerIntensity: 0.96,
    veilColor: '#d97706',
    veilOpacity: 0.03,
    cursorColor: '#d97706',
  }),
  'jade-calm': Object.freeze({
    id: 'jade-calm',
    label: '青玉静谧微光',
    description: '舒缓低干扰的青玉色慢呼吸与柔光边缘，适合长时间后台辅助任务。',
    primaryColor: '#2d7a6e',
    activeColor: '#10b981',
    glowRadiusPx: 12,
    breathingPeriodMs: 3400,
    shimmerPeriodMs: 4200,
    shimmerIntensity: 0.72,
    veilColor: '#2d7a6e',
    veilOpacity: 0.022,
    cursorColor: '#2d7a6e',
  }),
  'minimal-frame': Object.freeze({
    id: 'minimal-frame',
    label: '极简静态细框',
    description: '关闭呼吸与流光循环，仅保留克制的静态细边框。',
    primaryColor: '#bc562f',
    activeColor: '#f59e0b',
    glowRadiusPx: 2,
    breathingPeriodMs: 0,
    shimmerPeriodMs: 0,
    shimmerIntensity: 0,
    veilColor: '#bc562f',
    veilOpacity: 0.022,
    cursorColor: '#bc562f',
  }),
})

export const DEFAULT_CONTROL_OVERLAY_THEME: Readonly<ControlOverlayThemeSpec> =
  BUILTIN_CONTROL_OVERLAY_PRESETS['hbs-aurora']

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeControlOverlayThemePatch(
  patch: Readonly<Record<string, unknown>>,
  base: Readonly<ControlOverlayThemeSpec> = DEFAULT_CONTROL_OVERLAY_THEME,
): Readonly<ControlOverlayThemeSpec> {
  const primaryColor = normalizeHexColor(patch.primaryColor, base.primaryColor)
  return Object.freeze({
    id: typeof patch.id === 'string' && patch.id.trim() ? patch.id.trim().slice(0, 80) : base.id,
    label: typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim().slice(0, 120) : base.label,
    ...(typeof patch.description === 'string' && patch.description.trim()
      ? { description: patch.description.trim().slice(0, 240) }
      : base.description
        ? { description: base.description }
        : {}),
    primaryColor,
    activeColor: normalizeHexColor(patch.activeColor, base.activeColor),
    glowRadiusPx: Math.round(clampFinite(patch.glowRadiusPx, 2, 64, base.glowRadiusPx)),
    breathingPeriodMs: clampPeriodMs(patch.breathingPeriodMs, base.breathingPeriodMs, 12_000),
    shimmerPeriodMs: clampPeriodMs(patch.shimmerPeriodMs, base.shimmerPeriodMs, 16_000),
    shimmerIntensity: Math.round(clampFinite(patch.shimmerIntensity, 0, 1, base.shimmerIntensity) * 100) / 100,
    veilColor: normalizeHexColor(patch.veilColor, primaryColor),
    veilOpacity: Math.round(clampFinite(patch.veilOpacity, 0.005, 0.12, base.veilOpacity) * 1000) / 1000,
    cursorColor: normalizeHexColor(patch.cursorColor, primaryColor),
  })
}

export function normalizeShieldStyle(value: unknown): ControlOverlayShieldStyle {
  return value === 'transparent' ? 'transparent' : 'warm-veil'
}

function findContributedOverlay(
  contributed: readonly ControlOverlayThemeSpec[],
  needle: string,
): ControlOverlayThemeSpec | undefined {
  return contributed.find(
    item => item.id === needle || (item.extensionId ? `${item.extensionId}:${item.id}` === needle : false),
  )
}

export interface ControlOverlayAppearanceInput {
  readonly appearance?: AppearanceBootstrap | null
  readonly systemPrefersDark?: boolean
}

const THEME_DEFAULT_OVERLAY_ACCENT: Readonly<Record<ResolvedThemePreset, string>> = Object.freeze({
  light: '#bc562f',
  dark: '#d97a4e',
  paper: '#b0542f',
  eink: '#2b2c29',
})

export function deriveAppearanceOverlayTheme(
  input?: ControlOverlayAppearanceInput,
): Readonly<ControlOverlayThemeSpec> {
  const appearance = input?.appearance ?? null
  if (!appearance) return DEFAULT_CONTROL_OVERLAY_THEME
  const systemDark = input?.systemPrefersDark === true
  const separate = appearance.separateModeThemes === true
  const modeProfile = separate ? (systemDark ? appearance.modeThemes?.dark : appearance.modeThemes?.light) : undefined
  const extSelection = separate ? modeProfile?.extensionTheme : appearance.extensionTheme
  const builtinExt = findBuiltinThemeContribution(extSelection)
  const rawPreset = separate ? modeProfile?.themePreset : appearance.themePreset
  const resolvedPreset: ResolvedThemePreset = builtinExt?.baseTheme
    ?? (rawPreset === 'light' || rawPreset === 'dark' || rawPreset === 'paper' || rawPreset === 'eink'
      ? rawPreset
      : (systemDark ? 'dark' : 'light'))

  const overrideHex = resolveRoleColorForTheme(appearance.colors?.accentPrimary, resolvedPreset)
  const extAccent = builtinExt?.tokens['--accent']
  const primaryColor = normalizeHexColor(
    overrideHex ?? extAccent,
    THEME_DEFAULT_OVERLAY_ACCENT[resolvedPreset],
  )
  const staticMinimal = resolvedPreset === 'eink' || appearance.reducedMotion === 'on'
  if (staticMinimal) {
    return Object.freeze({
      id: `appearance-${resolvedPreset}-minimal`,
      label: '跟随外观极简细框',
      primaryColor,
      activeColor: resolvedPreset === 'eink' ? primaryColor : '#f59e0b',
      glowRadiusPx: 2,
      breathingPeriodMs: 0,
      shimmerPeriodMs: 0,
      shimmerIntensity: 0,
      veilColor: primaryColor,
      veilOpacity: 0.018,
      cursorColor: primaryColor,
    })
  }
  return Object.freeze({
    id: `appearance-${resolvedPreset}`,
    label: '跟随外观主题',
    primaryColor,
    activeColor: '#f59e0b',
    glowRadiusPx: 14,
    breathingPeriodMs: 2600,
    shimmerPeriodMs: 3000,
    shimmerIntensity: 0.85,
    veilColor: primaryColor,
    veilOpacity: 0.024,
    cursorColor: primaryColor,
  })
}

export function resolveControlOverlayConfig(input: {
  readonly enabled?: unknown
  readonly lockInput?: unknown
  readonly shieldStyle?: unknown
  readonly overlayPreset?: unknown
  readonly customOverlayTheme?: unknown
  readonly contributedOverlays?: readonly ControlOverlayThemeSpec[]
  readonly appearance?: AppearanceBootstrap | null
  readonly systemPrefersDark?: boolean
}): Readonly<ResolvedControlOverlayConfig> {
  const enabled = input.enabled !== false
  const lockInput = input.lockInput !== false
  const shieldStyle = normalizeShieldStyle(input.shieldStyle)
  const rawPreset = typeof input.overlayPreset === 'string' ? input.overlayPreset.trim() : ''
  const rawCustom = typeof input.customOverlayTheme === 'string' ? input.customOverlayTheme.trim() : ''
  const contributed = input.contributedOverlays ?? []

  let theme: Readonly<ControlOverlayThemeSpec> = DEFAULT_CONTROL_OVERLAY_THEME

  if (!rawPreset) {
    theme = contributed[0]
      ?? (input.appearance
        ? deriveAppearanceOverlayTheme({
            appearance: input.appearance,
            systemPrefersDark: input.systemPrefersDark,
          })
        : DEFAULT_CONTROL_OVERLAY_THEME)
  } else if (
    rawPreset === 'hbs-aurora'
    || rawPreset === 'amber-pulse'
    || rawPreset === 'jade-calm'
    || rawPreset === 'minimal-frame'
  ) {
    theme = BUILTIN_CONTROL_OVERLAY_PRESETS[rawPreset]
  } else if (rawPreset === 'custom') {
    if (rawCustom.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(rawCustom)
        if (isRecord(parsed)) {
          theme = normalizeControlOverlayThemePatch(
            { id: 'custom-inline', label: '自定义动效主题', ...parsed },
            DEFAULT_CONTROL_OVERLAY_THEME,
          )
        }
      } catch {
        theme = contributed[0] ?? DEFAULT_CONTROL_OVERLAY_THEME
      }
    } else if (rawCustom.length > 0) {
      const byId = findContributedOverlay(contributed, rawCustom)
      if (byId) {
        theme = byId
      } else if (rawCustom in BUILTIN_CONTROL_OVERLAY_PRESETS) {
        theme = BUILTIN_CONTROL_OVERLAY_PRESETS[rawCustom as BuiltinControlOverlayPresetId]
      }
    } else if (contributed.length > 0) {
      theme = contributed[0]!
    }
  } else {
    const directContributed = findContributedOverlay(contributed, rawPreset)
    if (directContributed) {
      theme = directContributed
    }
  }

  return Object.freeze({
    enabled,
    lockInput,
    shieldStyle,
    theme,
  })
}
