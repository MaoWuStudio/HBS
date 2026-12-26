// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'crypto'
import type { AIProvider, ChatParams, ChatChunk } from './types'
import { createProviderManagerBoundaryErrorStream } from './provider-manager-route-boundary'
import { getCapabilityBroker } from './capability-broker'
import { runVcrAsyncIterable } from '../providers/testing/provider-vcr-harness'
import { projectProviderTurnSettlementEvent, projectProviderTurnSettlementFromEvents } from './provider-turn-settlement'
import { RecoveryPolicyError } from '@shared/runtime/recoveryPolicy'
import { projectRuntimePromptMessagesForProviderVision } from '@shared/runtime/context/runtimePromptImage'
import type { ProviderTurnSettlementEvent } from '@shared/providers/providerTurnSettlementContract'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import { RuntimeCapabilityExecutionReceiptRegistry } from './runtime-capability-execution-receipt'
import { isSameExecutionRoute, type ExternalAgentExecutionRoute } from '@shared/providers/executionRoute'
import { readClaudeCodeRuntimeConfig } from '@shared/providers/externalAgentRuntimeConfig'
import { revalidateExternalAgentMainWorkspaceBinding } from '../providers/cli/external-agent-workspace-binding'
import {
  CLAUDE_PERSISTENT_PROVIDER_NAME,
  sameHostWorkspacePath,
  stripHostExecutionReceiptsForVcr,
  type ProviderDispatchCloser,
  warnClaudePersistentManager,
  providerBridgeVcrRequest,
  wrapReservedProviderDispatchStream,
  bindProviderRuntimeCapabilityChunkToHost,
} from './provider-manager-routing'

interface DispatchOwner {
  readonly provider: AIProvider
  reserveProvider(provider: AIProvider, sessionId?: string): () => void
  registerDispatch(closer: ProviderDispatchCloser): () => void
  replacePersistentProvider(provider: AIProvider, params: ChatParams): AIProvider | undefined
}

/** Host-only CLI dispatch. Native models are acquired through Harness Core leases. */
export class ExternalAgentDispatch {
  protected readonly dispatchId = randomUUID()
  protected readonly controller = new AbortController()
  protected readonly runtimeExecutionReceipts = new RuntimeCapabilityExecutionReceiptRegistry()
  private readonly activeProviders = new Set<AIProvider>()

  constructor(private readonly input: Readonly<DispatchOwner>) {}

  dispatch(params: ChatParams, configuredRoute: ExternalAgentExecutionRoute): AsyncGenerator<ChatChunk> {
    const dispatchSessionId = typeof params.sessionId === 'string' && params.sessionId.trim()
      ? params.sessionId
      : undefined
    if (
      params.hostExecutionRoute
      && !isSameExecutionRoute(params.hostExecutionRoute, configuredRoute)
    ) {
      return createProviderManagerBoundaryErrorStream('provider_execution_route_mismatch')
    }
    const externalAgentWorkspaceBinding = dispatchSessionId
      && revalidateExternalAgentMainWorkspaceBinding(params.hostWorkspaceBinding)
      && params.hostWorkspaceBinding.sessionId === dispatchSessionId
      && typeof params.hostWorkspacePath === 'string'
      && typeof params.cwd === 'string'
      && sameHostWorkspacePath(params.hostWorkspacePath, params.cwd)
      && sameHostWorkspacePath(params.hostWorkspaceBinding.canonicalPath, params.hostWorkspacePath)
      ? params.hostWorkspaceBinding
      : undefined
    if (!externalAgentWorkspaceBinding) {
      return createProviderManagerBoundaryErrorStream('external_agent_workspace_binding_required')
    }
    const {
      hostRuntimeCapabilityExecutor: _untrustedHostExecutor,
      hostOpenAIResponsesProviderTranscript: _untrustedOpenAIResponsesProviderTranscript,
      hostDirectApiUserTurnBoundary: _untrustedDirectApiUserTurnBoundary,
      hostDirectToolRequestBoundaryId: _untrustedDirectToolRequestBoundaryId,
      hostDirectApiMutationPolicy: _untrustedDirectApiMutationPolicy,
      hostExecutionContext: _hostExecutionContext,
      hostTurnPermissionState: _hostTurnPermissionState,
      hostNativeToolExecutionContext: _untrustedHostNativeToolExecutionContext,
      hostWorkspaceBinding: _untrustedHostWorkspaceBinding,
      ...providerBaseParams
    } = params
    return this.start({
      ...providerBaseParams,
      sessionId: dispatchSessionId,
      cwd: externalAgentWorkspaceBinding.canonicalPath,
      hostWorkspacePath: externalAgentWorkspaceBinding.canonicalPath,
      hostWorkspaceBinding: externalAgentWorkspaceBinding,
      mcpServerAssets: undefined,
      allowedTools: [],
      capabilityEntries: [],
    })
  }

