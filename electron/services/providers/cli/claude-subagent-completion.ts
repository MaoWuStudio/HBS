// SPDX-License-Identifier: MPL-2.0
import { publishSubagentCompletion } from '../../notifications/workbench-notification-events'

/** Matches the installed Claude SDK task lifecycle; task results from shell commands are excluded. */
export class ClaudeSubagentCompletionObserver {
  private readonly tasks = new Map<string, string>()
  observe(value: unknown, hostSessionId?: string): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const message = value as Record<string, unknown>
    if (message.type !== 'system' || typeof message.session_id !== 'string' || !message.session_id || typeof message.task_id !== 'string' || !message.task_id) return
    const key = JSON.stringify(['claude', message.session_id, message.task_id])
    if (message.subtype === 'task_started' && (message.task_type === 'local_agent' || message.task_type === 'remote_agent') && hostSessionId) {
      this.tasks.set(key, hostSessionId)
    } else if (message.subtype === 'task_notification' && ['completed', 'failed', 'stopped'].includes(String(message.status))) {
      const sessionId = this.tasks.get(key)
      this.tasks.delete(key)
      if (sessionId && message.status === 'completed') {
        const summary = typeof message.summary === 'string' && message.summary.trim()
          ? message.summary.trim()
          : typeof message.description === 'string' && message.description.trim()
            ? message.description.trim()
            : undefined
        publishSubagentCompletion({ sessionId, id: key, ...(summary ? { detail: summary } : {}) })
      }
    }
  }
  clear(): void { this.tasks.clear() }
}
