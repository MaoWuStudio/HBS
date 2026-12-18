// SPDX-License-Identifier: MPL-2.0
import type {
  McpServerRuntimeSnapshot,
  McpServerRuntimeUpdate,
} from '@shared/extensions/mcp'

export const MCP_RUNTIME_BROADCAST_STATE_MAX_ENTRIES = 256
export const MCP_RUNTIME_BROADCAST_STATE_TTL_MS = 30 * 60 * 1000

type SnapshotState = Readonly<{
  status: McpServerRuntimeSnapshot['status']
  error?: string
  pid?: number
  restartCount: number
  startedAt?: string
  stoppedAt?: string
  instructions?: string
  tools: McpServerRuntimeSnapshot['discoveredTools']
  resources: McpServerRuntimeSnapshot['discoveredResources']
  prompts: McpServerRuntimeSnapshot['discoveredPrompts']
}>

type RetainedSnapshotState = Readonly<{
  state: SnapshotState
  expiresAtMs: number
}>

export class McpRuntimeBroadcastCoalescer {
  private readonly pending = new Map<string, McpServerRuntimeUpdate>()
  private readonly retained = new Map<string, RetainedSnapshotState>()

  queue(snapshot: McpServerRuntimeSnapshot, nowMs = Date.now()) {
    const previous = this.readRetained(snapshot.serverId, nowMs)
    const materiallyChanged = !previous
      || previous.status !== snapshot.status
      || previous.error !== snapshot.error
      || previous.pid !== snapshot.pid
      || previous.restartCount !== snapshot.restartCount
      || previous.startedAt !== snapshot.startedAt
      || previous.stoppedAt !== snapshot.stoppedAt
      || previous.instructions !== snapshot.instructions
      || previous.tools !== snapshot.discoveredTools
      || previous.resources !== snapshot.discoveredResources
      || previous.prompts !== snapshot.discoveredPrompts

    if (!materiallyChanged) {
      const pending = this.pending.get(snapshot.serverId)
      if (pending && !('capabilitiesOmitted' in pending)) {
        this.pending.set(snapshot.serverId, snapshot)
      } else {
        const {
          instructions: _instructions,
          discoveredTools: _discoveredTools,
          discoveredResources: _discoveredResources,
          discoveredPrompts: _discoveredPrompts,
          ...lightweight
        } = snapshot
        this.pending.set(snapshot.serverId, {
          ...lightweight,
          capabilitiesOmitted: true,
        })
      }
      return
    }

    this.writeRetained(snapshot.serverId, {
      status: snapshot.status,
      ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
      ...(snapshot.pid !== undefined ? { pid: snapshot.pid } : {}),
      restartCount: snapshot.restartCount,
      ...(snapshot.startedAt !== undefined ? { startedAt: snapshot.startedAt } : {}),
      ...(snapshot.stoppedAt !== undefined ? { stoppedAt: snapshot.stoppedAt } : {}),
      ...(snapshot.instructions !== undefined ? { instructions: snapshot.instructions } : {}),
      tools: snapshot.discoveredTools,
      resources: snapshot.discoveredResources,
      prompts: snapshot.discoveredPrompts,
    }, nowMs)
    this.pending.set(snapshot.serverId, snapshot)
  }

  drain(): McpServerRuntimeUpdate[] {
    const snapshots = [...this.pending.values()]
    this.pending.clear()
    return snapshots
  }

  reset() {
    this.pending.clear()
    this.retained.clear()
  }

  stats() {
    return Object.freeze({ pending: this.pending.size, retained: this.retained.size })
  }

  private readRetained(serverId: string, nowMs: number) {
    this.pruneExpired(nowMs)
    const entry = this.retained.get(serverId)
    if (!entry) return undefined
    this.retained.delete(serverId)
    this.retained.set(serverId, entry)
    return entry.state
  }

  private writeRetained(serverId: string, state: SnapshotState, nowMs: number) {
    this.pruneExpired(nowMs)
    this.retained.delete(serverId)
    this.retained.set(serverId, {
      state,
      expiresAtMs: nowMs + MCP_RUNTIME_BROADCAST_STATE_TTL_MS,
    })
    while (this.retained.size > MCP_RUNTIME_BROADCAST_STATE_MAX_ENTRIES) {
      const oldest = this.retained.keys().next().value
      if (typeof oldest !== 'string') break
      this.retained.delete(oldest)
    }
  }

  private pruneExpired(nowMs: number) {
    for (const [serverId, entry] of this.retained) {
      if (entry.expiresAtMs <= nowMs) this.retained.delete(serverId)
    }
  }
}
