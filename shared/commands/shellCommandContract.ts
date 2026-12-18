// SPDX-License-Identifier: MPL-2.0


export const SHELL_COMMAND_DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
export const SHELL_COMMAND_HOST_SHELL = 'powershell' as const

export type ShellCommandPowerShellExecutable = 'pwsh' | 'powershell'

/** Main-authored shell identity. This is descriptive only and grants no authority. */
export interface ShellCommandHostTransportProfile {
  executable: ShellCommandPowerShellExecutable | 'bash'
}

function shellCommandPowerShellEditionGuidance(
  profile?: ShellCommandHostTransportProfile,
): string {
  if (profile?.executable === 'pwsh') {
    return 'The Host selected PowerShell 7+ (pwsh.exe) for this request. PowerShell 7 pipeline chain operators && and || are available.'
  }
  if (profile?.executable === 'powershell') {
    return 'The Host selected Windows PowerShell 5.1 (powershell.exe) for this request. Windows PowerShell 5.1 does not support && or ||; use A; if ($?) { B } when B depends on A succeeding.'
  }
  return 'On Windows, the Host selects PowerShell 7+ (pwsh.exe) when available, otherwise Windows PowerShell 5.1 (powershell.exe). Use Windows PowerShell 5.1-compatible syntax unless the request identifies pwsh.exe; use A; if ($?) { B } rather than && when B depends on A succeeding.'
}

export function createShellCommandHostTransportGuidance(
  profile?: ShellCommandHostTransportProfile,
  options?: Readonly<{ commandFieldName?: 'command' | 'cmd' }>,
): string {
  const commandFieldName = options?.commandFieldName ?? 'command'
  if (profile?.executable === 'bash') return [
    `The Host selected Bash. The ${commandFieldName} field is a shell script body; the Host supplies -c or -lc according to login.`,
    'Pass commands directly without an extra bash -c wrapper. Use POSIX paths and LF line endings.',
    'Use workdir to select the working directory.',
  ].join(' ')
  return [
    shellCommandPowerShellEditionGuidance(profile),
    `The ${commandFieldName} field is the selected shell script body. PowerShell uses -NoProfile -Command when login is false and -Command when login is true.`,
    'Do not wrap ordinary commands in powershell -Command, powershell.exe -Command, pwsh -Command, cmd /c, or bash -c; pass the script body directly.',
    'PowerShell uses the backtick as its escape character, not backslash. Use single quotes for literal strings and double quotes only when interpolation is intended.',
    'Prefer the workdir field over Set-Location or cd.',
  ].join(' ')
}

export function createShellCommandModelDescription(
  profile?: ShellCommandHostTransportProfile,
): string {
  return [
    profile?.executable === 'bash' ? 'Runs a Bash command and returns its output.' : 'Runs a PowerShell command on Windows and returns its output.',
    createShellCommandHostTransportGuidance(profile),
    ...(profile?.executable === 'bash' ? ['Example command: git status --short'] : [
      'Examples of valid command values:',
      '- Show hidden entries: Get-ChildItem -Force',
      '- Find Python processes: Get-Process | Where-Object { $_.ProcessName -like \'*python*\' }',
      '- Run an inline Python script with literal multiline input:',
      "@'\nprint(\"Hello, world!\")\n'@ | python -",
    ]),
    'Filesystem, process, and network authority come from the Host-selected SandboxPolicy; tool arguments cannot expand that authority.',
    'The active Location is the default working directory. Relative workdir values resolve from that Location. The active PermissionProfile decides whether the resolved workdir is accessible.',
    'The Host treats the complete command string as one opaque command resource and binds the complete normalized lifecycle input; command-argument paths do not create external_directory authority or expand SandboxPolicy authority.',
    `Timeout values are positive integer milliseconds (default: ${SHELL_COMMAND_DEFAULT_TIMEOUT_MS}); the Host hard safety deadline remains separate and cannot be supplied by tool arguments.`,
    'description is a short non-authoritative display label. run_in_background requests immediate background ownership without expanding authority; task_output observes the same native execution without rerunning it.',
    'Set sandbox_permissions to require_escalated only when this exact command must run once without the active Sandbox. You may include a user-facing justification. The Host will ask the user; this request is not authority and may be rejected.',
  ].join('\n')
}

