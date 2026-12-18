// SPDX-License-Identifier: MPL-2.0
import type { HarnessExternalContext, HarnessModelRequest } from '@hongbaoshu/harness-core'

export const SESSION_PREFIX_EXTERNAL_CONTEXT_PLACEMENT = 'session_prefix' as const
export const FORK_PREFIX_EXTERNAL_CONTEXT_PLACEMENT = 'fork_prefix' as const
export const SHARED_SESSION_PREFIX_CACHE_SCOPE = 'shared' as const
export const INSTANCE_SESSION_PREFIX_CACHE_SCOPE = 'instance' as const

const EMPTY_EXTERNAL_CONTEXT: readonly HarnessExternalContext[] = Object.freeze([])
const EMPTY_POSITIONED_CONTEXT: ReadonlyMap<number, readonly HarnessExternalContext[]> = new Map()

/** A wire adapter can coalesce several raw tool results into a single transaction. Emit only at its boundaries. */
export function createExternalContextCursor(
  groups: ReadonlyMap<number, readonly HarnessExternalContext[]>,
  append: (entries: readonly HarnessExternalContext[]) => void,
) {
  const indices = [...groups.keys()].sort((left, right) => left - right)
  let next = 0
  return (beforeMessageIndex: number) => {
    while (next < indices.length && indices[next]! <= beforeMessageIndex) {
      append(groups.get(indices[next]!)!)
      next++
    }
  }
}

function readForkMessageIndex(entry: Readonly<HarnessExternalContext>): number | undefined {
  if (entry.metadata?.placement !== FORK_PREFIX_EXTERNAL_CONTEXT_PLACEMENT) {
    return undefined
  }
  const index = entry.metadata.forkMessageIndex
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
    ? index
    : undefined
}

/**
 * Identifies session-stable reference contexts (e.g. project memory, workspace
 * AGENTS.md, child-agent runtime identity) that must stay anchored at the
 * conversation prefix rather than sliding past historical turns on each new
 * user message.
 */
export function isSessionPrefixExternalContext(
  entry: Readonly<HarnessExternalContext>,
): boolean {
  if (readForkMessageIndex(entry) !== undefined) {
    return false
  }
  if (entry.metadata?.placement === SESSION_PREFIX_EXTERNAL_CONTEXT_PLACEMENT) {
    return true
  }
  if (entry.id === 'project-memory' && entry.metadata?.source === 'project-memory') {
    return true
  }
  if (
    entry.id === 'workspace-agents-instructions'
    && entry.metadata?.source === 'workspace-agents-instructions'
  ) {
    return true
  }
  if (typeof entry.id === 'string' && entry.id.startsWith('agent-identity:')) {
    return true
  }
  return false
}

export function isInstanceSessionPrefixExternalContext(
  entry: Readonly<HarnessExternalContext>,
): boolean {
  if (!isSessionPrefixExternalContext(entry)) {
    return false
  }
  if (entry.metadata?.cacheScope === INSTANCE_SESSION_PREFIX_CACHE_SCOPE) {
    return true
  }
  return typeof entry.id === 'string' && entry.id.startsWith('agent-identity:')
}

export function partitionHarnessExternalContext(
  contexts: readonly HarnessExternalContext[],
  timeline?: HarnessModelRequest['messageTimeline'],
  turn?: Pick<HarnessModelRequest, 'messages' | 'turnStartMessageIndex'>,
): Readonly<{
  sessionPrefix: readonly HarnessExternalContext[]
  sharedSessionPrefix: readonly HarnessExternalContext[]
  instanceSessionPrefix: readonly HarnessExternalContext[]
  forkPrefix: ReadonlyMap<number, readonly HarnessExternalContext[]>
  turnScoped: readonly HarnessExternalContext[]
  stepContext: ReadonlyMap<number, readonly HarnessExternalContext[]>
}> {
  if (contexts.length === 0) {
    return Object.freeze({
      sessionPrefix: EMPTY_EXTERNAL_CONTEXT,
      sharedSessionPrefix: EMPTY_EXTERNAL_CONTEXT,
      instanceSessionPrefix: EMPTY_EXTERNAL_CONTEXT,
      forkPrefix: EMPTY_POSITIONED_CONTEXT,
      turnScoped: EMPTY_EXTERNAL_CONTEXT,
      stepContext: EMPTY_POSITIONED_CONTEXT,
    })
  }
  const sharedSessionPrefix: HarnessExternalContext[] = []
  const instanceSessionPrefix: HarnessExternalContext[] = []
  const forkPrefix = new Map<number, HarnessExternalContext[]>()
  const turnScoped: HarnessExternalContext[] = []
  const stepContext = new Map<number, HarnessExternalContext[]>()
  for (const entry of contexts) {
    // Runtime state precedes the current user input. The default turn-scoped position follows that input.
    if (turn && entry.metadata?.pluginContext && entry.metadata.placement === 'runtime-context') {
      const end = turn.turnStartMessageIndex ?? turn.messages.length
      let index = end
      while (index > 0 && turn.messages[index - 1]?.role !== 'user') index--
      const start = Math.max(0, index - 1)
      const group = stepContext.get(start)
      if (group) group.push(entry)
      else stepContext.set(start, [entry])
      continue
    }
    if (entry.metadata?.placement === 'model_step') {
      const { sourceMessageCount, projectedMessageIndex } = entry.metadata
      const index = timeline && typeof sourceMessageCount === 'number' && Number.isSafeInteger(sourceMessageCount) && sourceMessageCount >= 0
        ? timeline.project(sourceMessageCount) : projectedMessageIndex
      if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
        const existing = stepContext.get(index)
        if (existing) existing.push(entry)
        else stepContext.set(index, [entry])
        continue
      }
    }
    const candidateForkIndex = readForkMessageIndex(entry)
    if (candidateForkIndex !== undefined) {
      const entries = forkPrefix.get(candidateForkIndex)
      if (entries) entries.push(entry)
      else forkPrefix.set(candidateForkIndex, [entry])
    } else if (isSessionPrefixExternalContext(entry)) {
      if (isInstanceSessionPrefixExternalContext(entry)) {
        instanceSessionPrefix.push(entry)
      } else {
        sharedSessionPrefix.push(entry)
      }
    } else {
      turnScoped.push(entry)
    }
  }
  const frozenShared = sharedSessionPrefix.length === 0
    ? EMPTY_EXTERNAL_CONTEXT
    : Object.freeze(sharedSessionPrefix)
  const frozenInstance = instanceSessionPrefix.length === 0
    ? EMPTY_EXTERNAL_CONTEXT
    : Object.freeze(instanceSessionPrefix)
  const sessionPrefix = frozenShared.length === 0
    ? frozenInstance
    : frozenInstance.length === 0
      ? frozenShared
      : Object.freeze([...frozenShared, ...frozenInstance])
  return Object.freeze({
    sessionPrefix,
    sharedSessionPrefix: frozenShared,
    instanceSessionPrefix: frozenInstance,
    forkPrefix,
    turnScoped: turnScoped.length === 0 ? EMPTY_EXTERNAL_CONTEXT : Object.freeze(turnScoped),
    stepContext,
  })
}
