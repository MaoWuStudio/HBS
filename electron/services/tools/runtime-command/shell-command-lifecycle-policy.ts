// SPDX-License-Identifier: MPL-2.0
import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import {
  SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
  normalizeShellCommandInput,
} from '@shared/commands/shellCommandContract'
import {
  SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION,
  normalizeShellCommandLifecycleBinding,
  type ShellCommandLifecycleBinding,
} from '@shared/commands/shellCommandLifecycle'
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from '@shared/commands/runtimeCommandLimits'

export const SHELL_COMMAND_DEFAULT_AUTO_BACKGROUND_AFTER_MS = 15_000 as const
export const SHELL_COMMAND_DEFAULT_BACKGROUND_LEASE_MS = 120_000 as const
export const SHELL_COMMAND_DEFAULT_HARD_SAFETY_TIMEOUT_MS = 86_400_000 as const

export interface HostShellCommandLifecycleSettings {
  readonly backgroundEnabled: boolean
  readonly autoBackgroundAfterMs: number
  readonly backgroundLeaseMs: number
  readonly hardSafetyTimeoutMs: number
}

export interface HostShellCommandLifecycleSettingsReader {
  load(): Readonly<HostShellCommandLifecycleSettings>
}

export type ShellCommandLifecycleResolution =
  | Readonly<{ status: 'resolved'; binding: Readonly<ShellCommandLifecycleBinding> }>
  | Readonly<{
      status: 'rejected'
      reasonCode:
        | 'shell_command_lifecycle_input_invalid'
        | 'shell_command_lifecycle_settings_invalid'
        | 'shell_command_background_tasks_disabled'
      message: string
    }>

let installedSettingsReader: HostShellCommandLifecycleSettingsReader | undefined

/** Main-owned installation seam shared by every Provider execution path. */
export function installHostShellCommandLifecycleSettingsReader(
  reader: HostShellCommandLifecycleSettingsReader | undefined,
): void {
  installedSettingsReader = reader
}

export function createDefaultHostShellCommandLifecycleSettingsReader(
  sourceEnvironment: NodeJS.ProcessEnv = process.env,
): HostShellCommandLifecycleSettingsReader {
  return Object.freeze({
    load: () => Object.freeze({
      backgroundEnabled: !(
        environmentFlagEnabled(sourceEnvironment.HBS_DISABLE_BACKGROUND_TASKS)
        || environmentFlagEnabled(sourceEnvironment.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS)
      ),
      autoBackgroundAfterMs: SHELL_COMMAND_DEFAULT_AUTO_BACKGROUND_AFTER_MS,
      backgroundLeaseMs: SHELL_COMMAND_DEFAULT_BACKGROUND_LEASE_MS,
      hardSafetyTimeoutMs: SHELL_COMMAND_DEFAULT_HARD_SAFETY_TIMEOUT_MS,
    }),
  })
}

export function resolveShellCommandLifecycleBinding(input: {
  readonly commandInput: Readonly<ShellCommandInput> | unknown
  readonly settingsReader?: HostShellCommandLifecycleSettingsReader
}): ShellCommandLifecycleResolution {
  const command = normalizeShellCommandInput(input.commandInput)
  if (command.status !== 'normalized') {
    return rejected(
      'shell_command_lifecycle_input_invalid',
      'The ShellCommand lifecycle input is invalid.',
    )
  }

  let settings: Readonly<HostShellCommandLifecycleSettings>
  try {
    settings = (input.settingsReader
      ?? installedSettingsReader
      ?? createDefaultHostShellCommandLifecycleSettingsReader()).load()
  } catch {
    return rejected(
      'shell_command_lifecycle_settings_invalid',
      'The Host ShellCommand lifecycle settings are unavailable.',
    )
  }
  if (!validSettings(settings)) {
    return rejected(
      'shell_command_lifecycle_settings_invalid',
      'The Host ShellCommand lifecycle settings are invalid.',
    )
  }

  const unifiedExec = command.input.unified_exec !== undefined
  const backgroundEnabled = unifiedExec || settings.backgroundEnabled
  const hardSafetyTimeoutMs = unifiedExec
    ? RUNTIME_COMMAND_MAX_TIMEOUT_MS
    : settings.hardSafetyTimeoutMs
  const runInBackground = command.input.run_in_background === true
  if (
    runInBackground
    && !backgroundEnabled
  ) {
    return rejected(
      'shell_command_background_tasks_disabled',
      'Background shell tasks are disabled by the Host.',
    )
  }
  const binding = normalizeShellCommandLifecycleBinding({
    schemaVersion: SHELL_COMMAND_LIFECYCLE_SCHEMA_VERSION,
    description: command.input.description || null,
    runInBackground,
    backgroundEnabled,
    foregroundTimeoutMs: Math.min(
      command.input.timeout ?? SHELL_COMMAND_DEFAULT_TIMEOUT_MS,
      RUNTIME_COMMAND_MAX_TIMEOUT_MS,
      hardSafetyTimeoutMs,
    ),
    autoBackgroundAfterMs: backgroundEnabled && !runInBackground && !unifiedExec
      ? settings.autoBackgroundAfterMs
      : null,
    backgroundLeaseMs: settings.backgroundLeaseMs,
    hardSafetyTimeoutMs,
  })
  if (!binding) {
    return rejected(
      'shell_command_lifecycle_settings_invalid',
      'The Host ShellCommand lifecycle settings could not be canonicalized.',
    )
  }
  return Object.freeze({ status: 'resolved', binding })
}

function validSettings(value: Readonly<HostShellCommandLifecycleSettings>): boolean {
  return Boolean(value)
    && typeof value.backgroundEnabled === 'boolean'
    && positiveTimer(value.autoBackgroundAfterMs)
    && positiveTimer(value.backgroundLeaseMs)
    && positiveTimer(value.hardSafetyTimeoutMs)
    && value.backgroundLeaseMs <= value.hardSafetyTimeoutMs
}

function positiveTimer(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && Number(value) > 0
    && Number(value) <= RUNTIME_COMMAND_MAX_TIMEOUT_MS
}

function environmentFlagEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}

function rejected(
  reasonCode: Extract<ShellCommandLifecycleResolution, { status: 'rejected' }>['reasonCode'],
  message: string,
): ShellCommandLifecycleResolution {
  return Object.freeze({ status: 'rejected', reasonCode, message })
}
