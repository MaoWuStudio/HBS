// SPDX-License-Identifier: MPL-2.0
import { createProviderStreamAttempt } from '../protocol/provider-stream-attempt'
import { resolveProviderRuntimeConfigIdentity } from '../auth/provider-config-identity'
import { supportsExplicitOpenAIPrefixCachingModel } from '@shared/providers/modelIdentity'
import { isOfficialArkEndpoint, usesArkReasoningContent } from '@shared/providers/capabilities/volcengine'
import type { OpenAIResponsesTurnAssemblerOptions } from './types'
import {
  bindAstraMedia,
  bindAstraToolReads,
  type AstraTurn,
} from './astra-turn'
import { clientVideoItem } from './astra-media'
import {
  compatibleErrorStatus,
  inferOpenAIProtocolErrorStatus,
  isRetryableResponsesUpstreamError,
  responsesFrameHasActivity,
  responsesProtocolFailure,
} from '../protocol/openai-protocol-error'
import { responsesStructuredAnswer, withoutInterruptedToolDrafts } from './stream-aggregator'
import { isOpenAIResponsesChannel } from './input-history'
import { harnessContentDelta, harnessToolDelta, parseHarnessStructuredFinalOutput, remainingStreamedDelta } from '../protocol/harness-model-primitives'
import { inheritProviderRequestFailure, isRetryableTransportConnectionError, isTransientProviderStatus, withProviderRequestFailure } from '../protocol/provider-request-failure'
import { prepareProviderImageWireRequest } from '../assets/provider-image-request-budget'
import { applyResolvedPdfFiles, resolveHarnessRequestPdfFiles } from '../assets/provider-pdf-media'
import {
  snapshotHarnessFinalOutput,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { OPENAI_CODEX_MODEL } from '@shared/providers/providerDefaults'
import { resolveOfficialOpenAICodexReasoningSupport } from '@shared/providers/capabilities/openai'
import { ProviderStreamIdleTimeoutError, resolveProviderStreamIdleTimeoutMs } from '../../../../shared/providers/provider-stream-idle-timeout'
import {
  streamOpenAIResponsesTurn,
  type OpenAIResponsesInputItem,
  type OpenAIResponsesRequestBody,
  type OpenAIResponsesStreamEvent,
} from './index'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, isProviderContextWindowExceeded } from '../../../../shared/providers/provider-context-window-error'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { isModernOpenAIGptModel, isOfficialOpenAIAPIRoute, isOfficialOpenAICodexRoute } from './model-policy'
import { isInterruptedResponsesSocket, isUnknownResponsesSocketDelivery, unsentResponsesSocketFailure } from './responses-websocket'
import { isExplicitSizeFallbackHttpRejection } from './http-size-fallback'
import { recordResponseReceipt } from './response-diagnostics'
import { normalizeOpenAIFinalOutputValue } from '../protocol/openai-final-output-schema'
import { createIncrementalProviderManifest, type ProviderRequestImageTokenEstimator } from '../protocol/provider-request-manifest'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { observeServiceTier, hasProviderRequestManifestObserver, providerPreparationTiming, providerTransportProgress, publishProviderRequestManifest } from '../protocol/provider-request-manifest-observer'
import type { ResponsesWebSocketSample } from '@shared/providers/messageMetadata'
import { classifyProviderHostedSearchUnsupported } from '../protocol/provider-hosted-search-error'
import {
  type CreateResponsesHarnessModelOptions,
  harnessModelCapabilities,
  usesOpenAIResponsesFormat,
  type ResponsesHarnessWireRequest,
  type ResponsesHarnessModelProjection,
  continuationScope,
} from './harness-contract'
import {
  responseError,
  abortError,
  isUnsupportedEncryptedReasoningError,
  withoutEncryptedReasoningInclude,
  hasHostedActivity,
  hasServerToolUsage,
  nativeResponseUsage,
  readCacheDiagnostics,
  responsesUsageEvent,
  projectHostedActivity,
  metadataForTurn,
  errorStatus,
  normalizedToolCalls,
  declaresWebSearch,
  responsesErrorCode,
  transportError,
} from './harness-response'
import { supportsOpenAIReasoningUpdates } from './sampling-policy'
import {
  prepareResponsesHarnessModelRequest,
  resolveResponsesRequestModel,
  encryptedReasoningFallbackKey,
  rememberUnsupportedEncryptedReasoningEndpoint,
} from './harness-request'
export {
  type ResponsesHarnessModelTransport,
  type CreateResponsesHarnessModelOptions,
  type ResponsesHarnessModelProjection,
} from './harness-contract'
import { responsesInlineImageKey } from './harness-history'
export { projectHarnessModelRequestToResponses } from './harness-history'
export { clearUnsupportedEncryptedReasoningCacheForTests, createResponsesHarnessModelRequest } from './harness-request'
export { responsesUsageEvent } from './harness-response'

