// SPDX-License-Identifier: Apache-2.0
export interface HbsBrowserExtensionContextMenuItem {
  id: string; label: string; type: 'normal' | 'checkbox' | 'radio' | 'separator'; enabled: boolean; checked: boolean
  children?: HbsBrowserExtensionContextMenuItem[]
}
export interface HbsBrowserExtensionEntry {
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
  permissions: string[]
  sites: string[]
  error?: string
  badge?: string
  badgeColor?: string
  badgeTextColor?: string
  actionEnabled?: boolean
  actionTitle?: string
}
export interface HbsBrowserExtensionCandidate {
  id: string
  name: string
  version: string
  source: string
  icon?: string
  installed: boolean
}
export interface HbsBrowserExtensionsState {
  extensions: HbsBrowserExtensionEntry[]
  candidates?: HbsBrowserExtensionCandidate[]
  sidePanel?: HbsBrowserExtensionSidePanel
  sidePanelFrame?: { dataUrl: string; presentation: { x: number; y: number; width: number; height: number } }
}
export interface HbsBrowserExtensionSidePanel { id: string; extensionId: string; title: string; icon?: string; error?: string }
export type HbsBrowserExtensionsRequest =
  | { action: 'list' | 'discover' | 'close-popup' | 'close-side-panel' }
  | { action: 'side-panel-bounds'; id: string; bounds: { x: number; y: number; width: number; height: number } | null }
  | { action: 'side-panel-frame'; id: string }
  | { action: 'pick'; kind: 'folder' | 'archive' }
  | { action: 'install'; candidateIds: string[] }
  | { action: 'configure'; id: string; enabled?: boolean; pinned?: boolean; allowFileAccess?: boolean; allowUserScripts?: boolean }
  | { action: 'remove'; id: string; clearData: boolean }
  | { action: 'options' | 'reload'; id: string }
  | { action: 'activate'; id: string; anchor: { x: number; y: number; width: number; height: number } }
