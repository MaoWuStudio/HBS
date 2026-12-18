// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'

import type { RuntimeCommandResolvedInvocationPlan } from '@shared/commands/runtimeCommandResolvedInvocation'

/**
 * Profile-neutral identity for one Host-resolved invocation. It excludes the
 * effective sandbox profile while retaining the executable, argv, cwd and
 * value-free environment request identity. It never contains secret values.
 */
export function createRuntimeCommandInvocationCoreHash(
  plan: RuntimeCommandResolvedInvocationPlan,
): string {
  const canonical = canonicalHashJson({
    schemaVersion: plan.schemaVersion,
    shell: plan.shell,
    cwd: {
      absolutePath: plan.cwd.absolutePath,
      location: plan.cwd.location,
      insideWorkspace: plan.cwd.insideWorkspace,
      scopeRoot: plan.cwd.scopeRoot,
      scopeRelativePath: plan.cwd.scopeRelativePath,
    },
    executablePath: plan.executablePath,
    targetExecutablePath: plan.targetExecutablePath,
    executionSupportRoots: plan.executionSupportRoots,
    argv: plan.argv,
    hostPath: plan.hostPath,
    environment: {
      requestedRefs: plan.environment.requestedRefs,
    },
  })
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}

function canonicalHashJson(value: unknown): string {
  const normalize = (entry: unknown): unknown => {
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return entry
    if (typeof entry === 'number' && Number.isFinite(entry)) return entry
    if (Array.isArray(entry)) return entry.map(normalize)
    if (typeof entry === 'object') {
      return Object.fromEntries(Object.entries(entry as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalize(nested)]))
    }
    throw new Error('runtime_command_invocation_core_hash_invalid')
  }
  return JSON.stringify(normalize(value))
}
