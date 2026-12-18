// SPDX-License-Identifier: MPL-2.0
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  resolveLinuxVanillaNodeLaunchSpec,
  type IsolatedSharpLaunchSpec,
} from './sharp-runtime'

const currentModulePath = typeof __filename === 'string'
  ? __filename
  : fileURLToPath(import.meta.url)
const moduleRequire = createRequire(currentModulePath)
const hostFs: typeof fs = process.versions.electron
  ? (() => {
      try {
        return moduleRequire('original-fs') as typeof fs
      } catch {
        return fs
      }
    })()
  : fs

const EMPTY_BUFFER = Buffer.alloc(0)
const MAX_HEADER_BYTES = 16 * 1024 * 1024
const DEFAULT_TARGET_SCALE = 2
const DEFAULT_MAX_DIMENSION_PX = 3072

export class PdfPreparationFailedError extends Error {
  constructor(message = 'pdf_preparation_failed', options?: ErrorOptions) {
    super(message, options)
    this.name = 'PdfPreparationFailedError'
  }
}

export class PdfPageLimitExceededError extends Error {
  readonly pageCount: number
  readonly maxPages: number

  constructor(pageCount: number, maxPages: number) {
    super(`pdf_page_limit_exceeded:${pageCount}>${maxPages}`)
    this.name = 'PdfPageLimitExceededError'
    this.pageCount = pageCount
    this.maxPages = maxPages
  }
}

export interface PreparedPdfPage {
  readonly pageNumber: number
  readonly width: number
  readonly height: number
  readonly pngBase64: string
  readonly extractedText: string
}

export interface PreparedPdfDocument {
  readonly pageCount: number
  readonly pages: readonly PreparedPdfPage[]
}

export interface PreparePdfOptions {
  readonly maxPages?: number
  readonly maxDimensionPx?: number
  readonly targetScale?: number
  readonly signal?: AbortSignal
}

export interface IsolatedPdfRasterClientOptions {
  readonly resolveLaunchSpec?: () => IsolatedSharpLaunchSpec
  readonly resolvePdfjsModulePath?: () => string
  readonly allowElectronWorkerForTesting?: boolean
}

export interface IsolatedPdfRasterClient {
  preparePdf(buffer: Buffer, options?: PreparePdfOptions): Promise<PreparedPdfDocument>
  dispose(): void
}

export function hasPdfMagicHeader(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 5) return false
  const windowBytes = buffer.subarray(0, Math.min(buffer.byteLength, 1024))
  return windowBytes.includes(Buffer.from('%PDF-', 'ascii'))
}

const ASAR_ARCHIVE_SEGMENT_RE = /([\\/])app\.asar([\\/])/u

export function resolveInstalledPdfjsModulePath(
  resolvedPath: string,
  options: {
    readonly hostFileExists?: (candidate: string) => boolean
    readonly verifyCompanionAssets?: boolean
  } = {},
): string {
  const existsOnHost = options.hostFileExists ?? ((candidate: string) => hostFs.existsSync(candidate))
  const verifyCompanions = options.verifyCompanionAssets ?? true
  const candidatePath = ASAR_ARCHIVE_SEGMENT_RE.test(resolvedPath)
    ? resolvedPath.replace(ASAR_ARCHIVE_SEGMENT_RE, '$1app.asar.unpacked$2')
    : resolvedPath

  if (!existsOnHost(candidatePath)) {
    throw new PdfPreparationFailedError(
      ASAR_ARCHIVE_SEGMENT_RE.test(resolvedPath)
        ? 'pdfjs_asar_unpacked_missing'
        : 'pdfjs_module_file_missing',
    )
  }

  if (verifyCompanions) {
    const siblingWorkerPath = path.join(path.dirname(candidatePath), 'pdf.worker.mjs')
    if (!existsOnHost(siblingWorkerPath)) {
      throw new PdfPreparationFailedError('pdfjs_worker_module_missing')
    }
    let resolvedCanvasEntry: string
    try {
      resolvedCanvasEntry = createRequire(candidatePath).resolve('@napi-rs/canvas')
    } catch (error) {
      throw new PdfPreparationFailedError('pdfjs_canvas_dependency_missing', { cause: error })
    }
    const unpackedCanvasEntry = ASAR_ARCHIVE_SEGMENT_RE.test(resolvedCanvasEntry)
      ? resolvedCanvasEntry.replace(ASAR_ARCHIVE_SEGMENT_RE, '$1app.asar.unpacked$2')
      : resolvedCanvasEntry
    if (!existsOnHost(unpackedCanvasEntry)) {
      throw new PdfPreparationFailedError('pdfjs_canvas_asar_unpacked_missing')
    }
  }

  return candidatePath
}

