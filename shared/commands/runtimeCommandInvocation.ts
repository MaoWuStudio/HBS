// SPDX-License-Identifier: MPL-2.0
export type RuntimeCommandShell =
  | 'direct'
  | 'powershell'
  | 'cmd'
  | 'git-bash'

export type RuntimeCommandRequestedSandboxProfile =
  | 'host-resolved'
  | 'read-only'
  | 'workspace-write'
  | 'full-access'

export type RuntimeCommandEffectiveSandboxProfile = Exclude<
  RuntimeCommandRequestedSandboxProfile,
  'host-resolved'
>
