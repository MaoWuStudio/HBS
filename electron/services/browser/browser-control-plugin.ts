// SPDX-License-Identifier: MPL-2.0
import { nativeTheme } from 'electron'
import { observeMcpSessions } from '../tools/mcp/mcp-session-observer'
import { listBrowserControlActivities, setBrowserControlActivity } from './browser-control-activity'
import type { BrowserAutomation, BrowserAutomationHost } from '@shared/browser/browserControlPlugin'
import type { BrowserToolDefinition } from '@shared/browser/browserTool'
import {
  resolveControlOverlayConfig,
  type ControlOverlayThemeSpec,
  type ResolvedControlOverlayConfig,
} from '@shared/computer-use/controlOverlayTheme'
import { loadConfig } from '../config/config-store'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { HEADLESS_BROWSER_MCP_ID } from '@shared/browser/headlessBrowser'
import { BrowserTabAutomation } from './browser-automation'
import { observeHeadless } from './headless-browser-activity'

export interface BrowserControlPluginSettings {
  readonly showControlOverlay: boolean
  readonly lockControlledTabInput: boolean
  readonly overlayConfig: Readonly<ResolvedControlOverlayConfig>
}

const DEFAULT_BROWSER_OVERLAY_CONFIG = resolveControlOverlayConfig({})
const DEFAULT_BROWSER_PLUGIN_SETTINGS: Readonly<BrowserControlPluginSettings> = Object.freeze({
  showControlOverlay: true,
  lockControlledTabInput: true,
  overlayConfig: DEFAULT_BROWSER_OVERLAY_CONFIG,
})

function readHostAppearanceSafely() {
  try {
    return {
      appearance: loadConfig(['appearance']).appearance ?? null,
      systemPrefersDark: Boolean(nativeTheme?.shouldUseDarkColors),
    }
  } catch {
    return { appearance: null, systemPrefersDark: false }
  }
}

function buildBrowserControlPluginSettings(
  rawSettings: Readonly<Record<string, unknown>>,
  contributedOverlays: readonly ControlOverlayThemeSpec[],
): Readonly<BrowserControlPluginSettings> {
  const showControlOverlay = rawSettings.showControlOverlay !== false
  const lockControlledTabInput = rawSettings.lockControlledTabInput !== false
  const { appearance, systemPrefersDark } = readHostAppearanceSafely()
  const overlayConfig = resolveControlOverlayConfig({
    enabled: showControlOverlay,
    lockInput: lockControlledTabInput,
    contributedOverlays,
    appearance,
    systemPrefersDark,
  })
  return Object.freeze({
    showControlOverlay,
    lockControlledTabInput,
    overlayConfig,
  })
}

let owner: ReturnType<typeof getExtensionManager> | undefined
let unsubscribe: (() => void) | undefined
let unsubscribeSettings: (() => void) | undefined
let unsubscribeInstallations: (() => void) | undefined
let generation = 0
let loading: Promise<void> | undefined
let status = { installed: false, enabled: false, needsUpdate: false, id: null as string | null, error: null as string | null }
let runtime: {
  provider: NonNullable<Awaited<ReturnType<ReturnType<typeof getExtensionManager>['resolveToolContribution']>>>
  presentation: BrowserToolDefinition | null
  contributedOverlays: readonly ControlOverlayThemeSpec[]
  overlayConfig: Readonly<ResolvedControlOverlayConfig>
  settings: Readonly<BrowserControlPluginSettings>
  generation: number
} | undefined
const overlaySettingsListeners = new Set<(config: Readonly<ResolvedControlOverlayConfig>) => void | Promise<void>>()

export function getBrowserControlPluginSettings(): Readonly<BrowserControlPluginSettings> {
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.provider.revision)) {
    return DEFAULT_BROWSER_PLUGIN_SETTINGS
  }
  return runtime.settings
}

export function getBrowserControlOverlayConfig(): Readonly<ResolvedControlOverlayConfig> {
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.provider.revision)) {
    const { appearance, systemPrefersDark } = readHostAppearanceSafely()
    return resolveControlOverlayConfig({ appearance, systemPrefersDark })
  }
  const { appearance, systemPrefersDark } = readHostAppearanceSafely()
  return resolveControlOverlayConfig({
    enabled: runtime.settings.showControlOverlay,
    lockInput: runtime.settings.lockControlledTabInput,
    contributedOverlays: runtime.contributedOverlays,
    appearance,
    systemPrefersDark,
  })
}

