// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import {
  normalizeHostCanonicalAbsolutePath,
  type CommandSandboxPolicy,
} from './command-sandbox-policy'

export type CommandFilesystemOperation = 'read' | 'write'

export interface CommandFilesystemDecision {
  readonly decision: 'allow' | 'deny'
  readonly operation: CommandFilesystemOperation
  readonly targetPath: string
  readonly matchedRoot?: string
  readonly reason:
    | 'full_read_access'
    | 'full_write_access'
    | 'matched_writable_root'
    | 'matched_read_only_subpath'
    | 'write_access_disabled'
    | 'no_matching_writable_root'
    | 'target_path_not_host_canonical'
}

function pathApiFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function canonicalPath(value: string, platform: NodeJS.Platform) {
  return pathApiFor(platform).normalize(value)
}

function comparisonPath(value: string, platform: NodeJS.Platform) {
  const resolved = canonicalPath(value, platform)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function containsPath(root: string, target: string, platform: NodeJS.Platform) {
  const normalizedRoot = normalizeHostCanonicalAbsolutePath(root, platform)
  if (!normalizedRoot) return false
  const pathApi = pathApiFor(platform)
  const relative = pathApi.relative(
    comparisonPath(normalizedRoot, platform),
    comparisonPath(target, platform),
  )
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
  )
}

/**
 * Evaluates the normalized policy DTO lexically. This does not resolve links or
 * claim kernel enforcement; the native command broker must bind and enforce the
 * same policy before dispatch.
 */
export function evaluateCommandFilesystemAccess(input: {
  readonly policy: Readonly<CommandSandboxPolicy>
  readonly operation: CommandFilesystemOperation
  readonly targetPath: string
  /** Test seam; production always uses the current Host platform. */
  readonly platform?: NodeJS.Platform
}): Readonly<CommandFilesystemDecision> {
  const platform = input.platform ?? process.platform
  const targetPath = normalizeHostCanonicalAbsolutePath(input.targetPath, platform)
  if (!targetPath) {
    return Object.freeze({
      decision: 'deny',
      operation: input.operation,
      targetPath: input.targetPath,
      reason: 'target_path_not_host_canonical',
    })
  }
  if (input.operation === 'read') {
    return Object.freeze({
      decision: 'allow',
      operation: input.operation,
      targetPath,
      reason: 'full_read_access',
    })
  }
  if (input.policy.filesystem.writeAccess === 'full') {
    return Object.freeze({
      decision: 'allow',
      operation: input.operation,
      targetPath,
      reason: 'full_write_access',
    })
  }
  if (input.policy.filesystem.writeAccess === 'none') {
    return Object.freeze({
      decision: 'deny',
      operation: input.operation,
      targetPath,
      reason: 'write_access_disabled',
    })
  }
  const writableRoot = input.policy.filesystem.writableRoots
    .filter((entry) => containsPath(entry.root, targetPath, platform))
    .sort((left, right) => (
      comparisonPath(right.root, platform).length - comparisonPath(left.root, platform).length
    ))[0]
  if (!writableRoot) {
    return Object.freeze({
      decision: 'deny',
      operation: input.operation,
      targetPath,
      reason: 'no_matching_writable_root',
    })
  }
  const concreteReadOnlySubpath = input.policy.filesystem.writableRoots
    .flatMap((entry) => entry.readOnlySubpaths)
    .filter((root) => containsPath(root, targetPath, platform))
    .sort((left, right) => (
      comparisonPath(right, platform).length - comparisonPath(left, platform).length
    ))[0]
  // Codex resolves path entries by specificity; an equally specific Write
  // beats Read, while a narrower concrete metadata guard wins.
  if (
    concreteReadOnlySubpath
    && comparisonPath(concreteReadOnlySubpath, platform).length
      > comparisonPath(writableRoot.root, platform).length
  ) {
    return Object.freeze({
      decision: 'deny',
      operation: input.operation,
      targetPath,
      matchedRoot: canonicalPath(concreteReadOnlySubpath, platform),
      reason: 'matched_read_only_subpath',
    })
  }
  return Object.freeze({
    decision: 'allow',
    operation: input.operation,
    targetPath,
    matchedRoot: canonicalPath(writableRoot.root, platform),
    reason: 'matched_writable_root',
  })
}
