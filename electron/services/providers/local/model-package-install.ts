// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { unzipSync } from 'fflate'
import { weightIndex } from './model-library'
import { inferenceEnvironment, inferenceSandbox } from './inference-sandbox'
import { modelRepository } from '@shared/contracts/localModelCatalog'
import type { ModelPackageState } from '@shared/contracts/localRuntime'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { resolveWeightFiles, type WeightFile } from './model-sources'
import type { Artifact, ModelRecipe } from './model-engines'

// PyPI uv 0.10.12. Extract only the expected executable, never archive paths.
const uvWheels = {
  win32: {
    name: 'uv.exe', sha256: '76ebe11572409dfbe20ec25a823f9bc8781400ece5356aa33ec44903af7ec316',
    url: 'https://files.pythonhosted.org/packages/b5/9c/1954092ce17c00a8c299d39f8121e4c8d60f22a69c103f34d8b8dc68444d/uv-0.10.12-py3-none-win_amd64.whl',
  },
  linux: {
    name: 'uv', sha256: '101481a1f48db6becf219914a591a588c0b3bfd05bef90768a5d04972bd6455e',
    url: 'https://files.pythonhosted.org/packages/8d/42/139e68d7d92bb90a33b5e269dbe474acb00b6c9797541032f859c5bf4c4d/uv-0.10.12-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
  },
}

export function packagePaths(base: string, assets: string, recipe: ModelRecipe) {
  const root = path.join(base, recipe.id, recipe.version)
  return {
    library: base, root, restricted: !!recipe.plugin, command: recipe.environment.command, engine: path.join(root, 'engine.json'),
    baseWeights: recipe.base ? path.join(base, recipe.base.id, recipe.base.version, 'weights') : undefined,
    tensorCheck: path.join(assets, 'local-engines', 'check_tensor.py'), code: path.join(root, recipe.sourceFolder ?? 'code'), weights: path.join(root, 'weights'),
    marker: path.join(root, 'installed.json'), script: path.join(assets, recipe.entry),
    lock: path.join(assets, recipe.environment.locks, (recipe.environment.lockPrefix ?? '') + (process.platform === 'win32' ? 'win.lock' : 'linux.lock')),
    python: path.join(root, 'env', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    uvCache: path.join(base, 'uv-cache'), interpreters: path.join(base, 'interpreters'),
  }
}
export type PackagePaths = ReturnType<typeof packagePaths>

export async function checkArtifact(file: string, expected: Artifact, signal: AbortSignal) {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (!stat?.isFile() || stat.size !== expected.size) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
  return hash.digest('hex') === expected.sha256
}

/** Keep incomplete files separate. Only verified data can replace a finished artifact. */
// Two engines can install the same pinned base concurrently. Only one writer may own a .part file.
const writers = new Map<string, Promise<void>>()
export async function obtainArtifact(directory: string, origin: string, file: Artifact, signal: AbortSignal,
  progress: (bytes: number) => void, send: typeof fetch) {
  const key = path.join(directory, file.file)
  const prior = writers.get(key)
  const next = (async () => {
    if (prior) await prior.catch(() => undefined) // Verify what was left and resume with our own cancellation signal.
    await downloadArtifact(directory, origin, file, signal, progress, send)
  })()
  writers.set(key, next)
  try { await next } finally { if (writers.get(key) === next) writers.delete(key) }
}

async function downloadArtifact(directory: string, origin: string, file: Artifact, signal: AbortSignal,
  progress: (bytes: number) => void, send: typeof fetch) {
  signal.throwIfAborted()
  const target = path.join(directory, file.file)
  if (await checkArtifact(target, file, signal)) return progress(file.size)
  await fs.mkdir(path.dirname(target), { recursive: true })
  const partial = target + '.part'
  const stat = await fs.lstat(partial).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('model_package_invalid')
  let offset = stat && stat.size < file.size ? stat.size : 0
  const response = await send(origin + file.file, { signal, credentials: 'omit', headers: offset ? { Range: 'bytes=' + offset + '-' } : {} })
  if (response.status === 200) offset = 0
  else if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + offset + '-' + (file.size - 1) + '/' + file.size) {
    await response.body?.cancel()
    throw new Error('model_download_failed')
  }
  if (!response.body) throw new Error('model_download_failed')
  const append = offset > 0
  const stream = Readable.from(response.body as unknown as AsyncIterable<Uint8Array>)
  stream.on('data', chunk => {
    offset += chunk.length
    if (offset > file.size) stream.destroy(new Error('model_package_invalid'))
    else progress(offset)
  })
  await pipeline(stream, createWriteStream(partial, { flags: append ? 'a' : 'w', mode: 0o600 }), { signal })
  if (!await checkArtifact(partial, file, signal)) {
    await fs.unlink(partial)
    throw new Error('model_package_invalid')
  }
  signal.throwIfAborted()
  await fs.rename(partial, target)
}

