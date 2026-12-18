// SPDX-License-Identifier: MPL-2.0
import { isPluginHookEvent } from '@shared/agents/agentHooks'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY } from '@shared/commands/shellEnvironmentPolicy'
import type { ExtensionRuntimeHook } from '../../extensions/extension-manager'
import { materializeHbsTargetShellEnvironment } from '../../sandbox/shell-environment-policy'
import type { AgentHookInvocation } from './agent-hook-runtime'
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'

export interface ExtensionHookSource {
  read(event?: string): readonly ExtensionRuntimeHook[]
  safeMode(): boolean
  subscribe(listener: () => void): () => void
}

type HookPosition = 'turn_start' | { sourceMessageCount: number } | { projectedMessageIndex: number }
interface QueuedHookText { owner: ExtensionRuntimeHook; text: string; turnId?: string; position?: HookPosition; accepted?: boolean }
const AUXILIARY_INLINE_TOKEN_BUDGET = 10_000
const nextSessionSampleEvents = new Set(['SessionStart', 'Stop', 'SubagentStop', 'PostModelRequest', 'PostCompact', 'Interrupt', 'TurnEnd', 'BeforeCommit', 'SubagentStart'])

function projectPrompt(owner: ExtensionRuntimeHook, text: string): string {
  const tokens = estimateTextTokens(text)
  if (tokens <= AUXILIARY_INLINE_TOKEN_BUDGET) return text
  const sources = owner.promptSourceFiles?.() ?? []
  const settings = JSON.stringify({ action: 'settings', installationId: owner.extensionId })
  const index = `Plugin ${owner.packageId}, hook ${owner.hook.id} (${owner.hook.event}): ${tokens} estimated tokens after expansion.\nInstalled package root: ${owner.packageRoot}\nRead the original declaration in ${sources.length ? sources.join(', ') : 'the installed plugin manifest or hooks/hooks.json'}. Read the declared non-sensitive variable values with manage_plugins(${settings}).`
  const withTemplate = owner.promptTemplate ? `${index}\nOriginal prompt template:\n${owner.promptTemplate}` : index
  return estimateTextTokens(withTemplate) <= AUXILIARY_INLINE_TOKEN_BUDGET ? withTemplate : index
}

function promptHookMetadata(owner: ExtensionRuntimeHook) {
  return { id: `plugin:${owner.extensionId}:${owner.hook.id}`, title: `${owner.hook.name ?? owner.hook.id} · ${owner.hook.event}`, source: owner.packageId }
}

