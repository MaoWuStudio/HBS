// SPDX-License-Identifier: MPL-2.0
import { noteCredentialSubmission } from '../persistence/agent-usage-observer'
import { modelInputIssue } from '../providers/capabilities/model-execution-policy'
import { createHash } from 'node:crypto'
import { vertexCredentialContinuationMatcher } from '../providers/google-generate-content/continuation'
import type { HarnessModel, HarnessModelEvent, HarnessModelMessage, HarnessModelRequest, HarnessProviderContinuation } from '@hongbaoshu/harness-core'
import type { ProviderConfig } from './types'
import type { HarnessCoreModelDispatchLease } from './provider-manager-harness-core-model'
import { inheritProviderRequestFailure, readProviderRequestFailure } from '../providers/protocol/provider-request-failure'
import { hasProviderOutput } from '../providers/protocol/provider-request-lifecycle'
import { observeProjectedProviderRequestManifests } from '../providers/protocol/provider-request-manifest-observer'

export interface ProviderCredentialSelection {
  readonly credentialId: string
  /** Only for confirmed credit exhaustion in this sampling. Auth and throttling remain per key. */
  readonly sharedQuotaCredentialIds?: readonly string[]
  readonly reason: 'fixed' | 'sticky' | 'preferred' | 'round_robin' | 'low_quota' | 'all_low' | 'unavailable'
  readonly config: ProviderConfig
  /** Retain untagged history on an unchanged fixed/single legacy route only. */
  readonly preserveLegacyContinuations?: boolean
}

/** Main-only port. The pool service alone owns policy, assignments and health. */
export interface ProviderCredentialRouting {
  /** True only when the admitted API-key route is pinned to one static key (no rotation/failover). */
  readonly staticSingleCredential?: boolean
  onSampling?(): void
  /** Request-local observation, including credentials exhausted inside this sampling. */
  onFailure?(config: ProviderConfig, event: Extract<HarnessModelEvent, { type: 'error' }>): void
  select(exclude: readonly string[]): ProviderCredentialSelection | null
  selectForLegacyContinuation?(exclude: readonly string[]): ProviderCredentialSelection | null
  unavailable?(): { retryAt?: number }
}

const CONTINUATION_SCOPE = 'hbsCredentialScope'

const selectedScopes = new WeakMap<object, string>()
export function bindDirectCredentialScope(lease: HarnessCoreModelDispatchLease, config: ProviderConfig): HarnessCoreModelDispatchLease {
  const model = lease.model
  if (!model) return lease
  const scope = credentialScope(config)
  return { ...lease, model: {
    get capabilities() { return model.capabilities },
    releaseTurn: (id, turn) => model.releaseTurn?.(id, turn),
    stream(request) {
      selectedScopes.set(request.cacheHint, scope)
      return model.stream(request)
    },
  } }
}

export function sampledCredentialScope(cacheHint: object) {
  return selectedScopes.get(cacheHint)
}

export function credentialScope(config: Readonly<ProviderConfig>): string {
  return createHash('sha256').update(JSON.stringify([
    config.provider, config.baseUrl ?? null, config.model ?? null,
    config.oauthCredentials ? ['oauth', config.oauthCredentials.credentialId] : ['api', config.apiKey, config.authToken],
  ])).digest('hex')
}

function isUntaggedLegacyContinuation(continuation: HarnessProviderContinuation): boolean {
  return continuation.data[CONTINUATION_SCOPE] === undefined && continuation.data.hbsProviderOwnerIdentity === undefined
}

function canForwardContinuation(continuation: HarnessProviderContinuation, scope: string, ownerIdentity?: string, preserveLegacy = false): boolean {
  if (continuation.data[CONTINUATION_SCOPE] !== undefined) return continuation.data[CONTINUATION_SCOPE] === scope
  // Non-pool model leases carry the exact Host-issued owner proof. Preserve
  // these continuations even though they have no credential-scope tag.
  // Untagged legacy data keeps its pre-pool fixed-route behavior when no
  // credential switch is attempted. This does not add historical owner proof.
  if (isUntaggedLegacyContinuation(continuation)) return preserveLegacy
  return ownerIdentity !== undefined && continuation.data.hbsProviderOwnerIdentity === ownerIdentity
}

