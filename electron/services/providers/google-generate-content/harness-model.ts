// SPDX-License-Identifier: MPL-2.0
import { isDeepStrictEqual } from 'node:util'
import { createProviderStreamAttempt } from '../protocol/provider-stream-attempt'
import { googleErrorAfterOutput } from './protocol-error'
import { cacheCounterEvidence, emitNativeRuntimeObservation } from '../diagnostics/native-runtime-observer'
import { recordGeminiCacheReceipt } from './cache-receipt'
import {
  cloneFrozenJsonValue,
  isJsonObject,
  serializeCanonicalJson,
  serializeJson,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { projectGoogleServiceTier, resolveGoogleServiceTierRoute } from '@shared/providers/googleServiceTier'
import { resolveProviderStreamIdleTimeoutMs } from '@shared/providers/provider-stream-idle-timeout'
import { harnessContentDelta, harnessToolDelta, parseHarnessStructuredFinalOutput, summarizeProviderHostedActivityCounts } from '../protocol/harness-model-primitives'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { prepareProviderImageWireRequest } from '../assets/provider-image-request-budget'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { isRetryableTransportConnectionError, withProviderRequestFailure } from '../protocol/provider-request-failure'
import { buildProviderRequestManifest, createIncrementalProviderManifest } from '../protocol/provider-request-manifest'
import { observeServiceTier, hasProviderRequestManifestObserver, providerTransportProgress, publishProviderRequestManifest } from '../protocol/provider-request-manifest-observer'
import { projectGoogleVisitedSources, projectGoogleWebCitations } from '../protocol/provider-web-citations'
import {
  DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL,
  stripGoogleModelPrefix,
  usesOfficialGoogleGenerateContent,
} from './endpoint'
import {
  applyResolvedGoogleFiles,
  GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES,
  resolveGoogleHarnessRequestFiles,
} from './file-media'
import { prepareGoogleGenerateContentImages, type GoogleInlineImageOccurrenceRecord } from './image-upload'
import { GoogleHostedSearchObserver } from './hosted-search'
import { googleContinuationScope } from './continuation'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { GoogleFunctionCallStream, GoogleUsageAccumulator } from '@hongbaoshu/ai'
import { GeminiFileProcessingError, invalidateGeminiUploadedFileByUri } from './wire-client'
import {
  type GeminiGenerateContentRequest,
  type GeminiGenerateContentResponse,
  type GeminiPart,
  type GoogleGenerateContentTransport,
} from './wire-client'
import { type CreateGoogleGenerateContentHarnessModelOptions } from './harness-contract'
import { inlineImageKey } from './harness-history'
import {
  abortError,
  readErrorStatus,
  BLOCKED_FINISH_REASONS,
  sanitizeGoogleErrorMessage,
  PRE_OUTPUT_RETRYABLE_FINISH_ERRORS,
  RETRYABLE_INCOMPLETE_FINISH_REASONS,
  transportError,
} from './harness-response'
import { createGoogleGenerateContentWireRequest, containsProjectedImage } from './harness-request'
export { googleContinuationScope } from './continuation'
export { type CreateGoogleGenerateContentHarnessModelOptions } from './harness-contract'
export { type GoogleWireModelSlice, googleWireModelSlices, createGoogleGenerateContentWireRequest } from './harness-request'

/** A 400 may mention the flag while rejecting a different part of the tool definition. */
function argumentStreamRejection(message: string): 'model' | 'request' | undefined {
  const field = /\bstream(?:ing)?[\s_-]*function[\s_-]*call[\s_-]*arguments?\b/iu.exec(message)
  if (!field) return undefined
  const before = message.slice(0, field.index)
  const after = message.slice(field.index + field[0].length)
  if (/\b(?:unknown|unrecognized|unsupported|unexpected) (?:name|field|parameter|argument)[:\s]*['"\x60]?$/iu.test(before)) {
    return /\b(?:with|when|unless|if)\b/iu.test(after) ? 'request' : 'model'
  }
  const rejection = /^['"\x60]?\s+(?:is |are )?(?:not supported|unsupported|not allowed)\b(.*)/iu.exec(after)
  if (!rejection) return undefined
  return /^[.\s]*$/u.test(rejection[1]!) ? 'model' : 'request'
}

export function createGoogleGenerateContentHarnessModel(
  options: Readonly<CreateGoogleGenerateContentHarnessModelOptions>,
): HarnessModel {
  const imageManifest = createIncrementalProviderManifest(inlineImageKey)
  const generateContentImageHistory = new BoundedLruMap<string, Map<string, GoogleInlineImageOccurrenceRecord>>(256)
  const unsupportedArgumentStreams = new Set<string>()
  const { interactions } = options
  return Object.freeze({
    releaseTurn: (sessionId: string, turnId: string) => interactions.releaseTurn(sessionId, turnId),
    get capabilities() {
      const config = options.getConfig()
      return Object.freeze({
        toolCalls: true,
        reasoning: true,
        ...(config.finalOutputJsonSchemaCapabilityOverride === false
          ? {}
          : { finalOutputJsonSchema: true as const }),
      })
    },
    async *stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      const config = Object.freeze({ ...options.getConfig() })
      const model = stripGoogleModelPrefix(request.modelId?.trim() || config.model?.trim() || DEFAULT_GOOGLE_GENERATE_CONTENT_MODEL)
      let transport: GoogleGenerateContentTransport | null
      try {
        transport = options.getTransport(request.modelId)
      } catch (error) {
        yield withProviderRequestFailure({
          type: 'error',
          code: 'google_endpoint_invalid',
          message: error instanceof Error ? error.message : 'Google Gemini endpoint configuration is invalid.',
          retryable: false,
        }, error)
        return
      }
      if (!transport) {
        yield Object.freeze({
          type: 'error' as const,
          code: 'google_credentials_missing',
          message: 'Google Gemini API credentials are not configured.',
          retryable: false,
        })
        return
      }

      const attempt = createProviderStreamAttempt(request, options.registerAbortController,
        resolveProviderStreamIdleTimeoutMs(config, { speedTier: request.speedTier }))
      const { controller } = attempt
      const scope = googleContinuationScope(config, request.modelId)
      const hosted = new GoogleHostedSearchObserver(
        config.provider.trim().toLowerCase(),
        Boolean(request.hostedTools?.some((tool) => tool.capability === 'web.search')),
      )
      let serverToolObserved = false
      let recordInterruptedUsage: (() => void) | undefined
      const recording = {
        sessionId: request.sessionId,
        turnId: request.turnId,
        requestId: request.requestId,
        provider: config.provider,
        model,
      }

      try {
        if (request.signal.aborted) throw abortError()
        const activeTransport = transport
        const endpointKey = JSON.stringify([transport.endpoint.canonicalEndpoint, model])
        const cachedUris = new Set<string>()
        const forceUploadDigests = new Set<string>()
        const media = { config, transport: activeTransport, recording, signal: controller.signal, cachedUris, forceUploadDigests }
        const officialGoogleRoute = usesOfficialGoogleGenerateContent(config)
        const usesFilesApi = !activeTransport.endpoint.isVertex && officialGoogleRoute
        let disableStreamFunctionCallArguments = unsupportedArgumentStreams.has(endpointKey)
        let rememberArgumentStreamRejection = false
        const prepareWire = async () => {
          cachedUris.clear()
          const start = performance.now()
          const resolved = await resolveGoogleHarnessRequestFiles(request, media)
          const filePreparationMs = Math.round(performance.now() - start)
          const projectWire = (candidate: HarnessModelRequest, turnContextIndex?: number) => createGoogleGenerateContentWireRequest(
            config, applyResolvedGoogleFiles(candidate, request, resolved),
            { streaming: config.requestMode !== 'non_streaming', disableStreamFunctionCallArguments, turnContextIndex },
          )
          return { wire: projectWire(request), projectWire, filePreparationMs }
        }
        let prepared: Awaited<ReturnType<typeof prepareWire>>
        try {
          prepared = await prepareWire()
        } catch (error) {
          if (attempt.cancelled(error)) {
            throw abortError()
          }
          if (readErrorStatus(error) !== undefined || isRetryableTransportConnectionError(error)) {
            throw error
          }
          yield Object.freeze({
            type: 'error' as const,
            code: error instanceof GeminiFileProcessingError ? 'media_processing_failed' : 'google_harness_request_invalid',
            message: error instanceof Error ? error.message : 'Harness Core produced a Gemini request that could not be projected safely.',
            retryable: false,
          })
          return
        }

        const vertexSharedRequestType = activeTransport.endpoint.isVertex
          ? projectGoogleServiceTier(request.speedTier, model, resolveGoogleServiceTierRoute(config))
          : undefined
        const isStaleFile = (error: unknown) => cachedUris.size > 0 && [400, 403, 404].includes(readErrorStatus(error) ?? 0)
          && error instanceof Error && /\bfile(?:s|[_ -]?(?:uri|data))?\b/iu.test(error.message)
          && (/\b(?:not found|not exist|permission|denied|expired)\b/iu.test(error.message)
            || /\b(?:invalid file[_ -]?uri|file[_ -]?uri (?:is )?invalid)\b/iu.test(error.message))
        let result = yield* interactions.sample({
          request,
          ...prepared,
          ...(vertexSharedRequestType ? { vertexSharedRequestType } : {}),
          attempt,
          isStaleFile,
          media,
        })
        if (result === 'handled') return
        let healedFiles = result === 'stale_file'
        if (healedFiles) {
          for (const uri of cachedUris) invalidateGeminiUploadedFileByUri(uri)
          prepared = await prepareWire()
          result = yield* interactions.sample({
            request,
            ...prepared,
            ...(vertexSharedRequestType ? { vertexSharedRequestType } : {}),
            attempt,
            isStaleFile: () => false,
            media,
          })
          if (result === 'handled') return
        }
        // Only a GenerateContent request needs to fit the entire projected history.
        let wireRequest = await prepareProviderImageWireRequest(request, prepared.projectWire, prepared.wire)
        const observeWire = async () => {
          if (usesFilesApi) {
            const historyKey = `${request.sessionId}\0${endpointKey}`
            wireRequest = await prepareGoogleGenerateContentImages(
              wireRequest,
              media,
              GOOGLE_INLINE_FILE_UPLOAD_THRESHOLD_BYTES,
              generateContentImageHistory.get(historyKey),
              occurrences => { generateContentImageHistory.set(historyKey, occurrences) },
            )
          }
          emitNativeRuntimeObservation(request.sessionId, { kind: 'wire_request', provider: config.provider,
            protocol: 'google-generate-content', requestId: request.requestId, turnId: request.turnId,
            endpoint: activeTransport.endpoint, payload: wireRequest })

          if (hasProviderRequestManifestObserver(request.cacheHint)) {
            const imageTokenEstimator = containsProjectedImage(wireRequest.contents)
              ? (image: Readonly<{ detail: 'auto' | 'low' | 'high' | 'original'; width?: number; height?: number }>) =>
                  estimateProviderImageTokens({ provider: config.provider, model, image })
              : undefined
            const manifest = imageTokenEstimator ? imageManifest : buildProviderRequestManifest
            publishProviderRequestManifest(request.cacheHint, await manifest({
              protocol: 'google-generate-content', model,
              operation: config.requestMode === 'non_streaming' ? 'models.generateContent' : 'models.streamGenerateContent',
              messages: wireRequest.contents,
              ...(wireRequest.systemInstruction ? { system: wireRequest.systemInstruction } : {}),
              tools: wireRequest.tools,
              wireRequest,
              ...(imageTokenEstimator === undefined ? {} : { imageTokenEstimator }),
            }, controller.signal))
          }
        }
        await observeWire()

        const settledParts: GeminiPart[] = []
        const coalescedCitationParts: GeminiPart[] = []
        const toolCalls: Array<{ call: HarnessToolCall; wireId?: string }> = []
        const usedCallIds = new Set<string>()
        for (const msg of request.messages) {
          for (const existingCall of msg.toolCalls ?? []) {
            if (typeof existingCall.id === 'string' && existingCall.id) usedCallIds.add(existingCall.id)
          }
        }
        let nextSyntheticCallIndex = usedCallIds.size
        const allocateCallId = (wireId: string | undefined): string => {
          if (wireId && !usedCallIds.has(wireId)) {
            usedCallIds.add(wireId)
            return wireId
          }
          let candidate = `google_call_${nextSyntheticCallIndex}`
          nextSyntheticCallIndex += 1
          while (usedCallIds.has(candidate)) {
            candidate = `google_call_${nextSyntheticCallIndex}`
            nextSyntheticCallIndex += 1
          }
          usedCallIds.add(candidate)
          return candidate
        }
        const callStream = new GoogleFunctionCallStream(allocateCallId, serializeJson)
        let streamedText = ''
        let lastFinishReason: string | undefined
        let lastFinishMessage: string | undefined
        let usage = new GoogleUsageAccumulator()
        let promptBlockReason: string | undefined
        let modelVersion: string | undefined
        let responseId: string | undefined

        interface HopState {
          responseId?: string
          finishReason?: string
          finishMessage?: string
          continuationToken?: string
          partCount: number
          reportedUsage?: boolean
        }

        let hasEmittedStreamOutput = false
        let initialUsageSnapshot: HarnessModelEvent | undefined
        let deferredUsageEvent: HarnessModelEvent | undefined
        const emitStreamOutput = function* (event: HarnessModelEvent): Generator<HarnessModelEvent> {
          if (!hasEmittedStreamOutput) {
            hasEmittedStreamOutput = true
            if (deferredUsageEvent && !initialUsageSnapshot) {
              initialUsageSnapshot = deferredUsageEvent
              yield deferredUsageEvent
              deferredUsageEvent = undefined
            }
          }
          yield event
        }

        const consumeChunk = function* (chunk: GeminiGenerateContentResponse, hop: HopState): Generator<HarnessModelEvent> {
          if (typeof chunk.modelVersion === 'string' && chunk.modelVersion) modelVersion = chunk.modelVersion
          if (typeof chunk.responseId === 'string' && chunk.responseId) hop.responseId ??= chunk.responseId
          if (chunk.usageMetadata) {
            hop.reportedUsage = true
            emitNativeRuntimeObservation(request.sessionId, { kind: 'raw_usage', provider: config.provider,
              requestId: request.requestId, turnId: request.turnId, usage: chunk.usageMetadata,
              ...cacheCounterEvidence(chunk.usageMetadata.cachedContentTokenCount) })
            usage.observe(chunk.usageMetadata)
            if (!initialUsageSnapshot) {
              const usageEvent = usage.event(false, false)
              if (usageEvent) {
                if (hasEmittedStreamOutput) {
                  initialUsageSnapshot = usageEvent
                  yield usageEvent
                } else {
                  deferredUsageEvent = usageEvent
                }
              }
            }
          }
          if (chunk.promptFeedback?.blockReason) {
            promptBlockReason = chunk.promptFeedback.blockReason
          }
          const candidate = chunk.candidates?.[0]
          if (!candidate) return
          if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
            hop.finishReason = candidate.finishReason
          }
          if (typeof candidate.finishMessage === 'string' && candidate.finishMessage.trim()) {
            hop.finishMessage = candidate.finishMessage.trim()
          }
          if (typeof candidate.continuationToken === 'string' && candidate.continuationToken.trim()) {
            hop.continuationToken = candidate.continuationToken.trim()
          }
          for (const event of hosted.observe(candidate.groundingMetadata)) {
            yield* emitStreamOutput(event)
          }
          for (const item of callStream.consume(candidate.content?.parts ?? [])) {
            if ('delta' in item) {
              hop.partCount += 1
              yield* emitStreamOutput(harnessToolDelta(item.callId, item.name, item.delta))
              continue
            }
            const part: GeminiPart = item.part
            hop.partCount += 1
            if (part.functionCall && typeof part.functionCall.name === 'string' && part.functionCall.name.trim()) {
              const name = part.functionCall.name.trim()
              const wireId = typeof part.functionCall.id === 'string' && part.functionCall.id.trim()
                ? part.functionCall.id.trim()
                : undefined
              const callId = item.callId ?? allocateCallId(wireId)
              const rawArgs = part.functionCall.args
              let argumentsValue: JsonObject | null = null
              let argumentsJson = '{}'
              if (rawArgs === undefined) {
                argumentsValue = Object.freeze({})
              } else if (isJsonObject(rawArgs)) {
                argumentsValue = cloneFrozenJsonValue(rawArgs)
                // A streamed draft follows wire member order. Core canonicalizes the settled call.
                argumentsJson = item.emittedArgsJson ? serializeJson(rawArgs) : serializeCanonicalJson(rawArgs)
              } else {
                argumentsJson = JSON.stringify(rawArgs) ?? String(rawArgs)
              }
              const call: HarnessToolCall = Object.freeze({
                id: callId,
                name,
                arguments: argumentsValue,
                argumentsJson,
              })
              toolCalls.push({ call, wireId })
              settledParts.push(part)
              coalescedCitationParts.push(part)
              const prefix = item.emittedArgsJson ?? ''
              if (argumentsJson.startsWith(prefix) && argumentsJson.length > prefix.length) {
                yield* emitStreamOutput(harnessToolDelta(callId, name, argumentsJson.slice(prefix.length)))
              }
              continue
            }

            if (part.toolCall || part.toolResponse) {
              // Native media processing can run without visible text or a search activity.
              serverToolObserved = true
              settledParts.push(part)
              coalescedCitationParts.push(part)
              for (const event of hosted.observeServerToolPart(part)) {
                yield* emitStreamOutput(event)
              }
              continue
            }

            if (part.thought === true) {
              settledParts.push(part)
              const thoughtText = typeof part.text === 'string' ? part.text : ''
              const last = coalescedCitationParts.at(-1)
              if (last && last.thought === true) {
                coalescedCitationParts[coalescedCitationParts.length - 1] = {
                  thought: true,
                  text: `${typeof last.text === 'string' ? last.text : ''}${thoughtText}`,
                }
              } else {
                coalescedCitationParts.push({ thought: true, text: thoughtText })
              }
              if (thoughtText.length > 0) {
                yield* emitStreamOutput(harnessContentDelta('reasoning_delta', thoughtText))
              }
              continue
            }

            if (typeof part.text === 'string' || typeof part.thoughtSignature === 'string') {
              const text = typeof part.text === 'string' ? part.text : ''
              settledParts.push(part)
              if (text.length > 0) {
                streamedText += text
                const last = coalescedCitationParts.at(-1)
                if (last && last.thought !== true && typeof last.text === 'string' && !last.functionCall && !last.toolCall && !last.toolResponse) {
                  coalescedCitationParts[coalescedCitationParts.length - 1] = { text: `${last.text}${text}` }
                } else {
                  coalescedCitationParts.push({ text })
                }
                yield* emitStreamOutput(harnessContentDelta('text_delta', text))
              }
            }
          }
        }

        let activeContinuationToken: string | undefined
        const startedAt = Date.now()
        recordInterruptedUsage = () => {
          const partial = usage.event(false, false)
          if (partial) recordGeminiCacheReceipt(request, config, model, {
            protocol: 'google-generate-content', startedAt, mode: 'full', final: false,
            writesDisabled: wireRequest.cacheControl?.mode === 'OFF', usage: partial.usage,
          })
        }
        const seenContinuationTokens = new Set<string>()
        let settledFinal = false
        let wire = 0
        while (true) {
          const hop: HopState = { partCount: 0 }
          const hopWireRequest: GeminiGenerateContentRequest = activeContinuationToken === undefined
            ? wireRequest
            : { ...wireRequest, continuationToken: activeContinuationToken }
          // Only previous hops have settled if transport fails during this continuation.
          const settledUsage = activeContinuationToken ? usage.event(settledFinal, false) : null

          observeServiceTier(request.cacheHint, 'wire', hopWireRequest, vertexSharedRequestType)
          const inference = { signal: controller.signal, recording, vertexSharedRequestType,
            wire: ++wire, onVertexRequestId: (id: string) => { hop.responseId = id },
            onTransportProgress: providerTransportProgress(request.cacheHint) }
          try {
            if (config.requestMode === 'non_streaming') {
              const response = await transport.generateContent(hopWireRequest, inference)
              observeServiceTier(request.cacheHint, 'receipt', response)
              for (const event of consumeChunk(response, hop)) yield event
            } else {
              const stream = transport.streamGenerateContent(hopWireRequest, inference)
              for await (const rawChunk of attempt.watch(stream)) {
                observeServiceTier(request.cacheHint, 'receipt', rawChunk)
                for (const event of consumeChunk(rawChunk, hop)) yield event
              }
            }
          } catch (error) {
            if (activeContinuationToken && !controller.signal.aborted) {
              const receipt = hop.partCount || hop.reportedUsage ? usage.event(false, false) : settledUsage
              if (receipt && !isDeepStrictEqual(receipt, initialUsageSnapshot)) yield receipt
            }
            if (serverToolObserved || hosted.hasActivity || activeContinuationToken) throw googleErrorAfterOutput(error)
            if (hasEmittedStreamOutput) throw error
            if (controller.signal.aborted) throw error
            const rejection = readErrorStatus(error) === 400 && wireRequest.toolConfig?.functionCallingConfig?.streamFunctionCallArguments
              && error instanceof Error && argumentStreamRejection(error.message)
            if (rejection) {
              disableStreamFunctionCallArguments = true
              rememberArgumentStreamRejection = rejection === 'model'
            } else if (!healedFiles && isStaleFile(error)) {
              healedFiles = true
              for (const uri of cachedUris) invalidateGeminiUploadedFileByUri(uri)
            } else throw error
            deferredUsageEvent = undefined
            usage = new GoogleUsageAccumulator()
            prepared = await prepareWire()
            wireRequest = await prepareProviderImageWireRequest(request, prepared.projectWire, prepared.wire)
            await observeWire()
            continue
          }

          if (controller.signal.aborted) throw abortError()
          responseId = hop.responseId
          lastFinishReason = hop.finishReason
          lastFinishMessage = hop.finishMessage
          // A rejected next request does not invalidate a settled single-hop receipt.
          settledFinal = !activeContinuationToken || usage.hasCompleteUsage
          if (promptBlockReason || (hop.finishReason && BLOCKED_FINISH_REASONS.has(hop.finishReason))) {
            break
          }
          if (hop.finishReason !== 'CONTINUATION') {
            break
          }
          const hopAdvanced = hop.partCount > 0 || usage.hasGeneratedTokens
          if (!hop.continuationToken || seenContinuationTokens.has(hop.continuationToken) || !hopAdvanced) {
            lastFinishReason = 'MAX_TOKENS'
            break
          }
          seenContinuationTokens.add(hop.continuationToken)
          usage.beginContinuation()
          initialUsageSnapshot = undefined
          deferredUsageEvent = undefined
          const trailingPart = coalescedCitationParts.at(-1)
          const hopTextUtf8Offset = trailingPart
            && trailingPart.thought !== true
            && typeof trailingPart.text === 'string'
            && !trailingPart.functionCall
            && !trailingPart.toolCall
            && !trailingPart.toolResponse
            ? Buffer.byteLength(trailingPart.text, 'utf8')
            : 0
          hosted.beginContinuationHop(hopTextUtf8Offset)
          activeContinuationToken = hop.continuationToken
        }

        const replaySafe = !serverToolObserved && !hosted.hasActivity
        const cleanFinishMessage = lastFinishMessage
          ? sanitizeGoogleErrorMessage({ message: lastFinishMessage }, config)
          : undefined
        const malformedDetail = lastFinishReason === 'MALFORMED_FUNCTION_CALL'
          ? cleanFinishMessage
            ? `Google Gemini returned a malformed function call: ${cleanFinishMessage}`
            : 'Google Gemini returned a malformed function call.'
          : undefined
        const hasEmittedModelProgress = Boolean(streamedText)
          || toolCalls.length > 0
          || settledParts.some((part) => part.thought === true && typeof part.text === 'string' && part.text.length > 0)
        const unfinishedCall = callStream.hasUnsettledCalls
        const malformedCall = lastFinishReason === 'MALFORMED_FUNCTION_CALL'
          || (lastFinishReason === 'STOP' && unfinishedCall)
        const recoverableMalformedToolCall = malformedCall
          && request.tools.length > 0
          && !request.finalOutput
        const preOutputFinishError = lastFinishReason
          ? PRE_OUTPUT_RETRYABLE_FINISH_ERRORS[lastFinishReason]
          : undefined

        if (preOutputFinishError && !promptBlockReason && !recoverableMalformedToolCall && !hasEmittedStreamOutput) {
          yield Object.freeze({
            type: 'error' as const,
            code: preOutputFinishError.code,
            message: cleanFinishMessage
              ? `${preOutputFinishError.prefix}: ${cleanFinishMessage}`
              : `${preOutputFinishError.prefix}.`,
            retryable: replaySafe,
          })
          return
        }

        const finalUsage = usage.event(settledFinal, false)
        recordInterruptedUsage = undefined
        if (finalUsage) {
          recordGeminiCacheReceipt(request, config, model, {
            protocol: 'google-generate-content', startedAt, mode: 'full',
            writesDisabled: wireRequest.cacheControl?.mode === 'OFF', usage: finalUsage.usage, final: settledFinal,
            failed: Boolean(promptBlockReason || (lastFinishReason && BLOCKED_FINISH_REASONS.has(lastFinishReason))),
          })
          yield finalUsage
        }

        const outputFiltered = !promptBlockReason && lastFinishReason !== undefined
          && ['SAFETY', 'IMAGE_SAFETY', 'RECITATION', 'IMAGE_RECITATION'].includes(lastFinishReason)
          && (!request.finalOutput || request.finalOutput.toolMode === 'available')
        if (promptBlockReason || (!outputFiltered && lastFinishReason && BLOCKED_FINISH_REASONS.has(lastFinishReason))) {
          for (const event of hosted.finish('incomplete')) yield event
          yield Object.freeze({
            type: 'error' as const,
            code: 'google_response_blocked',
            message: `Google Gemini blocked the response (${promptBlockReason ?? lastFinishReason}).`,
            retryable: false,
          })
          return
        }

        if (
          (malformedCall && !recoverableMalformedToolCall)
          || (preOutputFinishError && !hasEmittedModelProgress && !recoverableMalformedToolCall)
        ) {
          const fallbackError = preOutputFinishError ?? PRE_OUTPUT_RETRYABLE_FINISH_ERRORS.MALFORMED_FUNCTION_CALL!
          for (const event of hosted.finish('incomplete')) yield event
          yield Object.freeze({
            type: 'error' as const,
            code: fallbackError.code,
            message: cleanFinishMessage
              ? `${fallbackError.prefix}: ${cleanFinishMessage}`
              : `${fallbackError.prefix}.`,
            retryable: replaySafe,
          })
          return
        }

        if (!lastFinishReason) {
          for (const event of hosted.finish('incomplete')) yield event
          yield { type: 'error', code: 'google_stream_early_eof', message: 'Google Gemini ended the response without a finish reason.', retryable: replaySafe }
          return
        }
        if (lastFinishReason !== 'STOP' && lastFinishReason !== 'MAX_TOKENS' && !recoverableMalformedToolCall && !outputFiltered) {
          for (const event of hosted.finish('incomplete')) yield event
          const reason = lastFinishReason ?? 'early_eof'
          const retryable = replaySafe && RETRYABLE_INCOMPLETE_FINISH_REASONS.has(lastFinishReason)
          const message = lastFinishReason
            ? cleanFinishMessage
              ? `Google Gemini stopped generation (${lastFinishReason}): ${cleanFinishMessage}`
              : `Google Gemini stopped generation (${lastFinishReason}).`
            : cleanFinishMessage
              ? `Google Gemini ended the response without a finish reason: ${cleanFinishMessage}`
              : 'Google Gemini ended the response without a finish reason.'
          yield {
            type: 'done', finishReason: reason, nextAction: 'incomplete',
            outcome: {
              status: 'incomplete',
              reason,
              retryable,
              message,
            },
          }
          return
        }

        if (!outputFiltered && !recoverableMalformedToolCall && !unfinishedCall && settledParts.length === 0 && toolCalls.length === 0 && !streamedText) {
          for (const event of hosted.finish('incomplete')) yield event
          yield Object.freeze({
            type: 'error' as const,
            code: 'google_harness_response_empty',
            message: 'Google Gemini returned an empty model response.',
            retryable: false,
          })
          return
        }

        const truncated = lastFinishReason === 'MAX_TOKENS'
        const incompleteToolGeneration = truncated || recoverableMalformedToolCall || outputFiltered
        const emittedToolCalls = incompleteToolGeneration ? [] : toolCalls
        if (request.finalOutput && request.finalOutput.toolMode !== 'available' && emittedToolCalls.length > 0) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'google_harness_final_output_tool_call',
            message: 'Google Gemini returned a tool call during structured-final-output sampling.',
            retryable: false,
          })
          return
        }

        const finalOutputValue = request.finalOutput && emittedToolCalls.length === 0 && !incompleteToolGeneration
          ? parseHarnessStructuredFinalOutput(request.finalOutput.name, streamedText) ?? undefined
          : undefined
        if (request.finalOutput && emittedToolCalls.length === 0 && !incompleteToolGeneration && !finalOutputValue) {
          yield Object.freeze({
            type: 'error' as const,
            code: 'google_harness_final_output_invalid',
            message: 'Google Gemini returned malformed or non-object structured output.',
            retryable: replaySafe,
          })
          return
        }

        if (rememberArgumentStreamRejection && lastFinishReason === 'STOP') unsupportedArgumentStreams.add(endpointKey)
        for (const entry of emittedToolCalls) {
          yield Object.freeze({ type: 'tool_call' as const, call: entry.call })
        }
        if (incompleteToolGeneration && toolCalls.length > 0) {
          // Gemini delivers functionCall parts atomically and withholds complete sibling
          // calls when MAX_TOKENS or MALFORMED_FUNCTION_CALL interrupts generation; surface
          // an unfinished draft so Harness Core's bounded recovery can continue the turn.
          const firstDraft = toolCalls[0]!.call
          yield harnessToolDelta(firstDraft.id, firstDraft.name)
        }
        if (finalOutputValue) {
          yield Object.freeze({ type: 'final_output' as const, value: finalOutputValue })
        }

        for (const event of hosted.finish(outputFiltered ? 'incomplete' : 'completed')) yield event

        const continuationParts = incompleteToolGeneration
          ? settledParts.filter((part) => !part.functionCall)
          : settledParts
        if (!outputFiltered && (!recoverableMalformedToolCall || continuationParts.length > 0)) {
          yield {
            type: 'provider_continuation',
            continuation: createProviderContinuation(scope, {
              parts: continuationParts as unknown as JsonObject[],
              toolCallIds: emittedToolCalls.map((entry) => entry.call.id),
              ...(lastFinishReason ? { finishReason: lastFinishReason } : {}),
            }),
          }
        }

        const groundingMetadata = hosted.accumulatedGroundingMetadata
        const citations = projectGoogleWebCitations(
          groundingMetadata,
          coalescedCitationParts,
          streamedText,
          officialGoogleRoute ? hosted.suggestions : undefined,
        )
        const visitedSources = groundingMetadata ? projectGoogleVisitedSources(groundingMetadata) : []
        const hostedActivities = hosted.snapshots
        yield Object.freeze({
          type: 'metadata' as const,
          metadata: Object.freeze({
            provider: config.provider.trim().toLowerCase(),
            protocol: 'google-generate-content',
            providerWebCitations: citations as unknown as JsonObject,
            ...(visitedSources.length > 0 ? { providerVisitedSources: visitedSources as unknown as JsonObject[] } : {}),
            ...(hostedActivities.length > 0
              ? { providerHostedActivityCounts: summarizeProviderHostedActivityCounts(hostedActivities) }
              : {}),
            ...(responseId ? { providerRequestId: responseId } : {}),
            ...(modelVersion ? { model: modelVersion } : {}),
            ...(lastFinishReason ? { stopReason: lastFinishReason } : {}),
          }),
        })

        if (outputFiltered) {
          yield { type: 'done', finishReason: lastFinishReason.toLowerCase(), nextAction: 'incomplete', outcome: {
            status: 'incomplete', reason: lastFinishReason.includes('RECITATION') ? 'recitation' : 'content_filter',
            retryable: replaySafe, message: `Google Gemini interrupted the response (${lastFinishReason}).`,
          } }
          return
        }
        const finishReason = recoverableMalformedToolCall
          ? 'malformed_function_call'
          : truncated
            ? 'length'
            : emittedToolCalls.length > 0
              ? 'tool_calls'
              : 'stop'
        yield Object.freeze({
          type: 'done' as const,
          finishReason,
          ...(recoverableMalformedToolCall
            ? {
                nextAction: 'incomplete' as const,
                outcome: {
                  status: 'incomplete' as const,
                  reason: 'malformed_function_call',
                  message: `${malformedDetail ?? 'Google Gemini returned a malformed function call.'} Partial output is retained.`,
                  retryable: replaySafe,
                },
              }
            : truncated
              ? {
                  nextAction: 'incomplete' as const,
                  outcome: {
                    status: 'incomplete' as const,
                    reason: 'max_tokens',
                    message: 'Google Gemini stopped generation at the requested output token limit. Partial output is retained.',
                    retryable: replaySafe,
                  },
                }
              : hosted.snapshots.length > 0
                ? { nextAction: emittedToolCalls.length > 0 ? 'host_tools' as const : 'complete' as const }
                : {}),
        })
      } catch (error) {
        if (attempt.cancelled(error)) {
          for (const event of hosted.finish('cancelled')) yield event
          throw abortError()
        }
        for (const event of hosted.finish('incomplete')) yield event
        yield attempt.failure(transportError(error, Boolean(request.hostedTools?.length), config), serverToolObserved || hosted.hasActivity)
      } finally {
        attempt.dispose()
        // Preserve observed counters on cancellation, even if the consumer
        // stopped reading the generator. Never settle a second usage event.
        try { recordInterruptedUsage?.() } catch { /* Diagnostics only. */ }
      }
    },
  })
}
