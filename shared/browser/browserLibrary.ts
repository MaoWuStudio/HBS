// SPDX-License-Identifier: MPL-2.0
import type { BrowserWorkbenchDownloadEntry } from './browserWorkbench'

export interface BrowserHistoryEntry {
  id: string
  url: string
  title: string
  faviconUrl?: string
  visitedAt: number
  sessionId: string | null
  workspaceId: string | null
}
export type BrowserLibraryRequest =
  | { action: 'list'; includeHistory?: boolean }
  | { action: 'clear-downloads' | 'clear-history' | 'choose-directory' | 'open-directory' }
  | { action: 'remove-history'; id: string }
  | { action: 'download'; id: string; operation: 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove' }
export interface BrowserLibraryState {
  downloads: BrowserWorkbenchDownloadEntry[]
  history: BrowserHistoryEntry[]
  downloadDirectory: string
  issues?: Partial<Record<'downloads' | 'history', string>>
}
