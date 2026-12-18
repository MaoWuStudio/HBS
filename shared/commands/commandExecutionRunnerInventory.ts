// SPDX-License-Identifier: MPL-2.0
import type {
  CommandExecutionRunnerDescriptor,
  CommandRunnerKind,
} from './commandExecutionContract'
import { COMMAND_RUNNER_DEFAULT_SANDBOX_PROFILES } from './commandSandboxProfile'

export const COMMAND_EXECUTION_RUNNER_INVENTORY = [
  {
    runnerKind: 'general_run_command',
    runnerSource: 'electron/services/tools/runtime-command/provider-neutral-command-executor.ts:executeProviderNeutralCommand',
    // Explicit PowerShell/CMD/Git Bash requests are absolute shell images plus
    // argv; the process boundary itself never enables child_process shell:true.
    shellMode: 'exec_file_shell_false',
    cwdPolicy: 'host_authorized_cwd',
    envPolicy: 'host_resolved_tool_family_minimal_env',
    sandboxMode: 'host_resolved_hbs_sandbox_or_explicit_full_access',
    sandboxCapability: 'host_policy_hbs_sandbox',
    defaultSandboxProfile: COMMAND_RUNNER_DEFAULT_SANDBOX_PROFILES.general_run_command,
    canStartProcess: true,
    modelVisibleTool: true,
  },
  {
    runnerKind: 'background_command_inspect',
    runnerSource: 'electron/services/tools/runtime-command/runtime-command-task-registry.ts:listRuntimeCommandTasks',
    shellMode: 'not_applicable',
    cwdPolicy: 'background_task_existing_workspace',
    envPolicy: 'not_applicable',
    sandboxMode: 'none_unsandboxed_host',
    sandboxCapability: 'none',
    defaultSandboxProfile: 'not_applicable',
    canStartProcess: false,
    modelVisibleTool: false,
  },
  {
    runnerKind: 'background_command_extend',
    runnerSource: 'electron/services/tools/runtime-command/runtime-command-task-control.ts:extendRuntimeCommandTaskTimeout',
    shellMode: 'not_applicable',
    cwdPolicy: 'background_task_existing_workspace',
    envPolicy: 'not_applicable',
    sandboxMode: 'none_unsandboxed_host',
    sandboxCapability: 'none',
    defaultSandboxProfile: 'not_applicable',
    canStartProcess: false,
    modelVisibleTool: false,
  },
] as const satisfies readonly CommandExecutionRunnerDescriptor[]

const COMMAND_CAPABILITY_RUNNER_KINDS = Object.freeze({
  run_command: 'general_run_command',
  run_workspace_command: 'registered_workspace_command',
  inspect_background_command: 'background_command_inspect',
  extend_background_command: 'background_command_extend',
} as const satisfies Readonly<Record<string, CommandRunnerKind>>)

export function getCommandExecutionRunnerKindForCapabilityName(
  capabilityName: string,
): CommandRunnerKind | null {
  return COMMAND_CAPABILITY_RUNNER_KINDS[
    capabilityName as keyof typeof COMMAND_CAPABILITY_RUNNER_KINDS
  ] ?? null
}

const LEGACY_COMMAND_EXECUTION_RUNNER_DESCRIPTORS = [
  {
    runnerKind: 'registered_workspace_command',
    runnerSource: 'legacy:persisted-readback-only',
    shellMode: 'exec_file_shell_false',
    cwdPolicy: 'workspace_root_fixed',
    envPolicy: 'isolated_minimal_env',
    sandboxMode: 'windows_os_sandbox',
    sandboxCapability: 'host_policy_windows_os_sandbox',
    defaultSandboxProfile: 'workspace-write',
    canStartProcess: true,
    modelVisibleTool: false,
  },
] as const satisfies readonly CommandExecutionRunnerDescriptor[]

export function getCommandExecutionRunnerDescriptor(
  runnerKind: CommandRunnerKind,
): CommandExecutionRunnerDescriptor {
  const descriptor = (
    COMMAND_EXECUTION_RUNNER_INVENTORY as readonly CommandExecutionRunnerDescriptor[]
  ).find((entry) => entry.runnerKind === runnerKind)
    ?? LEGACY_COMMAND_EXECUTION_RUNNER_DESCRIPTORS.find((entry) => entry.runnerKind === runnerKind)
  if (!descriptor) {
    throw new Error(`Unknown command runner kind: ${String(runnerKind)}`)
  }
  return descriptor
}
