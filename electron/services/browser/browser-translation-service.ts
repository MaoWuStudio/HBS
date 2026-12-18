// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { availableParallelism } from 'node:os'
import type { HbsBrowserTextSnapshot, HbsBrowserTranslationBackend, HbsBrowserTranslationDelta, HbsBrowserTranslationEngine, HbsBrowserTranslationRecord, HbsBrowserTranslationSettings, HbsBrowserTranslationState } from '@hongbaoshu/frontend-api/plugin'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

interface Document extends Omit<HbsBrowserTranslationState, 'records'> {
  records: HbsBrowserTranslationRecord[]
  settingsIssue?: string
  unavailableSettings: ReadonlySet<TranslationSetting>
  stored: Readonly<Record<string, unknown>>
  unreadableRecords: unknown[]
}
export interface BrowserTranslationModel {
  provider: string; model: string; skillId?: string; skillText?: string
  preload?(): Promise<void>
  complete(input: { paragraphs: { id: string; text: string; block?: string }[]; language: string; instructions: string; reference?: { language: string; paragraphs: { source: string; text: string }[] }; signal: AbortSignal; onBackend?: (backend: HbsBrowserTranslationBackend) => void; onUsage: (inputTokens: number, outputTokens: number) => void }): Promise<{ id: string; text: string }[]>
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const defaultSettings = (): HbsBrowserTranslationSettings => ({ engine: 'local-nmt', displayMode: 'replace', hoverShowOriginal: false, language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [], autoTranslateNonSystemLanguage: false, autoApplyCached: true })
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('browser_translation_data_invalid'); return value as Record<string, unknown> }
const modelSettings = ['provider', 'model', 'skillId'] as const
type TranslationSetting = keyof HbsBrowserTranslationSettings
function isTranslationOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try { const url = new URL(value); return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value }
  catch { return false }
}

function readSettings(value: unknown): HbsBrowserTranslationSettings {
  const input = record(value)
  if (input.engine !== undefined && input.engine !== 'local-nmt' && input.engine !== 'ai-model') throw new Error('browser_translation_settings_invalid')
  if (input.displayMode !== undefined && input.displayMode !== 'replace' && input.displayMode !== 'bilingual' || input.hoverShowOriginal !== undefined && typeof input.hoverShowOriginal !== 'boolean') throw new Error('browser_translation_settings_invalid')
  for (const name of ['language', 'instructions']) if (typeof input[name] !== 'string') throw new Error('browser_translation_settings_invalid')
  for (const name of modelSettings) if (input[name] !== undefined && typeof input[name] !== 'string') throw new Error('browser_translation_settings_invalid')
  if (input.autoApplyCached !== undefined && typeof input.autoApplyCached !== 'boolean') throw new Error('browser_translation_settings_invalid')
  if (input.autoTranslateNonSystemLanguage !== undefined && typeof input.autoTranslateNonSystemLanguage !== 'boolean') throw new Error('browser_translation_settings_invalid')
  for (const name of ['automaticOrigins', 'automaticLanguages']) if (!Array.isArray(input[name]) || !(input[name] as unknown[]).every(item => typeof item === 'string')) throw new Error('browser_translation_settings_invalid')
  if (!String(input.language).trim()) throw new Error('browser_translation_language_required')
  if (!(input.automaticOrigins as string[]).every(isTranslationOrigin)) throw new Error('browser_translation_origin_invalid')
  const inferredEngine: HbsBrowserTranslationEngine = input.engine === 'local-nmt' || input.engine === 'ai-model'
    ? input.engine
    : typeof input.provider === 'string' && input.provider.trim()
      ? 'ai-model'
      : 'local-nmt'
  return {
    ...(input as unknown as HbsBrowserTranslationSettings),
    engine: inferredEngine,
    displayMode: input.displayMode === 'bilingual' ? 'bilingual' : 'replace',
    hoverShowOriginal: input.hoverShowOriginal === true,
    autoTranslateNonSystemLanguage: input.autoTranslateNonSystemLanguage === true,
    autoApplyCached: input.autoApplyCached !== false,
  }
}

