// SPDX-License-Identifier: MPL-2.0
import { resolveMainClaudeCapabilities } from '../capabilities/main-context-capability-registry'
import { CLAUDE_56_MODELS } from '@shared/providers/capabilities/anthropic'
import { usesAnthropicApiVersion20261021 } from './anthropic-client-options'
import { createProviderStreamAttempt } from '../protocol/provider-stream-attempt'
import { harnessContentDelta, harnessToolDelta, parseHarnessStructuredFinalOutput, remainingStreamedDelta } from '../protocol/harness-model-primitives'
import { prepareProviderImageWireRequest } from '../assets/provider-image-request-budget'
import { AnthropicResumption, RESUMPTION_BETA } from './anthropic-resumption'
import { AnthropicHostedSearchObserver } from './anthropic-hosted-search'
import {
  cloneFrozenJsonValue,
  isJsonObject,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { buildProviderRequestManifest, type ProviderRequestImageTokenEstimator } from '../protocol/provider-request-manifest'
import { observeServiceTier, hasProviderRequestManifestObserver, observeProviderFetch, providerTransportProgress, publishProviderRequestManifest, reportThinkingTitle } from '../protocol/provider-request-manifest-observer'
import { resolveProviderStreamIdleTimeoutMs } from '../../../../shared/providers/provider-stream-idle-timeout'
import { hasDeepSeekServerToolUsage } from '@shared/providers/capabilities/deepseek'
import { resolveAnthropicMessagesMaxOutputTokens } from './anthropic-messages-tool-result-budget'
import { applyResolvedPdfFiles, resolveHarnessRequestPdfFiles } from '../assets/provider-pdf-media'
import { createProviderContinuation, readProviderContinuation } from '../protocol/provider-continuation'
import { isMiniMaxMessagesProvider } from './minimax-messages-policy'
import { isGoogleVertexProvider, prepareVertexAnthropicRequest } from './vertex-anthropic-endpoint'
import {
  anthropicUsage as safeUsage,
  AnthropicMessagesStreamBudget,
  normalizeAnthropicMessagesToolTurn,
} from '@hongbaoshu/ai'
import {
  type CreateAnthropicHarnessModelOptions,
  supportsAnthropicFinalOutputJsonSchema,
  configuredAnthropicModel,
  AnthropicReasoningConfigurationError,
  anthropicContinuationScope,
  type AnthropicMessage,
  type AnthropicWireRequest,
  isMessagesErrorBody,
  isRecord,
  integrationError,
  projectHistoricalToolCall,
} from './harness-contract'
import {
  abortError,
  findAdapterError,
  metadataForMessage,
  supportedStopReason,
  normalizedToolCalls,
  transportError,
} from './harness-response'
import { createAnthropicHarnessModelRequest, EFFORT_UPDATE_BETA, THINKING_BINDING_BETA } from './harness-request'
export {
  type AnthropicHarnessMessageStream,
  type AnthropicHarnessModelTransport,
  type CreateAnthropicHarnessModelOptions,
  supportsAnthropicFinalOutputJsonSchema,
} from './harness-contract'
export { projectHarnessModelRequestToAnthropicMessages } from './harness-history'
export { lowerAnthropicFinalOutputJsonSchema, createAnthropicHarnessModelRequest } from './harness-request'

/** Record the actual sampling boundary when a tool settles during an in-flight response. */
function pendingClaudeCalls(messages: HarnessModelRequest['messages']): string[] {
  const ids = new Set<string>()
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) if (call.async) ids.add(call.id)
    if (message.toolResult) ids.delete(message.toolResult.callId)
  }
  return [...ids]
}

