// SPDX-License-Identifier: MPL-2.0
import { app, dialog } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_MODEL_IDLE_MINUTES, type LibraryAction, type LocalRuntimeSettings, type LocalRuntimeSnapshot, type ModelPackageId, type ModelPackageState } from '@shared/contracts/localRuntime'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { installPackage, packagePaths, type PackagePaths } from './model-package-install'
import { resolveRecipe, type ModelRecipe } from './model-engines'
import type { WeightFile } from './model-sources'
import { inferenceSandbox } from './inference-sandbox'
import { ModelWorker } from './model-worker'
import { ModelScheduler } from './model-scheduler'
import { cleanLibrary, inspectLibrary, migrateLibrary, readLibrarySettings, saveLibrarySettings } from './model-library'

const scheduler = new ModelScheduler()
let maintenance = false
let libraryHome: string | undefined
function settingsFor(home: string) {
  const settings = readLibrarySettings(home)
  if (libraryHome !== home) {
    scheduler.setBudget(settings.budgetMiB)
    libraryHome = home
  }
  return settings
}

function installedWeights(paths: PackagePaths, recipe: ModelRecipe) {
  if (!existsSync(paths.marker) || !existsSync(paths.python)) return
  try {
    const record = JSON.parse(readFileSync(paths.marker, 'utf8'))
    const baseWeights: unknown = record?.baseWeights ?? paths.baseWeights
    if ((!recipe.plugin || record?.engineDigest === recipe.plugin.digest && existsSync(paths.engine))
      && record?.version === recipe.version && typeof record.weights === 'string' && path.isAbsolute(record.weights)
      && (!recipe.code || recipe.code.files.every(item => existsSync(path.join(paths.code, item.file))))
      && (!recipe.base || typeof baseWeights === 'string' && path.isAbsolute(baseWeights)
        && recipe.base.weights.files.every(item => existsSync(path.join(baseWeights, item.file))))
      && recipe.weights.files.every(item => existsSync(path.join(record.weights, item.file)))) {
      return { weights: record.weights as string, reusedBytes: typeof record.reusedBytes === 'number' ? record.reusedBytes : undefined, baseWeights: typeof baseWeights === 'string' ? baseWeights : undefined }
    }
  } catch { throw new Error('model_package_invalid') }
}

export class ManagedModel {
  private readonly worker = new ModelWorker()
  private task?: AbortController
  private last?: ModelPackageState
  private owner?: string
  private pending = 0
  private installedGeneration = 0
  private sequential = false
  private verifiedGeneration?: number
  get verified() { return this.ready && this.verifiedGeneration === this.installedGeneration }
  get generation() { return this.installedGeneration }
  markVerified(generation: number) {
    if (generation !== this.installedGeneration || this.disposed || !this.ready) throw new Error('local_endpoint_changed')
    this.verifiedGeneration = generation
  }
  private disposed = false
  constructor(readonly recipe: ModelRecipe, readonly paths: PackagePaths) {}

  get installing() { return !!this.task }
  get inFlight() { return !!this.pending }
  get busy() { return !!this.task || !!this.pending || this.worker.busy }
  get ready() {
    if (this.task || this.last && this.last.phase !== 'ready') return false
    try { return !!installedWeights(this.paths, this.recipe) }
    catch { return false }
  }

  private bind(provider: string) {
    if (this.disposed || maintenance || this.owner && this.owner !== provider && this.busy) throw new Error('local_generation_busy')
    this.owner = provider
  }

  snapshot(provider: string, settings: LocalRuntimeSettings): LocalRuntimeSnapshot {
    let modelPackage: ModelPackageState = this.last ?? { phase: 'missing' }
    if (!this.task && (modelPackage.phase === 'missing' || modelPackage.phase === 'ready')) {
      try {
        const weights = installedWeights(this.paths, this.recipe)
        modelPackage = weights ? { phase: 'ready', imported: weights.weights !== this.paths.weights,
          ...(weights.reusedBytes && { reusedBytes: weights.reusedBytes }), ...(this.recipe.plugin && { sandbox: inferenceSandbox() }) } : { phase: 'missing' }
      } catch { modelPackage = { phase: 'failed', error: 'model_package_invalid' } }
    }
    const mine = this.owner === provider
    if (mine) this.worker.setIdle(settings.idleMinutes ?? DEFAULT_MODEL_IDLE_MINUTES)
    const worker = this.worker.snapshot
    return {
      owned: mine && worker.owned, status: mine && worker.owned ? 'online' : 'stopped', modelPackage,
      ...(this.sequential && { recovery: 'sequential_offload' as const }),
      maintenance, queuedRequests: mine ? Math.max(0, this.pending - worker.activeRequests) : 0,
      activeRequests: mine ? worker.activeRequests : 0, ...(mine && worker.releaseAt && { releaseAt: worker.releaseAt }),
      models: [{ name: this.recipe.model, loaded: mine && worker.owned }],
    }
  }

