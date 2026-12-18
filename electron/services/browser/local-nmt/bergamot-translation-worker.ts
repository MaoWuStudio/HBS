// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import vm from 'node:vm'
import { parentPort, workerData } from 'node:worker_threads'
import type { BergamotModelFileType } from './bergamot-manifest'

export interface BergamotWorkerModelPayload {
  readonly id: string
  readonly fromLang: string
  readonly toLang: string
  readonly files: Readonly<Record<BergamotModelFileType, string>>
}

export interface BergamotWorkerItem {
  readonly text: string
  readonly isHtml: boolean
  readonly alignment?: boolean
}

export type BergamotWorkerRequest =
  | {
      readonly id: number
      readonly type: 'translate'
      readonly models: readonly [BergamotWorkerModelPayload] | readonly [BergamotWorkerModelPayload, BergamotWorkerModelPayload]
      readonly items: readonly BergamotWorkerItem[]
    }
  | {
      readonly id: number
      readonly type: 'evict'
      readonly modelIds: readonly string[]
    }

export type BergamotWorkerReply =
  | { readonly id: number; readonly ok: true; readonly texts: readonly string[] }
  | { readonly id: number; readonly ok: false; readonly error: string }

interface BergamotAlignedMemory {
  size(): number
  getByteArrayView(): Uint8Array
  delete(): void
}

interface BergamotAlignedMemoryList {
  push_back(mem: BergamotAlignedMemory): void
  delete(): void
}

interface BergamotVectorString {
  push_back(text: string): void
  size(): number
  delete(): void
}

interface BergamotVectorResponseOptions {
  push_back(options: { qualityScores: boolean; alignment: boolean; html: boolean }): void
  delete(): void
}

interface BergamotResponse {
  delete(): void
  getTranslatedText(): string
}

interface BergamotVectorResponse {
  size(): number
  get(index: number): BergamotResponse
  delete(): void
}

interface BergamotTranslationModel {
  delete(): void
}

interface BergamotBlockingService {
  translate(
    model: BergamotTranslationModel,
    messages: BergamotVectorString,
    options: BergamotVectorResponseOptions,
  ): BergamotVectorResponse
  translateViaPivoting(
    firstModel: BergamotTranslationModel,
    secondModel: BergamotTranslationModel,
    messages: BergamotVectorString,
    options: BergamotVectorResponseOptions,
  ): BergamotVectorResponse
  delete(): void
}

interface BergamotModule {
  AlignedMemory: new (byteLength: number, alignment: number) => BergamotAlignedMemory
  AlignedMemoryList: new () => BergamotAlignedMemoryList
  VectorString: new () => BergamotVectorString
  VectorResponseOptions: new () => BergamotVectorResponseOptions
  TranslationModel: new (
    sourceLang: string,
    targetLang: string,
    config: string,
    model: BergamotAlignedMemory,
    shortlist: BergamotAlignedMemory | null,
    vocabs: BergamotAlignedMemoryList,
    qualityModel: BergamotAlignedMemory | null,
  ) => BergamotTranslationModel
  BlockingService: new (options: { cacheSize: number }) => BergamotBlockingService
}

const MODEL_FILE_ALIGNMENTS: Readonly<Record<BergamotModelFileType, number>> = {
  model: 256,
  lex: 64,
  vocab: 64,
  srcvocab: 64,
  trgvocab: 64,
}

const { jsLoaderPath, wasmPath } = workerData as { jsLoaderPath: string; wasmPath: string }

let runtimePromise: Promise<{ bergamot: BergamotModule; service: BergamotBlockingService }> | null = null
const loadedModels = new Map<string, BergamotTranslationModel>()

function generateMarianConfig(modelFilePath: string): string {
  const indent = '            '
  const entries: Readonly<Record<string, string>> = {
    'beam-size': '1',
    normalize: '1.0',
    'word-penalty': '0',
    'max-length-break': '128',
    'mini-batch-words': '1024',
    workspace: '128',
    'max-length-factor': '2.0',
    'skip-cost': 'true',
    'cpu-threads': '0',
    quiet: 'true',
    'quiet-translation': 'true',
    'gemm-precision': modelFilePath.endsWith('intgemm8.bin') ? 'int8shiftAll' : 'int8shiftAlphaAll',
    alignment: 'soft',
  }
  let result = '\n'
  for (const [key, value] of Object.entries(entries)) {
    result += `${indent}${key}: ${value}\n`
  }
  return result + indent
}

