// SPDX-License-Identifier: MPL-2.0
import type { HostEnvironment } from '../../host/platform-environment'

/** Select a compatible launcher and TTY together. Availability of a restricted
 * sandbox is checked against the actual policy and installation on each run. */
export function selectCommandPlatform({ platform }: HostEnvironment) {
  switch (platform) {
    case 'win32': return Object.freeze({ launcher: 'windows', tty: 'conpty', restricted: 'windows' } as const)
    case 'linux': return Object.freeze({ launcher: 'posix', tty: 'posix-pty', restricted: 'bubblewrap' } as const)
    case 'darwin': return Object.freeze({ launcher: 'posix', tty: 'posix-pty', restricted: 'none' } as const)
    default: return Object.freeze({ launcher: 'none', tty: 'none', restricted: 'none' } as const)
  }
}
