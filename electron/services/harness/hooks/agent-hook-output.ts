// SPDX-License-Identifier: MPL-2.0
import { canonicalAgentHookEvent, type AgentHookEvent } from '@shared/agents/agentHooks'

export interface AgentHookOutcome {
  blocked: boolean
  stopped: boolean
  additionalContext: string[]
  reason?: string
  updatedInput?: Record<string, unknown>
  permissionDecision?: 'allow' | 'deny'
}
export const emptyAgentHookOutcome = (): AgentHookOutcome => ({ blocked: false, stopped: false, additionalContext: [] })
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))

/** Parse only event-supported control fields. A failed script is not a denial. */
export function parseAgentHookOutput(event: AgentHookEvent, stdout: string, stderr: string, exitCode: number | null): AgentHookOutcome {
  const outcome = emptyAgentHookOutcome(), name = canonicalAgentHookEvent(event)
  const canBlock = ['PreToolUse', 'PermissionRequest', 'UserPromptSubmit', 'Stop', 'SubagentStop'].includes(name)
  if (exitCode === 2) {
    if (canBlock) {
      if (!stderr.trim()) throw new Error('Hook exited with code 2 without a blocking reason.')
      return { ...outcome, blocked: true, reason: stderr.trim() }
    }
    if (name === 'PostToolUse' && stderr.trim()) outcome.additionalContext.push(stderr.trim())
    return outcome
  }
  if (exitCode !== 0) throw new Error(stderr.trim() || `Hook exited with code ${exitCode ?? 'unknown'}.`)
  const text = stdout.trim()
  if (!text) return outcome
  if (!text.startsWith('{')) {
    if (name === 'SessionStart' || name === 'UserPromptSubmit') outcome.additionalContext.push(text)
    else if (event === name && ['Stop', 'SubagentStop', 'PreToolUse', 'PermissionRequest'].includes(name)) throw new Error('Hook returned invalid JSON output.')
    return outcome
  }
  const output: unknown = JSON.parse(text)
  if (!record(output)) throw new Error('Hook output must be an object.')
  const specific = output.hookSpecificOutput
  if (specific !== undefined && !record(specific)) throw new Error('Invalid hookSpecificOutput.')
  if (specific?.hookEventName !== undefined && specific.hookEventName !== name) throw new Error('Hook output event does not match the invoked event.')
  const reason = specific?.permissionDecisionReason ?? output.reason ?? output.stopReason
  if (reason !== undefined && typeof reason !== 'string') throw new Error('Invalid hook reason.')
  if (typeof reason === 'string' && reason.trim()) outcome.reason = reason.trim()
  const additionalContext = specific?.additionalContext
  if (additionalContext !== undefined && typeof additionalContext !== 'string') throw new Error('Invalid hook additionalContext.')
  if (typeof additionalContext === 'string' && additionalContext.trim()
      && ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'PostCompact', 'SubagentStart', 'SubagentStop', 'Stop'].includes(name)) outcome.additionalContext.push(additionalContext)
  if (output.continue !== undefined && typeof output.continue !== 'boolean') throw new Error('Invalid hook continue field.')
  if (['Stop', 'SubagentStop', 'SessionStart', 'UserPromptSubmit'].includes(name) && output.continue === false) {
    outcome.stopped = true
    outcome.blocked = name === 'UserPromptSubmit'
    return outcome
  }
  if (name === 'PreToolUse') {
    const decision = specific?.permissionDecision
    if (decision !== undefined && decision !== 'allow' && decision !== 'deny') throw new Error('Unsupported tool permission decision.')
    outcome.blocked = decision === 'deny' || output.decision === 'block'
    if (!outcome.blocked && specific?.updatedInput !== undefined) {
      if (!record(specific.updatedInput)) throw new Error('Hook updatedInput must be an object.')
      outcome.updatedInput = structuredClone(specific.updatedInput)
    }
  } else if (name === 'PermissionRequest') {
    const decision = specific?.decision
    if (decision !== undefined && (!record(decision) || !['allow', 'deny'].includes(String(decision.behavior)))) throw new Error('Invalid permission hook decision.')
    outcome.blocked = record(decision) && decision.behavior === 'deny'
    if (record(decision)) {
      outcome.permissionDecision = decision.behavior as 'allow' | 'deny'
      if (typeof decision.message === 'string' && decision.message.trim()) outcome.reason = decision.message.trim()
    }
  } else if (['UserPromptSubmit', 'Stop', 'SubagentStop'].includes(name)) {
    outcome.blocked = output.decision === 'block'
  } else if (name === 'PostToolUse' && output.decision === 'block' && outcome.reason) {
    outcome.additionalContext.push(outcome.reason)
  }
  if (outcome.blocked && !outcome.reason) throw new Error('Blocking hook output requires a non-empty reason.')
  return outcome
}
