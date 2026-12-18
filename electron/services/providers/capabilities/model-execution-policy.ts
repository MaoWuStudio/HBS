// SPDX-License-Identifier: MPL-2.0
import type { HarnessModel, HarnessModelEvent, HarnessModelRequest } from '@hongbaoshu/harness-core'
import { providerOverflowLimit } from '../protocol/provider-overflow-evidence'
import type { ProviderConfig } from '../../ai/types'
import type { HarnessCoreModelDispatchLease } from '../../ai/provider-manager-harness-core-model'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { resolveMainDispatchContextWindowCapability } from './main-context-capability-resolution'
import { rememberContextWindowOverflowObservation } from './context-window-overflow-observation-store'
import { beginModelObservation } from './model-observations'
import { modelToolsIdentity } from './model-evidence-identity'
import { acceptsModelMedia } from './model-input-capabilities'

function mediaTypes(request: HarnessModelRequest) {
  const types = new Set<string>()
  for (const entry of [...request.messages, ...request.context]) for (const part of entry.content) {
    if (part.type === 'image') types.add(part.source.mediaType ?? 'image/unknown')
    if (part.type === 'file' && part.source.mediaType && /^(?:audio|video|image)\//u.test(part.source.mediaType)) {
      const type = part.source.mediaType
      types.add(/^(?:audio|video|image)\/[a-z0-9.+-]+$/iu.test(type) ? type : type.split('/')[0] + '/unknown')
    }
  }
  return types
}

export function modelInputIssue(config: Readonly<ProviderConfig>, request: HarnessModelRequest, media = mediaTypes(request)) {
  const blocked = config.modelPolicyIssue?.()
  if (blocked) return blocked
  const live = config.liveModelOverrides?.()
  for (const overrides of [config.modelCapabilityOverrides, live]) {
    if (overrides?.tools === 'unsupported' && (request.tools.length || request.hostedTools?.length)) return 'tools_disabled'
    if (overrides?.strictJson === 'unsupported' && request.finalOutput) return 'strict_json_disabled'
    for (const type of media) {
      if (type.startsWith('audio/') && overrides?.audio === 'unsupported') return 'audio_disabled'
      if (type.startsWith('video/') && overrides?.video === 'unsupported') return 'video_disabled'
      if (type.startsWith('image/')) {
        if (overrides?.image === 'unsupported') return 'image_disabled'
        if (overrides?.mediaTypes && !overrides.mediaTypes.some(value => value === type)) return 'image_format_disabled'
      }
    }
  }
  for (const type of media) {
    if (!type.startsWith('image/')) continue
    if (config.visionCapabilityOverride === 'unsupported') return 'image_disabled'
    if (config.visionMediaTypesOverride && !config.visionMediaTypesOverride.some(value => value === type)) return 'image_format_disabled'
    if (config.liveModelOverrides && type !== 'image/unknown' && !acceptsModelMedia(config, type)) return 'image_not_supported'
  }
}

export function rejectedCapability(event: Extract<HarnessModelEvent, { type: 'error' }>) {
  const failure = readProviderRequestFailure(event)
  if (failure?.status !== 400 && failure?.status !== 422) return
  if (/(?:does not support|unsupported|not supported|not allowed).{0,30}(?:tools?|function calling)|(?:tools?|function calling).{0,30}(?:unsupported|not supported|not allowed)/iu.test(event.message)) return 'tools_rejected'
  if (/unsupported (?:image|media) (?:type|format)/iu.test(event.message)) return 'format_rejected'
}

function recordFailure(config: Readonly<ProviderConfig>, event: Extract<HarnessModelEvent, { type: 'error' }>,
  observe: NonNullable<ReturnType<typeof beginModelObservation>>, tools: boolean, types: Set<string>) {
  const limit = providerOverflowLimit(event)
  if (limit && config.model) {
    const { identity } = resolveMainDispatchContextWindowCapability({
      executionRoute: { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: config.provider, modelId: config.model },
      modelId: config.model, canonicalBaseUrl: config.baseUrl, protocolConfig: config,
    })
    if (identity) rememberContextWindowOverflowObservation(identity, limit)
    observe('contextWindow', 'rejected', 'context_overflow')
    return
  }
  const failure = readProviderRequestFailure(event)
  const rejected = rejectedCapability(event)
  if (rejected === 'tools_rejected' && tools) {
    observe('tools', 'rejected', 'tools_rejected')
  } else if (rejected === 'format_rejected' && types.size === 1) {
    for (const type of types) observe(type + ':input', 'rejected', 'format_rejected')
  } else observe('inference', 'temporary', failure?.kind ?? 'unconfirmed')
}

export function governModelExecution(lease: HarnessCoreModelDispatchLease, config: Readonly<ProviderConfig>) {
  if (!lease.model) return lease
  const base = lease.model
  const capabilities = base.capabilities && {
    ...base.capabilities, ...(config.modelCapabilityOverrides?.tools === 'unsupported' && { toolCalls: false }),
  }
  const model: HarnessModel = { ...base, capabilities, async *stream(request) {
    const types = mediaTypes(request)
    const issue = modelInputIssue(config, request, types)
    if (issue) {
      yield { type: 'error', code: issue, message: 'The selected model or endpoint does not permit this request (' + issue + ').', retryable: false }
      return
    }
    const observe = config.liveModelOverrides && !config.verificationProbe
      ? beginModelObservation(modelToolsIdentity(config), 'observed') : undefined
    let tool = false, text = false, structured = false
    for await (const event of base.stream(request)) {
      if (observe && !request.signal.aborted) {
        if (event.type === 'tool_call') tool = true
        if (event.type === 'text_delta' && event.delta.trim()) text = true
        if (event.type === 'final_output') structured = true
        if (event.type === 'done' && !event.outcome && event.finishReason !== 'cancelled' && event.nextAction !== 'incomplete') {
          if (tool && request.tools.length) observe('tools', 'accepted')
          if (text || structured || tool) observe('inference', 'accepted')
          if (structured && request.finalOutput && base.capabilities?.finalOutputJsonSchema) observe('strictJson', 'accepted')
          for (const type of types) observe(type + ':input', 'accepted')
        }
        if (event.type === 'error') recordFailure(config, event, observe, !!request.tools.length, types)
      }
      yield event
    }
  } }
  return Object.freeze({ ...lease, model: Object.freeze(model) })
}