  /** Keep cancellation, reservations and settlement paired even for an unstarted iterator. */
  protected start(params: ChatParams, resources?: {
    seal(): void
    close(): void
    cancel(): void
  }): AsyncGenerator<ChatChunk> {
    const { provider } = this.input
    const { dispatchId, controller: dispatchController } = this
    const { signal: dispatchSignal, sessionId: dispatchSessionId } = params
    const effectiveParams: ChatParams = { ...params, signal: dispatchController.signal }
    const frozenCapabilityEntries = params.capabilityEntries ?? []
    let dispatchClosed = false
    let dispatchIterationStarted = false
    let releaseUnstartedReservation = () => {}
    let detachDispatchSignal: (() => void) | undefined
    const dispatchCloser: ProviderDispatchCloser = {
      dispatchId,
      sessionId: dispatchSessionId,
      seal: () => {
        resources?.seal()
      },
      cancel: () => {
        if (dispatchClosed) return
        resources?.seal()
        dispatchController.abort()
        for (const active of this.activeProviders) active.stop(dispatchSessionId)
        resources?.cancel()
        if (!dispatchIterationStarted) dispatchCloser.close()
      },
      close: () => {
        if (dispatchClosed) return
        dispatchClosed = true
        resources?.seal()
        detachDispatchSignal?.()
        detachDispatchSignal = undefined
        this.runtimeExecutionReceipts.discardDispatch(dispatchId)
        resources?.close()
        if (!dispatchIterationStarted) releaseUnstartedReservation()
      },
    }
    if (dispatchSignal) {
      const cancelDispatch = () => dispatchCloser.cancel()
      dispatchSignal.addEventListener('abort', cancelDispatch, { once: true })
      detachDispatchSignal = () => dispatchSignal.removeEventListener('abort', cancelDispatch)
      if (dispatchSignal.aborted) dispatchCloser.cancel()
    }
    if (dispatchSessionId) {
      getCapabilityBroker().recordToolSurfaceRoutingTrace(dispatchSessionId, effectiveParams.toolSurfaceRoutingTrace)
      getCapabilityBroker().recordProviderTurnSettlementProjection(dispatchSessionId, undefined)
    }
    // Reserve the immutable provider owner synchronously, before the returned
    // async generator is first advanced. A concurrent reconfiguration can now
    // never mutate or destroy the captured wire owner in that gap.
    const releaseProvider = this.input.reserveProvider(provider, dispatchSessionId)
    this.activeProviders.add(provider)
    const unregisterDispatch = this.input.registerDispatch(dispatchCloser)
    let unstartedReservationReleased = false
    releaseUnstartedReservation = () => {
      if (unstartedReservationReleased || dispatchIterationStarted) return
      unstartedReservationReleased = true
      unregisterDispatch()
      this.activeProviders.delete(provider)
      releaseProvider()
    }
    if (dispatchClosed) releaseUnstartedReservation()
    const stream = this.streamCapturedProviderDispatch({
      provider,
      effectiveParams,
      frozenCapabilityEntries,
      dispatchSessionId,
      dispatchCloser,
      releaseProvider,
      unregisterDispatch,
    })
    return wrapReservedProviderDispatchStream(stream, {
      start: () => {
        if (dispatchClosed || unstartedReservationReleased) return false
        dispatchIterationStarted = true
        return true
      },
      abandonBeforeStart: () => {
        dispatchCloser.cancel()
        dispatchCloser.close()
      },
      cancel: () => dispatchCloser.cancel(),
    })
  }

