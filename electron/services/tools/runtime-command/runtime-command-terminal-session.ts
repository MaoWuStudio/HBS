// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_COMMAND_MAX_TERMINAL_DIMENSION = 32_767

export type RuntimeCommandTerminalSession =
  | Readonly<{
      type: 'pipes'
      stdinOpen: boolean
    }>
  | Readonly<{
      type: 'conpty'
      columns: number
      rows: number
    }>
  | Readonly<{
      type: 'posix-pty'
      columns: number
      rows: number
    }>

export const DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION: RuntimeCommandTerminalSession = Object.freeze({
  type: 'pipes',
  stdinOpen: false,
})

/**
 * Canonicalizes the Host-owned terminal selection. This value is never decoded
 * from Provider tool arguments; omitted Host input always means closed pipes.
 */
export function normalizeRuntimeCommandTerminalSession(
  value: unknown = DEFAULT_RUNTIME_COMMAND_TERMINAL_SESSION,
): RuntimeCommandTerminalSession {
  if (!isRecord(value)) throw new Error('runtime_command_terminal_session_invalid')
  if (value.type === 'pipes') {
    if (!hasExactKeys(value, ['type', 'stdinOpen']) || typeof value.stdinOpen !== 'boolean') {
      throw new Error('runtime_command_terminal_session_invalid')
    }
    return Object.freeze({
      type: 'pipes',
      stdinOpen: value.stdinOpen,
    })
  }
  if (value.type === 'conpty' || value.type === 'posix-pty') {
    if (
      !hasExactKeys(value, ['type', 'columns', 'rows'])
      || !isTerminalDimension(value.columns)
      || !isTerminalDimension(value.rows)
    ) throw new Error('runtime_command_terminal_session_invalid')
    return Object.freeze({
      type: value.type,
      columns: value.columns,
      rows: value.rows,
    })
  }
  throw new Error('runtime_command_terminal_session_invalid')
}

export function sameRuntimeCommandTerminalSession(
  left: Readonly<RuntimeCommandTerminalSession>,
  right: Readonly<RuntimeCommandTerminalSession>,
): boolean {
  return left.type === 'pipes'
    ? right.type === 'pipes' && left.stdinOpen === right.stdinOpen
    : right.type === left.type && left.columns === right.columns && left.rows === right.rows
}

export function runtimeCommandTerminalSessionStdinOpen(
  value: Readonly<RuntimeCommandTerminalSession>,
): boolean {
  return value.type !== 'pipes' || value.stdinOpen
}

function isTerminalDimension(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && Number(value) > 0
    && Number(value) <= RUNTIME_COMMAND_MAX_TERMINAL_DIMENSION
}

function hasExactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
