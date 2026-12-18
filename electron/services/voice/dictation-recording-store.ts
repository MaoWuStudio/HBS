// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  isVoiceProviderId,
  MAX_RECENT_DICTATION_RECORDINGS,
  type DictationRecordingDeleteRequestDto,
  type DictationRecordingDeleteResultDto,
  type DictationRecordingItemDto,
  type DictationRecordingListResultDto,
  type DictationRecordingLoadRequestDto,
  type DictationRecordingLoadResultDto,
  type DictationRecordingRetranscribeRequestDto,
  type DictationRecordingRetranscribeResultDto,
  type DictationRecordingSaveRequestDto,
  type DictationRecordingSaveResultDto,
  type DictationRecordingStatus,
  type VoiceTranscribeRequestDto,
  type VoiceTranscribeResultDto,
} from '@shared/contracts/voiceRouting'
import { loadConfig } from '../config/config-store'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { transcribeSpeech } from './runtime-voice-service'
import { dictationLocation } from './dictation-terms'

interface PersistedDictationIndexDocument {
  readonly schemaVersion: 1
  readonly items: readonly DictationRecordingItemDto[]
}

export interface DictationRecordingStoreOptions {
  readonly resolveBaseDir?: (() => string | null) | undefined
  readonly isBufferEnabled?: (() => boolean) | undefined
  readonly maxEntries?: number | undefined
  readonly now?: (() => number) | undefined
  readonly transcribe?: ((request: VoiceTranscribeRequestDto) => Promise<VoiceTranscribeResultDto>) | undefined
}

const MAX_IDENTIFIER_LENGTH = 128
const MAX_AUDIO_MIME_LENGTH = 128
const MAX_ERROR_LENGTH = 1_000

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeSafeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_IDENTIFIER_LENGTH || /[\0/\\]/u.test(trimmed)) {
    return null
  }
  return trimmed
}

function normalizeAudioMimeType(value: unknown): string {
  if (typeof value !== 'string') return 'audio/wav'
  const trimmed = value.trim().toLowerCase()
  if (!trimmed || trimmed.length > MAX_AUDIO_MIME_LENGTH || !trimmed.startsWith('audio/')) {
    return 'audio/wav'
  }
  return trimmed
}

function normalizeStatus(value: unknown): DictationRecordingStatus {
  if (value === 'transcribed' || value === 'failed' || value === 'saved') {
    return value
  }
  return 'saved'
}

function audioFileNameForId(id: string): string {
  const digest = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 32)
  return `d-${digest}.audio.bin`
}

function resolveDefaultDictationDirectory(): string | null {
  try {
    return path.join(resolveAppStorageBaseDir(), '.cache', 'dictation-recordings')
  } catch {
    return null
  }
}

function resolveConfiguredBufferEnabled(): boolean {
  try {
    return loadConfig().voiceSettings?.speechToText?.dictationBufferEnabled !== false
  } catch {
    return false
  }
}

function recordingAuthority(sessionId?: string | null, workspacePath?: string | null) {
  const location = dictationLocation(sessionId, workspacePath)
  if (!location.allowed) return null
  return { workspacePath: location.workspacePath, digest: createHash('sha256').update(location.binding).digest('hex') }
}

