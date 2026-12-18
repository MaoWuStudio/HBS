// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileContent } from '@shared/workspace/workspaceFiles'

const OPAQUE_MEDIA_PREVIEW_URL_PATTERN = /^hbs-media:\/\/preview\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

function resolveOpaqueMediaPreviewUrl(previewUrl?: string | null) {
  const normalized = previewUrl?.trim() ?? ''
  return OPAQUE_MEDIA_PREVIEW_URL_PATTERN.test(normalized) ? normalized : null
}

export function formatEncodingLabel(encoding?: string | null) {
  if (!encoding) return 'Unknown'
  const normalized = encoding.toLowerCase()
  if (normalized === 'utf-8' || normalized === 'utf8') return 'UTF-8'
  if (normalized === 'utf-16le' || normalized === 'utf16le') return 'UTF-16 LE'
  if (normalized === 'utf-16be' || normalized === 'utf16be') return 'UTF-16 BE'
  if (normalized === 'gb18030') return 'GB18030'
  if (normalized === 'gbk') return 'GBK'
  return encoding.toUpperCase()
}

export function inferTextLanguageLabel(filePath: string, openKind: 'text' | 'markdown') {
  if (openKind === 'markdown') {
    return 'Markdown'
  }

  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
  const labels: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TSX',
    js: 'JavaScript',
    jsx: 'JSX',
    json: 'JSON',
    md: 'Markdown',
    css: 'CSS',
    scss: 'SCSS',
    html: 'HTML',
    cs: 'C#',
    py: 'Python',
    go: 'Go',
    rs: 'Rust',
    java: 'Java',
    cpp: 'C++',
    c: 'C',
    h: 'C Header',
    yml: 'YAML',
    yaml: 'YAML',
    xml: 'XML',
    sh: 'Shell',
    ps1: 'PowerShell',
    txt: 'Text',
  }

  return labels[extension] ?? 'Text'
}

export function formatFileModifiedAt(timestamp?: number | null) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return 'Unknown'
  }

  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(timestamp))
}

export function formatBytes(bytes?: number | null) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes < 0) {
    return '0 B'
  }
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function formatMediaDuration(totalSeconds?: number | null) {
  if (typeof totalSeconds !== 'number' || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return null
  }

  const roundedSeconds = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(roundedSeconds / 3600)
  const minutes = Math.floor((roundedSeconds % 3600) / 60)
  const seconds = roundedSeconds % 60

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }

  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function formatBitrate(bitsPerSecond?: number | null) {
  if (typeof bitsPerSecond !== 'number' || !Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) {
    return null
  }

  if (bitsPerSecond >= 1_000_000) {
    return `${(bitsPerSecond / 1_000_000).toFixed(2)} Mbps`
  }

  return `${Math.round(bitsPerSecond / 1_000)} kbps`
}

export function formatFrameRate(frameRate?: number | null) {
  if (typeof frameRate !== 'number' || !Number.isFinite(frameRate) || frameRate <= 0) {
    return null
  }

  const rounded = frameRate >= 10
    ? frameRate.toFixed(2).replace(/\.00$/, '')
    : frameRate.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  return `${rounded} fps`
}

export function formatSampleRate(sampleRate?: number | null) {
  if (typeof sampleRate !== 'number' || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return null
  }

  if (sampleRate >= 1000) {
    const khz = sampleRate / 1000
    return `${khz % 1 === 0 ? khz.toFixed(0) : khz.toFixed(1)} kHz`
  }

  return `${sampleRate} Hz`
}

export function resolvePreviewSourceLabel(
  file: Pick<WorkspaceFileContent, 'previewContentBase64' | 'previewUrl'>,
) {
  const opaquePreviewUrl = resolveOpaqueMediaPreviewUrl(file.previewUrl)
  if (opaquePreviewUrl) {
    return 'hbs-media://'
  }

  if (file.previewContentBase64) {
    return 'embedded'
  }

  const previewUrl = typeof file.previewUrl === 'string' ? file.previewUrl.trim() : ''
  if (!previewUrl) {
    return null
  }

  if (previewUrl.startsWith('data:')) {
    return 'data:'
  }

  const schemeMatch = previewUrl.match(/^([a-z][a-z0-9+.-]*):/i)
  if (!schemeMatch) {
    return 'inline'
  }

  const scheme = schemeMatch[1].toLowerCase()
  return scheme === 'file' || scheme === 'hbs-media'
    ? `${scheme}://`
    : `${scheme}:`
}

export function resolveInlinePreviewSource(
  file: Pick<WorkspaceFileContent, 'mimeType' | 'previewContentBase64' | 'previewUrl'>,
): string | null {
  const opaquePreviewUrl = resolveOpaqueMediaPreviewUrl(file.previewUrl)
  if (opaquePreviewUrl) {
    return opaquePreviewUrl
  }

  if (file.previewContentBase64) {
    const mimeType = file.mimeType.trim().toLowerCase()
    if (!/^(?:image\/(?:png|jpeg|gif|webp|bmp|x-icon|svg\+xml)|application\/pdf|audio\/(?:mpeg|wav|ogg|mp4|flac|aac)|video\/(?:mp4|webm|quicktime|x-msvideo|x-matroska))$/u.test(mimeType)) {
      return null
    }
    return `data:${mimeType};base64,${file.previewContentBase64}`
  }

  return null
}
