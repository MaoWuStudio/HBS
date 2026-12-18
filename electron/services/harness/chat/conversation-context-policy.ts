// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  CONVERSATION_CONTEXT_POLICY_KEY,
  isConversationInputBudget,
  readConversationInputBudgetPolicy,
  resolveConversationInputBudget,
  resolveConversationAutoCompactTrigger,
  type ContextPolicyErrorCode,
  type ContextPolicySelection,
  type ContextPolicySnapshot,
  type ContextPolicyTargetInput,
  type ContextPolicyUpdateInput,
} from '@shared/chat/conversationContextPolicy'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import { createSessionExecutionRoute, readSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { getDb, getSessionByIdFromDatabase, type DbSession } from '../../persistence/database/app-database'
import { patchMainSessionMetadataFieldsInDatabase } from '../../persistence/database/session-metadata-write'
import { resolveApiProviderConfig } from '../../chat/providers/api-provider-config'
import { loadConfig } from '../../config/config-store'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { resolveMainDispatchContextWindowCapability } from '../../providers/capabilities/main-context-capability-resolution'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { resolveSessionRuntimeAssembly } from '../agents/agent-runtime-assembly'
import { resolveSessionRuntimeContextPolicy } from '../agents/agent-runtime-context-policy'

export class ContextPolicyError extends Error {
  constructor(readonly code: ContextPolicyErrorCode, message: string) { super(message) }
}

function resolveCapability(selection: ContextPolicySelection): ContextWindowCapability {
  const route = resolveExecutionRoute(selection)
  if (!route) return { status: 'unknown', tokens: 0, source: 'unknown' }
  if (route.kind !== 'direct_model') throw new ContextPolicyError('unsupported', 'This execution route does not use the HBS conversation input budget.')
  const appConfig = loadConfig()
  const config = appConfig.providers[route.providerId]
  let credentialBaseUrl: string | undefined
  try {
    credentialBaseUrl = resolveApiProviderConfig(route.providerId, route.modelId, appConfig)?.baseUrl
  } catch {
    credentialBaseUrl = undefined
  }
  const baseUrl = resolveProviderRouteBaseUrl(route.providerId, credentialBaseUrl ?? config?.baseUrl)
  return resolveMainDispatchContextWindowCapability({ executionRoute: route, modelId: route.modelId, canonicalBaseUrl: baseUrl,
    protocolConfig: config,
    endpointScopedOverrides: resolveEndpointScopedContextWindowOverrides(config, baseUrl) })
}

/** Session metadata remains the sole durable authority; bindings do not copy budgets. */
export class ConversationContextPolicyService {
  private readonly listeners = new Set<(event: Readonly<{ sessionId: string }>) => void>()
  private readonly bindings = new Map<string, Readonly<{ owner: number; target: ContextPolicyTargetInput }>>()
  constructor(
    private readonly database: () => Database.Database = getDb,
    private readonly capability: (selection: ContextPolicySelection) => ContextWindowCapability = resolveCapability,
  ) {}

  subscribe(listener: (event: Readonly<{ sessionId: string }>) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  bind(owner: number, target: ContextPolicyTargetInput): ContextPolicySnapshot {
    if (!target.sessionId) throw new ContextPolicyError('invalid_input', 'Prepare a conversation draft before opening its context editor.')
    const snapshot = this.read(target)
    const bindingId = randomUUID()
    this.bindings.set(bindingId, Object.freeze({ owner, target: Object.freeze({ ...target, selection: Object.freeze({ ...target.selection }) }) }))
    return Object.freeze({ ...snapshot, bindingId })
  }

  resolveBinding(owner: number, bindingId: string): ContextPolicyTargetInput {
    const binding = this.bindings.get(bindingId)
    if (!binding || binding.owner !== owner) throw new ContextPolicyError('not_found', 'This context binding is no longer available.')
    this.read(binding.target)
    return binding.target
  }

  releaseBinding(owner: number, bindingId: string): void {
    if (this.bindings.get(bindingId)?.owner === owner) this.bindings.delete(bindingId)
  }

  releaseOwner(owner: number): void {
    for (const [id, binding] of this.bindings) if (binding.owner === owner) this.bindings.delete(id)
  }

  read(input: Readonly<ContextPolicyTargetInput>): ContextPolicySnapshot {
    const session = input.sessionId ? getSessionByIdFromDatabase(this.database(), input.sessionId) : null
    if (input.sessionId && !session) throw new ContextPolicyError('not_found', 'The conversation is no longer available.')
    return this.project(input, session)
  }

  update(input: Readonly<ContextPolicyUpdateInput>): ContextPolicySnapshot {
    if (!input.sessionId || !isConversationInputBudget(input.inputBudgetTokens)) throw new ContextPolicyError('invalid_input', 'Choose a positive whole-token budget, or restore automatic mode.')
    const database = this.database()
    const result = database.transaction(() => {
      const session = getSessionByIdFromDatabase(database, input.sessionId!)
      if (!session) throw new ContextPolicyError('not_found', 'The conversation is no longer available.')
      const previous = readConversationInputBudgetPolicy(session.metadata)
      patchMainSessionMetadataFieldsInDatabase(database, input.sessionId!, { set: {
        [CONVERSATION_CONTEXT_POLICY_KEY]: { ...previous, revision: randomUUID(), inputBudgetTokens: input.inputBudgetTokens },
      } }, { assertCurrentMetadata: (metadata) => {
        if (this.project(input, { ...session, metadata }).revision !== input.expectedRevision) throw new ContextPolicyError('conflict', 'The conversation policy or selected model changed. Refresh before applying this value.')
      } })
      return this.read(input)
    }).immediate()
    for (const listener of this.listeners) {
      try { listener(Object.freeze({ sessionId: input.sessionId })) } catch (error) { console.error('[Context policy] Observer failed:', error) }
    }
    return result
  }

  private project(input: Readonly<ContextPolicyTargetInput>, session: DbSession | null): ContextPolicySnapshot {
    const metadata = session?.metadata ?? null
    const sessionTitle = session?.title ?? null
    const provisional = readSessionProvisionalMetadata(session)
    if (provisional && provisional.ownerToken !== input.provisionalOwnerToken) throw new ContextPolicyError('not_found', 'The draft is no longer owned by this view.')
    const policy = readConversationInputBudgetPolicy(metadata)
    const preferred = input.followSessionModel ? createSessionExecutionRoute({
      backendType: metadata?.preferredBackendType, apiProvider: metadata?.preferredApiProvider,
      model: metadata?.preferredModelId, selectionId: metadata?.preferredModelId,
    }) ?? readSessionExecutionRoute(metadata ? { ...metadata } : null) : null
    const selection = preferred ? { backendType: preferred.backendType, apiProvider: preferred.apiProvider, model: preferred.model } : input.selection
    const capacity = this.capability(selection)
    const hasScene = metadata?.sessionProfile === 'extension-agent' || metadata?.workspaceSlot !== undefined || metadata?.extensionAssistantApp !== undefined || metadata?.preferredWorkspaceCollectionId !== undefined
    const assembly = hasScene && input.sessionId ? resolveSessionRuntimeAssembly(input.sessionId, { metadata, persistMetadata: false, route: selection }) : null
    const compaction = (assembly?.runtimeContextPolicy ?? resolveSessionRuntimeContextPolicy(loadConfig(), metadata ?? {})).compaction
    const trigger = resolveConversationAutoCompactTrigger(capacity, policy.inputBudgetTokens)
    const revision = createHash('sha256').update(JSON.stringify({
      sessionId: input.sessionId, policy: policy.revision, selection, capacity, compaction,
      preferredModelId: metadata?.preferredModelId, preferredApiProvider: metadata?.preferredApiProvider, preferredBackendType: metadata?.preferredBackendType,
    })).digest('hex')
    return Object.freeze({ bindingId: null, sessionId: input.sessionId, sessionTitle, scope: !input.sessionId || provisional ? 'draft' : 'session', revision,
      inputBudgetTokens: policy.inputBudgetTokens, effectiveInputBudgetTokens: resolveConversationInputBudget(capacity, policy.inputBudgetTokens) ?? null,
      modelCapacityTokens: capacity.status === 'known' ? capacity.tokens : null, modelCapacitySource: capacity.source,
      autoCompactTriggerTokens: trigger ?? null, automaticCompaction: trigger !== undefined && compaction?.enabled !== false && (compaction?.mode ?? 'host_summary') === 'host_summary',
      modelId: selection.model ?? null, appliesFrom: 'next_turn' })
  }
}

export const conversationContextPolicy = new ConversationContextPolicyService()
