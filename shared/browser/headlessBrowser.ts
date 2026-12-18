// SPDX-License-Identifier: MPL-2.0
export const HEADLESS_BROWSER_MCP_ID = 'hbs.browser.headless'
export const HEADLESS_BROWSER_MCP_VERSION = '0.0.82'
export const HEADLESS_BROWSER_CHANNELS = ['msedge', 'chrome', 'firefox', 'webkit'] as const
export type HeadlessBrowserChannel = typeof HEADLESS_BROWSER_CHANNELS[number]

export interface HeadlessBrowserSettings {
  schemaVersion: 1
  browser: HeadlessBrowserChannel
  retainSession: boolean
  /** Optional executable selected by the user instead of the channel's installed browser. */
  executablePath?: string
}

export interface HeadlessBrowserSetup {
  configured?: boolean
  configuredEnabled?: boolean
  pluginInstalled?: boolean
  pluginEnabled?: boolean
  /** Physical installation identity, including retained packages that need an update. */
  pluginId?: string
  pluginNeedsUpdate?: boolean
  pluginReady?: boolean
  pluginError?: string
  serverId: string
  installed: boolean
  enabled: boolean
  engineVersion: string
  settings: HeadlessBrowserSettings
}

export interface HeadlessBrowserApi {
  getHeadlessBrowserSetup(): Promise<HeadlessBrowserSetup>
  saveHeadlessBrowserSetup(input: { enabled: boolean; settings: HeadlessBrowserSettings }): Promise<HeadlessBrowserSetup>
  closeHeadlessBrowserSessions(): Promise<void>
}
