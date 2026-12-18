// SPDX-License-Identifier: MPL-2.0
import type { ProjectMemoryPreferences } from '@shared/workspace/projectMemory'
import { normalizeFilesystemPathForComparison } from '../sandbox/filesystem/filesystem-path-normalization'

function preferences(value: unknown): ProjectMemoryPreferences {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('project_memory_preferences_invalid')
  return value as ProjectMemoryPreferences
}

export function readProjectMemoryEnabled(root: string, current: unknown): boolean {
  const value = preferences(current)[normalizeFilesystemPathForComparison(root)]
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.enabled !== 'boolean') throw new Error('project_memory_preference_invalid')
  return value.enabled
}

/** Callers resolve directory identities before preparing an atomic config update. */
export function prepareProjectMemoryPreferences(current: unknown, changes: readonly { root: string; enabled: boolean }[]): ProjectMemoryPreferences {
  const next = { ...preferences(current) }
  for (const change of changes) {
    readProjectMemoryEnabled(change.root, current)
    const key = normalizeFilesystemPathForComparison(change.root)
    next[key] = { ...next[key], enabled: change.enabled }
  }
  return next
}
