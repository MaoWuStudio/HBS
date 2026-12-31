// SPDX-License-Identifier: MPL-2.0
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ImgHTMLAttributes } from 'react'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { historyImageCrossOrigin } from './historyImageReadback'

type Crop = Readonly<{ x: number; y: number; width: number; height: number; sourceWidth: number; sourceHeight: number }>
type Derived = { blob?: Blob; width: number; height: number }
type ThumbnailRecord = {
  request: Promise<Derived | null>
  hasSettled: boolean
  settled: Derived | null
  byteLength: number
  objectUrl?: string
  mounts: number
  evicted: boolean
}
type CacheEntry = { source: string; variants: Map<string, ThumbnailRecord> }

const MAX_SHARED_THUMBNAILS = 128
const MAX_SHARED_THUMBNAIL_BYTES = 24 * 1024 * 1024
const thumbnails = new WeakMap<object, CacheEntry>()
const sharedThumbnails = new BoundedLruMap<string, ThumbnailRecord>(MAX_SHARED_THUMBNAILS)
let sharedThumbnailBytes = 0
const timelineEdge = 640

function sharedKey(source: string, variant: string): string {
  return `${source}\0${variant}`
}

function revokeRecordObjectUrlIfUnused(record: ThumbnailRecord): void {
  if (record.mounts <= 0 && record.objectUrl) {
    URL.revokeObjectURL(record.objectUrl)
    record.objectUrl = undefined
  }
}

function removeSharedThumbnail(key: string): void {
  const existing = sharedThumbnails.get(key)
  if (!existing) return
  sharedThumbnailBytes = Math.max(0, sharedThumbnailBytes - existing.byteLength)
  sharedThumbnails.delete(key)
  existing.evicted = true
  revokeRecordObjectUrlIfUnused(existing)
}

function storeSharedThumbnail(key: string, record: ThumbnailRecord): void {
  const previous = sharedThumbnails.get(key)
  if (previous && previous !== record) {
    removeSharedThumbnail(key)
  } else if (previous === record) {
    sharedThumbnailBytes = Math.max(0, sharedThumbnailBytes - previous.byteLength)
    sharedThumbnails.delete(key)
  }
  record.evicted = false
  if (sharedThumbnails.size >= MAX_SHARED_THUMBNAILS) {
    const oldestKey = sharedThumbnails.keys().next().value
    if (oldestKey !== undefined) removeSharedThumbnail(oldestKey)
  }
  sharedThumbnails.set(key, record)
  sharedThumbnailBytes += record.byteLength
  while (sharedThumbnailBytes > MAX_SHARED_THUMBNAIL_BYTES && sharedThumbnails.size > 1) {
    const oldestKey = sharedThumbnails.keys().next().value
    if (oldestKey === undefined) break
    removeSharedThumbnail(oldestKey)
  }
}

export function resetTimelineThumbnailCacheForTests(): void {
  for (const [, record] of sharedThumbnails.entriesIterator()) {
    record.evicted = true
    revokeRecordObjectUrlIfUnused(record)
  }
  sharedThumbnails.clear()
  sharedThumbnailBytes = 0
}

function naturalSize(blob: Blob): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    // Inspect intrinsic geometry without painting the original into a DOM or canvas.
    const url = URL.createObjectURL(blob)
    const probe = new Image()
    const close = () => { probe.onload = null; probe.onerror = null; probe.removeAttribute('src'); URL.revokeObjectURL(url) }
    probe.onload = () => {
      const size = { width: probe.naturalWidth, height: probe.naturalHeight }
      close()
      resolve(size)
    }
    probe.onerror = () => { close(); reject(new Error('image_metadata_unavailable')) }
    probe.decoding = 'async'
    probe.src = url
  })
}

async function derive(source: string, crop?: Crop): Promise<Derived | null> {
  const response = await fetch(source, { credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error('image_source_unavailable')
  const blob = await response.blob()
  if (!blob.type || !await ImageDecoder.isTypeSupported(blob.type)) return null
  const decoder = new ImageDecoder({ data: blob.stream(), type: blob.type, preferAnimation: true })
  try {
    await decoder.tracks.ready
    if (decoder.tracks.selectedTrack?.animated !== false) return null
  } finally { decoder.close() }

  const dimensions = await naturalSize(blob)
  const box = crop && {
    x: Math.round(crop.x * dimensions.width / crop.sourceWidth), y: Math.round(crop.y * dimensions.height / crop.sourceHeight),
    width: Math.max(1, Math.round(crop.width * dimensions.width / crop.sourceWidth)),
    height: Math.max(1, Math.round(crop.height * dimensions.height / crop.sourceHeight)),
  }
  const { width, height } = box ?? dimensions
  if (!(width > 0 && height > 0)) return null
  const factor = Math.min(1, timelineEdge / Math.max(width, height))
  if (factor === 1 && !crop) return dimensions
  const options = { resizeWidth: Math.max(1, Math.round(width * factor)), resizeHeight: Math.max(1, Math.round(height * factor)), resizeQuality: 'high' as const }
  const bitmap = box
    ? await createImageBitmap(blob, box.x, box.y, width, height, options)
    : await createImageBitmap(blob, options)
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0)
    return { ...dimensions, blob: await canvas.convertToBlob({ type: 'image/png' }) }
  } finally { bitmap.close() }
}

function peekThumbnailRecord(owner: object, source: string, variant: string): ThumbnailRecord | undefined {
  const ownerEntry = thumbnails.get(owner)
  if (ownerEntry?.source === source) {
    const hit = ownerEntry.variants.get(variant)
    if (hit) return hit
  }
  return sharedThumbnails.get(sharedKey(source, variant))
}

