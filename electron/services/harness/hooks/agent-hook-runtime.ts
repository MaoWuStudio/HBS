// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'
import { AGENT_HOOK_EVENTS, canonicalAgentHookEvent, type AgentHookEvent, type AgentHookDefinition, type AgentHookRunResult } from '@shared/agents/agentHooks'
import { runConfiguredHookCommand } from '../../tools/permissions/permission-request-hook-runtime'
import { emptyAgentHookOutcome, parseAgentHookOutput, type AgentHookOutcome } from './agent-hook-output'
import type { ExtensionRuntimeHook } from '../../extensions/extension-manager'
import { ExtensionHookRuntime, type ExtensionHookSource } from './extension-hook-runtime'

export interface AgentHookInvocation {
  event: AgentHookEvent
  cwd?: string
  sessionId?: string
  turnId?: string
  invocationId?: string
  toolName?: string
  details?: unknown
  payload?: Record<string, unknown>
  signal?: AbortSignal
}
interface RuntimeDependencies {
  read: () => readonly AgentHookDefinition[]
  completed: (result: AgentHookRunResult, extensionId?: string) => void
  execute?: typeof runConfiguredHookCommand
  extensions?: ExtensionHookSource
  personal?: { has(event?: string): boolean; deliver(input: AgentHookInvocation): void }
}

function matchesAgentHook(matcher: string | undefined, target: string): boolean {
  if (!matcher) return true
  const result = compileSafeRegex(matcher, { forceFlags: 'u', parseSlashLiteral: false, allowLegacyEscapeFallback: false })
  if (result.ok) return result.regex.test(target)
  console.warn('[AgentHooks] Invalid hook matcher regex:', matcher, new SyntaxError(result.message))
  return false
}

/** User-authored commands remain Host lifecycle work, separate from model grants. */
export class AgentHookRuntime {
  private readonly sessionsStarted = new Set<string>()
  private readonly shutdown = new AbortController()
  private readonly settledEvents = new Map<string, { outcome: Promise<AgentHookOutcome>; owner?: ExtensionRuntimeHook }>()
  private readonly contexts = new Map<string, string[]>()
  private readonly retainedContexts = new Set<string>()
  private readonly sessionDirectories = new Map<string, string>()
  private readonly sessionEnds = new Map<string, Promise<void>>()
  private readonly extensions?: ExtensionHookRuntime
  constructor(private readonly dependencies: RuntimeDependencies) {
    if (dependencies.extensions) this.extensions = new ExtensionHookRuntime(dependencies.extensions, () => {
      for (const [key, cached] of this.settledEvents) {
        if (cached.owner && !this.extensions?.current(cached.owner)) this.settledEvents.delete(key)
      }
    })
  }
  directory(sessionId: string): string | undefined { return this.sessionDirectories.get(sessionId) }
  hasHooks(event?: AgentHookEvent): boolean {
    return this.dependencies.read().some(hook => hook.enabled && (event === undefined
      ? AGENT_HOOK_EVENTS.includes(hook.event as AgentHookEvent) : canonicalAgentHookEvent(hook.event) === canonicalAgentHookEvent(event)))
      || Boolean(this.dependencies.personal?.has(event && canonicalAgentHookEvent(event)))
      || Boolean(this.extensions?.list(event && canonicalAgentHookEvent(event)).length)
  }
  previewDraftPrompts() {
    return ['SessionStart', 'UserPromptSubmit', 'PreModelRequest'].flatMap(event =>
      this.extensions?.previewPrompts(event, matcher => matchesAgentHook(matcher, event === 'SessionStart' ? 'startup' : '')) ?? [])
  }
  captureExtensionContext(...args: Parameters<ExtensionHookRuntime['capture']>) { return this.extensions?.capture(...args) }
  releaseSampled(sessionId: string, turnId: string) { this.extensions?.releaseSampled(sessionId, turnId) }

  takeContext(sessionId: string, turnId?: string): string[] {
    const keys = [JSON.stringify([sessionId, undefined]), ...(turnId ? [JSON.stringify([sessionId, turnId])] : [])]
    const result = keys.flatMap(key => this.contexts.get(key) ?? [])
    for (const key of keys) this.contexts.delete(key)
    return result
  }

