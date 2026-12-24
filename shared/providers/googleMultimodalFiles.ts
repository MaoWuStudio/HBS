// SPDX-License-Identifier: MPL-2.0
import { readChatStoredFile, type ChatStoredFile } from '../chat/chatStoredFile'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import { normalizeCanonicalModelSlug } from './modelIdentity'

export const HBS_STORED_FILE_CONTENT_URL_ORIGIN = 'hongbaoshu://stored-file/' as const

export type GoogleMultimodalFileCategory =
  | 'paginated_document'
  | 'spreadsheet'
  | 'csv_document'
  | 'audio'
  | 'video'

export type NormalizedMultimodalDocumentLayer = 'page_image' | 'page_text'
export type NormalizedMultimodalSpreadsheetLayer = 'data' | 'formulas' | 'visual'
export type NormalizedMultimodalVideoLayer = 'frames' | 'audio' | 'transcript'
export type NormalizedMultimodalVideoProcessing = 'auto' | 'static' | 'agentic'

export interface NormalizedMultimodalPageSlice {
  readonly startPage?: number
  readonly endPage?: number
  readonly contentLayers?: readonly NormalizedMultimodalDocumentLayer[]
}

export interface NormalizedMultimodalSpreadsheetSlice {
  readonly sheetIndex?: number
  readonly visibleCells?: string
  readonly contentLayers?: readonly NormalizedMultimodalSpreadsheetLayer[]
}

export interface NormalizedMultimodalMediaClipSlice {
  readonly startOffsetSeconds?: number
  readonly endOffsetSeconds?: number
}

export interface NormalizedMultimodalVideoSlice extends NormalizedMultimodalMediaClipSlice {
  readonly fps?: number
  readonly processing?: NormalizedMultimodalVideoProcessing
  readonly contentLayers?: readonly NormalizedMultimodalVideoLayer[]
}

export interface NormalizedMultimodalFileSlice {
  readonly pages?: Readonly<NormalizedMultimodalPageSlice>
  readonly spreadsheet?: Readonly<NormalizedMultimodalSpreadsheetSlice>
  readonly audio?: Readonly<NormalizedMultimodalMediaClipSlice>
  readonly video?: Readonly<NormalizedMultimodalVideoSlice>
}

export interface ClassifiedGoogleMultimodalFile {
  readonly mimeType: string
  readonly category: GoogleMultimodalFileCategory
}

// The Developer API's document limit applies even when using the Files API.
// Vertex's migrated endpoints admit larger files. A 2.5 model name alone
// cannot identify migration status, so leave ambiguous cases to the endpoint.
// https://ai.google.dev/gemini-api/docs/document-processing
// https://docs.cloud.google.com/gemini/platform/models/capabilities/document-understanding
export function assertGoogleDocumentSize(
  route: Readonly<{ apiProvider?: string; model?: string }>,
  file: ClassifiedGoogleMultimodalFile,
  byteLength: number,
  name: string,
): void {
  if (byteLength <= 50 * 1024 * 1024) return
  const provider = route.apiProvider?.trim().toLowerCase()
  const developerDocument = provider === 'google' && (file.category === 'paginated_document' || file.category === 'spreadsheet')
  const legacyVertexPdf = provider === 'google-vertex' && file.mimeType === 'application/pdf'
    && ['gemini-3.1-pro-preview-customtools', 'gemini-2.5-flash-image'].includes(normalizeCanonicalModelSlug(route.model))
  if (developerDocument || legacyVertexPdf) {
    throw new Error(`Document "${name}" is ${byteLength} bytes, exceeding the 50 MB per-document limit for this Google endpoint.`)
  }
}

const EXTENSION_MIME_BY_SUFFIX: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mp3',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.m4a': 'audio/m4a',
  '.mp4': 'video/mp4',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpg',
  '.mov': 'video/mov',
  '.avi': 'video/avi',
  '.flv': 'video/x-flv',
  '.webm': 'video/webm',
  '.wmv': 'video/wmv',
  '.3gp': 'video/3gpp',
  '.3gpp': 'video/3gpp',
})

const PAGINATED_DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
])

const SPREADSHEET_MIME_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
])

