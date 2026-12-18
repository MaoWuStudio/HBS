// SPDX-License-Identifier: MPL-2.0

/**
 * Authoritative Renderer-side classification for playable multimedia attachments,
 * delimited text tables, compact size labels and stem/extension splitting.
 */
export const PLAYABLE_VIDEO_EXT_RE = /\.(?:mp4|webm|mov|qt|m4v|mkv|ogv|avi|wmv|flv|mpg|mpeg|3gp|3g2|asf|rm|rmvb|m2ts|vob)$/iu
export const PLAYABLE_AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|flac|opus|weba|aif|aiff|caf|wma|amr|ape|mka|ra)$/iu
export const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico)$/iu
export const RASTER_IMAGE_MIME_RE = /^image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/iu

export type PlayableMediaKind = 'image' | 'video' | 'audio'
export type DelimitedAttachmentKind = 'csv' | 'tsv'

export function normalizeMediaMimeType(mimeType?: string): string {
  return (mimeType ?? '').trim().toLowerCase().split(';')[0]!.trim()
}

export function classifyAudioVideoKind(input: {
  readonly name: string
  readonly mimeType?: string
}): 'video' | 'audio' | null {
  const mime = normalizeMediaMimeType(input.mimeType)
  if (mime.startsWith('video/') || PLAYABLE_VIDEO_EXT_RE.test(input.name)) return 'video'
  if (mime.startsWith('audio/') || PLAYABLE_AUDIO_EXT_RE.test(input.name)) return 'audio'
  return null
}

/**
 * Classifies raster images, videos and audio suitable for WorkbenchMediaLightbox.
 * Deliberately excludes SVG unless explicitly rasterized elsewhere so SVG retains
 * its dedicated safe markup/preview path.
 */
export function classifyPlayableMediaKind(input: {
  readonly name: string
  readonly mimeType?: string
  readonly explicitType?: 'image' | 'file'
}): PlayableMediaKind | null {
  const mime = normalizeMediaMimeType(input.mimeType)
  if (mime === 'image/svg+xml' || /\.svg$/iu.test(input.name)) return null
  if (RASTER_IMAGE_MIME_RE.test(mime)) return 'image'
  if (mime.startsWith('video/') || PLAYABLE_VIDEO_EXT_RE.test(input.name)) return 'video'
  if (mime.startsWith('audio/') || PLAYABLE_AUDIO_EXT_RE.test(input.name)) return 'audio'
  if (RASTER_IMAGE_EXT_RE.test(input.name)) return 'image'
  if (input.explicitType === 'image' && (!mime || mime.startsWith('image/'))) return 'image'
  return null
}

export function classifyDelimitedAttachment(name: string, mimeType?: string): DelimitedAttachmentKind | null {
  const mime = normalizeMediaMimeType(mimeType)
  if (/\.tsv$/iu.test(name) || mime === 'text/tab-separated-values') return 'tsv'
  if (/\.csv$/iu.test(name) || mime === 'text/csv') return 'csv'
  return null
}

export function formatCompactAttachmentBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const mib = bytes / (1024 * 1024)
  return `${mib >= 10 ? Math.round(mib) : mib.toFixed(1)} MB`
}

export function splitAttachmentFileName(name: string): { stem: string; ext: string; extBadge: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot >= name.length - 1 || name.length - dot > 10) {
    return { stem: name, ext: '', extBadge: '' }
  }
  const rawExt = name.slice(dot + 1).trim().toUpperCase()
  const extBadge = rawExt.length <= 8 && /^[A-Z0-9+-]+$/u.test(rawExt) ? rawExt : ''
  return { stem: name.slice(0, dot), ext: name.slice(dot), extBadge }
}