// One writer per content digest. A waiting installer rechecks the file with its own cancellation signal.
const copies = new Map<string, Promise<string>>()
export async function obtainWeight(library: string, directory: string, origin: string, file: Artifact,
  index: Map<string, string[]>, signal: AbortSignal, progress: (n: number) => void, send: typeof fetch) {
  const key = path.join(library, file.sha256)
  const prior = copies.get(key)
  const target = path.join(directory, file.file)
  let reused = false
  const work = (async () => {
    const previous = prior && await prior.catch(() => undefined)
    signal.throwIfAborted()
    const parent = path.dirname(target)
    await fs.mkdir(parent, { recursive: true })
    if (path.relative(await fs.realpath(parent), parent)) throw new Error('model_library_invalid')
    for (const source of new Set([target, previous, ...index.get(file.sha256) ?? []])) {
      if (!source || !await checkArtifact(source, file, signal)) continue
      if (source !== target) {
        if (path.relative(await fs.realpath(source), source)) throw new Error('model_library_invalid')
        const temp = target + '.' + randomUUID()
        try {
          try { await fs.link(source, temp) }
          catch (error) {
            if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
            await fs.copyFile(source, temp, constants.COPYFILE_EXCL)
            if (!await checkArtifact(temp, file, signal)) throw new Error('model_package_invalid')
          }
          signal.throwIfAborted()
          await fs.rename(temp, target)
        } finally { await fs.rm(temp, { force: true }) }
      }
      reused = true
      progress(file.size)
      return target
    }
    await obtainArtifact(directory, origin, file, signal, progress, send)
    return target
  })()
  copies.set(key, work)
  try {
    const path = await work
    index.set(file.sha256, [path])
    return reused ? file.size : 0
  } finally { if (copies.get(key) === work) copies.delete(key) }
}

export function packageEnvironment(paths: PackagePaths) {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'CUDA_VISIBLE_DEVICES', 'LD_LIBRARY_PATH']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return { ...env, UV_NO_CONFIG: '1', UV_LINK_MODE: 'hardlink', UV_CACHE_DIR: paths.uvCache, UV_PYTHON_INSTALL_DIR: paths.interpreters,
    UV_DEFAULT_INDEX: 'https://pypi.org/simple', UV_NO_PROGRESS: '1' }
}

async function run(paths: PackagePaths, file: string, args: string[], signal: AbortSignal, failure: string, sandboxed = false) {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { cwd: paths.root, env: sandboxed ? inferenceEnvironment() : packageEnvironment(paths),
      signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.end()
    child.stdout.resume()
    let diagnostic = ''
    child.stderr.on('data', chunk => { if (sandboxed) diagnostic = (diagnostic + String(chunk)).slice(-4096) })
    child.once('error', () => reject(new Error(failure)))
    child.once('close', code => {
      const reason = /^HBS_ENGINE_ERROR (\w+) ([\w.]+) (\d+)\s*$/mu.exec(diagnostic)
      if (code === 0) resolve()
      else reject(new Error(reason ? 'model_engine_' + reason.slice(1).join('_').replaceAll('.', '_') : failure))
    })
  })
}

