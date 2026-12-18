// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import type { HostEnvironment } from '../host/platform-environment'

/** Lexical keys for workspace and Git bookkeeping. Authorization still uses
 * the canonical filesystem identity resolved by the caller. */
export function selectWorkspacePlatform({ platform }: Pick<HostEnvironment, 'platform'>) {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const nullDevice = windows ? 'NUL' : '/dev/null'
  const gitPath = (value: string) => windows ? value.replaceAll('\\', '/') : value
  const absoluteKey = (value: string) => {
    const resolved = paths.resolve(value)
    return windows ? resolved.toLowerCase() : resolved
  }
  return Object.freeze({
    platform,
    nullDevice,
    disabledHooks: 'core.hooksPath=' + nullDevice,
    gitPath,
    absoluteKey,
    contains(parent: string, candidate: string) {
      const relative = paths.relative(absoluteKey(parent), absoluteKey(candidate))
      return relative === '' || (relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative))
    },
    gitTrustKey(value: string) {
      const normalized = gitPath(paths.normalize(value)).replace(/\/$/u, '')
      return windows ? normalized.toLowerCase() : normalized
    },
    repositoryIdentity(value: string) {
      // Preserve historical worktree hashes on Windows. On POSIX resolve()
      // removes trailing separators without dropping literal backslashes.
      const resolved = paths.resolve(value)
      return windows ? resolved.replace(/[\\/]+$/gu, '').toLocaleLowerCase('en-US') : resolved
    },
  })
}
