// SPDX-License-Identifier: MPL-2.0
import { RUNTIME_COMMAND_MAX_TIMEOUT_MS } from './runtimeCommandLimits'
import {
  createShellCommandJsonSchema,
  normalizeShellCommandInput,
  WINDOWS_COMMAND_SHELL_GUIDANCE,
  type ShellCommandInput,
} from './shellCommandContract'

export const UNIFIED_EXEC_DEFAULT_YIELD_TIME_MS = 10_000
export const UNIFIED_EXEC_MIN_WINDOWS_YIELD_TIME_MS = 250
export const UNIFIED_EXEC_MAX_YIELD_TIME_MS = RUNTIME_COMMAND_MAX_TIMEOUT_MS
export const UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS = 10_000
export const UNIFIED_EXEC_MAX_OUTPUT_TOKENS = Number.MAX_SAFE_INTEGER
export const WRITE_STDIN_DEFAULT_WRITE_YIELD_TIME_MS = 250
export const WRITE_STDIN_DEFAULT_POLL_YIELD_TIME_MS = 5_000
export const WRITE_STDIN_MAX_POLL_YIELD_TIME_MS = RUNTIME_COMMAND_MAX_TIMEOUT_MS

export type ExecCommandInputNormalization =
  | { status: 'normalized'; input: ShellCommandInput }
  | { status: 'rejected'; reasonCode: string; message: string }

export interface WriteStdinInput {
  session_id: number
  chars: string
  'yield-time_ms': number
  max_output_tokens: number
  output_offset?: number
  output_limit?: number
  terminate?: boolean
}

export type WriteStdinInputNormalization =
  | { status: 'normalized'; input: WriteStdinInput }
  | { status: 'rejected'; reasonCode: string; message: string }

const EXEC_COMMAND_KEYS = new Set([
  'cmd',
  'shell',
  'login',
  'workdir',
  'yield_time_ms',
  'max_output_tokens',
  'tty',
  'sandbox_permissions',
  'additional_permissions',
  'justification',
  'prefix_rule',
  'environment_id',
  'lifetime',
])

const STABLE_YIELD_TIME_KEY = ['yield', 'time_ms'].join('-')
EXEC_COMMAND_KEYS.add(STABLE_YIELD_TIME_KEY)

export const EXEC_COMMAND_MODEL_DESCRIPTION = [
  'Run a command in the Host-selected shell (pass raw script body in cmd without powershell/pwsh/cmd/bash -c wrappers; prefer workdir over cd). Inspect status and exit_code; continue a running or paged session_id with control_command rather than rerunning cmd.',
  WINDOWS_COMMAND_SHELL_GUIDANCE,
  'PowerShell uses -NoProfile -Command when login is false and -Command when login is true. Prefer login:false. Use backtick escapes and literal single quotes.',
  `yield_time_ms sets initial wait before backgrounding (default ${UNIFIED_EXEC_DEFAULT_YIELD_TIME_MS} ms; omit or pass 10000–30000+ ms for builds/tests to finish in one step). Settled oversized output shows head + tail with read_output for middle pages. Permission profile decides whether the resolved workdir is accessible; sandbox_permissions/justification/prefix_rule request review and do not grant authority. For Git, set workdir to repo root; never set safe.directory=*. Details: hongbaoshu://help/tool-guides/commands.md.`,
].join('\n')

export const WRITE_STDIN_MODEL_DESCRIPTION = [
  `Poll output, send stdin chars, or stop an execution using the session_id returned by exec_command. Empty chars polls output (default ${WRITE_STDIN_DEFAULT_POLL_YIELD_TIME_MS} ms; pass 10000–30000+ ms on long builds/tests); non-empty chars writes stdin (default ${WRITE_STDIN_DEFAULT_WRITE_YIELD_TIME_MS} ms).`,
  'Set terminate:true alone to stop only this command. Pass the fields from read_output (output_offset + optional output_limit, with empty chars) to read omitted/saved log bytes without advancing the live cursor.',
].join('\n')

const WRITE_STDIN_KEYS = new Set([
  'session_id',
  'chars',
  'yield_time_ms',
  'max_output_tokens',
  'output_offset',
  'output_limit',
  'terminate',
])
WRITE_STDIN_KEYS.add(STABLE_YIELD_TIME_KEY)

