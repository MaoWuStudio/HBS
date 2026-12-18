// SPDX-License-Identifier: MPL-2.0
import type { BrowserPageSurface } from '@/app/workbenchStoreTypes'
import { readBrowserPageTarget, type BrowserPageTarget } from '@shared/browser/browserPresentation'

export function browserPageSurface(target: BrowserPageTarget): BrowserPageSurface { return `browser-page:${encodeURIComponent(JSON.stringify(target))}` }
export function isBrowserPageSurface(surface: string | null | undefined): surface is BrowserPageSurface { return surface?.startsWith('browser-page:') === true }
export function browserSurfaceTarget(surface: string | null | undefined): BrowserPageTarget | null {
  if (!isBrowserPageSurface(surface)) return null
  try { return readBrowserPageTarget(JSON.parse(decodeURIComponent(surface.slice('browser-page:'.length)))) } catch { return null }
}