function defaultResolvePdfjsModulePath(): string {
  const explicitPath = process.env.HBS_PDFJS_MODULE_PATH?.trim()
  if (explicitPath) {
    return resolveInstalledPdfjsModulePath(explicitPath)
  }
  try {
    const resolved = moduleRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs')
    return resolveInstalledPdfjsModulePath(resolved)
  } catch (primaryError) {
    if (primaryError instanceof PdfPreparationFailedError) {
      throw primaryError
    }
    const fallbackAnchors: string[] = ['/opt/hbs/app/package.json']
    try {
      const execDir = path.dirname(hostFs.realpathSync(process.execPath))
      fallbackAnchors.unshift(path.resolve(execDir, '../../../package.json'))
    } catch {
      // Ignore realpath failure and continue with static packaged anchor.
    }
    for (const anchor of fallbackAnchors) {
      try {
        if (!hostFs.existsSync(anchor)) continue
        const resolved = createRequire(anchor).resolve('pdfjs-dist/legacy/build/pdf.mjs')
        return resolveInstalledPdfjsModulePath(resolved)
      } catch (fallbackError) {
        if (fallbackError instanceof PdfPreparationFailedError) {
          throw fallbackError
        }
      }
    }
    throw primaryError
  }
}

function normalizeExtractedPageText(items: readonly unknown[]): string {
  const pieces: string[] = []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as { str?: unknown; hasEOL?: unknown }
    if (typeof item.str !== 'string') continue
    if (item.str.length > 0) {
      pieces.push(item.str)
    }
    if (item.hasEOL === true) {
      pieces.push('\n')
    } else if (item.str.length > 0) {
      pieces.push(' ')
    }
  }
  return pieces
    .join('')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

interface PdfjsRuntimeModule {
  GlobalWorkerOptions?: {
    workerSrc?: string
  }
  getDocument(src: Record<string, unknown>): {
    promise: Promise<{
      numPages: number
      canvasFactory: {
        create(width: number, height: number): {
          canvas: {
            width: number
            height: number
            toBuffer(mime: 'image/png'): Buffer
          }
          context: {
            save(): void
            restore(): void
            fillStyle: string
            fillRect(x: number, y: number, w: number, h: number): void
          }
        }
        destroy(target: unknown): void
      }
      getPage(pageNumber: number): Promise<{
        getViewport(params: { scale: number }): { width: number; height: number }
        render(params: Record<string, unknown>): { promise: Promise<void>; cancel?: () => void }
        getTextContent(): Promise<{ items: unknown[] }>
        cleanup(): void
      }>
    }>
    destroy(): Promise<void>
  }
}

let cachedPdfjsRuntime:
  | {
      readonly modulePath: string
      readonly pdfjs: PdfjsRuntimeModule
      readonly standardFontDataUrl?: string
      readonly cMapUrl?: string
      readonly wasmUrl?: string
    }
  | undefined

function computeBoundedPageRasterGeometry(
  baseViewport: { readonly width: number; readonly height: number },
  targetScale: number,
  maxDimensionPx: number,
): { readonly width: number; readonly height: number; readonly scale: number } {
  if (!Number.isFinite(targetScale) || targetScale <= 0) {
    throw new PdfPreparationFailedError('pdf_invalid_target_scale')
  }
  if (!Number.isFinite(maxDimensionPx) || maxDimensionPx < 1) {
    throw new PdfPreparationFailedError('pdf_invalid_max_dimension')
  }
  if (
    !Number.isFinite(baseViewport.width)
    || !Number.isFinite(baseViewport.height)
    || baseViewport.width <= 0
    || baseViewport.height <= 0
  ) {
    throw new PdfPreparationFailedError('pdf_invalid_page_dimensions')
  }
  const effectiveMaxDimensionPx = Math.max(1, Math.floor(maxDimensionPx))
  const longestSide = Math.max(baseViewport.width, baseViewport.height)
  const preliminaryScale = Math.min(targetScale, effectiveMaxDimensionPx / longestSide)
  if (!Number.isFinite(preliminaryScale) || preliminaryScale <= 0) {
    throw new PdfPreparationFailedError('pdf_invalid_page_dimensions')
  }
  const width = Math.min(
    effectiveMaxDimensionPx,
    Math.max(1, Math.round(baseViewport.width * preliminaryScale)),
  )
  const height = Math.min(
    effectiveMaxDimensionPx,
    Math.max(1, Math.round(baseViewport.height * preliminaryScale)),
  )
  const scale = Math.min(
    preliminaryScale,
    width / baseViewport.width,
    height / baseViewport.height,
  )
  return { width, height, scale }
}

