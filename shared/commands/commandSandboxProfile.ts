// SPDX-License-Identifier: MPL-2.0
import type {
  CommandRunnerKind,
  CommandSandboxCapabilityProfile,
  CommandSandboxProfileDefault,
} from './commandExecutionContract'

export type ProcessStartingCommandRunnerKind = Extract<
  CommandRunnerKind,
  | 'general_run_command'
  | 'read_only_command'
  | 'verification_command'
>

export const COMMAND_RUNNER_DEFAULT_SANDBOX_PROFILES = Object.freeze({
  // The general runner requires a future Host permission entry to resolve it.
  // This inventory value never authorizes execution and is not full access.
  general_run_command: 'host-resolved',
} as const satisfies Readonly<Record<
  ProcessStartingCommandRunnerKind,
  CommandSandboxProfileDefault
>>)

export function getDefaultCommandSandboxProfile(
  runnerKind: ProcessStartingCommandRunnerKind,
): CommandSandboxProfileDefault {
  return COMMAND_RUNNER_DEFAULT_SANDBOX_PROFILES[runnerKind]
}

export function isCommandSandboxCapabilityProfile(
  value: unknown,
): value is CommandSandboxCapabilityProfile {
  return value === 'read-only' || value === 'workspace-write' || value === 'full-access'
}