  async evaluate(input: AgentHookInvocation): Promise<AgentHookOutcome> {
    if (!input.cwd && input.sessionId) input = { ...input, cwd: this.sessionDirectories.get(input.sessionId) }
    const event = canonicalAgentHookEvent(input.event)
    if (event === 'SessionStart' && input.sessionId && input.cwd) this.sessionDirectories.set(input.sessionId, input.cwd)
    if (event === 'SessionStart' && input.sessionId && this.sessionsStarted.has(input.sessionId)) return emptyAgentHookOutcome()
    const target = input.toolName ?? String(input.payload?.source ?? input.payload?.trigger ?? input.payload?.agent_type ?? '')
    const hooks = this.dependencies.read().filter(hook => hook.enabled && canonicalAgentHookEvent(hook.event) === event
      && matchesAgentHook(hook.matcher, target))
    const combined = emptyAgentHookOutcome()
    const outcomes: { owner?: ExtensionRuntimeHook; outcome: AgentHookOutcome }[] = []
    const candidates: ({ local: AgentHookDefinition } | { plugin: ExtensionRuntimeHook })[] = hooks.map(local => ({ local }))
    if (event === 'SessionEnd' && input.sessionId) this.extensions?.resetSession(input.sessionId)
    const plugins = this.extensions?.list(event).filter(plugin => matchesAgentHook(plugin.hook.matcher, target)) ?? []
    for (const plugin of plugins) candidates.push({ plugin })
    const sessionSignal = plugins.length && input.sessionId ? this.extensions?.sessionSignal(input.sessionId) : undefined
    const pluginInput = sessionSignal ? { ...input, signal: input.signal ? AbortSignal.any([input.signal, sessionSignal]) : sessionSignal } : input
    for (const item of candidates) {
      const owner = 'plugin' in item ? item.plugin : undefined
      if (owner && (pluginInput.signal?.aborted || !this.extensions?.current(owner))) continue
      const hook = 'local' in item ? item.local : item.plugin.hook
      const invocation = input.invocationId ?? (event === 'TurnEnd' ? input.turnId : undefined)
      const identity = invocation ? JSON.stringify([event, input.sessionId, input.turnId, invocation, hook.id, owner?.extensionId, owner?.generation]) : null
      let pending = identity ? this.settledEvents.get(identity) : undefined
      if (!pending) {
        pending = { outcome: 'local' in item ? this.executeHook(item.local, input) : this.executeExtensionHook(item.plugin, pluginInput), owner }
        if (identity) this.settledEvents.set(identity, pending)
      }
      const outcome = await pending.outcome
      if (owner && (pluginInput.signal?.aborted || !this.extensions?.current(owner))) continue
      outcomes.push({ owner, outcome })
      if (outcome.blocked && (hook.event !== canonicalAgentHookEvent(hook.event) || event === 'BeforeCommit')) break
    }
    for (const { owner, outcome } of outcomes) {
      // A later asynchronous hook may have outlived this earlier command's trust.
      if (owner && (pluginInput.signal?.aborted || !this.extensions?.current(owner))) continue
      if (outcome.blocked && !combined.blocked || outcome.stopped && !combined.stopped) combined.reason = outcome.reason
      combined.blocked ||= outcome.blocked
      combined.stopped ||= outcome.stopped
      combined.reason ??= outcome.reason
      combined.additionalContext.push(...outcome.additionalContext)
      if (outcome.updatedInput) combined.updatedInput = outcome.updatedInput
      if (outcome.permissionDecision === 'deny' || combined.permissionDecision === undefined) combined.permissionDecision = outcome.permissionDecision
    }
    if (event === 'SessionStart' && input.sessionId && !combined.blocked && !combined.stopped) this.sessionsStarted.add(input.sessionId)
    if (event === 'SessionEnd' && input.sessionId) {
      this.extensions?.resetSession(input.sessionId)
      this.sessionsStarted.delete(input.sessionId)
      this.sessionDirectories.delete(input.sessionId)
      for (const key of this.contexts.keys()) if (JSON.parse(key)[0] === input.sessionId) this.contexts.delete(key)
    }
    if ((event === 'TurnEnd' || event === 'SessionEnd') && input.sessionId) {
      for (const key of this.settledEvents.keys()) {
        const [kind, session, turn] = JSON.parse(key)
        if (session === input.sessionId && (event === 'SessionEnd' || kind !== 'TurnEnd' && turn === input.turnId)) this.settledEvents.delete(key)
      }
      for (const key of this.retainedContexts) {
        const [, session, turn] = JSON.parse(key)
        if (session === input.sessionId && (event === 'SessionEnd' || turn === input.turnId)) this.retainedContexts.delete(key)
      }
      if (event === 'TurnEnd') {
        this.contexts.delete(JSON.stringify([input.sessionId, input.turnId]))
        this.extensions?.endTurn(input.sessionId, input.turnId)
      }
    }
    if (!combined.blocked && !combined.stopped && this.dependencies.personal?.has(event)) {
      try { this.dependencies.personal.deliver(input) }
      catch { console.warn('[Hooks] Personal command delivery unavailable.') }
    }
    return combined
  }