export function normalizeExecCommandInput(value: unknown): ExecCommandInputNormalization {
  if (!isRecord(value)) return rejected('exec_command_input_invalid', 'exec_command input must be an object.')
  const unexpectedKeys = Object.keys(value).filter((key) => value[key] !== undefined && !EXEC_COMMAND_KEYS.has(key))
  if (unexpectedKeys.length > 0) {
    return rejected('exec_command_additional_properties_rejected', `exec_command contains unsupported fields: ${unexpectedKeys.join(', ')}.`)
  }
  if (typeof value.cmd !== 'string') {
    return rejected('exec_command_cmd_invalid', 'exec_command cmd must be a string.')
  }
  // Product addresses are read-only app resources, never shell filesystem paths (desktop plan §4.1).
  if (/(?:^|[\s"'=])hongbaoshu:\/\//iu.test(value.cmd) || typeof value.workdir === 'string' && /^hongbaoshu:\/\//iu.test(value.workdir)) {
    return rejected('exec_command_app_resource_read_only', 'hongbaoshu:// locations are read-only. Use the read, glob or grep tools for application resources.')
  }
  if (value.tty != null && typeof value.tty !== 'boolean') {
    return rejected('exec_command_tty_invalid', 'exec_command tty must be a boolean.')
  }
  const yieldTime = boundedInteger(
    value[STABLE_YIELD_TIME_KEY] ?? value.yield_time_ms,
    UNIFIED_EXEC_DEFAULT_YIELD_TIME_MS,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  if (yieldTime === null) {
    return rejected('exec_command_yield_time_invalid', 'exec_command yield-time_ms must be a nonnegative integer.')
  }
  const clampedYieldTime = Math.min(
    UNIFIED_EXEC_MAX_YIELD_TIME_MS,
    Math.max(UNIFIED_EXEC_MIN_WINDOWS_YIELD_TIME_MS, yieldTime),
  )
  const maxOutputTokens = boundedInteger(
    value.max_output_tokens,
    UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS,
    0,
    UNIFIED_EXEC_MAX_OUTPUT_TOKENS,
  )
  if (maxOutputTokens === null) {
    return rejected('exec_command_max_output_tokens_invalid', 'exec_command max_output_tokens must be a nonnegative integer.')
  }
  let environmentId: string | undefined
  if (value.environment_id != null) {
    if (typeof value.environment_id !== 'string' || !value.environment_id.trim()) {
      return rejected('exec_command_environment_id_invalid', 'exec_command environment_id must be a non-empty string.')
    }
    environmentId = value.environment_id.trim()
  }
  let lifetime: 'task' | 'session_service' | undefined
  if (value.lifetime != null) {
    if (value.lifetime !== 'task' && value.lifetime !== 'session_service') {
      return rejected('exec_command_lifetime_invalid', 'exec_command lifetime must be "task" or "session_service".')
    }
    lifetime = value.lifetime
  }
  const normalized = normalizeShellCommandInput({
    command: value.cmd,
    ...(value.shell != null ? { shell: value.shell } : {}),
    ...(value.login != null ? { login: value.login } : {}),
    ...(value.workdir != null ? { workdir: value.workdir } : {}),
    timeout: clampedYieldTime,
    ...(value.sandbox_permissions != null ? { sandbox_permissions: value.sandbox_permissions } : {}),
    ...(value.additional_permissions != null ? { additional_permissions: value.additional_permissions } : {}),
    ...(value.justification != null ? { justification: value.justification } : {}),
    ...(value.prefix_rule != null ? { prefix_rule: value.prefix_rule } : {}),
    unified_exec: {
      tty: value.tty === true,
      yieldTimeMs: clampedYieldTime,
      maxOutputTokens,
      ...(environmentId ? { environmentId } : {}),
      ...(lifetime ? { lifetime } : {}),
    },
  })
  return normalized.status === 'normalized'
    ? normalized
    : rejected(normalized.reasonCode, normalized.message)
}

export function normalizeWriteStdinInput(value: unknown): WriteStdinInputNormalization {
  if (!isRecord(value)) return rejected('write_stdin_input_invalid', 'control_command input must be an object.')
  if (Object.keys(value).some((key) => value[key] !== undefined && !WRITE_STDIN_KEYS.has(key))) {
    return rejected('write_stdin_additional_properties_rejected', 'control_command contains an unsupported field.')
  }
  if (!Number.isSafeInteger(value.session_id) || Number(value.session_id) <= 0) {
    return rejected('write_stdin_session_id_invalid', 'control_command session_id must be a positive integer.')
  }
  if (value.chars != null && typeof value.chars !== 'string') {
    return rejected('write_stdin_chars_invalid', 'control_command chars must be a string.')
  }
  const chars = typeof value.chars === 'string' ? value.chars : ''
  if (value.terminate != null && typeof value.terminate !== 'boolean'
    || value.terminate === true && (chars || value.output_offset != null || value.output_limit != null)) {
    return rejected('write_stdin_terminate_invalid', 'terminate must be a boolean and cannot be combined with stdin or log windows.')
  }
  const outputOffset = value.output_offset == null ? undefined : boundedInteger(value.output_offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const outputLimit = value.output_limit == null ? undefined : boundedInteger(value.output_limit, 1, 1, Number.MAX_SAFE_INTEGER)
  if (outputOffset === null || outputLimit === null || outputLimit !== undefined && outputOffset === undefined || outputOffset !== undefined && chars) {
    return rejected('write_stdin_output_range_invalid', 'Log reads require a nonnegative output_offset, a positive optional output_limit, and no stdin chars.')
  }
  const yieldTime = boundedInteger(
    value[STABLE_YIELD_TIME_KEY] ?? value.yield_time_ms,
    outputOffset !== undefined ? 0 : chars ? WRITE_STDIN_DEFAULT_WRITE_YIELD_TIME_MS : WRITE_STDIN_DEFAULT_POLL_YIELD_TIME_MS,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  if (yieldTime === null) {
    return rejected('write_stdin_yield_time_invalid', 'control_command yield-time_ms must be a nonnegative integer.')
  }
  const clampedYieldTime = Math.min(
    chars ? UNIFIED_EXEC_MAX_YIELD_TIME_MS : WRITE_STDIN_MAX_POLL_YIELD_TIME_MS,
    yieldTime,
  )
  const maxOutputTokens = boundedInteger(
    value.max_output_tokens,
    UNIFIED_EXEC_DEFAULT_MAX_OUTPUT_TOKENS,
    0,
    UNIFIED_EXEC_MAX_OUTPUT_TOKENS,
  )
  if (maxOutputTokens === null) {
    return rejected('write_stdin_max_output_tokens_invalid', 'control_command max_output_tokens must be a nonnegative integer.')
  }
  return {
    status: 'normalized',
    input: {
      session_id: Number(value.session_id),
      chars,
      ...(value.terminate === true ? { terminate: true } : {}),
      'yield-time_ms': clampedYieldTime,
      max_output_tokens: maxOutputTokens,
      ...(outputOffset === undefined ? {} : { output_offset: outputOffset }),
      ...(outputLimit === undefined ? {} : { output_limit: outputLimit }),
    },
  }
}

export function createExecCommandJsonSchema(options?: Readonly<{
  includeLifetime?: boolean
  includeApprovalFields?: boolean
}>): Record<string, unknown> {
  const shellSchema = createShellCommandJsonSchema() as Readonly<{
    properties: Readonly<Record<string, unknown>>
  }>
  return {
    type: 'object',
    properties: {
      cmd: { type: 'string', description: 'Shell command to execute.' },
      shell: shellSchema.properties.shell,
      login: shellSchema.properties.login,
      workdir: shellSchema.properties.workdir,
      ...(options?.includeApprovalFields === false ? {} : { prefix_rule: shellSchema.properties.prefix_rule }),
      yield_time_ms: { type: 'integer', description: `Wait in milliseconds before returning a running session_id (defaults to ${UNIFIED_EXEC_DEFAULT_YIELD_TIME_MS}; omit or set 10000–30000+ for builds/tests to finish without polling; not the execution timeout).` },
      max_output_tokens: { type: 'integer', description: 'Approximate output budget for the first page. Set 0 for metadata only.' },
      tty: { type: 'boolean' },
      ...(options?.includeApprovalFields === false ? {} : {
        sandbox_permissions: shellSchema.properties.sandbox_permissions,
        justification: shellSchema.properties.justification,
      }),
      ...(options?.includeLifetime ? {
        lifetime: {
          type: 'string',
          enum: ['task', 'session_service'],
          description: 'Execution lifecycle: "task" (default one-shot) or "session_service" (supervised cross-turn daemon).',
        },
      } : {}),
    },
    required: ['cmd'],
    additionalProperties: false,
  }
}

export function createWriteStdinJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      session_id: { type: 'integer', minimum: 1 },
      chars: { type: 'string' },
      terminate: { type: 'boolean', description: 'Stop this command using its exact session handle; keep logs. Omit chars and output windows. Does not stop the chat or other commands.' },
      yield_time_ms: { type: 'integer', description: `Wait in milliseconds for more output from the existing execution (defaults to ${WRITE_STDIN_DEFAULT_POLL_YIELD_TIME_MS} when polling empty chars, ${WRITE_STDIN_DEFAULT_WRITE_YIELD_TIME_MS} when sending chars; use 10000–30000+ when waiting on long builds/tests).` },
      max_output_tokens: { type: 'integer', description: 'Approximate output budget for this page. Set 0 for metadata only.' },
      output_offset: { type: 'integer', minimum: 0, description: 'Read saved command log at this byte offset without advancing the live cursor or executing input.' },
      output_limit: { type: 'integer', minimum: 1, description: 'Requested raw log byte window. Follow next_offset for the next page.' },
    },
    required: ['session_id'],
    additionalProperties: false,
  }
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number) {
  if (value == null) return fallback
  if (!Number.isSafeInteger(value) || Number(value) < 0) return null
  return Math.max(minimum, Math.min(maximum, Number(value)))
}

function rejected(reasonCode: string, message: string) {
  return { status: 'rejected' as const, reasonCode, message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
