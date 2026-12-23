// SPDX-License-Identifier: MPL-2.0
import { nativeTheme } from 'electron'
import {
  COMPUTER_USE_TOOL_NAMES,
  isComputerUseToolName,
  type ComputerUseToolDefinition,
  type ComputerUseToolName,
} from '@shared/computer-use/computerUseTools'
import {
  resolveControlOverlayConfig,
  type ControlOverlayThemeSpec,
  type ResolvedControlOverlayConfig,
} from '@shared/computer-use/controlOverlayTheme'
import { loadConfig } from '../config/config-store'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { hostEnvironment } from '../host/platform-composition'
import { currentDesktopBackend, desktopBackendUnavailableReason } from './desktop-backend'

export interface ComputerUsePluginSettings {
  readonly showTargetBorder: boolean
  readonly lockTargetWindowInput: boolean
  readonly overlayConfig: Readonly<ResolvedControlOverlayConfig>
}

const DEFAULT_OVERLAY_CONFIG = resolveControlOverlayConfig({})
const DEFAULT_PLUGIN_SETTINGS: Readonly<ComputerUsePluginSettings> = Object.freeze({
  showTargetBorder: true,
  lockTargetWindowInput: true,
  overlayConfig: DEFAULT_OVERLAY_CONFIG,
})

let cachedAppearanceSnapshot: {
  readonly at: number
  readonly appearance: ReturnType<typeof loadConfig>['appearance'] | null
  readonly systemPrefersDark: boolean
} | null = null

function readHostAppearanceSafely() {
  const now = Date.now()
  const systemPrefersDark = Boolean(nativeTheme?.shouldUseDarkColors)
  if (
    cachedAppearanceSnapshot
    && cachedAppearanceSnapshot.systemPrefersDark === systemPrefersDark
    && now - cachedAppearanceSnapshot.at < 2_500
  ) {
    return {
      appearance: cachedAppearanceSnapshot.appearance,
      systemPrefersDark,
    }
  }
  try {
    const appearance = loadConfig().appearance ?? null
    cachedAppearanceSnapshot = { at: now, appearance, systemPrefersDark }
    return {
      appearance,
      systemPrefersDark,
    }
  } catch {
    return { appearance: null, systemPrefersDark: false }
  }
}

function buildComputerUsePluginSettings(
  rawSettings: Readonly<Record<string, unknown>>,
  contributedOverlays: readonly ControlOverlayThemeSpec[],
): Readonly<ComputerUsePluginSettings> {
  const showTargetBorder = rawSettings.showTargetBorder !== false
  const lockTargetWindowInput = rawSettings.lockTargetWindowInput !== false
  const { appearance, systemPrefersDark } = readHostAppearanceSafely()
  const overlayConfig = resolveControlOverlayConfig({
    enabled: showTargetBorder,
    lockInput: lockTargetWindowInput,
    contributedOverlays,
    appearance,
    systemPrefersDark,
  })
  return Object.freeze({
    showTargetBorder,
    lockTargetWindowInput,
    overlayConfig,
  })
}

export function isComputerUsePlatformSupported(): boolean {
  return currentDesktopBackend() !== undefined
}

let owner: ReturnType<typeof getExtensionManager> | undefined
let unsubscribe: (() => void) | undefined
let unsubscribeSettings: (() => void) | undefined
let unsubscribeInstallations: (() => void) | undefined
let generation = 0
let loading: Promise<void> | undefined
let loadedBackend: ReturnType<typeof currentDesktopBackend>
let status = {
  installed: false,
  enabled: false,
  needsUpdate: false,
  id: null as string | null,
  error: null as string | null,
}
let runtime: {
  id: string
  revision: number
  definitions: ReadonlyMap<ComputerUseToolName, ComputerUseToolDefinition>
  installed: ReadonlyMap<ComputerUseToolName, ComputerUseToolDefinition>
  contributedOverlays: readonly ControlOverlayThemeSpec[]
  settings: Readonly<ComputerUsePluginSettings>
  generation: number
} | undefined

const invalidationListeners = new Set<() => void | Promise<void>>()
const overlaySettingsListeners = new Set<(config: Readonly<ResolvedControlOverlayConfig>) => void | Promise<void>>()

export function onComputerUsePluginInvalidated(listener: () => void | Promise<void>): () => void {
  invalidationListeners.add(listener)
  return () => { invalidationListeners.delete(listener) }
}

export function onComputerUseOverlaySettingsChanged(
  listener: (config: Readonly<ResolvedControlOverlayConfig>) => void | Promise<void>,
): () => void {
  overlaySettingsListeners.add(listener)
  return () => { overlaySettingsListeners.delete(listener) }
}

export function isComputerUsePluginReady(toolName?: string): boolean {
  if (!isComputerUsePlatformSupported()) return false
  if (toolName === undefined) {
    return getComputerUseToolDefinition('window_manage') !== null
  }
  return isComputerUseToolName(toolName) && getComputerUseToolDefinition(toolName) !== null
}

