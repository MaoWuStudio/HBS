// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { probeGitHubRefCommitSha } from './package-source'
import { AGENT_PLUGIN_SCHEMA } from '@shared/extensions/extensionContracts'
import { readPublicRepository } from '../providers/local/model-sources'
import { engineOptions, hash, object, packagePin, publicRepo, readEngine, relative, revision, sha256, weightPath } from '../providers/local/engine-manifest'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { ensureManagedPluginAuthoringDirectory } from './plugin-authoring-directory'

const invalid = (): never => { throw new Error('model_engine_invalid') }
async function get(url: string, signal: AbortSignal, send: typeof fetch, missing = 'model_repository_invalid') {
  const response = await send(url, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error(response.status === 404 ? missing : 'model_repository_invalid')
  return response
}

async function gitRevision(repo: string, signal: AbortSignal, send: typeof fetch, ref = 'HEAD') {
  if (!publicRepo(repo) || !relative(ref)) return invalid()
  if (revision(ref)) return ref
  const sha = await probeGitHubRefCommitSha({ repository: repo, ref, signal })
  if (sha) return sha
  const data = object(await (await get('https://api.github.com/repos/' + repo + '/commits/' + encodeURIComponent(ref), signal, send)).json())
  if (!revision(data.sha)) return invalid()
  return data.sha
}

export async function readModelDocumentation(repo: string, file: string, github: boolean, signal: AbortSignal, commit?: string, send = resolveProviderHostFetch()) {
  if (github && file === '@files') {
    const ref = await gitRevision(repo, signal, send, commit)
    const url = 'https://data.jsdelivr.com/v1/package/gh/' + repo + '@' + ref + '/flat'
    const data = object(await (await get(url, signal, send)).json())
    if (!Array.isArray(data.files)) return invalid()
    const names = data.files.map(row => typeof row?.name === 'string' ? row.name.replace(/^\//u, '') : undefined)
    return { url, revision: ref, untrustedDocument: JSON.stringify(names.filter(name => relative(name) && /(?:\.(py|md|json|rst|txt|yaml|yml)|^licen[sc]e)$/iu.test(name))) }
  }
  const missing = github ? 'model_github_path_invalid' : 'model_hub_path_invalid'
  if (!publicRepo(repo) || !relative(file) || !/\.(py|md|json|txt|rst|log|safetensors|yaml|yml)$/iu.test(file)) throw new Error(missing)
  const meta = github ? undefined : await readPublicRepository(repo, signal, send)
  const ref = github ? await gitRevision(repo, signal, send, commit) : meta?.sha
  if (!revision(ref)) return invalid()
  const url = github ? 'https://raw.githubusercontent.com/' + repo + '/' + ref + '/' + file
    : 'https://huggingface.co/' + repo + '/raw/' + ref + '/' + file
  if (file.endsWith('.safetensors')) {
    const entry = meta?.files.find(item => item.rfilename === file)
    if (!meta || !Number.isSafeInteger(entry?.size) || !hash(entry?.lfs?.sha256)) return invalid()
    const { inspectTensorShapes } = await import('../providers/local/model-discovery')
    const tensors = await inspectTensorShapes({ file, origin: meta.base + ref + '/', size: entry.size,
      sha256: entry.lfs.sha256 }, signal, send)
    return { url, revision: ref, license: meta.license, task: meta.task, untrustedDocument: JSON.stringify(tensors), sha256: entry.lfs.sha256 }
  }
  const body = await (await get(url, signal, send, missing)).text()
  const signatures = file.endsWith('.py') ? [...body.matchAll(/^(?:class |def |    def (?:__init__|forward)\()[^:]+:/gmu)].map(m => m[0]) : undefined
  return { url, revision: ref, license: meta?.license, task: meta?.task, files: meta?.files.map(f => f.rfilename).filter(f => weightPath(f) || relative(f) && /\.(log|yaml|yml)$/iu.test(f)),
    signatures, ...(github && { sha256: sha256(body) }), untrustedDocument: body }
}

async function dependencies(raw: unknown, signal: AbortSignal, send: typeof fetch) {
  if (!Array.isArray(raw) || !raw.every(packagePin)) return invalid()
  return Promise.all(raw.map(async pin => {
    const data = object(await (await get('https://pypi.org/pypi/' + pin.replace('==', '/') + '/json', signal, send)).json())
    if (!Array.isArray(data.urls)) return invalid()
    const hashes = data.urls.flatMap(row => row.packagetype === 'bdist_wheel' && hash(row.digests?.sha256) && !row.yanked ? [row.digests.sha256] : [])
    if (!hashes.length) throw new Error('model_dependency_unavailable')
    return { pin, hashes }
  }))
}

// Prefer one safetensors variant per component. Never mirror training code, pickle checkpoints or repository scripts.
export function frameworkFiles(names: string[], precision: string) {
  const componentWeights = names.some(name => name.includes('/') && name.endsWith('.safetensors'))
  const selected = names.filter(name => weightPath(name) && !name.startsWith('asset/') && !name.startsWith('assets/')
    && (!componentWeights || name.includes('/') || !name.includes('.safetensors')))
  return selected.filter(name => {
    if (!name.includes('.safetensors')) return true
    const group = path.posix.dirname(name)
    const variants = selected.filter(other => path.posix.dirname(other) === group && other.endsWith('.safetensors'))
    const tag = (file: string) => /\.(fp16|bf16)[.-]/u.exec(file)?.[1] ?? 'fp32'
    const preferred = [precision, 'fp32', 'fp16', 'bf16'].find(v => variants.some(x => v === tag(x)))
    return tag(name) === preferred
  })
}

export async function draftEngine(slug: string, spec: unknown, signal: AbortSignal, send = resolveProviderHostFetch()) {
  const row = object(spec)
  const opts = engineOptions(row)
  const meta = await readPublicRepository(opts.repository, signal, send)
  if (!revision(meta.sha) || row.revision !== undefined && row.revision !== meta.sha) throw new Error('model_revision_changed')
  const origin = 'https://huggingface.co/' + opts.repository + '/raw/' + meta.sha + '/'
  const requested = row.files ?? (opts.pipeline && frameworkFiles(meta.files.map(x => x.rfilename).filter(weightPath), opts.precision))
  if (!Array.isArray(requested)) return invalid()
  const wanted = requested.map(file => typeof file === 'string' ? file.replace(/^(?:@|\.)\//u, '') : file)
  if (!wanted.every(weightPath)) return invalid()
  const files = await Promise.all(wanted.map(async file => {
    const entry = meta.files.find(x => x.rfilename === file)
    if (!entry || typeof entry.size !== 'number') throw new Error('model_file_missing')
    const digest: unknown = entry.lfs?.sha256
    if (hash(digest)) return { file, size: entry.size, sha256: digest }
    if (file.endsWith('.safetensors')) return invalid()
    const data = new Uint8Array(await (await get(origin + file, signal, send)).arrayBuffer())
    if (data.byteLength !== entry.size) return invalid()
    return { file, size: data.byteLength, sha256: sha256(data) }
  }))
  const documents = new Map<string, string>()
  const add = (file: string, body: string) => {
    documents.set(file, body)
    return { file, digest: sha256(body) }
  }
  const modules = []
  if (row.github !== undefined) {
    if (!publicRepo(row.github) || opts.pipeline) return invalid()
    if (row.commit !== undefined && typeof row.commit !== 'string') return invalid()
    const commit = await gitRevision(row.github, signal, send, row.commit)
    if (!revision(commit)) return invalid()
    const base = 'https://raw.githubusercontent.com/' + row.github + '/' + commit + '/'
    for (const [file, symbols] of Object.entries(object(row.modules))) {
      if (!relative(file) || !file.endsWith('.py')) return invalid()
      const url = base + file
      const name: string = 'source' + modules.length
      const source = await (await get(url, signal, send)).text()
      if (row.sourceDigests !== undefined && object(row.sourceDigests)[file] !== sha256(source)) throw new Error('model_source_changed')
      if (!Array.isArray(symbols) || !symbols.length) return invalid()
      const declarations = new Set([...source.matchAll(/^(?:class|def)\s+([A-Za-z_]\w*)\b/gmu)].map(m => m[1]))
      for (const symbol of symbols) {
        if (typeof symbol !== 'string' || !/^[A-Za-z_]\w*$/u.test(symbol)) return invalid()
        if (!declarations.has(symbol)) throw new Error('model_engine_UnknownSymbol_' + symbol + '_' + name)
      }
      modules.push({ name, origin: url, symbols, ...add('runtime/' + name + '.py', source) })
    }
    if (row.licenseFile !== undefined) {
      if (!relative(row.licenseFile)) return invalid()
      add('runtime/LICENSE', await (await get(base + row.licenseFile, signal, send)).text())
    }
    add('runtime/SOURCES.txt', modules.map(item => item.origin).join('\n') + '\n')
  }
  if (typeof row.adapter === 'string' && !/^def build\s*\(/mu.test(row.adapter)) throw new Error('model_adapter_build_missing')
  const adapter = typeof row.adapter === 'string' ? add('runtime/adapter.py', row.adapter) : undefined
  if (row.dependencies !== undefined && !Array.isArray(row.dependencies)) return invalid()
  const pins = [...(row.dependencies ?? [])]
  if (opts.videoOutput === 'frames' && !pins.some(pin => typeof pin === 'string' && /^av==/iu.test(pin))) pins.push('av==16.0.1')
  const manifest = { ...opts, schemaVersion: 1, revision: meta.sha, license: meta.license ?? row.license, files, modules, adapter,
    dependencies: await dependencies(pins, signal, send) }
  const entry = add('engines/model.json', JSON.stringify(manifest, null, 2) + '\n')
  const ref = { id: 'model', manifest: entry.file, sha256: entry.digest }
  const id = 'local.' + slug
  const version = '1.0.0'
  const engine = readEngine(id, version, ref, file => documents.get(file) ?? invalid())
  const contributes = { inferenceEngines: [ref] }
  add('plugin.json', JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: id, version,
    extensions: { 'com.hongbaoshu': { schemaVersion: 1, displayName: opts.model, contributes } } }, null, 2) + '\n')
  return { documents, descriptor: engine.descriptor, digest: engine.plugin.digest }
}

/** A draft is a fresh, non-executable source tree. The normal plugin installer owns activation. */
export async function writeEngineDraft(slug: string, draft: Awaited<ReturnType<typeof draftEngine>>, signal: AbortSignal) {
  const directory = ensureManagedPluginAuthoringDirectory(slug)
  if ((await fs.readdir(directory.sourcePath)).length) throw new Error('plugin_authoring_directory_not_empty')
  for (const dir of ['engines', 'runtime']) await fs.mkdir(path.join(directory.sourcePath, dir))
  for (const [file, body] of draft.documents) {
    await fs.writeFile(path.join(directory.sourcePath, file), body, { flag: 'wx', mode: 0o600, signal })
  }
  return directory
}
