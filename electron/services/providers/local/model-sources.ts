// SPDX-License-Identifier: MPL-2.0
import { modelRepository } from '@shared/contracts/localModelCatalog'
import type { ModelRecipe } from './model-engines'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Resolve a public repository to immutable file versions. Never use a remote name as a local path. */
export async function readPublicRepository(value: string, signal: AbortSignal, send: typeof fetch) {
  const source = modelRepository(value)
  if (!source) throw new Error('model_repository_invalid')
  const ms = source.hub === 'modelscope.cn'
  const url = ms ? 'https://modelscope.cn/api/v1/models/' + source.repo + '/repo/files?Recursive=true'
    : 'https://huggingface.co/api/models/' + source.repo + '?blobs=true'
  const response = await send(url, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error('model_repository_invalid')
  const body: unknown = await response.json()
  if (!record(body)) throw new Error('model_repository_invalid')
  const files = ms && record(body.Data) ? body.Data.Files : body.siblings
  if (!Array.isArray(files)) throw new Error('model_repository_invalid')
  const base = 'https://' + source.hub + (ms ? '/models/' : '/') + source.repo + '/resolve/'
  const license = record(body.cardData) && typeof body.cardData.license === 'string' ? body.cardData.license : undefined
  return { files, base, ms, license, sha: body.sha, task: typeof body.pipeline_tag === 'string' ? body.pipeline_tag : undefined }
}

export type WeightFile = ModelRecipe['weights']['files'][number] & { origin: string }

export async function resolveWeightFiles(recipe: ModelRecipe, signal: AbortSignal, send: typeof fetch,
  repository?: Awaited<ReturnType<typeof readPublicRepository>>): Promise<WeightFile[]> {
  const source = modelRepository(recipe.source)
  if (!source) return recipe.weights.files.map(item => ({ ...item, origin: recipe.weights.origin }))
  const { files, base, ms, sha } = repository ?? await readPublicRepository(recipe.source!, signal, send)
  return recipe.weights.files.map(item => {
    if (recipe.networks && item.file !== recipe.tensor.file && !recipe.networks[item.file]) {
      return { ...item, origin: recipe.weights.origin }
    }
    const info: unknown = files.find(value => record(value) && (ms ? value.Path : value.rfilename) === item.file)
    if (!record(info)) throw new Error('model_import_invalid')
    const revision = ms ? info.Revision : sha
    if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/u.test(revision)) throw new Error('model_repository_invalid')
    const origin = base + revision + '/'
    const size = ms ? info.Size : info.size
    const sha256 = ms ? info.Sha256 : record(info.lfs) ? info.lfs.sha256 : undefined
    if ((item.file === recipe.tensor.file || recipe.networks?.[item.file]) && typeof size === 'number' && Number.isSafeInteger(size) && size > 0
      && typeof sha256 === 'string' && /^[a-f0-9]{64}$/u.test(sha256)) return { file: item.file, size, sha256, origin }
    // The engine owns all companion configs, tokenizers and serialized auxiliary weights.
    if (size !== item.size || sha256 !== undefined && sha256 !== item.sha256) throw new Error('model_import_invalid')
    return { ...item, origin }
  })
}
