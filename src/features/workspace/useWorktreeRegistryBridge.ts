// SPDX-License-Identifier: MPL-2.0
import { useEffect } from 'react'
import { useWorkbenchStore } from '@/store'
import type { Workspace } from '@/app/workbenchStoreTypes'

let refreshGeneration = 0
export async function refreshWorktreeRegistry(): Promise<void> {
  const generation = ++refreshGeneration
  const entries: Workspace[] = await window.workbench.loadWorkspaces()
  if (generation !== refreshGeneration) return
  const state = useWorkbenchStore.getState()
  const existing = state.currentWorkspace
  const current = existing ? entries.find((entry) => entry.id === existing.id) ?? entries.find((entry) => entry.path === existing.basePath) ?? null : null
  useWorkbenchStore.setState({
    workspaces: entries,
    sessionWorktrees: Object.fromEntries(entries.filter((entry) => entry.kind === 'worktree' && entry.sessionId).map((entry) => [entry.sessionId!, entry])),
    ...(existing && !entries.some((entry) => entry.id === existing.id) ? { currentWorkspace: current } : {}),
  })
}

/** Main publishes removals and restores, including automatic cleanup outside Settings. */
export function useWorktreeRegistryBridge(): void {
  useEffect(() => window.workbench.onWorktreesChanged(() => { void refreshWorktreeRegistry().catch((error) => console.error('[Worktrees] Registry refresh failed:', error)) }), [])
}