  async run(input: AgentHookInvocation): Promise<void> {
    const outcome = await this.evaluate(input)
    this.retainContext(input, outcome)
    if (outcome.blocked || outcome.stopped && canonicalAgentHookEvent(input.event) === 'SessionStart') throw new Error(outcome.reason ?? 'agent_hook_blocked')
  }

  retainContext(input: AgentHookInvocation, outcome: AgentHookOutcome) {
    if (!input.sessionId || !outcome.additionalContext.length) return
    const identity = input.invocationId ? JSON.stringify([input.event, input.sessionId, input.turnId, input.invocationId]) : undefined
    if (identity && this.retainedContexts.has(identity)) return
    if (identity) this.retainedContexts.add(identity)
    const key = JSON.stringify([input.sessionId, input.turnId])
    this.contexts.set(key, [...this.contexts.get(key) ?? [], ...outcome.additionalContext])
  }

  private async executeExtensionHook(owner: ExtensionRuntimeHook, input: AgentHookInvocation): Promise<AgentHookOutcome> {
    const extensions = this.extensions!, hook = owner.hook
    if (this.shutdown.signal.aborted || input.signal?.aborted) return emptyAgentHookOutcome()
    if (hook.type === 'prompt') {
      extensions.enqueue(owner, input, hook.prompt)
    } else {
      try {
        const outcome = await extensions.command(owner, (env, revoked) => this.executeHook({
          ...hook, id: `plugin:${owner.packageId}:${hook.id}`, enabled: true,
        }, { ...input, signal: input.signal ? AbortSignal.any([input.signal, revoked]) : revoked }, { env, extensionId: owner.extensionId }))
        if (outcome) {
          for (const text of outcome.additionalContext) extensions.enqueue(owner, input, text)
          return { ...outcome, additionalContext: [] }
        }
      } catch (error) {
        console.warn('[Hooks] Extension hook was unavailable:', owner.packageId, hook.id, error)
      }
    }
    return emptyAgentHookOutcome()
  }

