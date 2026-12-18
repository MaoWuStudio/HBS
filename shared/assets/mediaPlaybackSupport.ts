// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileResource } from '../workspace/workspaceFiles'

export type MediaPlaybackSupportLevel = 'native' | 'caution' | 'system'

export interface MediaPlaybackSupport {
  level: MediaPlaybackSupportLevel
  formatLabel: string
}

const VIDEO_NATIVE_EXTENSIONS = new Set(['.mp4', '.m4v'])
const VIDEO_CAUTION_EXTENSIONS = new Set(['.mov', '.qt', '.webm', '.ogv', '.ogg', '.mpg', '.mpeg'])
const VIDEO_SYSTEM_EXTENSIONS = new Set([
  '.avi',
  '.mkv',
  '.wmv',
  '.flv',
  '.ts',
  '.mts',
  '.m2ts',
  '.3gp',
  '.asf',
  '.rm',
  '.rmvb',
  '.vob',
])

const AUDIO_NATIVE_EXTENSIONS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.aac'])
const AUDIO_CAUTION_EXTENSIONS = new Set(['.ogg', '.oga', '.opus', '.weba', '.aif', '.aiff', '.caf'])
const AUDIO_SYSTEM_EXTENSIONS = new Set(['.wma', '.amr', '.ape', '.mka', '.ra'])

const FORMAT_LABELS: Record<string, string> = {
  '.mp4': 'MP4',
  '.m4v': 'M4V',
  '.mov': 'MOV',
  '.qt': 'QuickTime',
  '.webm': 'WebM',
  '.ogv': 'Ogg Video',
  '.ogg': 'Ogg',
  '.mpg': 'MPEG',
  '.mpeg': 'MPEG',
  '.avi': 'AVI',
  '.mkv': 'MKV',
  '.wmv': 'WMV',
  '.flv': 'FLV',
  '.ts': 'MPEG-TS',
  '.mts': 'MTS',
  '.m2ts': 'M2TS',
  '.3gp': '3GP',
  '.asf': 'ASF',
  '.rm': 'RealMedia',
  '.rmvb': 'RMVB',
  '.vob': 'VOB',
  '.mp3': 'MP3',
  '.wav': 'WAV',
  '.flac': 'FLAC',
  '.m4a': 'M4A',
  '.aac': 'AAC',
  '.oga': 'Ogg Audio',
  '.opus': 'Opus',
  '.weba': 'WebM Audio',
  '.aif': 'AIFF',
  '.aiff': 'AIFF',
  '.caf': 'CAF',
  '.wma': 'WMA',
  '.amr': 'AMR',
  '.ape': 'APE',
  '.mka': 'Matroska Audio',
  '.ra': 'RealAudio',
}

function normalizeExtension(extension?: string | null) {
  if (!extension) return ''
  return extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`
}

function formatLabelFromMime(mimeType: string, fallback: 'Audio' | 'Video') {
  const normalized = mimeType.toLowerCase()
  if (!normalized) return fallback

  if (normalized.includes('matroska')) return 'MKV'
  if (normalized.includes('quicktime')) return 'MOV'
  if (normalized.includes('webm')) return 'WebM'
  if (normalized.includes('mpeg')) return fallback === 'Audio' ? 'MP3' : 'MPEG'
  if (normalized.includes('ogg')) return fallback === 'Audio' ? 'Ogg Audio' : 'Ogg Video'
  if (normalized.includes('wav')) return 'WAV'
  if (normalized.includes('flac')) return 'FLAC'
  if (normalized.includes('x-ms-wmv')) return 'WMV'
  if (normalized.includes('x-msvideo')) return 'AVI'

  const subtype = normalized.split('/').pop()?.trim()
  if (!subtype) return fallback
  return subtype.toUpperCase()
}

function inferFormatLabel(openKind: WorkspaceFileResource['openKind'], extension: string, mimeType: string) {
  return FORMAT_LABELS[extension]
    ?? formatLabelFromMime(mimeType, openKind === 'audio' ? 'Audio' : 'Video')
}

function resolveVideoSupport(extension: string, mimeType: string): MediaPlaybackSupportLevel {
  const normalizedMime = mimeType.toLowerCase()
  if (
    VIDEO_NATIVE_EXTENSIONS.has(extension)
    || normalizedMime === 'video/mp4'
    || normalizedMime === 'video/x-m4v'
  ) {
    return 'native'
  }
  if (
    VIDEO_SYSTEM_EXTENSIONS.has(extension)
    || normalizedMime.includes('matroska')
    || normalizedMime.includes('x-msvideo')
    || normalizedMime.includes('x-ms-wmv')
    || normalizedMime.includes('x-flv')
  ) {
    return 'system'
  }
  if (
    VIDEO_CAUTION_EXTENSIONS.has(extension)
    || normalizedMime.startsWith('video/')
  ) {
    return 'caution'
  }
  return 'system'
}

function resolveAudioSupport(extension: string, mimeType: string): MediaPlaybackSupportLevel {
  const normalizedMime = mimeType.toLowerCase()
  if (
    AUDIO_NATIVE_EXTENSIONS.has(extension)
    || normalizedMime === 'audio/mpeg'
    || normalizedMime === 'audio/mp4'
    || normalizedMime === 'audio/x-m4a'
    || normalizedMime === 'audio/wav'
    || normalizedMime === 'audio/flac'
  ) {
    return 'native'
  }
  if (
    AUDIO_SYSTEM_EXTENSIONS.has(extension)
    || normalizedMime.includes('x-ms-wma')
    || normalizedMime.includes('amr')
    || normalizedMime.includes('matroska')
  ) {
    return 'system'
  }
  if (
    AUDIO_CAUTION_EXTENSIONS.has(extension)
    || normalizedMime.startsWith('audio/')
  ) {
    return 'caution'
  }
  return 'system'
}

export function resolveMediaPlaybackSupport(
  file: Pick<WorkspaceFileResource, 'openKind' | 'extension' | 'mimeType'>,
): MediaPlaybackSupport {
  const extension = normalizeExtension(file.extension)
  const formatLabel = inferFormatLabel(file.openKind, extension, file.mimeType)

  if (file.openKind === 'audio') {
    return {
      level: resolveAudioSupport(extension, file.mimeType),
      formatLabel,
    }
  }

  return {
    level: resolveVideoSupport(extension, file.mimeType),
    formatLabel,
  }
}