export function getComputerUseToolDefinition(toolName: string, view: 'model' | 'validation' = 'model'): ComputerUseToolDefinition | null {
  if (!isComputerUsePlatformSupported()) return null
  if (!isComputerUseToolName(toolName)) return null
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.revision)) return null
  const definition = runtime.definitions.get(toolName)
  if (!definition || view !== 'validation' || process.platform !== 'win32' || (toolName !== 'act' && toolName !== 'observe')) {
    return definition ?? null
  }
  // Only restore controls hidden by the Windows projection. Never extend Linux
  // capability probes or send compatibility-only properties to a model.
  const original = runtime.installed.get(toolName)?.parameters.properties
  const visible = definition.parameters.properties
  if (!original || typeof original !== 'object' || !visible || typeof visible !== 'object') return definition
  const properties: Record<string, unknown> = { ...visible }
  const keys = toolName === 'act' ? ['auto_observe', 'post_observe_ref', 'ttl_ms'] : ['mode', 'since_snapshot_id', 'force_vision']
  for (const key of keys) if (Object.hasOwn(original, key)) properties[key] = Reflect.get(original, key)
  return { ...definition, parameters: { ...definition.parameters, properties } }
}

export function getComputerUsePluginSettings(): Readonly<ComputerUsePluginSettings> {
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.revision)) {
    return DEFAULT_PLUGIN_SETTINGS
  }
  return runtime.settings
}

export function getComputerUseOverlayConfig(): Readonly<ResolvedControlOverlayConfig> {
  if (!runtime || !owner?.isHostRuntimeRevisionCurrent(runtime.revision)) {
    const { appearance, systemPrefersDark } = readHostAppearanceSafely()
    return resolveControlOverlayConfig({ appearance, systemPrefersDark })
  }
  const { appearance, systemPrefersDark } = readHostAppearanceSafely()
  return resolveControlOverlayConfig({
    enabled: runtime.settings.showTargetBorder,
    lockInput: runtime.settings.lockTargetWindowInput,
    contributedOverlays: runtime.contributedOverlays,
    appearance,
    systemPrefersDark,
  })
}

export function computerUsePluginStatus() {
  return { ...status, supported: isComputerUsePlatformSupported() }
}

export function computerUseUnavailableReason(toolName?: string): string | null {
  if (!isComputerUsePlatformSupported()) return desktopBackendUnavailableReason()
  if (isComputerUsePluginReady(toolName)) return null
  if (toolName === 'inspect_visual' && isComputerUsePluginReady()) {
    return 'Wayland 画面共享需要 ScreenCast 门户、PipeWire 和 GStreamer 的 PipeWire 组件。'
  }
  if (status.error) return status.error
  if (!status.installed) return '桌面控制插件未安装。请在 Agent → 工具 → 已装扩展中安装桌面控制包。'
  if (status.needsUpdate) return '桌面控制插件接口版本需要更新。请在 Agent → 工具 → 已装扩展中更新桌面控制包。'
  if (!status.enabled) return '桌面控制插件已停用。请在 Agent → 工具 → 已装扩展中启用桌面控制。'
  return '桌面控制插件暂不可用，请在扩展详情查看组件诊断。'
}

async function refreshComputerUseOverlaySettingsFromManager(
  current: ReturnType<typeof getExtensionManager>,
): Promise<void> {
  const activeRuntime = runtime
  if (!activeRuntime || owner !== current || !current.isHostRuntimeRevisionCurrent(activeRuntime.revision)) return
  try {
    const extensions = await current.listControlContributions('desktopAutomationV1')
    if (!runtime || runtime !== activeRuntime || owner !== current) return
    const targetExt = extensions.find(entry => entry.id === activeRuntime.id && entry.enabled)
    if (!targetExt) return
    const contributedOverlays = extensions
      .filter(entry => entry.enabled)
      .flatMap(entry => (entry.contributes.controlOverlays ?? []).map(ov => ({ ...ov, extensionId: entry.id })))
    const nextSettings = buildComputerUsePluginSettings(targetExt.settings ?? {}, contributedOverlays)
    const changed = JSON.stringify(activeRuntime.settings.overlayConfig) !== JSON.stringify(nextSettings.overlayConfig)
    activeRuntime.contributedOverlays = contributedOverlays
    activeRuntime.settings = nextSettings
    if (changed) {
      await Promise.allSettled(
        [...overlaySettingsListeners].map(listener => Promise.resolve(listener(nextSettings.overlayConfig))),
      )
    }
  } catch {
    // Preserve last valid settings snapshot on transient storage read errors.
  }
}

