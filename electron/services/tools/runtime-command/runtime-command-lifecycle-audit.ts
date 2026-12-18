// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCommandLifecycleAuditLabels } from '@shared/commands/runtimeCommandLifecycleAudit'
import type { CommandExecutionProfile } from '@shared/commands/commandExecutionProfile'

type RuntimeCommandLifecycleAuditInput = {
  profile: CommandExecutionProfile
} & (
  | { processStart: RuntimeCommandLifecycleAuditLabels['processStart']; willStartProcess?: never }
  | { processStart?: never; willStartProcess: boolean }
)

export function buildRuntimeCommandLifecycleAuditLabels(
  input: RuntimeCommandLifecycleAuditInput,
): RuntimeCommandLifecycleAuditLabels {
  return {
    schemaVersion: 1,
    processStart: input.processStart ?? (input.willStartProcess ? 'started' : 'not_started'),
    executionProfile: input.profile.profileKind,
    shellMode: input.profile.shellMode,
    sandboxProfile: input.profile.sandboxProfile,
  }
}
