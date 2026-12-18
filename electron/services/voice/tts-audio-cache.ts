// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  isVoiceProviderId,
  type TextToSpeechCacheMode,
  type VoiceProviderId,
} from '@shared/contracts/voiceRouting'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

export interface TtsAudioCacheKeyInput {
  readonly provider: VoiceProviderId
  readonly model: string
  readonly voice: string
  readonly text: string
  readonly directions?: string
}

export interface CachedTtsAudioEntry {
  readonly bytes: Buffer
  readonly mimeType: string
  readonly provider: VoiceProviderId
  readonly model: string
  readonly voice: string
}

interface PersistedTtsAudioMetadata {
  readonly schemaVersion: 1
  readonly mimeType: string
  readonly provider: VoiceProviderId
  readonly model: string
  readonly voice: string
  readonly byteLength: number
  readonly createdAt: number
}

export interface TtsAudioCacheOptions {
  readonly resolveCacheDir?: (() => string | null) | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function computeCacheDigest(key: TtsAudioCacheKeyInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        provider: key.provider,
        model: key.model,
        voice: key.voice,
        text: key.text,
        ...(key.directions && { directions: key.directions }),
      }),
      'utf8',
    )
    .digest('hex')
}

function parsePersistedMetadata(raw: unknown): PersistedTtsAudioMetadata | null {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return null
  if (typeof raw.mimeType !== 'string' || !raw.mimeType.trim()) return null
  if (!isVoiceProviderId(raw.provider)) return null
  if (typeof raw.model !== 'string' || !raw.model.trim()) return null
  if (typeof raw.voice !== 'string' || !raw.voice.trim()) return null
  if (
    typeof raw.byteLength !== 'number'
    || !Number.isSafeInteger(raw.byteLength)
    || raw.byteLength <= 0
  ) {
    return null
  }
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
    ? raw.createdAt
    : 0
  return {
    schemaVersion: 1,
    mimeType: raw.mimeType.trim(),
    provider: raw.provider,
    model: raw.model.trim(),
    voice: raw.voice.trim(),
    byteLength: raw.byteLength,
    createdAt,
  }
}

function resolveDefaultTtsCacheDirectory(): string | null {
  try {
    return path.join(resolveAppStorageBaseDir(), '.cache', 'voice-tts')
  } catch {
    return null
  }
}

