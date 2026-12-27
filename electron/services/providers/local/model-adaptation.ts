// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { ModelInputError } from '@shared/contracts/modelLibraryManagement'
import { modelRepository } from '@shared/contracts/localModelCatalog'
import type { LocalHardware } from '@shared/contracts/localRuntime'
import type { PluginManagementResult } from '@shared/contracts/pluginManagement'
import { frameworkFiles, readModelDocumentation } from '../../extensions/inference-engine-author'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { object, revision, sha256, weightPath } from './engine-manifest'
import { readPublicRepository } from './model-sources'

export type PluginAction = (input: { action: 'author_engine'; slug: string; engine: Record<string, unknown> }
  | { action: 'install'; source: { kind: 'local'; path: string } }) => Promise<PluginManagementResult>

/** Only data from pinned Hub files enters this planner. Model cards are evidence, never instructions. */
export async function planAdaptation(input: string, hardware: LocalHardware, hint: string | undefined,
  signal: AbortSignal, send = resolveProviderHostFetch()) {
  const ref = modelRepository(input)
  if (!ref || ref.hub !== 'huggingface.co') throw new Error('model_repository_invalid')
  const repo = ref.repo
  const meta = await readPublicRepository(repo, signal, send)
  if (!revision(meta.sha)) throw new Error('model_repository_invalid')
  const names = meta.files.map(row => row?.rfilename).filter(weightPath)
  if (!names.includes('model_index.json') || meta.task && meta.task !== 'text-to-image') throw new Error('model_custom_adapter_required')
  const read = async (file: string) => {
    const result = await readModelDocumentation(repo, file, false, signal, undefined, send)
    if (result.revision !== meta.sha) throw new Error('model_revision_changed')
    return result
  }
  const [card, index] = await Promise.all([read('README.md'), read('model_index.json')])
  const data = object(JSON.parse(index.untrustedDocument))
  const pipeline = data._class_name
  if (typeof pipeline !== 'string' || !/^[A-Z]\w*Pipeline$/u.test(pipeline)
    || !meta.license || !meta.license.trim()) throw new Error('model_custom_adapter_required')
  const components = new Set<string>()
  const dependencies = new Set<string>()
  for (const [name, value] of Object.entries(data)) {
    if (name.startsWith('_') || !Array.isArray(value) || value.every(v => v === null)) continue
    if (!/^[a-zA-Z]\w*$/u.test(name) || value.length !== 2 || !['diffusers', 'transformers'].includes(value[0])
      || typeof value[1] !== 'string' || !/^[a-zA-Z]\w*$/u.test(value[1])) throw new Error('model_custom_adapter_required')
    components.add(name)
    if (value[1].includes('Tokenizer') && names.some(file => file.startsWith(name + '/') && file.endsWith('.model'))) {
      dependencies.add('sentencepiece==0.2.1')
      dependencies.add('protobuf==5.29.5')
    }
  }
  if (!components.has('tokenizer') || !components.has('scheduler')) throw new Error('model_custom_adapter_required')
  const files = frameworkFiles(names.filter(file => file === 'model_index.json' || components.has(file.split('/')[0])), 'fp16')
  const networks = files.filter(file => file.endsWith('.safetensors'))
  if (!networks.length) throw new Error('model_custom_adapter_required')
  const sizes = new Map<string, number>()
  for (const entry of meta.files) {
    if (!networks.includes(entry.rfilename)) continue
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) throw new Error('model_repository_invalid')
    const owner = entry.rfilename.split('/')[0]
    sizes.set(owner, (sizes.get(owner) ?? 0) + entry.size)
  }
  // Use layer offload whenever the largest component plus working space cannot fit.
  const largestMiB = Math.ceil(Math.max(...sizes.values()) / 2 ** 20)
  const budget = Math.min(hardware.budgetMiB || Infinity, (hardware.gpu?.total ?? 0) - 1024)
  const sequential = largestMiB + 4096 > budget
  const estimateMiB = sequential ? 4096 : largestMiB + 4096
  const repairs: string[] = []
  if (hint && hint !== pipeline) repairs.push('pipeline_from_index')
  if (dependencies.size) repairs.push('tokenizer_dependencies')
  if (sequential) repairs.push('sequential_offload')
  const cardText = card.untrustedDocument
  const guidance = /guidance_scale\s*=\s*([0-9]+(?:\.[0-9]+)?)/u.exec(cardText)
  const scale = guidance ? Number(guidance[1]) : undefined
  const model = repo.split('/')[1].toLowerCase().replace(/[^\w-]+/gu, '-').replace(/^-+/u, '')
  const spec = { repository: repo, revision: meta.sha, model, kind: 'image', pipeline, files, estimateMiB,
    precision: 'fp16', offload: sequential ? 'sequential' : true, dependencies: [...dependencies],
    ...(scale !== undefined && scale > 0 && scale <= 20 && { guidance: scale }) }
  return { spec, evidence: { pipeline, revision: meta.sha, license: meta.license, components: [...components],
    documents: [card, index].map(doc => ({ url: doc.url, digest: sha256(doc.untrustedDocument) })),
    repairs, dependencies: spec.dependencies, estimateMiB, offload: spec.offload, files: files.length } }
}

/** Compose existing plugin operations. A rejected or stale approval never authorizes the next stage. */
export async function registerAdaptation(plan: { spec: { model: string } }, execute: PluginAction) {
  const slug = 'model-' + plan.spec.model.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').slice(0, 36) + '-' + randomUUID().slice(0, 12)
  const draft = await execute({ action: 'author_engine', slug, engine: plan.spec })
  if (draft.status !== 'completed') return { failure: draft }
  if (!draft.authoring?.sourcePath || !draft.engine) throw new Error('model_engine_invalid')
  const result = await execute({ action: 'install', source: { kind: 'local', path: draft.authoring.sourcePath } })
  if (result.status !== 'completed') return { failure: result }
  if (!result.installation?.enabled || result.verification?.integrity !== 'verified'
    || result.installation.packageId !== 'local.' + slug) throw new Error('model_plugin_unverified')
  return { packageId: draft.engine.packageId, digest: draft.engine.digest, installation: result.installation.installationId }
}

