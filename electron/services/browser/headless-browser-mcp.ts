// SPDX-License-Identifier: MPL-2.0
import { browserControlMcpProvider, browserControlOwnsMcp, browserControlPluginStatus, ensureBrowserControlPlugin, isBrowserControlPluginReady } from './browser-control-plugin'
import { getExtensionManager } from '../extensions/extension-manager-instance'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { McpServerAsset } from '@shared/assets/assetContracts'
import { HEADLESS_BROWSER_CHANNELS, HEADLESS_BROWSER_MCP_ID, HEADLESS_BROWSER_MCP_VERSION, type HeadlessBrowserSettings, type HeadlessBrowserSetup } from '@shared/browser/headlessBrowser'
import { writeAssetManifest } from '../assets/file-asset-store'
import { headlessBrowserPresetPath as manifestPath, readHeadlessBrowserPreset } from './headless-browser-preferences'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { bindHostMcpProcessDefinition } from '../tools/mcp/mcp-process-definition-authority'
import { inspectMcpServer } from '../tools/mcp/mcp-server-inspector'

const SETTINGS_KEY = 'hbsHeadlessBrowser'
const BINDING_KEY = 'hbsBrowserBinding'
const DEFAULT_SETTINGS: HeadlessBrowserSettings = { schemaVersion: 1, browser: 'msedge', retainSession: true }

function settings(value: unknown): HeadlessBrowserSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('headless_browser_settings_invalid')
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1) throw new Error('headless_browser_settings_version_unsupported')
  if (Object.keys(record).some(key => !['schemaVersion', 'browser', 'retainSession', 'executablePath'].includes(key))
    || !HEADLESS_BROWSER_CHANNELS.some(channel => channel === record.browser)
    || typeof record.retainSession !== 'boolean'
    || record.executablePath !== undefined && (typeof record.executablePath !== 'string' || !path.isAbsolute(record.executablePath) || record.executablePath.includes('\0'))) {
    throw new Error('headless_browser_settings_invalid')
  }
  return { schemaVersion: 1, browser: record.browser as HeadlessBrowserSettings['browser'], retainSession: record.retainSession,
    ...(record.executablePath ? { executablePath: record.executablePath as string } : {}) }
}


function readPreset(validateSettings = true): McpServerAsset | undefined {
  const asset = readHeadlessBrowserPreset()
  if (!asset) return undefined
  if (validateSettings) settings(asset.metadata?.[SETTINGS_KEY])
  return asset
}

function configuredPreset(asset: McpServerAsset): McpServerAsset | undefined {
  if (asset.id === HEADLESS_BROWSER_MCP_ID && asset.metadata?.[SETTINGS_KEY] !== undefined) return asset
  if (!asset.metadata?.browserAutomationV1) return undefined
  const preset = readPreset(false)
  if (!preset && browserControlOwnsMcp(asset.id)) {
    const provider = browserControlMcpProvider()
    return { ...asset, metadata: { ...asset.metadata, [SETTINGS_KEY]: DEFAULT_SETTINGS,
      [BINDING_KEY]: { installationId: provider.id, serverId: provider.mcpServerId } } }
  }
  const binding = preset?.metadata?.[BINDING_KEY] as { installationId?: unknown; serverId?: unknown } | undefined
  if (binding?.serverId !== asset.id || binding.installationId !== asset.metadata.extensionId) return undefined
  settings(preset!.metadata![SETTINGS_KEY])
  return preset
}

/** The former official alias no longer carries release-catalog trust. It resolves only to an installed package. */
export function projectHeadlessBrowserMcpInventorySource(asset: McpServerAsset): McpServerAsset {
  const preset = configuredPreset(asset)
  return { ...asset, ...(preset ? { enabled: asset.enabled && preset.enabled } : {}),
    ...(asset.id === HEADLESS_BROWSER_MCP_ID && asset.metadata?.[SETTINGS_KEY] !== undefined ? { source: 'imported' as const } : {}) }
}

/** The selected control package supplies its companion service without a persona reference. */
export function defaultHeadlessBrowserMcpServerId(): string | undefined {
  if (!isBrowserControlPluginReady()) return undefined
  try {
    const provider = browserControlMcpProvider()
    const preset = readPreset()
    if (preset) return preset.enabled && resolveHeadlessBrowserMcpSource(preset) ? preset.id : undefined
    return provider.mcpServerId
  } catch {
    // The settings surface reports the exact binding/configuration error; it
    // must not make an otherwise usable embedded browser or whole turn fail.
    return undefined
  }
}

