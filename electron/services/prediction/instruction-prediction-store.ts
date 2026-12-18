// SPDX-License-Identifier: MPL-2.0
import type { HbsPredictionFeedbackRequest } from '@hongbaoshu/frontend-api/plugin'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { parseInstructionPredictionSignalInput, type PredictionOrigin, type InstructionPredictionFeedbackSignal } from '@shared/agents/instructionPrediction'
import type {
  InstructionPredictionProfileSnapshot,
  InstructionPredictionSignalInput,
} from '@shared/agents/instructionPrediction'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { renameHostPath } from '../host/rename-path'

export interface InstructionPredictionSignalRecord {
  readonly id: string
  readonly createdAt: string
  readonly sessionKey?: string
  readonly localOnly?: boolean
  readonly generation?: string
  readonly previousAssistantSummary?: string
  readonly userMessage: string
  readonly feedback?: InstructionPredictionFeedbackSignal
  readonly origins?: readonly PredictionOrigin[]
}

interface PersistedProfileDocument {
  readonly schemaVersion: 1
  readonly content: string
  readonly updatedAt: string | null
  readonly pendingSignalCount: number
  readonly countedSignalId?: string
  readonly pendingSignalIds?: readonly string[]
  readonly summarizedSignalCount?: number
  readonly discardedSignalCount?: number
  readonly capturedSinceSummary?: number
  /** Changed by any edit or summary, but not by independent appends. */
  readonly revision?: string
  readonly localOnly?: boolean
  /** Changed by forgetting. Earlier samples remain reviewable, not active. */
  readonly generation?: string
  readonly previous?: { content: string; localOnly: boolean }
}

interface PersistedSignalsDocument {
  readonly schemaVersion: 1
  readonly items: readonly InstructionPredictionSignalRecord[]
  /** Recover the count if the signal rename committed before the profile rename. */
  readonly pendingProfile?: {
    readonly previousCount: number
    readonly previousUpdatedAt: string | null
    readonly count: number
  }
}

const MAX_STORED_SIGNALS = 120
const SUMMARY_BATCH_SIZE = 60
const AUXILIARY_PLANNING_TOKENS = 10_000
const MAX_PROFILE_CHARS = 8_000

const extensionProfileWrites = new Map<string, Promise<void>>()
type StoredFeedback = HbsPredictionFeedbackRequest & { readonly localOnly?: boolean }

function scopedPhrasingProfile(feedback: readonly HbsPredictionFeedbackRequest[]) {
  const phrases = new Map<string, { mode: HbsPredictionFeedbackRequest['mode']; text: string; adoptions: number }>()
  const edits = new Map<string, { candidates: readonly string[]; adoptedText: string }>()
  // Match the Chat correction window. Unchanged suggestions are not independent samples.
  for (const item of feedback.filter(isCorrection).slice(-3)) {
    const key = JSON.stringify([item.mode, item.adoptedText])
    const phrase = phrases.get(key)
    if (phrase) phrase.adoptions += 1
    else phrases.set(key, { mode: item.mode, text: item.adoptedText, adoptions: 1 })
    if (item.wasEdited) edits.set(JSON.stringify([key, item.candidates]), { candidates: item.candidates, adoptedText: item.adoptedText })
  }
  return { phrasing: [...phrases.values()], corrections: [...edits.values()] }
}

export function isCorrection(item: HbsPredictionFeedbackRequest) {
  return item.wasEdited && !!item.adoptedText.trim() && !item.candidates.includes(item.adoptedText)
    && shouldCaptureStyleSignal({ userMessage: item.adoptedText })
}