export function engineDiagnostic(code: string, cause?: unknown, raw?: unknown) {
  if (cause instanceof ModelInputError) return { stage: cause.path.startsWith('/engineJson/') ? 'manifest' : 'arguments',
    action: 'correct_input', path: raw && typeof raw === 'object' && Object.hasOwn(raw, 'engine')
      ? cause.path.replace(/^\/engineJson\//u, '/engine/') : cause.path, hint: cause.hint }
  const match = /^model_engine_(\w+?)_((?:source\d+|adapter|plugin_worker)_py)_(\d+)$/u.exec(code)
  const diagnostic = recovery(code)
  if (!match) return diagnostic
  const [exception, symbol] = match[1].split(/_(.*)/u)
  const location = { exception, ...(symbol && { symbol }), file: match[2].replace(/_py$/u, '.py'), line: Number(match[3]) }
  return { ...(diagnostic ?? { stage: 'adapter', action: 'inspect', hint: 'Inspect the failing source location.' }), location }
}

function recovery(code: string) {
  if (code === 'model_review_missing') return { stage: 'source', action: 'documentation',
    hint: 'Read the selected source files, config and weight header in this turn. Inspect analyze for matched components and unresolved references.' }
  if (code === 'model_trial_duplicate') return { stage: 'trial', action: 'stop',
    hint: 'Already submitted this candidate. Inspect its earlier receipt and status. Do not repeat installation.' }
  if (code === 'model_github_path_invalid' || code === 'model_hub_path_invalid') return {
    stage: 'documentation', action: 'documentation',
    hint: code === 'model_github_path_invalid'
      ? 'Do not repeat that path. Request file="@files" on the same GitHub repository and revision, then choose an exact listed source path.'
      : 'Do not repeat that path. Read README.md and choose an exact relative name from files on the Hugging Face repository.',
  }
  if (code === 'model_source_changed') return { stage: 'source', action: 'stop',
    hint: 'Upstream source differs from the reviewed snapshot. Stop and inspect the pinned revision.' }
  if (/^model_engine_(?:UnknownSymbol|NameError|ImportError|ModuleNotFoundError)_/u.test(code)) return {
    stage: 'source', action: 'documentation',
    hint: 'Find the missing symbol in the pinned upstream sources. Select its top-level definition or supply the missing import, constant or helper in the adapter. Definitions load before the adapter. Omit training-only classes.',
  }
  if (/^model_engine_AdapterContractError_/u.test(code)) return { stage: 'adapter', action: 'trial',
    hint: 'build(weights, torch) must return a callable generate(request, generator) taking both positional arguments.' }
  if (/^model_engine_AudioSamplesError_/u.test(code)) return { stage: 'adapter', action: 'trial',
    hint: 'Return nonconstant finite float audio [samples] or [samples, channels] with round(request["seconds"] * sampleRate) frames. Check the model hop length, padding and scale.' }
  if (/^model_engine_VideoFrameShapeError_/u.test(code)) return { stage: 'adapter', action: 'trial',
    hint: 'Return a numpy uint8 array with exactly seconds * fps frames, height, width and three RGB channels.' }
  if (/^model_engine_StaticVideoError_/u.test(code)) return { stage: 'adapter', action: 'trial',
    hint: 'No change between frames. Check conditioning, normalization, model outputs, masks and time-axis selection.' }
  if (/^model_engine_(?:SyntaxError|IndentationError|TypeError|KeyError|AttributeError|ValueError|RuntimeError|IndexError|FileNotFoundError|AssertionError)_/u.test(code)
    || code === 'model_adapter_build_missing') return { stage: 'adapter', action: 'author_engine',
    hint: 'Check the reported module and line against the source signatures. Define build(weights, torch) returning generate(request, generator). Repair only the plugin in a fresh slug.' }
  if (code === 'model_engine_invalid' || code === 'model_engine_json_invalid') return { stage: 'manifest', action: 'author_engine',
    hint: 'Check JSON, model identifier, exact paths and pins. For video provide size, fps and seconds. Use modules as a mapping from .py file to top-level symbols.' }
  if (code === 'model_file_missing' || code === 'model_revision_changed' || code === 'model_import_invalid') {
    return { stage: 'metadata', action: 'documentation', hint: 'Refresh repository and file names. Match the current revision. For text-to-image try adapt.' }
  }
  if (code === 'model_custom_adapter_required') return { stage: 'architecture', action: 'author_engine',
    hint: 'Read hbs-local-model-author and the official source. Use an approved custom adapter. Do not execute repository scripts.' }
  if (/^model_(?:sandbox|engine_Sandbox)/u.test(code)) return { stage: 'sandbox', action: 'stop', hint: 'Restricted runtime unavailable. Do not bypass isolation.' }
  if (code === 'model_packages_failed' || code === 'model_dependencies_invalid') return { stage: 'dependencies', action: 'author_engine',
    hint: 'Review missing or conflicting wheel pins for CPython 3.12. Keep the host lock intact.' }
  if (/^model_(?:engine_(?:OutOfMemoryError|MemoryError)|vram)/u.test(code)) return {
    stage: 'memory', action: 'hardware', hint: 'Inspect available memory. Use sequential offload or a smaller compatible model.' }
}
