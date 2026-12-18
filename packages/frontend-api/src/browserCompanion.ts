// SPDX-License-Identifier: Apache-2.0
export type HbsBrowserCompanionBrowserKind = 'chrome' | 'edge'
export interface HbsBrowserCompanionTab {
  target: { engine: 'companion'; profileId: string; tabId: string }
  browser: HbsBrowserCompanionBrowserKind
  profileName: string
  url: string
  title: string
  faviconUrl?: string
  active: boolean
  windowId: number
  managed: boolean
  documentRevision: number
  control?: import('./browser.js').HbsBrowserControlState
  phase: 'waiting' | 'running' | 'paused' | 'human' | 'ended'
}
export interface HbsBrowserCompanionProfile {
  profileId: string
  profileName: string
  browser: HbsBrowserCompanionBrowserKind
  allowNewTabs: boolean
  tabs: HbsBrowserCompanionTab[]
}
export interface HbsBrowserCompanionState {
  extensionId: string
  extensionDir: string
  browserDetected: Record<HbsBrowserCompanionBrowserKind, boolean>
  registrations: Record<HbsBrowserCompanionBrowserKind, 'registered' | 'missing' | 'broken'>
  profiles: HbsBrowserCompanionProfile[]
}
export type HbsBrowserCompanionRequest =
  | { action: 'status' | 'export_extension' | 'reveal_extension_dir' }
  | { action: 'install_host'; browsers?: HbsBrowserCompanionBrowserKind[]; extraExtensionIds?: string[] }
  | { action: 'uninstall_host'; browsers?: HbsBrowserCompanionBrowserKind[] }
  | { action: 'disconnect_profile'; profileId: string }
