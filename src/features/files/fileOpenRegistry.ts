// SPDX-License-Identifier: MPL-2.0
import { officePreviewKind } from '@shared/workspace/officeFilePreview'
import type {
  FileOpenStrategy,
  FileOpenerDefinition,
  WorkspaceFileContent,
  WorkspaceFileOpenKind,
  WorkspaceFileResource,
} from '@shared/workspace/workspaceFiles'

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx'])
const HTML_EXTENSIONS = new Set(['.html', '.htm'])
const JSON_EXTENSIONS = new Set(['.json', '.jsonc'])
const YAML_EXTENSIONS = new Set(['.yaml', '.yml'])
const XML_EXTENSIONS = new Set(['.xml'])
const CSV_EXTENSIONS = new Set(['.csv'])
const SVG_EXTENSIONS = new Set(['.svg'])
const TEXTUAL_OPEN_KINDS = new Set<WorkspaceFileOpenKind>([
  'text',
  'markdown',
  'html',
  'json',
  'yaml',
  'xml',
  'csv',
])
const KNOWN_BINARY_EXTENSIONS = new Set([
  '.zip',
  '.gz',
  '.7z',
  '.rar',
  '.tar',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.bin',
  '.exe',
  '.dll',
  '.dmg',
  '.iso',
])

function createCapabilities(kind: WorkspaceFileOpenKind): FileOpenStrategy['capabilities'] {
  switch (kind) {
    case 'text':
    case 'markdown':
      return {
        supportsInlineView: true,
        supportsExternalOpen: true,
        supportsLineFocus: true,
        supportsPreviewMode: true,
        editable: true,
      }
    case 'html':
    case 'json':
    case 'yaml':
    case 'xml':
    case 'csv':
    case 'office':
      return {
        supportsInlineView: true,
        supportsExternalOpen: true,
        supportsLineFocus: false,
        supportsPreviewMode: true,
        editable: false,
      }
    case 'svg':
    case 'image':
    case 'pdf':
    case 'audio':
    case 'video':
      return {
        supportsInlineView: true,
        supportsExternalOpen: true,
        supportsLineFocus: false,
        supportsPreviewMode: true,
        editable: false,
      }
    case 'binary':
    case 'unknown':
    case 'custom':
      return {
        supportsInlineView: false,
        supportsExternalOpen: true,
        supportsLineFocus: false,
        supportsPreviewMode: false,
        editable: false,
      }
    default:
      return {
        supportsInlineView: false,
        supportsExternalOpen: true,
        supportsLineFocus: false,
        supportsPreviewMode: false,
        editable: false,
      }
  }
}

function createStrategy(
  openerId: string,
  kind: WorkspaceFileOpenKind,
  viewerId: FileOpenStrategy['viewerId'],
  reason: string,
): FileOpenStrategy {
  return {
    openerId,
    kind,
    viewerId,
    capabilities: createCapabilities(kind),
    fallbackViewerId: kind === 'binary' ? 'binary' : 'fallback',
    reason,
  }
}

function inferTextOpenKind(file: WorkspaceFileContent): WorkspaceFileOpenKind {
  const extension = file.extension.toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(extension)) {
    return 'markdown'
  }
  if (HTML_EXTENSIONS.has(extension) || file.mimeType === 'text/html') {
    return 'html'
  }
  if (JSON_EXTENSIONS.has(extension) || file.mimeType.includes('json')) {
    return 'json'
  }
  if (YAML_EXTENSIONS.has(extension) || file.mimeType.includes('yaml')) {
    return 'yaml'
  }
  if (XML_EXTENSIONS.has(extension) || file.mimeType.includes('xml')) {
    return 'xml'
  }
  if (CSV_EXTENSIONS.has(extension) || file.mimeType === 'text/csv') {
    return 'csv'
  }
  return 'text'
}

function inferOpenKind(file: WorkspaceFileContent): WorkspaceFileOpenKind {
  if (officePreviewKind(file.path) && !CSV_EXTENSIONS.has(file.extension.toLowerCase())) return 'office'
  if (file.kind === 'text') {
    return inferTextOpenKind(file)
  }
  if ((SVG_EXTENSIONS.has(file.extension.toLowerCase()) || file.mimeType === 'image/svg+xml')) {
    return 'svg'
  }
  if (file.kind === 'image') {
    return 'image'
  }
  if (file.kind === 'pdf') {
    return 'pdf'
  }
  if (file.kind === 'audio') {
    return 'audio'
  }
  if (file.kind === 'video') {
    return 'video'
  }

  const extension = file.extension.toLowerCase()
  if (!extension && file.mimeType === 'application/octet-stream') {
    return 'unknown'
  }
  if (!KNOWN_BINARY_EXTENSIONS.has(extension) && file.mimeType === 'application/octet-stream') {
    return 'unknown'
  }
  return 'binary'
}

