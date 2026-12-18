// SPDX-License-Identifier: MPL-2.0
import type { BrowserWorkbenchSearchEngine, BrowserWorkbenchState } from './browserWorkbench'
import type { BrowserLibraryRequest, BrowserLibraryState } from './browserLibrary'

export interface BrowserUserPreferences {
  searchEngine?: BrowserWorkbenchSearchEngine
  autoFitWidth?: boolean
  retainSession: boolean
  requireOsAuthForAutofill?: boolean
  openLinksInPanel: boolean
  /** Empty keeps the existing unrestricted HTTP(S) navigation behavior. */
  allowedOrigins: string[]
  downloadDirectory?: string | null
  askBeforeDownload?: boolean
  /** Saved fields with unreadable values. Other preferences remain available. */
  unavailable?: readonly ('retainSession' | 'openLinksInPanel' | 'allowedOrigins' | 'downloadDirectory' | 'askBeforeDownload' | 'searchEngine' | 'autoFitWidth')[]
}
export type BrowserUserPreferencesPatch = Partial<Omit<BrowserUserPreferences, 'unavailable'>>
export interface BrowserViewportPresetRequest { tabId: string; width?: number; height?: number; mobile?: boolean }
export interface BrowserDevServer { id: string; name: string; port?: number; terminalId?: string; status?: 'running' | 'exited' }
export interface BrowserDevServerStartResult { terminalId: string }
export interface BrowserUserActionsApi {
  browserWorkbenchGetPreferences(): Promise<BrowserUserPreferences>
  browserWorkbenchSetPreferences(input: Omit<BrowserUserPreferencesPatch, 'downloadDirectory'>): Promise<BrowserUserPreferences>
  browserWorkbenchSetViewport(input: BrowserViewportPresetRequest): Promise<void>
  browserWorkbenchOpenLocalFile(input: { tabId?: string }): Promise<BrowserWorkbenchState | null>
  browserWorkbenchSaveScreenshot(input: { tabId?: string }): Promise<{ path: string } | null>
  browserWorkbenchSaveLink(input: { url: string }): Promise<{ path: string } | null>
  browserWorkbenchClearBrowsingData(): Promise<void>
  browserWorkbenchLibraryRequest(input: BrowserLibraryRequest): Promise<BrowserLibraryState>
  onBrowserWorkbenchLibraryChanged(listener: () => void): () => void
  browserWorkbenchOpenExternalLink(input: { url: string }): Promise<void>
  browserWorkbenchListDevServers(input: { workspacePath: string }): Promise<BrowserDevServer[]>
  browserWorkbenchStartDevServer(input: { workspacePath: string; id: string }): Promise<BrowserDevServerStartResult>
}
