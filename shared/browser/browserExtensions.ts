// SPDX-License-Identifier: MPL-2.0
export interface BrowserExtensionContextMenuItem {
  id: string; label: string; type: 'normal' | 'checkbox' | 'radio' | 'separator'; enabled: boolean; checked: boolean
  children?: BrowserExtensionContextMenuItem[]
}
export interface BrowserExtensionEntry {
  id: string
  name: string
  version: string
  enabled: boolean
  pinned: boolean
  allowFileAccess: boolean
  allowUserScripts: boolean
  requestsUserScripts: boolean
  icon?: string
  options: boolean
  source: string
  catalogId?: string
  updateError?: string
  permissions: string[]
  sites: string[]
  error?: string
  badge?: string
  badgeColor?: string
  badgeTextColor?: string
  actionEnabled?: boolean
  actionTitle?: string
}
export interface BrowserExtensionCandidate {
  id: string
  name: string
  version: string
  source: string
  icon?: string
  installed: boolean
}
export interface BrowserExtensionsState {
  extensions: BrowserExtensionEntry[]
  results?: { id: string; name: string; status: 'installed' | 'cancelled' | 'failed'; error?: string }[]
  candidates?: BrowserExtensionCandidate[]
  sidePanel?: BrowserExtensionSidePanel
  sidePanelFrame?: { dataUrl: string; presentation: { x: number; y: number; width: number; height: number } }
}
export interface BrowserExtensionSidePanel { id: string; extensionId: string; title: string; icon?: string; error?: string }
export type BrowserExtensionsRequest =
  | { action: 'list' | 'discover' | 'close-popup' | 'close-side-panel' }
  | { action: 'side-panel-bounds'; id: string; bounds: { x: number; y: number; width: number; height: number } | null }
  | { action: 'side-panel-frame'; id: string }
  | { action: 'pick'; kind: 'folder' | 'archive' }
  | { action: 'install'; candidateIds: string[] }
  | { action: 'install-catalog'; catalogId: string }
  | { action: 'check-updates' }
  | { action: 'configure'; id: string; enabled?: boolean; pinned?: boolean; allowFileAccess?: boolean; allowUserScripts?: boolean }
  | { action: 'remove'; id: string; clearData: boolean }
  | { action: 'options' | 'reload'; id: string }
  | { action: 'activate'; id: string; anchor: { x: number; y: number; width: number; height: number } }