export function onBrowserControlOverlaySettingsChanged(
  listener: (config: Readonly<ResolvedControlOverlayConfig>) => void | Promise<void>,
): () => void {
  overlaySettingsListeners.add(listener)
  return () => { overlaySettingsListeners.delete(listener) }
}

async function refreshBrowserOverlaySettingsFromManager(
  current: ReturnType<typeof getExtensionManager>,
): Promise<void> {
  const activeRuntime = runtime
  if (!activeRuntime || owner !== current || !current.isHostRuntimeRevisionCurrent(activeRuntime.provider.revision)) return
  try {
    const extensions = await current.listControlContributions('browserAutomationV1')
    if (!runtime || runtime !== activeRuntime || owner !== current) return
    const targetExt = extensions.find(entry => entry.id === activeRuntime.provider.id && entry.enabled)
    if (!targetExt) return
    const contributedOverlays = extensions
      .filter(entry => entry.enabled)
      .flatMap(entry => (entry.contributes.controlOverlays ?? []).map(ov => ({ ...ov, extensionId: entry.id })))
    const nextSettings = buildBrowserControlPluginSettings(targetExt.settings ?? {}, contributedOverlays)
    const nextConfig = nextSettings.overlayConfig
    const changed = JSON.stringify(activeRuntime.overlayConfig) !== JSON.stringify(nextConfig)
    activeRuntime.contributedOverlays = contributedOverlays
    activeRuntime.settings = nextSettings
    activeRuntime.overlayConfig = nextConfig
    if (changed) {
      await Promise.allSettled(
        [...overlaySettingsListeners].map(listener => Promise.resolve(listener(nextConfig))),
      )
    }
  } catch {
    // Preserve last valid overlay config on transient storage read errors.
  }
}
observeMcpSessions(event => {
  if (!runtime || event.serverId !== HEADLESS_BROWSER_MCP_ID && event.serverId !== runtime.provider.mcpServerId) return
  setBrowserControlActivity(observeHeadless(event, listBrowserControlActivities().find(entry => entry.sessionId === event.sessionId && entry.connectionId === event.connectionId)))
})
const automations = new Set<BrowserAutomation>()

export function isBrowserControlPluginReady(toolName = 'browser'): boolean {
  return getBrowserControlToolDefinition(toolName) !== null
}
/** Tool text and schema come from the same current Host-owned installation. */
export function getBrowserControlToolDefinition(toolName: string): BrowserToolDefinition | null {
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.provider.revision)) return null
  return toolName === 'browser' ? runtime.provider.definition : toolName === 'present_browser' ? runtime.presentation : null
}
export function browserControlPluginStatus() { return { ...status } }
export function browserControlUnavailableReason(toolName = 'browser'): string | null {
  if (isBrowserControlPluginReady(toolName)) return null
  if (status.error) return status.error
  if (!status.installed) return '浏览器控制插件未安装。请在 Agent → 工具 → 已装扩展中安装浏览器控制包。'
  if (status.needsUpdate) return '浏览器控制插件使用已退役的接口，需要更新插件包。请在 Agent → 工具 → 已装扩展中更新浏览器控制。'
  if (!status.enabled) return '浏览器控制插件已停用。请在 Agent → 工具 → 已装扩展中启用浏览器控制。'
  return toolName === 'present_browser'
    ? '已安装的浏览器控制包没有提供可用的页面展示工具，请在扩展详情检查并更新包。'
    : '浏览器控制插件暂不可用，请在扩展详情查看组件诊断。'
}
export function browserControlOwnsMcp(serverId: string): boolean { return isBrowserControlPluginReady() && (serverId === HEADLESS_BROWSER_MCP_ID || serverId === runtime?.provider.mcpServerId) }
export function browserControlMcpProvider() {
  if (!runtime || !isBrowserControlPluginReady() || !runtime.provider.mcpServerId) throw new Error('browser_control_mcp_not_installed_or_enabled')
  return runtime.provider
}

