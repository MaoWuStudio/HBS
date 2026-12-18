// SPDX-License-Identifier: MPL-2.0
import type {
  CommandRunnerKind,
  CommandSandboxMode,
} from '@shared/commands/commandExecutionContract'
import type {
  CommandExecutionProfile,
  CommandExecutionProfileKind,
} from '@shared/commands/commandExecutionProfile'
import { getCommandExecutionRunnerDescriptor } from '@shared/commands/commandExecutionRunnerInventory'

export function buildCommandExecutionProfileForRunnerKind(
  runnerKind: CommandRunnerKind,
): CommandExecutionProfile {
  const descriptor = getCommandExecutionRunnerDescriptor(runnerKind)
  const profileKind = executionProfileKindForDescriptor(descriptor)

  return {
    schemaVersion: 1,
    runnerKind,
    profileKind,
    sandboxProfile: profileKind,
    shellMode: descriptor.shellMode,
    cwdPolicy: descriptor.cwdPolicy,
    envPolicy: descriptor.envPolicy,
    // These inventory-only runners are not exposed by a Provider surface.
    canFallbackToUnsandboxed: false,
  }
}

function executionProfileKindForDescriptor(
  descriptor: ReturnType<typeof getCommandExecutionRunnerDescriptor>,
): CommandExecutionProfileKind {
  switch (descriptor.sandboxMode) {
    case 'hbs_host_sandbox':
      return 'hbs-sandbox-required'
    case 'host_resolved_hbs_sandbox_or_explicit_full_access':
      return 'host-resolved-hbs-sandbox-or-explicit-full-access'
    // Replay-only mappings for the retired registered runner facts.
    case 'windows_os_sandbox':
      return 'windows-os-sandbox-required'
    case 'host_resolved_windows_os_sandbox_or_explicit_full_access':
      return 'host-resolved-windows-os-sandbox-or-explicit-full-access'
    case 'none_unsandboxed_host':
      // A Host-resolved explicit shell is still executable + argv with
      // shell:false, so only an actual legacy shell:true label uses this name.
      return descriptor.shellMode === 'host_shell_true'
        ? 'unsandboxed-host-shell'
        : 'trusted-exec-shell-false'
  }
}

export function requiresHbsSandboxProfile(input: {
  requestedBy: string
  reasonCode: string
}): CommandExecutionProfile {
  return {
    schemaVersion: 1,
    profileKind: 'hbs-sandbox-required',
    sandboxProfile: 'hbs-sandbox-required',
    shellMode: 'exec_file_shell_false',
    cwdPolicy: 'workspace_root_fixed',
    envPolicy: 'isolated_minimal_env',
    requestedBy: input.requestedBy,
    reasonCode: input.reasonCode,
    canFallbackToUnsandboxed: false,
  }
}

export function commandSandboxModeForExecutionProfile(
  profile: CommandExecutionProfile,
): CommandSandboxMode {
  switch (profile.profileKind) {
    case 'hbs-sandbox-required':
      return 'hbs_host_sandbox'
    case 'host-resolved-hbs-sandbox-or-explicit-full-access':
      return 'host_resolved_hbs_sandbox_or_explicit_full_access'
    case 'windows-os-sandbox-required':
      return 'windows_os_sandbox'
    case 'host-resolved-windows-os-sandbox-or-explicit-full-access':
      return 'host_resolved_windows_os_sandbox_or_explicit_full_access'
    case 'unsandboxed-host-shell':
    case 'trusted-exec-shell-false':
      return 'none_unsandboxed_host'
  }
}