  async install(provider: string, imported?: string, options?: { signal?: AbortSignal; reviewed?: WeightFile[]; approvedDigest?: string }) {
    if (this.recipe.plugin && options?.approvedDigest !== this.recipe.plugin.digest) throw new Error('model_engine_approval_required')
    this.bind(provider)
    if (this.busy) throw new Error('local_generation_busy')
    const controller = new AbortController()
    this.installedGeneration++
    this.sequential = false
    this.task = controller
    const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
    this.last = { phase: imported ? 'verifying' : 'environment' }
    try {
      this.last = await installPackage(this.paths, this.recipe, imported, signal, state => { this.last = state }, undefined, options?.reviewed)
    } catch (error) {
      const code = error instanceof Error && /^model_\w+$/u.test(error.message) ? error.message
        : (error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'model_disk_full' : 'model_download_failed'
      this.last = signal.aborted ? { phase: 'cancelled' } : { phase: 'failed', error: code }
    } finally {
      this.task = undefined
    }
  }

  async control(action: string, provider: string, settings: LocalRuntimeSettings, check: () => void, changed: () => void) {
    if (action === 'installPackage' || action === 'importPackage') {
      let imported: string | undefined
      if (action === 'importPackage') {
        const single = this.recipe.source === 'file'
        const selected = await dialog.showOpenDialog(single
          ? { properties: ['openFile'], filters: [{ name: 'Safetensors', extensions: ['safetensors'] }] }
          : { properties: ['openDirectory'] })
        if (selected.canceled || !selected.filePaths.length) return this.snapshot(provider, settings)
        const folder = selected.filePaths[0]
        imported = single || this.recipe.source || existsSync(path.join(folder, this.recipe.marker)) ? folder : path.join(folder, 'models', this.recipe.model)
      }
      check()
      this.bind(provider)
      if (this.busy) throw new Error('local_generation_busy')
      const plugin = this.recipe.plugin
      if (plugin) {
        const decision = await dialog.showMessageBox({
          type: 'warning', defaultId: 0, cancelId: 0, buttons: ['取消', '信任并配置'],
          message: '允许此插件在受限环境中运行推理？',
          detail: [plugin.packageId + ' · ' + plugin.version, this.recipe.model,
            inferenceSandbox() + (plugin.custom ? ' · 自定义 Python' : ' · Diffusers') + ' · 权重只读 · 禁止联网',
            ...plugin.origins, ...plugin.dependencies.map(d => d.pin), 'SHA-256 ' + plugin.digest].join('\n'),
        })
        if (decision.response !== 1) return this.snapshot(provider, settings)
        check()
      }
      void this.install(provider, imported, { approvedDigest: plugin?.digest }).then(() => { if (!this.disposed) changed() })
    } else if (action === 'cancelPackage' || action === 'stop') {
      this.bind(provider)
      if (action === 'cancelPackage') this.task?.abort()
      else {
        scheduler.cancel(this.worker)
        await this.worker.stop()
      }
    } else if (action !== 'read' && action !== 'refresh') throw new Error('local_runtime_invalid_request')
    return this.snapshot(provider, settings)
  }

  async request(provider: string, settings: LocalRuntimeSettings, input: object, signal: AbortSignal, recheck?: () => void) {
    this.bind(provider)
    const weights = !this.task && (!this.last || this.last.phase === 'ready') && installedWeights(this.paths, this.recipe)
    if (!weights) throw new Error('model_not_installed')
    this.pending++
    try {
      return await scheduler.run({ worker: this.worker, name: this.recipe.model, cost: this.recipe.estimateMiB }, signal, async () => {
        recheck?.()
        if (this.disposed || this.recipe.plugin && !this.recipe.plugin.current()) throw new Error('model_engine_unavailable')
        this.worker.setIdle(settings.idleMinutes ?? DEFAULT_MODEL_IDLE_MINUTES)
        const execute = () => {
          const paths = { ...this.paths, baseWeights: weights.baseWeights }
          if (this.sequential) paths.command = (...args) => {
            const command = this.paths.command(...args)
            return { ...command, args: [...command.args, '--sequential'] }
          }
          return this.worker.request(paths, weights.weights, input, signal)
        }
        try { return await execute() } catch (error) {
          // Never retry custom code, cancelled work, policy failures or unknown worker exits.
          const plugin = this.recipe.plugin
          if (!plugin || plugin.custom || this.sequential || !(error instanceof Error)
            || !/^model_engine_(?:OutOfMemoryError|MemoryError)_/u.test(error.message)
            || JSON.parse(plugin.payload).offload === 'sequential') throw error
          await this.worker.stop(true)
          signal.throwIfAborted()
          recheck?.()
          if (this.disposed || !plugin.current()) throw new Error('model_engine_unavailable')
          this.sequential = true
          return execute()
        }
      })
    } finally { this.pending-- }
  }

  owns(provider: string) { return this.owner === provider && this.busy }

  dispose() {
    this.disposed = true
    this.task?.abort()
    scheduler.cancel(this.worker)
    void this.worker.stop(true)
  }
}

const packages = new Map<ModelPackageId, ManagedModel>()
export function managedModel(id: ModelPackageId, settings?: LocalRuntimeSettings) {
  const recipe = resolveRecipe(id, settings)
  const prior = packages.get(recipe.id)
  if (prior) return prior
  const assets = app.isPackaged ? path.join(process.resourcesPath, 'model-engines') : path.join(app.getAppPath(), 'examples')
  const model = new ManagedModel(recipe, packagePaths(settingsFor(resolveAppStorageBaseDir()).root, assets, recipe))
  packages.set(recipe.id, model)
  return model
}

export const managedModelBusy = (provider: string) => Array.from(packages.values()).some(model => model.owns(provider))
export function revokeManagedModel(id: string) {
  packages.get(id)?.dispose()
  packages.delete(id)
}

export function disposeManagedModels() {
  for (const model of packages.values()) model.dispose()
  packages.clear()
}

export async function controlModelLibrary(request: LibraryAction, configured: ModelRecipe[], changed: () => void): Promise<LocalRuntimeSnapshot> {
  const home = resolveAppStorageBaseDir()
  const response: LocalRuntimeSnapshot = { status: 'unknown', owned: false, models: [] }
  if (maintenance && request.op !== 'schedule' && request.op !== 'inspect') throw new Error('local_generation_busy')
  let settings = settingsFor(home)
  const busy = () => maintenance || Array.from(packages.values()).some(model => model.installing)
  let remainingSource: string | undefined
  if (request.op !== 'inspect' && request.op !== 'schedule') {
    if (busy() || scheduler.busy || Array.from(packages.values()).some(model => model.inFlight)) throw new Error('local_generation_busy')
    maintenance = true
    try {
      if (request.op === 'setBudget') {
        settings = { ...settings, budgetMiB: request.budgetMiB }
        await saveLibrarySettings(home, settings)
        scheduler.setBudget(request.budgetMiB)
      }
      let parent: string | undefined
      if (request.op === 'migrate') {
        const selected = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
        if (!selected.canceled) parent = selected.filePaths[0]
      }
      if (request.op !== 'migrate' || parent) await scheduler.releaseIdle()
      if (request.op === 'cleanCache' || request.op === 'uninstall' || parent) {
        try {
          if (parent) {
            const result = await migrateLibrary(home, settings, configured, parent)
            remainingSource = result.remainingSource
            settings = result
          } else await cleanLibrary(settings.root, configured, request.op === 'uninstall' ? request.id : undefined)
        } finally {
          disposeManagedModels()
          changed()
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') throw new Error('model_disk_full')
      throw error
    } finally { maintenance = false }
  }
  if (request.op !== 'schedule' && request.op !== 'setBudget' && request.op !== 'releaseIdle') {
    if (!maintenance) response.library = { ...await inspectLibrary(settings.root, configured), remainingSource }
  }
  const schedule = await scheduler.snapshot()
  response.schedule = { ...schedule, busy: schedule.busy || busy() }
  return response
}