async function writeAtomicFile(targetPath: string, payload: Buffer | string): Promise<void> {
  const stagingPath = `${targetPath}.${randomUUID()}.tmp`
  try {
    const handle = await open(stagingPath, 'wx', 0o600)
    try {
      await handle.writeFile(payload)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(stagingPath, targetPath)
  } finally {
    await rm(stagingPath, { force: true }).catch(() => {})
  }
}

export class TtsAudioCache {
  private readonly memoryEntries = new Map<string, CachedTtsAudioEntry>()
  private readonly persistentHotEntries = new Map<string, CachedTtsAudioEntry>()
  private readonly resolveCacheDir: () => string | null

  constructor(options: TtsAudioCacheOptions = {}) {
    this.resolveCacheDir = options.resolveCacheDir ?? resolveDefaultTtsCacheDirectory
  }

  async read(
    mode: TextToSpeechCacheMode,
    key: TtsAudioCacheKeyInput,
  ): Promise<CachedTtsAudioEntry | null> {
    const digest = computeCacheDigest(key)
    if (mode === 'memory') {
      return this.memoryEntries.get(digest) ?? null
    }

    const hot = this.persistentHotEntries.get(digest)
    if (hot) return hot

    const dir = this.resolveCacheDir()
    if (!dir) return null

    const metaPath = path.join(dir, `${digest}.meta.json`)
    const audioPath = path.join(dir, `${digest}.bin`)
    try {
      const [metaRaw, audioBytes] = await Promise.all([
        readFile(metaPath, 'utf8'),
        readFile(audioPath),
      ])
      const meta = parsePersistedMetadata(JSON.parse(metaRaw) as unknown)
      if (!meta || audioBytes.byteLength !== meta.byteLength) {
        return null
      }
      const entry: CachedTtsAudioEntry = {
        bytes: audioBytes,
        mimeType: meta.mimeType,
        provider: meta.provider,
        model: meta.model,
        voice: meta.voice,
      }
      this.persistentHotEntries.set(digest, entry)
      return entry
    } catch {
      return null
    }
  }

  async write(
    mode: TextToSpeechCacheMode,
    key: TtsAudioCacheKeyInput,
    entry: CachedTtsAudioEntry,
  ): Promise<void> {
    if (entry.bytes.byteLength === 0) return
    const digest = computeCacheDigest(key)
    const normalizedEntry: CachedTtsAudioEntry = {
      bytes: Buffer.from(entry.bytes),
      mimeType: entry.mimeType,
      provider: entry.provider,
      model: entry.model,
      voice: entry.voice,
    }

    if (mode === 'memory') {
      this.memoryEntries.set(digest, normalizedEntry)
      return
    }

    this.persistentHotEntries.set(digest, normalizedEntry)
    const dir = this.resolveCacheDir()
    if (!dir) return

    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const audioPath = path.join(dir, `${digest}.bin`)
      const metaPath = path.join(dir, `${digest}.meta.json`)
      const metadata: PersistedTtsAudioMetadata = {
        schemaVersion: 1,
        mimeType: normalizedEntry.mimeType,
        provider: normalizedEntry.provider,
        model: normalizedEntry.model,
        voice: normalizedEntry.voice,
        byteLength: normalizedEntry.bytes.byteLength,
        createdAt: Date.now(),
      }
      await writeAtomicFile(audioPath, normalizedEntry.bytes)
      await writeAtomicFile(metaPath, JSON.stringify(metadata))
    } catch {
      // Fault-isolated per entry: never fail synthesis when local cache write fails.
    }
  }

  resolveDirectory(): string | null {
    return this.resolveCacheDir()
  }

  async clear(options: { readonly includeMemory?: boolean } = {}): Promise<{
    readonly deletedFiles: number
    readonly freedBytes: number
  }> {
    this.persistentHotEntries.clear()
    if (options.includeMemory !== false) {
      this.memoryEntries.clear()
    }
    const dir = this.resolveCacheDir()
    if (!dir) {
      return { deletedFiles: 0, freedBytes: 0 }
    }
    let dirStat
    try {
      dirStat = await lstat(dir)
    } catch {
      return { deletedFiles: 0, freedBytes: 0 }
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { deletedFiles: 0, freedBytes: 0 }
    }

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return { deletedFiles: 0, freedBytes: 0 }
    }

    const ownedFilePattern = /^[a-f0-9]{64}\.(?:bin|meta\.json)(?:\.[0-9a-f-]{36}\.tmp)?$/iu
    let deletedFiles = 0
    let freedBytes = 0
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !ownedFilePattern.test(entry.name)) {
        continue
      }
      const targetPath = path.join(dir, entry.name)
      try {
        const fileStat = await lstat(targetPath)
        if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
          continue
        }
        await rm(targetPath, { force: true })
        deletedFiles += 1
        freedBytes += fileStat.size
      } catch {
        // Fault-isolated per file: preserve remaining entries if one file is locked.
      }
    }
    return { deletedFiles, freedBytes }
  }
}

export function createTtsAudioCache(options: TtsAudioCacheOptions = {}): TtsAudioCache {
  return new TtsAudioCache(options)
}

let defaultTtsAudioCache: TtsAudioCache | undefined

export function getDefaultTtsAudioCache(): TtsAudioCache {
  if (!defaultTtsAudioCache) {
    defaultTtsAudioCache = new TtsAudioCache()
  }
  return defaultTtsAudioCache
}

export function resetDefaultTtsAudioCacheForTests(): void {
  defaultTtsAudioCache = undefined
}
