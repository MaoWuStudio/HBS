// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_CURRENT_REVISION_MAX_BYTES = 1024 * 1024

export function readWorkspaceFileCurrentRevision(_input: {
  capabilityName: string
  args: Record<string, unknown>
  sessionId?: string
  workspacePath?: string | null
}) {
  return {
    state: 'needs_observation' as const,
    reason: 'snapshot_unavailable' as const,
  }
}
