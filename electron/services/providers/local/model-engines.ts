// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { restrictedWorker } from './inference-sandbox'
import type { EngineBundle } from './engine-manifest'
import { localPackages, packageById, publishEngineDescriptors } from '@shared/contracts/localModelCatalog'
import type { LocalRuntimeSettings } from '@shared/contracts/localRuntime'
import sd from './sd-artifacts.json'
import motion from './motion-artifacts.json'
import shape from './shape-artifacts.json'
import moss from './moss-artifacts.json'
import audioLdm from './audioldm-artifacts.json'

export type Artifact = { file: string; size: number; sha256: string }
interface Artifacts { origin: string; files: Artifact[] }
interface LaunchPaths { interpreters: string; python: string; script: string; root: string; baseWeights?: string }
interface Engine {
  /** Conservative peak reservation, including the CUDA context. */
  estimateMiB: number
  /** Additional compatible networks. Configs, tokenizers, code and safety checks stay pinned. */
  networks?: Record<string, string>
  environment: {
    python: string
    locks: string
    lockPrefix?: string
    index: string
    command: (paths: LaunchPaths, weights: string, action: 'check' | 'stdio') => { executable: string; args: string[] }
  }
  entry: string
  sourceFolder?: string
  code?: Artifacts
  marker: string
  tensor: { file: string; shapes: string }
}

// Dependencies are pinned independently of the model catalog. Models cannot supply launch commands.
const cuda: Engine['environment'] = {
  python: '3.12.13', locks: 'local-engines', index: 'https://download.pytorch.org/whl/cu128',
  command: (paths, weights, action) => ({
    executable: paths.python,
    args: ['-I', '-B', '-u', paths.script, '--root', paths.root, '--weights', weights, '--' + action],
  }),
}
const visual: Engine['environment'] = {
  ...cuda, lockPrefix: 'visual-',
  command(paths, weights, action) {
    const command = cuda.command(paths, weights, action)
    if (paths.baseWeights) command.args.push('--base', paths.baseWeights)
    return command
  },
}
const engines: Record<string, Engine> = {
  sd: {
    estimateMiB: 4608, tensor: sd.tensor, environment: visual, entry: 'local-engines/sd.py', marker: 'model_index.json',
    networks: {
      // CLIP checkpoints may include the non-persistent position_ids buffer.
      'text_encoder/model.fp16.safetensors': ['7c3226400b054b172d16a0ee625056efd64489c6762cd1063c2ab30f27c25174',
          'c33b3486637029cd671641815c8a53347aa06e02054f95018dd447fa434503a5'].join(','),
      'vae/diffusion_pytorch_model.fp16.safetensors': '304fea6f7d5300bb8cd03de63e7d1f6f669244d1bd6658eee15dfc102c9a03d1',
    },
  },
  motion: { estimateMiB: 6656, tensor: motion.tensor, environment: visual, entry: 'local-engines/motion.py', marker: motion.tensor.file },
  shape: { estimateMiB: 5120, tensor: shape.tensor, environment: visual, entry: 'local-engines/shape.py', marker: 'model_index.json' },
  moss: {
    estimateMiB: 11264, tensor: { file: 'transformer/diffusion_pytorch_model.safetensors', shapes: 'fa0c68d27bc861b86d1dc9943398294e8f4b5e19094a7b588779db7ea331d2e4' },
    environment: cuda, entry: 'moss-soundeffect/server.py', marker: 'model_index.json', sourceFolder: 'OpenMOSS',
    code: { origin: 'https://raw.githubusercontent.com/OpenMOSS/MOSS-TTS/6d24d68d3cb785c9ce8b627e18e1ae83c162c7f0/', files: moss.code },
  },
  audioLdm: {
    estimateMiB: 4096, tensor: { file: 'unet/diffusion_pytorch_model.safetensors', shapes: 'e29d6645fe501248357d5fd6dc2580872bfda33a31fc74840ae6b634f5c36cd4' },
    environment: cuda, entry: 'local-engines/audioldm.py', marker: 'model_index.json',
  },
}
const snapshots: Record<string, { revision: string; files: Artifact[] }> = {
  sd: { revision: sd.revision, files: sd.weights },
  motion: { revision: motion.revision, files: motion.weights },
  shape: { revision: shape.revision, files: shape.weights },
  moss: { revision: '517659da401f2702565ddafda9379efc7ccfc6ab', files: moss.weights },
  audioLdm: { revision: 'feeb3d14203495a4b6ac0893cbdedb2159b4819c', files: audioLdm.weights },
}

export interface ModelRecipe extends Engine {
  id: string
  version: string
  model: string
  weights: Artifacts
  plugin?: EngineBundle['plugin'] & { current(): boolean }
  source?: string
  base?: { id: string; version: string; weights: Artifacts }
}

export const modelRecipes: Record<string, ModelRecipe> = Object.fromEntries(localPackages.map(item => {
  const snapshot = snapshots[item.engineId]
  const origin = 'https://huggingface.co/' + item.repository + '/resolve/' + snapshot.revision + '/'
  const dependency = packageById(item.basePackage)
  const base = dependency && snapshots[dependency.engineId]
  return [item.id, { ...engines[item.engineId], id: item.id, version: '1', model: item.model, weights: { origin, files: snapshot.files },
    ...(base && dependency && { base: { id: dependency.id, version: '1', weights: {
      origin: 'https://huggingface.co/' + dependency.repository + '/resolve/' + base.revision + '/', files: base.files,
    } } }),
  }]
}))

const bundled = new Set(Object.keys(modelRecipes))
type RegisteredEngine = EngineBundle & { current(): boolean }

/** Replace the plugin projection in one turn. Built-ins always retain their own identities. */
export function updateInferenceEngines(entries: RegisteredEngine[], revoke: (id: string) => void) {
  const next = new Map(entries.map(entry => [entry.descriptor.id, entry]))
  for (const [id, recipe] of Object.entries(modelRecipes)) {
    if (bundled.has(id)) continue
    if (next.has(id) && recipe.plugin?.current()) continue
    delete modelRecipes[id]
    revoke(id)
  }
  for (const [id, { descriptor, estimateMiB, plugin, current, weights }] of next) {
    if (Object.hasOwn(modelRecipes, id)) continue
    const tensor = weights.files.find(item => item.file.endsWith('.safetensors'))!
    modelRecipes[id] = {
      id, version: '1', model: descriptor.model, estimateMiB, weights, plugin: { ...plugin, current },
      entry: 'local-engines/plugin_worker.py', marker: tensor.file, tensor: { file: tensor.file, shapes: '' },
      environment: { ...visual, command(paths, directory, mode) {
        return restrictedWorker(paths, directory, visual.python, plugin.digest, mode)
      } },
    }
  }
  publishEngineDescriptors([...next.values()].map(item => item.descriptor))
}

export function resolveRecipe(id: string, settings?: LocalRuntimeSettings): ModelRecipe {
  if (!packageById(id) || !Object.hasOwn(modelRecipes, id)) throw new Error('model_package_invalid')
  const recipe = modelRecipes[id]
  const source = settings?.packageSource
  if (recipe.plugin && (source || !recipe.plugin.current())) throw new Error('model_engine_unavailable')
  if (!source) return recipe
  const model = Object.keys(settings.generationModels ?? {})[0]
  if (!model) throw new Error('model_package_invalid')
  const suffix = createHash('sha256').update(JSON.stringify([source, model])).digest('hex')
  return { ...recipe, id: id + '-' + suffix, model, source }
}
