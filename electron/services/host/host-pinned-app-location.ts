// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export type HostPinnedAppLocation = Readonly<
  | { kind: 'development-origin'; origin: string }
  | { kind: 'packaged-file'; url: string }
>

function normalizeFileUrlWindowsDrive(href: string): string {
  return href.replace(/^file:\/\/\/([a-z]):(?=\/)/u, (_match, drive: string) => `file:///${drive.toUpperCase()}:`)
}

export function createHostPinnedAppLocation(input: {
  devServerUrl?: string | null
  packagedEntryPath: string
}): HostPinnedAppLocation {
  const devServerUrl = input.devServerUrl?.trim()
  if (devServerUrl) {
    try {
      const parsed = new URL(devServerUrl)
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
        || parsed.origin === 'null'
      ) {
        throw new Error('invalid protocol')
      }
      return Object.freeze({
        kind: 'development-origin',
        origin: parsed.origin,
      })
    } catch {
      throw new Error('host_pinned_app_location_invalid')
    }
  }

  if (!input.packagedEntryPath.trim()) {
    throw new Error('host_pinned_app_location_invalid')
  }
  return Object.freeze({
    kind: 'packaged-file',
    url: normalizeFileUrlWindowsDrive(pathToFileURL(path.resolve(input.packagedEntryPath)).href),
  })
}

export function isHostPinnedAppUrl(
  value: unknown,
  location: HostPinnedAppLocation | null | undefined,
): boolean {
  if (typeof value !== 'string' || !value || !location) return false
  try {
    const parsed = new URL(value)
    if (location.kind === 'development-origin') {
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
        && parsed.origin === location.origin
    }
    if (parsed.protocol !== 'file:' || parsed.search) return false
    // HashRouter changes only the fragment of the already-pinned local
    // document. Compare the exact packaged file after removing that
    // non-fetching route state; query-bearing or sibling file URLs stay denied.
    parsed.hash = ''
    return normalizeFileUrlWindowsDrive(parsed.href) === normalizeFileUrlWindowsDrive(location.url)
  } catch {
    return false
  }
}