  private async executeHook(hook: AgentHookDefinition, input: AgentHookInvocation, plugin?: { env: Record<string, string>; extensionId: string }): Promise<AgentHookOutcome> {
    const startedAt = Date.now(), event = canonicalAgentHookEvent(input.event)
    const signal = input.signal ? AbortSignal.any([input.signal, this.shutdown.signal]) : this.shutdown.signal
    const command = process.platform === 'win32' ? hook.commandWindows ?? hook.command : hook.command
    const result = !input.cwd ? { exitCode: null, stdout: '', stderr: '', error: '钩子执行需要当前工作目录。' } : await (this.dependencies.execute ?? runConfiguredHookCommand)({
      command, cwd: input.cwd!,
      ...(plugin ? { pluginEnvironment: plugin.env } : {}),
      stdin: JSON.stringify({ ...input.payload, event: input.event, sessionId: input.sessionId, turnId: input.turnId,
        invocationId: input.invocationId, toolName: input.toolName, details: input.details,
        hook_event_name: event, session_id: input.sessionId, turn_id: input.turnId, cwd: input.cwd, transcript_path: null,
        ...(input.toolName ? { tool_name: input.toolName, tool_input: input.payload?.tool_input ?? input.details, tool_use_id: input.invocationId } : {}) }),
      ...(hook.timeoutSeconds === undefined ? {} : { timeoutMs: hook.timeoutSeconds * 1_000 }), signal,
    }).catch((failure: unknown) => ({ exitCode: null, stdout: '', stderr: '', error: failure instanceof Error ? failure.message : String(failure) }))
    let outcome = emptyAgentHookOutcome(), error = result.error
    if (!signal.aborted && !error) {
      try { outcome = parseAgentHookOutput(input.event, result.stdout, result.stderr, result.exitCode) }
      catch (failure) { error = failure instanceof Error ? failure.message : String(failure) }
    }
    // Preserve existing user-authored validation hooks' nonzero-exit behavior.
    const legacyFailure = result.exitCode !== 0 || Boolean(result.error)
    if (!signal.aborted && legacyFailure && event !== 'TurnEnd'
        && (hook.event !== canonicalAgentHookEvent(hook.event) || event === 'BeforeCommit')) {
      outcome = { ...outcome, blocked: true, reason: `钩子「${hook.name}」执行失败：${result.error ?? ((result.stderr || result.stdout).trim() || `退出码 ${result.exitCode}`)}` }
    }
    const status = signal.aborted ? 'cancelled' : error || result.exitCode !== 0 && result.exitCode !== 2 ? 'failed' : 'completed'
    const effect = outcome.blocked ? ['Stop', 'SubagentStop'].includes(event) ? 'continue' : 'block' : outcome.stopped ? 'stop' : 'none'
    const report: AgentHookRunResult = { hookId: hook.id, event: input.event, ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.turnId ? { turnId: input.turnId } : {}),
      command, cwd: input.cwd, blocked: effect === 'block', effect, ...(outcome.reason ? { reason: outcome.reason } : {}),
      startedAt, completedAt: Date.now(), status, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, ...(error ? { error } : {}) }
    try {
      if (plugin) this.dependencies.completed(report, plugin.extensionId)
      else this.dependencies.completed(report)
    } catch (failure) { console.warn('[Hooks] Execution result publication failed:', failure) }
    return outcome
  }

  async endSession(sessionId: string, reason: string, signal?: AbortSignal): Promise<void> {
    const pending = this.sessionEnds.get(sessionId)
    if (pending) return await pending
    const cwd = this.sessionDirectories.get(sessionId)
    if (!cwd && !(this.sessionsStarted.has(sessionId) && this.extensions?.list('SessionEnd').some(owner => owner.hook.type === 'prompt'))) {
      this.extensions?.resetSession(sessionId)
      this.sessionsStarted.delete(sessionId)
      return
    }
    this.sessionDirectories.delete(sessionId)
    const ending = this.run({ event: 'SessionEnd', cwd, sessionId, payload: { reason }, signal })
      .finally(() => this.sessionEnds.delete(sessionId))
    this.sessionEnds.set(sessionId, ending)
    await ending
  }
  async endSessions(signal?: AbortSignal): Promise<void> {
    for (const sessionId of new Set([...this.sessionsStarted, ...this.sessionDirectories.keys(), ...this.sessionEnds.keys()])) {
      if (signal?.aborted) return
      await this.endSession(sessionId, 'other', signal)
    }
  }
  dispose() { this.shutdown.abort(); this.extensions?.dispose(); this.sessionsStarted.clear(); this.sessionDirectories.clear(); this.sessionEnds.clear(); this.settledEvents.clear(); this.contexts.clear(); this.retainedContexts.clear() }
}
let runtime: AgentHookRuntime | null = null
export function installAgentHookRuntime(value: AgentHookRuntime): () => void { runtime = value; return () => { if (runtime === value) runtime = null; value.dispose() } }
export async function runAgentLifecycleHooks(input: AgentHookInvocation): Promise<void> { await runtime?.run(input) }
export async function evaluateAgentLifecycleHooks(input: AgentHookInvocation): Promise<AgentHookOutcome> {
  const outcome = await runtime?.evaluate(input) ?? emptyAgentHookOutcome()
  if (!['Stop', 'SubagentStop'].includes(canonicalAgentHookEvent(input.event))) runtime?.retainContext(input, outcome)
  return outcome
}
export function takeAgentHookContext(sessionId: string, turnId?: string): string[] { return runtime?.takeContext(sessionId, turnId) ?? [] }
export function previewDraftHookContext() { return runtime?.previewDraftPrompts() ?? [] }
export function captureExtensionHookContext(...args: Parameters<ExtensionHookRuntime['capture']>) { return runtime?.captureExtensionContext(...args) }
export function releaseSampledExtensionHookContext(sessionId: string, turnId: string) { runtime?.releaseSampled(sessionId, turnId) }
export function readAgentHookSessionDirectory(sessionId: string): string | undefined { return runtime?.directory(sessionId) }
export function hasAgentLifecycleHooks(event?: AgentHookEvent): boolean { return runtime?.hasHooks(event) ?? false }
export async function endAgentHookSession(sessionId: string, reason = 'other'): Promise<void> {
  try { await runtime?.endSession(sessionId, reason) }
  catch (error) { console.warn('[Hooks] Session-end notification failed:', error) }
}
