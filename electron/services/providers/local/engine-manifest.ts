// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { HbsPluginInferenceEngine } from '@hongbaoshu/frontend-api/plugin'
import { ModelInputError } from '@shared/contracts/modelLibraryManagement'
import { modelRepository, type PackageDescriptor } from '@shared/contracts/localModelCatalog'
import type { Artifact } from './model-engines'

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const invalid = (): never => { throw new Error('model_engine_invalid') }
const name = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][\w.-]*$/u.test(s) && !s.includes('..') && !s.endsWith('.')
export const publicRepo = (s: unknown): s is string => typeof s === 'string' && modelRepository(s)?.repo === s
export const revision = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/u.test(s)
export const hash = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s)
export const packagePin = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][\w.-]*==\d[\w.]*$/u.test(s)
export function relative(s: unknown): s is string {
  return typeof s === 'string' && s.split('/').every(x => name(x) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/iu.test(x))
}
export const weightPath = (s: unknown): s is string => relative(s) && /\.(safetensors|json|txt|model|vocab|merges|tiktoken)$/u.test(s)
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : invalid()
const field = (v: unknown): string => typeof v === 'string' && !!v.trim() && !/[\0\r\n]/u.test(v) ? v : invalid()

export function engineOptions(row: Record<string, unknown>) {
  const { repository, model, kind, estimateMiB, pipeline, steps = 25, guidance = 4.5, precision = 'fp16',
    offload = true, promptLanguage = 'en', size = '512x512', sampleRate, seconds, fps } = row
  const fieldError = (key: string, hint: string): never => {
    throw new ModelInputError('model_engine_invalid', '/engineJson/' + key, hint)
  }
  if (!publicRepo(repository)) return fieldError('repository', 'Use a public owner/repo identifier.')
  if (!name(model)) return fieldError('model', 'Use a local alias starting with a letter or digit, followed by letters, digits, underscores, single dots or hyphens. Keep owner/repo in repository only.')
  if (kind !== 'image' && kind !== 'audio' && kind !== 'video' && kind !== 'model3d') return fieldError('kind', 'Choose image, audio, video or model3d.')
  if (!positive(estimateMiB)) return fieldError('estimateMiB', 'Provide a positive integer in MiB.')
  if (!positive(steps)) return fieldError('steps', 'Provide a positive integer.')
  if (typeof guidance !== 'number' || !Number.isFinite(guidance) || guidance < 0) return fieldError('guidance', 'Provide a nonnegative number.')
  if (typeof offload !== 'boolean' && offload !== 'sequential') return fieldError('offload', 'Use a boolean or sequential.')
  if (typeof precision !== 'string' || !['fp16', 'bf16', 'fp32'].includes(precision)) return fieldError('precision', 'Choose fp16, bf16 or fp32.')
  if (typeof size !== 'string' || !/^[1-9]\d*x[1-9]\d*$/u.test(size)) return fieldError('size', 'Use widthxheight in pixels.')
  if (pipeline !== undefined && (typeof pipeline !== 'string' || !/^[A-Z]\w*Pipeline$/u.test(pipeline) || kind !== 'image')) return fieldError('pipeline', 'Use a supported image pipeline class.')
  if (kind === 'audio' && !positive(sampleRate)) return fieldError('sampleRate', 'Provide a positive integer in Hz.')
  if (kind === 'video' && !positive(fps)) return fieldError('fps', 'Provide a positive integer frame rate.')
  if ((kind === 'audio' || kind === 'video') && !positive(seconds)) return fieldError('seconds', 'Provide a positive integer duration.')
  if (row.audioOutput !== undefined && (kind !== 'audio' || row.audioOutput !== 'samples')) return fieldError('audioOutput', 'Use samples for audio or omit.')
  if (row.videoOutput !== undefined && (kind !== 'video' || row.videoOutput !== 'frames')) return fieldError('videoOutput', 'Use frames for video or omit.')
  if (kind === 'video') {
    const [w, h] = size.split('x').map(Number)
    if (!positive(w) || !positive(h) || !Number.isSafeInteger(Number(fps) * Number(seconds))
      || row.videoOutput === 'frames' && (w % 2 !== 0 || h % 2 !== 0)) return invalid()
  }
  return { repository, model, kind, estimateMiB, pipeline, steps, guidance, precision, offload,
    ...(row.checkGlobals === true && { checkGlobals: true }),
    ...(row.audioOutput === 'samples' && { audioOutput: 'samples' }),
    ...(row.videoOutput === 'frames' && { videoOutput: 'frames' }),
    promptLanguage: field(promptLanguage), size, sampleRate: positive(sampleRate) ? sampleRate : undefined,
    seconds: positive(seconds) ? seconds : undefined, fps: positive(fps) ? fps : undefined }
}

