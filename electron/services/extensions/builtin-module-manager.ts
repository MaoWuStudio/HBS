// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { DEFAULT_BUILTIN_MODULES, type BuiltinModuleId, type BuiltinModulesSnapshot } from '@shared/extensions/builtinModules'
import { readConfigDocument } from '../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'
import { ExtensionOperationError, isExtensionRecord } from './extension-manifest'
import { WORKBENCH_PACKAGE_IDS, findWorkbenchPackageApp } from '@shared/extensions/workbenchPackages'
import type { ExtensionWorkbenchCapability } from '@shared/extensions/extensionContracts'
import { getExtensionManager } from './extension-manager-instance'

/** Durable module state is independent of session preferences and command/tool permissions. */
class BuiltinModuleManager {
  private readonly listeners = new Set<() => void>()
  constructor(private readonly documentPath: string) {}

  readLegacyEnabled(id: BuiltinModuleId): boolean {
    const document = readConfigDocument(this.documentPath)
    if (document.status === 'absent') return DEFAULT_BUILTIN_MODULES.modules[id]
    if (document.status !== 'valid') throw new ExtensionOperationError('storage_invalid', '内建模块设置无法读取，原有设置已保留。')
    const raw = document.parsed
    if (raw.schemaVersion !== 1) throw new ExtensionOperationError('storage_incompatible', '内建模块设置来自不兼容的版本，原有设置已保留。')
    if (raw.modules !== undefined && !isExtensionRecord(raw.modules)) throw new ExtensionOperationError('storage_invalid', '内建模块设置格式无效，原有设置已保留。')
    const entry = raw.modules?.[id]
    if (entry !== undefined && (!isExtensionRecord(entry) || entry.enabled !== undefined && typeof entry.enabled !== 'boolean')) {
      throw new ExtensionOperationError('storage_invalid', '内建模块设置格式无效，原有设置已保留。')
    }
    return typeof entry?.enabled === 'boolean' ? entry.enabled : DEFAULT_BUILTIN_MODULES.modules[id]
  }

  private installations() {
    return getExtensionManager().readWorkbenchInstallations()
  }

  read(): BuiltinModulesSnapshot {
    const installations = this.installations()
    const active = (id: BuiltinModuleId) => installations.some(item => item.installed && item.enabled && item.manifest.id === WORKBENCH_PACKAGE_IDS[id] && findWorkbenchPackageApp(item.manifest.contributes, id))
    return { modules: { browser: active('browser'), terminal: active('terminal'), diff: active('diff') } }
  }

  domainEnabled(capability: ExtensionWorkbenchCapability): boolean {
    return this.installations().some(item => item.installed && item.enabled && item.manifest.contributes.apps.some(app => app.capabilities?.[capability]))
  }

  deviceEnabled(device: 'browser' | 'terminal'): boolean {
    return this.installations().some(item => {
      if (!item.installed || !item.enabled) return false
      const { apps, tools } = item.manifest.contributes
      if (device === 'browser') return apps.some(app => app.capabilities?.browserV1)
        || tools?.some(tool => tool.capability === 'browserAutomationV1') === true
      // Browser development previews use the existing user PTY owner too;
      // uninstalling its Terminal UI must not disable another package's service.
      return apps.some(app => app.capabilities?.terminalV1 || app.capabilities?.browserV1)
    })
  }

  async setEnabled(moduleId: BuiltinModuleId, enabled: boolean): Promise<BuiltinModulesSnapshot> {
    const entry = this.installations().find(item => item.installed && item.manifest.id === WORKBENCH_PACKAGE_IDS[moduleId])
    if (!entry || typeof entry.id !== 'string') throw new ExtensionOperationError('not_found', '请先安装该工作面插件。')
    await getExtensionManager().setEnabled(entry.id, enabled)
    const snapshot = this.read()
    this.notify()
    return snapshot
  }

  notify(): void {
    for (const listener of this.listeners) {
      try { listener() } catch (error) { console.error('[builtin-modules] A state listener failed:', error) }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

let owner: { path: string; manager: BuiltinModuleManager } | undefined
export function getBuiltinModuleManager(): BuiltinModuleManager {
  const documentPath = path.join(resolveAppStorageBaseDir(), 'extensions', 'builtin-modules.json')
  if (owner?.path !== documentPath) owner = { path: documentPath, manager: new BuiltinModuleManager(documentPath) }
  return owner.manager
}
export function isBuiltinModuleEnabled(moduleId: BuiltinModuleId): boolean {
  return getBuiltinModuleManager().read().modules[moduleId]
}
export function isWorkbenchDomainEnabled(capability: ExtensionWorkbenchCapability): boolean { return getBuiltinModuleManager().domainEnabled(capability) }
export function isWorkbenchDeviceEnabled(device: 'browser' | 'terminal'): boolean { return getBuiltinModuleManager().deviceEnabled(device) }
export function subscribeBuiltinModuleChanges(listener: () => void): () => void {
  return getBuiltinModuleManager().subscribe(listener)
}
