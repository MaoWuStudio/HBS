// SPDX-License-Identifier: MPL-2.0
export type DocumentLinkKind = 'markdown' | 'wiki'

export interface DocumentLinkSource {
  path: string
  title?: string
  content?: string
  lastModifiedAt?: number | null
}

export interface DocumentLinkReference {
  id: string
  kind: DocumentLinkKind
  raw: string
  label: string
  target: string
  heading?: string
  line: number
  column: number
}

export interface DocumentLinkResolvedReference extends DocumentLinkReference {
  sourcePath: string
  targetPath: string | null
  missingPath: string
  outsideWorkspace?: boolean
}

export interface DocumentLinkDocumentIndexEntry {
  path: string
  title: string
  links: DocumentLinkResolvedReference[]
}

export interface DocumentLinkGraph {
  documents: DocumentLinkDocumentIndexEntry[]
  byPath: Map<string, DocumentLinkDocumentIndexEntry>
}

export interface DocumentLinkResolutionOptions {
  workspaceRoot?: string | null
}