function stillOwned(item: DictationRecordingItemDto) {
  const authority = recordingAuthority(item.sessionId, item.workspacePath)
  return authority && (item.scopeDigest === undefined || authority.digest === item.scopeDigest)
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

function parsePersistedItem(raw: unknown): DictationRecordingItemDto | null {
  if (!isRecord(raw)) return null
  const id = normalizeSafeId(raw.id)
  if (!id) return null
  if (
    typeof raw.byteLength !== 'number'
    || !Number.isSafeInteger(raw.byteLength)
    || raw.byteLength <= 0
  ) {
    return null
  }
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
    ? Math.floor(raw.createdAt)
    : 0
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? Math.round(raw.durationMs)
    : 0
  const mimeType = normalizeAudioMimeType(raw.mimeType)
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim()
    ? raw.sessionId.trim()
    : undefined
  const transcript = typeof raw.transcript === 'string' && raw.transcript.trim()
    ? raw.transcript.trim()
    : undefined
  const error = typeof raw.error === 'string' && raw.error.trim()
    ? raw.error.trim().slice(0, MAX_ERROR_LENGTH)
    : undefined
  const provider = isVoiceProviderId(raw.provider) ? raw.provider : undefined
  const model = typeof raw.model === 'string' && raw.model.trim()
    ? raw.model.trim().slice(0, 128)
    : undefined
  return {
    id,
    ...(typeof raw.scopeDigest === 'string' && { scopeDigest: raw.scopeDigest }),
    ...(typeof raw.revision === 'string' && { revision: raw.revision }),
    ...(typeof raw.workspacePath === 'string' && { workspacePath: raw.workspacePath }),
    createdAt,
    durationMs,
    byteLength: raw.byteLength,
    mimeType,
    ...(sessionId ? { sessionId } : {}),
    status: normalizeStatus(raw.status),
    ...(transcript ? { transcript } : {}),
    ...(error ? { error } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  }
}

export class DictationRecordingStore {
  private readonly resolveBaseDir: () => string | null
  private readonly isBufferEnabled: () => boolean
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly transcribe: (request: VoiceTranscribeRequestDto) => Promise<VoiceTranscribeResultDto>
  private readonly backedUpCorruptSignatures = new Map<string, string>()
  private mutationChain: Promise<void> = Promise.resolve()

  constructor(options: DictationRecordingStoreOptions = {}) {
    this.resolveBaseDir = options.resolveBaseDir ?? resolveDefaultDictationDirectory
    this.isBufferEnabled = options.isBufferEnabled ?? resolveConfiguredBufferEnabled
    this.maxEntries = options.maxEntries && options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : MAX_RECENT_DICTATION_RECORDINGS
    this.now = options.now ?? (() => Date.now())
    this.transcribe = options.transcribe ?? ((request) => transcribeSpeech(request, { dictationPurpose: 'retranscribe' }))
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.mutationChain.then(task, task)
    this.mutationChain = next.then(() => {}, () => {})
    return next
  }

  private async preserveCorruptIndexBackup(indexPath: string, preloadedBytes?: Buffer): Promise<boolean> {
    try {
      const resolved = path.resolve(indexPath)
      const stat = await lstat(resolved)
      if (!stat.isFile() || stat.isSymbolicLink()) return false
      const rawBytes = preloadedBytes ?? await readFile(resolved)
      const signature = `${stat.size}:${stat.mtimeMs}:${rawBytes.subarray(0, 64).toString('hex')}`
      if (this.backedUpCorruptSignatures.get(resolved) === signature) {
        return true
      }
      const timestamp = this.now()
      const baseCandidate = `${resolved}.corrupt.${timestamp}.json`
      let backupPath = baseCandidate
      try {
        await lstat(baseCandidate)
        backupPath = `${resolved}.corrupt.${timestamp}-${randomUUID().slice(0, 8)}.json`
      } catch {
        // Primary candidate does not exist yet.
      }
      await writeAtomicFile(backupPath, rawBytes)
      this.backedUpCorruptSignatures.set(resolved, signature)
      return true
    } catch {
      return false
    }
  }

  private async readIndexItems(
    baseDir: string,
    options?: { readonly forMutation?: boolean },
  ): Promise<DictationRecordingItemDto[]> {
    const indexPath = path.join(baseDir, 'index.json')
    let rawBytes: Buffer
    try {
      rawBytes = await readFile(indexPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return []
      }
      const backedUp = await this.preserveCorruptIndexBackup(indexPath)
      if (options?.forMutation && !backedUp) {
        throw error
      }
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(stripUtf8Bom(rawBytes.toString('utf8')))
    } catch {
      await this.preserveCorruptIndexBackup(indexPath, rawBytes)
      return []
    }
    const isValidIndex = isRecord(parsed) && parsed.schemaVersion === 1 && Array.isArray(parsed.items)
    if (!isValidIndex) {
      await this.preserveCorruptIndexBackup(indexPath, rawBytes)
    }
    const list = isRecord(parsed) && Array.isArray(parsed.items)
      ? parsed.items
      : []
    const items: DictationRecordingItemDto[] = []
    const seen = new Set<string>()
    for (const entry of list) {
      const normalized = parsePersistedItem(entry)
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      items.push(normalized)
    }
    return items
  }

  private async writeIndexItems(baseDir: string, items: readonly DictationRecordingItemDto[]): Promise<void> {
    const doc: PersistedDictationIndexDocument = {
      schemaVersion: 1,
      items,
    }
    await mkdir(baseDir, { recursive: true, mode: 0o700 })
    await writeAtomicFile(path.join(baseDir, 'index.json'), JSON.stringify(doc, null, 2))
  }

  async list(): Promise<DictationRecordingListResultDto> {
    const baseDir = this.resolveBaseDir()
    if (!baseDir) {
      return { ok: true, items: [], totalBytes: 0 }
    }
    const stored = await this.readIndexItems(baseDir)
    const items = stored.filter(stillOwned)
    const totalBytes = items.reduce((sum, item) => sum + item.byteLength, 0)
    return {
      ok: true,
      items,
      totalBytes,
      ...(stored.length !== items.length && { unavailableCount: stored.length - items.length }),
    }
  }

  async save(rawInput: unknown): Promise<DictationRecordingSaveResultDto> {
    return this.saveIfCurrent(rawInput)
  }

  private async saveIfCurrent(rawInput: unknown, expected?: DictationRecordingItemDto): Promise<DictationRecordingSaveResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, error: 'Invalid dictation recording payload.' }
    }
    const input = rawInput as Partial<DictationRecordingSaveRequestDto>
    return this.enqueue(async () => {
      const baseDir = this.resolveBaseDir()
      if (!baseDir) {
        return { ok: false, error: 'Storage directory is unavailable.' }
      }
      await mkdir(baseDir, { recursive: true, mode: 0o700 })
      let existingItems: DictationRecordingItemDto[]
      try {
        existingItems = await this.readIndexItems(baseDir, { forMutation: true })
      } catch {
        return { ok: false, error: 'Dictation recording index is unavailable.' }
      }
      const requestedId = input.id !== undefined ? normalizeSafeId(input.id) : null
      if (input.id !== undefined && !requestedId) {
        return { ok: false, error: 'Invalid dictation recording id.' }
      }

      const existingIdx = requestedId ? existingItems.findIndex((entry) => entry.id === requestedId) : -1
      const existing = existingIdx >= 0 ? existingItems[existingIdx] : undefined
      if (expected && (!existing || expected.revision !== existing.revision || !stillOwned(existing))) {
        return { ok: false, error: '录音已被删除或更新。' }
      }
      if (!this.isBufferEnabled() || input.privateInput) {
        return { ok: false, error: 'Dictation local buffer is disabled.' }
      }
      const sessionId = input.sessionId ?? existing?.sessionId
      const scope = recordingAuthority(sessionId, input.workspacePath ?? existing?.workspacePath)
      if (!scope || existing && (existing.sessionId !== sessionId || !stillOwned(existing)
        || existing.scopeDigest !== undefined && scope.digest !== existing.scopeDigest)) {
        return { ok: false, error: '当前会话不允许保存这段录音。' }
      }

      let byteLength = existing?.byteLength ?? 0
      const id = requestedId ?? `dict-${randomUUID()}`

      if (typeof input.audioBase64 === 'string' && input.audioBase64.trim()) {
        if (existing) return { ok: false, error: '已有录音不可覆盖。' }
        const cleaned = input.audioBase64.trim().replace(/^data:[^;]+;base64,/iu, '')
        let audioBytes: Buffer
        try {
          audioBytes = Buffer.from(cleaned, 'base64')
        } catch {
          return { ok: false, error: 'Invalid base64 audio data.' }
        }
        if (audioBytes.length === 0) {
          return { ok: false, error: 'Dictation audio size is out of bounds.' }
        }
        await writeAtomicFile(path.join(baseDir, audioFileNameForId(id)), audioBytes)
        byteLength = audioBytes.length
      } else if (!existing) {
        return { ok: false, error: 'Missing audio data for new dictation recording.' }
      }

      const transcript = typeof input.transcript === 'string'
        ? input.transcript.trim()
        : existing?.transcript
      const errorText = typeof input.error === 'string'
        ? input.error.trim().slice(0, MAX_ERROR_LENGTH)
        : input.status === 'transcribed'
          ? undefined
          : existing?.error
      const provider = isVoiceProviderId(input.provider) ? input.provider : existing?.provider
      const model = typeof input.model === 'string' && input.model.trim()
        ? input.model.trim().slice(0, 128)
        : existing?.model
      const status = input.status !== undefined
        ? normalizeStatus(input.status)
        : transcript
          ? 'transcribed'
          : errorText
            ? 'failed'
            : existing?.status ?? 'saved'

      const updatedItem: DictationRecordingItemDto = {
        id,
        revision: randomUUID(),
        scopeDigest: scope.digest,
        ...(scope.workspacePath && { workspacePath: scope.workspacePath }),
        createdAt: existing?.createdAt ?? this.now(),
        durationMs: typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
          ? Math.round(input.durationMs)
          : existing?.durationMs ?? 0,
        byteLength,
        mimeType: input.mimeType !== undefined ? normalizeAudioMimeType(input.mimeType) : existing?.mimeType ?? 'audio/wav',
        ...(sessionId ? { sessionId } : {}),
        status,
        ...(transcript ? { transcript } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      }

      const remaining = existingItems.filter((entry) => entry.id !== id)
      const nextAll = existing ? [...existingItems.map((entry) => (entry.id === id ? updatedItem : entry))] : [updatedItem, ...remaining]
      nextAll.sort((a, b) => b.createdAt - a.createdAt)

      const kept = nextAll.slice(0, this.maxEntries)
      const evicted = nextAll.slice(this.maxEntries)
      try {
        if (!this.isBufferEnabled() || !stillOwned(updatedItem) || this.resolveBaseDir() !== baseDir) {
          throw new Error('dictation_cache_revoked')
        }
        await this.writeIndexItems(baseDir, kept)
      } catch {
        if (!existing) await rm(path.join(baseDir, audioFileNameForId(id)), { force: true }).catch(() => {})
        return { ok: false, error: '录音权限已变更或写入失败。' }
      }
      if (evicted.length > 0) {
        await Promise.all(
          evicted.map((entry) => rm(path.join(baseDir, audioFileNameForId(entry.id)), { force: true }).catch(() => {})),
        )
      }
      return { ok: true, item: updatedItem }
    })
  }

  async load(rawInput: unknown): Promise<DictationRecordingLoadResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, found: false, error: 'Invalid load request.' }
    }
    const input = rawInput as Partial<DictationRecordingLoadRequestDto>
    const id = normalizeSafeId(input.id)
    if (!id) {
      return { ok: false, found: false, error: 'Invalid dictation recording id.' }
    }
    const baseDir = this.resolveBaseDir()
    if (!baseDir) {
      return { ok: true, found: false }
    }
    const items = await this.readIndexItems(baseDir)
    const item = items.find((entry) => entry.id === id)
    if (!item || !stillOwned(item)) {
      return { ok: true, found: false }
    }
    try {
      const bytes = await readFile(path.join(baseDir, audioFileNameForId(id)))
      if (bytes.length === 0 || !stillOwned(item) || this.resolveBaseDir() !== baseDir) {
        return { ok: true, found: false }
      }
      return {
        ok: true,
        found: true,
        item,
        audioBase64: bytes.toString('base64'),
        mimeType: item.mimeType,
      }
    } catch {
      return { ok: true, found: false }
    }
  }

  async retranscribe(rawInput: unknown): Promise<DictationRecordingRetranscribeResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, text: '', error: 'Invalid retranscription request.' }
    }
    const input = rawInput as Partial<DictationRecordingRetranscribeRequestDto>
    const id = normalizeSafeId(input.id)
    if (!id) {
      return { ok: false, text: '', error: 'Invalid dictation recording id.' }
    }
    const baseDir = this.resolveBaseDir()
    const loaded = await this.enqueue(() => this.load({ id }))
    if (!loaded.ok || !loaded.found || !loaded.audioBase64 || !loaded.item) {
      return { ok: false, text: '', error: '本地录音文件已不存在或已被清理。' }
    }
    const { sessionId, workspacePath } = loaded.item
    if (input.sessionId !== undefined && input.sessionId !== (sessionId ?? null)) {
      return { ok: false, text: '', error: '录音归属不匹配。' }
    }
    const persist = this.isBufferEnabled()
    const transcribed = await this.transcribe({
      audioBase64: loaded.audioBase64,
      mimeType: loaded.item.mimeType,
      fileName: 'dictation.wav',
      workspacePath: workspacePath ?? null,
      ...(sessionId ? { sessionId } : {}),
    })
    const original = loaded.item
    if (!baseDir || this.resolveBaseDir() !== baseDir || !stillOwned(original)) {
      return { ok: false, text: '', error: '录音归属已变更。' }
    }
    const recognized = transcribed.ok ? transcribed.text.trim() : ''
    const temporary = !persist || !this.isBufferEnabled()
    const saved: DictationRecordingSaveResultDto = temporary ? await this.enqueue(async () => {
      const current = (await this.readIndexItems(baseDir)).find(item => item.id === id)
      return { ok: !!current && current.revision === original.revision && !!stillOwned(current) }
    }) : await this.saveIfCurrent({
      id,
      status: !transcribed.ok ? 'failed' : recognized ? 'transcribed' : 'saved',
      ...(transcribed.ok ? { transcript: recognized, error: '' } : { error: transcribed.error ?? '语音识别失败。' }),
      ...(transcribed.provider ? { provider: transcribed.provider } : {}),
      ...(transcribed.model ? { model: transcribed.model } : {}),
    }, original)
    if (!saved.ok) return { ok: false, text: '', error: saved.error ?? '录音已被删除或更新。' }
    return {
      ok: transcribed.ok,
      ...(!transcribed.ok && { error: transcribed.error ?? '语音识别失败。' }),
      ...(temporary && { temporary: true }),
      text: recognized,
      ...(saved.item ? { item: saved.item } : {}),
      ...(transcribed.provider ? { provider: transcribed.provider } : {}),
      ...(transcribed.channelId ? { channelId: transcribed.channelId } : {}),
      ...(transcribed.model ? { model: transcribed.model } : {}),
    }
  }

  async delete(rawInput: unknown): Promise<DictationRecordingDeleteResultDto> {
    if (!isRecord(rawInput)) {
      return { ok: false, deletedCount: 0, error: 'Invalid delete request.' }
    }
    const input = rawInput as Partial<DictationRecordingDeleteRequestDto>
    return this.enqueue(async () => {
      const baseDir = this.resolveBaseDir()
      if (!baseDir) {
        return { ok: true, deletedCount: 0 }
      }
      let existing: DictationRecordingItemDto[]
      try {
        existing = await this.readIndexItems(baseDir, input.all === true ? undefined : { forMutation: true })
      } catch {
        return { ok: false, deletedCount: 0, error: 'Dictation recording index is unavailable.' }
      }
      if (input.all === true) {
        await this.writeIndexItems(baseDir, [])
        await Promise.all(
          existing.map((entry) => rm(path.join(baseDir, audioFileNameForId(entry.id)), { force: true }).catch(() => {})),
        )
        return { ok: true, deletedCount: existing.length }
      }
      const id = normalizeSafeId(input.id)
      if (!id) {
        return { ok: false, deletedCount: 0, error: 'Invalid dictation recording id.' }
      }
      const remaining = existing.filter((entry) => entry.id !== id)
      const deletedCount = existing.length - remaining.length
      if (deletedCount > 0) {
        await this.writeIndexItems(baseDir, remaining)
      }
      await rm(path.join(baseDir, audioFileNameForId(id)), { force: true }).catch(() => {})
      return { ok: true, deletedCount }
    })
  }

  resolveDirectory(): string | null {
    return this.resolveBaseDir()
  }

  async clearAll(): Promise<{ readonly deletedFiles: number; readonly freedBytes: number }> {
    return this.enqueue(async () => {
      const baseDir = this.resolveBaseDir()
      if (!baseDir) {
        return { deletedFiles: 0, freedBytes: 0 }
      }
      let dirStat
      try {
        dirStat = await lstat(baseDir)
      } catch {
        return { deletedFiles: 0, freedBytes: 0 }
      }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        return { deletedFiles: 0, freedBytes: 0 }
      }

      let entries
      try {
        entries = await readdir(baseDir, { withFileTypes: true })
      } catch {
        return { deletedFiles: 0, freedBytes: 0 }
      }

      const ownedAudioPattern = /^d-[a-f0-9]{32}\.audio\.bin(?:\.[0-9a-f-]{36}\.tmp)?$/iu
      const ownedIndexPattern = /^index\.json(?:\.[0-9a-f-]{36}\.tmp)?$/iu
      let deletedFiles = 0
      let freedBytes = 0

      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue
        }
        if (!ownedAudioPattern.test(entry.name) && !ownedIndexPattern.test(entry.name)) {
          continue
        }
        const targetPath = path.join(baseDir, entry.name)
        try {
          const fileStat = await lstat(targetPath)
          if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
            continue
          }
          await rm(targetPath, { force: true })
          deletedFiles += 1
          freedBytes += fileStat.size
        } catch {
          // Fault-isolated per file.
        }
      }

      return { deletedFiles, freedBytes }
    })
  }
}

export function createDictationRecordingStore(
  options: DictationRecordingStoreOptions = {},
): DictationRecordingStore {
  return new DictationRecordingStore(options)
}

let defaultDictationRecordingStore: DictationRecordingStore | undefined

export function getDefaultDictationRecordingStore(): DictationRecordingStore {
  if (!defaultDictationRecordingStore) {
    defaultDictationRecordingStore = new DictationRecordingStore()
  }
  return defaultDictationRecordingStore
}

export function resetDefaultDictationRecordingStoreForTests(): void {
  defaultDictationRecordingStore = undefined
}