  private async *streamCapturedProviderDispatch(input: {
    provider: AIProvider
    effectiveParams: ChatParams
    frozenCapabilityEntries: readonly RuntimeCapabilityEntry[]
    dispatchSessionId?: string
    dispatchCloser: ProviderDispatchCloser
    releaseProvider(): void
    unregisterDispatch(): void
  }): AsyncGenerator<ChatChunk> {
    const {
      provider,
      effectiveParams,
      frozenCapabilityEntries,
      dispatchSessionId,
      dispatchCloser,
      releaseProvider,
      unregisterDispatch,
    } = input
    const providerMessages = projectRuntimePromptMessagesForProviderVision(
      effectiveParams.messages,
      effectiveParams.hostProviderVisionCapability,
      effectiveParams.hostProviderImageMediaTypes,
    )
    const providerParams: ChatParams = {
      ...effectiveParams,
      messages: providerMessages,
    }
    const { dispatchId } = dispatchCloser
    const providerTurnEvents: ProviderTurnSettlementEvent[] = []
    const liveRuntimeExecutionReceipts: Array<string | null> = []
    let observedTerminalChunk = false

    try {
      for await (const chunk of runVcrAsyncIterable<ChatChunk>({
        namespace: 'provider-bridge',
        provider: provider.name,
        model: providerParams.model,
        operation: 'chat_chunk_stream',
        request: providerBridgeVcrRequest(providerParams),
        create: () => stripHostExecutionReceiptsForVcr(
          this.sendMessageWithFallback(provider, providerParams),
          liveRuntimeExecutionReceipts,
          dispatchCloser.seal,
        ),
      })) {
        const liveReceipt = chunk.type === 'runtime_capability_execution'
          ? liveRuntimeExecutionReceipts.shift()
          : undefined
        const liveChunk = chunk.type === 'runtime_capability_execution' && liveReceipt
          ? { ...chunk, hostExecutionReceipt: liveReceipt }
          : chunk
        const effectiveChunk = bindProviderRuntimeCapabilityChunkToHost(
          liveChunk,
          [...frozenCapabilityEntries],
          dispatchSessionId,
          dispatchId,
          this.runtimeExecutionReceipts,
        )
        if (!effectiveChunk) {
          continue
        }
        providerTurnEvents.push(projectProviderTurnSettlementEvent(effectiveChunk))
        if (effectiveChunk.type === 'done' || effectiveChunk.type === 'error') {
          observedTerminalChunk = true
          // A terminal provider chunk closes the execution receipt window before it is
          // observable by the caller, even if the iterator is not resumed.
          dispatchCloser.close()
        }
        yield effectiveChunk
      }
      if (!observedTerminalChunk) {
        const chunk: ChatChunk = {
          type: 'error',
          content: 'provider_stream_ended_without_terminal_chunk',
          code: 'provider_stream_ended_without_terminal_chunk',
        }
        providerTurnEvents.push(projectProviderTurnSettlementEvent(chunk))
        // Unexpected exhaustion retains the old cancellation semantics for
        // any in-flight Host work, while closing the receipt window before the caller
        // can observe the synthesized terminal error.
        dispatchCloser.cancel()
        dispatchCloser.close()
        yield chunk
      }
    } catch (error) {
      if (error instanceof RecoveryPolicyError) {
        const chunk: ChatChunk = {
          type: 'error',
          content: error.message,
          code: error.code,
          recoveryPolicy: error.policy,
        }
        providerTurnEvents.push(projectProviderTurnSettlementEvent(chunk))
        // This synthesized error is terminal and is not part of a replayable
        // buffered stream. Close the receipt window and discard leftovers before the
        // caller can observe the chunk without resuming the iterator.
        dispatchCloser.close()
        yield chunk
        return
      }
      providerTurnEvents.push(projectProviderTurnSettlementEvent({
        type: 'error',
        content: error instanceof Error ? error.message : String(error),
        code: 'provider_stream_error',
      }))
      throw error
    } finally {
      // A stream that exits without an observed terminal chunk (provider
      // throw or explicit iterator.return()) must cancel any Host work
      // before receipt state is discarded. Normal done/error paths call
      // close() before yielding, so cancel() is intentionally a no-op there.
      dispatchCloser.cancel()
      dispatchCloser.close()
      unregisterDispatch()
      try {
        if (dispatchSessionId && providerTurnEvents.length > 0) {
          getCapabilityBroker().recordProviderTurnSettlementProjection(
            dispatchSessionId,
            projectProviderTurnSettlementFromEvents(providerTurnEvents),
          )
        }
      } finally {
        this.activeProviders.delete(provider)
        releaseProvider()
      }
    }
  }

