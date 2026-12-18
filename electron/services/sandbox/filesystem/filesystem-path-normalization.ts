// SPDX-License-Identifier: MPL-2.0
import path from 'path'

/** Remove cosmetic trailing separators without turning a filesystem root into a drive-relative path. */
export function trimTrailingSeparatorsPreservingRoot(value: string): string {
  const resolved = path.resolve(value)
  // On POSIX a final backslash belongs to the filename. resolve() has
  // already removed any trailing native separators other than the root.
  if (process.platform !== 'win32') return resolved
  const root = path.parse(resolved).root
  if (resolved.toLocaleLowerCase() === root.toLocaleLowerCase()) return root
  return resolved.replace(/[\\/]+$/g, '')
}

export function normalizeFilesystemPathForComparison(value: string): string {
  const normalized = trimTrailingSeparatorsPreservingRoot(value)
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}