/** The extension data lifecycle owns this file. Use the entire tuple as an opaque storage identity. */
export async function extensionPredictionProfile(root: string, installationId: string, scope: string,
  update?: HbsPredictionFeedbackRequest | 'reset', assertCurrent?: () => void, namespace?: string, localOnly = false) {
  const parts = namespace === undefined ? [installationId, scope] : [installationId, scope, namespace]
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const file = `data/${installationId}/prediction/${digest}.json`
  const key = path.join(root, file)
  const operation = (extensionProfileWrites.get(key) ?? Promise.resolve()).then(async () => {
    assertCurrent?.()
    const { readExtensionJson, writeExtensionJson, isMissingExtensionFile } = await import('../extensions/extension-files')
    let document: Record<string, unknown> = {}, feedback: StoredFeedback[] = []
    try {
      const saved = await readExtensionJson(root, file)
      if (!isPlainRecord(saved) || saved.version !== 1 || !Array.isArray(saved.feedback) || !saved.feedback.every(isExtensionFeedback)) throw new Error('Invalid stored plugin prediction profile.')
      document = saved
      feedback = saved.feedback
    } catch (error) { if (!isMissingExtensionFile(error)) throw error }
    if (update !== undefined) {
      if (update === 'reset') feedback = []
      else if (isCorrection(update)) feedback = [...feedback, { ...update, localOnly }].slice(-MAX_STORED_SIGNALS)
    }
    const styleProfile = scopedPhrasingProfile(feedback.filter(item => localOnly || !item.localOnly))
    if (update !== undefined) await writeExtensionJson(root, file, { ...document, version: 1, feedback, styleProfile }, assertCurrent)
    assertCurrent?.()
    return styleProfile
  })
  const tail = operation.then(() => {}, () => {})
  extensionProfileWrites.set(key, tail)
  try { return await operation } finally { if (extensionProfileWrites.get(key) === tail) extensionProfileWrites.delete(key) }
}

export function isExtensionFeedback(raw: unknown): raw is HbsPredictionFeedbackRequest {
  return isPlainRecord(raw) && typeof raw.profileScopeKey === 'string' && !!raw.profileScopeKey.trim()
    && (raw.mode === 'completion' || raw.mode === 'next_turn') && typeof raw.draftText === 'string'
    && Array.isArray(raw.candidates) && raw.candidates.every(item => typeof item === 'string')
    && typeof raw.adoptedText === 'string' && typeof raw.wasEdited === 'boolean'
}

let customStorageRoot: string | null = null
let storeTail: Promise<void> = Promise.resolve()

function digestKey(key: string) {
  return createHash('sha256').update(key).digest('hex')
}

export function predictionLearningScope(kind: 'global' | 'workspace' | 'session', workspacePath?: string | null, sessionId?: string | null): string {
  if (kind === 'global') return 'global'
  if (kind === 'workspace' && workspacePath?.trim()) {
    const root = path.resolve(workspacePath)
    return 'workspace:' + digestKey(process.platform === 'win32' ? root.toLowerCase() : root)
  }
  if (kind === 'session' && sessionId?.trim()) return 'session:' + digestKey(sessionId)
  throw new TypeError('该画像范围尚未绑定到工作区或会话。')
}

function correctionKey(sessionId?: string | null, workspacePath?: string | null) {
  if (!sessionId) return undefined
  return digestKey(JSON.stringify([sessionId, workspacePath ? predictionLearningScope('workspace', workspacePath) : null]))
}

/** Keep reads, appends, manual edits and summary commits ordered across async file operations. */
export function withPredictionStore<T>(work: (store: InstructionPredictionStore) => Promise<T>, scope = 'global'): Promise<T> {
  const base = resolveInstructionPredictionStorageRoot()
  const root = scope === 'global' ? base : path.join(base, digestKey(scope))
  const result = storeTail.then(() => work(new InstructionPredictionStore(root)))
  storeTail = result.then(() => {}, () => {})
  return result
}

export function installInstructionPredictionStorageRoot(rootPath: string | null): void {
  customStorageRoot = rootPath ? path.resolve(rootPath) : null
}

export function resolveInstructionPredictionStorageRoot(): string {
  return customStorageRoot ?? path.join(resolveAppStorageBaseDir(), 'instruction-prediction')
}

/** Shutdown stops accepting IPC before waiting on already admitted store operations. */
export async function flushInstructionPredictionStore(): Promise<void> {
  let tail: Promise<void>
  do {
    tail = storeTail
    await tail
  } while (tail !== storeTail)
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(dirPath)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('instruction_prediction_storage_root_invalid')
  }
}