  private async *sendMessageWithFallback(
    provider: AIProvider,
    params: ChatParams,
    allowPersistentFallback = true,
  ): AsyncGenerator<ChatChunk> {
    const sendMessage = provider.sendMessage
    if (!sendMessage) {
      yield {
        type: 'error',
        code: 'legacy_provider_dispatch_unavailable',
        content: 'This Provider exposes only a raw Harness Core model; legacy chat dispatch is unavailable.',
      }
      return
    }
    let emittedVisibleChunk = false

    for await (const chunk of sendMessage.call(provider, params)) {
      if (
        chunk.type === 'text'
        || chunk.type === 'thinking'
        || chunk.type === 'tool_call'
        || chunk.type === 'tool_call_delta'
        || chunk.type === 'tool_result'
        || chunk.type === 'tool_progress'
        || chunk.type === 'runtime_capability_execution'
      ) {
        emittedVisibleChunk = true
      }

      if (
        allowPersistentFallback
        && !params.signal?.aborted
        && this.shouldFallbackFromPersistentProvider(provider, chunk, emittedVisibleChunk)
      ) {
        const fallbackProvider = this.input.replacePersistentProvider(provider, params)
        if (!fallbackProvider) {
          yield chunk
          return
        }

        warnClaudePersistentManager('fallback to spawn provider', {
          sessionId: params.sessionId ?? null,
          model: readClaudeCodeRuntimeConfig(params.externalAgentConfig)?.model || params.model || null,
        })
        provider.stop(params.sessionId)
        const releaseFallback = this.input.reserveProvider(fallbackProvider, params.sessionId)
        this.activeProviders.add(fallbackProvider)
        try {
          yield* this.sendMessageWithFallback(fallbackProvider, params, false)
        } finally {
          this.activeProviders.delete(fallbackProvider)
          releaseFallback()
        }
        return
      }

      yield chunk
    }
  }

  private shouldFallbackFromPersistentProvider(
    provider: AIProvider,
    chunk: ChatChunk,
    emittedVisibleChunk: boolean,
  ) {
    if (provider.name !== CLAUDE_PERSISTENT_PROVIDER_NAME) {
      return false
    }
    if (chunk.type !== 'error' || emittedVisibleChunk) {
      return false
    }

    const content = chunk.content
    if (
      content.includes('生成已停止')
      || content.includes('上一条消息')
      || content.includes('超时')
    ) {
      return false
    }

    return true
  }
}
