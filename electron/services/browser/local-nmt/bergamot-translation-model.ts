// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { BergamotProcess, nativeTransport, wasmTransport } from './bergamot-process'
import type { HbsBrowserTextSnapshot } from '@hongbaoshu/frontend-api/plugin'
import type { BrowserTranslationModel } from '../browser-translation-service'
import {
  blockAnchorIndices,
  decodeBlockHtmlSegments,
  encodeBlockSegmentsToHtml,
  groupParagraphsByBlock,
  prepareBergamotPlainText,
  partitionUnalignedText,
  recoverBlockSegmentsByAnchorSubstring,
} from './bergamot-html-alignment'
import {
  getBergamotLanguageLabel,
  inferBergamotSourceLanguage,
  resolveBergamotRoute,
} from './bergamot-manifest'
import type {
  BergamotWorkerItem,
  BergamotWorkerModelPayload,
} from './bergamot-translation-worker'
import type { BrowserLanguagePackStore } from './browser-language-pack-store'

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000

export interface BrowserLocalNmtMissingPackDetails {
  readonly packCode: string
  readonly packLabel: string
  readonly sourceLang: string
  readonly targetLang: string
  readonly requiredDirection: 'inbound' | 'outbound' | 'bidirectional'
}

export class BrowserLocalNmtError extends Error {
  readonly code: string
  readonly missingPack?: BrowserLocalNmtMissingPackDetails

  constructor(code: string, message: string, missingPack?: BrowserLocalNmtMissingPackDetails) {
    super(message)
    this.name = 'BrowserLocalNmtError'
    this.code = code
    this.missingPack = missingPack
  }
}

export interface BergamotEngineHostOptions {
  readonly packStore: BrowserLanguagePackStore
  readonly workerScriptPath?: string
  readonly sidecarPath?: string
  readonly idleTimeoutMs?: number
  readonly translateRunner?: (
    models: readonly [BergamotWorkerModelPayload] | readonly [BergamotWorkerModelPayload, BergamotWorkerModelPayload],
    items: readonly BergamotWorkerItem[],
    signal: AbortSignal,
  ) => Promise<readonly string[]>
}

type Models = Parameters<NonNullable<BergamotEngineHostOptions['translateRunner']>>[0]
type Backend = 'native-sidecar' | 'wasm-worker'
type Result = { text: string; backend: Backend }

