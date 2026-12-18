// SPDX-License-Identifier: MPL-2.0
import { utf8ByteLength } from './utf8'

/** Limits for disposable Main-to-Renderer structured payloads. */
export interface RendererStructuredPayloadProjectionLimits {
  readonly maxArrayItems: number
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxObjectKeys: number
  readonly maxSerializedBytes: number
  readonly maxStringCharacters: number
  readonly maxStringLength: number
}

export const DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS = Object.freeze({
  maxArrayItems: 512,
  maxDepth: 12,
  maxNodes: 4_096,
  maxObjectKeys: 256,
  maxSerializedBytes: 64 * 1024,
  maxStringCharacters: 48 * 1024,
  maxStringLength: 32 * 1024,
}) satisfies Readonly<RendererStructuredPayloadProjectionLimits>

export const RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES = 2 * 1024 * 1024

const MEDIA_BLOCK_TYPES = new Set([
  'audio',
  'audio_url',
  'blob',
  'blob_resource',
  'file',
  'image',
  'image_url',
  'input_audio',
  'input_image',
  'input_video',
  'output_audio',
  'output_image',
  'output_video',
  'resource_blob',
  'video',
  'video_url',
])

const ENCRYPTED_BLOCK_TYPES = new Set(['encrypted', 'encrypted_content'])
const MEDIA_BODY_KEYS = new Set(['base64', 'blob', 'bytes', 'data'])
const MEDIA_URL_KEYS = new Set(['audio_url', 'image_url', 'uri', 'url', 'video_url'])
const MEDIA_CONTAINER_KEYS = new Set([
  'audio',
  'content',
  'file',
  'image',
  'resource',
  'source',
  'video',
])
const INLINE_MEDIA_URL_KEYS = new Set([
  'audiourl',
  'dataurl',
  'imageurl',
  'preview',
  'previewurl',
  'screenshotdataurl',
  'thumbnail',
  'videourl',
])

const LIMIT_MARKER = Object.freeze({ rendererProjectionOmitted: 'limit' })
const CYCLE_MARKER = Object.freeze({ rendererProjectionOmitted: 'cycle' })
const TRUNCATED_STRING_MARKER = '\n...[renderer projection truncated]...\n'

interface ProjectionBudget {
  nodes: number
  stringCharacters: number
  ancestors: WeakSet<object>
  limits: Readonly<RendererStructuredPayloadProjectionLimits>
}

function positiveInteger(value: number | undefined, fallback: number) {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? value as number
    : fallback
}

function normalizeLimits(
  overrides: Partial<RendererStructuredPayloadProjectionLimits>,
): Readonly<RendererStructuredPayloadProjectionLimits> {
  return Object.freeze({
    maxArrayItems: positiveInteger(
      overrides.maxArrayItems,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxArrayItems,
    ),
    maxDepth: positiveInteger(
      overrides.maxDepth,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxDepth,
    ),
    maxNodes: positiveInteger(
      overrides.maxNodes,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxNodes,
    ),
    maxObjectKeys: positiveInteger(
      overrides.maxObjectKeys,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxObjectKeys,
    ),
    maxSerializedBytes: positiveInteger(
      overrides.maxSerializedBytes,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxSerializedBytes,
    ),
    maxStringCharacters: positiveInteger(
      overrides.maxStringCharacters,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxStringCharacters,
    ),
    maxStringLength: positiveInteger(
      overrides.maxStringLength,
      DEFAULT_RENDERER_STRUCTURED_PAYLOAD_LIMITS.maxStringLength,
    ),
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function blockType(value: Record<string, unknown>) {
  const type = typeof value.type === 'string' ? value.type : value.kind
  return typeof type === 'string' ? type.toLowerCase() : ''
}

function normalizedKey(value: string) {
  return value.toLowerCase().replace(/[-_]/gu, '')
}

function isInlineDataUrl(value: unknown) {
  return typeof value === 'string' && /^data:/iu.test(value.trimStart())
}

function safePrefix(value: string, length: number) {
  const prefix = value.slice(0, Math.max(0, length))
  return /[\uD800-\uDBFF]$/u.test(prefix) ? prefix.slice(0, -1) : prefix
}

function safeSuffix(value: string, length: number) {
  const suffix = value.slice(Math.max(0, value.length - Math.max(0, length)))
  return /^[\uDC00-\uDFFF]/u.test(suffix) ? suffix.slice(1) : suffix
}

function projectString(value: string, budget: ProjectionBudget): unknown {
  const remaining = budget.limits.maxStringCharacters - budget.stringCharacters
  const allowed = Math.min(remaining, budget.limits.maxStringLength)
  if (allowed <= 0) return LIMIT_MARKER
  if (value.length <= allowed) {
    budget.stringCharacters += value.length
    return value
  }

  const marker = allowed >= TRUNCATED_STRING_MARKER.length
    ? TRUNCATED_STRING_MARKER
    : '…'
  const available = Math.max(0, allowed - marker.length)
  const tailLength = Math.floor(available * 0.25)
  const headLength = available - tailLength
  const projected = `${safePrefix(value, headLength)}${marker}${safeSuffix(value, tailLength)}`
  budget.stringCharacters += projected.length
  return projected
}

function reserveObjectKey(key: string, budget: ProjectionBudget) {
  if (key.length > budget.limits.maxStringLength) return false
  if (budget.stringCharacters + key.length > budget.limits.maxStringCharacters) return false
  budget.stringCharacters += key.length
  return true
}

function projectValue(
  value: unknown,
  budget: ProjectionBudget,
  depth: number,
  mediaBody = false,
  blobResource = false,
): unknown {
  budget.nodes += 1
  if (depth > budget.limits.maxDepth || budget.nodes > budget.limits.maxNodes) {
    return LIMIT_MARKER
  }
  if (typeof value === 'string') return projectString(value, budget)
  if (
    value === null
    || value === undefined
    || typeof value === 'boolean'
    || typeof value === 'number'
  ) return value
  if (typeof value !== 'object') return LIMIT_MARKER
  if (budget.ancestors.has(value)) return CYCLE_MARKER

  budget.ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const projected = value
        .slice(0, budget.limits.maxArrayItems)
        .map((item) => projectValue(item, budget, depth + 1, mediaBody, blobResource))
      if (value.length > budget.limits.maxArrayItems) projected.push(LIMIT_MARKER)
      return projected
    }
    if (!isPlainObject(value)) return LIMIT_MARKER

    const type = blockType(value)
    const isEncrypted = ENCRYPTED_BLOCK_TYPES.has(type)
    const inMediaBlock = !isEncrypted && (mediaBody || MEDIA_BLOCK_TYPES.has(type))
    const isResourceBlock = type === 'resource'
    const projected: Record<string, unknown> = {}
    let omittedMediaBody = false
    let truncated = false
    let visitedKeys = 0

    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      if (visitedKeys >= budget.limits.maxObjectKeys) {
        truncated = true
        break
      }
      visitedKeys += 1
      if (!reserveObjectKey(key, budget)) {
        truncated = true
        break
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor)) {
        projected[key] = LIMIT_MARKER
        truncated = true
        continue
      }
      const child = descriptor.value
      const isBlobBody = (blobResource || isResourceBlock) && key === 'blob'
      const isDirectMediaContent = inMediaBlock && key === 'content' && typeof child === 'string'
      if (
        !isEncrypted
        && ((inMediaBlock && MEDIA_BODY_KEYS.has(key)) || isBlobBody || isDirectMediaContent)
      ) {
        omittedMediaBody = true
        continue
      }
      const contextualMediaUrl = (inMediaBlock || blobResource || isResourceBlock)
        && MEDIA_URL_KEYS.has(key)
      const contextualMediaContainerUrl = inMediaBlock
        && MEDIA_CONTAINER_KEYS.has(key)
        && isInlineDataUrl(child)
      const explicitMediaUrl = INLINE_MEDIA_URL_KEYS.has(normalizedKey(key))
      if (
        !isEncrypted
        && (contextualMediaUrl || contextualMediaContainerUrl || explicitMediaUrl)
        && isInlineDataUrl(child)
      ) {
        omittedMediaBody = true
        continue
      }
      projected[key] = projectValue(
        child,
        budget,
        depth + 1,
        inMediaBlock && (MEDIA_URL_KEYS.has(key) || MEDIA_CONTAINER_KEYS.has(key)),
        isResourceBlock && key === 'resource',
      )
    }
    if (truncated) projected.rendererProjectionTruncated = true
    if (omittedMediaBody) projected.mediaBodyOmitted = true
    return projected
  } finally {
    budget.ancestors.delete(value)
  }
}