function artifacts(raw: unknown) {
  const seen = new Set<string>()
  const files = list(raw).map((item): Artifact => {
    const { file, size, sha256 } = object(item)
    if (!weightPath(file) || !positive(size) || !hash(sha256) || seen.has(file.toLowerCase())) return invalid()
    seen.add(file.toLowerCase())
    return { file, size, sha256 }
  })
  if (!files.some(item => item.file.endsWith('.safetensors'))) return invalid()
  return files
}

function videoGeometry(size: string) {
  const [width, height] = size.split('x').map(Number)
  let a = width, b = height
  while (b) [a, b] = [b, a % b]
  return { resolution: height + 'p', ratios: [width / a + ':' + height / a] }
}

/** All executable inputs are covered by the contribution digest. The original directory is never on sys.path. */
export function readEngine(packageId: string, version: string, ref: HbsPluginInferenceEngine, read: (file: string) => string) {
  const json = read(ref.manifest)
  if (sha256(json) !== ref.sha256) return invalid()
  const row = object(JSON.parse(json))
  const opts = engineOptions(row)
  const files = artifacts(row.files)
  if (row.schemaVersion !== 1 || !revision(row.revision) || !!opts.pipeline === (row.adapter !== undefined)
    || opts.pipeline && !files.some(f => f.file === 'model_index.json')) return invalid()
  const dependencies = list(row.dependencies ?? []).map(dep => {
    const { pin, hashes } = object(dep)
    if (!packagePin(pin) || !Array.isArray(hashes) || !hashes.length || !hashes.every(hash)) return invalid()
    return { pin, hashes }
  })
  function script(value: unknown) {
    const { file, digest } = object(value)
    if (!relative(file) || !file.endsWith('.py') || !hash(digest)) return invalid()
    const source = read(file)
    if (!source.trim() || sha256(source) !== digest) return invalid()
    return source
  }
  const adapter = opts.pipeline ? undefined : script(row.adapter)
  const modules = list(row.modules ?? []).map(module => {
    const item = object(module)
    if (!adapter || typeof item.name !== 'string' || !/^[a-zA-Z]\w*$/u.test(item.name)) return invalid()
    const symbols = list(item.symbols)
    if (!symbols.length || !symbols.every(s => typeof s === 'string' && /^[a-zA-Z_]\w*$/u.test(s))) return invalid()
    return { name: item.name, symbols, source: script(item), origin: field(item.origin) }
  })
  const info = { packageId, version, engine: ref.id, custom: !!adapter }
  const payload = JSON.stringify({ ...opts, info, digest: ref.sha256, files, modules, adapter, dependencies })
  const digest = sha256(payload)
  const id = 'ext-' + digest.slice(0, 40)
  const { promptLanguage, kind } = opts
  const descriptor: PackageDescriptor = {
    id, model: opts.model, kind: kind as PackageDescriptor['kind'], engineId: id, plugin: info,
    engine: opts.pipeline ?? packageId + ' · ' + ref.id, hardware: 'NVIDIA CUDA · ' + opts.precision.toUpperCase(),
    ...(opts.precision === 'bf16' && { minimumCompute: 8 }),
    license: field(row.license), repository: opts.repository, sizeGB: Math.ceil(files.reduce((n, f) => n + f.size, 0) / 1e7) / 100,
    protocol: kind === 'audio' || kind === 'model3d' ? kind : 'openai',
    ...(kind === 'audio' ? { audio: { kinds: ['sfx', 'ambience'], sampleRate: opts.sampleRate, maxSeconds: opts.seconds, ...(row.audioOutput === 'samples' && { defaultSeconds: opts.seconds }), promptLanguage } }
      : { visual: { input: 'text', promptLanguage, ...(kind === 'image' && { sizes: [opts.size] }),
        ...(kind === 'model3d' && { modes: ['geometry'] }),
        ...(kind === 'video' && { ...videoGeometry(opts.size), fps: opts.fps, durationSec: opts.seconds, audio: false }) } }),
  }
  return { descriptor, estimateMiB: opts.estimateMiB, weights: {
    origin: 'https://huggingface.co/' + opts.repository + '/resolve/' + row.revision + '/', files,
  }, plugin: { payload, digest, dependencies, origins: modules.map(m => m.origin), ...info } }
}

export type EngineBundle = ReturnType<typeof readEngine>