export async function getHeadlessBrowserSetup(): Promise<HeadlessBrowserSetup> {
  const available = await ensureBrowserControlPlugin()
  const asset = readPreset()
  const binding = asset?.metadata?.[BINDING_KEY] as { installationId?: unknown } | undefined
  const status = browserControlPluginStatus()
  const installations = (await getExtensionManager().list()).extensions
  // An installation can exist without a usable runtime, notably an old
  // hostRuntime package. Runtime discovery must not erase its management identity.
  const plugin = binding?.installationId
    ? installations.find(entry => entry.id === binding.installationId)
    : installations.find(entry => entry.id === status.id)
      ?? installations.find(entry => entry.enabled && entry.contributes.tools?.some(tool => tool.capability === 'browserAutomationV1'))
      ?? installations.find(entry => entry.contributes.hostRuntime?.api === 'hbs.browser-control.v1'
        || entry.contributes.tools?.some(tool => tool.capability === 'browserAutomationV1'))
  const pluginNeedsUpdate = Boolean(plugin?.contributes.hostRuntime)
  let pluginReady = available && Boolean(plugin?.enabled) && !pluginNeedsUpdate
  let pluginError = pluginNeedsUpdate
    ? '已安装的浏览器控制插件需要更新。请在扩展详情关联来源（如需要）并更新包，已有设置和登录资料会保留。'
    : plugin ? status.error : null
  if (pluginReady) {
    try { pluginReady = browserControlMcpProvider().id === plugin!.id }
    catch { pluginReady = false; pluginError = '已安装的插件未提供可用的无头浏览器 MCP 组件，请查看扩展详情。' }
  }
  let enabled = (asset?.enabled ?? true) && pluginReady
  if (enabled) {
    try { if (asset) resolveHeadlessBrowserMcpSource(asset) }
    // A stale saved preset may be repaired by saving against the same installed
    // provider. It does not make that provider itself unavailable for configuration.
    catch (error) { enabled = false; pluginError = error instanceof Error ? error.message : String(error) }
  }
  if (plugin?.enabled && !pluginReady && !pluginError) pluginError = '浏览器控制插件暂不可用，请在扩展详情查看组件状态。'
  return { serverId: asset?.id ?? (pluginReady ? browserControlMcpProvider().mcpServerId! : HEADLESS_BROWSER_MCP_ID), installed: Boolean(plugin) && (Boolean(asset) || pluginReady), enabled, configured: Boolean(asset), pluginInstalled: Boolean(plugin), pluginEnabled: plugin?.enabled ?? false,
    ...(plugin ? { pluginId: plugin.id } : {}), pluginNeedsUpdate, pluginReady,
    configuredEnabled: asset?.enabled ?? true,
    ...(pluginError ? { pluginError } : {}),
    engineVersion: HEADLESS_BROWSER_MCP_VERSION, settings: asset ? settings(asset.metadata?.[SETTINGS_KEY]) : { ...DEFAULT_SETTINGS } }
}

/** A saved alias is only a user preference. Each call re-resolves its exact installed MCP owner. */
export function resolveHeadlessBrowserMcpSource(asset: McpServerAsset) {
  const preset = configuredPreset(asset)
  return preset ? resolvePresetSource(preset) : null
}

function resolvePresetSource(preset: McpServerAsset) {
  let binding = preset.metadata![BINDING_KEY] as { installationId?: unknown; serverId?: unknown } | undefined
  if (binding === undefined) {
    const provider = browserControlMcpProvider()
    if (!provider.legacyBrowserProfile) throw new Error('headless_browser_legacy_binding_required')
    binding = { installationId: provider.id, serverId: provider.mcpServerId }
  }
  if (!binding || typeof binding.installationId !== 'string' || typeof binding.serverId !== 'string') throw new Error('headless_browser_binding_invalid')
  const selected = getExtensionManager().resolveMcpAsset(binding.serverId)
  if (!selected || selected.asset.metadata?.extensionId !== binding.installationId || !selected.asset.metadata?.browserAutomationV1
    || selected.asset.transport !== 'stdio' || selected.asset.launch?.kind !== 'node-script' || typeof selected.asset.args?.[0] !== 'string') throw new Error('headless_browser_binding_unavailable')
  return { ...selected, contentHash: createHash('sha256').update(JSON.stringify([selected.contentHash, preset])).digest('hex') }
}

/** Resolve the preset before binding process identity. The package never supplies a session/profile path. */
export function materializeHeadlessBrowserMcpAsset(
  asset: McpServerAsset,
  context: { sessionId?: string; workspacePath?: string | null },
): McpServerAsset {
  return resolveHeadlessBrowserMcpBinding(asset, context).asset
}

