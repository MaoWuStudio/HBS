// SPDX-License-Identifier: MPL-2.0
import type { ExtensionContributions } from './extensionContracts'

/** Default shortcut aliases. These identities do not grant any domain permission. */
export const WORKBENCH_PACKAGE_IDS = { browser: 'hbs.browser', terminal: 'hbs.terminal', diff: 'hbs.diff' } as const

/** Bundled internal packages whose companion surface views are owned by Host surfaces/capsules rather than standalone user tabs. */
export const BUNDLED_INTERNAL_SURFACE_PACKAGE_IDS: ReadonlySet<string> = new Set([
  ...Object.values(WORKBENCH_PACKAGE_IDS),
  'hbs.browser-control',
  'hbs.computer-use',
])

export function isStandaloneExtensionSurfaceApp(
  extension: { readonly id?: string; readonly packageId?: string },
  app: { readonly id: string; readonly placement?: string },
): boolean {
  if (app.placement !== 'surface') return false
  const pkg = extension.packageId ?? extension.id
  if (pkg && BUNDLED_INTERNAL_SURFACE_PACKAGE_IDS.has(pkg)) return false
  return true
}

/** Shortcut availability follows a real, usable app contribution, not only a package name. */
export function findWorkbenchPackageApp(contributes: ExtensionContributions, module: keyof typeof WORKBENCH_PACKAGE_IDS) {
  const capability = ({ browser: 'browserV1', terminal: 'terminalV1', diff: 'gitReviewV1' } as const)[module]
  const apps = contributes.apps.filter(app => app.capabilities?.[capability])
  return apps.find(app => app.id === module) ?? apps[0]
}
