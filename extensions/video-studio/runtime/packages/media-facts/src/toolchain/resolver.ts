// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readlink, realpath, rename, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { lockedToolchains } from './lockManifest.ts'
import type { LockedToolchain } from './lockManifest.ts'
import { commandText, localPath, record } from './process.ts'
import type { MediaToolchain } from './process.ts'

export type DownloadImpl = (url: string, signal?: AbortSignal) => Promise<AsyncIterable<Uint8Array>>
const download: DownloadImpl = async (url, signal) => {
  const response = await fetch(url, signal ? { signal } : {})
  if (!response.ok || !response.body) throw new Error('工具链下载失败 HTTP ' + response.status)
  return Readable.fromWeb(response.body)
}

async function exists(path: string) {
  try { await access(path); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function fileHash(path: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(path, { signal })) hash.update(data)
  return hash.digest('hex')
}
function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function treeHash(root: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  async function visit(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      signal?.throwIfAborted()
      const path = join(dir, entry.name)
      const key = relative(root, path)
      if (entry.isDirectory()) { hash.update(JSON.stringify(['dir', key])); await visit(path) }
      else if (entry.isFile()) hash.update(JSON.stringify(['file', key, await fileHash(path, signal)]))
      else if (entry.isSymbolicLink()) {
        if (!inside(root, await realpath(path))) throw new Error('工具链链接超出缓存目录')
        hash.update(JSON.stringify(['link', key, await readlink(path)]))
      } else throw new Error('归档含不支持的文件类型')
    }
  }
  await visit(root)
  return hash.digest('hex')
}

export async function checkLgplToolchain(tools: MediaToolchain, signal?: AbortSignal) {
  for (const exe of [tools.ffmpegPath, tools.ffprobePath]) {
    const config = await commandText(exe, ['-hide_banner', '-buildconf'], signal)
    const license = await commandText(exe, ['-hide_banner', '-L'], signal)
    if (!/GNU Lesser General Public\s+License/i.test(license) || !/version 2\.1/i.test(license)
      || /--enable-(?:gpl|nonfree|version3)(?:\s|$)/m.test(config)) throw new Error('媒体工具的构建许可与 LGPL-2.1 不符')
  }
}

const knownTrees = new Map<string, { root: string; digest: string }>()
// The locked archive is the trust anchor. A cold process derives the tree hash again before reusing an extraction.
export async function installLockedToolchain(cacheRoot: string, lock: LockedToolchain, downloadImpl: DownloadImpl, signal?: AbortSignal) {
  if (!/^[a-f\d]{64}$/i.test(lock.sha256)) throw new Error('无效的 SHA-256 锁')
  const root = resolve(cacheRoot)
  const archive = join(root, lock.sha256 + '.archive')
  const binaries = (dir: string) => ({ ffmpegPath: join(dir, lock.ffmpeg), ffprobePath: join(dir, lock.ffprobe) })
  const known = knownTrees.get(archive)
  if (known && await exists(known.root) && await treeHash(known.root, signal) === known.digest) return binaries(known.root)
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, '.install-'))
  try {
    if (!await exists(archive) || await fileHash(archive, signal) !== lock.sha256) {
      const partial = join(staging, 'download')
      const hash = createHash('sha256')
      const measure = new Transform({ transform(chunk, _encoding, callback) { hash.update(chunk); callback(null, chunk) } })
      await pipeline(Readable.from(await downloadImpl(lock.url, signal)), measure, createWriteStream(partial, { flags: 'wx' }), { signal })
      if (hash.digest('hex') !== lock.sha256) throw new Error('受管媒体工具 SHA-256 不匹配')
      await rename(partial, archive)
    }
    const tree = join(staging, 'tree')
    await mkdir(tree)
    const entries = await commandText('tar', ['-tf', archive], signal)
    for (const entry of [...entries.split(/\r?\n/).filter(Boolean), lock.ffmpeg, lock.ffprobe]) {
      if (/^(?:[a-z]:|[\\/])/i.test(entry) || entry.split(/[\\/]/).includes('..')) throw new Error('工具链归档路径无效')
    }
    await commandText('tar', ['-xf', archive, '-C', tree], signal)
    const digest = await treeHash(tree, signal)
    const tools = binaries(tree)
    await access(tools.ffmpegPath); await access(tools.ffprobePath)
    // Windows executable loading still has short-path clients. Verify the full digest on collisions.
    const canonical = join(root, 't-' + digest.slice(0, 16))
    let final = canonical
    try { await rename(tree, canonical) }
    catch (error) {
      if (!await exists(canonical)) throw error
      if (await treeHash(canonical, signal) !== digest) {
        final = join(root, 't-' + randomUUID().slice(0, 16))
        await rename(tree, final)
      }
    }
    knownTrees.set(archive, { root: final, digest })
    return binaries(final)
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export async function resolveMediaToolchain(input: unknown, signal?: AbortSignal): Promise<MediaToolchain> {
  const args = record(input)
  const pluginDataDir = localPath(args.pluginDataDir)
  const envPath = args.envPath ?? process.env.PATH ?? ''
  if (typeof envPath !== 'string') throw new TypeError('PATH 参数无效')
  const exe = process.platform === 'win32' ? '.exe' : ''
  for (const dir of envPath.split(delimiter).filter(Boolean)) {
    const tools = { ffmpegPath: resolve(dir, 'ffmpeg' + exe), ffprobePath: resolve(dir, 'ffprobe' + exe) }
    if (!await exists(tools.ffmpegPath) || !await exists(tools.ffprobePath)) continue
    try { await checkLgplToolchain(tools, signal); return tools }
    catch { signal?.throwIfAborted() }
  }
  const lock = lockedToolchains[process.platform + '-' + process.arch]
  if (!lock) throw new Error('当前系统架构没有受管媒体工具，需提供已安装的 LGPL 工具链')
  if (args.downloadImpl !== undefined && typeof args.downloadImpl !== 'function') throw new TypeError('下载器无效')
  const tools = await installLockedToolchain(join(pluginDataDir, 'toolchain', 'ffmpeg-8.1-lgpl'), lock,
    (args.downloadImpl as DownloadImpl | undefined) ?? download, signal)
  await checkLgplToolchain(tools, signal)
  return tools
}
