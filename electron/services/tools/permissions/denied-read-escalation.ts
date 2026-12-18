// SPDX-License-Identifier: MPL-2.0
import type { HbsPermissionProfile } from '../../sandbox/permission-profile'

/**
 * Stable Codex keeps RequireEscalated inside the active sandbox whenever that
 * sandbox is the only enforcement mechanism for a deny-read entry. On Windows,
 * `:slash_tmp` has no effective path and is the sole deny entry that does not
 * prevent an unsandboxed launch.
 */
export function hbsProfileHasDeniedReadRestrictions(
  permissionProfile: Readonly<HbsPermissionProfile>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (
    permissionProfile.type !== 'managed'
    || permissionProfile.file_system?.type !== 'restricted'
  ) return false

  return permissionProfile.file_system.entries.some((entry) => (
    entry.access === 'deny'
    && !(
      platform === 'win32'
      && entry.path.type === 'special'
      && entry.path.value.kind === 'slash_tmp'
    )
  ))
}