const AUDIO_MIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/mp3': 'audio/mp3',
  'audio/mpeg': 'audio/mpeg',
  'audio/aiff': 'audio/aiff',
  'audio/x-aiff': 'audio/aiff',
  'audio/aac': 'audio/aac',
  'audio/ogg': 'audio/ogg',
  'audio/opus': 'audio/opus',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
  'audio/mp4': 'audio/m4a',
  'audio/x-m4a': 'audio/m4a',
  'audio/m4a': 'audio/m4a',
  'audio/webm': 'audio/webm',
  'audio/l16': 'audio/l16',
  'audio/alaw': 'audio/alaw',
  'audio/mulaw': 'audio/mulaw',
})

const VIDEO_MIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'video/mp4': 'video/mp4',
  'video/mpeg': 'video/mpeg',
  'video/mov': 'video/mov',
  'video/quicktime': 'video/mov',
  'video/avi': 'video/avi',
  'video/x-msvideo': 'video/avi',
  'video/x-flv': 'video/x-flv',
  'video/mpg': 'video/mpg',
  'video/webm': 'video/webm',
  'video/wmv': 'video/wmv',
  'video/x-ms-wmv': 'video/wmv',
  'video/3gpp': 'video/3gpp',
})

function extractLowerExtension(fileName?: string): string | undefined {
  if (typeof fileName !== 'string') return undefined
  const trimmed = fileName.trim()
  const dot = trimmed.lastIndexOf('.')
  if (dot < 0 || dot === trimmed.length - 1) return undefined
  return trimmed.slice(dot).toLowerCase()
}

export function classifyGoogleMultimodalFileMimeType(
  rawMimeType?: string | null,
  fileName?: string,
): ClassifiedGoogleMultimodalFile | null {
  const normalizedRaw = typeof rawMimeType === 'string'
    ? rawMimeType.split(';')[0]!.trim().toLowerCase()
    : ''
  const ext = extractLowerExtension(fileName)
  const fromExt = ext ? EXTENSION_MIME_BY_SUFFIX[ext] : undefined
  const candidate = (!normalizedRaw || normalizedRaw === 'application/octet-stream' || normalizedRaw === 'application/zip' || normalizedRaw === 'application/x-zip-compressed')
    ? (fromExt ?? normalizedRaw)
    : normalizedRaw

  if (!candidate) return null
  if (PAGINATED_DOCUMENT_MIME_TYPES.has(candidate)) {
    return Object.freeze({ mimeType: candidate, category: 'paginated_document' })
  }
  if (SPREADSHEET_MIME_TYPES.has(candidate)) {
    return Object.freeze({ mimeType: candidate, category: 'spreadsheet' })
  }
  if (candidate === 'text/csv' || (candidate === 'text/plain' && ext === '.csv')) {
    return Object.freeze({ mimeType: 'text/csv', category: 'csv_document' })
  }
  const audioMime = AUDIO_MIME_ALIASES[candidate]
  if (audioMime) {
    return Object.freeze({ mimeType: audioMime, category: 'audio' })
  }
  const videoMime = VIDEO_MIME_ALIASES[candidate]
  if (videoMime) {
    return Object.freeze({ mimeType: videoMime, category: 'video' })
  }
  return null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && !allowed.has(key)) {
      throw new TypeError(`${label} contains unsupported field "${key}".`)
    }
  }
}

function parseOptionalPositiveInt(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a 1-indexed positive integer.`)
  }
  return value
}

function parseOptionalNonNegativeSeconds(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative number of seconds.`)
  }
  return value
}

