// SPDX-License-Identifier: MPL-2.0
import { utf8ByteLength } from '../runtime/utf8'

/** Fractions of the frozen source frame, independent of device scale and letterboxing. */
export type ReviewRegion = Readonly<{ x: number; y: number; width: number; height: number }>

export function readReviewRegion(raw: unknown): ReviewRegion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const fields = Object.getOwnPropertyDescriptors(raw)
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(key => {
    const n: unknown = fields[key]?.value
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : NaN
  })
  return width > 0 && height > 0 && x + width <= 1 && y + height <= 1 ? { x, y, width, height } : null
}

/** A scene bookmark carries no file authority, preview URLs or resource bytes. */
export interface ChatSceneLocation {
  revision: string
  bundleRevision: string
  region?: ReviewRegion
  view: 'perspective' | 'front' | 'right' | 'top' | 'quad'
  eye: [number, number, number]
  target: [number, number, number]
  zoom: number
  node: number
  clip: number
  time: number
  wire: boolean
}

function readScene(value: unknown): ChatSceneLocation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const fields = Object.getOwnPropertyDescriptors(value)
  const get = (key: string): unknown => fields[key]?.value
  const vector = (key: string): [number, number, number] | null => {
    const v = get(key)
    if (!Array.isArray(v) || v.length !== 3) return null
    const axes = [0, 1, 2].map(index => Object.getOwnPropertyDescriptor(v, index)?.value)
    return axes.every(Number.isFinite) ? [axes[0], axes[1], axes[2]] : null
  }
  const revision = get('revision'), bundleRevision = get('bundleRevision'), view = get('view')
  const eye = vector('eye'), target = vector('target'), zoom = get('zoom')
  const node = get('node'), clip = get('clip'), time = get('time'), wire = get('wire')
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)
    || typeof bundleRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(bundleRevision)
    || (view !== 'perspective' && view !== 'front' && view !== 'right' && view !== 'top' && view !== 'quad')
    || !eye || !target || eye.every((n, i) => n === target[i])
    || typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0
    || typeof node !== 'number' || !Number.isSafeInteger(node) || node < -1
    || typeof clip !== 'number' || !Number.isSafeInteger(clip) || clip < -1
    || typeof time !== 'number' || !Number.isFinite(time) || time < 0 || typeof wire !== 'boolean') return null
  const region = get('region') === undefined ? undefined : readReviewRegion(get('region'))
  if (region === null) return null
  return { revision, bundleRevision, ...(region && { region }), view, eye, target, zoom, node, clip, time, wire }
}

export interface ChatMediaLocation {
  readonly artifactId: string
  readonly revision: string
  readonly kind: 'audio' | 'video'
  readonly region?: ReviewRegion
  readonly startSec: number
  readonly endSec?: number
}

function readMediaLocation(value: unknown): ChatMediaLocation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const fields = Object.getOwnPropertyDescriptors(value)
  if (Object.values(fields).some(field => !('value' in field))) return null
  const artifactId: unknown = fields.artifactId?.value
  const revision: unknown = fields.revision?.value
  const kind: unknown = fields.kind?.value
  const startSec: unknown = fields.startSec?.value
  const endSec: unknown = fields.endSec?.value
  if (typeof artifactId !== 'string' || !artifactId.trim() || typeof revision !== 'string' || !revision.trim()
    || (kind !== 'audio' && kind !== 'video') || typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < 0
    || (endSec !== undefined && (typeof endSec !== 'number' || !Number.isFinite(endSec) || endSec <= startSec))) return null
  const region = fields.region?.value === undefined ? undefined : readReviewRegion(fields.region.value)
  if (region === null || (region && kind !== 'video')) return null
  return { artifactId, revision, kind, ...(region && { region }), startSec, ...(endSec !== undefined ? { endSec } : {}) }
}

/** A retained reference names an attachment slot in the quoted message, never a file or preview URL. */
export function readStoredMediaLocation(value: unknown): ChatMediaLocation | null {
  const media = readMediaLocation(value)
  if (!media || !/^attachment:(?:0|[1-9]\d*)$/u.test(media.artifactId)
    || !Number.isSafeInteger(Number(media.artifactId.slice('attachment:'.length)))
    || !/^sha256:[a-f0-9]{64}$/u.test(media.revision)) return null
  return media
}