async function prepareEnvironment(paths: PackagePaths, recipe: ModelRecipe, signal: AbortSignal, send: typeof fetch) {
  if (process.arch !== 'x64' || process.platform !== 'win32' && process.platform !== 'linux') throw new Error('model_platform_unsupported')
  const wheel = uvWheels[process.platform]
  const archive = path.join(paths.root, 'uv.whl')
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  let data = await fs.readFile(archive).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return Buffer.alloc(0)
  })
  if (hash(data) !== wheel.sha256) {
    const response = await send(wheel.url, { signal, credentials: 'omit' })
    if (!response.ok) throw new Error('model_download_failed')
    data = Buffer.from(await response.arrayBuffer())
    if (hash(data) !== wheel.sha256) throw new Error('model_package_invalid')
    await fs.writeFile(archive, data, { signal })
  }
  const binary = 'uv-0.10.12.data/scripts/' + wheel.name
  const bytes = unzipSync(data, { filter: entry => entry.name === binary })[binary]
  if (!bytes) throw new Error('model_package_invalid')
  const uv = path.join(paths.root, wheel.name)
  const tmp = uv + '.' + randomUUID()
  await fs.writeFile(tmp, bytes, { flag: 'wx', mode: 0o700, signal })
  await fs.rename(tmp, uv)
  await run(paths, uv, ['venv', '--allow-existing', '--managed-python', '--python', recipe.environment.python, 'env'], signal, 'model_python_failed')
  await run(paths, uv, ['pip', 'install', '--python', paths.python, '--index', recipe.environment.index,
    '--index-strategy', 'unsafe-best-match', '--require-hashes', '--no-deps', '-r', paths.lock], signal, 'model_packages_failed')
  if (recipe.plugin?.dependencies.length) {
    const lock = path.join(paths.root, 'requirements-' + randomUUID() + '.lock')
    const lines = recipe.plugin.dependencies.map(d => d.pin + ' ' + d.hashes.map(h => '--hash=sha256:' + h).join(' '))
    await fs.writeFile(lock, lines.join('\n') + '\n', { flag: 'wx', mode: 0o600, signal })
    try {
      await run(paths, uv, ['pip', 'install', '--python', paths.python, '--only-binary', ':all:', '--no-deps',
        '--require-hashes', '-r', lock], signal, 'model_packages_failed')
      await run(paths, uv, ['pip', 'check', '--python', paths.python], signal, 'model_dependencies_invalid')
    } finally { await fs.rm(lock, { force: true }) }
  }
}

/** An explicitly imported base stays read-only and must match the complete pinned manifest. */
export async function prepareBaseWeights(paths: PackagePaths, recipe: ModelRecipe, signal: AbortSignal,
  report: (state: ModelPackageState) => void, send: typeof fetch) {
  const dependency = recipe.base
  if (!dependency || !paths.baseWeights) return
  const marker = path.join(path.dirname(paths.baseWeights), 'installed.json')
  const previous = await fs.readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  let directory = paths.baseWeights
  if (previous !== undefined) {
    const record = JSON.parse(previous)
    if (record?.version !== dependency.version || typeof record.weights !== 'string' || !path.isAbsolute(record.weights)) {
      throw new Error('model_package_invalid')
    }
    directory = record.weights
  }
  const base = dependency.weights
  const total = base.files.reduce((sum, file) => sum + file.size, 0)
  const imported = directory !== paths.baseWeights
  let completed = 0
  for (const file of base.files) {
    signal.throwIfAborted()
    const progress = (bytes: number) => report({ phase: imported ? 'verifying' : 'weights', total,
      completed: completed + bytes, dependency: dependency.id })
    if (imported) {
      if (!await checkArtifact(path.join(directory, file.file), file, signal)) throw new Error('model_import_invalid')
      progress(file.size)
    } else await obtainArtifact(directory, base.origin, file, signal, progress, send)
    completed += file.size
  }
  return directory
}