function parseLayerArray<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  label: string,
): readonly T[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty array.`)
  }
  const seen = new Set<T>()
  const out: T[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !allowed.has(item as T)) {
      throw new TypeError(`${label}[${index}] is not a supported content layer.`)
    }
    const typed = item as T
    if (!seen.has(typed)) {
      seen.add(typed)
      out.push(typed)
    }
  }
  return Object.freeze(out)
}

const SLICE_KEYS = new Set(['pages', 'spreadsheet', 'audio', 'video'])
const PAGES_KEYS = new Set(['start_page', 'end_page', 'content_layers', 'startPage', 'endPage', 'contentLayers'])
const SPREADSHEET_KEYS = new Set(['sheet_index', 'visible_cells', 'content_layers', 'sheetIndex', 'visibleCells', 'contentLayers'])
const AUDIO_KEYS = new Set(['start_offset_seconds', 'end_offset_seconds', 'startOffsetSeconds', 'endOffsetSeconds'])
const VIDEO_KEYS = new Set([
  'start_offset_seconds',
  'end_offset_seconds',
  'startOffsetSeconds',
  'endOffsetSeconds',
  'fps',
  'processing',
  'content_layers',
  'contentLayers',
])

const DOC_LAYERS = new Set<NormalizedMultimodalDocumentLayer>(['page_image', 'page_text'])
const SHEET_LAYERS = new Set<NormalizedMultimodalSpreadsheetLayer>(['data', 'formulas', 'visual'])
const VIDEO_LAYERS = new Set<NormalizedMultimodalVideoLayer>(['frames', 'audio', 'transcript'])

/**
 * Validates model/tool `slice` input (accepting snake_case tool arguments or
 * camelCase Core slice fields) and checks compatibility with the file's MIME category.
 */
export function parseGoogleMultimodalSliceInput(
  rawSlice: unknown,
  category: GoogleMultimodalFileCategory,
): Readonly<NormalizedMultimodalFileSlice> | undefined {
  if (rawSlice === undefined) return undefined
  if (!isPlainRecord(rawSlice)) {
    throw new TypeError('slice must be an object.')
  }
  assertAllowedKeys(rawSlice, SLICE_KEYS, 'slice')

  let pages: Readonly<NormalizedMultimodalPageSlice> | undefined
  if (rawSlice.pages !== undefined) {
    if (category !== 'paginated_document') {
      throw new TypeError(`slice.pages applies only to paginated documents (PDF, Word, PowerPoint, OpenDocument text/presentation), not ${category}.`)
    }
    if (!isPlainRecord(rawSlice.pages)) throw new TypeError('slice.pages must be an object.')
    assertAllowedKeys(rawSlice.pages, PAGES_KEYS, 'slice.pages')
    const startPage = parseOptionalPositiveInt(rawSlice.pages.start_page ?? rawSlice.pages.startPage, 'slice.pages.start_page')
    const endPage = parseOptionalPositiveInt(rawSlice.pages.end_page ?? rawSlice.pages.endPage, 'slice.pages.end_page')
    if (startPage !== undefined && endPage !== undefined && endPage < startPage) {
      throw new TypeError('slice.pages.end_page must be greater than or equal to start_page.')
    }
    const contentLayers = parseLayerArray(
      rawSlice.pages.content_layers ?? rawSlice.pages.contentLayers,
      DOC_LAYERS,
      'slice.pages.content_layers',
    )
    if (startPage !== undefined || endPage !== undefined || contentLayers !== undefined) {
      pages = Object.freeze({
        ...(startPage === undefined ? {} : { startPage }),
        ...(endPage === undefined ? {} : { endPage }),
        ...(contentLayers === undefined ? {} : { contentLayers }),
      })
    }
  }

  let spreadsheet: Readonly<NormalizedMultimodalSpreadsheetSlice> | undefined
  if (rawSlice.spreadsheet !== undefined) {
    if (category !== 'spreadsheet') {
      throw new TypeError(`slice.spreadsheet applies only to spreadsheets (.xlsx, .xls, .ods), not ${category}.`)
    }
    if (!isPlainRecord(rawSlice.spreadsheet)) throw new TypeError('slice.spreadsheet must be an object.')
    assertAllowedKeys(rawSlice.spreadsheet, SPREADSHEET_KEYS, 'slice.spreadsheet')
    const sheetIndex = parseOptionalPositiveInt(
      rawSlice.spreadsheet.sheet_index ?? rawSlice.spreadsheet.sheetIndex,
      'slice.spreadsheet.sheet_index',
    )
    const rawCells = rawSlice.spreadsheet.visible_cells ?? rawSlice.spreadsheet.visibleCells
    let visibleCells: string | undefined
    if (rawCells !== undefined) {
      if (typeof rawCells !== 'string' || !rawCells.trim()) {
        throw new TypeError('slice.spreadsheet.visible_cells must be a non-empty A1 range string (e.g. "A1:D20").')
      }
      visibleCells = rawCells.trim()
    }
    const contentLayers = parseLayerArray(
      rawSlice.spreadsheet.content_layers ?? rawSlice.spreadsheet.contentLayers,
      SHEET_LAYERS,
      'slice.spreadsheet.content_layers',
    )
    if (sheetIndex !== undefined || visibleCells !== undefined || contentLayers !== undefined) {
      spreadsheet = Object.freeze({
        ...(sheetIndex === undefined ? {} : { sheetIndex }),
        ...(visibleCells === undefined ? {} : { visibleCells }),
        ...(contentLayers === undefined ? {} : { contentLayers }),
      })
    }
  }

  let audio: Readonly<NormalizedMultimodalMediaClipSlice> | undefined
  if (rawSlice.audio !== undefined) {
    if (category !== 'audio') {
      throw new TypeError(`slice.audio applies only to audio files, not ${category}.`)
    }
    if (!isPlainRecord(rawSlice.audio)) throw new TypeError('slice.audio must be an object.')
    assertAllowedKeys(rawSlice.audio, AUDIO_KEYS, 'slice.audio')
    const startOffsetSeconds = parseOptionalNonNegativeSeconds(
      rawSlice.audio.start_offset_seconds ?? rawSlice.audio.startOffsetSeconds,
      'slice.audio.start_offset_seconds',
    )
    const endOffsetSeconds = parseOptionalNonNegativeSeconds(
      rawSlice.audio.end_offset_seconds ?? rawSlice.audio.endOffsetSeconds,
      'slice.audio.end_offset_seconds',
    )
    if (endOffsetSeconds !== undefined && endOffsetSeconds <= 0) {
      throw new TypeError('slice.audio.end_offset_seconds must be positive.')
    }
    if (startOffsetSeconds !== undefined && endOffsetSeconds !== undefined && endOffsetSeconds <= startOffsetSeconds) {
      throw new TypeError('slice.audio.end_offset_seconds must be greater than start_offset_seconds.')
    }
    if (startOffsetSeconds !== undefined || endOffsetSeconds !== undefined) {
      audio = Object.freeze({
        ...(startOffsetSeconds === undefined ? {} : { startOffsetSeconds }),
        ...(endOffsetSeconds === undefined ? {} : { endOffsetSeconds }),
      })
    }
  }

  let video: Readonly<NormalizedMultimodalVideoSlice> | undefined
  if (rawSlice.video !== undefined) {
    if (category !== 'video') {
      throw new TypeError(`slice.video applies only to video files, not ${category}.`)
    }
    if (!isPlainRecord(rawSlice.video)) throw new TypeError('slice.video must be an object.')
    assertAllowedKeys(rawSlice.video, VIDEO_KEYS, 'slice.video')
    const startOffsetSeconds = parseOptionalNonNegativeSeconds(
      rawSlice.video.start_offset_seconds ?? rawSlice.video.startOffsetSeconds,
      'slice.video.start_offset_seconds',
    )
    const endOffsetSeconds = parseOptionalNonNegativeSeconds(
      rawSlice.video.end_offset_seconds ?? rawSlice.video.endOffsetSeconds,
      'slice.video.end_offset_seconds',
    )
    if (endOffsetSeconds !== undefined && endOffsetSeconds <= 0) {
      throw new TypeError('slice.video.end_offset_seconds must be positive.')
    }
    if (startOffsetSeconds !== undefined && endOffsetSeconds !== undefined && endOffsetSeconds <= startOffsetSeconds) {
      throw new TypeError('slice.video.end_offset_seconds must be greater than start_offset_seconds.')
    }
    let fps: number | undefined
    if (rawSlice.video.fps !== undefined) {
      if (typeof rawSlice.video.fps !== 'number' || !Number.isFinite(rawSlice.video.fps) || rawSlice.video.fps <= 0 || rawSlice.video.fps > 24) {
        throw new TypeError('slice.video.fps must be a number in (0, 24].')
      }
      fps = rawSlice.video.fps
    }
    let processing: NormalizedMultimodalVideoProcessing | undefined
    if (rawSlice.video.processing !== undefined) {
      if (
        rawSlice.video.processing !== 'auto'
        && rawSlice.video.processing !== 'static'
        && rawSlice.video.processing !== 'agentic'
      ) {
        throw new TypeError('slice.video.processing must be "auto", "static", or "agentic".')
      }
      processing = rawSlice.video.processing
    }
    const contentLayers = parseLayerArray(
      rawSlice.video.content_layers ?? rawSlice.video.contentLayers,
      VIDEO_LAYERS,
      'slice.video.content_layers',
    )
    if (
      (processing === 'auto' || processing === 'agentic')
      && (
        startOffsetSeconds !== undefined
        || endOffsetSeconds !== undefined
        || fps !== undefined
        || contentLayers !== undefined
      )
    ) {
      throw new TypeError(
        `slice.video.processing="${processing}" cannot be combined with static slicing fields (start_offset_seconds, end_offset_seconds, fps, content_layers).`,
      )
    }
    if (
      startOffsetSeconds !== undefined
      || endOffsetSeconds !== undefined
      || fps !== undefined
      || processing !== undefined
      || contentLayers !== undefined
    ) {
      video = Object.freeze({
        ...(startOffsetSeconds === undefined ? {} : { startOffsetSeconds }),
        ...(endOffsetSeconds === undefined ? {} : { endOffsetSeconds }),
        ...(fps === undefined ? {} : { fps }),
        ...(processing === undefined ? {} : { processing }),
        ...(contentLayers === undefined ? {} : { contentLayers }),
      })
    }
  }

  if (!pages && !spreadsheet && !audio && !video) return undefined
  return Object.freeze({
    ...(pages ? { pages } : {}),
    ...(spreadsheet ? { spreadsheet } : {}),
    ...(audio ? { audio } : {}),
    ...(video ? { video } : {}),
  })
}

/** Formats non-negative seconds into a ProtoJSON `google.protobuf.Duration` string (e.g. `"12.5s"`). */
export function formatGoogleDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError('Duration seconds must be a non-negative finite number.')
  }
  // Preserve sub-millisecond selections up to the nanosecond precision of
  // protobuf Duration. Never render a small value in exponential notation.
  const duration = seconds.toFixed(9).replace(/\.?0+$/u, '')
  return `${duration}s`
}

export function createHbsStoredFileContentUrl(file: Readonly<ChatStoredFile>, mediaReadRoute?: 'openai' | 'google'): string {
  const checked = readChatStoredFile(file)
  if (!checked) throw new TypeError('Invalid ChatStoredFile reference.')
  const hexDigest = checked.sha256.slice('sha256:'.length)
  const route = mediaReadRoute ? `&mediaReadRoute=${mediaReadRoute}` : ''
  return `${HBS_STORED_FILE_CONTENT_URL_ORIGIN}${checked.id}?byteLength=${checked.byteLength}&sha256=${hexDigest}${route}`
}

function readQueryParam(search: string, key: string): string | null {
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (!raw) return null
  for (const entry of raw.split('&')) {
    if (!entry) continue
    const eqIndex = entry.indexOf('=')
    const entryKey = eqIndex === -1 ? entry : entry.slice(0, eqIndex)
    const entryValue = eqIndex === -1 ? '' : entry.slice(eqIndex + 1)
    try {
      if (decodeURIComponent(entryKey) === key) {
        return decodeURIComponent(entryValue)
      }
    } catch {
      return null
    }
  }
  return null
}

/** A local callback reference may never turn into a whole-file upload on provider switch. */
export function readHbsStoredMediaRoute(rawUrl: string): 'openai' | 'google' | undefined {
  if (!parseHbsStoredFileContentUrl(rawUrl)) return undefined
  const route = readQueryParam(parseRuntimeUrl(rawUrl)!.search, 'mediaReadRoute')
  if (route === 'google' || route === 'openai') return route
  return undefined
}

export function parseHbsStoredFileContentUrl(rawUrl: string): ChatStoredFile | null {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith(HBS_STORED_FILE_CONTENT_URL_ORIGIN)) return null
  const parsed = parseRuntimeUrl(rawUrl)
  if (
    !parsed
    || parsed.protocol !== 'hongbaoshu:'
    || parsed.hostname !== 'stored-file'
    || parsed.port
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    return null
  }
  const id = parsed.pathname.replace(/^\/+/u, '')
  const byteLengthRaw = readQueryParam(parsed.search, 'byteLength')
  const sha256Hex = readQueryParam(parsed.search, 'sha256')
  if (!id || !byteLengthRaw || !/^\d+$/u.test(byteLengthRaw) || !sha256Hex) return null
  const byteLength = Number(byteLengthRaw)
  return readChatStoredFile({
    id,
    byteLength,
    sha256: `sha256:${sha256Hex.toLowerCase()}`,
  })
}
