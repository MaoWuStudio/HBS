// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import {
  bergamotManifest,
  getBergamotLanguageSpec,
  type BergamotManifest,
  type BergamotModelFileType,
  type BergamotModelSpec,
} from './bergamot-manifest'

// A Windows file scanner can briefly retain a handle after the last verified file closes.
async function renameModelDirectory(from: string, to: string) {
  for (let retry = 0; ; retry++) {
    try { await rename(from, to); return }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || retry === 4) throw error
      await delay(25 * 2 ** retry)
    }
  }
}

async function publishModelDirectory(staging: string, target: string) {
  const previous = path.join(path.dirname(target), '.previous-' + randomUUID())
  let backedUp = false
  try {
    await renameModelDirectory(target, previous)
    backedUp = true
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  try { await renameModelDirectory(staging, target) }
  catch (error) {
    if (backedUp) await renameModelDirectory(previous, target)
    throw error
  }
  if (backedUp) await rm(previous, { recursive: true, force: true, maxRetries: 3 })
}

export type BrowserLanguagePackInstalledDirection = 'none' | 'inbound' | 'outbound' | 'bidirectional'

export interface BrowserLanguagePackDownloadProgress {
  readonly transferredBytes: number
  readonly totalBytes: number
  readonly percent: number
  readonly targetDirection: 'inbound' | 'bidirectional'
}

export interface BrowserLanguagePackStatusItem {
  readonly code: string
  readonly label: string
  readonly nativeLabel: string
  readonly bundled: boolean
  readonly installedDirection: BrowserLanguagePackInstalledDirection
  readonly inboundBytes: number
  readonly outboundBytes: number
  readonly bidirectionalBytes: number
  readonly status: 'installed' | 'available' | 'downloading' | 'failed'
  readonly progress?: BrowserLanguagePackDownloadProgress
  readonly error?: string
}

export interface BrowserLanguagePacksSnapshot {
  readonly runtimeReady: boolean
  readonly mirror: string
  readonly customMirrorUrl?: string
  readonly mirrors: readonly { id: string; label: string; baseUrl: string }[]
  readonly packs: readonly BrowserLanguagePackStatusItem[]
}

export interface ResolvedBergamotModelFiles {
  readonly id: string
  readonly fromLang: string
  readonly toLang: string
  readonly files: Readonly<Record<BergamotModelFileType, string>>
}

export interface BrowserLanguagePackStoreOptions {
  readonly bundledDir?: string
  readonly userPacksDir?: string
  readonly manifest?: BergamotManifest
  readonly fetchImpl?: typeof fetch
}

const PACK_SETTINGS_SCHEMA_VERSION = 1

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export function resolveBundledBergamotDirectory(options: {
  readonly isPackaged?: boolean
  readonly resourcesPath?: string
  readonly appPath?: string
} = {}): string {
  if (options.isPackaged) {
    return path.join(options.resourcesPath ?? process.resourcesPath, 'bergamot')
  }
  const candidates = [
    options.appPath ? path.join(options.appPath, 'build', 'bergamot') : null,
    path.resolve(process.cwd(), 'build', 'bergamot'),
    options.resourcesPath ? path.join(options.resourcesPath, 'bergamot') : null,
  ].filter((item): item is string => Boolean(item))

  for (const candidate of candidates) {
    try {
      if (fsSync.statSync(candidate).isDirectory()) return candidate
    } catch {
      // Try next candidate
    }
  }
  return candidates[0] ?? path.resolve(process.cwd(), 'build', 'bergamot')
}

function normalizeMirrorBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('browser_language_pack_mirror_invalid')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('browser_language_pack_mirror_invalid')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('browser_language_pack_mirror_invalid')
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

interface StoredPackPreferences {
  readonly schemaVersion: number
  readonly mirror: string
  readonly customMirrorUrl?: string
}

export class BrowserLanguagePackStore {
  private readonly manifest: BergamotManifest
  private readonly bundledDir: string
  private readonly userPacksDir: string
  private readonly fetchImpl: typeof fetch
  private readonly listeners = new Set<() => void>()
  private readonly activeDownloads = new Map<string, {
    controller: AbortController
    promise: Promise<void>
    progress: BrowserLanguagePackDownloadProgress
  }>()
  private readonly recentErrors = new Map<string, string>()
  private readonly onModelsEvictedCallbacks = new Set<(modelIds: readonly string[]) => void>()

  constructor(options: BrowserLanguagePackStoreOptions = {}) {
    this.manifest = options.manifest ?? bergamotManifest
    this.bundledDir = options.bundledDir ?? resolveBundledBergamotDirectory()
    this.userPacksDir = options.userPacksDir ?? path.join(resolveAppStorageBaseDir(), '.config', 'browser-translation-packs')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  onModelsEvicted(listener: (modelIds: readonly string[]) => void): () => void {
    this.onModelsEvictedCallbacks.add(listener)
    return () => { this.onModelsEvictedCallbacks.delete(listener) }
  }

  private publish(): void {
    for (const listener of this.listeners) listener()
  }

  private preferencesFilePath(): string {
    return path.join(this.userPacksDir, 'preferences.json')
  }

  private async readPreferences(): Promise<{ mirror: string; customMirrorUrl?: string }> {
    try {
      const raw = JSON.parse(await readFile(this.preferencesFilePath(), 'utf8')) as Record<string, unknown>
      const mirror = typeof raw.mirror === 'string' && raw.mirror.trim() ? raw.mirror.trim() : 'mozilla'
      const customMirrorUrl = typeof raw.customMirrorUrl === 'string' && raw.customMirrorUrl.trim()
        ? raw.customMirrorUrl.trim()
        : undefined
      return { mirror, ...(customMirrorUrl ? { customMirrorUrl } : {}) }
    } catch {
      return { mirror: 'mozilla' }
    }
  }

  async updateMirrorPreferences(input: unknown): Promise<BrowserLanguagePacksSnapshot> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('browser_language_pack_mirror_invalid')
    }
    const raw = input as Record<string, unknown>
    const mirror = typeof raw.mirror === 'string' ? raw.mirror.trim() : ''
    const knownMirror = this.manifest.mirrors.some((m) => m.id === mirror)
    if (!knownMirror && mirror !== 'custom') {
      throw new Error('browser_language_pack_mirror_invalid')
    }
    let customMirrorUrl: string | undefined
    if (typeof raw.customMirrorUrl === 'string' && raw.customMirrorUrl.trim()) {
      customMirrorUrl = normalizeMirrorBaseUrl(raw.customMirrorUrl)
    } else if (mirror === 'custom') {
      throw new Error('browser_language_pack_mirror_invalid')
    }

    await mkdir(this.userPacksDir, { recursive: true })
    const staging = `${this.preferencesFilePath()}.${randomUUID()}.tmp`
    const payload: StoredPackPreferences = {
      schemaVersion: PACK_SETTINGS_SCHEMA_VERSION,
      mirror,
      ...(customMirrorUrl ? { customMirrorUrl } : {}),
    }
    try {
      const handle = await open(staging, 'wx', 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(staging, this.preferencesFilePath())
    } finally {
      await rm(staging, { force: true })
    }
    this.publish()
    return this.getSnapshot()
  }

  private async resolveActiveBaseUrl(): Promise<string> {
    const prefs = await this.readPreferences()
    if (prefs.mirror === 'custom' && prefs.customMirrorUrl) {
      return normalizeMirrorBaseUrl(prefs.customMirrorUrl)
    }
    const found = this.manifest.mirrors.find((item) => item.id === prefs.mirror)
    return normalizeMirrorBaseUrl(found?.baseUrl ?? this.manifest.cdnBaseUrl)
  }

  resolveRuntimePaths(): { jsLoaderPath: string; wasmPath: string } | null {
    const jsLoaderPath = path.join(this.bundledDir, 'runtime', this.manifest.runtime.jsLoader.fileName)
    const wasmPath = path.join(this.bundledDir, 'runtime', this.manifest.runtime.wasm.fileName)
    try {
      const jsStat = fsSync.lstatSync(jsLoaderPath)
      const wasmStat = fsSync.lstatSync(wasmPath)
      if (
        jsStat.isFile()
        && !jsStat.isSymbolicLink()
        && jsStat.size === this.manifest.runtime.jsLoader.size
        && wasmStat.isFile()
        && !wasmStat.isSymbolicLink()
        && wasmStat.size === this.manifest.runtime.wasm.size
      ) {
        return { jsLoaderPath, wasmPath }
      }
    } catch {
      // Fallback to repo root third_party loader if only wasm is in bundledDir during partial dev setup
    }
    return null
  }

  private modelCandidateDirectories(spec: BergamotModelSpec): string[] {
    const dirs: string[] = []
    if (spec.bundled) {
      dirs.push(path.join(this.bundledDir, 'models', spec.id))
    }
    dirs.push(path.join(this.userPacksDir, 'models', spec.id))
    return dirs
  }

  resolveInstalledModelFiles(modelId: string): ResolvedBergamotModelFiles | null {
    const spec = this.manifest.models[modelId]
    if (!spec) return null

    for (const dir of this.modelCandidateDirectories(spec)) {
      const resolvedFiles = {} as Record<BergamotModelFileType, string>
      let complete = true
      for (const fileSpec of spec.files) {
        const candidatePath = path.join(dir, fileSpec.fileName)
        try {
          const info = fsSync.lstatSync(candidatePath)
          if (!info.isFile() || info.isSymbolicLink() || info.size !== fileSpec.size) {
            complete = false
            break
          }
          resolvedFiles[fileSpec.fileType] = candidatePath
        } catch {
          complete = false
          break
        }
      }
      if (complete) {
        return {
          id: spec.id,
          fromLang: spec.fromLang,
          toLang: spec.toLang,
          files: resolvedFiles,
        }
      }
    }
    return null
  }

  listInstalledModelIds(): Set<string> {
    const installed = new Set<string>()
    for (const modelId of Object.keys(this.manifest.models)) {
      if (this.resolveInstalledModelFiles(modelId)) {
        installed.add(modelId)
      }
    }
    return installed
  }

  async getSnapshot(): Promise<BrowserLanguagePacksSnapshot> {
    const prefs = await this.readPreferences()
    const installedIds = this.listInstalledModelIds()
    const runtimeReady = this.resolveRuntimePaths() !== null

    const packs: BrowserLanguagePackStatusItem[] = this.manifest.languages.map((lang) => {
      const inboundSpec = this.manifest.models[lang.inboundModelId]
      const outboundSpec = this.manifest.models[lang.outboundModelId]
      const hasInbound = installedIds.has(lang.inboundModelId)
      const hasOutbound = installedIds.has(lang.outboundModelId)
      const installedDirection: BrowserLanguagePackInstalledDirection = hasInbound && hasOutbound
        ? 'bidirectional'
        : hasInbound
          ? 'inbound'
          : hasOutbound
            ? 'outbound'
            : 'none'

      const inboundBytes = inboundSpec?.totalBytes ?? 0
      const outboundBytes = outboundSpec?.totalBytes ?? 0
      const bidirectionalBytes = inboundBytes + outboundBytes

      const active = this.activeDownloads.get(lang.code)
      const error = this.recentErrors.get(lang.code)

      const status: BrowserLanguagePackStatusItem['status'] = active
        ? 'downloading'
        : error
          ? 'failed'
          : installedDirection !== 'none'
            ? 'installed'
            : 'available'

      return {
        code: lang.code,
        label: lang.label,
        nativeLabel: lang.nativeLabel,
        bundled: lang.bundled,
        installedDirection,
        inboundBytes,
        outboundBytes,
        bidirectionalBytes,
        status,
        ...(active ? { progress: active.progress } : {}),
        ...(error && !active ? { error } : {}),
      }
    })

    return {
      runtimeReady,
      mirror: prefs.mirror,
      ...(prefs.customMirrorUrl ? { customMirrorUrl: prefs.customMirrorUrl } : {}),
      mirrors: this.manifest.mirrors,
      packs,
    }
  }

  async installPack(code: string, direction: 'inbound' | 'bidirectional'): Promise<BrowserLanguagePacksSnapshot> {
    const langSpec = getBergamotLanguageSpec(code)
    if (!langSpec) throw new Error('browser_language_pack_unknown')
    if (direction !== 'inbound' && direction !== 'bidirectional') {
      throw new Error('browser_language_pack_direction_invalid')
    }

    const existingJob = this.activeDownloads.get(code)
    if (existingJob) {
      await existingJob.promise
      return this.getSnapshot()
    }

    const requestedModelIds = direction === 'bidirectional'
      ? [langSpec.inboundModelId, langSpec.outboundModelId]
      : [langSpec.inboundModelId]
    const missingSpecs = requestedModelIds
      .filter((id) => !this.resolveInstalledModelFiles(id))
      .map((id) => this.manifest.models[id])
      .filter((spec): spec is BergamotModelSpec => Boolean(spec))

    this.recentErrors.delete(code)
    if (missingSpecs.length === 0) {
      this.publish()
      return this.getSnapshot()
    }

    const totalBytes = missingSpecs.reduce((sum, spec) => sum + spec.totalBytes, 0)
    const controller = new AbortController()
    let transferredBytes = 0

    const updateProgress = (delta: number) => {
      transferredBytes = Math.min(totalBytes, transferredBytes + delta)
      const entry = this.activeDownloads.get(code)
      if (!entry) return
      entry.progress = {
        transferredBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100)) : 100,
        targetDirection: direction,
      }
      this.publish()
    }

    const jobPromise = (async () => {
      try {
        const baseUrl = await this.resolveActiveBaseUrl()
        for (const modelSpec of missingSpecs) {
          await this.downloadAndInstallModel(modelSpec, baseUrl, controller.signal, updateProgress)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : '语言包下载未完成。'
          this.recentErrors.set(code, message)
        }
        throw error
      } finally {
        this.activeDownloads.delete(code)
        this.publish()
      }
    })()

    this.activeDownloads.set(code, {
      controller,
      promise: jobPromise,
      progress: {
        transferredBytes: 0,
        totalBytes,
        percent: 0,
        targetDirection: direction,
      },
    })
    this.publish()

    await jobPromise
    return this.getSnapshot()
  }

  private async downloadAndInstallModel(
    modelSpec: BergamotModelSpec,
    baseUrl: string,
    signal: AbortSignal,
    onBytes: (delta: number) => void,
  ): Promise<void> {
    const modelsRoot = path.join(this.userPacksDir, 'models')
    await mkdir(modelsRoot, { recursive: true })
    const stagingDir = path.join(modelsRoot, `.staging-${modelSpec.id}-${randomUUID()}`)
    await mkdir(stagingDir, { recursive: true })

    try {
      for (const fileSpec of modelSpec.files) {
        signal.throwIfAborted()
        const url = new URL(fileSpec.location.replace(/^\/+/u, ''), baseUrl).href
        const response = await this.fetchImpl(url, { signal })
        if (!response.ok) {
          throw new Error(`语言包下载失败（HTTP ${response.status}）。请检查网络连接或切换下载源。`)
        }

        const chunks: Buffer[] = []
        let received = 0
        if (response.body) {
          const reader = response.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            signal.throwIfAborted()
            if (value && value.byteLength > 0) {
              const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
              chunks.push(buf)
              received += buf.length
              if (received > fileSpec.size) {
                throw new Error('browser_language_pack_integrity_failed')
              }
              onBytes(buf.length)
            }
          }
        } else {
          const buf = Buffer.from(await response.arrayBuffer())
          chunks.push(buf)
          received = buf.length
          onBytes(buf.length)
        }

        const bytes = Buffer.concat(chunks, received)
        if (bytes.length !== fileSpec.size || sha256(bytes) !== fileSpec.sha256) {
          throw new Error('browser_language_pack_integrity_failed')
        }

        const filePath = path.join(stagingDir, fileSpec.fileName)
        const handle = await open(filePath, 'wx', 0o600)
        try {
          await handle.writeFile(bytes)
          await handle.sync()
        } finally {
          await handle.close()
        }
      }

      const manifestPath = path.join(stagingDir, 'pack-manifest.json')
      const manifestHandle = await open(manifestPath, 'wx', 0o600)
      try {
        await manifestHandle.writeFile(`${JSON.stringify({
          schemaVersion: 1,
          id: modelSpec.id,
          version: modelSpec.version,
          installedAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8')
        await manifestHandle.sync()
      } finally {
        await manifestHandle.close()
      }

      const targetDir = path.join(modelsRoot, modelSpec.id)
      await publishModelDirectory(stagingDir, targetDir)
    } finally {
      await rm(stagingDir, { recursive: true, force: true })
    }
  }

  cancelInstall(code: string): BrowserLanguagePacksSnapshot | Promise<BrowserLanguagePacksSnapshot> {
    const active = this.activeDownloads.get(code)
    if (active) {
      active.controller.abort()
      this.activeDownloads.delete(code)
      this.recentErrors.delete(code)
      this.publish()
    }
    return this.getSnapshot()
  }

  async removePack(code: string): Promise<BrowserLanguagePacksSnapshot> {
    const langSpec = getBergamotLanguageSpec(code)
    if (!langSpec) throw new Error('browser_language_pack_unknown')
    if (langSpec.bundled) throw new Error('browser_language_pack_bundled_protected')

    const active = this.activeDownloads.get(code)
    if (active) {
      active.controller.abort()
      this.activeDownloads.delete(code)
    }
    this.recentErrors.delete(code)

    const modelIds = [langSpec.inboundModelId, langSpec.outboundModelId]
    for (const callback of this.onModelsEvictedCallbacks) {
      callback(modelIds)
    }
    for (const modelId of modelIds) {
      await rm(path.join(this.userPacksDir, 'models', modelId), { recursive: true, force: true })
    }

    this.publish()
    return this.getSnapshot()
  }

  /**
   * Imports verified Bergamot language pack `.zip` archives chosen via a Host-owned file dialog.
   * Matches archive entries strictly by pinned SHA-256 and byte length from `manifest.json`.
   */
  async importPackArchiveFromPath(archivePath: string): Promise<{
    readonly importedModelIds: readonly string[]
    readonly snapshot: BrowserLanguagePacksSnapshot
  }> {
    const info = await lstat(archivePath)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error('browser_language_pack_import_invalid')
    }
    const rawZip = await readFile(archivePath)
    let entries: Record<string, Uint8Array>
    try {
      entries = unzipSync(new Uint8Array(rawZip.buffer, rawZip.byteOffset, rawZip.byteLength))
    } catch {
      throw new Error('browser_language_pack_import_invalid')
    }

    const bytesBySha = new Map<string, Uint8Array>()
    for (const [entryName, content] of Object.entries(entries)) {
      if (entryName.endsWith('/') || entryName.endsWith('\\') || content.byteLength === 0) continue
      bytesBySha.set(sha256(content), content)
    }

    const modelsRoot = path.join(this.userPacksDir, 'models')
    await mkdir(modelsRoot, { recursive: true })
    const importedModelIds: string[] = []

    for (const modelSpec of Object.values(this.manifest.models)) {
      if (modelSpec.bundled) continue
      const matched = modelSpec.files.every((file) => {
        const candidate = bytesBySha.get(file.sha256)
        return Boolean(candidate && candidate.byteLength === file.size)
      })
      if (!matched) continue

      const stagingDir = path.join(modelsRoot, `.staging-import-${modelSpec.id}-${randomUUID()}`)
      await mkdir(stagingDir, { recursive: true })
      try {
        for (const fileSpec of modelSpec.files) {
          const content = bytesBySha.get(fileSpec.sha256)!
          const filePath = path.join(stagingDir, fileSpec.fileName)
          const handle = await open(filePath, 'wx', 0o600)
          try {
            await handle.writeFile(content)
            await handle.sync()
          } finally {
            await handle.close()
          }
        }
        const targetDir = path.join(modelsRoot, modelSpec.id)
        await publishModelDirectory(stagingDir, targetDir)
        for (const notify of this.onModelsEvictedCallbacks) notify([modelSpec.id])
        importedModelIds.push(modelSpec.id)
      } finally {
        await rm(stagingDir, { recursive: true, force: true })
      }
    }

    if (importedModelIds.length === 0) {
      throw new Error('browser_language_pack_import_no_matching_model')
    }

    for (const lang of this.manifest.languages) {
      if (importedModelIds.includes(lang.inboundModelId) || importedModelIds.includes(lang.outboundModelId)) {
        this.recentErrors.delete(lang.code)
      }
    }
    this.publish()
    return {
      importedModelIds,
      snapshot: await this.getSnapshot(),
    }
  }

  async hasDirectoryReady(): Promise<boolean> {
    try {
      return (await stat(this.bundledDir)).isDirectory()
    } catch {
      return false
    }
  }

  stop(): void {
    for (const active of this.activeDownloads.values()) {
      active.controller.abort()
    }
    this.activeDownloads.clear()
  }
}