function projectStoredSettings(value: unknown) {
  const settings = defaultSettings()
  const unavailableSettings = new Set<TranslationSetting>()
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  if (typeof raw?.language === 'string' && raw.language.trim()) settings.language = raw.language
  else unavailableSettings.add('language')
  if (typeof raw?.instructions === 'string') settings.instructions = raw.instructions
  else unavailableSettings.add('instructions')
  for (const key of modelSettings) {
    const field = raw?.[key]
    if (typeof field === 'string') settings[key] = field
    else if (!raw || field !== undefined) unavailableSettings.add(key)
  }
  if (raw?.displayMode === 'replace' || raw?.displayMode === 'bilingual') settings.displayMode = raw.displayMode
  else if (raw?.displayMode !== undefined) unavailableSettings.add('displayMode')
  if (typeof raw?.hoverShowOriginal === 'boolean') settings.hoverShowOriginal = raw.hoverShowOriginal
  else if (raw?.hoverShowOriginal !== undefined) unavailableSettings.add('hoverShowOriginal')
  if (raw?.engine === 'local-nmt' || raw?.engine === 'ai-model') settings.engine = raw.engine
  else if (raw?.engine !== undefined) unavailableSettings.add('engine')
  else if (raw?.provider !== undefined) settings.engine = 'ai-model'
  else settings.engine = 'local-nmt'
  if (typeof raw?.autoApplyCached === 'boolean') settings.autoApplyCached = raw.autoApplyCached
  else if (raw?.autoApplyCached !== undefined) unavailableSettings.add('autoApplyCached')
  if (typeof raw?.autoTranslateNonSystemLanguage === 'boolean') settings.autoTranslateNonSystemLanguage = raw.autoTranslateNonSystemLanguage
  else if (raw?.autoTranslateNonSystemLanguage !== undefined) unavailableSettings.add('autoTranslateNonSystemLanguage')
  if (Array.isArray(raw?.automaticOrigins)) settings.automaticOrigins = raw.automaticOrigins.filter(isTranslationOrigin)
  if (!Array.isArray(raw?.automaticOrigins) || settings.automaticOrigins.length !== raw.automaticOrigins.length) unavailableSettings.add('automaticOrigins')
  if (Array.isArray(raw?.automaticLanguages)) settings.automaticLanguages = raw.automaticLanguages.filter((item): item is string => typeof item === 'string')
  if (!Array.isArray(raw?.automaticLanguages) || settings.automaticLanguages.length !== raw.automaticLanguages.length) unavailableSettings.add('automaticLanguages')
  const settingsIssue = unavailableSettings.size ? `部分翻译设置无法读取，原始设置已保留（${[...unavailableSettings].join(', ')}）。` : undefined
  return { settings, unavailableSettings, settingsIssue }
}

function readTranslationRecord(value: unknown): HbsBrowserTranslationRecord {
  const row = record(value)
  if (!['id', 'url', 'sourceVersion', 'language', 'instructions', 'createdAt', 'title'].every(key => typeof row[key] === 'string')
    || !Array.isArray(row.paragraphs) || !['running', 'completed', 'cancelled', 'failed', 'interrupted'].includes(String(row.status))) throw new Error('browser_translation_data_invalid')
  if (row.engine !== undefined && row.engine !== 'local-nmt' && row.engine !== 'ai-model') throw new Error('browser_translation_data_invalid')
  for (const value of row.paragraphs) {
    const paragraph = record(value)
    if (!['id', 'source', 'sourceHash', 'text'].every(key => typeof paragraph[key] === 'string')) throw new Error('browser_translation_data_invalid')
  }
  const inferredRecordEngine: HbsBrowserTranslationEngine = row.engine === 'local-nmt' || row.engine === 'ai-model'
    ? row.engine
    : row.provider === 'local-nmt'
      ? 'local-nmt'
      : 'ai-model'
  return { ...(row as unknown as HbsBrowserTranslationRecord), engine: inferredRecordEngine }
}

