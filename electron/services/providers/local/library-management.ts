// SPDX-License-Identifier: MPL-2.0
import { ToolObjectInputError } from '@shared/tools/toolObjectInput'
import { dialog } from 'electron'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { decideModel } from '@shared/providers/modelDirectory'
import { DEFAULT_MODEL_IDLE_MINUTES } from '@shared/contracts/localRuntime'
import { modelLibraryHelp, parseLibraryIntent, type LibraryIntent } from '@shared/contracts/modelLibraryManagement'
import { isEnginePackage, managedRegistration, packageById, type PackageDescriptor } from '@shared/contracts/localModelCatalog'
import type { SettingValue } from '@shared/settings/settingsOperations'
import type { SettingsExecutionContext } from '../../config/app-settings-service'
import { currentAgentManagementService } from '../../config/agent-management'
import { loadConfig } from '../../config/config-store'
import { applyProviderConfiguration } from '../../config/provider-configuration-store'
import { discoverModels, identifyLocalModel, inspectRepository, localHardware } from './model-discovery'
import { wavInfo } from '../../tools/audio-generation/wav'
import { engineOptions, object, publicRepo } from './engine-manifest'
import { engineDiagnostic, planAdaptation, registerAdaptation, type PluginAction } from './model-adaptation'
import { inferenceSandbox } from './inference-sandbox'
import { managedModel } from './managed-models'
import { resolveRecipe } from './model-engines'
import { controlLocalRuntime } from './runtime-control'
import { requestManagedGeneration } from './generation-service'
import { storedLocalRuntime } from './runtime-options'

const json = (value: unknown): SettingValue => JSON.parse(JSON.stringify(value ?? null))
type Context = SettingsExecutionContext & {
  changed: () => void
  plugin?: PluginAction
  engineReview?: import('../../extensions/inference-engine-review').EngineReview
}
const details = (value: object) => ({ status: 'completed', ...value })
const failed = (message: string, cause?: unknown) => ({ status: 'failed', message, diagnostic: engineDiagnostic(message, cause) })

function channel(provider: string) {
  const providers = loadConfig().providers
  const item = providers[provider]
  const settings = item?.localRuntime
  if (!Object.hasOwn(providers, provider) || !item?.baseUrl || settings?.engine !== 'generation'
    || !settings.managedPackage || item.protocolAdapterId || item.authType === 'oauth') throw new Error('local_endpoint_changed')
  const runtime = managedModel(settings.managedPackage, settings)
  return { provider, settings, runtime, baseUrl: item.baseUrl, model: runtime.recipe.model,
    descriptor: packageById(settings.managedPackage)!, disabled: !!item.modelPolicy?.disabled || !!item.modelAllowlistUnavailable || !!item.modelPolicyUnavailable
      || !decideModel(item, runtime.recipe.model).available }
}

async function approve(context: Context, label: string, after: object, force = false) {
  context.assertCurrent()
  const result = await context.approve([{ key: 'provider.model-library', label, before: null, after: json(after) }], force)
  if (!result.approved) return { status: result.status === 'cancelled' ? 'cancelled' : 'blocked', message: result.message ?? 'settings_approval_required' }
  context.assertCurrent()
}

function installing(provider: string) {
  return { status: 'running', provider, verified: false, next: { action: 'status', provider } }
}