export function createAnthropicHarnessModel(
  options: Readonly<CreateAnthropicHarnessModelOptions>,
): HarnessModel {
  return Object.freeze({
    get capabilities() {
      const config = options.getConfig()
      return Object.freeze({
        toolCalls: true,
        reasoning: true,
        ...(config.provider === 'anthropic' && !config.protocolAdapterId
          && resolveMainClaudeCapabilities(config.model, config.baseUrl)?.anthropicTools?.asyncTools === true
          ? { asyncToolCalls: true } : {}),
        ...(supportsAnthropicFinalOutputJsonSchema(config)
          ? { finalOutputJsonSchema: true as const }
          : {}),
      })
    },
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      const pinnedConfig = Object.freeze({ ...options.getConfig() })
      const attempt = createProviderStreamAttempt(request, options.registerAbortController,
        resolveProviderStreamIdleTimeoutMs(pinnedConfig))
      const { controller } = attempt
      let adapter: import('../adapters/provider-adapter-transport').ProviderAdapterTransport | undefined
      let adapterFetchFailure: Error | undefined
      const budget = new AnthropicMessagesStreamBudget()
      let reasoningEnabled = request.reasoning?.enabled !== false
      let titleObserved = false
      let streamedText = ''
      let streamedReasoning = ''
      const streamingCalls = new Map<number, { id: string; name: string; argumentsJson?: string }>()
      let observedUsage: Record<string, unknown> = {}
      let serverToolObserved = false
      let resumption: AnthropicResumption | undefined
      let terminalUsageReported = false
      let hosted: AnthropicHostedSearchObserver | undefined
      const observeUsage = (reported: unknown) => {
        if (!isRecord(reported)) return
        if (pinnedConfig.provider === 'deepseek' && hasDeepSeekServerToolUsage(reported)) serverToolObserved = true
        observedUsage = { ...observedUsage, ...Object.fromEntries(Object.entries(reported).filter(([, value]) => value != null)) }
      }
      const hasActivity = () => Boolean(resumption?.active || streamedText || streamedReasoning || titleObserved || streamingCalls.size || hosted?.snapshots.length || serverToolObserved)
      try {
        if (request.signal.aborted) throw abortError()
        if (pinnedConfig.protocolAdapterId) {
          const { ProviderAdapterTransport } = await import('../adapters/provider-adapter-transport')
          adapter = await ProviderAdapterTransport.open(
            pinnedConfig.protocolAdapterId,
            controller.signal,
            pinnedConfig,
            'anthropic-messages',
          )
        }
        const transport = options.getTransport(
          request,
          adapter
            ? send => (url, init) => {
                if (!adapter) throw new Error('Provider adapter is unavailable.')
                const transmit = observeProviderFetch(send, providerTransportProgress(request.cacheHint))
                return adapter.send(transmit, url, init).catch((error: unknown) => {
                  // The SDK can replace a timeout-like transform error without retaining its cause.
                  adapterFetchFailure = findAdapterError(error)
                  throw error
                })
              }
            : undefined,
          adapter ? headers => adapter?.observeAuthHeaders(headers) : undefined,
        )
        if (!transport) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_api_key_missing',
            message: 'Anthropic API key is not configured.',
            retryable: false,
          })
          return
        }
        const adapterFingerprint = adapter?.fingerprint
        let wireRequest: AnthropicWireRequest
        let reasoningReplay: JsonObject | undefined
        const model = pinnedConfig.model?.trim() || request.modelId?.trim() || configuredAnthropicModel(pinnedConfig)
        let wireConfig = pinnedConfig
        if (!adapter && (!request.modelId || request.modelId === model) && transport.resolveMaxOutputTokens
          && resolveAnthropicMessagesMaxOutputTokens(pinnedConfig, { model, hostMaxOutputTokens: request.maxOutputTokens }) === undefined) {
          try {
            controller.signal.throwIfAborted()
            const maxTokens = await transport.resolveMaxOutputTokens(model, controller.signal)
            controller.signal.throwIfAborted()
            if (maxTokens !== undefined) wireConfig = { ...pinnedConfig, maxTokens }
          } catch {
            if (controller.signal.aborted) throw abortError()
          }
        }
        try {
          const pdfResolvedRequest = isMiniMaxMessagesProvider(wireConfig.provider)
            ? request
            : await resolveHarnessRequestPdfFiles(request, controller.signal)
          wireRequest = await prepareProviderImageWireRequest(request, candidate => ({
            ...createAnthropicHarnessModelRequest(
              wireConfig,
              applyResolvedPdfFiles(candidate, request, pdfResolvedRequest),
              state => { reasoningReplay = state },
              adapterFingerprint,
            ),
            stream: true,
          }))
        } catch (error) {
          if (attempt.cancelled(error)) throw abortError()
          yield Object.freeze({
            type: 'error' as const,
            code: error instanceof AnthropicReasoningConfigurationError ? 'anthropic_reasoning_configuration_invalid' : 'anthropic_harness_request_invalid',
            message: error instanceof Error ? error.message : 'Harness Core produced an Anthropic request that could not be projected safely.',
            retryable: false,
          })
          return
        }

        const scope = anthropicContinuationScope(pinnedConfig, wireRequest.model, adapterFingerprint)
        const previousActivities = request.messages.flatMap((message) => {
          const native = readProviderContinuation(message, scope)
          return Array.isArray(native?.hostedActivities) ? native.hostedActivities.filter(isJsonObject) : []
        })
        hosted = new AnthropicHostedSearchObserver(
          request.requestId ?? request.turnId,
          Boolean(request.hostedTools?.some((tool) => tool.capability === 'web.search')),
          previousActivities,
          pinnedConfig.provider,
        )

        const nativeWait = wireRequest.tools?.some(tool => String(tool.type) === 'wait_20261101') === true
        const pendingAsyncIds = nativeWait ? pendingClaudeCalls(request.messages) : []
        const hostName = (name: string) => nativeWait && name === 'wait' ? 'wait_for_tools' : name
        let message: AnthropicMessage
        const betas: string[] = []
        const titles = pinnedConfig.anthropicThinkingTitles === true && reasoningEnabled
          && !adapter && !pinnedConfig.oauthCredentials && usesAnthropicApiVersion20261021(pinnedConfig)
          && pinnedConfig.requestMode !== 'non_streaming' && CLAUDE_56_MODELS.some(id => id === model)
          && (!wireRequest.thinking || wireRequest.thinking.type === 'adaptive')
        if (titles) {
          betas.push('thinking-display-titles-2026-12-01')
          // Only the beta types expose "titles". Keep the standard Messages
          // transport, signature binding, and every other request field intact.
          const thinking = { type: 'adaptive', ...wireRequest.thinking, display: 'titles' } as const
          wireRequest = { ...wireRequest, thinking } as AnthropicWireRequest
          reasoningEnabled = false
        }
        if (wireRequest.messages.some(item => item.role === 'system' && 'output_config' in item)) betas.push(EFFORT_UPDATE_BETA)
        if (wireRequest.thinking && 'block_binding' in wireRequest.thinking) betas.push(THINKING_BINDING_BETA)
        const extra = pinnedConfig.anthropicResumptionTokens
        if (typeof extra === 'number' && Number.isSafeInteger(extra) && extra > 0
          && pinnedConfig.provider === 'anthropic' && !adapter && !pinnedConfig.oauthCredentials
          && usesAnthropicApiVersion20261021(pinnedConfig)) {
          resumption = new AnthropicResumption(wireRequest, extra)
          betas.push(RESUMPTION_BETA)
        }
        const transportOptions = {
          signal: controller.signal, maxRetries: 0 as const,
          ...(betas.length > 0 ? { headers: { 'anthropic-beta': betas.join(',') } } : {}),
        }
        const publishManifest = (wirePayload: Record<string, unknown>) => {
          if (!hasProviderRequestManifestObserver(request.cacheHint)) return
          const model = typeof wirePayload.model === 'string' ? wirePayload.model : wireRequest.model
          const imageTokenEstimator: ProviderRequestImageTokenEstimator = image =>
            estimateProviderImageTokens({ provider: pinnedConfig.provider, model, image })
          const sent: Record<string, unknown> = isGoogleVertexProvider(pinnedConfig)
            ? prepareVertexAnthropicRequest(pinnedConfig.baseUrl, wireRequest.model, '/v1/messages', wirePayload).body : wirePayload
          publishProviderRequestManifest(request.cacheHint, buildProviderRequestManifest({
            protocol: 'anthropic-messages', operation: 'messages.create', model, messages: Array.isArray(sent.messages) ? sent.messages : [],
            system: sent.system, tools: sent.tools, wireRequest: sent, imageTokenEstimator,
          }))
        }
        let outbound: AnthropicWireRequest = resumption?.request() ?? wireRequest
        for (;;) {
          controller.signal.throwIfAborted()
          if (pinnedConfig.requestMode === 'non_streaming') {
            if (!transport.create) throw new Error('Anthropic transport does not support non-streaming requests.')
            const { output_config, ...parameters } = outbound
            const nonStreamingBody = { ...parameters, ...(output_config ? { output_config } : {}), stream: false as const }
            const preparedBody = adapter ? await adapter.prepare(nonStreamingBody as unknown as Record<string, unknown>) : nonStreamingBody as unknown as Record<string, unknown>
            observeServiceTier(request.cacheHint, 'wire', preparedBody)
            publishManifest(preparedBody)
            message = await transport.create(nonStreamingBody, transportOptions)
            observeServiceTier(request.cacheHint, 'receipt', message)
          } else {
            const streamingBody = { ...outbound, stream: true as const }
            const preparedBody = adapter ? await adapter.prepare(streamingBody as unknown as Record<string, unknown>) : streamingBody as unknown as Record<string, unknown>
            observeServiceTier(request.cacheHint, 'wire', preparedBody)
            publishManifest(preparedBody)
            const stream = transport.stream(outbound, transportOptions)
            for await (const rawEvent of attempt.watch(stream)) {
              adapter?.assertCurrent()
              observeServiceTier(request.cacheHint, 'receipt', rawEvent)
              if (resumption && !resumption.project(rawEvent)) continue
              const delta = budget.observe(rawEvent)
              for (const event of hosted.observe(rawEvent)) yield event
              if (isRecord(rawEvent)) {
                const reported = rawEvent.type === 'message_start' && isRecord(rawEvent.message)
                  ? rawEvent.message.usage : rawEvent.type === 'message_delta' ? rawEvent.usage : undefined
                observeUsage(reported)
                const index = rawEvent.index
                if (typeof index === 'number' && rawEvent.type === 'content_block_start'
                  && isRecord(rawEvent.content_block) && rawEvent.content_block.type === 'tool_use'
                  && typeof rawEvent.content_block.id === 'string' && typeof rawEvent.content_block.name === 'string') {
                  const call = { id: rawEvent.content_block.id, name: rawEvent.content_block.name }
                  streamingCalls.set(index, call)
                  yield harnessToolDelta(call.id, hostName(call.name))
                } else if (typeof index === 'number' && rawEvent.type === 'content_block_delta'
                  && isRecord(rawEvent.delta) && rawEvent.delta.type === 'input_json_delta'
                  && typeof rawEvent.delta.partial_json === 'string') {
                  const call = streamingCalls.get(index)
                  if (call) {
                    call.argumentsJson = (call.argumentsJson ?? '') + rawEvent.delta.partial_json
                    yield harnessToolDelta(call.id, hostName(call.name), rawEvent.delta.partial_json)
                  }
                }
              }
              if (!delta) continue
              if (delta.type === 'text') {
                streamedText += delta.content
                yield harnessContentDelta('text_delta', delta.content)
              } else if (titles) {
                const title = delta.content.trim()
                if (title) {
                  titleObserved = true
                  reportThinkingTitle(request.cacheHint, title)
                }
              } else if (reasoningEnabled) {
                streamedReasoning += delta.content
                yield harnessContentDelta('reasoning_delta', delta.content)
              }
            }
            message = await stream.finalMessage()
          }
          if (controller.signal.aborted) throw abortError()
          adapter?.assertCurrent()
          observeUsage(message.usage)
          if (!resumption) break
          const next = resumption.advance(message, observedUsage, pinnedConfig.requestMode !== 'non_streaming')
          // Project each response's completed server tools once, with their own
          // response ID. The joined message below also contains earlier blocks.
          hosted.setResponseId(message.id)
          for (const block of message.content) {
            for (const event of hosted.observeBlock(block)) yield event
          }
          if (!next) {
            message = resumption.finish(message, observedUsage)
            break
          }
          observedUsage = {}
          outbound = next
        }
        const usage = resumption ? resumption.usage(observedUsage, true) : safeUsage(observedUsage, true)
        if (usage) {
          terminalUsageReported = true
          yield usage
        }
        if (resumption?.interrupted) {
          // Keep visible partial output, but never commit a pending call, an unsigned
          // thinking fragment or a tokenless pause as a Core continuation.
          const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') + resumption.partialText
          const thinking = message.content.flatMap(block => block.type === 'thinking' ? [block.thinking] : []).join('') + resumption.partialThinking
          const suffix = remainingStreamedDelta(streamedText, text)
          const thought = reasoningEnabled ? remainingStreamedDelta(streamedReasoning, thinking) : ''
          if (suffix === null || thought === null) throw new Error('Claude paused with inconsistent stream content.')
          if (thought) yield harnessContentDelta('reasoning_delta', thought)
          if (suffix) yield harnessContentDelta('text_delta', suffix)
          for (const event of hosted.finish('incomplete')) yield event
          yield { type: 'metadata', metadata: metadataForMessage(message, text, pinnedConfig.provider) }
          yield { type: 'done', finishReason: resumption.interrupted.reason, nextAction: 'incomplete',
            outcome: { status: 'incomplete', ...resumption.interrupted, retryable: false } }
          return
        }
        // A successful HTTP response can still reject the schema. Preserve
        // final usage but never parse unfinished JSON or dispatch its tools.
        if (message.stop_reason === 'schema_enforcement_failed') {
          yield { type: 'error', code: 'anthropic_schema_enforcement_failed', retryable: false,
            message: 'Anthropic could not satisfy the requested schema (schema_enforcement_failed).' }
          return
        }
        const invalidArguments = new Map<string, string>()
        // SDK parsing may turn an exponent into Infinity. Keep the original
        // argument text as rejected input evidence, never serialize it as null.
        const contentForValidation = message.content.map((block, index) => {
          if (block.type !== 'tool_use') return block
          const streamed = streamingCalls.get(index)
          if (streamed && (streamed.id !== block.id || streamed.name !== block.name)) {
            integrationError('response.toolCalls', 'streamed tool identity does not match the final message.')
          }
          // Zero-arg tool_use streams may emit input_json_delta with partial_json: "".
          // Preserve the SDK's parsed empty object instead of treating "" as malformed JSON.
          if (!streamed?.argumentsJson && isJsonObject(block.input)) return block
          if (streamed?.argumentsJson === undefined) return block
          let parsed: unknown
          try { parsed = JSON.parse(streamed.argumentsJson) as unknown } catch { /* Retain invalid text for Core. */ }
          if (isJsonObject(parsed)) return block
          invalidArguments.set(block.id, streamed.argumentsJson)
          return { ...block, input: streamed.argumentsJson }
        })
        budget.assertFinalMessage({ ...message, content: contentForValidation })
        const stopReason = message.stop_reason
        const truncated = stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded'
        // A stopped generation may leave a syntactically parseable but unfinished
        // tool input or an unpaired server tool call. Only complete pairs survive.
        const settledServerResults = truncated
          ? new Set(contentForValidation.flatMap(block => block.type === 'web_search_tool_result' ? [block.tool_use_id] : []))
          : undefined
        const settledContent = truncated
          ? contentForValidation.filter(block => block.type !== 'tool_use'
              && (block.type !== 'server_tool_use' || settledServerResults!.has(block.id)))
          : contentForValidation
        // The legacy tool-turn normalizer intentionally treats pause_turn as
        // incomplete. Validate its content as a complete sample here; Core owns
        // the explicit continuation for requests without native resumption.
        const normalizableMessage = { ...message, content: settledContent,
          stop_reason: message.stop_reason === 'pause_turn' ? 'end_turn' as const : message.stop_reason }
        const turn = normalizeAnthropicMessagesToolTurn(normalizableMessage)
        hosted.setResponseId(message.id)
        if (stopReason === 'model_context_window_exceeded' && !turn.content.trim() && !turn.toolCalls.length) {
          yield { type: 'error', code: 'anthropic_context_window_exceeded',
            message: 'Anthropic stopped generation at the context window limit.', retryable: false,
            failure: { kind: 'context_window_exceeded' } }
          return
        }
        if (!stopReason && pinnedConfig.requestMode !== 'non_streaming') {
          yield { type: 'error', code: 'anthropic_stream_early_eof', message: 'Anthropic stream ended before its stop reason.', retryable: !hasActivity() }
          return
        }
        if (stopReason === 'refusal') {
          const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
          if (text.startsWith(streamedText) && text.length > streamedText.length) {
            yield harnessContentDelta('text_delta', text.slice(streamedText.length))
          }
          const details = message.stop_details?.type === 'refusal' ? message.stop_details : null
          yield { type: 'metadata', metadata: {
            ...metadataForMessage(message, text, pinnedConfig.provider),
            ...(isJsonObject(details) ? { stopDetails: cloneFrozenJsonValue(details) } : {}),
          } }
          yield {
            type: 'done', finishReason: 'refusal', nextAction: 'incomplete',
            outcome: { status: 'incomplete', reason: 'refusal', retryable: false,
              message: details?.explanation || 'Anthropic refused the model sampling request.' },
          }
          return
        }
        if (!supportedStopReason(message.stop_reason)) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_stop_reason_invalid',
            message: 'Anthropic returned an unsupported or missing stop reason.',
            retryable: false,
          })
          return
        }
        if (request.finalOutput && request.finalOutput.toolMode !== 'available' && turn.toolCalls.length > 0) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_final_output_tool_call',
            message: 'Anthropic returned a tool call during structured-final-output sampling.',
            retryable: false,
          })
          return
        }
        if (turn.terminationStatus !== 'completed') {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_response_incomplete',
            message: 'Anthropic returned an incomplete model response.',
            retryable: false,
          })
          return
        }
        const recoverableStructuredCutoff = truncated && request.finalOutput?.toolMode === 'available'
        if (request.finalOutput && !recoverableStructuredCutoff && turn.toolCalls.length === 0 && turn.finishReason !== 'stop') {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_final_output_incomplete',
            message: 'Anthropic did not complete the structured-final-output sampling.',
            retryable: false,
          })
          return
        }
        const textSuffix = remainingStreamedDelta(streamedText, turn.content)
        const reasoningSuffix = reasoningEnabled
          ? remainingStreamedDelta(streamedReasoning, turn.reasoningContent)
          : ''
        if (textSuffix === null || reasoningSuffix === null) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_stream_reconciliation_failed',
            message: 'Anthropic streamed content did not match its final message.',
            retryable: false,
          })
          return
        }
        let consumedText = streamedText.length
        let consumedReasoning = streamedReasoning.length
        for (const block of contentForValidation) {
          if (block.type === 'tool_use' && truncated) {
            if (![...streamingCalls.values()].some((call) => call.id === block.id)) {
              yield harnessToolDelta(block.id, hostName(block.name), JSON.stringify(block.input))
            }
            continue
          }
          if (!resumption) for (const event of hosted.observeBlock(block)) yield event
          if (block.type === 'text') {
            const consumed = Math.min(consumedText, block.text.length)
            consumedText -= consumed
            const delta = block.text.slice(consumed)
            if (delta) yield harnessContentDelta('text_delta', delta)
          } else if (block.type === 'thinking' && reasoningEnabled) {
            const consumed = Math.min(consumedReasoning, block.thinking.length)
            consumedReasoning -= consumed
            const delta = block.thinking.slice(consumed)
            if (delta) yield harnessContentDelta('reasoning_delta', delta)
          } else if (block.type === 'tool_use'
            && ![...streamingCalls.values()].some((call) => call.id === block.id)) {
            yield harnessToolDelta(block.id, hostName(block.name), JSON.stringify(block.input))
          }
        }
        const toolCalls = normalizedToolCalls(normalizableMessage, invalidArguments)
        if (!toolCalls) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_tool_call_invalid',
            message: 'Anthropic returned a malformed tool-call transaction.',
            retryable: false,
          })
          return
        }
        const finalOutputValue = request.finalOutput && !recoverableStructuredCutoff && toolCalls.length === 0
          ? parseHarnessStructuredFinalOutput(request.finalOutput.name, turn.content) ?? undefined
          : undefined
        if (request.finalOutput && !recoverableStructuredCutoff && toolCalls.length === 0 && !finalOutputValue) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'anthropic_harness_final_output_invalid',
            message: 'Anthropic returned malformed or non-object structured output.',
            retryable: true,
          })
          return
        }
        for (const call of toolCalls) {
          const name = hostName(call.name)
          const asyncCall = nativeWait && name !== 'wait_for_tools' && call.arguments !== null
            && request.tools.some(tool => tool.name === name && tool.async === true)
            && settledContent.some(block => block.type === 'tool_use' && block.id === call.id
              && (!('caller' in block) || !block.caller || block.caller.type === 'direct'))
          yield Object.freeze({ type: 'tool_call' as const, call: Object.freeze({
            ...call, name, ...(asyncCall ? { async: true } : {}),
          }) })
        }
        if (finalOutputValue) {
          yield Object.freeze({ type: 'final_output' as const, value: finalOutputValue })
        }
        for (const event of hosted.finish(message.stop_reason === 'pause_turn' || toolCalls.length > 0 ? 'waiting_for_continuation' : 'incomplete')) yield event
        const lastFailedSearchIndex = message.content.reduce((last, block, index) => block.type === 'web_search_tool_result'
          && !Array.isArray(block.content) && block.content.type === 'web_search_tool_result_error' ? index : last, -1)
        const answeredAfterSearchFailure = lastFailedSearchIndex >= 0
          && message.content.slice(lastFailedSearchIndex + 1).some((block) => block.type === 'text' && block.text.trim().length > 0)
        const hostedIncomplete = hosted.snapshots.find((activity) => (!activity.declared && activity.status === 'waiting_for_continuation')
          || activity.status === 'incomplete'
          || (activity.status === 'failed' && !answeredAfterSearchFailure && toolCalls.length === 0 && message.stop_reason !== 'pause_turn'))
        // Final-message-only transports can reject arguments without streaming
        // deltas. Canonical calls own validity for both response paths.
        const invalidCallIndexes = new Map(toolCalls.flatMap((call, index) => (
          call.arguments === null ? [[call.id, index] as const] : []
        )))
        yield {
          type: 'provider_continuation',
          continuation: createProviderContinuation(anthropicContinuationScope(pinnedConfig, wireRequest.model, adapterFingerprint), {
            content: settledContent.map((block) => {
              const callIndex = block.type === 'tool_use' ? invalidCallIndexes.get(block.id) : undefined
              if (callIndex === undefined) return block
              return projectHistoricalToolCall(toolCalls[callIndex]!, 0, callIndex, 'response.toolCalls', true).block
            }) as unknown as JsonObject[],
            stopReason: message.stop_reason,
            ...(pendingAsyncIds.length && { pendingAsyncIds }),
            ...(reasoningReplay ? { reasoningReplay } : {}),
            hostedActivities: hosted.snapshots as unknown as JsonObject[],
            ...((message.stop_reason === 'pause_turn' || hosted.snapshots.some((activity) => activity.status === 'waiting_for_continuation'))
              ? { requestToolContract: { hostedTools: request.hostedTools ?? [], hostTools: request.tools } as unknown as JsonObject } : {}),
          }),
        }
        yield Object.freeze({ type: 'metadata' as const, metadata: metadataForMessage(message, turn.content, pinnedConfig.provider) })
        yield Object.freeze({
          type: 'done' as const,
          finishReason: message.stop_reason === 'pause_turn' ? 'end_turn_false' : turn.finishReason,
          ...(truncated ? {
            nextAction: 'incomplete' as const,
            outcome: {
              status: 'incomplete' as const,
              reason: stopReason === 'model_context_window_exceeded' ? 'model_context_window_exceeded' : 'max_tokens',
              message: stopReason === 'model_context_window_exceeded'
                ? 'Anthropic stopped generation at the context window limit. Partial output is retained.'
                : 'Anthropic stopped generation at the requested output token limit. Partial output is retained.',
              retryable: true,
            },
          } : hostedIncomplete ? {
            nextAction: 'incomplete' as const,
            outcome: {
              status: 'incomplete' as const,
              reason: !hostedIncomplete.declared ? 'provider_tool_not_declared' : hostedIncomplete.status === 'failed' ? 'provider_tool_failed' : 'provider_tool_incomplete',
              message: !hostedIncomplete.declared ? 'Anthropic returned a server tool that was not declared.' : 'Anthropic web search did not complete successfully.',
              retryable: hostedIncomplete.declared,
            },
          } : message.stop_reason === 'pause_turn' ? { nextAction: 'provider_continuation' as const }
            : hosted.snapshots.length > 0 ? { nextAction: toolCalls.length > 0 ? 'host_tools' as const : 'complete' as const } : {}),
        })
      } catch (error) {
        const failureUsage = isRecord(error) && isMessagesErrorBody(error.error)
          && (error.status === undefined || (pinnedConfig.provider === 'deepseek' && hasDeepSeekServerToolUsage(error.error.usage)))
          ? error.error.usage : undefined
        observeUsage(failureUsage)
        const activityObserved = hasActivity()
        if (!terminalUsageReported && (activityObserved || safeUsage(failureUsage))) {
          const partialUsage = resumption ? resumption.usage(observedUsage, false) : safeUsage(observedUsage)
          if (partialUsage) yield partialUsage
        }
        if (adapter?.unavailableError) {
          if (hosted) for (const event of hosted.finish('incomplete')) yield event
          yield Object.freeze({
            type: 'error' as const,
            code: 'provider_protocol_adapter_failed',
            message: adapter.unavailableError.message,
            retryable: false,
          })
          return
        }
        if (attempt.cancelled(error)) {
          if (hosted) for (const event of hosted.finish('cancelled')) yield event
          throw abortError()
        }
        const adapterError = adapterFetchFailure ?? findAdapterError(error)
        if (adapterError) {
          if (hosted) for (const event of hosted.finish('incomplete')) yield event
          yield Object.freeze({
            type: 'error' as const,
            code: 'provider_protocol_adapter_failed',
            message: adapterError.message,
            retryable: false,
          })
          return
        }
        if (hosted) for (const event of hosted.finish('incomplete')) yield event
        yield attempt.failure(transportError(error, Boolean(request.hostedTools?.length), pinnedConfig.provider, pinnedConfig, activityObserved,
          resumption?.redact), activityObserved)
      } finally {
        adapter?.dispose()
        attempt.dispose()
      }
    },
  })
}
