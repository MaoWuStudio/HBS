// SPDX-License-Identifier: MPL-2.0
export const WORKBENCH_MEDIA_SCHEME = 'hbs-media'

type WorkbenchMediaUrl = {
  protocol: string
  searchParams: {
    get(name: string): string | null
  }
}

declare const URL: new (input: string) => WorkbenchMediaUrl

const PREVIEW_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.apng': 'image/apng',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.pjp': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.cur': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jxl': 'image/jxl',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.caf': 'audio/x-caf',
  '.wma': 'audio/x-ms-wma',
  '.amr': 'audio/amr',
  '.ape': 'audio/x-ape',
  '.mka': 'audio/x-matroska',
  '.ra': 'audio/vnd.rn-realaudio',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.qt': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
  '.asf': 'video/x-ms-asf',
  '.rm': 'application/vnd.rn-realmedia',
  '.rmvb': 'application/vnd.rn-realmedia-vbr',
  '.vob': 'video/mpeg',
  '.m2ts': 'video/mp2t',
}

const WORKBENCH_MEDIA_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export function createWorkbenchMediaUrl(token: string, displayName?: string) {
  const normalizedToken = token.trim().toLowerCase()
  if (!WORKBENCH_MEDIA_TOKEN_PATTERN.test(normalizedToken)) {
    throw new Error('workbench_media_token_invalid')
  }
  if (displayName !== undefined && (!displayName || /[\\/\0]/u.test(displayName))) throw new Error('workbench_media_display_name_invalid')
  return `${WORKBENCH_MEDIA_SCHEME}://preview/${normalizedToken}${displayName ? `/${encodeURIComponent(displayName)}` : ''}`
}

export function parseWorkbenchMediaUrl(input: string) {
  try {
    const url = new URL(input)
    if (url.protocol !== `${WORKBENCH_MEDIA_SCHEME}:`) {
      return null
    }

    const parsed = new URL(input) as WorkbenchMediaUrl & {
      hostname?: string
      pathname?: string
    }
    if (parsed.hostname !== 'preview' || parsed.searchParams.get('path') !== null) {
      return null
    }
    const parts = parsed.pathname?.replace(/^\/+|\/+$/gu, '').split('/') ?? []
    if (parts.length > 2 || parts.length === 2 && (!parts[1] || /[\\/\0]/u.test(decodeURIComponent(parts[1])))) return null
    const token = parts[0]?.toLowerCase() ?? ''
    return WORKBENCH_MEDIA_TOKEN_PATTERN.test(token) ? token : null
  } catch {
    return null
  }
}

export function inferPreviewMimeTypeFromPath(filePath: string) {
  const extension = /\.([^.\\/]+)$/.exec(filePath)?.[0]?.toLowerCase() ?? ''
  return PREVIEW_MIME_TYPES[extension] ?? 'application/octet-stream'
}

/** File signatures take precedence over names for already-authorized media bytes. */
export function detectPreviewMimeTypeFromSignature(sample: Uint8Array): string | null {
  const matches = (offset: number, value: string) => offset + value.length <= sample.length
    && [...value].every((character, index) => sample[offset + index] === character.charCodeAt(0))
  const containsAscii = (value: string, limit: number) => {
    const end = Math.min(sample.length, limit) - value.length
    for (let offset = 0; offset <= end; offset += 1) {
      if (matches(offset, value)) return true
    }
    return false
  }
  if (sample.length >= 8 && sample[0] === 0x89 && matches(1, 'PNG')) return 'image/png'
  if (sample.length >= 3 && sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) return 'image/jpeg'
  if (matches(0, 'GIF87a') || matches(0, 'GIF89a')) return 'image/gif'
  if (matches(0, 'RIFF') && sample.length >= 12) {
    if (matches(8, 'WEBP')) return 'image/webp'
    if (matches(8, 'WAVE')) return 'audio/wav'
    if (matches(8, 'AVI ')) return 'video/x-msvideo'
  }
  if (matches(0, '%PDF')) return 'application/pdf'
  if (
    sample.length >= 4
    && (
      (sample[0] === 0x49 && sample[1] === 0x49 && sample[2] === 0x2a && sample[3] === 0x00)
      || (sample[0] === 0x4d && sample[1] === 0x4d && sample[2] === 0x00 && sample[3] === 0x2a)
    )
  ) {
    return 'image/tiff'
  }
  if (sample.length >= 8 && matches(0, 'fLaC') && (sample[4] & 0x7f) === 0) return 'audio/flac'
  if (sample.length >= 36 && matches(0, 'OggS') && sample[4] === 0) {
    if (sample[28] === 0x80 && matches(29, 'theora')) return 'video/ogg'
    return 'audio/ogg'
  }
  if (sample.length >= 4 && sample[0] === 0x1a && sample[1] === 0x45 && sample[2] === 0xdf && sample[3] === 0xa3) {
    if (containsAscii('webm', 128)) return 'video/webm'
    if (containsAscii('matroska', 128)) return 'video/x-matroska'
  }
  if (sample.length >= 12 && sample[0] === 0x00 && sample[1] === 0x00 && matches(4, 'ftyp')) {
    const avifBrand = (offset: number) => matches(offset, 'avif') || matches(offset, 'avis')
    if (avifBrand(8)) return 'image/avif'
    const boxLength = sample[0] * 0x1000000 + sample[1] * 0x10000 + sample[2] * 0x100 + sample[3]
    for (let offset = 16; offset + 4 <= Math.min(boxLength || sample.length, sample.length); offset += 4) {
      if (avifBrand(offset)) return 'image/avif'
    }
    if (matches(8, 'M4A ') || matches(8, 'M4B ') || matches(8, 'M4P ') || matches(8, 'F4A ')) return 'audio/mp4'
    if (matches(8, 'qt  ')) return 'video/quicktime'
    if (matches(8, 'heic') || matches(8, 'heix') || matches(8, 'hevc') || matches(8, 'hevx')) return 'image/heic'
    if (matches(8, 'mif1') || matches(8, 'msf1') || matches(8, 'heif')) return 'image/heif'
    if (matches(8, '3gp')) return 'video/3gpp'
    if (matches(8, '3g2')) return 'video/3gpp2'
    return 'video/mp4'
  }
  return null
}
