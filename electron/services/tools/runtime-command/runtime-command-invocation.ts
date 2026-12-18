// SPDX-License-Identifier: MPL-2.0
import {
  SHELL_COMMAND_HOST_SHELL,
  type ShellCommandInput,
} from '@shared/commands/shellCommandContract'
import type {
  RuntimeCommandEffectiveSandboxProfile,
  RuntimeCommandRequestedSandboxProfile,
  RuntimeCommandShell,
} from '@shared/commands/runtimeCommandInvocation'
import { RUNTIME_COMMAND_MAX_ARG_UTF16_UNITS } from './runtime-command-line-budget'

export const RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION = 1 as const

export type RuntimeCommandShellRequest = RuntimeCommandShell | 'auto'

/**
 * `run_command` deliberately exposes only the unified ShellCommand lifecycle
 * fields to models; shell, argv, sandbox, and environment authority stay Host-owned.
 * On native Windows Chat turns, the Host, rather than the model, chooses
 * the command-language transport. The model contract and launcher share the
 * same PowerShell transport constant so advertised syntax cannot drift from
 * the actual shell family.
 */
export const HOST_MANAGED_NATIVE_AGENT_COMMAND_SHELL = SHELL_COMMAND_HOST_SHELL

export interface RuntimeCommandInvocationInput {
  command?: unknown
  argv?: unknown
  shell?: unknown
  cwd?: unknown
  workdir?: unknown
  sandboxProfile?: unknown
  environmentRefs?: unknown
}

export interface RuntimeCommandInvocation {
  schemaVersion: typeof RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION
  shell: RuntimeCommandShell
  /** Explicit stable unified-exec shell path/name after known-shell detection. */
  shellProgram?: string
  commandText?: string
  loginShell?: boolean
  argv: readonly string[]
  cwd?: string
  requestedSandboxProfile: RuntimeCommandRequestedSandboxProfile
  environmentRefs: readonly string[]
}

export type RuntimeCommandInvocationRejectionCode =
  | 'runtime_command_invocation_missing'
  | 'runtime_command_invocation_ambiguous'
  | 'runtime_command_invocation_command_invalid'
  | 'runtime_command_invocation_argv_invalid'
  | 'runtime_command_invocation_shell_invalid'
  | 'runtime_command_invocation_shell_required'
  | 'runtime_command_invocation_cwd_invalid'
  | 'runtime_command_invocation_profile_invalid'
  | 'runtime_command_invocation_environment_ref_invalid'

export type RuntimeCommandInvocationNormalization =
  | { status: 'normalized'; invocation: RuntimeCommandInvocation }
  | {
      status: 'rejected'
      reasonCode: RuntimeCommandInvocationRejectionCode
      message: string
    }

const MAX_ARG_CHARS = RUNTIME_COMMAND_MAX_ARG_UTF16_UNITS
const MAX_ENVIRONMENT_REF_COUNT = 32
const MAX_ENVIRONMENT_REF_CHARS = 128
const ENVIRONMENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Normalizes model-visible Command arguments without resolving executables,
 * paths, environment values, or Sandbox authority. Those remain Host-owned
 * decisions performed at the execution boundary.
 */