function resolveMetadataOnlyStrategy(
  file: WorkspaceFileContent,
  baseStrategy: FileOpenStrategy,
): FileOpenStrategy {
  if (baseStrategy.viewerId === 'office') return baseStrategy
  if (
    TEXTUAL_OPEN_KINDS.has(baseStrategy.kind)
    && file.isText
    && file.fallbackReason === 'too-large'
  ) {
    return {
      ...createStrategy(`large-text.${baseStrategy.kind}`, baseStrategy.kind, 'large-text', 'large-text-windowed'),
      capabilities: {
        supportsInlineView: true,
        supportsExternalOpen: true,
        supportsLineFocus: true,
        supportsPreviewMode: true,
        editable: false,
      },
    }
  }

  if (
    file.isPreviewable
    && Boolean(file.previewUrl || file.previewContentBase64)
    && ['image', 'svg', 'pdf', 'audio', 'video'].includes(baseStrategy.kind)
  ) {
    return {
      ...baseStrategy,
      capabilities: {
        supportsInlineView: true,
        supportsExternalOpen: true,
        supportsLineFocus: false,
        supportsPreviewMode: true,
        editable: false,
      },
    }
  }

  const viewerId: FileOpenStrategy['viewerId'] = baseStrategy.kind === 'binary' ? 'binary' : 'fallback'
  return {
    ...createStrategy(`metadata.${baseStrategy.kind}`, baseStrategy.kind, viewerId, file.fallbackReason ?? 'metadata-only'),
    capabilities: {
      supportsInlineView: false,
      supportsExternalOpen: true,
      supportsLineFocus: false,
      supportsPreviewMode: false,
      editable: false,
    },
  }
}

