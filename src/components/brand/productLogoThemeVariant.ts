// SPDX-License-Identifier: MPL-2.0
import type { ResolvedThemePreset } from '@shared/app/productBootstrap'

export type ThemedProductLogoVariant = 'mark' | 'inverse'

export function resolveProductLogoThemeVariant(
  themePreset: ResolvedThemePreset,
): ThemedProductLogoVariant {
  return themePreset === 'dark' ? 'inverse' : 'mark'
}