export function resolveHeadlessBrowserMcpBinding(
  asset: McpServerAsset, context: { sessionId?: string; workspacePath?: string | null },
) {
  const preset = configuredPreset(asset)
  if (!preset) return { asset, source: null }
  const bound = resolvePresetSource(preset)
  const declared = bound.asset
  const selected = settings(preset.metadata![SETTINGS_KEY])
  const legacy = (declared.metadata?.browserAutomationV1 as { legacyProfile?: boolean }).legacyProfile === true
  // Keep the full digest while avoiding unnecessarily long Chromium profile descendants on Windows.
  // Previously owned profiles keep their exact original location.
  const sessionKey = context.sessionId ? createHash('sha256').update(context.sessionId).digest(legacy ? 'hex' : 'base64url') : 'inspection'
  const baseDirectory = legacy ? path.join(resolveAppStorageBaseDir(), 'browser', 'headless') : path.join(declared.env!.PLUGIN_DATA, 'profiles')
  const dataRoot = path.join(baseDirectory, sessionKey, selected.browser)
  const outputRoot = context.workspacePath
    ? path.join(context.workspacePath, '.hongbaoshu', 'artifacts', 'browser', ...(legacy ? [] : [String(declared.metadata!.extensionId)]), sessionKey)
    : path.join(dataRoot, 'artifacts')
  return { source: bound, asset: { ...declared, id: asset.id, enabled: asset.enabled && preset.enabled, metadata: { ...preset.metadata, ...declared.metadata },
    args: [declared.args![0], '--headless', '--browser', selected.browser, '--idle-timeout', '0', '--output-dir', outputRoot,
      ...(selected.executablePath ? ['--executable-path', selected.executablePath] : []),
      ...(context.sessionId && selected.retainSession ? ['--user-data-dir', path.join(dataRoot, 'profile')] : ['--isolated'])] } }
}

let saving: Promise<unknown> = Promise.resolve()

export async function saveHeadlessBrowserSetup(input: unknown): Promise<HeadlessBrowserSetup> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('headless_browser_settings_invalid')
  const record = input as Record<string, unknown>
  const current = await getHeadlessBrowserSetup()
  if (!current.pluginReady) throw new Error(current.pluginError ?? (current.pluginInstalled
    ? '请先在扩展详情启用浏览器控制插件。' : '请先安装浏览器控制插件。'))
  if (typeof record.enabled !== 'boolean') throw new Error('headless_browser_settings_invalid')
  const selected = settings(record.settings)
  const enabled = record.enabled
  const provider = browserControlMcpProvider()
  const source = getExtensionManager().resolveMcpAsset(provider.mcpServerId!)
  if (!source) throw new Error('headless_browser_binding_unavailable')
  const assertCurrentSource = () => {
    if (getExtensionManager().resolveMcpAsset(provider.mcpServerId!)?.contentHash !== source.contentHash) throw new Error('headless_browser_plugin_changed')
  }
  const save = saving.catch(() => undefined).then(async () => {
    assertCurrentSource()
    const previous = readPreset()
    const previousBinding = previous?.metadata?.[BINDING_KEY] as { installationId?: unknown } | undefined
    if (previousBinding?.installationId && previousBinding.installationId !== provider.id) throw new Error('headless_browser_settings_belong_to_another_installation')
    const updated: McpServerAsset = { ...previous, id: HEADLESS_BROWSER_MCP_ID, kind: 'mcp-server', schemaVersion: 1,
      version: HEADLESS_BROWSER_MCP_VERSION, name: 'Playwright headless browser', source: source.asset.source, scope: 'global', enabled,
      transport: 'stdio', launch: source.asset.launch,
      args: source.asset.args,
      metadata: { ...previous?.metadata, [SETTINGS_KEY]: selected, [BINDING_KEY]: { installationId: provider.id, serverId: provider.mcpServerId } },
      createdAt: previous?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() }
    if (enabled) {
      const definition = bindHostMcpProcessDefinition(materializeHeadlessBrowserMcpAsset(updated, {}))
      const inspection = await inspectMcpServer(definition.asset, { hostAssetProvenance: {
        manifestPath: manifestPath(), contentHash: createHash('sha256').update(JSON.stringify(updated)).digest('hex'),
        scope: 'profile', processDefinitionDigest: definition.digest,
      } })
      if (!inspection.ok) throw new Error(inspection.errors.join('\n') || 'headless_browser_discovery_failed')
      updated.metadata = { ...updated.metadata, mcpInspection: { checkedAt: inspection.startedAt, ok: true, status: inspection.status,
        durationMs: inspection.durationMs, protocolVersion: inspection.protocolVersion, instructions: inspection.instructions,
        serverInfo: inspection.serverInfo, advertisedCapabilities: inspection.advertisedCapabilities,
        discoveredTools: inspection.tools, discoveredResources: inspection.resources, discoveredPrompts: inspection.prompts, errors: [] } }
    }
    assertCurrentSource()
    writeAssetManifest(manifestPath(), updated)
    const { stopMcpServer } = await import('../tools/mcp/mcp-server-lifecycle')
    await Promise.all([stopMcpServer(HEADLESS_BROWSER_MCP_ID), stopMcpServer(provider.mcpServerId!)])
    return getHeadlessBrowserSetup()
  })
  saving = save
  return await save
}
