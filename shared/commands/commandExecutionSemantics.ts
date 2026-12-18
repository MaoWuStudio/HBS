// SPDX-License-Identifier: MPL-2.0
export type CommandExecutionSemanticStatus =
  | 'success'
  | 'failure'
  | 'timeout'
  | 'policy_blocked'
  | 'unavailable'
  | 'no_matches'
  | 'differences_found'
  | 'check_failed'
  | 'unknown'

export type CommandExecutionSemanticReasonCode =
  | 'command_semantics_exit_zero'
  | 'command_semantics_exit_nonzero'
  | 'command_semantics_timeout'
  | 'command_semantics_policy_blocked'
  | 'command_semantics_unavailable'
  | 'command_semantics_no_matches'
  | 'command_semantics_diff_found'
  | 'command_semantics_check_failed'
  | 'command_semantics_unknown'

export interface CommandExecutionSemantics {
  schemaVersion: 1
  semanticStatus: CommandExecutionSemanticStatus
  semanticReasonCode: CommandExecutionSemanticReasonCode
}

export interface CommandExecutionSemanticsInput {
  capabilityName: string
  status?: unknown
  ok?: unknown
  exitCode?: unknown
  reasonCode?: unknown
  normalizedArgv?: unknown
  normalizedCommand?: unknown
  templateId?: unknown
}

export function classifyCommandExecutionSemantics(
  input: CommandExecutionSemanticsInput,
): CommandExecutionSemantics {
  const status = typeof input.status === 'string' ? input.status : undefined
  const reasonCode = typeof input.reasonCode === 'string' ? input.reasonCode : undefined
  const exitCode = typeof input.exitCode === 'number' ? input.exitCode : undefined

  if (status === 'blocked' || status === 'policy_blocked' || reasonCode?.includes('blocked')) {
    return semantics('policy_blocked', 'command_semantics_policy_blocked')
  }
  if (status === 'timeout' || status === 'timed_out' || reasonCode?.includes('timeout')) {
    return semantics('timeout', 'command_semantics_timeout')
  }
  if (status === 'unavailable' || reasonCode?.includes('unavailable')) {
    return semantics('unavailable', 'command_semantics_unavailable')
  }
  if (
    status === 'orphaned_unconfirmed'
    || reasonCode === 'runtime_command_orphaned_unconfirmed'
  ) {
    return semantics('unknown', 'command_semantics_unknown')
  }
  if (input.ok === true || exitCode === 0) {
    return semantics('success', 'command_semantics_exit_zero')
  }

  if ((input.ok === false || typeof exitCode === 'number') && isCheckFailedExit(input)) {
    return semantics('check_failed', 'command_semantics_check_failed')
  }

  if (exitCode === 1) {
    if (isNoMatchExit(input)) {
      return semantics('no_matches', 'command_semantics_no_matches')
    }
    if (isDiffFoundExit(input)) {
      return semantics('differences_found', 'command_semantics_diff_found')
    }
  }

  if (status === 'failed' || input.ok === false || typeof exitCode === 'number') {
    return semantics('failure', 'command_semantics_exit_nonzero')
  }

  return semantics('unknown', 'command_semantics_unknown')
}

function semantics(
  semanticStatus: CommandExecutionSemanticStatus,
  semanticReasonCode: CommandExecutionSemanticReasonCode,
): CommandExecutionSemantics {
  return {
    schemaVersion: 1,
    semanticStatus,
    semanticReasonCode,
  }
}

function isNoMatchExit(input: CommandExecutionSemanticsInput): boolean {
  const argv = normalizedArgv(input.normalizedArgv)
  const family = commandFamily(argv)
  return family === 'grep' || family === 'rg'
}

function isDiffFoundExit(input: CommandExecutionSemanticsInput): boolean {
  const argv = normalizedArgv(input.normalizedArgv)
  const family = commandFamily(argv)
  if (family !== 'git') return false
  const subcommandIndex = gitSubcommandIndex(argv)
  if (subcommandIndex < 0 || argv[subcommandIndex] !== 'diff') return false
  return argv.includes('--quiet') || argv.includes('--exit-code')
}

function isCheckFailedExit(input: CommandExecutionSemanticsInput): boolean {
  if (
    input.templateId === 'verify_git_diff_check'
    || input.templateId === 'verify_typecheck'
    || input.templateId === 'verify_focused_test'
    || input.templateId === 'verify_lint'
  ) {
    return true
  }
  const argv = normalizedArgv(input.normalizedArgv)
  const family = commandFamily(argv)
  if (family !== 'git') return false
  const subcommandIndex = gitSubcommandIndex(argv)
  return subcommandIndex >= 0
    && argv[subcommandIndex] === 'diff'
    && argv.includes('--check')
}

function normalizedArgv(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function commandFamily(argv: readonly string[]): string | null {
  const first = argv[0]
  if (!first) return null
  return basename(first).toLowerCase()
}

function gitSubcommandIndex(argv: readonly string[]): number {
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index]
    if (!value) continue
    if (value === '-c' || value === '-C' || value === '--git-dir' || value === '--work-tree') {
      index += 1
      continue
    }
    if (value.startsWith('-')) continue
    return index
  }
  return -1
}

function basename(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(slash + 1) : normalized
}