async function prepare(input: LibraryIntent, context: Context, signal: AbortSignal) {
  const device = await localHardware()
  let imported: string | undefined
  if (input.action === 'import') {
    context.assertCurrent()
    const selection = await dialog.showOpenDialog(input.single
      ? { properties: ['openFile'], filters: [{ name: 'Safetensors', extensions: ['safetensors'] }] }
      : { properties: ['openDirectory'] })
    if (selection.canceled || !selection.filePaths[0]) return { status: 'cancelled' }
    imported = selection.filePaths[0]
  }
  const plan = imported ? undefined : await inspectRepository(input.repository!, device, signal)
  const recipe = plan?.recipe ?? await identifyLocalModel(imported!, !!input.single)
  const descriptor = packageById(recipe.id)!
  const source = imported ? input.single ? 'file' : 'local' : plan?.source
  const model = source ? input.model ?? plan!.item.name : recipe.model
  if (!source && input.model && input.model !== model) return failed('model_alias_invalid')
  const { baseUrl, localRuntime: settings } = managedRegistration(descriptor, model, source, input.idleMinutes ?? DEFAULT_MODEL_IDLE_MINUTES)
  if (!storedLocalRuntime(settings, baseUrl).localRuntime) return failed('local_settings_invalid')
  const id = resolveRecipe(recipe.id, settings).id
  const providers = loadConfig().providers
  const prior = Object.entries(providers).find(([, entry]) => entry.localRuntime?.managedPackage === recipe.id
    && resolveRecipe(recipe.id, entry.localRuntime).id === id)
  const label = (source || recipe.plugin ? model : recipe.id).toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || recipe.id
  // Generation routes accept channel ids up to 128 characters.
  const stem = 'local-' + (label.length <= 118 ? label : id)
  let provider = prior?.[0] ?? stem
  for (let i = 2; !prior && Object.hasOwn(providers, provider); i++) provider = stem + '-' + i
  const before = structuredClone(providers[provider])
  if (!prior && before || prior && (prior[1].modelPolicy?.disabled || prior[1].localRuntime?.generationModels?.[model]?.enabled !== true)) {
    return failed('provider_generation_conflict')
  }
  const runtime = managedModel(recipe.id, settings)
  if (prior && (runtime.ready || runtime.installing)) return { ...(runtime.installing ? installing(provider) : { status: 'completed', provider, verified: runtime.verified }),
    model, reused: true, state: runtime.snapshot(provider, prior[1].localRuntime ?? settings) }
  const generation = runtime.generation
  const plugin = recipe.plugin
  const labelText = plugin ? '信任并配置本地推理插件 · ' + model : '安装本地模型 · ' + model
  const denied = await approve(context, labelText, { provider, model, engine: descriptor.engine,
    ...(plugin && { package: plugin.packageId, version: plugin.version, digest: plugin.digest, sources: plugin.origins,
      dependencies: plugin.dependencies.map(d => d.pin), execution: plugin.custom ? '自定义 Python' : 'Diffusers',
      sandbox: inferenceSandbox(), permissions: '权重只读，推理时禁止联网' }),
    ...(imported ? { imported } : { ...plan?.item, origins: [...new Set(plan?.files.map(file => file.origin))] }),
    base: descriptor.basePackage, idleMinutes: settings.idleMinutes }, !!plugin)
  if (denied) return denied
  const current = loadConfig().providers
  if (!isDeepStrictEqual(current[provider], before) || runtime.generation !== generation || runtime.busy
    || runtime !== managedModel(recipe.id, settings) || !prior && Object.values(current).some(c => c.baseUrl === baseUrl)) {
    return failed('local_endpoint_changed')
  }
  if (!prior) {
    applyProviderConfiguration({ provider, displayName: model, authType: 'api_key', baseUrl, localRuntime: settings })
    context.changed()
  }
  context.assertCurrent()
  if (runtime.ready) return details({ provider, model, reused: true, state: runtime.snapshot(provider, settings) })
  const job = runtime.install(provider, imported, { signal: input.background ? undefined : signal, reviewed: plan?.files, approvedDigest: plugin?.digest })
    .finally(context.changed)
  if (input.background) {
    void job.catch(() => context.changed())
    return { ...installing(provider), model, packageId: id }
  }
  await job
  context.assertCurrent()
  const state = runtime.snapshot(provider, prior?.[1].localRuntime ?? settings)
  const phase = state.modelPackage?.phase
  return { status: phase === 'ready' ? 'completed' : phase === 'cancelled' ? 'cancelled' : 'failed',
    provider, model, packageId: id, state, verified: false,
    ...(state.modelPackage?.error && { message: state.modelPackage.error, diagnostic: engineDiagnostic(state.modelPackage.error) }) }
}

function sample(descriptor: PackageDescriptor) {
  const prompt = 'A small blue ceramic teapot on a wooden table'
  switch (descriptor.kind) {
    case 'image': return { prompt, size: descriptor.visual?.sizes?.[0] ?? '512x512', outputFormat: 'png' }
    case 'audio': return { prompt: 'Soft rain falling on leaves', kind: 'ambience', seconds: Math.min(2, descriptor.audio?.maxSeconds ?? 2), steps: descriptor.audio?.steps?.[0] ?? descriptor.audio?.defaultSteps }
    case 'video': return { prompt: 'Gentle waves rolling onto a sandy shore', durationSec: descriptor.visual?.durationSec,
      fps: descriptor.visual?.fps, aspectRatio: descriptor.visual?.ratios?.[0] }
    case 'model3d': return { prompt, mode: 'geometry' }
    default: throw new Error('model_import_invalid')
  }
}

