// SPDX-License-Identifier: MPL-2.0
export type CommandRunnerKind =
  | 'general_run_command'
  | 'registered_workspace_command'
  | 'background_command_inspect'
  | 'background_command_extend'

export type CommandShellMode =
  /** Legacy persisted/readback label. New runner descriptors must not use it. */
  | 'host_shell_true'
  | 'exec_file_shell_false'
  | 'not_applicable'

export type CommandCwdPolicy =
  | 'workspace_root_fixed'
  | 'host_authorized_cwd'
  | 'background_task_existing_workspace'
  | 'not_applicable'

export type CommandEnvPolicy =
  /** Legacy persisted/readback label. New runner descriptors must not use it. */
  | 'host_locale_guard'
  /** Legacy Stage 1 label; it did not state that inherited Host PATH was excluded. */
  | 'host_resolved_minimal_env'
  | 'host_resolved_tool_family_minimal_env'
  | 'reduced_host_env'
  | 'verification_template_env'
  | 'workspace_registration_env'
  | 'isolated_minimal_env'
  | 'not_applicable'

export type CommandSandboxMode =
  | 'none_unsandboxed_host'
  | 'hbs_host_sandbox'
  | 'host_resolved_hbs_sandbox_or_explicit_full_access'
  /** Legacy persisted/readback labels from the retired Windows OS layer. */
  | 'windows_os_sandbox'
  | 'host_resolved_windows_os_sandbox_or_explicit_full_access'

export type CommandSandboxCapability =
  | 'none'
  | 'host_policy_hbs_sandbox'
  /** Legacy persisted/readback label from the retired Windows OS layer. */
  | 'host_policy_windows_os_sandbox'

export type CommandSandboxCapabilityProfile =
  | 'read-only'
  | 'workspace-write'
  | 'full-access'

/**
 * `host-resolved` is an inventory declaration, not an executable profile.
 * A future Host permission entry must resolve it before SandboxPolicy dispatch;
 * command text cannot select or widen the sandbox profile.
 */
export type CommandSandboxProfileDefault = CommandSandboxCapabilityProfile | 'host-resolved'

export type CommandExecutionDisposition =
  | 'not_started'
  | 'completed'
  | 'failed'
  | 'unavailable_unconfirmed'
  | 'backgrounded'
  | 'background_observed'
  | 'background_control_applied'
  | 'background_control_rejected'
  | 'orphaned_unconfirmed'

export type CommandTerminationKind =
  | 'none'
  | 'exit_zero'
  | 'exit_nonzero'
  | 'timeout'
  | 'signal'
  | 'spawn_error'
  | 'runtime_unavailable_after_start'
  | 'runtime_unavailable_unconfirmed'
  | 'policy_blocked'
  | 'invalid_args'
  | 'orphaned_unconfirmed'

export type CommandExecutionSourceStatus =
  | 'completed'
  | 'failed'
  | 'backgrounded'
  | 'timeout'
  | 'unavailable'
  | 'blocked'
  | 'policy_blocked'
  | 'invalid_args'
  | 'extended'
  | 'not_found'
  | 'not_running'
  | 'orphaned_unconfirmed'

export interface CommandExecutionEnvelopeInput {
  runnerKind: CommandRunnerKind
  sourceStatus: CommandExecutionSourceStatus
  ok?: boolean
  exitCode?: number | null
  signal?: string | null
  targetProcessSpawnState?: 'not_started' | 'started' | 'unknown'
  finalStateKnown?: boolean
}

export interface CommandExecutionEnvelope {
  schemaVersion: string
  runnerKind: CommandRunnerKind
  shellMode: CommandShellMode
  cwdPolicy: CommandCwdPolicy
  envPolicy: CommandEnvPolicy
  sandboxMode: CommandSandboxMode
  executionDisposition: CommandExecutionDisposition
  terminationKind: CommandTerminationKind
  finalStateKnown: boolean
}

export interface CommandExecutionRunnerDescriptor {
  runnerKind: CommandRunnerKind
  runnerSource: string
  shellMode: CommandShellMode
  cwdPolicy: CommandCwdPolicy
  envPolicy: CommandEnvPolicy
  sandboxMode: CommandSandboxMode
  sandboxCapability: CommandSandboxCapability
  defaultSandboxProfile: CommandSandboxProfileDefault | 'not_applicable'
  canStartProcess: boolean
  modelVisibleTool: boolean
}
