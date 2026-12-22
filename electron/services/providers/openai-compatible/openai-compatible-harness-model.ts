// SPDX-License-Identifier: MPL-2.0
import { createProviderStreamAttempt } from '../protocol/provider-stream-attempt'
import { supportsByModelProtocolSelection } from '@shared/providers/openaiProtocol'
import { detectedChatReasoningField, projectChatReasoning } from '../protocol/compatible-wire'
import { beginGoogleRateRequest, chatRateScope, responseRateObserver } from '../usage/provider-rate-observations'
import { harnessToolDelta, parseHarnessStructuredFinalOutput, summarizeProviderHostedActivityCounts } from '../protocol/harness-model-primitives'
import { prepareProviderImageWireRequest } from '../assets/provider-image-request-budget'
import OpenAI from 'openai'
import {
  snapshotHarnessFinalOutputContract,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { isOfficialOpenAIAPIRoute } from '../openai-responses/model-policy'
import { resolveProviderStreamIdleTimeoutMs } from '../../../../shared/providers/provider-stream-idle-timeout'
import { observeServiceTier, hasProviderRequestManifestObserver } from '../protocol/provider-request-manifest-observer'
import { readChatCompletionError } from '@shared/providers/openai-compatible/openai-compatible-provider-turn'
import { ChatCompletionDecoder } from '@hongbaoshu/ai'
import { createChatCompletionStreamNormalizer } from '../../../../shared/providers/openai-compatible/openai-compatible-google-stream'
import { OpenAICompatibleContinuationCollector, resolveOpenAICompatibleContinuationScope } from '../../../../shared/providers/openai-compatible/openai-compatible-continuation'
import { fingerprintProviderContinuationEndpoint } from '../protocol/provider-continuation'
import {
  createOpenAICompatibleHarnessCompletion,
  hunyuanSessionFetch,
  normalizeOpenAICompatibleHarnessCompletionRequest,
  isAsyncIterableCompletion,
} from './openai-compatible-request-transport'
import { projectDeepSeekVisitedSources, projectDeepSeekWebCitations } from '../protocol/provider-web-citations'
import { DeepSeekHostedSearchObserver } from './deepseek-hosted-search'
import type { ProviderAdapterTransport } from '../adapters/provider-adapter-transport'
import { type CreateOpenAICompatibleHarnessModelOptions, usesNativeGPT6Chat, isLiveRecord } from './harness-contract'
import { harnessModelCapabilities, createOpenAICompatibleHarnessModelRequest } from './harness-request'
import {
  abortError,
  chatInterruption,
  responseError,
  publishOpenAICompatibleRequestManifest,
  nativeDeepSeekUsage,
  observeProviderRequestId,
  usageEvent,
  isRecoverableMalformedToolCallTurn,
  normalizedToolCalls,
  parseFinalOutputValue,
  metadataForTurn,
  transportError,
} from './harness-response'
export { type OpenAICompatibleHarnessModelClient, type CreateOpenAICompatibleHarnessModelOptions } from './harness-contract'
export { type OpenAICompatibleHarnessModelProjection, projectHarnessModelRequestToOpenAICompatible } from './harness-history'
export { createOpenAICompatibleHarnessModelRequest } from './harness-request'

export function createOpenAICompatibleHarnessModel(
  options: Readonly<CreateOpenAICompatibleHarnessModelOptions>,
): HarnessModel {
  return Object.freeze({
    get capabilities() {
      return harnessModelCapabilities(options.getConfig())
    },
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      const config = Object.freeze({ ...options.getConfig() })
      let adapter: ProviderAdapterTransport | undefined
      const client = options.getClient(request, config.protocolAdapterId ? send => (url, init) => {
        if (!adapter) throw new Error('Provider adapter is unavailable.')
        return adapter.send(send, url, init)
      } : hunyuanSessionFetch(config, request.sessionId), config.protocolAdapterId ? headers => adapter?.observeAuthHeaders(headers) : undefined)
      const attempt = createProviderStreamAttempt(request, options.registerAbortController,
        resolveProviderStreamIdleTimeoutMs(config, { speedTier: request.speedTier }))
      const { controller } = attempt
      let providerHttpRequestId: string | undefined
      let deepSeekHostedSearch: DeepSeekHostedSearchObserver | undefined
      try {
        if (request.signal.aborted) throw abortError()
        if (config.protocolAdapterId) {
          const { ProviderAdapterTransport } = await import('../adapters/provider-adapter-transport')
          adapter = await ProviderAdapterTransport.open(config.protocolAdapterId, controller.signal, config)
        }
        if (!client) {
          yield responseError('openai_compatible_credentials_missing', 'OpenAI-compatible API credentials are not configured.')
          return
        }
        const adapterFingerprint = adapter?.fingerprint
        let wireRequest: ReturnType<typeof createOpenAICompatibleHarnessModelRequest>
        try {
          wireRequest = createOpenAICompatibleHarnessModelRequest(config, request, adapterFingerprint)
        } catch (error) {
          yield responseError(
            'openai_compatible_harness_request_invalid',
            error instanceof Error && error.message.trim()
              ? error.message
              : 'Harness Core produced an OpenAI-compatible request that could not be projected safely.',
          )
          return
        }
        const model = wireRequest.model
        const rateScope = chatRateScope(config, request.sessionId, typeof model === 'string' ? model : request.modelId)
        const isGoogleCompatible = ['google', 'google-vertex'].includes(config.provider.trim().toLowerCase())
        let localInput: ReturnType<typeof beginGoogleRateRequest>
        const observeRates = responseRateObserver(rateScope)
        let responseHeaders: Headers | undefined
        // The provider's fetch wrapper observes the authorized HTTP send and
        // response bytes. SDK dispatch and decoded chunks are not extra sends.
        const completion = await createOpenAICompatibleHarnessCompletion(
          client,
          wireRequest,
          {
            signal: controller.signal,
            adapter,
            timeoutMs: attempt.timeoutMs,
            onTimeout: attempt.expire,
            prepareRequest: normalized => prepareProviderImageWireRequest(request, candidate => normalizeOpenAICompatibleHarnessCompletionRequest(
              createOpenAICompatibleHarnessModelRequest(config, candidate, adapterFingerprint),
              { providerConfig: config, sessionId: request.cacheHint.key },
            ), normalized),
            adaptUnsupportedFields: !isOfficialOpenAIAPIRoute(config),
            explicitReasoning: request.reasoning !== undefined,
            ...(hasProviderRequestManifestObserver(request.cacheHint) ? {
              onRequestPrepared: prepared => {
                observeServiceTier(request.cacheHint, 'wire', prepared)
                publishOpenAICompatibleRequestManifest(prepared, request.cacheHint, config)
              },
            } : {}),
            onRateHeaders: (headers, status) => {
              responseHeaders = headers
              observeRates(headers, status)
            },
            onRequestSent: () => {
              if (isGoogleCompatible) localInput = beginGoogleRateRequest(rateScope)
            },
            onHttpRequestId: id => { providerHttpRequestId = id },
          },
          {
            providerConfig: config,
            operation: 'harness_core_raw_stream',
            sessionId: request.cacheHint.key,
          },
        )
        const detectReasoning = !adapter && !config.oauthCredentials && supportsByModelProtocolSelection(config.provider)
        const decoder = new ChatCompletionDecoder()
        const continuation = new OpenAICompatibleContinuationCollector()
        // Official Chat content is visible text, including any literal leading <think> markup.
        const normalizeChunk = usesNativeGPT6Chat(config, model)
          ? (payload: unknown) => payload
          : createChatCompletionStreamNormalizer({
              google: isGoogleCompatible, vertex: config.provider.trim().toLowerCase() === 'google-vertex',
            })
        const continuationPayload = (rawPayload: unknown, normalizedPayload: unknown): unknown => {
          if (!isGoogleCompatible) return rawPayload
          if (!isLiveRecord(rawPayload) || !isLiveRecord(normalizedPayload) || !Array.isArray(normalizedPayload.choices)) {
            return normalizedPayload
          }
          const rawChoices = Array.isArray(rawPayload.choices) ? rawPayload.choices : []
          return {
            ...normalizedPayload,
            choices: normalizedPayload.choices.map((choice, offset) => {
              if (!isLiveRecord(choice)) return choice
              const rawChoice = rawChoices[offset]
              const key = isLiveRecord(choice.delta) ? 'delta' : isLiveRecord(choice.message) ? 'message' : undefined
              if (!key) return choice
              const normalizedMessage = choice[key] as Record<string, unknown>
              const rawMessage = isLiveRecord(rawChoice) && isLiveRecord(rawChoice[key]) ? rawChoice[key] as Record<string, unknown> : undefined
              if (typeof rawMessage?.reasoning_content === 'string') {
                return { ...choice, [key]: { ...normalizedMessage, reasoning_content: rawMessage.reasoning_content } }
              }
              if (!('reasoning_content' in normalizedMessage)) return choice
              const { reasoning_content: _syntheticReasoning, ...rest } = normalizedMessage
              return { ...choice, [key]: rest }
            }),
          }
        }
        let providerRequestId: string | undefined
        let nativeUsageObservation: JsonObject | undefined
        const hostedSearchDeclared = Boolean(request.hostedTools?.some((tool) => tool.capability === 'web.search'))
        deepSeekHostedSearch = config.provider.trim().toLowerCase() === 'deepseek'
          ? new DeepSeekHostedSearchObserver('deepseek', hostedSearchDeclared)
          : undefined
        function* observePayload(payload: unknown, streaming: boolean): Generator<HarnessModelEvent> {
          observeServiceTier(request.cacheHint, 'receipt', payload)
          if (deepSeekHostedSearch) {
            nativeUsageObservation = nativeDeepSeekUsage(payload) ?? nativeUsageObservation
            yield* deepSeekHostedSearch.observePayload(payload, streaming)
          }
          const error = readChatCompletionError(payload, streaming)
          if (error === undefined) return
          if (deepSeekHostedSearch) {
            // Merge a terminal receipt with earlier counters, never with failed choices or tools.
            if (isLiveRecord(payload) && isLiveRecord(payload.usage)) decoder.ingestChunk({ usage: payload.usage })
            const usage = usageEvent({ ...decoder.finalize(), terminationStatus: 'error' }, config, model, responseHeaders)
            if (usage) yield usage
          }
          if (streaming && deepSeekHostedSearch && isLiveRecord(payload) && isLiveRecord(payload.error)) {
            throw new OpenAI.APIError(undefined, payload.error, undefined, responseHeaders)
          }
          const message = isLiveRecord(error) ? error.message : error
          throw Object.assign(new Error(typeof message === 'string' && message.trim()
            ? message.trim() : 'Chat Completions provider error.'), { error, headers: responseHeaders })
        }
        if (isAsyncIterableCompletion(completion) && wireRequest.stream === true) {
          for await (const rawChunk of attempt.watch(completion)) {
            adapter?.assertCurrent()
            yield* observePayload(rawChunk, true)
            providerRequestId = observeProviderRequestId(rawChunk, providerRequestId)
            const detected = detectReasoning ? detectedChatReasoningField(rawChunk, 'delta') : undefined
            const mapped = projectChatReasoning(rawChunk, 'delta', detected, 0) ?? rawChunk
            const normalizedChunk = normalizeChunk(mapped)
            if (localInput && isLiveRecord(normalizedChunk) && isLiveRecord(normalizedChunk.usage)) localInput(normalizedChunk.usage.prompt_tokens)
            continuation.ingest(continuationPayload(mapped, normalizedChunk), true, detected)
            yield* decoder.ingestChunk(normalizedChunk)
          }
        } else if (!isAsyncIterableCompletion(completion)) {
          yield* observePayload(completion, false)
          providerRequestId = observeProviderRequestId(completion, providerRequestId)
          const detected = detectReasoning ? detectedChatReasoningField(completion, 'message') : undefined
          const mapped = projectChatReasoning(completion, 'message', detected, 0) ?? completion
          const normalizedCompletion = normalizeChunk(mapped)
          if (localInput && isLiveRecord(normalizedCompletion) && isLiveRecord(normalizedCompletion.usage)) localInput(normalizedCompletion.usage.prompt_tokens)
          continuation.ingest(continuationPayload(mapped, normalizedCompletion), false, detected)
          yield* decoder.ingestCompletion(normalizedCompletion)
        } else {
          yield responseError(
            'openai_compatible_harness_non_stream_response',
            'OpenAI-compatible provider did not return the requested stream.',
          )
          return
        }
        if (controller.signal.aborted) throw abortError()
        adapter?.assertCurrent()
        const turn = decoder.finalize()
        const missingTerminal = isAsyncIterableCompletion(completion) && !turn.rawFinishReason && !turn.refusalObserved
          && !turn.evidenceTruncated && turn.protocolEvidence.every(evidence => evidence.severity !== 'error' || (evidence.kind === 'finish_reason' && evidence.issue === 'missing')
            || (evidence.kind === 'malformed_payload' && evidence.issue === 'selected_choice_missing')
            || (evidence.kind === 'finish_payload_mismatch' && evidence.mismatch === 'tool_calls_payload_without_finish')
            || (evidence.kind === 'malformed_tool_call' && ['missing_id', 'missing_name', 'missing_arguments', 'arguments_invalid_json'].includes(evidence.issue)))
        if (missingTerminal) {
          yield* deepSeekHostedSearch?.finish('failed') ?? []
          yield responseError('openai_compatible_stream_early_eof', 'The stream ended before a finish reason.', !deepSeekHostedSearch?.hasActivity)
          return
        }
        const usage = usageEvent(turn, config, model, responseHeaders)
        if (usage) yield usage
        const provider = config.provider.trim().toLowerCase()
        const interruption = chatInterruption(provider, turn.rawFinishReason)
        if (interruption) {
          yield* deepSeekHostedSearch?.finish('failed') ?? []
          yield { type: 'metadata', metadata: metadataForTurn(turn, config, model, providerRequestId, 'error') }
          yield interruption
          return
        }
        const protocolErrorReasons = !turn.protocolValid
          ? [...new Set(turn.protocolEvidence.filter(evidence => evidence.severity === 'error').map(evidence => (
              `${evidence.kind}:${'issue' in evidence ? evidence.issue : 'mismatch' in evidence ? evidence.mismatch : 'field' in evidence ? evidence.field : 'status' in evidence ? evidence.status : 'invalid'}`
            )))]
          : []
        const malformedToolCallTurn = !turn.protocolValid && isRecoverableMalformedToolCallTurn(turn)
        const recoverableMalformedToolCall = malformedToolCallTurn
          && request.tools.length > 0
          && (!request.finalOutput || request.finalOutput.toolMode === 'available')
        if (!turn.protocolValid && !recoverableMalformedToolCall) {
          yield responseError(
            'openai_compatible_harness_response_invalid',
            `OpenAI-compatible provider returned an invalid model turn${protocolErrorReasons.length ? ` (${protocolErrorReasons.join(', ')})` : ''}.`,
            malformedToolCallTurn && !deepSeekHostedSearch?.hasActivity,
          )
          return
        }
        const contentFiltered = turn.rawFinishReason === 'content_filter' || (provider === 'zhipuai' && turn.rawFinishReason === 'sensitive')
        const finishReason = recoverableMalformedToolCall
          ? 'malformed_function_call'
          : contentFiltered
            ? 'content_filter'
            : turn.finishReason
        if (
          finishReason !== 'stop'
          && finishReason !== 'length'
          && finishReason !== 'tool_calls'
          && finishReason !== 'content_filter'
          && finishReason !== 'malformed_function_call'
        ) {
          yield responseError(
            'openai_compatible_harness_finish_reason_invalid',
            'OpenAI-compatible provider returned an unsupported terminal state.',
          )
          return
        }
        if (contentFiltered && request.finalOutput && request.finalOutput.toolMode !== 'available') {
          yield responseError(
            'openai_compatible_harness_content_filter',
            'OpenAI-compatible provider filtered the structured final output.',
          )
          return
        }
        const incomplete = contentFiltered || finishReason === 'length' || turn.toolCallsTruncated === true || recoverableMalformedToolCall
        const toolCalls = incomplete ? [] : normalizedToolCalls(turn)
        if (incomplete && turn.hasUnidentifiedToolDraft) {
          const draft = turn.toolCalls[0]
          yield harnessToolDelta(draft?.id?.trim() || 'unfinished-tool-call', draft?.name)
        }
        if (!toolCalls) {
          yield responseError(
            'openai_compatible_harness_tool_call_invalid',
            'OpenAI-compatible provider returned a malformed tool-call transaction.',
          )
          return
        }
        if (request.finalOutput !== undefined && !(incomplete && request.finalOutput.toolMode === 'available') && (toolCalls.length === 0 || request.finalOutput.toolMode !== 'available' || turn.refusalObserved)) {
          if (turn.refusalObserved) {
            yield responseError(
              'openai_compatible_harness_final_output_refused',
              'OpenAI-compatible provider refused the structured final-output request.',
              false,
            )
            return
          }
          if (toolCalls.length > 0) {
            yield responseError(
              'openai_compatible_harness_final_output_tool_conflict',
              'OpenAI-compatible provider combined a structured final output with tool calls.',
              true,
            )
            return
          }
          if (turn.finishReason !== 'stop') {
            yield responseError(
              'openai_compatible_harness_final_output_incomplete',
              'OpenAI-compatible provider did not complete the structured final output.',
              true,
            )
            return
          }
          const contract = snapshotHarnessFinalOutputContract(request.finalOutput)
          const finalOutput = contract
            ? contract.name === 'hbs_approval_review'
              ? parseHarnessStructuredFinalOutput(contract.name, turn.content)
              : parseFinalOutputValue(turn.content, contract.jsonSchema)
            : null
          if (!finalOutput) {
            yield responseError(
              'openai_compatible_harness_final_output_invalid',
              'OpenAI-compatible provider returned an invalid structured final output.',
              true,
            )
            return
          }
          yield Object.freeze({ type: 'final_output' as const, value: finalOutput })
        } else {
          for (const call of toolCalls) {
            yield Object.freeze({ type: 'tool_call' as const, call })
          }
        }
        if (deepSeekHostedSearch) {
          for (const event of deepSeekHostedSearch.finish('completed')) {
            yield event
          }
        }
        const nativeContinuation = incomplete ? undefined : continuation.finish(
          resolveOpenAICompatibleContinuationScope(config, model, fingerprintProviderContinuationEndpoint, adapterFingerprint),
          turn,
        )
        if (nativeContinuation) {
          yield Object.freeze({ type: 'provider_continuation' as const, continuation: nativeContinuation })
        }
        const deepSeekCitations = deepSeekHostedSearch && (deepSeekHostedSearch.hasActivity || hostedSearchDeclared)
          ? projectDeepSeekWebCitations(deepSeekHostedSearch.observedAnnotations, turn.content)
          : undefined
        const deepSeekVisitedSources = deepSeekHostedSearch && deepSeekHostedSearch.hasActivity
          ? projectDeepSeekVisitedSources(
              deepSeekHostedSearch.observedServerToolCalls,
              deepSeekHostedSearch.observedAnnotations,
            )
          : []
        const deepSeekActivities = deepSeekHostedSearch ? deepSeekHostedSearch.snapshots : []
        yield Object.freeze({
          type: 'metadata' as const,
          metadata: {
            ...metadataForTurn(turn, config, model, providerRequestId, finishReason),
            ...(deepSeekCitations ? { providerWebCitations: deepSeekCitations as unknown as JsonObject } : {}),
            ...(deepSeekVisitedSources.length > 0
              ? { providerVisitedSources: deepSeekVisitedSources as unknown as JsonObject[] }
              : {}),
            ...(deepSeekActivities.length > 0
              ? { providerHostedActivityCounts: summarizeProviderHostedActivityCounts(deepSeekActivities) }
              : {}),
            ...(providerHttpRequestId ? { providerHttpRequestId } : {}),
            ...(nativeUsageObservation ? { providerNativeUsage: {
              ...nativeUsageObservation,
              ...(request.requestId ? { hostRequestId: request.requestId } : {}),
            } } : {}),
          },
        })
        yield Object.freeze({
          type: 'done' as const,
          finishReason,
          ...(incomplete ? {
            nextAction: 'incomplete' as const,
            outcome: Object.freeze({
              status: 'incomplete' as const,
              reason: recoverableMalformedToolCall
                ? 'malformed_function_call'
                : contentFiltered
                  ? 'content_filter'
                  : 'max_tokens',
              message: recoverableMalformedToolCall
                ? `OpenAI-compatible provider returned a malformed tool call${protocolErrorReasons.length ? ` (${protocolErrorReasons.join(', ')})` : ''}. Partial output is retained.`
                : contentFiltered
                  ? 'OpenAI-compatible provider filtered part of the response.'
                  : 'OpenAI-compatible provider reached the output token limit before finishing the response.',
              retryable: true,
            }),
          } : {}),
        })
      } catch (error) {
        if (adapter?.unavailableError) {
          yield responseError('provider_protocol_adapter_failed', adapter.unavailableError.message)
          return
        }
        if (attempt.cancelled(error)) {
          throw abortError()
        }
        if (error instanceof OpenAI.APIError) providerHttpRequestId ??= error.requestID ?? undefined
        if (providerHttpRequestId) yield { type: 'metadata', replaySafe: true, metadata: { providerHttpRequestId } }
        const active = Boolean(deepSeekHostedSearch?.hasActivity)
        yield* deepSeekHostedSearch?.finish('failed') ?? []
        yield attempt.failure(transportError(error, config,
          !active && Boolean(request.hostedTools?.some(tool => tool.capability === 'web.search'))), active)
      } finally {
        adapter?.dispose()
        attempt.dispose()
      }
    },
  })
}
