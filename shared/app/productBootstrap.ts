// SPDX-License-Identifier: MPL-2.0
import type { AppearanceColorOverrides } from '../settings/appearanceColorOverrides'

export type ProductAccountMode = 'local' | 'cloud'
export type { AppearanceColorOverrides, AppearanceColorRole, AppearanceColorRoleOverride, AppearanceColorScope } from '../settings/appearanceColorOverrides'
export const PRODUCT_BOOTSTRAP_CHANGED_CHANNEL = 'config:product-bootstrap:changed'
export const DEFAULT_LOCAL_PROFILE_NAME = '本地用户'
export const PROFILE_AVATAR_MAX_EDGE = 512

export function isLocalAvatarDataUrl(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/(?:webp|png);base64,[a-zA-Z0-9+/]+={0,2}$/u.test(value)
}

export function isProfileEmail(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(value)
}

export type ProductAuthStatus = 'anonymous' | 'pending' | 'signed_in'

export interface ProductCloudIdentity {
  userId: string
  email?: string
  displayName?: string
  avatarUrl?: string
  serverBaseUrl?: string
}

export interface ProductAccountBootstrap {
  mode: ProductAccountMode
  authStatus: ProductAuthStatus
  localProfileId: string
  localProfileName: string
  localProfileUsername?: string
  /** Local contact address. Only the identity service can verify an email. */
  localProfileEmail?: string
  localProfileAvatar?: string | null
  cloudIdentity?: ProductCloudIdentity | null
  firstRunCompleted: boolean
  loginDeferred: boolean
}

export type WindowCloseAction = 'quit' | 'hide'

export type LauncherEntryPoint = 'activity_bar' | 'titlebar_menu' | 'system_tray'

export type ResolvedThemePreset = 'light' | 'dark' | 'paper' | 'eink'

export type ThemePreset = 'system' | ResolvedThemePreset

export interface ExtensionThemeSelection {
  extensionId: string
  themeId: string
}

export type AppearanceFontStyle = 'normal' | 'medium' | 'semibold'
export type AppearanceReducedMotion = 'system' | 'on' | 'off'
export type AppearanceDiffMarkers = 'color' | 'signs'
export type AppearanceComposerAttachmentLayout = 'clustered' | 'collapsed'
export type AppearanceSidebarSide = 'left' | 'right'
export type AppearanceDockSide = 'right' | 'bottom'

export interface AppearanceModeThemeProfile {
  themePreset?: ResolvedThemePreset
  extensionTheme?: ExtensionThemeSelection | null
  uiFontFamily?: string | null
}

export interface AppearanceModeThemes {
  light?: AppearanceModeThemeProfile
  dark?: AppearanceModeThemeProfile
}

export const APPEARANCE_DEFAULTS = {
  uiFontSize: 14,
  contentFontSize: 15,
  codeFontSize: 12,
  reducedMotion: 'system' as AppearanceReducedMotion,
  separateModeThemes: false,
  uiFontStyle: 'normal' as AppearanceFontStyle,
  contentFontStyle: 'normal' as AppearanceFontStyle,
  codeFontStyle: 'normal' as AppearanceFontStyle,
  translucentSidebar: false,
  contrast: 45,
  smartPunctuation: false,
  fullWidthPage: false,
  diffMarkers: 'signs' as AppearanceDiffMarkers,
  composerAttachmentLayout: 'clustered' as AppearanceComposerAttachmentLayout,
  pasteLongTextAsAttachment: true,
  showTurnEditedFilesSummary: true,
  pointerCursor: true,
  customizationSafeMode: false,
  sidebarSide: 'left' as AppearanceSidebarSide,
  dockSide: 'right' as AppearanceDockSide,
} as const

