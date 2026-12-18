// SPDX-License-Identifier: MPL-2.0
export const MANUAL_CATALOG_CHANNEL = 'app-resources:manual-catalog' as const
export const MANUAL_HOME_PATH = 'zh-CN/index.md'
export function resolveManualLocale(locale?: string | null): 'zh-CN' | 'en-US' {
  if (!locale || !locale.trim()) return 'zh-CN'
  return locale.trim().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}
export function resolveManualHomePath(locale?: string | null): string {
  return resolveManualLocale(locale) === 'en-US' ? 'en-US/index.md' : MANUAL_HOME_PATH
}
export interface ManualArticle {
  readonly path: string
  readonly address: string
  readonly title: string
  readonly headings: readonly { level: number; title: string }[]
  readonly searchText: string
}
export interface ManualCatalog {
  readonly unavailablePaths?: readonly string[]
  readonly home: ManualArticle
  readonly groups: readonly { title: string; articles: readonly ManualArticle[] }[]
}

export const MANUAL_READ_CHANNEL = 'app-resources:manual-read' as const
export const PRODUCT_LINK_OPEN_CHANNEL = 'product-links:open' as const
export const PRODUCT_LINK_CONSUME_CHANNEL = 'product-links:consume' as const
export const PRODUCT_LINK_ACK_CHANNEL = 'product-links:ack' as const
export const PRODUCT_LINK_AVAILABLE_CHANNEL = 'product-links:available' as const
export const EXTERNAL_FILE_OPEN_CONSUME_CHANNEL = 'external-files:consume' as const
export const EXTERNAL_FILE_OPEN_ACK_CHANNEL = 'external-files:ack' as const
export const EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL = 'external-files:available' as const
export const SESSION_RESOURCE_SCAN_PAGE_SIZE = 32
export const RESOURCE_SEARCH_LINE_PAGE_SIZE = 4000
export interface ProductLinkRequest { readonly id: string; readonly address: string }

export interface ExternalFileOpenWorkspaceSnapshot {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly branch: string
  readonly isGitRepo?: boolean
  readonly hasChanges?: boolean
  readonly changedFiles?: number
  readonly stagedFiles?: number
  readonly ahead?: number
  readonly behind?: number
  readonly gitStatusError?: string
}

export type ExternalFileOpenRequest =
  | Readonly<{
      id: string
      status: 'ready'
      filePath: string
      relativePath: string
      workspace: ExternalFileOpenWorkspaceSnapshot
    }>
  | Readonly<{
      id: string
      status: 'error'
      filePath: string
      message: string
    }>

export interface AppResourceEntry {
  readonly address: string
  readonly title: string
  readonly kind?: 'file' | 'directory'
  readonly updatedAt?: number
  readonly messageCount?: number
  readonly workspacePath?: string
  readonly archived?: boolean
}
export interface AppResourceResult {
  readonly kind: 'app-resource'
  readonly resource: 'help' | 'session' | 'terminal-output'
  readonly action: 'read' | 'list' | 'search'
  readonly path: string
  readonly title?: string
  readonly workspacePath?: string
  readonly archived?: boolean
  /** Terminal identity is stable even when each read creates a new snapshot address. */
  readonly terminalId?: string
  readonly terminalTitle?: string
  readonly executionId?: string
  readonly command?: string
  readonly content?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly totalLines?: number
  readonly nextOffset?: number | null
  /** Terminal snapshots can continue within a single long line. */
  readonly startCharacterOffset?: number
  readonly nextCharacterOffset?: number | null
  readonly nextPath?: string | null
  readonly entries?: readonly AppResourceEntry[]
  readonly matches?: readonly { path: string; title: string; line: number; text: string }[]
  readonly nextCursor?: string | null
  readonly complete?: boolean
  readonly scannedDocuments?: number
  readonly scannedLines?: number
  readonly unscannedDocuments?: number
  readonly otherWorkspaceCount?: number
  readonly message?: string
}

export function isAppResourcePath(value: unknown): value is string {
  return typeof value === 'string' && /^hongbaoshu:\/\//iu.test(value)
}