export class BergamotEngineHost {
  private readonly lanes: BergamotProcess[] = []
  private readonly poolSize = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)))
  private occupied = 0
  private readonly waiting = new Set<{ admit(): void; reject(reason: unknown): void }>()
  private readonly native?: BergamotProcess
  private readonly failedNative = new WeakSet<AbortSignal>()
  private readonly warming = new Map<string, Promise<void>>()
  private readonly cache = new Map<string, Result & { modelIds: string[] }>()
  private readonly generations = new Map<string, number>()
  private readonly pages = new WeakMap<AbortSignal, Map<string, Promise<Result>>>()
  private readonly unsubscribe: () => void
  private closed = false

  constructor(private readonly options: BergamotEngineHostOptions) {
    const relative = path.join('bergamot-sidecar', 'win32-' + process.arch, 'hbs-bergamot-sidecar.exe')
    const filename = options.sidecarPath ?? [process.resourcesPath, path.resolve(__dirname, '../build'), path.resolve('build')]
      .filter(Boolean).map(root => path.join(root, relative)).find(existsSync)
    if (process.platform === 'win32' && filename && !options.translateRunner && (!options.workerScriptPath || options.sidecarPath)) {
      this.native = new BergamotProcess(nativeTransport(filename), true, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
    }
    this.unsubscribe = options.packStore.onModelsEvicted(ids => this.evictModels(ids))
  }

  private reserve(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.occupied < this.poolSize) { this.occupied++; return Promise.resolve() }
    return new Promise<void>((resolve, reject) => {
      const abort = () => { this.waiting.delete(waiter); reject(signal.reason) }
      const waiter = {
        admit: () => { signal.removeEventListener('abort', abort); resolve() },
        reject: (reason: unknown) => { signal.removeEventListener('abort', abort); reject(reason) },
      }
      this.waiting.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  async preload(models: Models) {
    if (!this.native || this.closed) return
    const key = JSON.stringify(models.map(model => model.id))
    let pending = this.warming.get(key)
    if (!pending) {
      pending = this.native.request({ type: 'load', models }, new AbortController().signal)
        .then(() => {}).finally(() => this.warming.delete(key))
      this.warming.set(key, pending)
    }
    await pending
  }

  private async infer(models: Models, items: readonly BergamotWorkerItem[], signal: AbortSignal): Promise<{ texts: readonly string[]; backend: Backend }> {
    const request = { type: 'translate' as const, models, items: items.map(item => ({ ...item, alignment: item.isHtml })) }
    if (this.native && !this.failedNative.has(signal)) {
      try { return { texts: await this.native.request(request, signal), backend: 'native-sidecar' } }
      catch { signal.throwIfAborted(); if (this.closed) throw new Error('browser_translation_local_engine_closed'); this.failedNative.add(signal) }
    }
    await this.reserve(signal)
    try {
      signal.throwIfAborted()
      if (this.closed) throw new Error('browser_translation_local_engine_closed')
      if (this.options.translateRunner) return { texts: await this.options.translateRunner(models, request.items, signal), backend: 'wasm-worker' }
      let lane = this.lanes.find(candidate => !candidate.busy)
      if (!lane) {
        const runtime = this.options.packStore.resolveRuntimePaths()
        if (!runtime) throw new BrowserLocalNmtError('browser_translation_local_runtime_missing', 'browser_translation_local_runtime_missing')
        const script = this.options.workerScriptPath ?? path.join(__dirname, 'bergamot-translation-worker.js')
        lane = new BergamotProcess(wasmTransport(script, runtime), false, this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
        this.lanes.push(lane)
      }
      return { texts: await lane.request(request, signal), backend: 'wasm-worker' }
    } finally {
      const next = this.waiting.values().next().value
      if (next) { this.waiting.delete(next); next.admit() }
      else this.occupied--
    }
  }

  evictModels(modelIds: readonly string[]) {
    const removed = new Set(modelIds)
    for (const id of removed) this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    for (const [key, entry] of this.cache) if (entry.modelIds.some(id => removed.has(id))) this.cache.delete(key)
    for (const lane of this.lanes) lane.evict(modelIds)
    this.native?.evict(modelIds)
  }

  async translateItems(models: Models, items: readonly BergamotWorkerItem[], signal: AbortSignal, onBackend?: (value: Backend) => void): Promise<readonly string[]> {
    signal.throwIfAborted()
    if (this.closed) throw new Error('browser_translation_local_engine_closed')
    const ids = models.map(model => model.id)
    const route = () => JSON.stringify(ids.map(id => [id, this.generations.get(id) ?? 0]))
    const revision = route()
    const page = this.pages.get(signal) ?? new Map<string, Promise<Result>>()
    this.pages.set(signal, page)
    const missing = new Map<string, BergamotWorkerItem>()
    const keys = items.map(item => {
      const key = JSON.stringify([revision, item.isHtml, item.text])
      const hit = this.cache.get(key)
      if (hit) {
        this.cache.delete(key)
        this.cache.set(key, hit)
        page.set(key, Promise.resolve(hit))
      } else if (!page.has(key)) missing.set(key, item)
      return key
    })
    if (missing.size) {
      const batch = this.infer(models, [...missing.values()], signal).then(result => {
        if (result.texts.length !== missing.size) throw new Error('browser_translation_mapping_invalid')
        return result
      })
      Array.from(missing.keys()).forEach((key, index) => {
        page.set(key, batch.then(({ texts, backend }) => {
          const value = { text: texts[index], backend, modelIds: ids }
          if (!this.closed && revision === route()) {
            this.cache.set(key, value)
            if (this.cache.size > 4096) this.cache.delete(this.cache.keys().next().value!)
          }
          return value
        }, error => { page.delete(key); throw error }))
      })
    }
    const results = await Promise.all(keys.map(key => page.get(key)!))
    signal.throwIfAborted()
    if (results.length) onBackend?.(results.some(result => result.backend === 'wasm-worker') ? 'wasm-worker' : 'native-sidecar')
    return results.map(result => result.text)
  }

  isWorkerAlive() { return this.lanes.some(lane => lane.alive) || Boolean(this.native?.alive) }
  stop() {
    this.closed = true
    this.unsubscribe()
    for (const entry of this.waiting) entry.reject(new Error('browser_translation_local_engine_closed'))
    this.waiting.clear()
    this.native?.close()
    this.lanes.forEach(lane => lane.close())
    this.cache.clear()
  }
}

export function createLocalBergamotTranslationModel(input: {
  readonly snapshot: HbsBrowserTextSnapshot
  readonly targetLanguage: string
  readonly packStore: BrowserLanguagePackStore
  readonly engineHost: BergamotEngineHost
}): BrowserTranslationModel {
  const detectedSource = inferBergamotSourceLanguage(input.snapshot.language, input.snapshot.paragraphs)
  const files = new Map<string, BergamotWorkerModelPayload>()
  const route = resolveBergamotRoute(detectedSource, input.targetLanguage, {
    has(id) {
      const model = input.packStore.resolveInstalledModelFiles(id)
      if (model) files.set(id, model)
      return Boolean(model)
    },
  })

  if (route.status === 'unsupported-language') {
    const langHint = route.rawSource || '当前网页语言'
    throw new BrowserLocalNmtError(
      'browser_translation_local_language_unsupported',
      `browser_translation_local_language_unsupported:${langHint}`,
    )
  }

  if (route.status === 'missing-pack') {
    throw new BrowserLocalNmtError(
      'browser_translation_language_pack_missing',
      `browser_translation_language_pack_missing:${route.packCode}:${route.packLabel}:${route.requiredDirection}`,
      {
        packCode: route.packCode,
        packLabel: route.packLabel,
        sourceLang: route.sourceLang,
        targetLang: route.targetLang,
        requiredDirection: route.requiredDirection,
      },
    )
  }

  if (route.status === 'same-language') {
    const label = getBergamotLanguageLabel(route.targetLang)
    return {
      provider: 'local-nmt',
      model: 'bergamot-base',
      async complete({ paragraphs }) {
        return paragraphs.map((p) => ({ id: p.id, text: p.text }))
      },
      skillText: `local-nmt:noop:${label}`,
    }
  }

  const resolvedPayloads = route.modelIds.map((modelId) => {
    const resolved = files.get(modelId)
    if (!resolved) {
      throw new BrowserLocalNmtError(
        'browser_translation_local_runtime_missing',
        `本地语言包文件不完整（${modelId}），请前往设置重新安装该语言包。`,
      )
    }
    return resolved
  }) as unknown as readonly [BergamotWorkerModelPayload] | readonly [BergamotWorkerModelPayload, BergamotWorkerModelPayload]

  return {
    provider: 'local-nmt',
    model: 'bergamot-base',
    skillText: `local-nmt:${route.modelIds.join('->')}`,
    preload: () => input.engineHost.preload(resolvedPayloads),
    async complete({ paragraphs, signal, onBackend }) {
      const groups = groupParagraphsByBlock(paragraphs).flatMap(group =>
        group.kind === 'block' && group.items.length > 8
          ? group.items.map(item => ({ kind: 'single' as const, item }))
          : [group],
      )
      const primaryRequests: BergamotWorkerItem[] = []
      const plainWrappers: Array<{ whitespaceBefore: string; whitespaceAfter: string } | null> = []

      for (const group of groups) {
        if (group.kind === 'single') {
          const prepared = prepareBergamotPlainText(route.sourceLang, group.item.text)
          plainWrappers.push({
            whitespaceBefore: prepared.whitespaceBefore,
            whitespaceAfter: prepared.whitespaceAfter,
          })
          primaryRequests.push({ text: prepared.cleanedText, isHtml: false })
        } else {
          plainWrappers.push(null)
          primaryRequests.push({
            text: encodeBlockSegmentsToHtml(route.sourceLang, group.items),
            isHtml: true,
          })
        }
      }

      const primaryOutputs = await input.engineHost.translateItems(resolvedPayloads, primaryRequests, signal, onBackend)

      // Collect any block groups where CJK SentencePiece collapsed inline span boundaries.
      const fallbackBlockIndices: number[] = []
      const decodedBlocks = new Map<number, ReturnType<typeof decodeBlockHtmlSegments>>()

      for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
        const group = groups[gIdx]
        if (group.kind !== 'block') continue
        const decoded = decodeBlockHtmlSegments(primaryOutputs[gIdx] ?? '', group.items)
        decodedBlocks.set(gIdx, decoded)
        if (decoded.missingNonEmptyIndices.length > 0) {
          fallbackBlockIndices.push(gIdx)
        }
      }

      const fallbackResultsByGroup = new Map<number, string[]>()
      if (fallbackBlockIndices.length > 0) {
        const fallbackItems: BergamotWorkerItem[] = []
        const anchors: { group: number; index: number }[] = []
        for (const gIdx of fallbackBlockIndices) {
          const group = groups[gIdx]
          if (group.kind !== 'block') continue
          for (const index of blockAnchorIndices(group.items)) {
            anchors.push({ group: gIdx, index })
            fallbackItems.push({ text: prepareBergamotPlainText(route.sourceLang, group.items[index].text).cleanedText, isHtml: false })
          }
        }
        const translations = await input.engineHost.translateItems(resolvedPayloads, fallbackItems, signal, onBackend)
        const byGroup = new Map<number, string[]>()
        anchors.forEach(({ group, index }, i) => {
          const values = byGroup.get(group) ?? Array<string>(decodedBlocks.get(group)!.segments.length).fill('')
          values[index] = translations[i]
          byGroup.set(group, values)
        })
        for (const [gIdx, values] of byGroup) {
          const group = groups[gIdx]
          if (group.kind !== 'block') continue
          const decoded = decodedBlocks.get(gIdx)!
          const recovered = recoverBlockSegmentsByAnchorSubstring(decoded.fullPlainText, group.items, values)
          fallbackResultsByGroup.set(gIdx, recovered ?? partitionUnalignedText(decoded.fullPlainText, group.items))
        }
      }

      const output: { id: string; text: string }[] = []
      for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
        const group = groups[gIdx]
        if (group.kind === 'single') {
          const wrapper = plainWrappers[gIdx]!
          const core = primaryOutputs[gIdx] ?? ''
          output.push({
            id: group.item.id,
            text: core ? `${wrapper.whitespaceBefore}${core}${wrapper.whitespaceAfter}` : '',
          })
        } else {
          const resolvedSegments = fallbackResultsByGroup.get(gIdx) ?? decodedBlocks.get(gIdx)!.segments
          for (let sIdx = 0; sIdx < group.items.length; sIdx += 1) {
            output.push({
              id: group.items[sIdx].id,
              text: resolvedSegments[sIdx] ?? '',
            })
          }
        }
      }

      return output
    },
  }
}
