// SPDX-License-Identifier: MPL-2.0
import { localAudioProfile, packageById } from '@shared/contracts/localModelCatalog'
import type { LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import { createHmac, randomBytes } from 'node:crypto'
import {
  IMAGE_OUTPUT_FORMAT_VALUES, MAX_SOURCE_IMAGE_COUNT, QWEN_IMAGE, UPSCALE_IMAGE_SIZES, nativeImageOperations, nativeImageOutput,
  supportsNativeImageOperations, type ImageOutputFormat, type NativeImageOperation,
} from '@shared/contracts/modalityRouting'
import { imageFormatSupport } from '../../tools/image-generation/image-output'
import { isHbsFullAccessTurn, type HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import { inspectConfiguredModalityChannel } from '../../tools/modality-provider-credentials'
import { directoryCapabilities, type DirectoryCapability, type DirectoryItem } from '@shared/providers/modelDirectory'
import { catalogProduct } from '@shared/providers/catalogSelection'
import { loadConfig, type AppConfig } from '../../config/config-store'
import { getSessionById, getSessionSecurityInstanceId } from '../../persistence/database/app-database'
import { prepareGeneration } from '../../tools/generation-parameters'
import { rankedAutomaticModels, readModelDirectory } from './model-directory'
import { sessionModelScope, type ChatTarget } from './agent-model-routes'
import { media, mediaPurpose, mediaTools, modelOperations, type ModelPurpose } from './agent-model-access'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
const referenceKey = randomBytes(32)
type Request = {
  purpose: ModelPurpose; operation?: NativeImageOperation; search?: string; channelId?: string; model?: string; modelRef?: string
  sourceCount?: number; outputFormat?: ImageOutputFormat
  requires?: DirectoryCapability[]; offset?: number; limit?: number; details?: boolean; inputFrom?: number
}

function parse(value: unknown, index: number): Request | undefined {
  if (!record(value) || typeof value.purpose !== 'string') return
  const alias = nativeImageOperations.find(op => op === value.purpose)
  const purpose = alias ? (alias === 'svg_layering' && !value.inputFrom && !value.sourceCount ? 'image' : 'image-edit') : value.purpose
  const operation = alias ?? value.operation
  if (!Object.hasOwn(modelOperations, purpose) || (alias && value.operation !== undefined)
    || operation !== undefined && (!nativeImageOperations.some(op => op === operation)
      || purpose !== 'image-edit' && !(purpose === 'image' && operation === 'svg_layering'))) return
  if (Object.keys(value).some(k => !['purpose', 'operation', 'search', 'channelId', 'model', 'modelRef', 'requires', 'offset', 'limit', 'details', 'inputFrom', 'sourceCount', 'outputFormat'].includes(k))) return
  for (const k of ['search', 'channelId', 'model', 'modelRef']) {
    const field = value[k]
    if (field !== undefined && (typeof field !== 'string' || !field.trim())) return
  }
  if (value.requires !== undefined && (!Array.isArray(value.requires)
    || !value.requires.every((key: unknown) => directoryCapabilities.some(kind => key === kind)))) return
  for (const k of ['offset', 'limit', 'inputFrom']) {
    const n = value[k]
    if (n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < (k === 'offset' ? 0 : 1))) return
  }
  if (typeof value.inputFrom === 'number' && value.inputFrom > index || value.details !== undefined && typeof value.details !== 'boolean') return
  if (value.sourceCount !== undefined && (purpose !== 'image-edit' || typeof value.sourceCount !== 'number'
    || !Number.isSafeInteger(value.sourceCount) || value.sourceCount < 1 || value.sourceCount > MAX_SOURCE_IMAGE_COUNT
    || operation === 'layer_decomposition' && value.sourceCount !== 1)) return
  if (value.outputFormat !== undefined && (purpose !== 'image' && purpose !== 'image-edit'
    || !IMAGE_OUTPUT_FORMAT_VALUES.some(format => format === value.outputFormat)
    || operation && value.outputFormat !== (operation === 'svg_layering' ? 'svg' : 'png'))) return
  return { ...value, purpose, operation } as Request
}

function channelSafe(id: string) {
  return !!id && !/[\u0000-\u001f]|:\/\/|[?&](?:token|key|api_key)=/iu.test(id)
}

/** Describe the registered adapter, not the capabilities of every engine serving this ID.
 * Keep graph internals, filenames, prompts and arbitrary custom slot names out of the result. */
function localGeneration(settings: LocalRuntimeSettings, model: string) {
  const entry = settings.generationModels?.[model]
  if (!entry || entry.kind === 'live') return
  const { media, size, resolution, mode, locked, seed } = entry
  const configured = size ? { size } : resolution ? { resolution } : mode ? { mode } : undefined
  const defaults = { ...(!locked && configured), ...(seed !== undefined && { seed }) }
  const preferences = {
    ...(Object.keys(defaults).length && { configuredDefaults: defaults }),
    ...(locked && configured && { fixed: configured }),
  }
  if (settings.managedPackage) return { ...preferences, protocol: 'managed', limitsSource: 'managed_package' }
  const external = { ...preferences, limitsSource: 'unknown' }
  if (media?.protocol === 'comfyui') {
    const fields = entry.kind === 'audio' ? ['prompt', 'kind', 'seed', 'steps', 'durationSec']
      : entry.kind === 'model3d' ? ['prompt', 'mode', 'faceCount', 'pbr', 'textureResolution']
        : entry.kind === 'video'
          ? ['prompt', 'negativePrompt', 'aspectRatio', 'resolution', 'seed', 'fps', 'durationSec', 'numFrames', 'steps', 'guidanceScale', 'generateAudio']
          : ['prompt', 'negativePrompt', 'size', 'seed', 'n', 'steps', 'guidanceScale', 'quality', 'imageSize', 'aspectRatio', 'background', 'inputFidelity', 'frameCount', 'frameDurationMs']
    const bound = (key: string) => Object.hasOwn(media.bindings, key)
    const dimension = entry.kind === 'video' ? 'resolution' : 'size'
    return { ...external, protocol: media.protocol, requiredFiles: Object.keys(media.files ?? {}),
      boundParameters: fields.filter(key => bound(key) || key === dimension && bound('width') && bound('height')) }
  }
  if (media?.protocol === 'vllm-videos') return { ...external, protocol: media.protocol, mode: media.mode,
    optionalExtensions: ['numFrames', 'steps', 'guidanceScale', 'referenceVideoPaths'] }
  return { ...external, protocol: settings.generationProtocol ?? 'openai',
    ...((entry.kind === 'image' || entry.kind === 'image-edit') && { optionalExtensions: ['n', 'steps', 'guidanceScale', 'negativePrompt'] }) }
}

type Session = { sessionId: string; instance: string; config: AppConfig; metadata: Readonly<Record<string, unknown>>; active?: ChatTarget | undefined }

/** No result table. The digest is only a compact equality check on a freshly
 * authorized row. Session replacement and process restart invalidate old refs. */
function directory(session: Session) {
  const { config, metadata, active } = session
  const scope = sessionModelScope(config, metadata, active)
  const rows = rankedAutomaticModels(config, readModelDirectory(config)).filter(item =>
    item.visible && channelSafe(item.provider) && channelSafe(item.model))
  const cache = new Map<string, ReturnType<typeof project>>()
  function parameters(row: DirectoryItem, purpose: ModelPurpose) {
    const kind = purpose === 'image-edit' ? 'image' : purpose
    return kind === 'image' || kind === 'video'
      ? prepareGeneration(scope.scoped, kind, row.provider, row.model, {},
        config.providers[row.provider]?.localRuntime?.generationModels?.[row.model], { settings: scope.settings, profile: scope.profile, metadata }).defaults
      : undefined
  }
  function native(row: DirectoryItem) {
    return inspectConfiguredModalityChannel(row.provider, config,
      endpoint => !!endpoint.interactionsUrl && supportsNativeImageOperations(endpoint.protocol, row.model))?.providerId === 'google'
  }
  function imageFormat(row: DirectoryItem, purpose: ModelPurpose, explicit?: ImageOutputFormat) {
    const configured = explicit ?? parameters(row, purpose)?.outputFormat
    return IMAGE_OUTPUT_FORMAT_VALUES.find(format => format === configured)
  }
  function formatAllowed(row: DirectoryItem, purpose: ModelPurpose, explicit?: ImageOutputFormat) {
    if (purpose !== 'image' && purpose !== 'image-edit') return true
    const format = imageFormat(row, purpose, explicit)
    if (format !== 'svg' && format !== 'gif') return true
    return !!inspectConfiguredModalityChannel(row.provider, config, endpoint =>
      endpoint.supportsImageGeneration && (purpose !== 'image-edit' || endpoint.supportsImageEdit) && imageFormatSupport(endpoint.protocol, row.model, format) === 'supported')
  }
  function project(purpose: ModelPurpose, operation?: NativeImageOperation) {
    const route = scope.preference(purpose)
    const { target } = route
    const eligible = route.mode === 'off' ? [] : rows.filter(row => (!route.localOnly || row.source === 'local')
      && scope.supports(row, purpose) && (!operation || native(row)))
    const selected = target.reason ? undefined : eligible.find(row => row.provider === target.provider && row.model === target.model)
    const candidates = eligible.map(row => {
      const ref = createHmac('sha256', referenceKey).update(JSON.stringify([
        session.sessionId, session.instance, purpose, operation, route.revision, route.source, row.identity, parameters(row, purpose),
        row.provider, row.model, row.source, row.capabilities, row.contextWindow, row.maxOutputTokens,
        config.providers[row.provider]?.defaultModel, config.providers[row.provider]?.modelPolicy?.favorites?.includes(row.model),
      ])).digest('base64url').slice(0, 24)
      return { row, ref: 'mr_' + ref, preferred: selected === row }
    }).sort((a, b) => Number(b.preferred) - Number(a.preferred))
    return { route, selected, candidates }
  }
  function lookup(purpose: ModelPurpose, operation?: NativeImageOperation) {
    const key = purpose + '/' + (operation ?? '')
    const result = cache.get(key) ?? project(purpose, operation)
    cache.set(key, result)
    return result
  }
  function describe(row: DirectoryItem, purpose: ModelPurpose) {
    const product = catalogProduct(row.provider, { id: row.model, capabilities: row.capabilities }, purpose)
    const runtime = config.providers[row.provider]?.localRuntime
    const local = runtime?.engine === 'generation' && localGeneration(runtime, row.model)
    const visual = packageById(runtime?.managedPackage)?.visual
    return { ...((purpose === 'image' || purpose === 'image-edit') && native(row) && {
        operations: purpose === 'image-edit' ? nativeImageOperations : ['svg_layering'], upscaleSizes: UPSCALE_IMAGE_SIZES, maxSourceImages: MAX_SOURCE_IMAGE_COUNT,
        upscaleInput: '发送时逐张检查尺寸与比例。8K 要求源图超过 2048 个 32×32 图块，或长边至少 4096 像素。' }),
      ...(row.provider === 'qwen' && row.model === QWEN_IMAGE && (purpose === 'image' || purpose === 'image-edit') && {
        maxSourceImages: 10, transparentBackground: true, consistentEdit: purpose === 'image-edit',
      }),
      ...(purpose === 'audio' && { format: 'wav', ...(row.source === 'local'
        ? { durationMode: local && 'boundParameters' in local && !local.boundParameters.includes('durationSec') ? 'workflow' : 'parameter',
          kindsSource: runtime?.managedPackage ? 'managed_package' : runtime?.generationModels?.[row.model]?.audioKinds ? 'configured' : 'default',
          ...localAudioProfile(runtime, row.model) }
        : { kinds: ['sfx', 'ambience', 'instrumental'], minSeconds: 0.1, maxSeconds: 360, durationMode: 'prompt' }) }),
      ...(local && { localGeneration: local }),
      ...(visual && { visual: { ...visual,
        ...(visual.sizes && { sizesAreSuggestions: true, dimensionMultiple: 8 }),
        ...(visual.maxFrames !== undefined && { fpsAndDurationAreDefaults: true }) } }),
      branch: product.branchId, preview: product.preview, variant: product.variantKind,
      contextWindow: row.contextWindow, maxOutputTokens: row.maxOutputTokens, thinkingTiers: row.thinkingTiers,
      parameters: parameters(row, purpose), cost: 'unknown', evidence: 'local_snapshot' }
  }
  return { lookup, describe, formatAllowed, imageFormat }
}

function sameTarget(row: DirectoryItem, provider?: string, model?: string) {
  return (!provider || row.provider === provider) && (!model || row.model === model)
}

export function queryAgentModels(sessionId: string, grants: ReadonlySet<string>, input: unknown, active?: ChatTarget,
  permissionState?: Readonly<HbsTurnPermissionState>) {
  const management = grants.has('configure_provider')
  const purposes = (Object.keys(modelOperations) as ModelPurpose[]).filter(p => management || media(p) && grants.has(mediaTools[p]))
  if (!purposes.length) return { reason: 'tool_unavailable' }
  if (!record(input)) throw new Error('invalid_model_query')
  if (!Object.keys(input).length) return { purposes,
    usage: '图像原生操作可用 purpose=upscale、layer_decomposition、svg_layering；调用时指定对应 operation。传 purpose，或 steps 数组批量预检。可用 search、channelId、model、requires、details、modelRef、offset、limit。inputFrom 引用前序步骤，从 1 开始。图片可指定 outputFormat，编辑用 sourceCount 声明源图数（默认 1，分层 SVG 无来源时按文字生成）。ZIP 须解包选图再用，真实文件及尺寸在调用时校验。仅返回本地快照，费用和实际调用结果需另行核实。' }
  const batch = Object.hasOwn(input, 'steps')
  const steps = batch ? input.steps : [input]
  if (!Array.isArray(steps) || !steps.length || batch && Object.keys(input).length !== 1) throw new Error('invalid_model_steps')
  const session = getSessionById(sessionId)
  const instance = getSessionSecurityInstanceId(sessionId)
  if (!session || !instance) return { reason: 'session_unavailable' }
  const config = loadConfig()
  const view = directory({ config, sessionId, instance, metadata: session.metadata ?? {}, active })
  const fullAccess = permissionState?.sessionId === sessionId && isHbsFullAccessTurn(permissionState)
  const targets: Array<{ row: DirectoryItem; output: string | undefined; localOnly: boolean } | undefined> = []
  const results = steps.map((value: unknown, index: number) => {
    const request = parse(value, index)
    if (!request) return { reason: 'invalid_or_unsupported_operation' }
    const { purpose, operation, search, requires, channelId, model, modelRef, offset = 0, limit = 8, inputFrom } = request
    if (!purposes.includes(purpose)) return { purpose, reason: 'tool_unavailable' }
    const { route, selected, candidates } = view.lookup(purpose, operation)
    const tool = media(purpose) && grants.has(mediaTools[purpose]) ? mediaTools[purpose] : undefined
    const filtered = candidates.filter(({ row, ref }) => sameTarget(row, channelId, model)
      && (!modelRef || ref === modelRef) && (!requires || requires.every(kind => row.capabilities.includes(kind)))
      && (!search || (row.provider + ' ' + row.model).toLowerCase().includes(search.toLowerCase()))
      && (operation || view.formatAllowed(row, purpose, request.outputFormat)))
    const explicit = Boolean(operation || request.outputFormat || channelId || model || modelRef || search || requires?.length)
    const choice = explicit && filtered.length === 1 ? filtered[0] : filtered.find(item => item.preferred)
    const output = operation ? nativeImageOutput(operation, request.sourceCount ?? 1)
      : choice && (purpose === 'image' || purpose === 'image-edit')
        ? view.imageFormat(choice.row, purpose, request.outputFormat) ?? 'raster' : undefined
    const previous = inputFrom === undefined ? undefined : targets[inputFrom - 1]
    const transfer = inputFrom === undefined ? undefined : !previous || !choice ? 'unresolved_input'
      : previous.localOnly && choice.row.source !== 'local' ? 'local_only'
        : !['image-edit', 'video', 'model3d'].includes(purpose) || !previous.output || previous.output === 'svg' ? 'unsupported_input'
          : previous.output === 'zip' ? 'extract_image_required' : undefined
    const reason = route.mode === 'off' ? 'disabled' : !filtered.length ? modelRef ? 'stale_or_unavailable_reference'
      : route.localOnly ? 'local_only' : 'no_eligible_model' : transfer
    const needsConfirmation = (row: DirectoryItem) => !fullAccess && !reason && previous
      && previous.row.provider !== row.provider && row.source !== 'local'
    const confirm = choice && needsConfirmation(choice.row)
    if (!reason && choice) targets[index] = { row: choice.row, output, localOnly: route.localOnly }
    const items = filtered.slice(offset, offset + limit).map(({ row, ref, preferred }) => ({
      channelId: row.provider, model: row.model, source: row.source, capabilities: row.capabilities,
      preferred, favorite: config.providers[row.provider]?.modelPolicy?.favorites?.includes(row.model) ?? false,
      ...(tool && !transfer && !(previous?.localOnly && row.source !== 'local') && { modelRef: ref }),
      ...(needsConfirmation(row) && { requiresConfirmation: true }),
      ...(request.details || modelRef ? view.describe(row, purpose) : {}),
    }))
    return { purpose, tool, operation, ...(output && { output }), reason, ready: !reason && !confirm && !!choice,
      ...(confirm && { requiresConfirmation: true, hint: '素材交接须在发送时核对实际文件版本、目标及授权。' }), mode: route.mode, source: route.source, localOnly: route.localOnly,
      default: selected ? { channelId: selected.provider, model: selected.model } : undefined,
      ...(!reason && !choice && { needsSelection: true }),
      defaultIssue: selected ? undefined : route.target.reason ?? 'default_not_eligible',
      ...(reason && { hint: reason === 'extract_image_required' ? '上一步交付 ZIP。请先解包，选择其中的栅格图片作为源图，不能直接传入压缩包。'
        : transfer ? '先确认输入类型与渠道，未转交素材。' : modelRef ? '重新查询当前用途。' : '检查渠道、名单、用途与访问范围。' }),
      total: filtered.length, items, ...(offset + items.length < filtered.length && { nextOffset: offset + items.length }) }
  })
  return batch ? { steps: results } : results[0]
}

/** An explicit model string or an omitted selector must honor the same
 * locality boundary. Pin both fields to avoid executor fallback to a peer. */
export function localMediaArguments(purpose: ModelPurpose, args: Readonly<Record<string, unknown>>,
  config: AppConfig, metadata: Readonly<Record<string, unknown>>, activeProvider?: string): Record<string, unknown> | undefined {
  if (args.provider !== undefined && args.channelId !== undefined) return
  const scope = sessionModelScope(config, metadata, activeProvider ? { provider: activeProvider } : undefined)
  const { target } = scope.preference(purpose)
  const provider = args.channelId ?? args.provider ?? target.provider
  const model = args.model ?? target.model
  if (typeof provider !== 'string' || typeof model !== 'string') return
  const item = readModelDirectory(config, provider).find(row => row.model === model)
  if (!item?.available || item.source !== 'local' || !scope.supports(item, purpose)) return
  if (!item.automatic && (args.model !== undefined || target.reason || target.provider !== provider || target.model !== model)) return
  const { provider: _provider, ...rest } = args
  return { ...rest, channelId: provider, model }
}

/** Only a real media tool can consume a reference. The caller has already
 * checked its turn authority and reviewed the original, unmodified arguments. */
export function resolveAgentModelReference(sessionId: string, name: string, args: Readonly<Record<string, unknown>>,
  config: AppConfig, metadata: Readonly<Record<string, unknown>>, activeProvider?: string): Record<string, unknown> | undefined {
  const instance = getSessionSecurityInstanceId(sessionId)
  if (!instance || typeof args.modelRef !== 'string' || args.model !== undefined
    || args.channelId !== undefined || args.provider !== undefined) return
  const purpose = mediaPurpose(name, args)
  if (!purpose) return
  const operation = nativeImageOperations.find(op => op === args.operation)
  if (args.operation !== undefined && !operation) return
  const { candidates } = directory({ sessionId, instance, config, metadata,
    active: activeProvider ? { provider: activeProvider } : undefined }).lookup(purpose, operation)
  const match = candidates.find(item => item.ref === args.modelRef)
  if (!match) return
  const { modelRef: _reference, ...rest } = args
  return { ...rest, channelId: match.row.provider, model: match.row.model }
}
