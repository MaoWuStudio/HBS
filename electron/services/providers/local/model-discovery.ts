// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { localPackages, modelRepository, packageById } from '@shared/contracts/localModelCatalog'
import type { DiscoveryRequest, LocalHardware, ModelCandidate, ModelDiscovery } from '@shared/contracts/localRuntime'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { readLibrarySettings } from './model-library'
import { modelRecipes, type ModelRecipe } from './model-engines'
import { probeDevice } from './model-scheduler'
import { readPublicRepository, resolveWeightFiles, type WeightFile } from './model-sources'

export async function localHardware(): Promise<LocalHardware> {
  const { root, budgetMiB } = readLibrarySettings(resolveAppStorageBaseDir())
  const [gpu, disk] = await Promise.all([probeDevice(), fs.statfs(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return fs.statfs(path.dirname(root))
  })])
  return { platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model ?? os.arch(),
    ram: os.totalmem(), freeDisk: disk.bavail * disk.bsize, gpu, budgetMiB }
}

function candidate(recipe: ModelRecipe, hardware: LocalHardware, files: WeightFile[], source?: string, license?: string): ModelCandidate {
  const descriptor = packageById(recipe.id)!
  const { gpu, budgetMiB } = hardware
  const weightBytes = files.reduce((sum, file) => sum + file.size, 0)
  const estimateMiB = recipe.estimateMiB
  const reason = hardware.arch !== 'x64' || !['win32', 'linux'].includes(hardware.platform) ? 'platform'
    : !gpu ? 'gpu_unknown' : descriptor.minimumCompute && gpu.compute && gpu.compute < descriptor.minimumCompute ? 'bf16'
      : hardware.freeDisk < weightBytes ? 'disk' : budgetMiB && estimateMiB > budgetMiB ? 'budget'
        : gpu.total < estimateMiB ? 'vram' : gpu.free < estimateMiB ? 'busy' : undefined
  return { ...(descriptor.plugin && { descriptor }), packageId: recipe.id, name: source ? modelRepository(source)!.repo : recipe.model,
    repository: source ?? descriptor.repository, kind: descriptor.kind, license: source ? license : descriptor.license,
    engine: descriptor.engine, promptLanguage: descriptor.visual?.promptLanguage ?? descriptor.audio?.promptLanguage,
    ...(recipe.base && { basePackage: recipe.base.id, baseWeightBytes: recipe.base.weights.files.reduce((sum, file) => sum + file.size, 0) }),
    estimateMiB, weightBytes, reason, fit: !reason ? 'ready' : reason === 'gpu_unknown' ? 'unknown'
      : reason === 'platform' || reason === 'bf16' ? 'unsupported' : 'limited' }
}

