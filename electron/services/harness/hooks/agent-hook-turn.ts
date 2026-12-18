// SPDX-License-Identifier: MPL-2.0
import type { SessionRegexRuntime } from '../regex/session-regex-runtime'
import { inheritRegexVault } from '../regex/session-regex-vaults'
import type { HarnessExternalContext, HarnessModel, HarnessSteeringBoundary, HarnessSteeringInput, HarnessTurnInput } from '@hongbaoshu/harness-core'
import { captureExtensionHookContext, evaluateAgentLifecycleHooks, hasAgentLifecycleHooks, readAgentHookSessionDirectory, releaseSampledExtensionHookContext, runAgentLifecycleHooks, takeAgentHookContext } from './agent-hook-runtime'

const context = (texts: readonly string[]): HarnessExternalContext[] => texts.map(text => ({ label: 'Hook', content: [{ type: 'text', text }] }))
const stepContext = (texts: readonly string[], sourceMessageCount: number): HarnessExternalContext[] =>
  context(texts).map(entry => ({ ...entry, metadata: { placement: 'model_step', sourceMessageCount } }))
const subagents = new Map<string, { agent_id: string; agent_type: string; parent_session_id: string }>()
export async function prepareAgentHookSteering(message: HarnessSteeringInput, boundary: HarnessSteeringBoundary, regex?: SessionRegexRuntime): Promise<HarnessSteeringInput> {
  if (regex) message = { ...message, ...regex.userInput(message) }
  await runAgentLifecycleHooks({ event: 'UserPromptSubmit', cwd: readAgentHookSessionDirectory(boundary.sessionId), sessionId: boundary.sessionId,
    turnId: boundary.turnId, invocationId: message.id, signal: boundary.signal,
    payload: { prompt: message.message.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'), model: boundary.session.modelId } })
  const extra = context(takeAgentHookContext(boundary.sessionId, boundary.turnId))
  return extra.length ? { ...message, context: [...message.context ?? [], ...extra] } : message
}
export function bindAgentHookSubagent(sessionId: string, facts: { agent_id: string; agent_type: string; parent_session_id: string }): () => void {
  inheritRegexVault(sessionId, facts.parent_session_id)
  subagents.set(sessionId, facts)
  return () => { if (subagents.get(sessionId) === facts) subagents.delete(sessionId) }
}

export function createAgentHookTurnLifecycle(options: {
  cwd?: string
  prompt?: string
  model?: string
  omitPromptContext?: boolean
  resolveCwd?: (sessionId: string) => string | undefined
}): NonNullable<HarnessTurnInput['lifecycle']> {
  let stops = 0
  let cwd = options.resolveCwd ? undefined : options.cwd
  const directory = (sessionId: string) => {
    if (!cwd && hasAgentLifecycleHooks()) cwd = options.resolveCwd?.(sessionId)
    return cwd
  }
  return {
    async beforeTurn(boundary) {
      await runAgentLifecycleHooks({ event: 'SessionStart', cwd: directory(boundary.sessionId), sessionId: boundary.sessionId, turnId: boundary.turnId, signal: boundary.signal,
        payload: { source: boundary.session.turns.some(turn => turn.id !== boundary.turnId) ? 'resume' : 'startup', model: options.model } })
      if (options.prompt !== undefined) await runAgentLifecycleHooks({ event: 'UserPromptSubmit', cwd,
          sessionId: boundary.sessionId, turnId: boundary.turnId, invocationId: boundary.turnId, signal: boundary.signal,
          payload: { prompt: options.prompt, model: options.model } })
      // Reserve startup plugin entries at the original turn boundary. The model attempt still revalidates and accepts them.
      if (!options.omitPromptContext) captureExtensionHookContext(boundary.sessionId, boundary.turnId, 'turn_start')
      const texts = takeAgentHookContext(boundary.sessionId, boundary.turnId)
      return options.omitPromptContext ? [] : context(texts)
    },
    async beforeModelRequest(boundary) {
      await runAgentLifecycleHooks({ event: 'SessionStart', cwd: directory(boundary.sessionId), sessionId: boundary.sessionId, turnId: boundary.turnId, signal: boundary.signal })
      const texts = takeAgentHookContext(boundary.sessionId, boundary.turnId)
      return options.omitPromptContext ? [] : stepContext(texts, boundary.session.messages.length)
    },
    async beforeStop(boundary) {
      const child = subagents.get(boundary.sessionId)
      const outcome = await evaluateAgentLifecycleHooks({ event: child ? 'SubagentStop' : 'Stop', cwd: directory(boundary.sessionId),
        sessionId: boundary.sessionId, turnId: boundary.turnId, invocationId: `${boundary.turnId}:stop:${++stops}`, signal: boundary.signal,
        payload: { ...child, model: options.model, last_assistant_message: boundary.lastAssistantText, stop_hook_active: boundary.stopHookActive } })
      // The assistant whose completion was blocked is appended immediately after this callback.
      return outcome.blocked && !outcome.stopped ? stepContext([...outcome.additionalContext, outcome.reason!], boundary.session.messages.length + 1) : []
    },
  }
}

/** Model-attempt notifications do not replace Provider events or authorize execution. */
export function observeAgentHookModel(model: HarnessModel, cwd?: string, compaction: false | 'auto' | 'manual' = false, omitPromptContext = false): HarnessModel {
  return {
    ...(model.capabilities ? { capabilities: model.capabilities } : {}),
    releaseTurn(sessionId, turnId) {
      if (!compaction) releaseSampledExtensionHookContext(sessionId, turnId)
      model.releaseTurn?.(sessionId, turnId)
    },
    async *stream(request) {
      const facts = { cwd: readAgentHookSessionDirectory(request.sessionId) ?? cwd, sessionId: request.sessionId, turnId: request.turnId, invocationId: request.requestId, signal: request.signal,
        payload: { model: request.modelId, request_id: request.requestId, trigger: compaction || undefined } }
      if (compaction) await runAgentLifecycleHooks({ ...facts, event: 'PreCompact' })
      await runAgentLifecycleHooks({ ...facts, event: 'PreModelRequest' })
      let status = 'failed'
      const position = request.messageTimeline
        ? { sourceMessageCount: request.messageTimeline.sourceMessageCount }
        : { projectedMessageIndex: request.messages.length }
      const pluginContext = !omitPromptContext && captureExtensionHookContext(request.sessionId, request.turnId, compaction ? undefined : position)
      try {
        const effective = pluginContext ? { ...request, context: [...request.context, ...pluginContext.context] } : request
        for await (const event of model.stream(effective)) {
          if (event.type === 'done') status = event.nextAction === 'incomplete' ? 'incomplete' : 'completed'
          if (event.type === 'error') status = 'failed'
          yield event
        }
      } finally {
        if (pluginContext && (status === 'completed' || status === 'incomplete')) pluginContext.accept()
        try {
          await runAgentLifecycleHooks({ ...facts, event: 'PostModelRequest', payload: { ...facts.payload, status: request.signal.aborted ? 'cancelled' : status } })
        } catch (hookError) {
          console.warn('[AgentHookTurn] PostModelRequest hook failed after model stream settled:', hookError)
        }
      }
    },
  }
}
