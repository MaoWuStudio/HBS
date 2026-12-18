// SPDX-License-Identifier: MPL-2.0
import type {
  CommandCwdPolicy,
  CommandEnvPolicy,
  CommandRunnerKind,
  CommandShellMode,
} from './commandExecutionContract'

export type CommandExecutionProfileKind =
  | 'unsandboxed-host-shell'
  | 'trusted-exec-shell-false'
  | 'host-resolved-hbs-sandbox-or-explicit-full-access'
  | 'hbs-sandbox-required'
  /** Legacy persisted/readback labels from the retired Windows OS layer. */
  | 'host-resolved-windows-os-sandbox-or-explicit-full-access'
  | 'windows-os-sandbox-required'

export interface CommandExecutionProfile {
  schemaVersion: 1
  profileKind: CommandExecutionProfileKind
  sandboxProfile: CommandExecutionProfileKind
  shellMode: CommandShellMode
  cwdPolicy: CommandCwdPolicy | 'isolated_workspace_root_fixed'
  envPolicy: CommandEnvPolicy
  runnerKind?: CommandRunnerKind
  requestedBy?: string
  reasonCode?: string
  canFallbackToUnsandboxed: false
}