function tensorShapes(header: Buffer) {
  const data: unknown = JSON.parse(header.toString('utf8'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('model_import_invalid')
  const shapes = Object.keys(data).filter(key => key !== '__metadata__').sort().map(key => {
    const item: unknown = Reflect.get(data, key)
    if (!item || typeof item !== 'object' || !('shape' in item) || !Array.isArray(item.shape)
      || !item.shape.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('model_import_invalid')
    return [key, item.shape]
  })
  return shapes
}

function signature(header: Buffer) {
  return createHash('sha256').update(JSON.stringify(tensorShapes(header))).digest('hex')
}

function headerSize(first: Buffer, size: number) {
  if (first.length < 8) throw new Error('model_import_invalid')
  const n = Number(first.readBigUInt64LE())
  // Safetensors format limit, checked before allocating from untrusted metadata.
  if (!Number.isSafeInteger(n) || n < 2 || n > 100_000_000 || n + 8 > size) throw new Error('model_import_invalid')
  return n
}

async function remoteHeader(file: WeightFile, signal: AbortSignal, send: typeof fetch) {
  const prefix = async (end: number) => {
    const response = await send(file.origin + file.file, { credentials: 'omit', signal, headers: { Range: 'bytes=0-' + (end - 1) } })
    if (!response.ok || !response.body) throw new Error('model_repository_invalid')
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let length = 0
    try {
      while (length < end) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(Buffer.from(value))
        length += value.length
      }
    } finally { await reader.cancel() }
    return Buffer.concat(chunks, Math.min(length, end))
  }
  const first = await prefix(Math.min(256 * 1024, file.size))
  const end = headerSize(first, file.size) + 8
  return (end <= first.length ? first : await prefix(end)).subarray(8, end)
}

export async function inspectTensorShapes(file: WeightFile, signal: AbortSignal, send: typeof fetch) {
  return tensorShapes(await remoteHeader(file, signal, send))
}

export async function identifyLocalModel(selected: string, single: boolean) {
  for (const recipe of Object.values(modelRecipes)) {
    if (recipe.plugin) continue
    const file = single ? selected : path.join(selected, recipe.tensor.file)
    const handle = await fs.open(file, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!handle) continue
    try {
      const { size } = await handle.stat()
      const n = headerSize((await handle.read(Buffer.alloc(8))).buffer, size)
      const header = (await handle.read(Buffer.alloc(n))).buffer
      if (signature(header) === recipe.tensor.shapes) return recipe
    } finally { await handle.close() }
  }
  throw new Error('model_import_invalid')
}

export async function inspectRepository(input: string, hardware: LocalHardware, signal: AbortSignal, send = resolveProviderHostFetch()) {
  const selected = packageById(input)
  const ref = modelRepository(selected?.repository ?? input)
  if (!ref) throw new Error('model_repository_invalid')
  const source = 'https://' + ref.hub + '/' + ref.repo
  const matches = localPackages.filter(row => row.repository === ref.repo)
  if (!selected && matches.length > 1 && matches.every(row => row.plugin)) throw new Error('model_engine_ambiguous')
  const builtin = selected ?? (ref.hub === 'huggingface.co' && matches[0])
  if (builtin) {
    const recipe = modelRecipes[builtin.id]
    const files = await resolveWeightFiles(recipe, signal, send)
    return { recipe, files, item: candidate(recipe, hardware, files), source: undefined }
  }
  const metadata = await readPublicRepository(source, signal, send)
  for (const recipe of Object.values(modelRecipes)) {
    if (recipe.plugin) continue
    if (!metadata.files.some(entry => (metadata.ms ? entry?.Path : entry?.rfilename) === recipe.tensor.file)) continue
    let files: WeightFile[]
    try { files = await resolveWeightFiles({ ...recipe, source }, signal, send, metadata) }
    catch (error) {
      if (error instanceof Error && error.message === 'model_import_invalid') continue
      throw error
    }
    const main = files.find(entry => entry.file === recipe.tensor.file)!
    if (signature(await remoteHeader(main, signal, send)) !== recipe.tensor.shapes) continue
    const item = candidate(recipe, hardware, files, source, metadata.license)
    item.revision = main.origin.split('/').at(-2)
    return { recipe, files, item, source }
  }
  throw new Error('model_import_invalid')
}

export async function discoverModels(request: DiscoveryRequest, signal: AbortSignal, send = resolveProviderHostFetch(),
  hardware?: LocalHardware): Promise<ModelDiscovery> {
  const device = hardware ?? await localHardware()
  if (request.repository) {
    const { item } = await inspectRepository(request.repository, device, signal, send)
    return { hardware: device, items: [item] }
  }
  const query = request.query?.trim().toLowerCase() ?? ''
  const items: ModelCandidate[] = []
  for (const row of localPackages) {
    if (request.kind && request.kind !== row.kind || query && ![row.model, row.repository, row.engine, row.id].join(' ').toLowerCase().includes(query)) continue
    const recipe = modelRecipes[row.id]
    items.push(candidate(recipe, device, await resolveWeightFiles(recipe, signal, send)))
  }
  const rank = { ready: 0, limited: 1, unknown: 2, unsupported: 3 }
  items.sort((a, b) => rank[a.fit!] - rank[b.fit!] || a.estimateMiB! - b.estimateMiB!)
  if (query && request.hub) {
    const ms = request.hub === 'modelscope.cn'
    const url = new URL(ms ? 'https://modelscope.cn/openapi/v1/models' : 'https://huggingface.co/api/models')
    url.searchParams.set('search', request.query!.trim())
    url.searchParams.set('sort', 'downloads')
    url.searchParams.set(ms ? 'page_size' : 'limit', '12')
    if (!ms) url.searchParams.set('full', 'true')
    try {
      const response = await send(url, { signal, redirect: 'error', credentials: 'omit' })
      if (!response.ok) throw new Error('model_repository_invalid')
      const data: unknown = await response.json()
      const entries = ms && data && typeof data === 'object' && 'data' in data && data.data && typeof data.data === 'object'
        && 'models' in data.data ? data.data.models : data
      if (!Array.isArray(entries)) throw new Error('model_repository_invalid')
      for (const row of entries) {
        const id = row?.id
        if (typeof id !== 'string' || modelRepository(id)?.repo !== id || items.some(item => item.repository === id && !ms)) continue
        const task = row.pipeline_tag ?? row.tasks?.[0]
        const kind = typeof task === 'string' ? task.replace(/^text-to-/u, '').replace(/^3d$/u, 'model3d') : undefined
        if (request.kind && kind && request.kind !== kind) continue
        const license = row.license ?? (Array.isArray(row.tags) ? row.tags.find((tag: unknown) => typeof tag === 'string' && tag.startsWith('license:'))?.slice(8) : undefined)
        items.push({ name: id, repository: 'https://' + request.hub + '/' + id, kind, fit: 'unknown',
          license: typeof license === 'string' ? license : undefined, downloads: typeof row.downloads === 'number' ? row.downloads : undefined })
      }
    } catch {
      signal.throwIfAborted()
      return { hardware: device, items, error: 'model_repository_invalid' }
    }
  }
  return { hardware: device, items }
}