const openers: FileOpenerDefinition[] = [
  {
    id: 'office.preview', priority: 205,
    // CSV keeps its source/table tabs; other supported formats share the Host reader.
    canOpen: (file) => Boolean(officePreviewKind(file.path)) && !CSV_EXTENSIONS.has(file.extension.toLowerCase()),
    resolve: () => createStrategy('office.preview', 'office', 'office', 'office-document'),
  },
  {
    id: 'markdown.text',
    priority: 200,
    canOpen: (file) => file.kind === 'text' && MARKDOWN_EXTENSIONS.has(file.extension.toLowerCase()),
    resolve: () => createStrategy('markdown.text', 'markdown', 'text', 'markdown-extension'),
  },
  {
    id: 'html.document',
    priority: 195,
    canOpen: (file) => (
      file.kind === 'text'
      && (
        HTML_EXTENSIONS.has(file.extension.toLowerCase())
        || file.mimeType === 'text/html'
      )
    ),
    resolve: () => createStrategy('html.document', 'html', 'html', 'html-document'),
  },
  {
    id: 'json.structured',
    priority: 194,
    canOpen: (file) => (
      file.kind === 'text'
      && (
        JSON_EXTENSIONS.has(file.extension.toLowerCase())
        || file.mimeType.includes('json')
      )
    ),
    resolve: () => createStrategy('json.structured', 'json', 'structured', 'json-structured'),
  },
  {
    id: 'yaml.structured',
    priority: 193,
    canOpen: (file) => (
      file.kind === 'text'
      && (
        YAML_EXTENSIONS.has(file.extension.toLowerCase())
        || file.mimeType.includes('yaml')
      )
    ),
    resolve: () => createStrategy('yaml.structured', 'yaml', 'structured', 'yaml-structured'),
  },
  {
    id: 'xml.structured',
    priority: 192,
    canOpen: (file) => (
      file.kind === 'text'
      && (
        XML_EXTENSIONS.has(file.extension.toLowerCase())
        || file.mimeType.includes('xml')
      )
    ),
    resolve: () => createStrategy('xml.structured', 'xml', 'structured', 'xml-structured'),
  },
  {
    id: 'csv.table',
    priority: 191,
    canOpen: (file) => (
      file.kind === 'text'
      && (
        CSV_EXTENSIONS.has(file.extension.toLowerCase())
        || file.mimeType === 'text/csv'
      )
    ),
    resolve: () => createStrategy('csv.table', 'csv', 'table', 'csv-table'),
  },
  {
    id: 'svg.image',
    priority: 190,
    canOpen: (file) => {
      const extension = file.extension.toLowerCase()
      return SVG_EXTENSIONS.has(extension) || file.mimeType === 'image/svg+xml'
    },
    resolve: () => createStrategy('svg.image', 'svg', 'svg', 'svg-image'),
  },
  {
    id: 'svg.text',
    priority: 189,
    canOpen: (file) => (
      file.mimeType === 'image/svg+xml'
      && file.isText
    ),
    resolve: () => createStrategy('svg.text', 'text', 'text', 'svg-as-text'),
  },
  {
    id: 'text.default',
    priority: 150,
    canOpen: (file) => file.kind === 'text',
    resolve: () => createStrategy('text.default', 'text', 'text', 'text-detected'),
  },
  {
    id: 'image.default',
    priority: 140,
    canOpen: (file) => file.kind === 'image',
    resolve: () => createStrategy('image.default', 'image', 'image', 'image-detected'),
  },
  {
    id: 'pdf.default',
    priority: 130,
    canOpen: (file) => file.kind === 'pdf',
    resolve: () => createStrategy('pdf.default', 'pdf', 'pdf', 'pdf-detected'),
  },
  {
    id: 'audio.default',
    priority: 120,
    canOpen: (file) => file.kind === 'audio',
    resolve: () => createStrategy('audio.default', 'audio', 'media', 'audio-detected'),
  },
  {
    id: 'video.default',
    priority: 110,
    canOpen: (file) => file.kind === 'video',
    resolve: () => createStrategy('video.default', 'video', 'media', 'video-detected'),
  },
  {
    id: 'unknown.fallback',
    priority: 105,
    canOpen: (file) => file.kind === 'binary' && inferOpenKind(file) === 'unknown',
    resolve: () => createStrategy('unknown.fallback', 'unknown', 'fallback', 'unknown-binary'),
  },
  {
    id: 'binary.default',
    priority: 100,
    canOpen: (file) => file.kind === 'binary',
    resolve: () => createStrategy('binary.default', 'binary', 'binary', 'binary-detected'),
  },
  {
    id: 'fallback.unknown',
    priority: 0,
    canOpen: () => true,
    resolve: () => createStrategy('fallback.unknown', 'unknown', 'fallback', 'fallback'),
  },
]

const prioritizedOpeners = [...openers].sort((left, right) => right.priority - left.priority)

export function listFileOpeners(): FileOpenerDefinition[] {
  return prioritizedOpeners
}

export function listFileOpenStrategies(file: WorkspaceFileContent): FileOpenStrategy[] {
  const strategies: FileOpenStrategy[] = []
  let fallbackStrategy: FileOpenStrategy | null = null

  for (const opener of prioritizedOpeners) {
    if (!opener.canOpen(file)) {
      continue
    }

    const strategy = opener.resolve(file)
    if (opener.id === 'fallback.unknown') {
      fallbackStrategy = strategy
      continue
    }
    if (strategies.some((candidate) => candidate.kind === strategy.kind)) {
      continue
    }
    strategies.push(strategy)
  }

  const baseStrategies = strategies.length > 0
    ? strategies
    : [fallbackStrategy ?? createStrategy('fallback.unknown', 'unknown', 'fallback', 'fallback')]

  if ((file.readMode ?? 'full') !== 'metadata') {
    return baseStrategies
  }

  return baseStrategies.map((strategy) => resolveMetadataOnlyStrategy(file, strategy))
}

export function resolveFileOpenStrategy(
  file: WorkspaceFileContent,
  options?: { preferredOpenKind?: WorkspaceFileOpenKind | null },
): FileOpenStrategy {
  const strategies = listFileOpenStrategies(file)
  const preferredOpenKind = options?.preferredOpenKind ?? null
  if (preferredOpenKind) {
    const matchingStrategy = strategies.find((strategy) => strategy.kind === preferredOpenKind)
    if (matchingStrategy) {
      return matchingStrategy
    }
  }
  return strategies[0] ?? createStrategy('fallback.unknown', 'unknown', 'fallback', 'fallback')
}

export function createWorkspaceFileResource(file: WorkspaceFileContent): WorkspaceFileResource {
  const strategy = resolveFileOpenStrategy(file)
  return {
    ...file,
    openKind: strategy.kind,
  }
}