function requestForCredential(request: HarnessModelRequest, scope: string, config: ProviderConfig, ownerIdentity?: string, preserveLegacy = false): HarnessModelRequest {
  const matchesVertex = vertexCredentialContinuationMatcher(config, request.modelId)
  // A projection only: Core keeps the original history, including opaque state.
  // Never carry another account's encrypted reasoning/native item ids to the wire.
  const messages: HarnessModelMessage[] = []
  const boundaries: number[] = [0]
  for (const message of request.messages) {
    if (!message.providerContinuation || matchesVertex?.(message.providerContinuation)
      || canForwardContinuation(message.providerContinuation, scope, ownerIdentity, preserveLegacy)) {
      messages.push(message)
    } else {
      const { providerContinuation: _continuation, ...portable } = message
      // A completed assistant may consist solely of the original owner's native state.
      if (portable.role !== 'assistant' || portable.toolCalls?.length || portable.toolResult
        || portable.content.some(part => part.type !== 'text' || part.text.length > 0)) {
        messages.push(Object.freeze(portable))
      }
    }
    boundaries.push(messages.length)
  }
  Object.freeze(messages)
  const omitted = request.messages.length - messages.length
  if (!omitted) return Object.freeze({ ...request, messages })

  // Context placements and cache boundaries count messages, including the end position.
  const project = (index: number) => boundaries[index] ?? (index > request.messages.length ? index - omitted : index)
  const timeline = request.messageTimeline
  const prefixLength = project(request.cacheHint.stablePrefixMessageCount)
  return Object.freeze({
    ...request, messages,
    cacheHint: prefixLength === request.cacheHint.stablePrefixMessageCount
      ? request.cacheHint : Object.freeze({ ...request.cacheHint, stablePrefixMessageCount: prefixLength }),
    ...(request.turnStartMessageIndex === undefined ? {} : { turnStartMessageIndex: project(request.turnStartMessageIndex) }),
    ...(timeline && { messageTimeline: { sourceMessageCount: timeline.sourceMessageCount, project: (count: number) => project(timeline.project(count)) } }),
    context: Object.freeze(request.context.map(entry => {
      const meta = entry.metadata
      const key = meta?.placement === 'fork_prefix' ? 'forkMessageIndex' : meta?.placement === 'model_step' ? 'projectedMessageIndex' : undefined
      const index = key && meta?.[key]
      if (!key || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return entry
      return { ...entry, metadata: { ...meta, [key]: project(index) } }
    })),
  })
}

function unavailable(message = 'No enabled credential with available quota can serve this request. Check the selected credential or quota and continue when ready.', retryAt?: number): HarnessModelEvent {
  return { type: 'error', code: retryAt === undefined ? 'provider_credentials_unavailable' : 'provider_quota_wait',
    message, retryable: retryAt !== undefined,
    ...(retryAt === undefined ? {} : { retryAfterMs: Math.max(0, retryAt - Date.now()) }),
  }
}

function unavailableMetadata(provider: string, credentialId?: string): HarnessModelEvent {
  return { type: 'metadata', replaySafe: true, metadata: {
    providerStats: { source: 'provider_credential_routing', provider, phase: 'request', status: 'unavailable', reasonCode: 'unavailable' },
    providerCredentialRouting: { provider, reason: 'unavailable', ...(credentialId === undefined ? {} : { credentialId }) },
  } }
}

/** A turn owns this route; each individual sampling owns a fresh immutable lease. */
export function createCredentialRoutedHarnessLease(input: {
  provider: string
  initialLease: HarnessCoreModelDispatchLease
  routing: ProviderCredentialRouting
  acceptsRequest: (request: HarnessModelRequest) => boolean
  acquire: (config: ProviderConfig) => HarnessCoreModelDispatchLease
}): HarnessCoreModelDispatchLease {
  const capabilities = input.initialLease.model?.capabilities
  const toolCallReferenceProtocol = input.initialLease.toolCallReferenceProtocol
  input.initialLease.release()
  let released = false
  const controllers = new Set<AbortController>()
  // Upstream advice belongs to this admitted route/model/material. It is not
  // global credential health and does not block another session or model.
  const retryDeadlines = new Map<string, { until: number; error: Extract<HarnessModelEvent, { type: 'error' }> }>()
  const sampledTurns = new Map<string, { sessionId: string; turnId: string; owners: Map<string | HarnessModel, HarnessModel> }>()
  const releaseTurn = (sessionId: string, turnId: string) => {
    const key = JSON.stringify([sessionId, turnId])
    const sampled = sampledTurns.get(key)
    if (!sampled) return
    sampledTurns.delete(key)
    for (const owner of sampled.owners.values()) owner.releaseTurn?.(sessionId, turnId)
  }
  const model: HarnessModel = Object.freeze({
    ...(capabilities === undefined ? {} : { capabilities }),
    releaseTurn,
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      if (released) {
        yield { type: 'error', code: 'harness_core_model_lease_released', message: 'The model route lease was released.', retryable: false }
        return
      }
      if (!input.acceptsRequest(request)) {
        yield { type: 'error', code: 'harness_core_model_boundary_rejected', message: 'The request does not match its admitted session and model.', retryable: false }
        return
      }
      const controller = new AbortController()
      const relayAbort = () => controller.abort(request.signal.reason)
      request.signal.addEventListener('abort', relayAbort, { once: true })
      if (request.signal.aborted) relayAbort()
      controllers.add(controller)
      const excluded: string[] = []
      const routingEvents: HarnessModelEvent[] = []
      let selectedCredentialId: string | undefined
      let failure: Extract<HarnessModelEvent, { type: 'error' }> | undefined
      let recoverableFailure: Extract<HarnessModelEvent, { type: 'error' }> | undefined
      const pendingNative = request.messages.at(-1)?.providerContinuation
      const pinLegacy = pendingNative?.data.stopReason === 'pause_turn' && isUntaggedLegacyContinuation(pendingNative)
      try {
        while (!controller.signal.aborted) {
          const selected = pinLegacy && input.routing.selectForLegacyContinuation
            ? input.routing.selectForLegacyContinuation(excluded) : input.routing.select(excluded)
          if (!selected || excluded.includes(selected.credentialId)) {
            // Core alone schedules retries. These diagnostics are not Provider
            // output, and must not poison its safe pre-output recovery boundary.
            for (const event of routingEvents) yield event
            yield unavailableMetadata(input.provider, selectedCredentialId)
            const retryAt = input.routing.unavailable?.().retryAt
            yield recoverableFailure ?? failure ?? unavailable(retryAt === undefined ? undefined : 'The selected credential quota is exhausted until its upstream reset time.', retryAt)
            return
          }
          selectedCredentialId = selected.credentialId
          const scope = credentialScope(selected.config)
          const deadlineKey = JSON.stringify([selected.credentialId, scope])
          const deadline = retryDeadlines.get(deadlineKey)
          const now = Date.now()
          if (deadline && deadline.until > now) {
            excluded.push(selected.credentialId)
            const delayed = inheritProviderRequestFailure({ ...deadline.error, retryAfterMs: deadline.until - now }, deadline.error)
            if (!recoverableFailure || delayed.retryAfterMs! < (recoverableFailure.retryAfterMs ?? 0)) recoverableFailure = delayed
            continue
          }
          retryDeadlines.delete(deadlineKey)
          const lease = input.acquire(selected.config)
          if (!lease.model) {
            lease.release()
            yield unavailableMetadata(input.provider, selectedCredentialId)
            yield unavailable(lease.error?.content ?? 'The selected provider owner could not be acquired. Retry the sampling.')
            return
          }
          if (pendingNative?.data.stopReason === 'pause_turn'
              && !canForwardContinuation(pendingNative, scope, lease.ownerIdentity, selected.preserveLegacyContinuations)) {
            lease.release()
            yield unavailableMetadata(input.provider, selectedCredentialId)
            yield { type: 'error', code: 'provider_credential_continuation_unavailable', message: 'The pending provider action cannot move to another credential. Restore its original credential and choose fixed/manual selection to resume; the original history is retained.', retryable: false }
            return
          }
          let outputObserved = false
          let retry = false
          let detachManifestObserver: (() => void) | undefined
          try {
            if (lease.model.releaseTurn) {
              // Each sample releases its dispatch lease. Keep the exact turn
              // cleanup port for every owner that participated in this turn.
              const key = JSON.stringify([request.sessionId, request.turnId])
              const sampled = sampledTurns.get(key) ?? { sessionId: request.sessionId, turnId: request.turnId, owners: new Map() }
              sampled.owners.set(lease.ownerIdentity ?? lease.model, lease.model)
              sampledTurns.set(key, sampled)
            }
            routingEvents.push({ type: 'metadata', replaySafe: true, metadata: { providerStats: {
              source: 'provider_credential_routing', provider: selected.config.provider,
              phase: 'request', status: 'selected', reasonCode: excluded.length ? 'failover' : selected.reason,
            }, providerCredentialRouting: {
              provider: selected.config.provider,
              credentialId: selected.credentialId,
              reason: excluded.length ? 'failover' : selected.reason,
              ...(lease.ownerIdentity ? { ownerIdentity: lease.ownerIdentity } : {}),
            } } })
            const projected = requestForCredential({ ...request, signal: controller.signal }, scope, selected.config, lease.ownerIdentity, selected.preserveLegacyContinuations)
            detachManifestObserver = observeProjectedProviderRequestManifests(request.cacheHint, projected.cacheHint)
            const issue = modelInputIssue(selected.config, projected)
            if (issue) {
              yield { type: 'error', code: issue, message: 'The selected credential does not permit this input (' + issue + ').', retryable: false }
              return
            }
            selectedScopes.set(request.cacheHint, scope)
            input.routing.onSampling?.()
            noteCredentialSubmission(request)
            for await (const event of lease.model.stream(projected)) {
              if (controller.signal.aborted) return
              if (event.type === 'error') {
                input.routing.onFailure?.(selected.config, event)
                const upstream = readProviderRequestFailure(event)
                if (event.retryable && event.retryAfterMs !== undefined && event.retryAfterMs > 0 && !controller.signal.aborted) {
                  retryDeadlines.set(deadlineKey, { until: Date.now() + event.retryAfterMs, error: event })
                }
                if (upstream && ([401, 402, 403, 429].includes(upstream.status) || upstream.kind === 'billing')) {
                  if (!outputObserved && !upstream.activityObserved && !upstream.preventFailover && !controller.signal.aborted) {
                    excluded.push(selected.credentialId)
                    if (upstream.sharedQuotaExhausted && selected.sharedQuotaCredentialIds) {
                      excluded.push(...selected.sharedQuotaCredentialIds)
                    }
                    failure = event
                    if (event.retryable && (!recoverableFailure || (event.retryAfterMs ?? 0) < (recoverableFailure.retryAfterMs ?? 0))) recoverableFailure = event
                    retry = true
                    break
                  }
                }
              }
              // Diagnostics must not turn a pre-output network/overflow failure
              // into emitted output in Core's normal recovery logic.
              if (event.type === 'done' || event.type === 'steering' || hasProviderOutput(event)) {
                outputObserved = true
                for (const routingEvent of routingEvents.splice(0)) yield routingEvent
              }
              yield event.type === 'provider_continuation'
                ? { ...event, continuation: { ...event.continuation, data: { ...event.continuation.data, [CONTINUATION_SCOPE]: scope } } }
                : event
            }
          } finally {
            detachManifestObserver?.()
            lease.release()
          }
          if (!retry) return
        }
      } finally {
        request.signal.removeEventListener('abort', relayAbort)
        controllers.delete(controller)
      }
    },
  })
  return Object.freeze({
    // Deliberately no turn-level ownerIdentity: each request publishes its actual owner.
    ...(toolCallReferenceProtocol === undefined ? {} : { toolCallReferenceProtocol }),
    model,
    release: () => {
      if (released) return
      released = true
      retryDeadlines.clear()
      for (const controller of controllers) controller.abort()
      for (const { sessionId, turnId } of sampledTurns.values()) releaseTurn(sessionId, turnId)
    },
  })
}
