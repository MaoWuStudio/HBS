// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '../regex/safeRegex'
export const AGENT_HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt', 'PreModelRequest', 'PostModelRequest', 'TurnEnd', 'BeforeCommit', 'session-start', 'before-tool', 'turn-end', 'before-commit'] as const
export type AgentHookEvent = typeof AGENT_HOOK_EVENTS[number]
export function canonicalAgentHookEvent(event: string): string {
  if (event === 'session-start') return 'SessionStart'
  if (event === 'before-tool') return 'PreToolUse'
  if (event === 'turn-end') return 'TurnEnd'
  if (event === 'before-commit') return 'BeforeCommit'
  return event
}
export type PluginHookEvent = Exclude<AgentHookEvent, 'PermissionRequest' | 'session-start' | 'before-tool' | 'turn-end' | 'before-commit'>
export function isPluginHookEvent(value: unknown): value is PluginHookEvent {
  return typeof value === 'string' && value !== 'PermissionRequest' && canonicalAgentHookEvent(value) === value
    && AGENT_HOOK_EVENTS.some(event => event === value)
}
export interface AgentHookDefinition {
  id: string
  name: string
  event: string
  command: string
  commandWindows?: string
  matcher?: string
  enabled: boolean
  timeoutSeconds?: number
}
export interface AgentHookConfiguration { schemaVersion: 1; hooks: AgentHookDefinition[]; [key: string]: unknown }
export interface AgentHookRunResult {
  hookId: string
  event: AgentHookEvent
  sessionId?: string
  turnId?: string
  startedAt: number
  completedAt: number
  status: 'completed' | 'failed' | 'cancelled'
  exitCode: number | null
  stdout: string
  stderr: string
  error?: string
  command?: string
  cwd?: string
  blocked?: boolean
  effect?: 'none' | 'block' | 'continue' | 'stop'
  reason?: string
}
export interface AgentHooksSnapshot {
  configPath: string
  hooks: Array<AgentHookDefinition & { supported: boolean; resolvedCommand?: string; lastResult?: AgentHookRunResult }>
}
export const AGENT_HOOK_CHANNELS = { read: 'agent:hooks:read', setEnabled: 'agent:hooks:set-enabled', changed: 'agent:hooks:changed', openConfig: 'config:open-file' } as const
export interface AgentHooksApi {
  readAgentHooks(): Promise<AgentHooksSnapshot>
  setAgentHookEnabled(input: { id: string; enabled: boolean }): Promise<AgentHooksSnapshot>
  onAgentHooksChanged(listener: (snapshot: AgentHooksSnapshot) => void): () => void
  openAppConfiguration(): Promise<void>
}

export function readAgentHookConfiguration(value: unknown): AgentHookConfiguration {
  if (value === undefined || value === null) return { schemaVersion: 1, hooks: [] }
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('agent_hooks_config_invalid')
  const raw = value as Record<string, unknown>
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.hooks)) throw new TypeError('agent_hooks_version_unsupported')
  const ids = new Set<string>()
  const hooks = raw.hooks.map((candidate): AgentHookDefinition => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new TypeError('agent_hook_invalid')
    const hook = candidate as Record<string, unknown>
    if (typeof hook.id !== 'string' || !hook.id.trim() || ids.has(hook.id) || typeof hook.name !== 'string' || typeof hook.event !== 'string' || typeof hook.command !== 'string' || !hook.command.trim()) throw new TypeError('agent_hook_invalid')
    if (hook.enabled !== undefined && typeof hook.enabled !== 'boolean' || hook.commandWindows !== undefined && typeof hook.commandWindows !== 'string' || hook.matcher !== undefined && typeof hook.matcher !== 'string' || hook.timeoutSeconds !== undefined && (typeof hook.timeoutSeconds !== 'number' || !Number.isFinite(hook.timeoutSeconds) || hook.timeoutSeconds <= 0)) throw new TypeError('agent_hook_invalid')
    if (typeof hook.matcher === 'string' && hook.matcher.length > 0) {
      const compiled = compileSafeRegex(hook.matcher, {
        defaultFlags: 'u',
        forceFlags: 'u',
        parseSlashLiteral: false,
        allowLegacyEscapeFallback: false,
      })
      if (!compiled.ok) throw new TypeError('agent_hook_invalid')
    }
    ids.add(hook.id)
    return { ...hook, id: hook.id, name: hook.name, event: hook.event, command: hook.command, enabled: hook.enabled !== false } as AgentHookDefinition
  })
  return { ...raw, schemaVersion: 1, hooks }
}