function getOrLoadRuntime(): Promise<{ bergamot: BergamotModule; service: BergamotBlockingService }> {
  if (runtimePromise) return runtimePromise
  runtimePromise = (async () => {
    const jsSource = fs.readFileSync(jsLoaderPath, 'utf8')
    const wasmBytes = fs.readFileSync(wasmPath)
    const wasmBuffer = wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength)

    const sandbox: Record<string, unknown> = {
      console,
      process,
      Buffer,
      Uint8Array,
      Int8Array,
      Uint16Array,
      Int16Array,
      Uint32Array,
      Int32Array,
      Float32Array,
      Float64Array,
      ArrayBuffer,
      DataView,
      WebAssembly,
      TextDecoder,
      TextEncoder,
      performance,
      Math,
      Date,
      Promise,
      setTimeout,
      clearTimeout,
      URL,
    }
    vm.createContext(sandbox)
    vm.runInContext(`${jsSource}\n;globalThis.loadBergamot = loadBergamot;`, sandbox)
    const loadBergamot = sandbox.loadBergamot as (moduleOverrides: Record<string, unknown>) => BergamotModule

    const bergamot = await new Promise<BergamotModule>((resolve, reject) => {
      const instance = loadBergamot({
        INITIAL_MEMORY: 41_943_040,
        print: () => undefined,
        printErr: () => undefined,
        onAbort(reason: unknown) {
          reject(new Error(`Bergamot WASM aborted: ${String(reason ?? 'unknown')}`))
        },
        async onRuntimeInitialized() {
          await Promise.resolve()
          resolve(instance)
        },
        wasmBinary: wasmBuffer,
      })
    })

    const service = new bergamot.BlockingService({ cacheSize: 0 })
    return { bergamot, service }
  })()
  return runtimePromise
}

function getOrConstructModel(
  bergamot: BergamotModule,
  payload: BergamotWorkerModelPayload,
): BergamotTranslationModel {
  const existing = loadedModels.get(payload.id)
  if (existing) return existing

  const aligned: Partial<Record<BergamotModelFileType, BergamotAlignedMemory>> = {}
  const vocabList = new bergamot.AlignedMemoryList()
  try {
    for (const [rawType, filePath] of Object.entries(payload.files)) {
      const fileType = rawType as BergamotModelFileType
      const alignment = MODEL_FILE_ALIGNMENTS[fileType]
      if (!alignment || !filePath) continue
      const bytes = fs.readFileSync(filePath)
      const memory = new bergamot.AlignedMemory(bytes.byteLength, alignment)
      aligned[fileType] = memory
      memory.getByteArrayView().set(bytes)
    }

    if (!aligned.model) {
      throw new Error(`Missing model weights for ${payload.id}`)
    }

    if (aligned.vocab) {
      vocabList.push_back(aligned.vocab)
    } else if (aligned.srcvocab && aligned.trgvocab) {
      vocabList.push_back(aligned.srcvocab)
      vocabList.push_back(aligned.trgvocab)
    } else {
      throw new Error(`Missing SentencePiece vocabulary for ${payload.id}`)
    }

    const config = generateMarianConfig(payload.files.model)
    const model = new bergamot.TranslationModel(
      payload.fromLang,
      payload.toLang,
      config,
      aligned.model,
      aligned.lex ?? null,
      vocabList,
      null,
    )
    loadedModels.set(payload.id, model)
    return model
  } finally {
    // The C++ constructor moves the buffers. Embind still owns the empty wrappers.
    vocabList.delete()
    for (const memory of Object.values(aligned)) memory.delete()
  }
}

function evictModels(modelIds: readonly string[]): void {
  for (const id of modelIds) {
    const existing = loadedModels.get(id)
    if (existing) {
      try { existing.delete() } catch { /* Ignore teardown faults */ }
      loadedModels.delete(id)
    }
  }
}

const port = parentPort!
port.on('message', (request: BergamotWorkerRequest) => {
  void (async () => {
    let reply: BergamotWorkerReply
    try {
      if (request.type === 'evict') {
        evictModels(request.modelIds)
        reply = { id: request.id, ok: true, texts: [] }
      } else {
        const { bergamot, service } = await getOrLoadRuntime()
        const models = request.models.map((payload) => getOrConstructModel(bergamot, payload))
        const nonEmptyIndices: number[] = []
        const outputs = Array.from({ length: request.items.length }, () => '')

        const messages = new bergamot.VectorString()
        const options = new bergamot.VectorResponseOptions()
        let responses: BergamotVectorResponse | undefined

        try {
          for (let i = 0; i < request.items.length; i += 1) {
            const item = request.items[i]
            if (!item.text.trim()) continue
            nonEmptyIndices.push(i)
            messages.push_back(item.text)
            options.push_back({
              qualityScores: false,
              alignment: item.isHtml && (item.alignment !== false || item.text.includes('<')),
              html: item.isHtml,
            })
          }

          if (nonEmptyIndices.length > 0) {
            if (models.length === 1) {
              responses = service.translate(models[0], messages, options)
            } else if (models.length === 2) {
              responses = service.translateViaPivoting(models[0], models[1], messages, options)
            } else {
              throw new Error('Unsupported Bergamot pivot chain length')
            }

            for (let outIdx = 0; outIdx < nonEmptyIndices.length; outIdx += 1) {
              const response = responses.get(outIdx)
              try { outputs[nonEmptyIndices[outIdx]] = response.getTranslatedText() }
              finally { response.delete() }
            }
          }
        } finally {
          responses?.delete()
          messages.delete()
          options.delete()
        }

        reply = { id: request.id, ok: true, texts: outputs }
      }
    } catch (error) {
      reply = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    port.postMessage(reply)
  })()
})