export interface AppearanceBootstrap {
  themePreset: ThemePreset
  fontScale: number
  uiFontFamily?: string | null
  uiFontSize?: number
  uiFontStyle?: AppearanceFontStyle
  contentFontFamily?: string | null
  contentFontSize?: number
  contentFontStyle?: AppearanceFontStyle
  codeFontFamily?: string | null
  codeFontSize?: number
  codeFontStyle?: AppearanceFontStyle
  reducedMotion?: AppearanceReducedMotion
  separateModeThemes?: boolean
  modeThemes?: AppearanceModeThemes | null
  translucentSidebar?: boolean
  contrast?: number
  smartPunctuation?: boolean
  fullWidthPage?: boolean
  diffMarkers?: AppearanceDiffMarkers
  composerAttachmentLayout?: AppearanceComposerAttachmentLayout
  pasteLongTextAsAttachment?: boolean
  showTurnEditedFilesSummary?: boolean
  pointerCursor?: boolean
  customizationSafeMode?: boolean
  extensionTheme?: ExtensionThemeSelection | null
  colors?: AppearanceColorOverrides | null
}

const INVALID_FONT_FAMILY_CHARS_RE = /[\0\r\n{}]/u

export function normalizeAppearanceFontFamily(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 200 || INVALID_FONT_FAMILY_CHARS_RE.test(trimmed)) return null
  return trimmed
}

export function normalizeAppearanceFontStyle(raw: unknown): AppearanceFontStyle {
  return raw === 'medium' || raw === 'semibold' ? raw : 'normal'
}

export function normalizeAppearanceReducedMotion(raw: unknown): AppearanceReducedMotion {
  return raw === 'on' || raw === 'off' ? raw : 'system'
}

export function normalizeAppearanceDiffMarkers(raw: unknown): AppearanceDiffMarkers {
  return raw === 'color' ? 'color' : 'signs'
}

export function normalizeAppearanceComposerAttachmentLayout(raw: unknown): AppearanceComposerAttachmentLayout {
  return raw === 'collapsed' ? 'collapsed' : 'clustered'
}

export function normalizeAppearanceSidebarSide(raw: unknown): AppearanceSidebarSide {
  return raw === 'right' ? 'right' : 'left'
}

export function normalizeAppearanceDockSide(raw: unknown): AppearanceDockSide {
  return raw === 'bottom' ? 'bottom' : 'right'
}

export function normalizeAppearanceClampedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.round(raw)))
}

export function normalizeSystemFontFamilies(rawFamilies: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of rawFamilies) {
    if (typeof raw !== 'string') continue
    for (const part of raw.split(',')) {
      const cleaned = normalizeAppearanceFontFamily(part)
      if (!cleaned || cleaned.startsWith('@') || cleaned.startsWith('.')) continue
      const lower = cleaned.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      result.push(cleaned)
    }
  }
  const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })
  result.sort((a, b) => collator.compare(a, b))
  return result
}

export interface WindowBehaviorBootstrap {
  closeAction: WindowCloseAction
  minimizeToTray: boolean
  reopenEntryPoint: LauncherEntryPoint
  floatingDockEnabled: boolean
  hardwareAccelerationEnabled: boolean
  closeTipShown: boolean
}

/** Read-only account snapshot. Grants include any carryover as separate, non-overlapping balances. */
export interface AccountCreditGrant {
  readonly id: string
  /** Provided by billing when available. A carryover can have no payment transaction. */
  readonly transactionId?: string
  readonly transactionAt?: number
  /** Exact amount with currency as displayed by the billing service. */
  readonly paidAmount?: string
  readonly name: string
  readonly source: 'subscription' | 'rollover' | 'pack'
  readonly status: 'available' | 'exhausted' | 'expired'
  readonly original: number
  readonly remaining: number
  readonly issuedAt: number
  readonly expiresAt?: number
  readonly scope?: string
}

export interface ProductBootstrapState {
  /** Host observation only. Excluded from writable account/settings documents. */
  readonly linuxBasicStorage?: true
  /** Startup policy for this desktop process, independent of later preference edits. */
  readonly hardwareAccelerationAtStartup?: boolean | 'disabled-by-environment'
  account: ProductAccountBootstrap
  readonly accountCredits?: { readonly userId: string; readonly grants: readonly AccountCreditGrant[] }
  appearance: AppearanceBootstrap
  windowBehavior: WindowBehaviorBootstrap
}

export interface ProductBootstrapUpdate {
  account?: Partial<ProductAccountBootstrap>
  appearance?: Partial<AppearanceBootstrap>
  windowBehavior?: Partial<WindowBehaviorBootstrap>
}
