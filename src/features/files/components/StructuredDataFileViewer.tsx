// SPDX-License-Identifier: MPL-2.0
import { useMemo, useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/I18nProvider'
import type { WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import { FileInfoPanel } from './FileInfoPanel'
import { FileViewerFrame, type FileViewerMetaItem } from './FileViewerFrame'
import { MonacoCodePane } from './MonacoCodePane'
import { formatBytes } from './fileViewerFormatting'

type StructuredViewerTab = 'preview' | 'source' | 'info'

interface StructuredDataFileViewerProps {
  file: WorkspaceFileResource
  workspacePath?: string | null
  loading?: boolean
  onOpenInSystem?: (() => void) | null
  statusBarItems?: FileViewerMetaItem[]
  headerActions?: ReactNode
}

function formatStructuredKind(openKind: WorkspaceFileResource['openKind']) {
  switch (openKind) {
    case 'json':
      return 'JSON'
    case 'yaml':
      return 'YAML'
    case 'xml':
      return 'XML'
    default:
      return 'Structured'
  }
}

function formatJsonPreview(content: string): string {
  // Validate syntax only. Serializing parsed values would round numeric
  // literals, collapse duplicate keys and change escaping in the source.
  try { JSON.parse(content) } catch { return content }
  const tokens = content.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:]+/gu) ?? []
  let depth = 0
  let formatted = ''
  const line = () => `\n${'  '.repeat(depth)}`
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '{' || token === '[') {
      formatted += token
      if (tokens[index + 1] === (token === '{' ? '}' : ']')) {
        formatted += tokens[++index]
      } else {
        depth += 1
        formatted += line()
      }
    } else if (token === '}' || token === ']') {
      depth -= 1
      formatted += line() + token
    } else if (token === ',') {
      formatted += token + line()
    } else if (token === ':') {
      formatted += ': '
    } else {
      formatted += token
    }
  }
  return formatted
}

function resolveStructuredPreviewContent(file: WorkspaceFileResource) {
  if (file.openKind === 'json') {
    return formatJsonPreview(file.content)
  }

  // XML whitespace can be data, including mixed content and CDATA. Keep the
  // original text and let the code pane provide highlighting without rewriting it.
  return file.content
}

function resolveStructuredLanguage(file: WorkspaceFileResource) {
  switch (file.openKind) {
    case 'json':
      return 'json'
    case 'yaml':
      return 'yaml'
    case 'xml':
      return 'xml'
    default:
      return 'plaintext'
  }
}

export function StructuredDataFileViewer({
  file,
  workspacePath = null,
  loading = false,
  onOpenInSystem = null,
  statusBarItems = [],
  headerActions = null,
}: StructuredDataFileViewerProps) {
  const { t } = useI18n()
  const [tab, setTab] = useState<StructuredViewerTab>('preview')
  const kindLabel = formatStructuredKind(file.openKind)
  const structuredPreviewContent = useMemo(() => resolveStructuredPreviewContent(file), [file])
  const highlightLanguage = useMemo(() => resolveStructuredLanguage(file), [file])

  return (
    <FileViewerFrame
      filePath={file.path}
      headerActions={headerActions}
      tabs={[
        { key: 'preview', label: 'Preview' },
        { key: 'source', label: 'Source' },
        { key: 'info', label: 'Info' },
      ]}
      activeTab={tab}
      onTabChange={setTab}
      metaItems={[
        { key: 'mime', content: file.mimeType },
        { key: 'size', content: formatBytes(file.byteLength) },
        { key: 'kind', content: kindLabel },
      ]}
      actions={onOpenInSystem ? (
        <button type="button" className="code-viewer__state-action" onClick={onOpenInSystem}>
          <span>{t('codeViewer.action.openExternal')}</span>
        </button>
      ) : null}
      statusBarItems={statusBarItems}
      loading={loading}
    >
      {tab === 'info' ? (
        <FileInfoPanel file={file} fileKind={file.openKind} workspacePath={workspacePath} onOpenInSystem={onOpenInSystem} />
      ) : (
        <MonacoCodePane
          filePath={file.path}
          content={tab === 'preview' ? structuredPreviewContent : file.content}
          language={highlightLanguage}
          loading={loading}
        />
      )}
    </FileViewerFrame>
  )
}