/** Any enabled package can contribute this public device service. No package code executes in Main. */
export async function ensureBrowserControlPlugin(): Promise<boolean> {
  let current: ReturnType<typeof getExtensionManager>
  try { current = getExtensionManager() } catch (error) {
    status = { installed: false, enabled: false, needsUpdate: false, id: null, error: error instanceof Error ? error.message : String(error) }
    return false
  }
  if (owner !== current) {
    unsubscribe?.()
    unsubscribeSettings?.()
    unsubscribeInstallations?.()
    owner = current; generation += 1; loading = undefined; runtime = undefined
    unsubscribe = current.onHostRuntimesChanged(async () => {
      const previous = runtime
      for (const activity of listBrowserControlActivities()) {
        if (previous && activity.connected) setBrowserControlActivity(observeHeadless({ sessionId: activity.sessionId, connectionId: activity.connectionId, serverId: activity.serverId, phase: 'closed', toolName: activity.activity.action, at: Date.now() }, activity))
      }
      generation += 1; runtime = undefined; loading = undefined
      status = { installed: false, enabled: false, needsUpdate: false, id: null, error: null }
      const { stopMcpServer } = await import('../tools/mcp/mcp-server-lifecycle')
      const results = await Promise.allSettled([...automations].map(automation => automation.close()).concat(stopMcpServer(HEADLESS_BROWSER_MCP_ID).then(() => undefined)))
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') {
        status.error = failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
        throw failure.reason
      }
    })
    unsubscribeSettings = current.onSettingsChanged?.(() => {
      void refreshBrowserOverlaySettingsFromManager(current)
    })
    unsubscribeInstallations = current.onInstallationsChanged?.(() => {
      void refreshBrowserOverlaySettingsFromManager(current)
    })
  }
  if (!current.isHostRuntimeRevisionCurrent(current.hostRuntimeRevision)) return false
  const expected = generation
  loading ??= (async () => {
    const allExtensions = await current.listControlContributions('browserAutomationV1')
    const installations = allExtensions.filter(entry => entry.contributes.tools?.some(tool => tool.capability === 'browserAutomationV1') || entry.contributes.hostRuntime?.api === 'hbs.browser-control.v1')
    const candidate = installations.find(entry => entry.enabled && !entry.contributes.hostRuntime) ?? installations[0]
    status = { installed: Boolean(candidate), enabled: candidate?.enabled ?? false, needsUpdate: Boolean(candidate?.contributes.hostRuntime), id: candidate?.id ?? null, error: null }
    const provider = await current.resolveToolContribution('browserAutomationV1')
    if (!provider) return
    if (expected !== generation || !current.isHostRuntimeRevisionCurrent(provider.revision)) throw new Error('browser_control_plugin_changed')
    status = { installed: true, enabled: true, needsUpdate: false, id: provider.id, error: null }
    const presentation = await current.resolveToolContribution('browserPresentationV1', provider.id)
    if (expected !== generation || !current.isHostRuntimeRevisionCurrent(provider.revision)) throw new Error('browser_control_plugin_changed')
    const providerExt = allExtensions.find(entry => entry.id === provider.id && entry.enabled)
    const contributedOverlays = allExtensions
      .filter(entry => entry.enabled)
      .flatMap(entry => (entry.contributes.controlOverlays ?? []).map(ov => ({ ...ov, extensionId: entry.id })))
    const settings = buildBrowserControlPluginSettings(providerExt?.settings ?? {}, contributedOverlays)
    runtime = { provider, presentation: presentation?.definition ?? null, contributedOverlays, overlayConfig: settings.overlayConfig, settings, generation: expected }
  })().catch(error => { if (expected === generation) { loading = undefined; status.error = error instanceof Error ? error.message : String(error) } })
  await loading
  return isBrowserControlPluginReady()
}

export function createBrowserAutomation(host: BrowserAutomationHost): BrowserAutomation {
  if (!runtime || !isBrowserControlPluginReady()) throw new Error('browser_control_plugin_not_installed_or_enabled')
  const expected = runtime.generation
  const assertCurrent = () => { host.assertCurrent(); if (!runtime || generation !== expected || !isBrowserControlPluginReady()) throw new Error('browser_control_plugin_disabled') }
  const instance = new BrowserTabAutomation({ ...host, assertCurrent })
  const handle: BrowserAutomation = {
    run: (...args) => { assertCurrent(); return instance.run(...args) },
    isBusy: () => instance.isBusy(),
    documentChanged: () => instance.documentChanged(),
    isClosed: () => !runtime || generation !== expected || !isBrowserControlPluginReady() || instance.isClosed(),
    close: async () => { await instance.close(); automations.delete(handle) },
  }
  automations.add(handle)
  return handle
}
