// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { ExtensionProviderAdapterContribution } from '@shared/extensions/extensionContracts'
import { normalizeProtocolAdapterId, type ProviderAdapterBaseProtocol } from '@shared/providers/providerAdapterContracts'
import { loadConfig } from '../../config/config-store'
import { getExtensionManager } from '../../extensions/extension-manager-instance'

export interface ResolvedProviderAdapter {
  readonly id: string
  readonly contribution: ExtensionProviderAdapterContribution
  readonly scriptSource?: string
  assertCurrent(): void
  onUnavailable?(callback: (error: Error) => void): () => void
}

export function readInstalledProviderAdapterProtocolSync(binding: string): ProviderAdapterBaseProtocol | undefined {
  try {
    const id = normalizeProtocolAdapterId(binding)
    if (!id || loadConfig(['appearance']).appearance?.customizationSafeMode) return undefined
    const [packageId, adapterId] = id.split(':')
    return getExtensionManager().readProviderAdapterProtocolSync(packageId, adapterId)
  } catch {
    return undefined
  }
}

export function providerAdapterEvidenceScope(binding: string) {
  const [packageId, adapterId] = binding.split(':')
  try {
    const installation = getExtensionManager().readWorkbenchInstallations()
      .find(item => item.installed && item.enabled && item.manifest.id === packageId)
    const contribution = installation?.manifest.contributes.providerAdapters?.find(item => item.id === adapterId)
    return installation && contribution ? [installation.id, installation.generation, installation.executionDigest, contribution] : undefined
  } catch { return undefined }
}

/** Replacing an installation must invalidate its directory even when its public ID did not change. */
export function providerAdapterCatalogIdentity(binding: string) {
  if (!readInstalledProviderAdapterProtocolSync(binding)) return undefined
  const scope = providerAdapterEvidenceScope(binding)
  return scope ? createHash('sha256').update(JSON.stringify(scope)).digest('hex') : undefined
}

export async function resolveProviderAdapter(
  binding: string,
  expectedProtocol?: ProviderAdapterBaseProtocol,
): Promise<ResolvedProviderAdapter> {
  const id = normalizeProtocolAdapterId(binding)
  if (!id) throw new Error('缺少渠道协议适配器 ID。')
  const [packageId, adapterId] = id.split(':')
  const { onCustomizationSafeModeChanged } = await import('../../config/config-store')
  const unavailable = () => new Error(`当前渠道绑定的协议适配插件 ${id} 未启用，请启用该插件或在渠道设置中切换回标准协议。`)
  const assertSafeModeOff = () => {
    if (loadConfig(['appearance']).appearance?.customizationSafeMode) throw unavailable()
  }
  assertSafeModeOff()
  const manager = getExtensionManager()
  const adapter = await manager.readProviderAdapter(packageId, adapterId)
  if (!adapter) throw unavailable()
  if (expectedProtocol && adapter.contribution.baseProtocol !== expectedProtocol) {
    throw new Error(`协议适配器 ${id} 的基座协议为 ${adapter.contribution.baseProtocol}，与当前渠道传输协议（${expectedProtocol}）不匹配。`)
  }
  const assertCurrent = () => {
    assertSafeModeOff()
    if (!adapter.isCurrent()) throw unavailable()
  }
  assertCurrent()
  function onUnavailable(callback: (error: Error) => void) {
    function check() {
      try { assertCurrent() }
      catch (error) { release(); callback(error instanceof Error ? error : unavailable()) }
    }
    const removeInstallationListener = manager.onInstallationsChanged(check)
    const removeSafeModeListener = onCustomizationSafeModeChanged(check)
    function release() { removeInstallationListener(); removeSafeModeListener() }
    // Close the gap between resolving the definition and subscribing an in-flight request.
    check()
    return release
  }
  return { id, contribution: adapter.contribution, ...(adapter.scriptSource === undefined ? {} : { scriptSource: adapter.scriptSource }), assertCurrent, onUnavailable }
}
