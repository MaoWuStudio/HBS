// SPDX-License-Identifier: MPL-2.0
import type { HostEnvironment } from '../host/platform-environment'

/** Describe the available adapter. Plugin state and per-action approval are
 * evaluated by their respective owners, never inferred from this selection. */
export function selectDesktopPlatform({ host, platform, display }: HostEnvironment) {
  if (host === 'headless') return unavailable('headless')
  if (platform === 'win32') return Object.freeze({ kind: 'windows', initialEnabled: true } as const)
  if (platform === 'linux') {
    if (display === 'x11' || display === 'wayland') return Object.freeze({ kind: display, initialEnabled: false } as const)
    return unavailable('no-display')
  }
  return unavailable('unsupported')
}

function unavailable(reason: 'headless' | 'no-display' | 'unsupported') {
  return Object.freeze({ kind: 'none', reason, initialEnabled: false } as const)
}
