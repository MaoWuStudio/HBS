// SPDX-License-Identifier: MPL-2.0
import type { ExtensionThemeSelection } from '../app/productBootstrap'
import type { ExtensionThemeContribution } from '../extensions/extensionContracts'

export const BUILTIN_THEME_EXTENSION_ID = 'hbs.builtin-themes'

export const BUILTIN_THEME_CONTRIBUTIONS: readonly ExtensionThemeContribution[] = [
  {
    id: 'alabaster-mist',
    label: '素白晴岚',
    baseTheme: 'light',
    tokens: {
      '--app-bg': '#F6F6F4',
      '--sidebar-surface': '#FBFBF9',
      '--surface-1': '#FCFCFC',
      '--surface-2': '#F3F3F3',
      '--surface-elevated': '#FFFFFF',
      '--text-primary': '#1F1F1F',
      '--text-secondary': '#575757',
      '--text-tertiary': '#8A8A8A',
      '--text-faint': '#B5B5B5',
      '--border-subtle': '#E8E8E8',
      '--border-strong': '#D9D9D9',
      '--hover': 'rgba(0,0,0,0.04)',
      '--selected': 'rgba(0,0,0,0.068)',
      '--accent': '#2E67C2',
      '--accent-hover': '#2455A6',
      '--accent-soft': 'rgba(46,103,194,0.10)',
      '--accent-contrast': '#FFFFFF',
      '--accent-glow': 'rgba(46,103,194,0.18)',
      '--bubble': '#F0F0F0',
      '--code-bg': '#F5F5F5',
      '--shadow': '0 2px 8px rgba(0,0,0,0.045)',
      '--shadow-pop': '0 8px 24px rgba(0,0,0,0.10)',
      '--shadow-float': '0 16px 44px rgba(0,0,0,0.15)',
      '--focus-ring': 'rgba(46,103,194,0.16)',
      '--focus-border': 'rgba(46,103,194,0.52)',
      '--scrollbar': 'rgba(0,0,0,0.08)',
      '--scrollbar-strong': 'rgba(0,0,0,0.22)',
      '--disabled': '#CCCCCC',
      '--composer-send-bg': '#1F1F1F',
      '--composer-send-hover': '#333333',
      '--composer-send-contrast': '#FFFFFF',
      '--composer-send-glow': 'rgba(0,0,0,0.12)',
      '--composer-send-shadow': '0 2px 6px rgba(0,0,0,0.12)',
      '--brand-bg': 'linear-gradient(135deg,#3B76D4,#2557AA)',
    },
  },
  {
    id: 'charcoal-mist',
    label: '炭墨夜岚',
    baseTheme: 'dark',
    tokens: {
      '--app-bg': '#151515',
      '--sidebar-surface': '#191919',
      '--surface-1': '#1C1C1C',
      '--surface-2': '#252525',
      '--surface-elevated': '#292929',
      '--text-primary': '#EDEDED',
      '--text-secondary': '#B5B5B5',
      '--text-tertiary': '#8A8A8A',
      '--text-faint': '#5E5E5E',
      '--border-subtle': '#2B2B2B',
      '--border-strong': '#3B3B3B',
      '--hover': 'rgba(255,255,255,0.048)',
      '--selected': 'rgba(255,255,255,0.082)',
      '--accent': '#689BF2',
      '--accent-hover': '#84B0F7',
      '--accent-soft': 'rgba(104,155,242,0.14)',
      '--accent-contrast': '#121212',
      '--accent-glow': 'rgba(104,155,242,0.20)',
      '--bubble': '#2A2A2A',
      '--code-bg': '#222222',
      '--focus-ring': 'rgba(104,155,242,0.20)',
      '--focus-border': 'rgba(104,155,242,0.55)',
      '--composer-send-bg': '#EDEDED',
      '--composer-send-hover': '#FFFFFF',
      '--composer-send-contrast': '#151515',
      '--composer-send-glow': 'rgba(0,0,0,0.28)',
      '--composer-send-shadow': '0 2px 8px rgba(0,0,0,0.28)',
      '--brand-bg': 'linear-gradient(135deg,#78A7F5,#4C82DF)',
    },
  },
]

export function findBuiltinThemeContribution(
  selection: ExtensionThemeSelection | null | undefined,
): ExtensionThemeContribution | null {
  if (!selection || selection.extensionId !== BUILTIN_THEME_EXTENSION_ID) return null
  return BUILTIN_THEME_CONTRIBUTIONS.find((theme) => theme.id === selection.themeId) ?? null
}