export function verifyMedia(kind: string, bytes: Uint8Array) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const marker = (offset: number) => b.toString('ascii', offset, offset + 4)
  if (kind === 'audio') {
    try { return { kind, size: b.length, sha256: createHash('sha256').update(b).digest('hex'), ...wavInfo(b) } }
    catch { throw new Error('model_worker_response_invalid') }
  }
  const valid = b.length > 32 && (
    kind === 'image' && b.readUInt32BE() === 0x89504e47 && marker(12) === 'IHDR' && b.readUInt32BE(16) > 0 && b.readUInt32BE(20) > 0 && marker(b.length - 8) === 'IEND'
    || kind === 'video' && marker(4) === 'ftyp' && b.includes('moov') && b.includes('mdat')
    || kind === 'model3d' && marker(0) === 'glTF' && b.readUInt32LE(4) === 2 && b.readUInt32LE(8) === b.length && marker(16) === 'JSON')
  if (!valid) throw new Error('model_worker_response_invalid')
  return { kind, size: b.length, sha256: createHash('sha256').update(b).digest('hex'),
    ...(kind === 'image' && { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }) }
}

async function serviceAction(input: LibraryIntent, context: Context, signal: AbortSignal) {
  const { provider, model, baseUrl, descriptor, settings, runtime, disabled } = channel(input.provider!)
  const promptLanguage = descriptor.visual?.promptLanguage ?? descriptor.audio?.promptLanguage
  const state = () => runtime.snapshot(provider, settings)
  if (input.action === 'status') return details({ provider, model, promptLanguage, disabled, state: state(), verified: runtime.verified,
    ...(runtime.installing && { next: installing(provider).next }) })
  const generation = runtime.generation
  const check = () => {
    context.assertCurrent()
    const next = channel(provider)
    if (next.runtime !== runtime || generation !== runtime.generation || next.disabled !== disabled
      || next.baseUrl !== baseUrl || !isDeepStrictEqual(next.settings, settings)) throw new Error('local_endpoint_changed')
  }
  if (input.action === 'cancel' || input.action === 'release') {
    if (input.action === 'release' && (runtime.inFlight || !state().owned)) return failed('local_generation_busy')
    if (input.action === 'cancel' && !runtime.installing) return failed('model_installation_missing')
    const denied = await approve(context, (input.action === 'cancel' ? '取消安装 · ' : '释放显存 · ') + model, { provider, model })
    if (denied) return denied
    check()
    if (input.action === 'release' && runtime.inFlight) return failed('local_generation_busy')
    return details({ state: await controlLocalRuntime({ action: input.action === 'cancel' ? 'cancelPackage' : 'stop', provider, baseUrl }, context.changed) })
  }
  if (disabled || !runtime.ready || !settings.generationModels?.[model]?.enabled) return failed('model_not_installed')
  if (input.action === 'route') {
    const owner = currentAgentManagementService()
    if (!owner || !runtime.verified) return failed('model_verification_required')
    const receipt = await owner.execute({ target: 'routing', action: 'save', scope: input.scope ?? 'session',
      ...(input.profileId && { id: input.profileId }), generation: { kind: descriptor.kind, mode: 'model', channelId: provider, model } },
    { ...context, assertCurrent: () => { check(); if (!runtime.verified) throw new Error('model_verification_required') } })
    return { ...receipt, provider, model, promptLanguage }
  }
  const denied = await approve(context, '本地推理验证 · ' + model, { provider, model, kind: descriptor.kind })
  if (denied) return denied
  check()
  const bytes = await requestManagedGeneration(provider, baseUrl, settings, { ...sample(descriptor), ...(input.testPrompt && { prompt: input.testPrompt }), model, seed: 42 }, signal)
  check()
  const output = verifyMedia(descriptor.kind, bytes)
  runtime.markVerified(generation)
  return details({ provider, model, verified: true, promptLanguage, output, state: state() })
}