async function loadInProcessPdfjsRuntime(pdfjsModulePath: string): Promise<{
  readonly modulePath: string
  readonly pdfjs: PdfjsRuntimeModule
  readonly standardFontDataUrl?: string
  readonly cMapUrl?: string
  readonly wasmUrl?: string
}> {
  const verifiedModulePath = resolveInstalledPdfjsModulePath(pdfjsModulePath)
  if (cachedPdfjsRuntime && cachedPdfjsRuntime.modulePath === verifiedModulePath) {
    return cachedPdfjsRuntime
  }
  const loaded = await import(pathToFileURL(verifiedModulePath).href) as PdfjsRuntimeModule
  if (!loaded || typeof loaded.getDocument !== 'function') {
    throw new PdfPreparationFailedError('pdfjs_get_document_unavailable')
  }
  const siblingWorkerPath = path.join(path.dirname(verifiedModulePath), 'pdf.worker.mjs')
  if (loaded.GlobalWorkerOptions && hostFs.existsSync(siblingWorkerPath)) {
    loaded.GlobalWorkerOptions.workerSrc = pathToFileURL(siblingWorkerPath).href
  }
  const pdfjsRootDir = path.resolve(path.dirname(verifiedModulePath), '../..')
  const standardFontsDir = path.join(pdfjsRootDir, 'standard_fonts')
  const cMapsDir = path.join(pdfjsRootDir, 'cmaps')
  const wasmDir = path.join(pdfjsRootDir, 'wasm')
  const standardFontDataUrl = hostFs.existsSync(standardFontsDir)
    ? pathToFileURL(standardFontsDir + path.sep).href
    : undefined
  const cMapUrl = hostFs.existsSync(cMapsDir)
    ? pathToFileURL(cMapsDir + path.sep).href
    : undefined
  const wasmUrl = hostFs.existsSync(wasmDir)
    ? pathToFileURL(wasmDir + path.sep).href
    : undefined
  cachedPdfjsRuntime = {
    modulePath: verifiedModulePath,
    pdfjs: loaded,
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
    ...(cMapUrl ? { cMapUrl } : {}),
    ...(wasmUrl ? { wasmUrl } : {}),
  }
  return cachedPdfjsRuntime
}

async function renderPdfInProcess(
  buffer: Buffer,
  pdfjsModulePath: string,
  options: PreparePdfOptions = {},
): Promise<PreparedPdfDocument> {
  const signal = options.signal
  signal?.throwIfAborted()
  if (!hasPdfMagicHeader(buffer)) {
    throw new PdfPreparationFailedError('pdf_header_invalid')
  }

  let runtime: Awaited<ReturnType<typeof loadInProcessPdfjsRuntime>>
  try {
    runtime = await loadInProcessPdfjsRuntime(pdfjsModulePath)
  } catch (error) {
    throw new PdfPreparationFailedError(
      error instanceof Error ? error.message : 'pdf_runtime_unavailable',
      { cause: error },
    )
  }

  const targetScale = options.targetScale ?? DEFAULT_TARGET_SCALE
  const maxDimensionPx = options.maxDimensionPx ?? DEFAULT_MAX_DIMENSION_PX
  const maxPages = options.maxPages

  const dataCopy = new Uint8Array(buffer.byteLength)
  dataCopy.set(buffer)

  const loadingTask = runtime.pdfjs.getDocument({
    data: dataCopy,
    disableWorker: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
    ...(runtime.standardFontDataUrl ? { standardFontDataUrl: runtime.standardFontDataUrl } : {}),
    ...(runtime.cMapUrl ? { cMapUrl: runtime.cMapUrl, cMapPacked: true } : {}),
    ...(runtime.wasmUrl ? { wasmUrl: runtime.wasmUrl } : {}),
  })

  const onAbort = () => {
    void loadingTask.destroy().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const doc = await loadingTask.promise
    signal?.throwIfAborted()

    const pageCount = doc.numPages
    if (!Number.isInteger(pageCount) || pageCount < 1) {
      throw new PdfPreparationFailedError('pdf_empty_pages')
    }
    if (maxPages !== undefined && pageCount > maxPages) {
      throw new PdfPageLimitExceededError(pageCount, maxPages)
    }

    const pages: PreparedPdfPage[] = []
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      signal?.throwIfAborted()
      const page = await doc.getPage(pageNumber)
      try {
        const baseViewport = page.getViewport({ scale: 1 })
        const { width, height, scale } = computeBoundedPageRasterGeometry(
          baseViewport,
          targetScale,
          maxDimensionPx,
        )
        const viewport = page.getViewport({ scale })

        const canvasAndContext = doc.canvasFactory.create(width, height)
        try {
          canvasAndContext.context.save()
          canvasAndContext.context.fillStyle = '#ffffff'
          canvasAndContext.context.fillRect(0, 0, width, height)
          canvasAndContext.context.restore()

          await page.render({
            canvasContext: canvasAndContext.context,
            canvas: canvasAndContext.canvas,
            viewport,
          }).promise
          signal?.throwIfAborted()

          const pngBytes = canvasAndContext.canvas.toBuffer('image/png')
          if (!pngBytes || pngBytes.byteLength < 8) {
            throw new PdfPreparationFailedError('pdf_page_png_encode_empty')
          }
          const pngBase64 = pngBytes.toString('base64')
          pngBytes.fill(0)

          const textContent = await page.getTextContent()
          const extractedText = normalizeExtractedPageText(
            Array.isArray(textContent?.items) ? textContent.items : [],
          )

          pages.push({
            pageNumber,
            width,
            height,
            pngBase64,
            extractedText,
          })
        } finally {
          try {
            doc.canvasFactory.destroy(canvasAndContext)
          } catch {
            // Best-effort native canvas teardown.
          }
        }
      } finally {
        try {
          page.cleanup()
        } catch {
          // Best-effort page cleanup.
        }
      }
    }

    return {
      pageCount,
      pages,
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof PdfPageLimitExceededError || error instanceof PdfPreparationFailedError) {
      throw error
    }
    throw new PdfPreparationFailedError(
      error instanceof Error ? error.message : 'pdf_preparation_failed',
      { cause: error },
    )
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await loadingTask.destroy().catch(() => undefined)
  }
}

