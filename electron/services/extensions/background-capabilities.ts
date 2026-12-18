// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type { HarnessContentPart, HarnessModel } from '@hongbaoshu/harness-core'
import type { BackgroundRoute } from '@shared/extensions/backgroundTasks'
import {
  capabilityPlan, inferenceCapabilities, type AuxiliaryPlan, type AuxiliaryTarget,
} from '@shared/providers/auxiliaryRouting'
import { resolveApiProviderConfig } from '../chat/providers/api-provider-config'
import { isJsonObject } from '@shared/providers/providerContinuationJson'
import { acceptsModelMedia } from '../providers/capabilities/model-input-capabilities'
import { AuxiliaryError, runAuxiliaryInference } from '../chat/selection-ai/auxiliary-inference'
import { loadConfig, type AppConfig } from '../config/config-store'
import { resolveHostEffectiveRegexPacks } from '../config/regex-rules-settings'
import { storedAuxiliarySettings } from '../config/stored-capability-routes'
import { SessionRegexRuntime } from '../harness/regex/session-regex-runtime'
import { releaseRegexVault } from '../harness/regex/session-regex-vaults'
import type { UsageContext } from '../persistence/agent-usage-observer'
import { inspectAuxiliaryTarget, originalPluginTarget, routeStamp } from '../providers/auxiliary-models'
import { extensionOutputContract } from './extension-agent-inference'
import { validateKnownMediaBytes } from './extension-plugin-service-bridge'
import { modalityRoute } from './background-modality-routing'
import { executeModality, inspectOcr } from './background-modality-execution'

interface CapabilityRequest {
  purposeId?: string
  installationId?: string
  taskId?: string
  capability: string
  localOnly?: boolean
  mediaTypes?: string[]
}

export interface CapabilityExecution extends CapabilityRequest {
  installationId: string
  taskId: string
  usage: UsageContext
  signal: AbortSignal
  assertCurrent(): void
  instruction: string
  data: unknown
  schema?: Record<string, unknown>
  media?: { bytes: Buffer; mimeType: string; name: string }[]
  select?: (target: AuxiliaryTarget) => void
}

function supportsInput(config: AppConfig, target: AuxiliaryTarget, mediaTypes: readonly string[]) {
  if (!mediaTypes.length) return true
  const { provider, modelId: model } = target
  try {
    const candidate = resolveApiProviderConfig(provider, model, config)
    return !!candidate && mediaTypes.every(type => acceptsModelMedia(candidate, type))
  } catch { return false }
}

function inferenceRoute(config: AppConfig, input: CapabilityRequest) {
  const settings = storedAuxiliarySettings(config.auxiliaryRouting)
  const route = capabilityPlan(settings, input, originalPluginTarget(config), input.localOnly)
  const media = input.mediaTypes ?? []
  const targets = route.targets.filter(target => supportsInput(config, target, media))
  const plan: AuxiliaryPlan = { localOnly: route.localOnly, targets }
  const selected = targets.find(target => !inspectAuxiliaryTarget(config, target, plan.localOnly).reason)
  const target = selected ?? targets[0] ?? route.targets[0]
  const reason = route.reason ?? (media.length && input.capability !== 'media.understand' || !targets.length
    ? 'unsupported_input' : !selected && target ? inspectAuxiliaryTarget(config, target, plan.localOnly).reason : undefined)
  const stamps = route.targets.map(candidate => routeStamp(config, candidate.provider, candidate.modelId))
  return { plan, stamps, source: route.source, localOnly: plan.localOnly, provider: target?.provider, model: target?.modelId, reason }
}

export async function inspectBackgroundCapability(input: CapabilityRequest): Promise<BackgroundRoute> {
  const config = loadConfig()
  const route = inferenceCapabilities.some(id => id === input.capability)
    ? inferenceRoute(config, input) : modalityRoute(config, input)
  if (input.capability === 'document.ocr' && !route.reason) route.reason = await inspectOcr(input.mediaTypes)
  const revision = createHash('sha256').update(JSON.stringify([input.installationId, input.taskId, ...input.purposeId ? [input.purposeId] : [], input.capability, route])).digest('hex')
  const { provider, model, source, localOnly, reason } = route
  return { provider, model, source, localOnly, reason, available: !reason, revision }
}

function protectedModel(input: CapabilityExecution, id: string, base: HarnessModel, target: AuxiliaryTarget, local: boolean): HarnessModel {
  const regex = new SessionRegexRuntime(id, { sceneIds: ['chat', 'plugin'], isRemoteProvider: !local,
    backendType: 'native_agent', apiProvider: target.provider, modelId: target.modelId }, resolveHostEffectiveRegexPacks())
  if (!input.schema) return regex.model(base)
  if (!isJsonObject(input.schema)) throw new AuxiliaryError('invalid_schema')
  const contract = extensionOutputContract(input.schema, base.capabilities?.finalOutputJsonSchema)
  const model = regex.model({ ...base, async *stream(request) {
    // Some native protocols emit both the JSON text and its parsed final_output.
    let streamed = false
    for await (const event of base.stream(request)) {
      if (event.type === 'text_delta' && event.delta) streamed = true
      if (event.type !== 'final_output') yield event
      else if (!streamed) yield { type: 'text_delta', delta: JSON.stringify(event.value) }
    }
  } })
  return { ...model, async *stream(request) {
    yield* model.stream({ ...request, finalOutput: contract.finalOutput,
      context: contract.context ? [...request.context, contract.context] : request.context })
  } }
}

/** The caller owns authorization, material leases, output validation and durable delivery. */
export async function executeBackgroundCapability(input: CapabilityExecution): Promise<unknown> {
  input.signal.throwIfAborted()
  input.assertCurrent()
  const mediaTypes = input.media?.map(item => item.mimeType) ?? []
  for (const item of input.media ?? []) validateKnownMediaBytes(item.bytes, item.mimeType)
  if (!inferenceCapabilities.some(id => id === input.capability)) return executeModality({ ...input, mediaTypes })
  if (input.capability === 'media.understand' && !mediaTypes.length) throw new AuxiliaryError('unsupported_input')
  const scope = { ...input, mediaTypes }
  const route = inferenceRoute(loadConfig(), scope)
  if (route.reason) throw new AuxiliaryError(route.reason)
  const media = input.media?.map((item): HarnessContentPart => ({
    type: item.mimeType.startsWith('image/') ? 'image' : 'file',
    name: item.name, source: { type: 'base64', mediaType: item.mimeType, data: item.bytes.toString('base64') },
  }))
  const id = 'plugin-task:' + randomUUID()
  try {
    return await runAuxiliaryInference({
      task: { installationId: input.installationId, taskId: input.taskId, resolve(config) {
        const current = inferenceRoute(config, scope)
        return current.reason || current.source !== route.source ? undefined : current.plan
      } },
      plan: route.plan, usage: input.usage, signal: input.signal, select: input.select, media,
      current() { input.assertCurrent(); return true },
      systemPrompt: input.instruction, userPrompt: typeof input.data === 'string' ? input.data : JSON.stringify(input.data),
      protect: (model, target, local) => protectedModel(input, id, model, target, local),
      consume(text) {
        if (!text.trim()) throw new AuxiliaryError('invalid_output')
        return input.schema || input.capability === 'text.extract' ? JSON.parse(text) as unknown : text
      },
    })
  } finally { releaseRegexVault(id) }
}
