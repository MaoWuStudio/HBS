// SPDX-License-Identifier: MPL-2.0
import { issueWorkbenchMediaPreviewUrl } from '../workspace/media/workbench-media-preview-registry'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  normalizeLiveVoiceRecordingMode,
  normalizeLiveVoiceRecordingScope,
  resolveLiveVoiceRecordingMode,
  type LiveVoiceRecordingDeleteRequestDto,
  type LiveVoiceRecordingLoadRequestDto,
  type LiveVoiceRecordingLoadResultDto,
  type LiveVoiceRecordingMode,
  type LiveVoiceRecordingSaveRequestDto,
  type LiveVoiceRecordingSaveResultDto,
  type LiveVoiceRecordingScope,
  type LiveVoiceRecordingSpanDto,
} from '@shared/contracts/voiceRouting'
import { loadConfig } from '../config/config-store'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

interface CachedLiveVoiceRecordingEntry {
  readonly sessionId: string
  readonly callId: string
  readonly mimeType: string
  readonly bytes: Buffer
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
  readonly spans: readonly LiveVoiceRecordingSpanDto[]
  readonly createdAt: number
}

interface PersistedLiveVoiceRecordingMetadata {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly callId: string
  readonly mimeType: string
  readonly byteLength: number
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
  readonly spans: readonly LiveVoiceRecordingSpanDto[]
  readonly createdAt: number
}

export interface LiveVoiceRecordingStoreOptions {
  readonly resolveBaseDir?: (() => string | null) | undefined
  readonly resolveDefaultMode?: (() => LiveVoiceRecordingMode) | undefined
}

const MAX_IDENTIFIER_LENGTH = 256
const MAX_AUDIO_MIME_LENGTH = 128
const MAX_SPAN_PEAKS = 400

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSafeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_IDENTIFIER_LENGTH || /[\0\r\n]/u.test(trimmed)) {
    return null
  }
  return trimmed
}