const PDF_ISOLATED_WORKER_SCRIPT = `'use strict';
(async () => {
  const fs = require('node:fs');
  const { createRequire } = require('node:module');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');

  const EMPTY = Buffer.alloc(0);
  const active = new Map();
  let writeChain = Promise.resolve();

  function writeChunk(chunk) {
    return new Promise((resolve, reject) => {
      process.stdout.write(chunk, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  function sendFrame(header, payload) {
    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.allocUnsafe(8);
    prefix.writeUInt32BE(headerBuf.byteLength, 0);
    prefix.writeUInt32BE(payload.byteLength, 4);
    writeChain = writeChain.then(async () => {
      await writeChunk(prefix);
      await writeChunk(headerBuf);
      if (payload.byteLength > 0) {
        await writeChunk(payload);
      }
    }).catch(() => {
      process.exit(1);
    });
    return writeChain;
  }

  const isElectronRuntime = Boolean(process.versions && process.versions.electron);
  if (isElectronRuntime && process.env.HBS_ALLOW_ELECTRON_PDF_WORKER !== '1') {
    await sendFrame({
      type: 'ready',
      electron: true,
      node: process.version,
    }, EMPTY);
    process.stdin.on('data', () => {});
    process.stdin.on('end', () => {
      writeChain.finally(() => process.exit(0));
    });
    return;
  }

  let pdfjs;
  let standardFontDataUrl;
  let cMapUrl;
  let wasmUrl;
  try {
    const pdfjsModulePath = process.env.HBS_PDFJS_MODULE_PATH;
    if (!pdfjsModulePath) throw new Error('missing_hbs_pdfjs_module_path');
    const pdfjsRequire = createRequire(pdfjsModulePath);
    pdfjsRequire.resolve('@napi-rs/canvas');
    pdfjs = await import(pathToFileURL(pdfjsModulePath).href);
    if (!pdfjs || typeof pdfjs.getDocument !== 'function') {
      throw new Error('pdfjs_get_document_not_callable');
    }
    const siblingWorkerPath = path.join(path.dirname(pdfjsModulePath), 'pdf.worker.mjs');
    if (pdfjs.GlobalWorkerOptions && fs.existsSync(siblingWorkerPath)) {
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(siblingWorkerPath).href;
    }
    const rootDir = path.resolve(path.dirname(pdfjsModulePath), '../..');
    const fontsDir = path.join(rootDir, 'standard_fonts');
    const cmapsDir = path.join(rootDir, 'cmaps');
    const wasmDir = path.join(rootDir, 'wasm');
    if (fs.existsSync(fontsDir)) {
      standardFontDataUrl = pathToFileURL(fontsDir + path.sep).href;
    }
    if (fs.existsSync(cmapsDir)) {
      cMapUrl = pathToFileURL(cmapsDir + path.sep).href;
    }
    if (fs.existsSync(wasmDir)) {
      wasmUrl = pathToFileURL(wasmDir + path.sep).href;
    }
  } catch (err) {
    await sendFrame({
      type: 'boot_error',
      message: err && err.message ? String(err.message) : 'pdfjs_load_failed',
      code: err && err.code ? String(err.code) : undefined,
    }, EMPTY);
    process.exit(2);
    return;
  }

  sendFrame({
    type: 'ready',
    electron: Boolean(process.versions && process.versions.electron),
    node: process.version,
  }, EMPTY);

  function normalizeText(items) {
    const pieces = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.str !== 'string') continue;
      if (raw.str.length > 0) pieces.push(raw.str);
      if (raw.hasEOL === true) pieces.push('\\n');
      else if (raw.str.length > 0) pieces.push(' ');
    }
    return pieces
      .join('')
      .replace(/[ \\t]+\\n/gu, '\\n')
      .replace(/\\n{3,}/gu, '\\n\\n')
      .trim();
  }

  async function handleMessage(header, payload) {
    if (!header || typeof header !== 'object') return;
    if (header.op === 'cancel') {
      const target = active.get(header.id);
      if (target) {
        target.cancelled = true;
        try { void target.loadingTask.destroy().catch(() => undefined); } catch {}
      }
      return;
    }
    const id = header.id;
    const state = { cancelled: false, loadingTask: null };
    try {
      if (header.op !== 'prepare_pdf') {
        await sendFrame({
          type: 'response',
          id,
          ok: false,
          errorKind: 'protocol_error',
          message: 'unknown_pdf_worker_op',
        }, EMPTY);
        return;
      }

      const targetScale = typeof header.targetScale === 'number' ? header.targetScale : ${DEFAULT_TARGET_SCALE};
      const maxDimensionPx = typeof header.maxDimensionPx === 'number' ? header.maxDimensionPx : ${DEFAULT_MAX_DIMENSION_PX};
      const maxPages = typeof header.maxPages === 'number' ? header.maxPages : undefined;

      if (!Number.isFinite(targetScale) || targetScale <= 0) {
        throw new Error('pdf_invalid_target_scale');
      }
      if (!Number.isFinite(maxDimensionPx) || maxDimensionPx < 1) {
        throw new Error('pdf_invalid_max_dimension');
      }
      const effectiveMaxDimensionPx = Math.max(1, Math.floor(maxDimensionPx));

      const dataCopy = new Uint8Array(payload.byteLength);
      dataCopy.set(payload);
      const loadingTask = pdfjs.getDocument({
        data: dataCopy,
        disableWorker: true,
        isEvalSupported: false,
        useSystemFonts: true,
        verbosity: 0,
        ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
        ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
        ...(wasmUrl ? { wasmUrl } : {}),
      });
      state.loadingTask = loadingTask;
      active.set(id, state);

      try {
        const doc = await loadingTask.promise;
        if (state.cancelled) return;
        const pageCount = doc.numPages;
        if (!Number.isInteger(pageCount) || pageCount < 1) {
          await sendFrame({
            type: 'response',
            id,
            ok: false,
            errorKind: 'pdf_preparation_failed',
            message: 'pdf_empty_pages',
          }, EMPTY);
          return;
        }
        if (maxPages !== undefined && pageCount > maxPages) {
          await sendFrame({
            type: 'response',
            id,
            ok: false,
            errorKind: 'pdf_page_limit_exceeded',
            pageCount,
            maxPages,
          }, EMPTY);
          return;
        }

        const pages = [];
        for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
          if (state.cancelled) return;
          const page = await doc.getPage(pageNumber);
          try {
            const baseViewport = page.getViewport({ scale: 1 });
            if (
              !Number.isFinite(baseViewport.width)
              || !Number.isFinite(baseViewport.height)
              || baseViewport.width <= 0
              || baseViewport.height <= 0
            ) {
              throw new Error('pdf_invalid_page_dimensions');
            }
            const longestSide = Math.max(baseViewport.width, baseViewport.height);
            const preliminaryScale = Math.min(targetScale, effectiveMaxDimensionPx / longestSide);
            if (!Number.isFinite(preliminaryScale) || preliminaryScale <= 0) {
              throw new Error('pdf_invalid_page_dimensions');
            }
            const width = Math.min(
              effectiveMaxDimensionPx,
              Math.max(1, Math.round(baseViewport.width * preliminaryScale)),
            );
            const height = Math.min(
              effectiveMaxDimensionPx,
              Math.max(1, Math.round(baseViewport.height * preliminaryScale)),
            );
            const scale = Math.min(
              preliminaryScale,
              width / baseViewport.width,
              height / baseViewport.height,
            );
            const viewport = page.getViewport({ scale });

            const canvasAndContext = doc.canvasFactory.create(width, height);
            try {
              canvasAndContext.context.save();
              canvasAndContext.context.fillStyle = '#ffffff';
              canvasAndContext.context.fillRect(0, 0, width, height);
              canvasAndContext.context.restore();

              await page.render({
                canvasContext: canvasAndContext.context,
                canvas: canvasAndContext.canvas,
                viewport,
              }).promise;
              if (state.cancelled) return;

              const pngBytes = canvasAndContext.canvas.toBuffer('image/png');
              if (!pngBytes || pngBytes.byteLength < 8) {
                throw new Error('pdf_page_png_encode_empty');
              }
              const pngBase64 = pngBytes.toString('base64');
              pngBytes.fill(0);

              const textContent = await page.getTextContent();
              const extractedText = normalizeText(
                Array.isArray(textContent && textContent.items) ? textContent.items : [],
              );
              pages.push({ pageNumber, width, height, pngBase64, extractedText });
            } finally {
              try { doc.canvasFactory.destroy(canvasAndContext); } catch {}
            }
          } finally {
            try { page.cleanup(); } catch {}
          }
        }

        const encodedResult = Buffer.from(JSON.stringify({ pageCount, pages }), 'utf8');
        await sendFrame({ type: 'response', id, ok: true }, encodedResult);
      } finally {
        active.delete(id);
        await loadingTask.destroy().catch(() => undefined);
      }
    } catch (err) {
      if (!state.cancelled) {
        await sendFrame({
          type: 'response',
          id,
          ok: false,
          errorKind: 'pdf_preparation_failed',
          message: err && err.message ? String(err.message) : 'pdf_preparation_failed',
        }, EMPTY);
      }
    } finally {
      if (payload.byteLength > 0) payload.fill(0);
    }
  }

  const chunks = [];
  let buffered = 0;

  function consumeBytes(length) {
    if (length === 0) return EMPTY;
    if (chunks.length === 1 && chunks[0].byteLength === length) {
      buffered = 0;
      return chunks.shift();
    }
    const out = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const head = chunks[0];
      const take = Math.min(head.byteLength, length - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      if (take === head.byteLength) chunks.shift();
      else chunks[0] = head.subarray(take);
    }
    buffered -= length;
    return out;
  }

  function drainFrames() {
    while (buffered >= 8) {
      const prefix = chunks[0].byteLength >= 8 ? chunks[0] : Buffer.concat(chunks, 8);
      const headerLen = prefix.readUInt32BE(0);
      const payloadLen = prefix.readUInt32BE(4);
      if (headerLen === 0 || headerLen > ${MAX_HEADER_BYTES}) {
        process.exit(3);
        return;
      }
      const total = 8 + headerLen + payloadLen;
      if (buffered < total) return;
      consumeBytes(8);
      const headerBytes = consumeBytes(headerLen);
      const payloadBytes = consumeBytes(payloadLen);
      let header;
      try {
        header = JSON.parse(headerBytes.toString('utf8'));
      } catch {
        if (payloadBytes.byteLength > 0) payloadBytes.fill(0);
        process.exit(3);
        return;
      }
      void handleMessage(header, payloadBytes);
    }
  }

  process.stdin.on('data', (chunk) => {
    chunks.push(chunk);
    buffered += chunk.byteLength;
    drainFrames();
  });
  process.stdin.on('end', () => {
    writeChain.finally(() => process.exit(0));
  });
})().catch(() => process.exit(2));`

