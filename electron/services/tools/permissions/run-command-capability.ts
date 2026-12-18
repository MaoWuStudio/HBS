// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'

export const HBS_RUN_COMMAND_CAPABILITY_ID = 'builtin:profile-tools:run_command'

/**
 * Creates the sole Phase-1 command capability from the Main-owned builtin
 * registry. Persisted session projections and Renderer entries may restrict
 * this entry, but they never become its executable identity source.
 */
export function createMainHbsRunCommandCapability(): Readonly<RuntimeCapabilityEntry> {
  const capability = createBuiltinCapability('run_command')
  if (
    capability.id !== HBS_RUN_COMMAND_CAPABILITY_ID
    || capability.kind !== 'builtin.tool'
    || capability.sourceRef.kind !== 'builtin'
    || capability.sourceRef.id !== 'profile-tools'
    || capability.enabled !== true
    || capability.mounted !== true
    || capability.audit.executable !== true
    || capability.audit.state !== 'ready'
  ) {
    throw new Error('hbs_run_command_builtin_capability_unavailable')
  }
  return Object.freeze(capability)
}

export function bindMainHbsRunCommandCapability(
  entries: readonly Readonly<RuntimeCapabilityEntry>[],
): readonly Readonly<RuntimeCapabilityEntry>[] {
  return Object.freeze([
    ...entries.filter((entry) => (
      entry.id !== HBS_RUN_COMMAND_CAPABILITY_ID
      && entry.name !== 'run_command'
    )),
    createMainHbsRunCommandCapability(),
    ...(entries.some(entry => entry.name === 'task_output')
      ? [] : [createBuiltinCapability('task_output')]),
  ])
}
