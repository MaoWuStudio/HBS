// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { comparisonPath, type HbsFileSystemAccessMode, type HbsFileSystemSandboxEntry } from '../../sandbox/permission-profile'

// Main and its traversal workers must make the same decision. In particular,
// a POSIX file named "a\\b" is not a child of a directory named "a".
export function pathIsSameOrInside(root: string, candidate: string, platform: NodeJS.Platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix
  const relative = api.relative(comparisonPath(root, platform), comparisonPath(candidate, platform))
  return relative !== '..' && !relative.startsWith('..' + api.sep) && !api.isAbsolute(relative)
}

export function pathSpecificity(value: string, platform: NodeJS.Platform): number {
  const api = platform === 'win32' ? path.win32 : path.posix
  const components = api.normalize(value).split(api.sep).filter(Boolean).length
  return platform === 'win32' ? components : components + 1
}

export type MatchingEntry = Readonly<{
  access: HbsFileSystemAccessMode
  specificity: number
  matchedPath: string
}>

const precedence = { read: 0, write: 1, deny: 2 } as const

export function strongerEntry(left: MatchingEntry, right: MatchingEntry): MatchingEntry {
  if (right.specificity !== left.specificity) return right.specificity > left.specificity ? right : left
  return precedence[right.access] > precedence[left.access] ? right : left
}

export function pathRuleMatches(
  entry: Readonly<HbsFileSystemSandboxEntry>,
  candidate: string,
  operation: 'read' | 'write',
  platform: NodeJS.Platform,
): MatchingEntry | null {
  if (entry.missing_path_behavior === 'skip' && operation === 'read') return null
  if (entry.path.type === 'path') {
    if (entry.missing_path_behavior === 'skip' && entry.access === 'write' && !fs.existsSync(entry.path.path)) return null
    if (!pathIsSameOrInside(entry.path.path, candidate, platform)) return null
    return { access: entry.access, specificity: pathSpecificity(entry.path.path, platform), matchedPath: entry.path.path }
  }
  if (entry.path.type === 'special' && entry.path.value.kind === 'root') {
    return { access: entry.access, specificity: 1, matchedPath: ':root' }
  }
  return null
}

export function denyGlobMatches(
  entry: Readonly<HbsFileSystemSandboxEntry>,
  candidate: string,
  platform: NodeJS.Platform,
): 'match' | 'no-match' | 'invalid' {
  if (entry.access !== 'deny' || entry.path.type !== 'glob_pattern' || entry.missing_path_behavior === 'skip') return 'no-match'
  try {
    const api = platform === 'win32' ? path.win32 : path.posix
    return api.matchesGlob(comparisonPath(candidate, platform), comparisonPath(entry.path.pattern, platform)) ? 'match' : 'no-match'
  } catch {
    return 'invalid'
  }
}
