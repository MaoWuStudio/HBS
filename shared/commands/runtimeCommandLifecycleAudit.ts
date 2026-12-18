// SPDX-License-Identifier: MPL-2.0
import type { CommandExecutionProfile } from './commandExecutionProfile'

export interface RuntimeCommandLifecycleAuditLabels {
  schemaVersion: 1
  processStart: 'not_started' | 'started' | 'unknown'
  executionProfile: CommandExecutionProfile['profileKind']
  shellMode: CommandExecutionProfile['shellMode']
  sandboxProfile: CommandExecutionProfile['sandboxProfile']
}