export function normalizeRuntimeCommandInvocation(
  input: RuntimeCommandInvocationInput,
): RuntimeCommandInvocationNormalization {
  const command = normalizeOptionalCommand(input.command)
  if (command.status === 'rejected') return command

  const argv = normalizeOptionalArgv(input.argv)
  if (argv.status === 'rejected') return argv

  if (!command.value && !argv.value) {
    return reject(
      'runtime_command_invocation_missing',
      'Command execution requires either command text or a structured argv array.',
    )
  }
  if (command.value && argv.value) {
    return reject(
      'runtime_command_invocation_ambiguous',
      'Command text and structured argv are mutually exclusive.',
    )
  }

  const shellRequest = normalizeShellRequest(input.shell)
  if (!shellRequest) {
    return reject(
      'runtime_command_invocation_shell_invalid',
      'Command shell must be auto, direct, powershell, cmd, or git-bash.',
    )
  }
  if (argv.value && shellRequest !== 'auto' && shellRequest !== 'direct') {
    return reject(
      'runtime_command_invocation_ambiguous',
      'Structured argv can only use the direct Command transport.',
    )
  }

  const parsedCommand = command.value
    ? parseDirectCommandText(command.value)
    : null
  const shell = resolveShell({
    shellRequest,
    hasArgv: Boolean(argv.value),
    directCommandParsed: parsedCommand?.status === 'parsed',
  })
  if (!shell) {
    return reject(
      'runtime_command_invocation_shell_required',
      'Command text contains shell syntax; select powershell, cmd, or git-bash explicitly.',
    )
  }

  let normalizedArgv: readonly string[]
  let commandText: string | undefined
  if (argv.value) {
    normalizedArgv = argv.value
  } else if (shell === 'direct') {
    if (!parsedCommand || parsedCommand.status !== 'parsed') {
      return reject(
        'runtime_command_invocation_shell_required',
        'Direct Command text must be parseable without shell syntax.',
      )
    }
    normalizedArgv = parsedCommand.argv
  } else {
    commandText = command.value
    normalizedArgv = []
  }

  if (input.cwd !== undefined && input.workdir !== undefined) {
    return reject(
      'runtime_command_invocation_ambiguous',
      'Command cwd and workdir aliases are mutually exclusive.',
    )
  }
  const cwd = normalizeOptionalCwd(input.cwd ?? input.workdir)
  if (cwd.status === 'rejected') return cwd

  const requestedSandboxProfile = normalizeRequestedSandboxProfile(input.sandboxProfile)
  if (!requestedSandboxProfile) {
    return reject(
      'runtime_command_invocation_profile_invalid',
      'Command sandboxProfile must be host-resolved, read-only, workspace-write, or full-access.',
    )
  }

  const environmentRefs = normalizeEnvironmentRefs(input.environmentRefs)
  if (environmentRefs.status === 'rejected') return environmentRefs

  return {
    status: 'normalized',
    invocation: {
      schemaVersion: RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION,
      shell,
      ...(commandText ? { commandText } : {}),
      argv: normalizedArgv,
      ...(cwd.value ? { cwd: cwd.value } : {}),
      requestedSandboxProfile,
      environmentRefs: environmentRefs.value,
    },
  }
}

/**
 * Normalize only the public `run_command` fields using the Host-owned Windows
 * shell transport. This is intentionally narrower than the legacy internal
 * normalizer: model input cannot choose argv, shell, sandbox profile, cwd
 * aliases, or environment references through this helper.
 */
export function normalizeHostManagedNativeAgentRunCommandInvocation(
  input: Pick<ShellCommandInput, 'command' | 'workdir' | 'shell' | 'login'>,
  hostOptions: Readonly<{
    sandboxProfile?: RuntimeCommandRequestedSandboxProfile
  }> = {},
): RuntimeCommandInvocationNormalization {
  const selectedShell = resolveHostManagedShell(input.shell)
  return {
    status: 'normalized',
    invocation: {
      schemaVersion: RUNTIME_COMMAND_INVOCATION_SCHEMA_VERSION,
      shell: selectedShell.shell,
      ...(selectedShell.program ? { shellProgram: selectedShell.program } : {}),
      commandText: input.command,
      ...(input.login === undefined ? {} : { loginShell: input.login }),
      argv: Object.freeze([]),
      ...(input.workdir === undefined ? {} : { cwd: input.workdir }),
      requestedSandboxProfile: hostOptions.sandboxProfile ?? 'host-resolved',
      environmentRefs: Object.freeze([]),
    },
  }
}

