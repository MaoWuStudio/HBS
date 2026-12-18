// SPDX-License-Identifier: MPL-2.0
export interface McpSessionObservation { serverId: string; sessionId: string; connectionId?: string; turnId?: string; callId?: string; rootSessionId?: string; taskId?: string; executionId?: string; phase: 'started' | 'completed' | 'failed' | 'closed'; toolName: string; at: number; result?: unknown; error?: string }
const observers = new Set<(event: McpSessionObservation) => void>()
export function observeMcpSessions(observer: (event: McpSessionObservation) => void): () => void { observers.add(observer); return () => observers.delete(observer) }
export function publishMcpSessionObservation(event: McpSessionObservation): void {
  for (const observer of observers) {
    try { observer(event) } catch (error) { console.error('[MCP activity] Could not project activity:', error) }
  }
}
