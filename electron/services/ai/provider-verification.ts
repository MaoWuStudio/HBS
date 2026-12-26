// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createHarnessCore, throwIfAborted, type HarnessModel } from '@hongbaoshu/harness-core'
import type { ProviderManagementResult } from '@shared/contracts/providerManagement'
import type { DirectModelExecutionRoute } from '@shared/providers/executionRoute'
import type { ProviderConfig } from './types'
import { ProviderManager } from './provider-manager'
import type { ModelProbe } from '@shared/providers/providerModelGovernance'
import { getDb } from '../persistence/database/app-database'
import { agentUsageGeneration } from '../persistence/agent-usage-ledger'
import { beginUsageOperation, meterModel, type UsageContext } from '../persistence/agent-usage-observer'
import { readProviderRequestFailure } from '../providers/protocol/provider-request-failure'
import { rejectedCapability } from '../providers/capabilities/model-execution-policy'
import { acceptsModelMedia } from '../providers/capabilities/model-input-capabilities'
import { modelToolsIdentity } from '../providers/capabilities/model-evidence-identity'
import { beginModelObservation } from '../providers/capabilities/model-observations'
import { defaultOpenAIChatToolReasoning } from '../providers/openai-responses/model-policy'
import { probeSample } from '../providers/auth/provider-probe-samples'

/** A disposable diagnostic, using the same Provider factory and Harness as chat. */
export async function verifyProviderModel(config: ProviderConfig, signal?: AbortSignal,
  options: { item?: ModelProbe; automatic?: boolean; authorize?: () => void } = {}): Promise<NonNullable<ProviderManagementResult['inference']>> {
  if (!config.model) throw new Error('provider_verification_model_required')
  if (signal) throwIfAborted(signal)
  const sessionId = `provider-probe-${randomUUID()}`, token = `hbs-${randomUUID()}`, manager = new ProviderManager()
  const route: DirectModelExecutionRoute = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: config.provider, modelId: config.model }
  const item = options.item ?? 'tools'
  if (item === 'tools' && config.modelCapabilityOverrides?.tools === 'unsupported'
    || item.includes('/') && !acceptsModelMedia(config, item)) throw new Error('provider_capability_disabled')
  const database = getDb(), generation = agentUsageGeneration(database)
  const usage: UsageContext = {
    database, executor: 'system', origin: 'system', trigger: options.automatic ? 'maintenance' : 'manual',
    mode: options.automatic ? 'background' : 'foreground', operation: options.automatic ? 'model_auto_test' : 'model_test',
    capability: item, rootRunId: sessionId, runId: sessionId, workspacePath: null,
  }
  const finish = beginUsageOperation(usage)
  const observe = beginModelObservation(modelToolsIdentity(config), options.automatic ? 'automatic' : 'manual')
  const trace = { kind: 'inference' as const, provider: config.provider, model: config.model }
  let succeeded = false, attempts = 0, accepted = false
  let reason: string | undefined
  let release: (() => void) | undefined, toolCalled = false, harnessCompleted = false, finalText = ''
  let failure: NonNullable<ProviderManagementResult['inference']>['failure']
  try {
    const sample = await probeSample(item)
    if (signal) throwIfAborted(signal)
    manager.configureForExecutionRoute(route, { providerConfig: { ...config, verificationProbe: true, credentialRouting: undefined }, sessionId })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: route, model: config.model })
    release = lease.release
    if (!lease.model) throw new Error('provider_verification_model_unavailable')
    const native = lease.model
    if (item === 'strictJson' && !native.capabilities?.finalOutputJsonSchema
      || item === 'tools' && native.capabilities?.toolCalls === false) throw new Error('provider_protocol_support_required')
    const model: HarnessModel = { capabilities: native.capabilities, async *stream(request) {
      throwIfAborted(request.signal)
      if (!database.open || generation !== agentUsageGeneration(database)) throw new Error('provider_test_reset')
      options.authorize?.()
      attempts++
      for await (const event of meterModel(native, usage, trace).stream(request)) {
        if (event.type === 'error') {
          reason = rejectedCapability(event) ?? readProviderRequestFailure(event)?.kind
            ?? (event.failure?.kind === 'context_window_exceeded' ? 'context_overflow' : 'request_failed')
        }
        if (event.type === 'done' && !event.outcome && event.finishReason !== 'cancelled') accepted = true
        yield event
      }
    } }
    // These limits belong to this two-sampling probe, never ordinary conversations.
    const core = createHarnessCore({ model, compactor: null, config: { retry: { maxAttempts: 1 }, toolLoop: { maxModelTurns: 2, maxToolExecutions: 1 } }, tools: item !== 'tools' ? [] : [{
      name: 'hbs_probe', description: 'Return the verification token. Call once.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: () => { toolCalled = true; return { status: 'completed', content: [{ type: 'text', text: token }] } },
    }] })
    const timeout = AbortSignal.timeout(120_000), probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    for await (const event of core.runTurn({ sessionId, modelId: config.model, signal: probeSignal, maxOutputTokens: 1024,
      message: sample.content,
      reasoning: item === 'tools' ? defaultOpenAIChatToolReasoning(config) : undefined,
      ...(item === 'strictJson' && { finalOutput: { name: 'model_probe', jsonSchema: {
        type: 'object' as const, properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false,
      } } }),
    })) {
      if (event.type === 'turn_completed') {
        harnessCompleted = true
        const response = event.session.messages.filter(message => message.role === 'assistant').at(-1)
        finalText = item === 'strictJson' ? String(response?.finalOutput?.value.result ?? '') : response?.content.filter(part => part.type === 'text').map(part => part.text).join('') ?? ''
      }
      if (event.type === 'turn_failed') {
        const code = reason ?? 'request_failed'
        const adapter = config.protocolAdapterId
        failure = { code, message: adapter ? code + ' · ' + adapter : code }
      }
    }
    if (signal) throwIfAborted(signal)
    const toolResultConsumed = toolCalled && finalText.includes(token)
    succeeded = harnessCompleted && (item === 'tools' ? toolResultConsumed : finalText.trim().toLowerCase() === sample.expected)
    return { model: config.model, harnessCompleted, toolCalled, toolResultConsumed, ok: succeeded, ...(failure ? { failure } : {}) }
  } finally {
    release?.()
    manager.destroyAll()
    finish?.(signal?.aborted ? 'cancelled' : succeeded ? 'completed' : 'failed')
    if (attempts) {
      if (item.includes('/') && accepted) observe?.(item + ':input', 'accepted')
      const rejected = item === 'tools' && reason === 'tools_rejected' || item.includes('/') && reason === 'format_rejected'
      observe?.(item, signal?.aborted ? 'cancelled' : succeeded ? 'verified' : rejected ? 'rejected' : failure ? 'temporary' : 'inconclusive',
        succeeded || signal?.aborted ? undefined : reason ?? (toolCalled ? 'receipt_mismatch' : 'unconfirmed'))
    }
  }
}