async function preserveCorruptedFileIfNeeded(filePath: string): Promise<void> {
  try {
    const backupPath = `${filePath}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
    await fs.copyFile(filePath, backupPath)
  } catch {
    // Best-effort retention of unreadable data before explicit replacement.
  }
}

async function readJsonDocumentSafe(filePath: string): Promise<{ status: 'missing' } | { status: 'corrupt' } | { status: 'ok'; value: unknown }> {
  try {
    const stat = await fs.lstat(filePath, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { status: 'corrupt' }
    }
    const file = await fs.open(filePath, 'r')
    try {
      const opened = await file.stat({ bigint: true })
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return { status: 'corrupt' }
      return { status: 'ok', value: JSON.parse(await file.readFile('utf8')) as unknown }
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    console.warn('[InstructionPredictionStore] Unreadable JSON retained:', path.basename(filePath))
    return { status: 'corrupt' }
  }
}

async function writeJsonDocumentAtomically(filePath: string, payload: unknown, hadCorruptOriginal: boolean): Promise<void> {
  const dirPath = path.dirname(filePath)
  await ensurePrivateDirectory(dirPath)
  if (hadCorruptOriginal) {
    await preserveCorruptedFileIfNeeded(filePath)
  }
  const tempPath = path.join(dirPath, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  const serialized = `${JSON.stringify(payload, null, 2)}\n`
  try {
    await fs.writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await renameHostPath(tempPath, filePath)
  } catch (error) {
    try {
      await fs.rm(tempPath, { force: true })
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error
  }
}

function parseSignalRecord(raw: unknown): InstructionPredictionSignalRecord | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.createdAt !== 'string' || typeof raw.userMessage !== 'string') {
    return null
  }
  const userMessage = raw.userMessage.trim()
  if (!userMessage) return null
  const previousAssistantSummary = typeof raw.previousAssistantSummary === 'string' && raw.previousAssistantSummary.trim()
    ? raw.previousAssistantSummary.trim()
    : undefined
  let signal: InstructionPredictionSignalInput
  try { signal = parseInstructionPredictionSignalInput(raw) } catch { return null }
  const { feedback, origins } = signal
  return {
    id: raw.id,
    createdAt: raw.createdAt,
    sessionKey: typeof raw.sessionKey === 'string' ? raw.sessionKey : undefined,
    localOnly: raw.localOnly === true,
    generation: typeof raw.generation === 'string' ? raw.generation : undefined,
    ...(previousAssistantSummary ? { previousAssistantSummary } : {}),
    userMessage,
    ...(origins && { origins }),
    ...(feedback ? { feedback } : {}),
  }
}

async function loadProfileInternal(rootDir: string): Promise<{
  doc: PersistedProfileDocument
  corrupt: boolean
}> {
  const filePath = path.join(rootDir, 'profile.json')
  const read = await readJsonDocumentSafe(filePath)
  if (read.status !== 'ok' || !isPlainRecord(read.value) || (read.value.schemaVersion !== undefined && read.value.schemaVersion !== 1)) {
    return {
      doc: { schemaVersion: 1, content: '', updatedAt: null, pendingSignalCount: 0 },
      corrupt: read.status !== 'missing',
    }
  }
  const content = typeof read.value.content === 'string'
    ? read.value.content.replace(/\r\n/g, '\n').slice(0, MAX_PROFILE_CHARS)
    : ''
  const updatedAt = typeof read.value.updatedAt === 'string' && read.value.updatedAt.trim()
    ? read.value.updatedAt.trim()
    : null
  const pendingSignalCount = typeof read.value.pendingSignalCount === 'number' && Number.isFinite(read.value.pendingSignalCount)
    ? Math.max(0, Math.floor(read.value.pendingSignalCount))
    : 0
  return {
    doc: {
      schemaVersion: 1, content, updatedAt, pendingSignalCount,
      previous: isPlainRecord(read.value.previous) && typeof read.value.previous.content === 'string'
        && typeof read.value.previous.localOnly === 'boolean'
        ? { content: read.value.previous.content, localOnly: read.value.previous.localOnly } : undefined,
      countedSignalId: typeof read.value.countedSignalId === 'string' ? read.value.countedSignalId : undefined,
      pendingSignalIds: Array.isArray(read.value.pendingSignalIds) && read.value.pendingSignalIds.every(id => typeof id === 'string')
        ? read.value.pendingSignalIds : undefined,
      summarizedSignalCount: signalCount(read.value.summarizedSignalCount),
      discardedSignalCount: signalCount(read.value.discardedSignalCount),
      capturedSinceSummary: typeof read.value.capturedSinceSummary === 'number' ? signalCount(read.value.capturedSinceSummary) : undefined,
      generation: typeof read.value.generation === 'string' ? read.value.generation : undefined,
      revision: typeof read.value.revision === 'string' ? read.value.revision : undefined,
      localOnly: read.value.localOnly === true,
    },
    corrupt: false,
  }
}

async function loadSignalsInternal(rootDir: string): Promise<{
  items: InstructionPredictionSignalRecord[]
  pendingProfile?: PersistedSignalsDocument['pendingProfile']
  corrupt: boolean
}> {
  const filePath = path.join(rootDir, 'signals.json')
  const read = await readJsonDocumentSafe(filePath)
  if (read.status !== 'ok' || !isPlainRecord(read.value) || !Array.isArray(read.value.items)
    || (read.value.schemaVersion !== undefined && read.value.schemaVersion !== 1)) {
    return { items: [], corrupt: read.status !== 'missing' }
  }
  const items: InstructionPredictionSignalRecord[] = []
  for (const entry of read.value.items) {
    const parsed = parseSignalRecord(entry)
    if (parsed) items.push(parsed)
  }
  const pending = read.value.pendingProfile
  const pendingProfile = isPlainRecord(pending) && typeof pending.previousCount === 'number'
    && Number.isSafeInteger(pending.previousCount) && pending.previousCount >= 0
    && typeof pending.count === 'number' && Number.isSafeInteger(pending.count) && pending.count === pending.previousCount + 1
    && (pending.previousUpdatedAt === null || typeof pending.previousUpdatedAt === 'string')
    ? { previousCount: pending.previousCount, previousUpdatedAt: pending.previousUpdatedAt, count: pending.count }
    : undefined
  return { items: items.slice(-MAX_STORED_SIGNALS), corrupt: false, pendingProfile }
}

function signalCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

async function readStore(root: string) {
  const [profile, signals] = await Promise.all([loadProfileInternal(root), loadSignalsInternal(root)])
  const { doc } = profile
  const tailId = signals.items.at(-1)?.id
  const receipt = signals.pendingProfile
  const repairCount = !profile.corrupt && tailId !== undefined && tailId !== doc.countedSignalId
    && receipt !== undefined && receipt.previousUpdatedAt === doc.updatedAt && receipt.previousCount === doc.pendingSignalCount

  // v1 recorded only how many signals were pending. Missing records can never be
  // summarized. Keep their loss visible when migrating to explicit pending IDs.
  const expected = repairCount ? receipt.count : doc.pendingSignalCount
  const ids = doc.pendingSignalIds && new Set(doc.pendingSignalIds)
  if (repairCount) ids?.add(tailId)
  const queued = ids ? signals.items.filter(item => ids.has(item.id)) : signals.items.slice(Math.max(0, signals.items.length - expected))
  const pending = queued.filter(item => item.feedback?.outcome !== 'accepted_exact' && item.generation === doc.generation)
  const snapshot = {
    content: doc.content,
    canRestore: !!doc.previous?.content,
    updatedAt: doc.updatedAt,
    localOnly: doc.localOnly === true,
    pendingSignalCount: pending.length,
    totalSignalCount: signals.items.length,
    summarizedSignalCount: doc.summarizedSignalCount ?? 0,
    discardedSignalCount: (doc.discardedSignalCount ?? 0) + Math.max(0, expected - pending.length),
  }
  const capturedSinceSummary = doc.capturedSinceSummary === undefined ? pending.length : doc.capturedSinceSummary + Number(repairCount)
  return { profile, signals, snapshot, tailId, repairCount, pending, capturedSinceSummary }
}

type StoreState = Awaited<ReturnType<typeof readStore>>

async function saveProfile(root: string, state: StoreState, updates: Partial<PersistedProfileDocument> = {}) {
  const { profile, snapshot, tailId, pending } = state
  const ids = updates.pendingSignalIds ?? pending.map(item => item.id)
  const next: PersistedProfileDocument = {
    ...profile.doc,
    ...(updates.content !== undefined && { previous: updates.content && snapshot.content
      ? { content: snapshot.content, localOnly: snapshot.localOnly } : undefined }),
    countedSignalId: tailId,
    discardedSignalCount: snapshot.discardedSignalCount,
    capturedSinceSummary: state.capturedSinceSummary,
    summarizedSignalCount: snapshot.summarizedSignalCount,
    ...updates,
    pendingSignalCount: ids.length,
    pendingSignalIds: ids,
  }
  await writeJsonDocumentAtomically(path.join(root, 'profile.json'), next, profile.corrupt)
  return {
    content: next.content, updatedAt: next.updatedAt,
    canRestore: !!next.previous?.content,
    localOnly: next.localOnly === true,
    pendingSignalCount: next.pendingSignalCount, totalSignalCount: snapshot.totalSignalCount,
    summarizedSignalCount: next.summarizedSignalCount, discardedSignalCount: next.discardedSignalCount,
  }
}

async function forgetBackups(root: string, base: 'profile.json' | 'signals.json') {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith(base + '.corrupt-') || (entry.name.startsWith('.' + base + '.') && entry.name.endsWith('.tmp'))) {
      await fs.rm(path.join(root, entry.name), { force: true })
    }
  }
}

export function shouldCaptureStyleSignal(input: InstructionPredictionSignalInput): boolean {
  const text = input.userMessage.trim()
  if (!text || input.feedback?.outcome === 'accepted_exact') return false
  // A mixed utterance can include ASR mistakes even after the user edits a fragment.
  if (input.origins?.some(row => row.source === 'voice')) return false
  if (input.origins?.length && input.origins.every(row => row.source === 'paste' || row.source === 'prediction')) return false
  if (/^[/／]\S+$/u.test(text) && !input.feedback) return false
  // A long explanation is still useful. Exclude recognizable pasted payloads,
  // code fences and stack traces rather than classifying by length or line count.
  if (/\x60\x60\x60|^diff --git |^--- a\/|^Traceback \(most recent call last\)/mu.test(text)) return false
  if (/^[{[]/u.test(text)) {
    try { JSON.parse(text); return false } catch { /* Natural text can start with a bracket. */ }
  }
  const lines = text.split(/\r?\n/u).filter(line => line.trim())
  const material = lines.filter(line => /^\s*(?:\d{4}-\d\d-\d\d[T ]|\[?(?:ERROR|WARN|INFO|DEBUG|TRACE)\b|at \S+ .*:\d+:\d+|>|(?:import |export |async |def |function |class |const |let |var |return ).*[;{:]|[{}];?$)/u.test(line))
  return material.length * 2 < lines.length
}

function normalizeProfileContent(content: string): string {
  return content.replace(/\r\n/g, '\n').trim().slice(0, MAX_PROFILE_CHARS)
}

interface SummaryWatermark {
  readonly forceLocalOnly: boolean
  readonly revision?: string
  readonly ids: readonly string[]
  readonly capturedSinceSummary: number
  readonly rebuild?: boolean
}

class InstructionPredictionStore {
  constructor(private readonly root: string) {}

  async readPredictionProfileSnapshot(): Promise<InstructionPredictionProfileSnapshot> {
    return (await readStore(this.root)).snapshot
  }

  async savePredictionProfileContent(content: string, localOnly = false): Promise<InstructionPredictionProfileSnapshot> {
    const normalized = normalizeProfileContent(content)
    if (!normalized) return this.clearLearningData('profile')
    const state = await readStore(this.root)
    return saveProfile(this.root, state, {
      content: normalized, updatedAt: new Date().toISOString(), revision: randomUUID(),
      localOnly: localOnly || state.snapshot.localOnly,
    })
  }

  async restoreProfile() {
    const state = await readStore(this.root)
    const previous = state.profile.doc.previous
    if (!previous?.content) throw new Error('没有可恢复的画像。')
    return saveProfile(this.root, state, { ...previous, updatedAt: new Date().toISOString(), revision: randomUUID() })
  }

  async explainCorrection(id: string, reason: string, localOnly: boolean) {
    const state = await readStore(this.root)
    const entry = state.signals.items.find(row => row.id === id)
    if (!entry?.feedback || entry.generation !== state.profile.doc.generation || state.signals.corrupt || state.profile.corrupt) {
      throw new Error('这条反馈已失效。')
    }
    const items = state.signals.items.map(row => row.id === id ? {
      ...entry, localOnly: localOnly || !!entry.localOnly, feedback: { ...entry.feedback!, reason: reason || undefined },
    } : row)
    await writeJsonDocumentAtomically(path.join(this.root, 'signals.json'), { schemaVersion: 1, items }, false)
    const pendingSignalIds = [...new Set([...state.pending.map(item => item.id), id])]
    return saveProfile(this.root, state, { revision: randomUUID(), pendingSignalIds })
  }

  async clearLearningData(part: 'profile' | 'records' | 'all'): Promise<InstructionPredictionProfileSnapshot> {
    if (part !== 'profile' && part !== 'records' && part !== 'all') throw new TypeError('Invalid learning data selection')
    const state = await readStore(this.root)
    if (part !== 'profile') {
      await writeJsonDocumentAtomically(path.join(this.root, 'signals.json'), { schemaVersion: 1, items: [] }, false)
      await forgetBackups(this.root, 'signals.json')
    }
    const saved = await saveProfile(this.root, state, {
      revision: randomUUID(), generation: randomUUID(), pendingSignalIds: [], capturedSinceSummary: 0,
      ...(part !== 'records' ? { content: '', updatedAt: null, localOnly: false } : {}),
      ...(part === 'profile'
        ? { discardedSignalCount: state.snapshot.discardedSignalCount + state.pending.length }
        : { summarizedSignalCount: 0, discardedSignalCount: 0, countedSignalId: undefined }),
    })
    await forgetBackups(this.root, 'profile.json')
    return { ...saved, totalSignalCount: part === 'profile' ? state.snapshot.totalSignalCount : 0 }
  }

  async appendPredictionSignal(input: InstructionPredictionSignalInput, localOnly = false, workspacePath?: string | null): Promise<{
    recorded: boolean; profile: InstructionPredictionProfileSnapshot; capturedSinceSummary?: number
  }> {
    const state = await readStore(this.root)
    const { profile, signals, snapshot, repairCount, pending } = state
    if (repairCount) await saveProfile(this.root, state)
    if (!shouldCaptureStyleSignal(input) || signals.corrupt || profile.corrupt) return { recorded: false, profile: snapshot }

    const userMessage = input.userMessage.trim()
    const sessionKey = correctionKey(input.sessionId, workspacePath)
    const previous = signals.items.at(-1)
    if (previous && previous.userMessage === userMessage && previous.feedback?.outcome === input.feedback?.outcome
      && previous.feedback?.suggestedText === input.feedback?.suggestedText && previous.sessionKey === sessionKey
      && previous.generation === profile.doc.generation && !!previous.localOnly === localOnly) {
      return { recorded: repairCount, profile: snapshot, capturedSinceSummary: state.capturedSinceSummary }
    }
    const record: InstructionPredictionSignalRecord = {
      id: randomUUID(), createdAt: new Date().toISOString(), userMessage,
      sessionKey, generation: profile.doc.generation, localOnly,
      ...(input.origins && { origins: input.origins }),
      ...(input.previousAssistantSummary ? { previousAssistantSummary: input.previousAssistantSummary.slice(0, 240) } : {}),
      ...(input.feedback ? { feedback: input.feedback } : {}),
    }
    const items = [...signals.items, record].slice(-MAX_STORED_SIGNALS)
    const retained = new Set(items.map(item => item.id))
    const ids = [...pending.map(item => item.id).filter(id => retained.has(id)), record.id]
    const previousCount = repairCount ? snapshot.pendingSignalCount : profile.doc.pendingSignalCount
    const signalsDoc: PersistedSignalsDocument = {
      schemaVersion: 1, items,
      pendingProfile: { previousUpdatedAt: snapshot.updatedAt, previousCount, count: previousCount + 1 },
    }
    await writeJsonDocumentAtomically(path.join(this.root, 'signals.json'), signalsDoc, false)
    const saved = await saveProfile(this.root, state, {
      pendingSignalIds: ids, countedSignalId: record.id,
      capturedSinceSummary: state.capturedSinceSummary + 1,
      discardedSignalCount: snapshot.discardedSignalCount + pending.length + 1 - ids.length,
    })
    return { recorded: true, profile: { ...saved, totalSignalCount: items.length }, capturedSinceSummary: state.capturedSinceSummary + 1 }
  }

  async readSignalsForSummarization(details = false, rebuild = false) {
    const { snapshot, pending, profile, capturedSinceSummary, tailId, signals: stored } = await readStore(this.root)
    const signals: InstructionPredictionSignalRecord[] = []
    let estimated = 0
    const eligible = rebuild ? stored.items.filter(row => row.generation === profile.doc.generation && shouldCaptureStyleSignal(row)) : pending
    for (const item of eligible.slice(0, SUMMARY_BATCH_SIZE)) {
      estimated += estimateTextTokens(JSON.stringify(item))
      if (signals.length && estimated > AUXILIARY_PLANNING_TOKENS) break
      signals.push(item)
    }
    const watermarkSignalId: SummaryWatermark = {
      revision: profile.doc.revision, ids: signals.map(item => item.id), capturedSinceSummary,
      ...(rebuild && { rebuild: true }),
      forceLocalOnly: (!rebuild && snapshot.localOnly) || signals.some(item => item.localOnly),
    }
    // Link preview rows to the exact snapshot used by the summary, even for duplicate input text.
    const selected = new Set(watermarkSignalId.ids)
    const records = details ? stored.items.map(({ id, previousAssistantSummary, userMessage, feedback, origins, localOnly, generation }) => ({
      ...(feedback && generation === profile.doc.generation && { id }), inBatch: selected.has(id), previousAssistantSummary, userMessage,
      feedback, origins, ...(localOnly && { localOnly }),
    })) : undefined
    return { currentProfile: rebuild ? '' : snapshot.content, signals, watermarkSignalId, snapshot, tailId, records }
  }

  async readPredictionContext(limit: number, sessionId?: string | null, localOnly = false, workspacePath?: string | null) {
    const { profile, snapshot, signals: { items } } = await readStore(this.root)
    const pairs: { suggestedText: string; actualText: string }[] = []
    const sessionKey = correctionKey(sessionId, workspacePath)
    for (let index = items.length - 1; sessionKey && index >= 0 && pairs.length < limit; index -= 1) {
      const item = items[index]!
      if (item.sessionKey !== sessionKey || item.generation !== profile.doc.generation || (item.localOnly && !localOnly)) continue
      if (item.feedback?.outcome === 'accepted_edited' && item.feedback.suggestedText && item.feedback.suggestedText !== item.userMessage) {
        pairs.push({ suggestedText: item.feedback.suggestedText, actualText: item.userMessage })
      }
    }
    return { profile: snapshot, recentEdits: pairs.reverse() }
  }

  async commitSummarizedPredictionProfile(content: string, batch: SummaryWatermark): Promise<InstructionPredictionProfileSnapshot> {
    const state = await readStore(this.root)
    if (state.profile.corrupt || state.signals.corrupt || batch.revision !== state.profile.doc.revision) {
      throw new Error('画像或学习记录已更改，本次结果已放弃。')
    }
    const covered = new Set(batch.ids)
    const eligible = batch.rebuild ? state.signals.items.filter(row => row.generation === state.profile.doc.generation && shouldCaptureStyleSignal(row)) : state.pending
    const remaining = eligible.map(item => item.id).filter(id => !covered.has(id))
    // A concurrent append may already have evicted a covered entry. Reclassify it
    // only after success. Failed batches never consume a later entry.
    const evicted = batch.rebuild ? 0 : covered.size - (state.pending.length - remaining.length)
    return saveProfile(this.root, state, {
      content: normalizeProfileContent(content), updatedAt: new Date().toISOString(),
      revision: randomUUID(), pendingSignalIds: remaining,
      capturedSinceSummary: Math.max(0, state.capturedSinceSummary - batch.capturedSinceSummary),
      localOnly: batch.forceLocalOnly,
      summarizedSignalCount: state.snapshot.summarizedSignalCount + covered.size,
      discardedSignalCount: Math.max(0, state.snapshot.discardedSignalCount - evicted),
    })
  }
}