export function createShellCommandCommandDescription(
  profile?: ShellCommandHostTransportProfile,
): string {
  if (profile?.executable === 'bash') return 'Bash script body. Pass commands directly; use workdir for the working directory, POSIX paths and LF line endings.'
  const selectedShell = profile?.executable === 'pwsh'
    ? 'PowerShell 7+ (pwsh.exe)'
    : profile?.executable === 'powershell'
      ? 'Windows PowerShell 5.1 (powershell.exe)'
      : 'the Host-selected PowerShell executable'
  return `PowerShell script body to execute in ${selectedShell}. The Host supplies -NoProfile -Command for a non-login PowerShell; do not prefix the value with powershell, pwsh, cmd /c, or bash -c. Use workdir instead of changing directories in the script.`
}

export const SHELL_COMMAND_HOST_TRANSPORT_GUIDANCE = createShellCommandHostTransportGuidance()
export const SHELL_COMMAND_MODEL_DESCRIPTION = createShellCommandModelDescription()
export const SHELL_COMMAND_COMMAND_DESCRIPTION = createShellCommandCommandDescription()

/** Unified Provider-neutral shell lifecycle contract. Host authority stays outside its fields. */
export interface ShellCommandInput {
  command: string
  shell?: string
  login?: boolean
  workdir?: string
  timeout?: number
  description?: string
  run_in_background?: boolean
  sandbox_permissions?:
    | 'use_default'
    | 'require_escalated'
  justification?: string
  /** Proposed stable exec-policy prefix; it is a request, never authority by itself. */
  prefix_rule?: readonly string[]
  /** Main-bound unified-exec transport behavior; never filesystem/network authority. */
  unified_exec?: Readonly<{
    tty: boolean
    yieldTimeMs: number
    maxOutputTokens: number
    environmentId?: string
    lifetime?: 'task' | 'session_service'
  }>
}

export type ShellCommandInputNormalization =
  | { status: 'normalized'; input: ShellCommandInput }
  | { status: 'rejected'; reasonCode: string; message: string }

const HOST_ENVIRONMENT_AUTHORITY_KEYS = [
  'shellEnvironmentPolicy',
  'environment',
  'env',
  'environmentRefs',
  'environment_refs',
] as const

const HOST_SANDBOX_AUTHORITY_KEYS = [
  'dangerouslyDisableSandbox',
  'sandbox',
  'sandboxProfile',
  'sandbox_profile',
  'requestedSandboxProfile',
  'effectiveSandboxProfile',
  'sandboxMode',
  'sandboxPolicy',
] as const

// These legacy/internal names stay denylisted so untrusted model or Renderer
// payloads cannot smuggle Host-owned execution controls back into the command.
const HOST_EXECUTION_CONTROL_KEYS = [
  'authorization',
  'permissionReply',
  'commandApprovalAuthority',
  'commandApprovalLimits',
  'commandFullAccessAuthority',
  'fullAccessAuthority',
  'providerDataAccess',
  'executionContext',
  'hostExecutionContext',
  'hostNativeToolExecutionContext',
  'hostWorkspacePath',
  'capabilityId',
] as const