function requestThumbnail(owner: object, source: string, variant: string, crop?: Crop): ThumbnailRecord {
  let entry = thumbnails.get(owner)
  if (entry?.source !== source) {
    entry = { source, variants: new Map() }
    thumbnails.set(owner, entry)
  }
  const existing = entry.variants.get(variant)
  if (existing) return existing
  const key = sharedKey(source, variant)
  const shared = sharedThumbnails.get(key)
  if (shared) {
    entry.variants.set(variant, shared)
    return shared
  }
  const { variants } = entry
  const record: ThumbnailRecord = {
    request: Promise.resolve(null),
    hasSettled: false,
    settled: null,
    byteLength: 0,
    mounts: 0,
    evicted: false,
  }
  record.request = derive(source, crop).then(
    (result) => {
      record.hasSettled = true
      record.settled = result
      record.byteLength = result?.blob?.size ?? 0
      if (result?.blob && !record.objectUrl) {
        record.objectUrl = URL.createObjectURL(result.blob)
      }
      storeSharedThumbnail(key, record)
      return result
    },
    () => {
      if (variants.get(variant) === record) variants.delete(variant)
      if (sharedThumbnails.get(key) === record) removeSharedThumbnail(key)
      return null
    },
  )
  variants.set(variant, record)
  storeSharedThumbnail(key, record)
  return record
}

/** Old/live attachments and workspace images already expose safe encoded bytes. Read them only for a mounted tile. */
export function useTimelineThumbnail<T extends Element>(owner: object, source: string | undefined, crop?: Crop) {
  const node = useRef<T>(null)
  const variant = crop ? `${crop.x},${crop.y},${crop.width},${crop.height},${crop.sourceWidth},${crop.sourceHeight}` : ''
  const deriveSource = source && !historyImageCrossOrigin(source)
    && (source.startsWith('data:image/') || parseWorkbenchMediaUrl(source))
    && typeof ImageDecoder === 'function' && typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function'
  // Streaming replaces ToolCall objects. The owner scopes the shared WeakMap,
  // but only a new source or crop should release this tile's live object URL.
  const cacheOwner = useEffectEvent(() => owner)
  const tile = useMemo(() => deriveSource && source ? { source, variant } : undefined, [deriveSource, source, variant])
  const warmRecord = tile ? peekThumbnailRecord(owner, tile.source, tile.variant) : undefined
  const synchronousWarm = warmRecord?.hasSettled ? warmRecord : undefined
  const [ready, setReady] = useState<{ tile: NonNullable<typeof tile>; url?: string; width?: number; height?: number }>()
  useLayoutEffect(() => {
    if (!tile) return
    let live = true
    let retainedRecord: ThumbnailRecord | undefined
    const retain = (record: ThumbnailRecord) => {
      if (retainedRecord === record) return
      retainedRecord = record
      record.mounts += 1
      if (record.hasSettled && record.settled?.blob && !record.objectUrl) {
        record.objectUrl = URL.createObjectURL(record.settled.blob)
      }
    }
    const release = () => {
      if (!retainedRecord) return
      retainedRecord.mounts = Math.max(0, retainedRecord.mounts - 1)
      if (retainedRecord.evicted) revokeRecordObjectUrlIfUnused(retainedRecord)
      retainedRecord = undefined
    }
    const cached = peekThumbnailRecord(cacheOwner(), tile.source, tile.variant)
    if (cached?.hasSettled) {
      retain(cached)
      setReady(previous => (
        previous?.tile === tile
        && previous.url === cached.objectUrl
        && previous.width === cached.settled?.width
        && previous.height === cached.settled?.height
          ? previous
          : { tile, url: cached.objectUrl, width: cached.settled?.width, height: cached.settled?.height }
      ))
      return () => { live = false; release() }
    }
    const load = () => {
      const record = requestThumbnail(cacheOwner(), tile.source, tile.variant, crop)
      retain(record)
      void record.request.then(result => {
        if (!live) return
        if (result?.blob && !record.objectUrl) {
          record.objectUrl = URL.createObjectURL(result.blob)
        }
        setReady({ tile, url: record.objectUrl, width: result?.width, height: result?.height })
      })
    }
    const observer = node.current && typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load() }
    }) : null
    if (observer && node.current) observer.observe(node.current)
    else load()
    return () => { live = false; observer?.disconnect(); release() }
  }, [tile])
  const hit = ready?.tile === tile
    ? ready
    : synchronousWarm && tile
      ? { tile, url: synchronousWarm.objectUrl, width: synchronousWarm.settled?.width, height: synchronousWarm.settled?.height }
      : undefined
  const pending = Boolean(deriveSource && !hit)
  return { node, src: deriveSource ? hit && (hit.url ?? source) : source, derived: Boolean(hit?.url), width: hit?.width, height: hit?.height, pending }
}

export function TimelineImage({ owner, src, onDimensions, alt, style, ...props }: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  owner: object; src?: string; onDimensions?: (width: number, height: number) => void
}) {
  const thumbnail = useTimelineThumbnail<HTMLImageElement>(owner, src)
  const effectiveStyle = thumbnail.pending ? { ...style, opacity: 0 } : style
  return <img {...props} ref={thumbnail.node} src={thumbnail.src} alt={thumbnail.pending ? '' : alt} style={effectiveStyle}
    data-hbs-thumbnail-pending={thumbnail.pending ? '1' : undefined} decoding="async" onLoad={event => {
    onDimensions?.(thumbnail.width ?? event.currentTarget.naturalWidth, thumbnail.height ?? event.currentTarget.naturalHeight)
    props.onLoad?.(event)
  }} />
}