export async function installPackage(paths: PackagePaths, recipe: ModelRecipe, imported: string | undefined,
  signal: AbortSignal, report: (state: ModelPackageState) => void, send = resolveProviderHostFetch(), reviewed?: WeightFile[]) {
  await fs.mkdir(paths.root, { recursive: true })
  if (recipe.plugin) {
    if (!recipe.plugin.current() || imported) throw new Error('model_engine_unavailable')
    const temp = paths.engine + '.' + randomUUID()
    await fs.writeFile(temp, recipe.plugin.payload, { flag: 'wx', mode: 0o600, signal })
    await fs.rename(temp, paths.engine)
  }
  const single = recipe.source === 'file'
  if ((single || recipe.source === 'local') && !imported || imported && recipe.source && !single && recipe.source !== 'local') {
    throw new Error('model_import_invalid')
  }
  const directory = !single && imported ? imported : undefined
  const weights = directory ?? paths.weights
  const files = reviewed ?? await resolveWeightFiles(recipe, signal, send)
  // Validate the imported main network before fetching the remaining multi-GB companions.
  if (single) files.sort((a, b) => Number(b.file === recipe.tensor.file) - Number(a.file === recipe.tensor.file))
  const checkTensor = (file: string, shapes = recipe.tensor.shapes) => run(paths, paths.python,
    ['-I', '-B', paths.tensorCheck, file, shapes], signal, 'model_import_invalid')
  const total = files.reduce((sum, file) => sum + file.size, 0)
  const state: ModelPackageState = { phase: directory ? 'verifying' : 'weights', total, completed: 0, imported: !!directory }
  let reusedBytes = 0
  async function modelFiles() {
    const index = directory ? new Map<string, string[]>() : await weightIndex(paths.library)
    let done = 0
    report(state)
    for (const file of files) {
      signal.throwIfAborted()
      const tensor = file.file === recipe.tensor.file
      if (directory) {
        if (!(recipe.source === 'local' && tensor) && !await checkArtifact(path.join(weights, file.file), file, signal)) {
          throw new Error('model_import_invalid')
        }
      } else if (single && tensor && imported) {
        const target = path.join(weights, file.file)
        const tmp = target + '.' + randomUUID()
        await fs.mkdir(path.dirname(target), { recursive: true })
        try {
          await pipeline(createReadStream(imported), createWriteStream(tmp, { flags: 'wx' }), { signal })
          await checkTensor(tmp)
          await fs.rename(tmp, target)
        } finally { await fs.rm(tmp, { force: true }) }
      } else {
        reusedBytes += await obtainWeight(paths.library, weights, file.origin, file, index, signal,
          bytes => report({ ...state, reusedBytes, completed: done + bytes }), send)
      }
      done += file.size
      report({ ...state, completed: done })
    }
  }
  if (directory) await modelFiles()
  signal.throwIfAborted()
  // No previous marker may authorize a partially replaced environment after a restart.
  await fs.rm(paths.marker, { force: true })
  report({ phase: 'environment' })
  await prepareEnvironment(paths, recipe, signal, send)
  if (recipe.code) {
    report({ phase: 'code' })
    for (const file of recipe.code.files) await obtainArtifact(paths.code, recipe.code.origin, file, signal, () => {}, send)
  }
  report({ phase: 'verifying' })
  if (recipe.plugin) await fs.mkdir(paths.weights, { recursive: true })
  const check = paths.command(paths, weights, 'check')
  await run(paths, check.executable, check.args, signal, recipe.plugin ? 'model_sandbox_unavailable' : 'model_check_failed', !!recipe.plugin)
  // Reject incompatible GPUs before downloading the large weight shards.
  if (!directory) await modelFiles()
  if (recipe.source && !single) {
    report({ phase: 'verifying' })
    await checkTensor(path.join(weights, recipe.tensor.file))
    if (modelRepository(recipe.source)) {
      for (const [file, shapes] of Object.entries(recipe.networks ?? {})) await checkTensor(path.join(weights, file), shapes)
    }
  }
  const baseWeights = await prepareBaseWeights(paths, recipe, signal, report, send)
  const marker = paths.marker + '.' + randomUUID()
  signal.throwIfAborted()
  await fs.writeFile(marker, JSON.stringify({ version: recipe.version, engineDigest: recipe.plugin?.digest, model: recipe.model, weights, baseWeights,
    reusedBytes, ...(!directory && !single && { digests: Object.fromEntries(files.map(f => [f.file, f.sha256])) }),
    ...(modelRepository(recipe.source) && { sources: [...new Set(files.map(file => file.origin))] }) }), { flag: 'wx', mode: 0o600, signal })
  signal.throwIfAborted()
  await fs.rename(marker, paths.marker)
  return { phase: 'ready' as const, imported: !!directory, reusedBytes, ...(recipe.plugin && { sandbox: inferenceSandbox() }) }
}
