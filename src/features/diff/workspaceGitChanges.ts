// SPDX-License-Identifier: MPL-2.0
import { normalizePathKey } from '@/features/workspace/workspaceDisplayNames'

const listeners = new Map<string, Set<() => void>>()

/** Git index/HEAD mutations do not trigger the working-file watcher. Re-read Host state. */
export function notifyWorkspaceGitChanged(workspacePath: string): void {
  for (const listener of listeners.get(normalizePathKey(workspacePath)) ?? []) listener()
}

export function subscribeWorkspaceGitChanges(workspacePath: string, listener: () => void): () => void {
  const key = normalizePathKey(workspacePath)
  const entries = listeners.get(key) ?? new Set<() => void>()
  entries.add(listener)
  listeners.set(key, entries)
  return () => {
    entries.delete(listener)
    if (!entries.size) listeners.delete(key)
  }
}