function resolveHostManagedShell(value: string | undefined): Readonly<{
  shell: RuntimeCommandShell
  program?: string
}> {
  if (!value) return process.platform === 'win32'
    ? Object.freeze({ shell: HOST_MANAGED_NATIVE_AGENT_COMMAND_SHELL })
    : Object.freeze({ shell: 'git-bash', program: '/bin/bash' })
  const basename = value.replace(/^.*[\\/]/u, '').replace(/\.[^.]*$/u, '').toLowerCase()
  if (basename === 'powershell' || basename === 'pwsh') {
    return Object.freeze({ shell: 'powershell', program: value })
  }
  if (basename === 'cmd') return Object.freeze({ shell: 'cmd', program: value })
  if (basename === 'bash' || basename === 'zsh' || basename === 'sh') {
    return Object.freeze({ shell: 'git-bash', program: value })
  }
  // Stable get_shell_by_model_provided_path falls back to the Windows default
  // shell when the requested program is not a recognized shell family.
  return process.platform === 'win32' ? Object.freeze({ shell: 'cmd' }) : Object.freeze({ shell: 'git-bash', program: '/bin/bash' })
}

/**
 * Materialize a Host-selected profile without consulting the removed HBS
 * filesystem authority model. `host-resolved` stays fail-closed at read-only until the
 * Codex permission orchestrator supplies an explicit profile.
 */
export function materializeRuntimeCommandEffectiveSandboxProfile(
  requestedProfile: RuntimeCommandRequestedSandboxProfile,
): RuntimeCommandEffectiveSandboxProfile {
  return requestedProfile === 'host-resolved' ? 'read-only' : requestedProfile
}

export function buildRuntimeCommandInvocationDisplayCommand(
  invocation: RuntimeCommandInvocation,
): string {
  if (invocation.commandText !== undefined) return invocation.commandText
  return invocation.argv.map(quoteDisplayArg).join(' ')
}

function normalizeOptionalCommand(value: unknown):
  | { status: 'accepted'; value?: string }
  | Extract<RuntimeCommandInvocationNormalization, { status: 'rejected' }> {
  if (value === undefined || value === null) return { status: 'accepted' }
  if (typeof value !== 'string') {
    return reject('runtime_command_invocation_command_invalid', 'Command text must be a string.')
  }
  const command = value.trim()
  if (!command || command.includes('\0')) {
    return reject(
      'runtime_command_invocation_command_invalid',
      'Command text must be non-empty, bounded, and contain no NUL characters.',
    )
  }
  return { status: 'accepted', value: command }
}

function normalizeOptionalArgv(value: unknown):
  | { status: 'accepted'; value?: readonly string[] }
  | Extract<RuntimeCommandInvocationNormalization, { status: 'rejected' }> {
  if (value === undefined || value === null) return { status: 'accepted' }
  if (!Array.isArray(value) || value.length === 0) {
    return reject(
      'runtime_command_invocation_argv_invalid',
      'Command argv must contain at least one string entry.',
    )
  }
  const argv: string[] = []
  for (const entry of value) {
    if (
      typeof entry !== 'string'
      || entry.length > MAX_ARG_CHARS
      || entry.includes('\0')
      || entry.includes('\r')
      || entry.includes('\n')
    ) {
      return reject(
        'runtime_command_invocation_argv_invalid',
        'Every Command argv entry must be a bounded single-line string without NUL characters.',
      )
    }
    argv.push(entry)
  }
  if (!argv[0]?.trim()) {
    return reject('runtime_command_invocation_argv_invalid', 'Command argv requires a non-empty executable name.')
  }
  return { status: 'accepted', value: Object.freeze(argv) }
}