/** Package effects are leased from live installation/trust state; user-configured hooks remain independent. */
export class ExtensionHookRuntime {
  private readonly pending = new Map<string, QueuedHookText[]>()
  private readonly commands = new Map<AbortController, ExtensionRuntimeHook>()
  private readonly sessionScopes = new Map<string, AbortController>()
  private readonly unsubscribe: () => void
  constructor(private readonly source: ExtensionHookSource, onChanged: () => void) {
    this.unsubscribe = source.subscribe(() => {
      for (const [controller, owner] of this.commands) if (!this.current(owner)) controller.abort()
      for (const [session, entries] of this.pending) {
        const next = entries.filter(entry => this.current(entry.owner))
        if (next.length) this.pending.set(session, next)
        else this.pending.delete(session)
      }
      onChanged()
    })
  }
  list(event?: string) {
    if (event !== undefined && !isPluginHookEvent(event)) return []
    try {
      if (this.source.safeMode()) return []
      return this.source.read(event).filter(entry => isPluginHookEvent(entry.hook.event) && (!event || entry.hook.event === event))
    } catch { return [] } // Extension registry availability cannot prevent user hooks from running.
  }
  previewPrompts(event: string, matches: (matcher?: string) => boolean): HarnessExternalContext[] {
    return this.list(event).flatMap(owner => owner.hook.type === 'prompt' && this.current(owner) && matches(owner.hook.matcher)
      ? [{ label: 'Hook', content: [{ type: 'text', text: projectPrompt(owner, owner.hook.prompt) }],
          metadata: { promptHook: promptHookMetadata(owner), ...(event === 'PreModelRequest' ? { placement: 'model_step' } : {}) } }] : [])
  }
  current(owner: ExtensionRuntimeHook) {
    try { return !this.source.safeMode() && owner.isCurrent() } catch { return false }
  }
  sessionSignal(sessionId: string) {
    let scope = this.sessionScopes.get(sessionId)
    if (!scope) { scope = new AbortController(); this.sessionScopes.set(sessionId, scope) }
    return scope.signal
  }
  async command<T>(owner: ExtensionRuntimeHook, operation: (env: Record<string, string>, signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (!owner.commandEnvironment || !this.current(owner)) return undefined
    const controller = new AbortController()
    this.commands.set(controller, owner)
    try {
      const paths = await owner.commandEnvironment()
      if (controller.signal.aborted || !this.current(owner)) return undefined
      const environment = materializeHbsTargetShellEnvironment({ policy: DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY, sourceEnvironment: process.env })
      if (environment.status !== 'materialized') throw new Error(environment.reasonCode)
      const result = await operation({ ...environment.environment, ...paths }, controller.signal)
      return !controller.signal.aborted && this.current(owner) ? result : undefined
    } finally { this.commands.delete(controller) }
  }
  enqueue(owner: ExtensionRuntimeHook, input: AgentHookInvocation, text: string) {
    if (!input.sessionId || !text || !this.current(owner)) return
    const lines = this.pending.get(input.sessionId) ?? []
    const body = owner.hook.type === 'prompt' ? projectPrompt(owner, text) : text
    if (owner.hook.type === 'prompt' && lines.some(entry => entry.owner.extensionId === owner.extensionId && entry.owner.hook.id === owner.hook.id
      && entry.turnId === input.turnId && entry.text === body && this.current(entry.owner))) return
    lines.push({ owner, text: body, turnId: input.turnId })
    this.pending.set(input.sessionId, lines)
  }
  capture(sessionId: string, turnId: string, position?: HookPosition) {
    const selected = (this.pending.get(sessionId) ?? []).filter(item => (!item.turnId || item.turnId === turnId) && this.current(item.owner))
    if (!selected.length) return undefined
    const context: HarnessExternalContext[] = selected.map(item => {
      item.turnId ??= turnId
      if (position) item.position ??= position
      return { label: 'Hook', content: [{ type: 'text', text: item.text }],
        metadata: {
          ...(item.owner.hook.type === 'prompt' ? { promptHook: promptHookMetadata(item.owner) } : {}),
          ...(item.position && item.position !== 'turn_start' ? { placement: 'model_step', ...item.position } : {}),
        } }
    })
    return { context, accept: () => {
      if (position) {
        for (const item of selected) item.accepted = true
      } else {
        const retired = new Set(selected)
        this.replace(sessionId, (this.pending.get(sessionId) ?? []).filter(entry => !retired.has(entry)))
      }
    } }
  }
  endTurn(sessionId: string, turnId?: string) {
    const next = (this.pending.get(sessionId) ?? []).filter(entry => {
      if (entry.turnId !== turnId) return true
      if (entry.accepted || !nextSessionSampleEvents.has(entry.owner.hook.event)) return false
      entry.turnId = undefined
      delete entry.position
      return true
    })
    this.replace(sessionId, next)
  }
  releaseSampled(sessionId: string, turnId: string) {
    const entries = this.pending.get(sessionId)
    if (entries) this.replace(sessionId, entries.filter(item => item.turnId !== turnId || !item.accepted))
  }
  private replace(sessionId: string, next: QueuedHookText[]) {
    if (next.length) this.pending.set(sessionId, next)
    else this.pending.delete(sessionId)
  }
  resetSession(sessionId: string) {
    this.sessionScopes.get(sessionId)?.abort()
    this.sessionScopes.delete(sessionId)
    this.pending.delete(sessionId)
  }
  dispose() {
    this.unsubscribe()
    for (const scope of this.sessionScopes.values()) scope.abort()
    this.sessionScopes.clear()
    for (const controller of this.commands.keys()) controller.abort()
    this.commands.clear()
    this.pending.clear()
  }
}