class PdfFrameReader {
  readonly #chunks: Buffer[] = []
  #buffered = 0

  push(chunk: Buffer, onFrame: (header: Record<string, unknown>, payload: Buffer) => void): void {
    this.#chunks.push(chunk)
    this.#buffered += chunk.byteLength
    while (this.#buffered >= 8) {
      const prefix = this.#chunks[0]!.byteLength >= 8
        ? this.#chunks[0]!
        : Buffer.concat(this.#chunks, 8)
      const headerLen = prefix.readUInt32BE(0)
      const payloadLen = prefix.readUInt32BE(4)
      if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
        throw new Error('pdf_isolated_worker_invalid_frame')
      }
      const total = 8 + headerLen + payloadLen
      if (this.#buffered < total) return
      this.#consume(8)
      const headerBytes = this.#consume(headerLen)
      const payloadBytes = this.#consume(payloadLen)
      const parsed: unknown = JSON.parse(headerBytes.toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (payloadBytes.byteLength > 0) payloadBytes.fill(0)
        throw new Error('pdf_isolated_worker_invalid_header')
      }
      onFrame(parsed as Record<string, unknown>, payloadBytes)
    }
  }

  clear(): void {
    for (const chunk of this.#chunks) chunk.fill(0)
    this.#chunks.length = 0
    this.#buffered = 0
  }

  #consume(length: number): Buffer {
    if (length === 0) return EMPTY_BUFFER
    if (this.#chunks.length === 1 && this.#chunks[0]!.byteLength === length) {
      this.#buffered = 0
      return this.#chunks.shift()!
    }
    const out = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const head = this.#chunks[0]!
      const take = Math.min(head.byteLength, length - offset)
      head.copy(out, offset, 0, take)
      offset += take
      if (take === head.byteLength) this.#chunks.shift()
      else this.#chunks[0] = head.subarray(take)
    }
    this.#buffered -= length
    return out
  }
}