function projectWithLimits(
  value: unknown,
  limits: Readonly<RendererStructuredPayloadProjectionLimits>,
) {
  return projectValue(value, {
    nodes: 0,
    stringCharacters: 0,
    ancestors: new WeakSet<object>(),
    limits,
  }, 0)
}

function canSerializeWithinLimit(value: unknown, maxSerializedBytes: number) {
  try {
    const serialized = JSON.stringify(value)
    return serialized !== undefined && utf8ByteLength(serialized) <= maxSerializedBytes
  } catch {
    return false
  }
}

/**
 * Creates a disposable, structured-clone-safe Renderer projection. Large text
 * is reduced before IPC, inline media bodies are omitted, and the final JSON
 * representation is guaranteed to fit the configured single-message ceiling.
 */
export function projectStructuredPayloadForRenderer(
  value: unknown,
  overrides: Partial<RendererStructuredPayloadProjectionLimits> = {},
): unknown {
  const base = normalizeLimits(overrides)
  for (const divisor of [1, 2, 4, 8, 16]) {
    const limits = Object.freeze({
      ...base,
      maxNodes: Math.max(64, Math.floor(base.maxNodes / divisor)),
      maxStringCharacters: Math.max(256, Math.floor(base.maxStringCharacters / divisor)),
      maxStringLength: Math.max(256, Math.floor(base.maxStringLength / divisor)),
    })
    try {
      const projected = projectWithLimits(value, limits)
      if (canSerializeWithinLimit(projected, base.maxSerializedBytes)) return projected
    } catch {
      // Proxies, accessors, or exotic inputs are not allowed to break the live bridge.
    }
  }
  return canSerializeWithinLimit(LIMIT_MARKER, base.maxSerializedBytes)
    ? LIMIT_MARKER
    : null
}

/** Projects a persisted JSON object/array or ordinary text into one bounded display string. */
export function projectSerializedPayloadForRenderer(value: string): string {
  let source: unknown = value
  const originalBytes = utf8ByteLength(value)
  if (originalBytes <= RENDERER_STRUCTURED_PAYLOAD_SOURCE_MAX_BYTES) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (parsed && typeof parsed === 'object') source = parsed
    } catch {
      // Ordinary tool text is not required to be JSON.
    }
  } else {
    source = Object.freeze({
      rendererProjectionOmitted: 'source_limit',
      originalBytes,
    })
  }
  const projected = projectStructuredPayloadForRenderer(source)
  return typeof projected === 'string' ? projected : JSON.stringify(projected)
}