async function adapt(input: LibraryIntent, context: Context, signal: AbortSignal) {
  const device = await localHardware()
  let repository = input.repository!
  let adaptation: object = { reusedEngine: true }
  if (input.action === 'trial') {
    if (!context.plugin) return failed('plugin_management_required')
    const spec = context.engineReview?.prepare(input.engine) ?? object(input.engine)
    const opts = engineOptions(spec)
    if (typeof spec.adapter !== 'string' || opts.pipeline) return failed('model_adapter_build_missing')
    context.assertCurrent()
    context.engineReview?.claimTrial(spec)
    const registration = await registerAdaptation({ spec: { ...spec, model: opts.model } }, context.plugin)
    if (registration.failure) return registration.failure
    repository = registration.packageId
    const plugin = resolveRecipe(repository).plugin
    if (!plugin?.custom || plugin.digest !== registration.digest) throw new Error('model_plugin_unverified')
    adaptation = { ...registration, custom: true, repository: opts.repository }
  } else {
    try {
      const found = await inspectRepository(repository, device, signal)
      if (found.item.kind !== 'image') return failed('model_custom_adapter_required')
      if (!found.source) repository = found.recipe.id
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'model_import_invalid') throw error
      if (!context.plugin) return failed('plugin_management_required')
      const plan = await planAdaptation(repository, device, input.pipeline, signal)
      context.assertCurrent()
      const registration = await registerAdaptation(plan, context.plugin)
      if (registration.failure) return registration.failure
      repository = registration.packageId
      const plugin = resolveRecipe(repository).plugin
      if (!plugin || plugin.digest !== registration.digest || plugin.custom) throw new Error('model_plugin_unverified')
      adaptation = { ...plan.evidence, ...registration }
    }
  }
  context.assertCurrent()
  const installed = await prepare({ action: 'install', repository, idleMinutes: input.idleMinutes }, context, signal)
  if (installed.status !== 'completed' || !('provider' in installed) || !installed.provider) return { ...installed, adaptation }
  const provider = installed.provider
  const verified = await serviceAction({ action: 'verify', provider, testPrompt: input.testPrompt }, context, signal)
  const kind = channel(provider).descriptor.kind
  if (!('verified' in verified) || verified.verified !== true || !('output' in verified) || !('state' in verified)) return { ...verified, adaptation }
  return details({ verified: true, evidence: { inference: 'verified', delivery: 'pending' }, channelId: provider, model: installed.model,
    next: { tool: kind === 'model3d' ? 'generate_3d' : 'generate_' + kind, channelId: provider, model: installed.model },
    output: verified.output, adaptation, state: verified.state })
}