interface PendingPdfRequest {
  readonly id: number
  readonly resolve: (value: { header: Record<string, unknown>; payload: Buffer }) => void
  readonly reject: (error: unknown) => void
  cancelled: boolean
}

type IsolatedChild = ChildProcessByStdio<Writable, Readable, Readable>

export function createIsolatedPdfRasterClient(
  options: IsolatedPdfRasterClientOptions = {},
): IsolatedPdfRasterClient {
  const resolveLaunchSpec = options.resolveLaunchSpec ?? (() => resolveLinuxVanillaNodeLaunchSpec())
  const resolvePdfjsPath = options.resolvePdfjsModulePath ?? defaultResolvePdfjsModulePath
  let activeSessionPromise: Promise<WorkerSession> | null = null
  let nextRequestId = 1
  let disposed = false

  interface WorkerSession {
    sendRequest(
      header: Record<string, unknown>,
      payload: Buffer,
      signal?: AbortSignal,
    ): Promise<{ header: Record<string, unknown>; payload: Buffer }>
    close(): void
  }

  function updateRefState(child: IsolatedChild, shouldRef: boolean): void {
    if (shouldRef) {
      child.ref()
      ;(child.stdout as unknown as { ref?: () => void }).ref?.()
    } else {
      child.unref()
      ;(child.stdin as unknown as { unref?: () => void }).unref?.()
      ;(child.stdout as unknown as { unref?: () => void }).unref?.()
      ;(child.stderr as unknown as { unref?: () => void }).unref?.()
    }
  }

  function startSession(): Promise<WorkerSession> {
    if (disposed) {
      return Promise.reject(new Error('pdf_isolated_client_disposed'))
    }
    if (activeSessionPromise) return activeSessionPromise

    const sessionPromise = new Promise<WorkerSession>((resolveReady, rejectReady) => {
      let launch: IsolatedSharpLaunchSpec
      let pdfjsModulePath: string
      try {
        launch = resolveLaunchSpec()
        pdfjsModulePath = resolvePdfjsPath()
      } catch (error) {
        rejectReady(error)
        return
      }

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HBS_PDFJS_MODULE_PATH: pdfjsModulePath,
      }
      delete childEnv.ELECTRON_RUN_AS_NODE
      delete childEnv.NODE_OPTIONS
      delete childEnv.HBS_ALLOW_ELECTRON_PDF_WORKER
      if (options.allowElectronWorkerForTesting) {
        childEnv.HBS_ALLOW_ELECTRON_PDF_WORKER = '1'
      }
      if (launch.env) {
        for (const [key, value] of Object.entries(launch.env)) {
          if (value === undefined) delete childEnv[key]
          else childEnv[key] = value
        }
      }

      const child = spawn(
        launch.command,
        [...launch.argsPrefix, '--no-warnings', '-e', PDF_ISOLATED_WORKER_SCRIPT],
        {
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )

      const pending = new Map<number, PendingPdfRequest>()
      const reader = new PdfFrameReader()
      let readySettled = false
      let closed = false
      let stderrTail = ''
      let writeChain = Promise.resolve()

      const onProcessExit = () => {
        try { child.kill() } catch { /* best-effort teardown */ }
      }
      process.once('exit', onProcessExit)

      const writeChunk = (chunk: Buffer): Promise<void> => new Promise((resolve, reject) => {
        child.stdin.write(chunk, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })

      const writeFrame = (header: Record<string, unknown>, payload: Buffer): Promise<void> => {
        const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
        const prefix = Buffer.allocUnsafe(8)
        prefix.writeUInt32BE(headerBytes.byteLength, 0)
        prefix.writeUInt32BE(payload.byteLength, 4)
        const next = writeChain.then(async () => {
          if (closed) throw new Error('pdf_isolated_worker_closed')
          await writeChunk(prefix)
          await writeChunk(headerBytes)
          if (payload.byteLength > 0) {
            await writeChunk(payload)
          }
        })
        writeChain = next.catch(() => undefined)
        return next
      }

      const failSession = (reason: Error) => {
        if (closed) return
        closed = true
        process.removeListener('exit', onProcessExit)
        if (activeSessionPromise === sessionPromise) {
          activeSessionPromise = null
        }
        reader.clear()
        try { child.kill() } catch { /* already dead */ }
        if (!readySettled) {
          readySettled = true
          rejectReady(reason)
        }
        for (const item of pending.values()) {
          if (!item.cancelled) {
            item.reject(reason)
          }
        }
        pending.clear()
      }

      const session: WorkerSession = {
        sendRequest(header, payload, signal) {
          signal?.throwIfAborted()
          if (closed) {
            return Promise.reject(new Error('pdf_isolated_worker_closed'))
          }
          const id = nextRequestId++
          return new Promise((resolve, reject) => {
            const entry: PendingPdfRequest = {
              id,
              cancelled: false,
              resolve: (result) => {
                cleanupAbort()
                resolve(result)
              },
              reject: (err) => {
                cleanupAbort()
                reject(err)
              },
            }
            const onAbort = () => {
              if (!pending.has(id)) return
              entry.cancelled = true
              pending.delete(id)
              if (pending.size === 0) updateRefState(child, false)
              void writeFrame({ op: 'cancel', id }, EMPTY_BUFFER).catch(() => undefined)
              reject(signal!.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))
            }
            const cleanupAbort = () => {
              signal?.removeEventListener('abort', onAbort)
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            pending.set(id, entry)
            updateRefState(child, true)
            void writeFrame({ ...header, id }, payload).catch((err) => {
              if (!pending.has(id)) return
              pending.delete(id)
              if (pending.size === 0) updateRefState(child, false)
              cleanupAbort()
              reject(err)
            })
          })
        },
        close() {
          failSession(new Error('pdf_isolated_worker_disposed'))
        },
      }

      child.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
      })

      child.stdout.on('data', (chunk: Buffer) => {
        try {
          reader.push(chunk, (header, payload) => {
            if (header.type === 'boot_error') {
              if (payload.byteLength > 0) payload.fill(0)
              const code = typeof header.code === 'string' ? `:${header.code}` : ''
              const msg = typeof header.message === 'string' ? `:${header.message}` : ''
              failSession(new PdfPreparationFailedError(`pdf_isolated_worker_boot_failed${code}${msg}`))
              return
            }
            if (header.type === 'ready') {
              if (payload.byteLength > 0) payload.fill(0)
              if (header.electron === true && !options.allowElectronWorkerForTesting) {
                failSession(new PdfPreparationFailedError('pdf_isolated_worker_must_not_be_electron'))
                return
              }
              if (!readySettled) {
                readySettled = true
                updateRefState(child, pending.size > 0)
                resolveReady(session)
              }
              return
            }
            if (header.type === 'response' && typeof header.id === 'number') {
              const entry = pending.get(header.id)
              pending.delete(header.id)
              if (pending.size === 0 && readySettled && !closed) {
                updateRefState(child, false)
              }
              if (!entry || entry.cancelled) {
                if (payload.byteLength > 0) payload.fill(0)
                return
              }
              entry.resolve({ header, payload })
              return
            }
            if (payload.byteLength > 0) payload.fill(0)
          })
        } catch (error) {
          failSession(error instanceof Error ? error : new Error(String(error)))
        }
      })

      child.once('error', (error) => {
        failSession(error)
      })

      child.once('close', (code, signalName) => {
        const detail = signalName ? `signal:${signalName}` : `code:${String(code ?? 'unknown')}`
        const tailHint = stderrTail.trim() ? `:${stderrTail.trim().slice(0, 200)}` : ''
        failSession(new PdfPreparationFailedError(`pdf_isolated_worker_exited:${detail}${tailHint}`))
      })
    })

    activeSessionPromise = sessionPromise
    return sessionPromise
  }

  return {
    async preparePdf(buffer, requestOptions = {}) {
      requestOptions.signal?.throwIfAborted()
      if (!hasPdfMagicHeader(buffer)) {
        throw new PdfPreparationFailedError('pdf_header_invalid')
      }
      const session = await startSession()
      const { header, payload } = await session.sendRequest(
        {
          op: 'prepare_pdf',
          ...(requestOptions.maxPages !== undefined ? { maxPages: requestOptions.maxPages } : {}),
          ...(requestOptions.maxDimensionPx !== undefined ? { maxDimensionPx: requestOptions.maxDimensionPx } : {}),
          ...(requestOptions.targetScale !== undefined ? { targetScale: requestOptions.targetScale } : {}),
        },
        buffer,
        requestOptions.signal,
      )
      try {
        requestOptions.signal?.throwIfAborted()
        if (header.ok !== true) {
          if (
            header.errorKind === 'pdf_page_limit_exceeded'
            && typeof header.pageCount === 'number'
            && typeof header.maxPages === 'number'
          ) {
            throw new PdfPageLimitExceededError(header.pageCount, header.maxPages)
          }
          throw new PdfPreparationFailedError(
            typeof header.message === 'string' ? header.message : 'pdf_preparation_failed',
          )
        }
        const decoded: unknown = JSON.parse(payload.toString('utf8'))
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw new PdfPreparationFailedError('pdf_worker_invalid_payload')
        }
        const record = decoded as { pageCount?: unknown; pages?: unknown }
        if (typeof record.pageCount !== 'number' || !Array.isArray(record.pages)) {
          throw new PdfPreparationFailedError('pdf_worker_invalid_payload')
        }
        return {
          pageCount: record.pageCount,
          pages: record.pages as PreparedPdfPage[],
        }
      } finally {
        if (payload.byteLength > 0) payload.fill(0)
      }
    },

    dispose() {
      disposed = true
      const current = activeSessionPromise
      activeSessionPromise = null
      if (current) {
        void current.then(session => session.close(), () => undefined)
      }
    },
  }
}

let linuxElectronPdfClient: IsolatedPdfRasterClient | undefined

function shouldIsolatePdfFromElectron(): boolean {
  return process.platform === 'linux' && Boolean(process.versions.electron)
}

function getLinuxElectronPdfClient(): IsolatedPdfRasterClient {
  if (!linuxElectronPdfClient) {
    linuxElectronPdfClient = createIsolatedPdfRasterClient()
  }
  return linuxElectronPdfClient
}

export async function preparePdfDocumentForProvider(
  buffer: Buffer,
  options: PreparePdfOptions = {},
): Promise<PreparedPdfDocument> {
  options.signal?.throwIfAborted()
  if (!hasPdfMagicHeader(buffer)) {
    throw new PdfPreparationFailedError('pdf_header_invalid')
  }
  if (shouldIsolatePdfFromElectron()) {
    return await getLinuxElectronPdfClient().preparePdf(buffer, options)
  }
  const pdfjsModulePath = defaultResolvePdfjsModulePath()
  return await renderPdfInProcess(buffer, pdfjsModulePath, options)
}
