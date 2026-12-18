// SPDX-License-Identifier: MPL-2.0
import { useEffect, useEffectEvent, useMemo, useRef, useState, type ImgHTMLAttributes } from 'react'
import { parseWorkbenchMediaUrl } from '@shared/workspace/mediaPreview'
import { historyImageCrossOrigin } from './historyImageReadback'

type Crop = Readonly<{ x: number; y: number; width: number; height: number; sourceWidth: number; sourceHeight: number }>
type Derived = { blob?: Blob; width: number; height: number }
type CacheEntry = { source: string; variants: Map<string, Promise<Derived | null>> }
const thumbnails = new WeakMap<object, CacheEntry>()
const timelineEdge = 640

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

function requestThumbnail(owner: object, source: string, variant: string, crop?: Crop) {
  let entry = thumbnails.get(owner)
  if (entry?.source !== source) {
    entry = { source, variants: new Map() }
    thumbnails.set(owner, entry)
  }
  const cached = entry.variants.get(variant)
  if (cached) return cached
  const { variants } = entry
  const request = derive(source, crop).catch(() => { variants.delete(variant); return null })
  variants.set(variant, request)
  return request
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
  const [ready, setReady] = useState<{ tile: NonNullable<typeof tile>; url?: string; width?: number; height?: number }>()
  useEffect(() => {
    if (!tile) return
    let live = true
    let url: string | undefined
    const load = () => {
      void requestThumbnail(cacheOwner(), tile.source, tile.variant, crop).then(result => {
        if (!live) return
        if (result?.blob) url = URL.createObjectURL(result.blob)
        setReady({ tile, url, width: result?.width, height: result?.height })
      })
    }
    const observer = node.current && typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load() }
    }) : null
    if (observer && node.current) observer.observe(node.current)
    else load()
    return () => { live = false; observer?.disconnect(); if (url) URL.revokeObjectURL(url) }
  }, [tile])
  const hit = ready?.tile === tile ? ready : undefined
  return { node, src: deriveSource ? hit && (hit.url ?? source) : source, derived: Boolean(hit?.url), width: hit?.width, height: hit?.height }
}

export function TimelineImage({ owner, src, onDimensions, ...props }: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  owner: object; src?: string; onDimensions?: (width: number, height: number) => void
}) {
  const thumbnail = useTimelineThumbnail<HTMLImageElement>(owner, src)
  return <img {...props} ref={thumbnail.node} src={thumbnail.src} decoding="async" onLoad={event => {
    onDimensions?.(thumbnail.width ?? event.currentTarget.naturalWidth, thumbnail.height ?? event.currentTarget.naturalHeight)
    props.onLoad?.(event)
  }} />
}