type Paragraph = HbsBrowserTranslationRecord['paragraphs'][number]
type Batch = { priority: number; readingViewport: boolean; rows: Paragraph[] }
interface Run {
  queue: Batch[]
  blocks: Map<string, string>
  controller: AbortController
}
function makeBatches(rows: Paragraph[], snapshot: HbsBrowserTextSnapshot, blocks: Map<string, string>): Batch[] {
  const byId = new Map(snapshot.paragraphs.map(p => [p.id, p]))
  const groups = new Map<string, Batch>()
  for (const row of rows) {
    const source = byId.get(row.id)
    if (!source || row.translated) continue
    if (source.blockId) blocks.set(row.id, source.blockId)
    const key = source.blockId ?? row.id
    const group = groups.get(key) ?? { priority: source.priority ?? 2, readingViewport: source.priority === 0 && source.mainContent === true, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  const batches: Batch[] = []
  let size = 0
  for (const group of [...groups.values()].sort((a, b) => a.priority - b.priority || Number(b.readingViewport) - Number(a.readingViewport))) {
    const length = group.rows.reduce((n, p) => n + p.source.length, 0)
    let batch = batches.at(-1)
    const first = group.priority === 0
    if (!batch || batch.priority !== group.priority || batch.readingViewport !== group.readingViewport || size + length > (first ? 1000 : 3200) || batch.rows.length + group.rows.length > (first ? 10 : 28)) {
      batch = { priority: group.priority, readingViewport: group.readingViewport, rows: [] }
      batches.push(batch)
      size = 0
    }
    for (const row of group.rows) batch.rows.push(row)
    size += length
  }
  return batches
}
function summary({ paragraphs: _paragraphs, ...metadata }: HbsBrowserTranslationRecord) { return metadata }

/** Browser-owned persistent translations and runs. Closing a popup does not cancel its model task. */
export class BrowserTranslationService {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly jobs = new Map<string, Run>()
  private loaded?: Promise<Document>
  private closing = false
  private readonly runningTasks = new Set<Promise<void>>()
  private readonly indexes = new WeakMap<HbsBrowserTranslationRecord, Map<string, Paragraph>>()
  private readonly listeners = new Set<(delta?: HbsBrowserTranslationDelta) => void>()
  constructor(
    private readonly filename = path.join(resolveAppStorageBaseDir(), '.config', 'browser-translations.json'),
    private readonly getSystemDisplayLanguage?: () => string,
  ) {}
  subscribe(listener: (delta?: HbsBrowserTranslationDelta) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish(delta?: HbsBrowserTranslationDelta) { for (const listener of this.listeners) listener(delta) }
  private read() {
    return this.loaded ??= this.load().catch(error => { this.loaded = undefined; throw error })
  }
  private async load(): Promise<Document> {
    let data: Record<string, unknown>
    try { data = record(JSON.parse((await readFile(this.filename, 'utf8')).replace(/^\uFEFF/u, ''))) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { stored: {}, unreadableRecords: [], records: [], settings: defaultSettings(), unavailableSettings: new Set() }; throw error }
    if (data.schemaVersion !== 1) throw new Error('browser_translation_data_version_unsupported')
    if (!Array.isArray(data.records)) throw new Error('browser_translation_data_invalid')
    const { settings, unavailableSettings, settingsIssue } = projectStoredSettings(data.settings)
    const records: HbsBrowserTranslationRecord[] = [], unreadableRecords: unknown[] = []
    for (const value of data.records) {
      try {
        const row = readTranslationRecord(value)
        records.push(row.status === 'running' && !this.jobs.has(row.id)
          ? { ...row, status: 'interrupted', error: '翻译在应用关闭时中断，可重新翻译。' } : row)
      }
      catch { unreadableRecords.push(value) }
    }
    const { records: _storedRecords, ...stored } = data
    return { stored, records, unreadableRecords, settings, unavailableSettings, ...(settingsIssue ? { settingsIssue } : {}) }
  }
  private async write(data: Document) {
    await mkdir(path.dirname(this.filename), { recursive: true })
    const staging = `${this.filename}.${randomUUID()}.tmp`
    const previous = data.stored.settings
    const extras = previous && typeof previous === 'object' && !Array.isArray(previous)
      ? Object.fromEntries(Object.entries(previous).filter(([key]) => !(key in defaultSettings()) && !modelSettings.some(k => k === key))) : {}
    const stored = { ...data.stored, schemaVersion: 1, ...(data.settingsIssue ? {} : { settings: { ...extras, ...data.settings } }), records: [...data.records, ...data.unreadableRecords] }
    try { const file = await open(staging, 'wx', 0o600); try { await file.writeFile(JSON.stringify(stored)); await file.sync() } finally { await file.close() }; await rename(staging, this.filename) }
    finally { await rm(staging, { force: true }) }
    const { records: _records, ...storedMetadata } = stored
    data.stored = storedMetadata
  }
  private change<T>(operation: (data: Document) => T, persist: boolean | ((value: T) => boolean) = true): Promise<T> {
    const next = this.tail.then(async () => { const data = await this.read(); const result = operation(data); if (typeof persist === 'function' ? persist(result) : persist) await this.write(data); this.publish(); return result })
    this.tail = next.catch(() => {}); return next
  }
  async state(): Promise<HbsBrowserTranslationState> {
    await this.tail
    const { records, settings, settingsIssue } = await this.read()
    const systemDisplayLanguage = this.getSystemDisplayLanguage?.()?.trim() || undefined
    return {
      records: records.map(summary),
      settings: structuredClone(settings),
      ...(systemDisplayLanguage ? { systemDisplayLanguage } : {}),
      ...(settingsIssue ? { settingsIssue } : {}),
    }
  }
  private async record(id: string) {
    await this.tail
    return (await this.read()).records.find(row => row.id === id)
  }
  async getSummary(id: string) { const row = await this.record(id); return row ? summary(row) : null }
  async getRecord(id: string) { return structuredClone(await this.record(id) ?? null) }
  private index(row: HbsBrowserTranslationRecord) {
    let index = this.indexes.get(row)
    if (!index) { index = new Map(row.paragraphs.map(p => [p.id, p])); this.indexes.set(row, index) }
    return index
  }
  async deltaForPage(id: string, url: string, ids: string[]) {
    const row = await this.record(id)
    if (!row || row.url !== url) throw new Error('browser_translation_source_changed')
    const index = this.index(row)
    return ids.flatMap(key => { const p = index.get(key); return p?.translated || p?.edited ? [p] : [] })
  }
  reprioritize(id: string, ids: readonly string[]) {
    const run = this.jobs.get(id)
    if (!run || !ids.length) return
    const visible = new Set(ids)
    const promoted: Batch[] = [], remaining: Batch[] = []
    for (const batch of run.queue) {
      const target = batch.rows.some(p => visible.has(p.id) || visible.has(run.blocks.get(p.id) ?? '')) ? promoted : remaining
      target.push(batch)
    }
    run.queue = promoted.concat(remaining)
  }
  async resolveSettings(input: { language?: string; instructions?: string; engineOverride?: HbsBrowserTranslationEngine }): Promise<HbsBrowserTranslationSettings> {
    await this.tail
    const { settings, unavailableSettings, settingsIssue } = await this.read()
    const effectiveEngine: HbsBrowserTranslationEngine = input.engineOverride ?? settings.engine ?? (settings.provider ? 'ai-model' : 'local-nmt')
    if ((!input.engineOverride && unavailableSettings.has('engine'))
      || (effectiveEngine === 'ai-model' && modelSettings.some(key => unavailableSettings.has(key)))
      || (!input.language?.trim() && unavailableSettings.has('language'))
      || (input.instructions === undefined && unavailableSettings.has('instructions'))) throw new Error(settingsIssue)
    return settings
  }
  async settings(value: unknown) {
    const next = readSettings(value)
    await this.change(data => {
      data.settings = { ...next }
      // Explicit settings repair replaces invalid optional known fields too.
      for (const key of ['provider', 'model', 'skillId'] as const) if (typeof data.settings[key] !== 'string' || !data.settings[key]?.trim()) delete data.settings[key]
      data.unavailableSettings = new Set()
      delete data.settingsIssue
    })
    return next
  }
  async start(snapshot: HbsBrowserTextSnapshot, model: BrowserTranslationModel, input: { language: string; instructions: string; previousId?: string }): Promise<HbsBrowserTranslationRecord> {
    const version = digest(snapshot.paragraphs.map(row => row.text)), configuration = digest({ provider: model.provider, model: model.model, skill: model.skillText, language: input.language, instructions: input.instructions })
    const controller = new AbortController()
    let dataAlreadyCached = false
    let reference: HbsBrowserTranslationRecord | undefined
    const recordEngine: HbsBrowserTranslationEngine = model.provider === 'local-nmt' ? 'local-nmt' : 'ai-model'
    const row = await this.change(data => {
      if (this.closing) throw new Error('browser_translation_cancelled')
      const cached = data.records.find(item => item.url === snapshot.url && item.sourceVersion === version && item.language === input.language && (item as HbsBrowserTranslationRecord & { configuration?: string }).configuration === configuration && ['running', 'completed'].includes(item.status))
      if (cached) { dataAlreadyCached = true; return cached }
      data.records = data.records.filter(item => !(
        item.url === snapshot.url
        && item.sourceVersion === version
        && item.language === input.language
        && (item as HbsBrowserTranslationRecord & { configuration?: string }).configuration === configuration
        && item.status === 'failed'
        && item.completed === 0
        && !item.paragraphs.some(p => p.edited)
      ))
      const previous = input.previousId
        ? data.records.find(row => row.id === input.previousId)
        : [...data.records].reverse().find(row => row.url === snapshot.url && row.language === input.language && (row.engine ?? (row.provider === 'local-nmt' ? 'local-nmt' : 'ai-model')) === recordEngine && (row.status === 'completed' || row.paragraphs.some(p => p.translated === true || p.edited)))
      if (input.previousId && !previous) throw new Error('browser_translation_previous_missing')
      if (input.previousId) reference = previous
      const candidates = new Map<string, HbsBrowserTranslationRecord['paragraphs']>()
      const reusable = previous && (Boolean(input.previousId) || previous.url === snapshot.url) && previous.language === input.language && (!input.instructions || previous.instructions === input.instructions) ? previous : undefined
      for (const paragraph of reusable?.paragraphs ?? []) {
        const key = paragraph.sourceHash
        const list = candidates.get(key)
        if (list) list.push(paragraph)
        else candidates.set(key, [paragraph])
      }
      const offsets = new Map<string, number>()
      const paragraphs = snapshot.paragraphs.map(paragraph => {
        const sourceHash = digest(paragraph.text)
        const offset = offsets.get(sourceHash) ?? 0
        const hit = candidates.get(sourceHash)?.[offset]
        offsets.set(sourceHash, offset + 1)
        const reused = hit?.source === paragraph.text && Boolean(hit.edited || (reusable?.status === 'completed' ? hit.translated !== false : hit.translated === true))
        return { id: paragraph.id, source: paragraph.text, sourceHash, text: reused ? hit!.text : '', translated: reused, ...(reused && hit?.edited ? { edited: true } : {}) }
      })
      const completedCount = paragraphs.filter(item => item.translated).length
      const allReused = completedCount === paragraphs.length
      const created: HbsBrowserTranslationRecord & { configuration: string } = { id: randomUUID(), url: snapshot.url, title: snapshot.title, sourceVersion: version, language: input.language, instructions: input.instructions, createdAt: new Date().toISOString(), status: allReused ? 'completed' : 'running', completed: completedCount, total: paragraphs.length, paragraphs, engine: recordEngine, ...(recordEngine === 'ai-model' ? { backend: 'ai-model' as const } : allReused && previous?.backend ? { backend: previous.backend } : {}), provider: model.provider, model: model.model, ...(model.skillId ? { skillId: model.skillId } : {}), ...(previous ? { previousId: previous.id } : {}), configuration }
      data.records.push(created)
      if (!allReused) this.launch(created, snapshot, model, controller, reference)
      return created
    }, created => created.status === 'completed' && !dataAlreadyCached)
    return structuredClone(row)
  }
  private launch(row: HbsBrowserTranslationRecord, snapshot: HbsBrowserTextSnapshot, model: BrowserTranslationModel, controller: AbortController, reference?: HbsBrowserTranslationRecord) {
    const blocks = new Map<string, string>()
    const run = { controller, blocks, queue: makeBatches(row.paragraphs, snapshot, blocks) }
    this.jobs.set(row.id, run)
    const task = this.run(row, model, run, reference)
    this.runningTasks.add(task)
    void task.finally(() => this.runningTasks.delete(task)).catch(() => {})
  }

  async append(id: string, snapshot: HbsBrowserTextSnapshot, model: BrowserTranslationModel) {
    const row = await this.record(id)
    if (this.closing || !row || row.url !== snapshot.url || !['completed', 'running'].includes(row.status)) return
    const index = this.index(row)
    const added: Paragraph[] = []
    for (const source of snapshot.paragraphs) {
      if (index.has(source.id)) continue
      const p = { id: source.id, source: source.text, sourceHash: digest(source.text), text: '', translated: false }
      index.set(p.id, p)
      row.paragraphs.push(p)
      added.push(p)
    }
    if (!added.length) return
    row.total = row.paragraphs.length
    row.status = 'running'
    const run = this.jobs.get(id)
    if (run) {
      run.queue = run.queue.concat(makeBatches(added, snapshot, run.blocks)).sort((a, b) => a.priority - b.priority)
    } else this.launch(row, snapshot, model, new AbortController())
    this.publish({ ...summary(row), deltaParagraphs: [] })
  }

  private async run(row: HbsBrowserTranslationRecord, model: BrowserTranslationModel, run: Run, reference?: HbsBrowserTranslationRecord) {
    const { controller, blocks: blockById } = run
    let ended = false
    try {
      const consume = async (readingViewportOnly: boolean) => {
        while (run.queue.length && (!readingViewportOnly || run.queue[0].readingViewport)) {
          const batch = run.queue.shift()!.rows
          controller.signal.throwIfAborted()
          let usage: { inputTokens: number; outputTokens: number } | undefined
          const translated = await model.complete({
            paragraphs: batch.map(paragraph => { const block = blockById.get(paragraph.id); return { id: paragraph.id, text: paragraph.source, ...(block ? { block } : {}) } }),
            language: row.language,
            instructions: row.instructions,
            signal: controller.signal,
            ...(reference ? { reference: { language: reference.language, paragraphs: reference.paragraphs.filter(paragraph => batch.some(source => source.source === paragraph.source)).map(({ source, text }) => ({ source, text })) } } : {}),
            onBackend: backend => { if (!controller.signal.aborted && row.backend !== 'wasm-worker') row.backend = backend },
            onUsage: (inputTokens, outputTokens) => { usage = { inputTokens, outputTokens } },
          })
          controller.signal.throwIfAborted()
          const validIds = new Set(batch.map(item => item.id))
          const byId = new Map<string, string>()
          for (const item of translated) {
            if (item && typeof item.id === 'string' && validIds.has(item.id) && typeof item.text === 'string' && !byId.has(item.id)) {
              byId.set(item.id, item.text)
            }
          }
          if (batch.length > 0 && byId.size === 0) throw new Error('browser_translation_mapping_invalid')
          if (row.status !== 'running') return
          const deltaParagraphs: Paragraph[] = []
          for (const item of batch) {
            const text = byId.get(item.id)
            if (text === undefined) continue
            item.text = text
            item.translated = true
            row.completed++
            deltaParagraphs.push({ ...item })
          }
          if (usage) row.usage = { inputTokens: (row.usage?.inputTokens ?? 0) + usage.inputTokens, outputTokens: (row.usage?.outputTokens ?? 0) + usage.outputTokens }
          this.publish({ id: row.id, url: row.url, status: row.status, completed: row.completed, total: row.total, backend: row.backend, deltaParagraphs })
        }
      }
      const concurrency = row.engine === 'local-nmt' ? Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2))) : 1
      const drain = (readingViewportOnly: boolean) => Promise.all(Array.from(
        { length: Math.min(concurrency, run.queue.length) }, () => consume(readingViewportOnly),
      ))
      // Let visible link anchors finish before navigation and prefetch can fill the engine.
      if (run.queue[0]?.readingViewport) await drain(true)
      do {
        await drain(false)
      } while (run.queue.length && !controller.signal.aborted)
      if (row.status !== 'running') return
      const missing = row.total - row.completed
      ended = true
      row.status = missing ? 'failed' : 'completed'
      if (missing) row.error = `模型漏返 ${missing} 个段落，已保留已完成译文，重试将仅补翻未完成段落。`
    } catch (error) {
      if (row.status !== 'running') return
      ended = true
      row.status = controller.signal.aborted ? 'cancelled' : 'failed'
      row.error = controller.signal.aborted ? undefined : error instanceof Error ? error.message : '翻译未完成。'
      controller.abort()
    } finally {
      if (this.jobs.get(row.id) === run) this.jobs.delete(row.id)
      if (ended) await this.change(() => {})
    }
  }
  async cancel(id: string) {
    await this.change(data => {
      const row = data.records.find(item => item.id === id)
      if (!row) throw new Error('browser_translation_not_found')
      if (row.status !== 'running') return false
      row.status = 'cancelled'
      this.jobs.get(id)?.controller.abort()
      return true
    }, changed => changed)
  }
  async edit(id: string, paragraphId: string, text: string) { await this.change(data => { const row = data.records.find(item => item.id === id), paragraph = row?.paragraphs.find(item => item.id === paragraphId); if (!paragraph || row?.status !== 'completed') throw new Error('browser_translation_edit_unavailable'); paragraph.text = text; paragraph.edited = true }) }
  async remove(id: string) { await this.cancel(id); await this.change(data => { data.records = data.records.filter(row => row.id !== id) }) }
  async clearFailed() { await this.change(data => { data.records = data.records.filter(row => !['failed', 'cancelled', 'interrupted'].includes(row.status)) }) }
  async stop() {
    this.closing = true
    for (const run of this.jobs.values()) run.controller.abort()
    await Promise.allSettled(this.runningTasks)
    if (this.loaded) await this.change(data => { for (const row of data.records) if (row.status === 'running') row.status = 'cancelled' })
  }
}