/** Navigation description only. It never grants filesystem access. */
export interface ChatAttachmentSource {
  readonly workspacePath: string
  readonly relativePath: string
  /** A time reference is never an attachment or a request for model review. */
  readonly media?: ChatMediaLocation
  readonly scene?: ChatSceneLocation
  readonly startLine?: number
  readonly endLine?: number
  /** Stable Documents provenance; it never grants access to the workspace. */
  readonly document?: Readonly<{ workspaceId: string; documentId: string; referenceId: string }>
}

export interface ChatFileMetadata {
  readonly source: ChatAttachmentSource
  readonly name: string
  readonly byteLength: number
  readonly revision?: string
  readonly mimeType: string
  readonly isText: boolean
}

export const CHAT_FILE_METADATA_CHANNEL = 'chat:files:metadata'
export const CHAT_FILE_CAPTURE_ATTACHMENT_CHANNEL = 'chat:files:capture-attachment'
export const CHAT_FILE_CAPTURE_LOCAL_CHANNEL = 'chat:files:capture-local'
export const CHAT_DIRECTORY_CAPTURE_LOCAL_CHANNEL = 'chat:files:capture-local-directory'
export const CHAT_SELECT_DIRECTORIES_CHANNEL = 'chat:files:select-directories'
export const CHAT_WORKSPACE_DIRECTORY_QUOTE_CHANNEL = 'chat:files:capture-workspace-directory'
export const CHAT_USER_TURN_ATTACHMENT_SOURCES_METADATA_KEY = 'hbsUserTurnAttachmentSourcesV1'
// Same path budget as the existing captured workspace context contract.
export const CHAT_ATTACHMENT_SOURCE_PATH_MAX_BYTES = 32 * 1024

export function readChatAttachmentSource(value: unknown): ChatAttachmentSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (!descriptors.workspacePath || !descriptors.relativePath) return null
  for (const descriptor of Object.values(descriptors)) {
    if (!('value' in descriptor)) return null
  }
  const source: Record<string, string> = {}
  for (const key of ['workspacePath', 'relativePath']) {
    const descriptor = descriptors[key]
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string'
      || !descriptor.value.trim() || /[\0\r\n]/u.test(descriptor.value)
      || utf8ByteLength(descriptor.value) > CHAT_ATTACHMENT_SOURCE_PATH_MAX_BYTES) return null
    source[key] = descriptor.value
  }
  if (!/^(?:[A-Za-z]:[\\/]|[\\/]{2}|\/)/u.test(source.workspacePath)) return null
  const range: { startLine?: number; endLine?: number } = {}
  for (const key of ['startLine', 'endLine'] as const) {
    const descriptor = descriptors[key]
    if (!descriptor || descriptor.value === undefined || descriptor.value === null) continue
    if (!Number.isSafeInteger(descriptor.value) || descriptor.value < 1) return null
    range[key] = descriptor.value
  }
  if (range.endLine !== undefined && (range.startLine === undefined || range.endLine < range.startLine)) return null
  let document: ChatAttachmentSource['document']
  if (descriptors.document && descriptors.document.value !== undefined && descriptors.document.value !== null) {
    const descriptor = descriptors.document
    if (!descriptor.value || typeof descriptor.value !== 'object' || Array.isArray(descriptor.value)) return null
    const docProto = Object.getPrototypeOf(descriptor.value)
    if (docProto !== Object.prototype && docProto !== null) return null
    const values = Object.getOwnPropertyDescriptors(descriptor.value)
    for (const inner of Object.values(values)) {
      if (!('value' in inner)) return null
    }
    if (!['workspaceId', 'documentId', 'referenceId'].every(key => values[key] && 'value' in values[key] && typeof values[key].value === 'string' && values[key].value.trim())) return null
    document = { workspaceId: values.workspaceId.value, documentId: values.documentId.value, referenceId: values.referenceId.value }
  }
  const media = descriptors.media?.value == null ? undefined : readMediaLocation(descriptors.media.value)
  const scene = descriptors.scene?.value == null ? undefined : readScene(descriptors.scene.value)
  if (media === null || scene === null || (scene && media) || ((media || scene) && (document || range.startLine))) return null
  return { workspacePath: source.workspacePath, relativePath: source.relativePath, ...range, ...(scene ? { scene } : {}), ...(media ? { media } : {}), ...(document ? { document } : {}) }
}