/** Resolves declarative desktopAutomationV1 tools from the active ExtensionManager snapshot. */
export async function ensureComputerUsePlugin(toolName?: ComputerUseToolName): Promise<boolean> {
  if (hostEnvironment.host === 'headless') return false
  const backend = currentDesktopBackend()
  if (loadedBackend !== backend) {
    loadedBackend = backend
    generation += 1
    loading = undefined
    runtime = undefined
  }
  let current: ReturnType<typeof getExtensionManager>
  try {
    current = getExtensionManager()
  } catch (error) {
    status = {
      installed: false,
      enabled: false,
      needsUpdate: false,
      id: null,
      error: error instanceof Error ? error.message : String(error),
    }
    return false
  }

  if (owner !== current) {
    unsubscribe?.()
    unsubscribeSettings?.()
    unsubscribeInstallations?.()
    owner = current
    generation += 1
    loading = undefined
    runtime = undefined
    unsubscribe = current.onHostRuntimesChanged(async () => {
      generation += 1
      runtime = undefined
      loading = undefined
      status = { installed: false, enabled: false, needsUpdate: false, id: null, error: null }
      const results = await Promise.allSettled(
        [...invalidationListeners].map(listener => Promise.resolve(listener())),
      )
      const failure = results.find(entry => entry.status === 'rejected')
      if (failure?.status === 'rejected') {
        status.error = failure.reason instanceof Error ? failure.reason.message : String(failure.reason)
        throw failure.reason
      }
    })
    unsubscribeSettings = current.onSettingsChanged?.(() => {
      void refreshComputerUseOverlaySettingsFromManager(current)
    })
    unsubscribeInstallations = current.onInstallationsChanged?.(() => {
      void refreshComputerUseOverlaySettingsFromManager(current)
    })
  }

  if (!current.isHostRuntimeRevisionCurrent(current.hostRuntimeRevision)) return false
  const expected = generation
  loading ??= (async () => {
    const allExtensions = await current.listControlContributions()
    if (expected !== generation) return
    const installations = allExtensions.filter(
      entry => entry.contributes.tools?.some(tool => tool.capability === 'desktopAutomationV1'),
    )
    const candidate = installations.find(entry => entry.enabled && !entry.contributes.hostRuntime) ?? installations[0]
    status = {
      installed: Boolean(candidate),
      enabled: candidate?.enabled ?? false,
      needsUpdate: Boolean(candidate?.contributes.hostRuntime),
      id: candidate?.id ?? null,
      error: null,
    }
    // Retain the user's actual installation and toggle even on a desktop
    // without an adapter. No tool or native dependency is loaded in that case.
    if (!backend) return
    const resolved = await current.resolveToolContributions('desktopAutomationV1')
    if (!resolved || expected !== generation) return
    const projectTool = await backend.prepareTools()
    if (expected !== generation || backend !== currentDesktopBackend() || !current.isHostRuntimeRevisionCurrent(resolved.revision)) {
      throw new Error('computer_use_plugin_changed')
    }
    const installed = new Map<ComputerUseToolName, ComputerUseToolDefinition>()
    for (const item of resolved.tools) {
      if (isComputerUseToolName(item.definition.name)) {
        const definition = item.definition as ComputerUseToolDefinition
        installed.set(definition.name, definition)
      }
    }
    if (COMPUTER_USE_TOOL_NAMES.some(name => !installed.has(name))) {
      status = {
        installed: true,
        enabled: true,
        needsUpdate: true,
        id: resolved.id,
        error: 'computer_use_plugin_incomplete_toolset',
      }
      return
    }
    const definitions = new Map<ComputerUseToolName, ComputerUseToolDefinition>()
    for (const [name, definition] of installed) {
      const projected = projectTool(definition)
      if (projected) definitions.set(name, projected)
    }
    const contributedOverlays = allExtensions
      .filter(entry => entry.enabled)
      .flatMap(entry => (entry.contributes.controlOverlays ?? []).map(ov => ({ ...ov, extensionId: entry.id })))
    status = { installed: true, enabled: true, needsUpdate: false, id: resolved.id, error: null }
    runtime = {
      id: resolved.id,
      revision: resolved.revision,
      definitions,
      installed,
      contributedOverlays,
      settings: buildComputerUsePluginSettings(resolved.settings, contributedOverlays),
      generation: expected,
    }
  })().catch(error => {
    if (expected === generation) {
      loading = undefined
      status.error = error instanceof Error ? error.message : String(error)
    }
  })

  await loading
  return isComputerUsePluginReady(toolName)
}

export function resetComputerUsePluginForTesting(): void {
  cachedAppearanceSnapshot = null
  unsubscribe?.()
  unsubscribeSettings?.()
  unsubscribeInstallations?.()
  owner = undefined
  loadedBackend = undefined
  unsubscribe = undefined
  unsubscribeSettings = undefined
  unsubscribeInstallations = undefined
  generation += 1
  loading = undefined
  runtime = undefined
  status = { installed: false, enabled: false, needsUpdate: false, id: null, error: null }
}