function normalizeOptionalCwd(value: unknown):
  | { status: 'accepted'; value?: string }
  | Extract<RuntimeCommandInvocationNormalization, { status: 'rejected' }> {
  if (value === undefined || value === null) return { status: 'accepted' }
  if (typeof value !== 'string') {
    return reject('runtime_command_invocation_cwd_invalid', 'Command cwd must be a string path.')
  }
  const cwd = value.trim()
  if (!cwd || /[\0\r\n]/.test(cwd)) {
    return reject(
      'runtime_command_invocation_cwd_invalid',
      'Command cwd must be a non-empty bounded single-line path.',
    )
  }
  return { status: 'accepted', value: cwd }
}

function normalizeEnvironmentRefs(value: unknown):
  | { status: 'accepted'; value: readonly string[] }
  | Extract<RuntimeCommandInvocationNormalization, { status: 'rejected' }> {
  if (value === undefined || value === null) {
    return { status: 'accepted', value: Object.freeze([]) }
  }
  if (!Array.isArray(value) || value.length > MAX_ENVIRONMENT_REF_COUNT) {
    return reject(
      'runtime_command_invocation_environment_ref_invalid',
      `Command environmentRefs must contain at most ${MAX_ENVIRONMENT_REF_COUNT} Host environment names.`,
    )
  }
  const refs: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (
      typeof entry !== 'string'
      || entry.length === 0
      || entry.length > MAX_ENVIRONMENT_REF_CHARS
      || !ENVIRONMENT_NAME_RE.test(entry)
    ) {
      return reject(
        'runtime_command_invocation_environment_ref_invalid',
        'Command environmentRefs may contain Host environment variable names only, never values.',
      )
    }
    const key = entry.toUpperCase()
    if (!seen.has(key)) {
      seen.add(key)
      refs.push(entry)
    }
  }
  return { status: 'accepted', value: Object.freeze(refs) }
}

function normalizeShellRequest(value: unknown): RuntimeCommandShellRequest | null {
  if (value === undefined || value === null || value === '') return 'auto'
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (
    normalized === 'auto'
    || normalized === 'direct'
    || normalized === 'powershell'
    || normalized === 'cmd'
    || normalized === 'git-bash'
  ) {
    return normalized
  }
  return null
}

function normalizeRequestedSandboxProfile(value: unknown): RuntimeCommandRequestedSandboxProfile | null {
  if (value === undefined || value === null || value === '') return 'host-resolved'
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (
    normalized === 'host-resolved'
    || normalized === 'read-only'
    || normalized === 'workspace-write'
    || normalized === 'full-access'
  ) {
    return normalized
  }
  return null
}

function resolveShell(input: {
  shellRequest: RuntimeCommandShellRequest
  hasArgv: boolean
  directCommandParsed: boolean
}): RuntimeCommandShell | null {
  if (input.hasArgv) return 'direct'
  if (input.shellRequest !== 'auto') {
    return input.shellRequest === 'direct' && !input.directCommandParsed
      ? null
      : input.shellRequest
  }
  return input.directCommandParsed ? 'direct' : null
}

function parseDirectCommandText(command: string):
  | { status: 'parsed'; argv: readonly string[] }
  | { status: 'shell-required' } {
  const argv: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (
      char === '\r'
      || char === '\n'
      || char === '|'
      || char === '&'
      || char === ';'
      || char === '<'
      || char === '>'
      || char === '`'
      || (char === '$' && (command[index + 1] === '(' || command[index + 1] === '{'))
    ) {
      return { status: 'shell-required' }
    }
    if (/\s/.test(char)) {
      if (current) {
        argv.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (quote) return { status: 'shell-required' }
  if (current) argv.push(current)
  return argv.length > 0
    ? { status: 'parsed', argv: Object.freeze(argv) }
    : { status: 'shell-required' }
}

function quoteDisplayArg(value: string): string {
  return value === '' || /\s|["']/.test(value)
    ? JSON.stringify(value)
    : value
}

function reject(
  reasonCode: RuntimeCommandInvocationRejectionCode,
  message: string,
): Extract<RuntimeCommandInvocationNormalization, { status: 'rejected' }> {
  return { status: 'rejected', reasonCode, message }
}