export function createResponsesHarnessModel(
  options: Readonly<CreateResponsesHarnessModelOptions>,
): HarnessModel {
  const imageManifest = createIncrementalProviderManifest(responsesInlineImageKey)
  // Only the most recent completed response from this exact provider instance can be compared.
  let comparison: { sessionId: string; model: string; endpoint?: string; principal?: string; id: string } | undefined
  return Object.freeze({
    get capabilities() {
      return harnessModelCapabilities(options.getConfig())
    },
    releaseTurn: (sessionId: string, turnId: string) => options.releaseTurn?.(sessionId, turnId),
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      const timing = providerPreparationTiming(request.cacheHint)
      const started = timing ? performance.now() : 0
      let httpSizeFallbackSubmitted = false
      let httpSizeFallbackStatus: number | undefined
      const config = Object.freeze({ ...options.getConfig() })
      const legacyCodex = config.provider === 'openai-codex' && !isModernOpenAIGptModel(request.modelId ?? config.model ?? OPENAI_CODEX_MODEL)
      const adaptProviderError = (event: HarnessModelEvent): HarnessModelEvent => {
        if (event.type !== 'error' || !usesOpenAIResponsesFormat(config.provider)) return event
        return inheritProviderRequestFailure({
          ...event, code: event.code?.replace(/^xai_/u, legacyCodex ? 'openai_codex_' : 'openai_'),
          message: event.message.replace(/xAI/gu, 'OpenAI'),
        }, event)
      }
      let hostedActivityObserved = false
      const samplingError: typeof responseError = (code, message, retryable = false, failure) => (
        adaptProviderError(responseError(code, message, !hostedActivityObserved && !httpSizeFallbackSubmitted && retryable, failure))
      )
      if (legacyCodex && request.signal.aborted) throw abortError()
      const transport = options.getTransport()
      if (!transport) {
        yield samplingError(
          'xai_credentials_missing',
          'xAI API credentials are not configured.',
        )
        return
      }
      let wireRequest: ResponsesHarnessWireRequest
      let terminalReasoning: OpenAIResponsesTurnAssemblerOptions['terminalReasoning']
      let prefixItems: ReadonlySet<OpenAIResponsesInputItem> | undefined
      let turnContext: ResponsesHarnessModelProjection['turnContext']
      let reasoningReplay: JsonObject | undefined
      let astra: AstraTurn | undefined
      let videoIds = new Set<string>()
      let audioSeconds = 0
      let cacheDiagnostics: JsonObject | undefined
      let compression: 'enabled' | 'disabled' | undefined
      const officialApi = isOfficialOpenAIAPIRoute(config) && !config.protocolAdapterId && !config.oauthCredentials
      let diagnosticsEnabled = false
      let principal: string | undefined
      try {
        // The image budget may keep an earlier candidate after evaluating another one.
        const candidates = new WeakMap<ResponsesHarnessWireRequest['input'], ReturnType<typeof prepareResponsesHarnessModelRequest>>()
        const route = resolveResponsesRequestModel(config, request)
        const resolved = route.features.responsesPdf ? await resolveHarnessRequestPdfFiles(request, request.signal) : request
        wireRequest = await prepareProviderImageWireRequest(request, candidate => {
          const prepared = prepareResponsesHarnessModelRequest(config, applyResolvedPdfFiles(candidate, request, resolved), route)
          candidates.set(prepared.wire.input, prepared)
          return prepared.wire
        })
        if (route.features.responsesReasoningText && !config.oauthCredentials
          && wireRequest.reasoning?.effort !== 'none') terminalReasoning = 'content'
        if (config.provider === 'volcengine' && !config.protocolAdapterId && !config.oauthCredentials
          && isOfficialArkEndpoint(config.baseUrl) && usesArkReasoningContent(route.model)
          && request.reasoning?.enabled !== false) terminalReasoning = 'ark'
        const selected = candidates.get(wireRequest.input)
        prefixItems = selected?.prefixItems
        turnContext = selected?.turnContext
        reasoningReplay = selected?.reasoningReplay.state
        astra = selected?.astra
        if (astra?.options.media) {
          const media = await bindAstraMedia(wireRequest, request, astra, selected?.mediaBatches)
          wireRequest = media.wire
          astra = media.turn
          audioSeconds = media.seconds
          if (media.videoId) videoIds.add(media.videoId)
        } else if (selected?.reads?.size) {
          const media = await bindAstraToolReads(wireRequest, selected.reads, request, selected.mediaBatches)
          wireRequest = media.wire
          audioSeconds = media.seconds
          videoIds = media.videoIds
        }
        // https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics
        diagnosticsEnabled = officialApi && supportsExplicitOpenAIPrefixCachingModel(wireRequest.model)
        if (diagnosticsEnabled) principal = resolveProviderRuntimeConfigIdentity(config).principalIdentity
        if (diagnosticsEnabled && comparison && comparison.sessionId === request.sessionId && comparison.model === wireRequest.model
          && comparison.endpoint === config.baseUrl && comparison.principal === principal) {
          wireRequest = { ...wireRequest,
            prompt_cache_options: { ...wireRequest.prompt_cache_options, comparison_response_id: comparison.id } }
        }
      } catch (error) {
        if (request.signal.aborted) throw abortError()
        yield samplingError(
          'xai_harness_request_invalid',
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Harness Core produced an xAI request that could not be projected safely.',
        )
        return
      }
      let websocketSample: ResponsesWebSocketSample | undefined
      let socketParentId: string | undefined
      const clearSocketObservation = () => {
        websocketSample = undefined
        socketParentId = undefined
      }
      const publishManifest = async (wirePayload: Readonly<OpenAIResponsesRequestBody>) => {
        observeServiceTier(request.cacheHint, 'wire', wirePayload)
        if (!hasProviderRequestManifestObserver(request.cacheHint)) return
        const manifestStart = timing ? performance.now() : 0
        const imageTokenEstimator: ProviderRequestImageTokenEstimator = image =>
          estimateProviderImageTokens({ provider: config.provider, model: wirePayload.model ?? config.model ?? '', image })
        const body = config.requestMode === 'non_streaming' ? { ...wirePayload, stream: false } : wirePayload
        const manifest = await imageManifest({
          protocol: 'openai-responses', operation: 'responses.create',
          messages: Array.isArray(body.input) ? body.input : [], system: body.instructions, tools: body.tools,
          wireRequest: body, imageTokenEstimator, ...(audioSeconds > 0 ? { audioSeconds } : {}),
        }, request.signal)
        publishProviderRequestManifest(request.cacheHint, manifest,
          config.provider === 'openai' || config.provider === 'openai-codex' ? () => websocketSample : undefined)
        if (timing) timing.manifestMs = Math.round(performance.now() - manifestStart)
      }
      if (timing) timing.projectionMs = Math.round(performance.now() - started)

      const attempt = createProviderStreamAttempt(request, options.registerAbortController,
        resolveProviderStreamIdleTimeoutMs(config, { speedTier: request.speedTier }))
      const { controller } = attempt

      let buffering = false
      let streamedText = ''
      let streamedReasoning = ''
      const exposeReasoning = config.provider !== 'openai-codex' || request.reasoning?.enabled !== false
        || resolveOfficialOpenAICodexReasoningSupport({ model: wireRequest.model, endpoint: config.baseUrl ?? null }) === 'mandatory'
      const streamedArguments = new Set<string>()
      let responseId: string | undefined
      let codexActivityObserved = false
      let terminalFailure: ReturnType<typeof responsesProtocolFailure> | undefined
      let reportedModel: string | undefined
      let nativeUsageObservation: JsonObject | undefined
      let continuationPending = false
      let liveSteerRejected = false
      const encryptedReasoningKey = encryptedReasoningFallbackKey(config, wireRequest)
      try {
        if (request.signal.aborted) throw abortError()
        await publishManifest(wireRequest)
        const stream = streamOpenAIResponsesTurn({
          assembler: config.provider === 'openai-codex' ? {
            requireInterruptedToolCompletion: true,
            ...(legacyCodex ? { legacyCodexResponse: { exposeReasoning } } : {}),
          } : terminalReasoning ? { terminalReasoning } : {},
          request: wireRequest,
          createStream: async (candidate, signal) => {
            const streamOptions = {
              signal: signal ?? controller.signal,
              maxRetries: 0 as const,
              sessionId: request.sessionId,
              turnId: request.turnId,
              requestId: request.requestId,
              subscription: config.provider === 'openai-codex',
              allowEffortConfigUpdate: supportsOpenAIReasoningUpdates(config, wireRequest.model),
              turnContext,
              // Both cache policy and xAI's tool-image lowering retain the identity of
              // external user items. Use the final input, including any new developer item.
              get historyInput() {
                return prefixItems ? wireRequest.input.filter(item => !prefixItems.has(item)) : wireRequest.input
              },
              onWebSocketSubmission: (submitted: boolean) => { if (!submitted) clearSocketObservation() },
              onTransportProgress: providerTransportProgress(request.cacheHint),
              onWebSocketSample: (sample: ResponsesWebSocketSample, previousResponseId?: string) => {
                websocketSample = sample
                socketParentId = previousResponseId
              },
              onHttpSizeFallbackSubmission: () => { httpSizeFallbackSubmitted = true; clearSocketObservation() },
              onHttpSizeFallbackResponse: (status: number) => { httpSizeFallbackStatus = status },
              ...(request.steering ? { steering: request.steering } : {}),
            }
            let source: AsyncIterable<OpenAIResponsesStreamEvent>
            try {
              source = await transport.stream(candidate, streamOptions)
            } catch (error) {
              if (
                encryptedReasoningKey
                && candidate.include?.includes('reasoning.encrypted_content')
                && !controller.signal.aborted
                && !request.signal.aborted
                && isUnsupportedEncryptedReasoningError(error)
              ) {
                rememberUnsupportedEncryptedReasoningEndpoint(encryptedReasoningKey)
                const fallbackCandidate = withoutEncryptedReasoningInclude(candidate)
                await publishManifest(fallbackCandidate)
                source = await transport.stream(fallbackCandidate, streamOptions)
              } else {
                throw error
              }
            }
            const observed = {
              async *[Symbol.asyncIterator]() {
                for await (const event of source) {
                  observeServiceTier(request.cacheHint, 'receipt', event)
                  if ((officialApi || config.provider === 'openai-codex')
                    && (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed')) {
                    if (diagnosticsEnabled) cacheDiagnostics = readCacheDiagnostics(event.response.prompt_cache_diagnostics)
                    const resolved = event.response.image?.context_compression
                    if (officialApi && (resolved === 'enabled' || resolved === 'disabled')) compression = resolved
                    const receipt = nativeResponseUsage(event, {
                      previousResponseId: socketParentId,
                      // An automatic successor does not submit the newly prepared request.
                      request: websocketSample?.mode === 'automatic' ? undefined : candidate,
                    })
                    if (officialApi) nativeUsageObservation = receipt
                    if (receipt) {
                      const reasoningEffort = websocketSample?.mode === 'automatic'
                        ? event.response.reasoning?.effort ?? undefined
                        : (candidate.reasoning?.effort ?? request.reasoning?.effort)
                      recordResponseReceipt(request, websocketSample, event.type.slice('response.'.length), receipt,
                        cacheDiagnostics, config.provider === 'openai-codex', reasoningEffort)
                    }
                  }
                  hostedActivityObserved ||= hasHostedActivity(event, config.provider, responseId)
                  if (event.type === 'response.failed' || (event.type === 'error' && ['tencent_hunyuan', 'meta_muse', 'qwen', 'xai'].includes(config.provider))) {
                    terminalFailure ??= responsesProtocolFailure(event)
                  }
                  if (config.provider === 'openai-codex') codexActivityObserved ||= responsesFrameHasActivity(event)
                  if (config.provider === 'openai-codex'
                    && (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed')
                    && typeof event.response.model === 'string' && event.response.model.trim()) {
                    reportedModel = event.response.model.trim()
                  }
                  if (config.provider === 'xai') nativeUsageObservation = nativeResponseUsage(event) ?? nativeUsageObservation
                  yield event
                }
              },
            }
            return attempt.watch(observed, () => {
              if (!hostedActivityObserved) options.onStreamIdleTimeout?.()
            })
          },
          signal: controller.signal,
        })
        let usageObserved = false
        let next = await stream.next()
        while (!next.done) {
          const event = next.value
          if (event.type === 'safety_buffering' && !buffering) {
            buffering = true
            yield { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: true } }
          } else if (buffering && ['text_delta', 'reasoning_delta', 'function_call_start', 'function_call_arguments_delta', 'hosted_activity'].includes(event.type)) {
            buffering = false
            yield { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: null } }
          }
          if (event.type === 'steering') {
            if (event.status === 'failed' && event.inputs.length) liveSteerRejected = true
            yield event
          } else if (event.type === 'continuation_pending') {
            continuationPending = true
          } else if (event.type === 'usage') {
            // Grok may report a charged server tool without an individual activity frame.
            hostedActivityObserved ||= config.provider === 'xai' && hasServerToolUsage(event.usage)
            const usage = responsesUsageEvent(event, true, hostedActivityObserved)
            if (usage) { usageObserved = true; yield usage }
          } else if (event.type === 'response_started') {
            responseId = event.responseId
          } else if (event.type === 'hosted_activity') {
            hostedActivityObserved = true
            // Legacy subscriptions can report undeclared server tools. Keep their replay
            // boundary, but only publish the activity once a terminal response confirms it.
            if (!legacyCodex) yield { type: 'provider_activity', activity: projectHostedActivity(event.activity, config, wireRequest, responseId) }
          } else if (event.type === 'text_delta') {
            streamedText += event.delta
            yield harnessContentDelta('text_delta', event.delta)
          } else if (event.type === 'reasoning_delta') {
            streamedReasoning += event.delta
            if (exposeReasoning) yield harnessContentDelta('reasoning_delta', event.delta)
          } else if (event.type === 'function_call_start') {
            yield harnessToolDelta(event.callId, event.name)
          } else if (event.type === 'function_call_done' && legacyCodex && !streamedArguments.has(event.callId) && event.argumentsJson) {
            yield harnessToolDelta(event.callId, event.name, event.argumentsJson)
          } else if (event.type === 'function_call_arguments_delta' && event.callId) {
            if (legacyCodex) streamedArguments.add(event.callId)
            yield harnessToolDelta(event.callId, event.name, event.delta)
          }
          next = await stream.next()
        }
        if (buffering) {
          buffering = false
          yield { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: null } }
        }
        const assembled = next.value
        const turn = config.provider === 'openai-codex' ? withoutInterruptedToolDrafts(assembled) : assembled
        const discardedToolDrafts = turn !== assembled
        const usage = responsesUsageEvent(turn, ['completed', 'incomplete', 'failed'].includes(turn.terminalStatus))
        if (!usageObserved && usage) yield usage
        if (attempt.timedOut) {
          yield adaptProviderError(responseError('xai_stream_idle_timeout', 'xAI Responses provider stream exceeded its idle timeout.', !hostedActivityObserved))
          return
        }
        if (turn.terminalStatus === 'cancelled' || controller.signal.aborted) throw abortError()
        const model = wireRequest.model
        const deadline = turn.outputItems.filter(item => item.type === 'reasoning_deadline').at(-1)
        const pendingVideo = turn.outputItems.filter(item => item.type === 'video_metadata_call' || item.type === 'video_read_call')
          .filter(item => clientVideoItem(item))
        const callIds = new Set(turn.toolCalls.map(call => call.id))
        if (new Set(pendingVideo.map(call => call.call_id)).size !== pendingVideo.length
          || pendingVideo.some(item => !item.video_id || !videoIds.has(item.video_id) || !item.call_id || callIds.has(item.call_id)
            || item.type === 'video_read_call' && item.status !== 'completed')) {
          yield samplingError('openai_invalid_video_call', '视频请求与本轮授权的素材不匹配。')
          return
        }
        if (astra?.options.media && turn.toolCalls.length) {
          yield samplingError('openai_invalid_media_tool', '媒体复核不允许调用其他本地工具。')
          return
        }
        const boundedLength = turn.terminalStatus === 'incomplete' && turn.finishReason === 'length'
        const contentFiltered = turn.incompleteReason === 'content_filter'
        const outputCutOff = boundedLength || contentFiltered
        // Keep billed usage and terminal evidence even when later validation rejects the turn.
        const terminalMetadata: HarnessModelEvent = { type: 'metadata', metadata: {
            ...metadataForTurn(turn, reportedModel ?? model, config.provider),
            ...(cacheDiagnostics ? { openaiCacheDiagnostics: cacheDiagnostics } : {}),
            ...(deadline?.deadline ? { openaiReasoningDeadline: deadline.deadline } : {}),
            ...(audioSeconds > 0 ? { openaiAudioSeconds: audioSeconds, openaiAudioEstimatedTokens: Math.ceil(audioSeconds * 20) } : {}),
            ...(turn.usage?.audioInputTokens !== undefined ? { openaiAudioInputTokens: turn.usage.audioInputTokens } : {}),
            ...(nativeUsageObservation ? { providerNativeUsage: {
              ...nativeUsageObservation,
              ...(request.requestId ? { hostRequestId: request.requestId } : {}),
            } } : {}),
            ...(config.temperature !== undefined && wireRequest.temperature === undefined
              ? { requestParameterAdjustments: [{ parameter: 'temperature', reason: 'unsupported_by_model_reasoning_protocol' }] }
              : {}),
        } }
        const retainEarlyEvidence = turn.hostedActivities.length > 0 || turn.usage?.costInUsdTicks !== undefined
          || (config.provider === 'xai' && hasServerToolUsage(turn.usage))
        if (retainEarlyEvidence) yield terminalMetadata
        for (const activity of turn.hostedActivities) {
          if (legacyCodex && (turn.terminalStatus === 'failed' || turn.terminalStatus === 'early_eof')) continue
          const projected = projectHostedActivity(activity, config, wireRequest, turn.responseId)
          yield { type: 'provider_activity', activity: activity.status === 'running'
            ? { ...projected, status: 'incomplete' } : projected }
        }
        if (
          request.finalOutput
          && turn.error?.code === 'response_output_reconciliation_failed'
        ) {
          yield samplingError(
            'xai_harness_final_output_reconciliation_failed',
            'xAI Responses structured output lacked matching non-refusal terminal evidence.',
            true,
          )
          return
        }
        if (turn.terminalStatus === 'failed' && turn.error) {
          if (isProviderContextWindowExceeded(turn.error, config.provider === 'openai-codex' ? 'openai-codex' : 'xai-responses')) {
            yield samplingError('xai_context_window_exceeded', FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, false, { kind: 'context_window_exceeded' })
          } else {
            const { message } = turn.error
            const code = typeof turn.error.code === 'string' ? turn.error.code : undefined
            // The assembler rejects mismatched IDs and late terminal events.
            // Never attach a discarded frame's retry advice to a different failure.
            if (terminalFailure && (code !== terminalFailure.code || message !== terminalFailure.message)) {
              terminalFailure = undefined
            }
            const routeStatus = compatibleErrorStatus(config, terminalFailure)
            const status = errorStatus(terminalFailure) ?? routeStatus ?? inferOpenAIProtocolErrorStatus(code, message)
            const activityObserved = hostedActivityObserved || codexActivityObserved
            const failureCode = legacyCodex && status !== undefined ? `openai_codex_http_${status}`
              : routeStatus !== undefined ? `openai_http_${status}` : code ?? 'xai_harness_response_failed'
            yield withProviderRequestFailure(samplingError(failureCode, message,
              !activityObserved && (isRetryableResponsesUpstreamError(code, message)
                || ((config.provider === 'openai-codex' || routeStatus !== undefined) && terminalFailure !== undefined && isTransientProviderStatus(status)))),
            { ...terminalFailure, status, code, message, activityObserved }, config)
          }
          return
        }
        if (turn.terminalStatus === 'failed' || turn.terminalStatus === 'early_eof') {
          if (turn.terminalStatus === 'early_eof') {
            yield adaptProviderError(responseError('xai_stream_early_eof', 'Responses stream ended before a terminal event.', !hostedActivityObserved))
            return
          }
          yield samplingError(
            turn.error?.code ?? 'xai_harness_response_failed',
            turn.error?.message ?? 'xAI Responses did not complete a valid model turn.',
            isRetryableResponsesUpstreamError(turn.error?.code, turn.error?.message),
          )
          return
        }
        // Grok has no steering or interrupted-tool handoff. Only a completed response can release its calls.
        if (config.provider === 'xai' && turn.terminalStatus === 'incomplete' && !outputCutOff) {
          yield samplingError('xai_harness_response_incomplete', 'xAI Responses returned an incomplete model turn.')
          return
        }
        if (turn.terminalStatus === 'incomplete' && turn.incompleteReason === 'reasoning_deadline_exceeded') {
          if (!retainEarlyEvidence) yield terminalMetadata
          yield { type: 'provider_continuation', continuation: createProviderContinuation(continuationScope(config, model), {
            outputItems: turn.outputItems as unknown as JsonObject[], ...(astra ? { astra: astra as unknown as JsonObject } : {}),
            ...(compression && { imageContextCompression: compression }),
          }) }
          yield { type: 'done', finishReason: 'reasoning_deadline_exceeded', nextAction: 'incomplete',
            outcome: { status: 'incomplete', reason: 'reasoning_deadline_exceeded', retryable: false,
              message: '持久推理已到期，已保留进度。如需继续，请在「推理强度」中选择「续期 24 小时」。' } }
          return
        }
        const interruptedContinuation = turn.terminalStatus === 'incomplete' && turn.incompleteReason === 'interrupted'
        const serverContinuation = (turn.terminalStatus === 'completed' && (turn.endTurn === false || pendingVideo.length > 0)) || interruptedContinuation
        const continuationRequested = continuationPending || (turn.steered && !liveSteerRejected) || serverContinuation
        const toolCalls = outputCutOff ? [] : normalizedToolCalls(turn)
        if (!toolCalls) {
          yield samplingError(
            'xai_harness_tool_call_invalid',
            'xAI Responses returned a malformed tool-call transaction.',
          )
          return
        }
        // A fresh socket can return a call already present in the restored history.
        // Reject the whole batch before publishing any executable call. Identical
        // action arguments with a fresh call ID are valid (e.g. consecutive clicks).
        if (websocketSample?.mode === 'full' && toolCalls.length && wireRequest.input.some(item =>
          (item.type === 'function_call' || item.type === 'custom_tool_call') && callIds.has(item.call_id)
        )) {
          yield samplingError('duplicate_tool_call_id', 'Responses repeated a tool call from the restored history. No calls from this batch were executed.')
          return
        }
        if (
          (turn.terminalStatus !== 'completed' && !outputCutOff && !turn.steered && !interruptedContinuation)
          || (turn.terminalStatus === 'completed' && !turn.protocolValid)
          || (
            turn.finishReason !== 'stop'
            && turn.finishReason !== 'length'
            && turn.finishReason !== 'tool_calls'
            && !contentFiltered
            && !turn.steered
            && !interruptedContinuation
          )
          || (!turn.steered && !interruptedContinuation && (turn.finishReason === 'tool_calls') !== (toolCalls.length > 0))
        ) {
          yield samplingError(
            'xai_harness_response_incomplete',
            'xAI Responses returned an incomplete or invalid model turn.',
          )
          return
        }
        if (request.finalOutput && request.finalOutput.toolMode !== 'available' && toolCalls.length > 0) {
          yield samplingError(
            'xai_harness_final_output_tool_conflict',
            'xAI Responses combined a structured final output with tool calls.',
            true,
          )
          return
        }
        const recoverableCutoff = outputCutOff && request.finalOutput?.toolMode === 'available'
        const deferFinalOutput = recoverableCutoff || continuationRequested
        if (request.finalOutput && !recoverableCutoff && contentFiltered) {
          yield samplingError(
            'xai_harness_content_filter',
            'xAI Responses filtered the structured final output.',
          )
          return
        }
        if (
          request.finalOutput && !deferFinalOutput
          && toolCalls.length === 0
          && (
            turn.terminalStatus !== 'completed'
            || !turn.protocolValid
            || turn.finishReason !== 'stop'
            || turn.terminalContentVerified !== true
            || turn.refusalObserved
          )
        ) {
          const reconciliationFailed = turn.error?.code === 'response_output_reconciliation_failed'
            || turn.terminalContentVerified !== true
            || turn.refusalObserved
          yield samplingError(
            reconciliationFailed
              ? 'xai_harness_final_output_reconciliation_failed'
              : 'xai_harness_final_output_incomplete',
            reconciliationFailed
              ? 'xAI Responses structured output lacked matching non-refusal terminal evidence.'
              : 'xAI Responses did not complete the structured-final-output sampling.',
            reconciliationFailed,
          )
          return
        }

        const textSuffix = remainingStreamedDelta(streamedText, turn.content)
        const reasoningSuffix = remainingStreamedDelta(streamedReasoning, turn.reasoningContent)
        if (textSuffix === null || reasoningSuffix === null) {
          yield samplingError(
            'xai_harness_stream_reconciliation_failed',
            'xAI streamed content did not match its terminal response.',
          )
          return
        }
        if (textSuffix) yield harnessContentDelta('text_delta', textSuffix)
        if (reasoningSuffix && exposeReasoning) {
          yield harnessContentDelta('reasoning_delta', reasoningSuffix)
        }
        const answer = request.finalOutput && !deferFinalOutput && toolCalls.length === 0 ? responsesStructuredAnswer(turn) : undefined
        const parsedFinalOutputValue = request.finalOutput && answer !== undefined
          ? parseHarnessStructuredFinalOutput(request.finalOutput.name, answer) ?? undefined
          : undefined
        const finalOutputValue = usesOpenAIResponsesFormat(config.provider) && request.finalOutput && parsedFinalOutputValue
          ? normalizeOpenAIFinalOutputValue(parsedFinalOutputValue, request.finalOutput.jsonSchema)
          : parsedFinalOutputValue
        if (request.finalOutput && !deferFinalOutput && toolCalls.length === 0 && !finalOutputValue) {
          yield samplingError(
            'xai_harness_final_output_invalid',
            'xAI Responses returned malformed or non-object structured output.',
            true,
          )
          return
        }
        if (httpSizeFallbackSubmitted && request.finalOutput && finalOutputValue) {
          try {
            snapshotHarnessFinalOutput(request.finalOutput, finalOutputValue)
          } catch {
            yield samplingError('xai_harness_final_output_invalid', 'xAI Responses structured output did not match the requested schema.')
            return
          }
        }
        if (finalOutputValue) {
          yield Object.freeze({ type: 'final_output' as const, value: finalOutputValue })
        } else {
          for (const call of toolCalls) {
            yield Object.freeze({ type: 'tool_call' as const, call })
          }
        }
        // Native function items are replayable only after the canonical calls
        // have passed validation and reached the Harness.
        if (!outputCutOff) {
          if (diagnosticsEnabled && turn.terminalStatus === 'completed' && turn.responseId) {
            comparison = { sessionId: request.sessionId, model, endpoint: config.baseUrl, principal, id: turn.responseId }
          }
          yield {
            type: 'provider_continuation',
            continuation: createProviderContinuation(continuationScope(config, model), {
              outputItems: (isOpenAIResponsesChannel(config.provider)
                ? turn.outputItems.filter(item => item.type !== 'reasoning' || !item.status || item.status === 'completed')
                : turn.outputItems) as unknown as JsonObject[],
              ...(astra ? { astra: astra as unknown as JsonObject } : {}),
              ...(reasoningReplay && !astra?.options.persistent ? { reasoningReplay } : {}),
              ...(compression && { imageContextCompression: compression }),
              ...(config.provider === 'openai-codex' && turn.steered && !turn.outputItems.length && !turn.content && !toolCalls.length
                ? { steered: true } : {}),
              ...(serverContinuation ? { endTurn: false } : {}),
            }),
          }
        }
        if (!retainEarlyEvidence) yield terminalMetadata
        if (outputCutOff) {
          yield Object.freeze({
            type: 'done' as const,
            finishReason: contentFiltered ? 'content_filter' : 'length',
            nextAction: 'incomplete' as const,
            outcome: {
              status: 'incomplete' as const,
              reason: contentFiltered ? 'content_filter' : 'max_tokens',
              message: contentFiltered
                ? 'The provider filtered part of the response.'
                : 'The provider reached the output token limit before finishing the response.',
              retryable: !request.finalOutput || request.finalOutput.toolMode === 'available',
            },
          })
          return
        }
        const needsProviderContinuation = continuationPending
          || (turn.steered && !liveSteerRejected)
          || discardedToolDrafts
          || (serverContinuation && toolCalls.length === 0)
        yield Object.freeze({
          type: 'done' as const,
          finishReason: toolCalls.length > 0 ? 'tool_calls' : serverContinuation ? 'end_turn_false' : turn.finishReason,
          // A steered terminal can be followed by an explicit successor creation
          // failure. With no real successor pending, Core can send the saved input now.
          ...(needsProviderContinuation ? { nextAction: 'provider_continuation' as const } : {}),
          ...(discardedToolDrafts ? { discardUnfinishedToolDrafts: true as const } : {}),
          ...(turn.hostedActivitiesIncomplete ? {
            nextAction: 'incomplete' as const,
            outcome: {
              status: 'incomplete' as const,
              reason: 'provider_hosted_activity_incomplete',
              message: httpSizeFallbackSubmitted ? '供应商搜索未完成。已保留本次输出。' : '供应商搜索未完成。已保留本次输出，可以重试当前采样。',
              retryable: !httpSizeFallbackSubmitted,
            },
          } : {}),
        })
      } catch (error) {
        if (buffering) yield { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: null } }
        if (attempt.cancelled(error)) throw abortError()
        if (attempt.timedOut || error instanceof ProviderStreamIdleTimeoutError) {
          controller.abort()
          yield adaptProviderError(responseError('xai_stream_idle_timeout', 'xAI Responses provider stream exceeded its idle timeout.', !hostedActivityObserved))
          return
        }

        // Only a pre-admission HTTP status may feed the normal retry or
        // context-overflow policies after the explicitly rejected WS attempt.
        if (httpSizeFallbackSubmitted && !isExplicitSizeFallbackHttpRejection(httpSizeFallbackStatus) && (hostedActivityObserved || !isRetryableTransportConnectionError(error))) {
          yield samplingError('openai_http_delivery_unknown', 'Responses HTTP stream failed after submission. Delivery could not be confirmed.')
          return
        }
        if (!hostedActivityObserved && !codexActivityObserved && declaresWebSearch(wireRequest) && classifyProviderHostedSearchUnsupported(error)) {
          yield {
            type: 'error', code: 'provider_hosted_search_unsupported', retryable: false,
            message: error instanceof Error ? error.message : 'Provider does not support the requested web_search tool.',
          }
          return
        }
        // Bind transport evidence to the final event identity consumed by routing.
        const failure = unsentResponsesSocketFailure(error) ?? error
        const detail = failure && typeof failure === 'object' ? failure as Record<string, unknown> : undefined
        const code = responsesErrorCode(failure)
        const routeStatus = compatibleErrorStatus(config, failure)
        const inferredStatus = routeStatus ?? inferOpenAIProtocolErrorStatus(code, detail?.message)
        const status = errorStatus(failure) ?? inferredStatus
        const evidence = detail && status !== undefined && !isUnknownResponsesSocketDelivery(failure)
          ? { ...detail, message: detail.message, code, status, activityObserved: hostedActivityObserved || codexActivityObserved || detail.activityObserved === true }
          : failure
        const transportFailure = adaptProviderError(transportError(failure, config.provider, routeStatus))
        // A disconnect can discard a draft. Keep the stricter activity guard for
        // protocol rejections, and never replay remote work or a steering handoff.
        const interruptedDraft = isInterruptedResponsesSocket(failure) && !continuationPending
        yield attempt.failure(withProviderRequestFailure(transportFailure, evidence, config),
          hostedActivityObserved || (codexActivityObserved && !interruptedDraft))
      } finally {
        attempt.dispose()
      }
    },
  })
}
