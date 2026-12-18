// SPDX-License-Identifier: MPL-2.0
/**
 * Exact CreateProcessW budget: the terminating NUL occupies the final unit of
 * the documented 32,767 UTF-16-unit command-line ceiling.
 */
export const RUNTIME_COMMAND_MAX_ARG_UTF16_UNITS = 32_766
export const RUNTIME_COMMAND_MAX_WINDOWS_COMMAND_LINE_UTF16_UNITS = 32_766 as const

export function windowsQuotedCommandLineUtf16Units(
  executablePath: string,
  argv: readonly string[],
): number {
  const values = [executablePath, ...argv]
  let total = Math.max(0, values.length - 1)
  for (const value of values) {
    total += windowsQuotedArgumentUtf16Units(value)
    if (total > RUNTIME_COMMAND_MAX_WINDOWS_COMMAND_LINE_UTF16_UNITS) return total
  }
  return total
}

export function isRuntimeCommandWindowsCommandLineWithinBudget(
  executablePath: string,
  argv: readonly string[],
): boolean {
  return executablePath.length <= RUNTIME_COMMAND_MAX_ARG_UTF16_UNITS
    && argv.every((value) => value.length <= RUNTIME_COMMAND_MAX_ARG_UTF16_UNITS)
    && windowsQuotedCommandLineUtf16Units(executablePath, argv)
      <= RUNTIME_COMMAND_MAX_WINDOWS_COMMAND_LINE_UTF16_UNITS
}

function windowsQuotedArgumentUtf16Units(value: string): number {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value.length
  let units = 2
  let backslashes = 0
  for (const character of value) {
    if (character === '\\') {
      backslashes += 1
      continue
    }
    if (character === '"') {
      units += backslashes * 2 + 2
    } else {
      // String iteration yields Unicode code points, while CreateProcessW and
      // the runtime broker budgets UTF-16 code units. Astral characters therefore
      // contribute two units even inside a quoted argument.
      units += backslashes + character.length
    }
    backslashes = 0
  }
  return units + backslashes * 2
}
