// SPDX-License-Identifier: MPL-2.0
import { readChatAttachmentSource, type ChatAttachmentSource } from './chatAttachmentSource'
import { projectWebSourceUrl } from '../runtime/readback/webSourceUrl'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

export interface ChatWebReferenceSource {
  readonly kind: 'web'
  readonly url: string
  readonly title?: string
  readonly capturedAt?: number
  readonly selector?: string
  readonly rect?: Readonly<{ x: number; y: number; width: number; height: number }>
}

/** Local document URLs are provenance only; Browser Main still requires a native-picked grant to open one. */
export function projectChatWebReferenceUrl(value: unknown): string | undefined {
  const web = projectWebSourceUrl(value)
  if (web || typeof value !== 'string') return web
  try {
    const url = parseRuntimeUrl(value)
    return url?.protocol === 'file:' && !url.username && !url.password && url.pathname ? url.toString() : undefined
  } catch { return undefined }
}

/** Provenance and navigation only; neither branch grants access to its target. */
export type ChatReferenceSource = ChatAttachmentSource | ChatWebReferenceSource

export function isChatWebReferenceSource(source: ChatReferenceSource | null | undefined): source is ChatWebReferenceSource {
  return Boolean(source && 'kind' in source && source.kind === 'web')
}

function dataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const result: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null
    const descriptor = descriptors[key]
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null
    result[key] = descriptor.value
  }
  return result
}

export function readChatReferenceSource(value: unknown): ChatReferenceSource | null {
  const record = dataRecord(value)
  if (!record) return null
  if (record.kind !== 'web') return readChatAttachmentSource(value)
  const url = projectChatWebReferenceUrl(record.url)
  if (!url) return null
  if (record.title !== undefined && record.title !== null && typeof record.title !== 'string') return null
  if (record.selector !== undefined && record.selector !== null && typeof record.selector !== 'string') return null
  if (record.capturedAt !== undefined && record.capturedAt !== null && (!Number.isSafeInteger(record.capturedAt) || Number(record.capturedAt) < 0)) return null
  let rect: ChatWebReferenceSource['rect']
  if (record.rect !== undefined && record.rect !== null) {
    const candidate = dataRecord(record.rect)
    if (!candidate || !['x', 'y', 'width', 'height'].every((key) => typeof candidate[key] === 'number' && Number.isFinite(candidate[key]))
      || Number(candidate.width) < 0 || Number(candidate.height) < 0) return null
    rect = Object.freeze({ x: Number(candidate.x), y: Number(candidate.y), width: Number(candidate.width), height: Number(candidate.height) })
  }
  return Object.freeze({ kind: 'web', url,
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    ...(typeof record.selector === 'string' ? { selector: record.selector } : {}),
    ...(typeof record.capturedAt === 'number' ? { capturedAt: record.capturedAt } : {}),
    ...(rect ? { rect } : {}),
  })
}