export function normalizeShellCommandInput(value: unknown): ShellCommandInputNormalization {
  if (!isRecord(value)) return rejected('run_command_input_invalid', 'Command input must be an object.')
  if (hasAnyOwnProperty(value, HOST_ENVIRONMENT_AUTHORITY_KEYS)) {
    return rejected(
      'run_command_host_environment_authority_rejected',
      'Command environment authority is selected by the Host and cannot be supplied as a tool argument.',
    )
  }
  if (hasAnyOwnProperty(value, HOST_SANDBOX_AUTHORITY_KEYS)) {
    return rejected(
      'run_command_host_sandbox_authority_rejected',
      'Command sandbox authority is selected by the Host and cannot be supplied as a tool argument.',
    )
  }
  if (hasAnyOwnProperty(value, HOST_EXECUTION_CONTROL_KEYS)) {
    return rejected(
      'run_command_host_execution_control_rejected',
      'Command execution controls are selected by the Host and cannot be supplied as tool arguments.',
    )
  }

  if (typeof value.command !== 'string') {
    return rejected('run_command_command_invalid', 'Command must be a string.')
  }
  const command = value.command

  let shell: ShellCommandInput['shell']
  if (value.shell != null) {
    if (typeof value.shell !== 'string' || !value.shell || value.shell.includes('\0')) {
      return rejected('run_command_shell_invalid', 'Command shell must be a non-empty shell path or name.')
    }
    shell = value.shell
  }

  let login: boolean | undefined
  if (value.login != null) {
    if (typeof value.login !== 'boolean') {
      return rejected('run_command_login_invalid', 'Command login must be a boolean.')
    }
    login = value.login
  }

  let workdir: string | undefined
  if (value.workdir !== undefined) {
    if (typeof value.workdir !== 'string') {
      return rejected('run_command_workdir_invalid', 'Command workdir must be a string.')
    }
    workdir = value.workdir
  }

  let timeout: number | undefined
  if (value.timeout != null) {
    if (
      typeof value.timeout !== 'number'
      || !Number.isSafeInteger(value.timeout)
      || value.timeout <= 0
    ) {
      return rejected(
        'run_command_timeout_invalid',
        'Command timeout must be a positive integer number of milliseconds.',
      )
    }
    timeout = value.timeout
  }

  let description: string | undefined
  if (value.description != null) {
    if (typeof value.description !== 'string') {
      return rejected('run_command_description_invalid', 'Command description must be a string.')
    }
    description = value.description.trim().replace(/\s+/gu, ' ')
  }

  let runInBackground: boolean | undefined
  if (value.run_in_background != null) {
    if (typeof value.run_in_background !== 'boolean') {
      return rejected(
        'run_command_run_in_background_invalid',
        'Command run_in_background must be a boolean.',
      )
    }
    runInBackground = value.run_in_background
  }

  let sandboxPermissions: ShellCommandInput['sandbox_permissions']
  if (value.sandbox_permissions != null) {
    if (
      value.sandbox_permissions !== 'use_default'
      && value.sandbox_permissions !== 'require_escalated'
    ) {
      return rejected(
        'run_command_sandbox_permission_request_invalid',
        'Command sandbox_permissions must be use_default or require_escalated.',
      )
    }
    sandboxPermissions = value.sandbox_permissions
  }
  if (value.additional_permissions != null) {
    return rejected('run_command_additional_permissions_retired', 'Additional permission requests have been retired. Use the active permission profile or request approval for this exact command with require_escalated. The command was not started.')
  }

  let justification: string | undefined
  if (value.justification != null) {
    if (typeof value.justification !== 'string') {
      return rejected('run_command_justification_invalid', 'Command justification must be a string.')
    }
    justification = value.justification.trim().replace(/\s+/gu, ' ')
  }
  let prefixRule: readonly string[] | undefined
  if (value.prefix_rule != null) {
    if (Array.isArray(value.prefix_rule)
      && value.prefix_rule.length > 0
      && value.prefix_rule.every((token) => (
        typeof token === 'string' && token && !/[\0\r\n]/u.test(token)
      ))) prefixRule = Object.freeze([...(value.prefix_rule as string[])])
  }
  if (justification !== undefined && sandboxPermissions === undefined) {
    return rejected('run_command_justification_without_escalation_rejected', 'Command justification requires an explicit sandbox_permissions value.')
  }

  let unifiedExec: ShellCommandInput['unified_exec']
  if (value.unified_exec != null) {
    const candidate = value.unified_exec
    if (
      !isRecord(candidate)
      || Object.keys(candidate).some((key) => candidate[key] !== undefined && !['tty', 'yieldTimeMs', 'maxOutputTokens', 'environmentId', 'lifetime'].includes(key))
      || typeof candidate.tty !== 'boolean'
      || !Number.isSafeInteger(candidate.yieldTimeMs)
      || Number(candidate.yieldTimeMs) < 0
      || !Number.isSafeInteger(candidate.maxOutputTokens)
      || Number(candidate.maxOutputTokens) < 0
      || (candidate.environmentId != null
        && (typeof candidate.environmentId !== 'string' || !candidate.environmentId.trim()))
      || (candidate.lifetime != null
        && candidate.lifetime !== 'task'
        && candidate.lifetime !== 'session_service')
    ) {
      return rejected('run_command_unified_exec_invalid', 'Command unified-exec transport binding is invalid.')
    }
    unifiedExec = Object.freeze({
      tty: candidate.tty,
      yieldTimeMs: Number(candidate.yieldTimeMs),
      maxOutputTokens: Number(candidate.maxOutputTokens),
      ...(typeof candidate.environmentId === 'string'
        ? { environmentId: candidate.environmentId.trim() }
        : {}),
      ...(candidate.lifetime === 'task' || candidate.lifetime === 'session_service'
        ? { lifetime: candidate.lifetime }
        : {}),
    })
  }

  return {
    status: 'normalized',
    input: {
      command,
      ...(shell ? { shell } : {}),
      ...(login !== undefined ? { login } : {}),
      ...(workdir !== undefined ? { workdir } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(runInBackground !== undefined ? { run_in_background: runInBackground } : {}),
      ...(sandboxPermissions !== undefined ? { sandbox_permissions: sandboxPermissions } : {}),
      ...(justification !== undefined ? { justification } : {}),
      ...(prefixRule ? { prefix_rule: prefixRule } : {}),
      ...(unifiedExec ? { unified_exec: unifiedExec } : {}),
    },
  }
}

export function createShellCommandJsonSchema(
  profile?: ShellCommandHostTransportProfile,
): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: createShellCommandCommandDescription(profile),
      },
      workdir: {
        type: 'string',
        description: 'Working directory. Defaults to the active Location; relative paths resolve from that Location.',
      },
      timeout: {
        type: 'integer',
        minimum: 1,
        description: `Optional foreground execution deadline in milliseconds. Defaults to ${SHELL_COMMAND_DEFAULT_TIMEOUT_MS}. When background tasks are enabled, reaching it hands the same native execution to background ownership; otherwise it terminates the command. The Host hard safety deadline is separate.`,
      },
      description: {
        type: 'string',
        description: 'Short, non-authoritative display label for the command. Whitespace is normalized to one line.',
      },
      run_in_background: {
        type: 'boolean',
        description: 'Set true to return a task ID immediately while the same native command continues. This never expands sandbox authority.',
      },
      shell: {
        type: 'string',
        description: 'Optional shell path or name. Defaults to the selected Environment shell, then the Host session shell.',
      },
      login: {
        type: 'boolean',
        description: 'Use the shell login/profile startup path. Omit to follow the selected Environment allowLoginShell setting.',
      },
      sandbox_permissions: {
        type: 'string',
        enum: ['use_default', 'require_escalated'],
        description: 'Untrusted permission request. Use require_escalated to ask for approval of one unsandboxed execution. It does not grant authority by itself.',
      },
      justification: {
        type: 'string',
        description: 'Optional user-facing reason for an explicit sandbox_permissions request.',
      },
      prefix_rule: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional proposed stable exec-policy command prefix. The Host validates that it covers every parsed command segment; it never grants authority by itself.',
      },
    },
    required: ['command'],
    additionalProperties: false,
  }
}

function hasAnyOwnProperty(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(value, key))
}

function rejected(reasonCode: string, message: string): ShellCommandInputNormalization {
  return { status: 'rejected', reasonCode, message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return false
    return Reflect.ownKeys(value).every((key) => {
      if (typeof key !== 'string') return false
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return Boolean(descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value'))
    })
  } catch {
    return false
  }
}