export async function manageModelLibrary(raw: unknown, context: Context) {
  const signal = context.signal ?? new AbortController().signal
  try {
    context.assertCurrent()
    const input = parseLibraryIntent(raw)
    if (input.action === 'help') return details(modelLibraryHelp(input.query))
    if (input.action === 'analyze') {
      if (!context.engineReview) return failed('model_review_missing')
      return details(context.engineReview.analyze(input.engine))
    }
    if (input.action === 'adapt' || input.action === 'trial') return await adapt(input, context, signal)
    if (input.action === 'program') {
      if (!publicRepo(input.repository) || input.sourceRepository && !publicRepo(input.sourceRepository)) return failed('model_repository_invalid')
      const { readModelDocumentation } = await import('../../extensions/inference-engine-author')
      const [hardware, hub, github] = await Promise.all([
        localHardware(), readModelDocumentation(input.repository, 'README.md', false, signal),
        input.sourceRepository ? readModelDocumentation(input.sourceRepository, '@files', true, signal, input.commit) : undefined,
      ])
      context.assertCurrent()
      context.engineReview?.record(input.repository, 'README.md', false, hub)
      if (github && input.sourceRepository) context.engineReview?.record(input.sourceRepository, '@files', true, github)
      return details({ program: 'custom_adapter_v1', repository: input.repository, kind: input.kind,
        sourceRepository: input.sourceRepository, hardware, hub, github,
        next: 'Use documentation to inspect the config, .safetensors header and upstream Python definitions. Optional analyze summarizes inspected sources. Use help(query="trial") for adapter formats.' })
    }
    if (input.action === 'documentation') {
      const { readModelDocumentation } = await import('../../extensions/inference-engine-author')
      const doc = await readModelDocumentation(input.repository!, input.file ?? 'README.md', !!input.github, signal, input.commit)
      context.assertCurrent()
      context.engineReview?.record(input.repository!, input.file ?? 'README.md', !!input.github, doc)
      return details(doc)
    }
    if (input.action === 'hardware') return details({ hardware: await localHardware() })
    if (input.action === 'search' || input.action === 'inspect') {
      const result = await discoverModels({ action: 'discover', query: input.query, kind: input.kind, repository: input.repository,
        hub: input.hub ?? 'huggingface.co' }, signal)
      context.assertCurrent()
      return { status: result.error ? 'partial' : 'completed', ...result }
    }
    if (input.action === 'install' || input.action === 'import') return await prepare(input, context, signal)
    if (input.provider) {
      const providers = loadConfig().providers
      if (Object.hasOwn(providers, input.provider)) return await serviceAction(input, context, signal)
      const matches = Object.keys(providers).filter(key => {
        const runtime = providers[key].localRuntime
        return runtime?.managedPackage && Object.hasOwn(runtime.generationModels ?? {}, input.provider!)
      })
      if (matches.length !== 1) return { ...failed(matches.length ? 'model_provider_ambiguous' : 'model_provider_missing'), candidates: matches }
      return await serviceAction({ ...input, provider: matches[0] }, context, signal)
    }
    const inspect = async () => {
      const { library, schedule } = await controlLocalRuntime({ action: 'library', op: 'inspect' }, context.changed)
      if (!library) throw new Error('local_generation_busy')
      const providers = Object.entries(loadConfig().providers).flatMap(([provider, item]) => {
        const setting = item.localRuntime
        if (!setting?.managedPackage) return []
        if (isEnginePackage(setting.managedPackage) && !packageById(setting.managedPackage)) return []
        const recipe = resolveRecipe(setting.managedPackage, setting)
        return [{ provider, model: recipe.model, packageId: recipe.id, source: setting.packageSource,
          state: managedModel(setting.managedPackage, setting).snapshot(provider, setting).modelPackage }]
      })
      return { library, schedule, providers }
    }
    if (input.action === 'list') return details(await inspect())
    const request = input.action === 'uninstall' ? { op: 'uninstall' as const, id: input.packageId! }
      : input.action === 'clean_cache' ? { op: 'cleanCache' as const }
        : input.action === 'set_budget' ? { op: 'setBudget' as const, budgetMiB: input.budgetMiB! }
          : input.action === 'release_idle' ? { op: 'releaseIdle' as const } : input.action === 'migrate' ? { op: 'migrate' as const } : undefined
    if (!request) return failed('local_runtime_invalid_request')
    const { library } = await inspect()
    const item = library.items.find(row => row.id === input.packageId)
    if (input.action === 'uninstall' && !item) return failed('model_package_invalid')
    const denied = await approve(context, '模型资源库 · ' + input.action, { ...request, root: library.root, item, cache: library.cache },
      input.action === 'uninstall' || input.action === 'migrate' || input.action === 'clean_cache')
    if (denied) return denied
    const current = (await inspect()).library
    context.assertCurrent()
    if (current.root !== library.root || !isDeepStrictEqual(current.items, library.items)) return failed('local_endpoint_changed')
    return details(await controlLocalRuntime({ action: 'library', ...request }, context.changed))
  } catch (error) {
    if (signal.aborted) return { status: 'cancelled' }
    if (error instanceof Error && error.message === 'model_import_invalid') {
      return { ...failed(error.message), next: 'Check the repository with documentation. For a new architecture read hbs-local-model-author and check existing plugins before creating an engine.' }
    }
    if (error instanceof ToolObjectInputError) return { status: 'failed', message: error.path === '/engineJson'
      ? 'model_engine_json_invalid' : 'local_runtime_invalid_request', diagnostic: error.diagnostic }
    const message = error instanceof Error && /^(?:[a-z_]+|model_engine_\w+)$/u.test(error.message) ? error.message : 'model_library_operation_failed'
    return { status: 'failed', message, diagnostic: engineDiagnostic(message, error, raw) }
  }
}