function normalizeAudioMimeType(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  if (
    !trimmed
    || trimmed.length > MAX_AUDIO_MIME_LENGTH
    || !trimmed.startsWith('audio/')
    || /[\0\r\n]/u.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

function normalizeSpans(rawSpans: unknown): readonly LiveVoiceRecordingSpanDto[] {
  if (!Array.isArray(rawSpans)) return Object.freeze([])
  const normalized: LiveVoiceRecordingSpanDto[] = []
  for (const item of rawSpans) {
    if (!isRecord(item)) continue
    const role = item.role === 'user' || item.role === 'assistant' ? item.role : null
    const turnIndex = typeof item.turnIndex === 'number' && Number.isSafeInteger(item.turnIndex) && item.turnIndex >= 0
      ? item.turnIndex
      : null
    const startMs = typeof item.startMs === 'number' && Number.isFinite(item.startMs) && item.startMs >= 0
      ? Math.round(item.startMs)
      : null
    const endMs = typeof item.endMs === 'number' && Number.isFinite(item.endMs) && item.endMs >= 0
      ? Math.round(item.endMs)
      : null
    if (!role || turnIndex === null || startMs === null || endMs === null || endMs < startMs) {
      continue
    }
    const rawText = typeof item.text === 'string' ? item.text.trim() : ''
    const cleanedText = rawText ? rawText.replace(/\0/gu, '') : ''
    const text = cleanedText || undefined
    let peaks: readonly number[] | undefined
    if (Array.isArray(item.peaks) && item.peaks.length > 0) {
      const cleaned: number[] = []
      for (const rawPeak of item.peaks) {
        if (cleaned.length >= MAX_SPAN_PEAKS) break
        if (typeof rawPeak === 'number' && Number.isFinite(rawPeak)) {
          cleaned.push(Math.min(100, Math.max(0, Math.round(rawPeak))))
        }
      }
      if (cleaned.length > 0) {
        peaks = Object.freeze(cleaned)
      }
    }
    normalized.push(Object.freeze({
      role,
      turnIndex,
      startMs,
      endMs,
      ...(text ? { text } : {}),
      ...(peaks ? { peaks } : {}),
    }))
  }
  return Object.freeze(normalized)
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function sessionDirName(sessionId: string): string {
  return `s-${sha256Hex(sessionId)}`
}

function callFilePrefix(callId: string): string {
  return `c-${sha256Hex(callId)}`
}

function memoryEntryKey(sessionId: string, callId: string): string {
  return `${sessionId}\0${callId}`
}

function resolveDefaultRecordingDirectory(): string | null {
  try {
    return path.join(resolveAppStorageBaseDir(), '.cache', 'voice-call-recordings')
  } catch {
    return null
  }
}

function resolveConfiguredRecordingMode(): LiveVoiceRecordingMode {
  try {
    return resolveLiveVoiceRecordingMode(
      loadConfig().voiceSettings?.live?.recordingMode,
      DEFAULT_LIVE_VOICE_RECORDING_MODE,
    )
  } catch {
    return DEFAULT_LIVE_VOICE_RECORDING_MODE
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

function parsePersistedMetadata(raw: unknown): PersistedLiveVoiceRecordingMetadata | null {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return null
  const sessionId = normalizeSafeId(raw.sessionId)
  const callId = normalizeSafeId(raw.callId)
  const mimeType = normalizeAudioMimeType(raw.mimeType)
  if (!sessionId || !callId || !mimeType) return null
  if (
    typeof raw.byteLength !== 'number'
    || !Number.isSafeInteger(raw.byteLength)
    || raw.byteLength <= 0
  ) {
    return null
  }
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? Math.round(raw.durationMs)
    : 0
  const recordingScope = normalizeLiveVoiceRecordingScope(raw.recordingScope) ?? DEFAULT_LIVE_VOICE_RECORDING_SCOPE
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
    ? Math.floor(raw.createdAt)
    : 0
  return {
    schemaVersion: 1,
    sessionId,
    callId,
    mimeType,
    byteLength: raw.byteLength,
    durationMs,
    recordingScope,
    spans: normalizeSpans(raw.spans),
    createdAt,
  }
}

export class LiveVoiceRecordingStore {
  private readonly memoryEntries = new Map<string, CachedLiveVoiceRecordingEntry>()
  private readonly persistentHotEntries = new Map<string, CachedLiveVoiceRecordingEntry>()
  private readonly backedUpCorruptSignatures = new Map<string, string>()
  private readonly resolveBaseDir: () => string | null
  private readonly resolveDefaultMode: () => LiveVoiceRecordingMode

  constructor(options: LiveVoiceRecordingStoreOptions = {}) {
    this.resolveBaseDir = options.resolveBaseDir ?? resolveDefaultRecordingDirectory
    this.resolveDefaultMode = options.resolveDefaultMode ?? resolveConfiguredRecordingMode
  }

  private async preserveCorruptMetadataBackup(metaPath: string, preloadedBytes?: Buffer): Promise<void> {
    try {
      const resolved = path.resolve(metaPath)
      const fileStat = await lstat(resolved)
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return
      const rawBytes = preloadedBytes ?? await readFile(resolved)
      const signature = `${fileStat.size}:${fileStat.mtimeMs}:${rawBytes.subarray(0, 64).toString('hex')}`
      if (this.backedUpCorruptSignatures.get(resolved) === signature) return
      const timestamp = Date.now()
      const baseCandidate = `${resolved}.corrupt.${timestamp}.json`
      let backupPath = baseCandidate
      try {
        await lstat(baseCandidate)
        backupPath = `${resolved}.corrupt.${timestamp}-${randomUUID().slice(0, 8)}.json`
      } catch {
        // Primary candidate is available.
      }
      await writeAtomicFile(backupPath, rawBytes)
      this.backedUpCorruptSignatures.set(resolved, signature)
    } catch {
      // Best-effort corrupt backup.
    }
  }

  async save(rawInput: unknown): Promise<LiveVoiceRecordingSaveResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, error: 'Invalid voice call recording payload.' }
    }
    const input = rawInput as Partial<LiveVoiceRecordingSaveRequestDto>
    const sessionId = normalizeSafeId(input.sessionId)
    const callId = normalizeSafeId(input.callId)
    if (!sessionId || !callId) {
      return { ok: false, error: 'Invalid sessionId or callId for voice call recording.' }
    }
    const effectiveMode = input.mode !== undefined
      ? normalizeLiveVoiceRecordingMode(input.mode)
      : this.resolveDefaultMode()
    if (!effectiveMode) {
      return { ok: false, error: 'Invalid voice call recording storage mode.' }
    }
    if (effectiveMode === 'transcript_only') {
      return { ok: true, byteLength: 0 }
    }

    const mimeType = normalizeAudioMimeType(input.mimeType)
    if (!mimeType) {
      return { ok: false, error: 'Invalid voice call recording MIME type.' }
    }
    if (typeof input.audioBase64 !== 'string' || !input.audioBase64.trim()) {
      return { ok: false, error: 'Empty voice call recording audio payload.' }
    }
    let bytes: Buffer
    try {
      bytes = Buffer.from(input.audioBase64.trim(), 'base64')
    } catch {
      return { ok: false, error: 'Malformed base64 voice call recording payload.' }
    }
    if (bytes.byteLength === 0) {
      return { ok: false, error: 'Decoded voice call recording is empty.' }
    }

    const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : 0
    const recordingScope = normalizeLiveVoiceRecordingScope(input.recordingScope) ?? DEFAULT_LIVE_VOICE_RECORDING_SCOPE
    const spans = normalizeSpans(input.spans)
    const createdAt = Date.now()

    const entry: CachedLiveVoiceRecordingEntry = {
      sessionId,
      callId,
      mimeType,
      bytes,
      durationMs,
      recordingScope,
      spans,
      createdAt,
    }
    const key = memoryEntryKey(sessionId, callId)

    if (effectiveMode === 'memory') {
      this.memoryEntries.set(key, entry)
      return { ok: true, byteLength: bytes.byteLength }
    }

    this.persistentHotEntries.set(key, entry)
    const baseDir = this.resolveBaseDir()
    if (!baseDir) {
      return { ok: true, byteLength: bytes.byteLength }
    }

    try {
      const sessionDir = path.join(baseDir, sessionDirName(sessionId))
      await mkdir(sessionDir, { recursive: true, mode: 0o700 })
      const prefix = callFilePrefix(callId)
      const audioPath = path.join(sessionDir, `${prefix}.audio.bin`)
      const metaPath = path.join(sessionDir, `${prefix}.meta.json`)
      try {
        const existingMetaBytes = await readFile(metaPath)
        const existingParsed = JSON.parse(stripUtf8Bom(existingMetaBytes.toString('utf8'))) as unknown
        if (!parsePersistedMetadata(existingParsed)) {
          await this.preserveCorruptMetadataBackup(metaPath, existingMetaBytes)
        }
      } catch (existingErr) {
        if ((existingErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          await this.preserveCorruptMetadataBackup(metaPath)
        }
      }
      const metadata: PersistedLiveVoiceRecordingMetadata = {
        schemaVersion: 1,
        sessionId,
        callId,
        mimeType,
        byteLength: bytes.byteLength,
        durationMs,
        recordingScope,
        spans,
        createdAt,
      }
      await writeAtomicFile(audioPath, bytes)
      await writeAtomicFile(metaPath, JSON.stringify(metadata))
    } catch {
      // Fault-isolated per call: keep hot in-memory copy if local disk write fails.
    }

    return { ok: true, byteLength: bytes.byteLength }
  }

  async load(rawInput: unknown): Promise<LiveVoiceRecordingLoadResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, found: false, error: 'Invalid voice call recording load request.' }
    }
    const input = rawInput as Partial<LiveVoiceRecordingLoadRequestDto>
    const sessionId = normalizeSafeId(input.sessionId)
    const callId = normalizeSafeId(input.callId)
    if (!sessionId || !callId) {
      return { ok: false, found: false, error: 'Invalid sessionId or callId.' }
    }
    const includeAudio = input.includeAudio !== false
    const key = memoryEntryKey(sessionId, callId)

    const inMemory = this.memoryEntries.get(key) ?? this.persistentHotEntries.get(key)
    if (inMemory) {
      return {
        ok: true,
        found: true,
        hasAudio: inMemory.bytes.byteLength > 0,
        mimeType: inMemory.mimeType,
        ...(includeAudio ? { audioBase64: inMemory.bytes.toString('base64') } : {}),
        durationMs: inMemory.durationMs,
        recordingScope: inMemory.recordingScope,
        spans: inMemory.spans,
      }
    }

    const baseDir = this.resolveBaseDir()
    if (!baseDir) {
      return { ok: true, found: false }
    }

    const sessionDir = path.join(baseDir, sessionDirName(sessionId))
    const prefix = callFilePrefix(callId)
    const metaPath = path.join(sessionDir, `${prefix}.meta.json`)
    const audioPath = path.join(sessionDir, `${prefix}.audio.bin`)

    try {
      let metaBytes: Buffer
      try {
        metaBytes = await readFile(metaPath)
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          await this.preserveCorruptMetadataBackup(metaPath)
        }
        return { ok: true, found: false }
      }
      let parsedMeta: unknown
      try {
        parsedMeta = JSON.parse(stripUtf8Bom(metaBytes.toString('utf8')))
      } catch {
        await this.preserveCorruptMetadataBackup(metaPath, metaBytes)
        return { ok: true, found: false }
      }
      const meta = parsePersistedMetadata(parsedMeta)
      if (!meta || meta.sessionId !== sessionId || meta.callId !== callId) {
        await this.preserveCorruptMetadataBackup(metaPath, metaBytes)
        return { ok: true, found: false }
      }

      if (!includeAudio) {
        const audioStat = await stat(audioPath)
        if (!audioStat.isFile() || audioStat.size !== meta.byteLength) {
          return { ok: true, found: false }
        }
        return {
          ok: true,
          found: true,
          hasAudio: true,
          mimeType: meta.mimeType,
          durationMs: meta.durationMs,
          recordingScope: meta.recordingScope,
          spans: meta.spans,
        }
      }

      const audioBytes = await readFile(audioPath)
      if (audioBytes.byteLength !== meta.byteLength) {
        return { ok: true, found: false }
      }
      const entry: CachedLiveVoiceRecordingEntry = {
        sessionId: meta.sessionId,
        callId: meta.callId,
        mimeType: meta.mimeType,
        bytes: audioBytes,
        durationMs: meta.durationMs,
        recordingScope: meta.recordingScope,
        spans: meta.spans,
        createdAt: meta.createdAt,
      }
      this.persistentHotEntries.set(key, entry)
      return {
        ok: true,
        found: true,
        hasAudio: true,
        mimeType: entry.mimeType,
        audioBase64: entry.bytes.toString('base64'),
        durationMs: entry.durationMs,
        recordingScope: entry.recordingScope,
        spans: entry.spans,
      }
    } catch {
      return { ok: true, found: false }
    }
  }

  /** Memory-only recordings stay in memory. A disk recording uses the same ranged stream as media previews. */
  async preview(sessionId: string, callId: string): Promise<{ url: string } | { bytes: Uint8Array; mimeType: string } | null> {
    if (!normalizeSafeId(sessionId) || !normalizeSafeId(callId)) return null
    const key = memoryEntryKey(sessionId, callId)
    const memory = this.memoryEntries.get(key)
    if (memory) return { bytes: Uint8Array.from(memory.bytes), mimeType: memory.mimeType }
    const pending = this.persistentHotEntries.get(key)
    const base = this.resolveBaseDir()
    if (base) {
      const directory = path.join(base, sessionDirName(sessionId))
      const prefix = path.join(directory, callFilePrefix(callId))
      try {
        const meta = parsePersistedMetadata(JSON.parse(stripUtf8Bom(await readFile(prefix + '.meta.json', 'utf8'))))
        if (meta?.callId === callId && meta.sessionId === sessionId && (!pending || pending.createdAt === meta.createdAt)) {
          const absolutePath = prefix + '.audio.bin'
          const handle = await open(absolutePath, 'r')
          try {
            if ((await handle.stat()).size === meta.byteLength) {
              return { url: issueWorkbenchMediaPreviewUrl({ descriptor: handle.fd, absolutePath, mimeType: meta.mimeType }) }
            }
          } finally { await handle.close() }
        }
      } catch { /* The retained recording may still be available during or after a failed disk write. */ }
    }
    return pending ? { bytes: Uint8Array.from(pending.bytes), mimeType: pending.mimeType } : null
  }

  async delete(rawInput: unknown): Promise<boolean> {
    if (!isRecord(rawInput)) return false
    const input = rawInput as Partial<LiveVoiceRecordingDeleteRequestDto>
    const sessionId = normalizeSafeId(input.sessionId)
    if (!sessionId) return false
    const callId = input.callId !== undefined ? normalizeSafeId(input.callId) : undefined
    if (input.callId !== undefined && !callId) return false

    if (!callId) {
      await this.deleteSessions([sessionId])
      return true
    }

    const key = memoryEntryKey(sessionId, callId)
    this.memoryEntries.delete(key)
    this.persistentHotEntries.delete(key)
    const baseDir = this.resolveBaseDir()
    if (!baseDir) return true
    const sessionDir = path.join(baseDir, sessionDirName(sessionId))
    const prefix = callFilePrefix(callId)
    await Promise.all([
      rm(path.join(sessionDir, `${prefix}.audio.bin`), { force: true }).catch(() => {}),
      rm(path.join(sessionDir, `${prefix}.meta.json`), { force: true }).catch(() => {}),
    ])
    return true
  }

  async deleteSessions(sessionIds: readonly string[]): Promise<void> {
    const validIds = [...new Set(sessionIds.map(normalizeSafeId).filter((id): id is string => Boolean(id)))]
    if (validIds.length === 0) return
    const idSet = new Set(validIds)

    for (const key of [...this.memoryEntries.keys()]) {
      const sep = key.indexOf('\0')
      const ownerSessionId = sep >= 0 ? key.slice(0, sep) : ''
      if (idSet.has(ownerSessionId)) {
        this.memoryEntries.delete(key)
      }
    }
    for (const key of [...this.persistentHotEntries.keys()]) {
      const sep = key.indexOf('\0')
      const ownerSessionId = sep >= 0 ? key.slice(0, sep) : ''
      if (idSet.has(ownerSessionId)) {
        this.persistentHotEntries.delete(key)
      }
    }

    const baseDir = this.resolveBaseDir()
    if (!baseDir) return
    await Promise.all(
      validIds.map((sessionId) =>
        rm(path.join(baseDir, sessionDirName(sessionId)), { recursive: true, force: true }).catch(() => {}),
      ),
    )
  }

  resolveDirectory(): string | null {
    return this.resolveBaseDir()
  }

  async clearAll(): Promise<{ readonly deletedFiles: number; readonly freedBytes: number }> {
    this.memoryEntries.clear()
    this.persistentHotEntries.clear()

    const baseDir = this.resolveBaseDir()
    if (!baseDir) {
      return { deletedFiles: 0, freedBytes: 0 }
    }
    let rootStat
    try {
      rootStat = await lstat(baseDir)
    } catch {
      return { deletedFiles: 0, freedBytes: 0 }
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return { deletedFiles: 0, freedBytes: 0 }
    }

    let sessionDirs
    try {
      sessionDirs = await readdir(baseDir, { withFileTypes: true })
    } catch {
      return { deletedFiles: 0, freedBytes: 0 }
    }

    const sessionDirPattern = /^s-[a-f0-9]{64}$/iu
    const callFilePattern = /^c-[a-f0-9]{64}\.(?:audio\.bin|meta\.json)(?:\.[0-9a-f-]{36}\.tmp)?$/iu
    let deletedFiles = 0
    let freedBytes = 0

    for (const sessionEntry of sessionDirs) {
      if (sessionEntry.isSymbolicLink() || !sessionDirPattern.test(sessionEntry.name)) {
        continue
      }
      const sessionPath = path.join(baseDir, sessionEntry.name)
      let sessionStat
      try {
        sessionStat = await lstat(sessionPath)
      } catch {
        continue
      }
      if (!sessionStat.isDirectory() || sessionStat.isSymbolicLink()) {
        continue
      }
      let callEntries
      try {
        callEntries = await readdir(sessionPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const callEntry of callEntries) {
        if (callEntry.isSymbolicLink() || !callFilePattern.test(callEntry.name)) {
          continue
        }
        const filePath = path.join(sessionPath, callEntry.name)
        try {
          const fileStat = await lstat(filePath)
          if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
            continue
          }
          await rm(filePath, { force: true })
          deletedFiles += 1
          freedBytes += fileStat.size
        } catch {
          // Fault-isolated per file.
        }
      }
      await rmdir(sessionPath).catch(() => {})
    }

    return { deletedFiles, freedBytes }
  }
}

export function createLiveVoiceRecordingStore(
  options: LiveVoiceRecordingStoreOptions = {},
): LiveVoiceRecordingStore {
  return new LiveVoiceRecordingStore(options)
}

let defaultLiveVoiceRecordingStore: LiveVoiceRecordingStore | undefined

export function getDefaultLiveVoiceRecordingStore(): LiveVoiceRecordingStore {
  if (!defaultLiveVoiceRecordingStore) {
    defaultLiveVoiceRecordingStore = new LiveVoiceRecordingStore()
  }
  return defaultLiveVoiceRecordingStore
}

export function resetDefaultLiveVoiceRecordingStoreForTests(): void {
  defaultLiveVoiceRecordingStore = undefined
}
