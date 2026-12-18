// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { build } from '../../../package.json'
import { WORKBENCH_PACKAGE_IDS } from '@shared/extensions/workbenchPackages'
import { desktopPlatform } from '../host/platform-composition'
import { getBuiltinModuleManager } from './builtin-module-manager'
import type { ExtensionManager } from './extension-manager'
import { ExtensionOperationError } from './extension-manifest'

// The same resource list controls the installer and startup, even if a local build has stale plugin files.
const shipsSecretary = build.extraResources.some(resource =>
  resource.from === 'build/plugins' && resource.to === 'plugins' && resource.filter?.includes('secretary/**/*'))

/** Reconcile bundled code at startup; installed choices and retained uninstall records own user intent. */
export async function installInitialWorkbenchPackages(
  manager: ExtensionManager, packagesRoot: string, { includeSecretary = shipsSecretary } = {},
): Promise<void> {
  manager.setBundledSecretaryAvailable(includeSecretary)
  const snapshot = await manager.list()
  const choices = await manager.observeUninstallChoices()
  const canInstall = (packageId: string) => {
    if (choices.packageIds.has(packageId)) return false
    if (!choices.complete) throw new ExtensionOperationError('storage_invalid', 'Extension uninstall choices could not be read. Existing choices have been retained.')
    return true
  }
  const failures: unknown[] = []
  for (const module of ['browser', 'terminal', 'diff'] as const) {
    const packageId = WORKBENCH_PACKAGE_IDS[module]
    const installed = snapshot.extensions.find(item => item.packageId === packageId)
    if (choices.packageIds.has(packageId)) continue
    try {
      const directory = path.join(packagesRoot, module)
      if (installed) await manager.updateDirectory(installed.id, directory, { onlyIfChanged: true, bundledPackageId: packageId })
      else if (canInstall(packageId)) await manager.installDirectory(directory, { initialEnabled: getBuiltinModuleManager().readLegacyEnabled(module), bundledPackageId: packageId })
    } catch (error) {
      failures.push(new Error(`Bundled package ${packageId} could not be reconciled. Existing settings and data were retained.`, { cause: error }))
    }
  }
  for (const name of includeSecretary ? ['office', 'secretary'] : ['office']) {
    const packageId = 'hbs.' + name
    try {
      const installed = snapshot.extensions.find(item => item.packageId === packageId)
      const directory = path.join(packagesRoot, name)
      if (choices.packageIds.has(packageId)) continue
      if (installed) await manager.updateDirectory(installed.id, directory, { onlyIfChanged: true, bundledPackageId: packageId })
      else if (canInstall(packageId)) await manager.installDirectory(directory, { bundledPackageId: packageId })
    } catch (error) {
      failures.push(new Error(`Bundled package ${packageId} could not be reconciled. Existing choices were retained.`, { cause: error }))
    }
  }
  // Install all bundled packages on a fresh profile. Existing installation and
  // uninstall choices remain authoritative during startup reconciliation.
  const controlId = 'hbs.browser-control'
  const control = snapshot.extensions.find(item => item.packageId === controlId)
  try {
    const directory = path.join(packagesRoot, 'browser-control')
    if (control && !choices.packageIds.has(controlId) && !control.sourceDirectory && control.contributes.hostRuntime?.api === 'hbs.browser-control.v1') {
      await manager.associateSourceDirectory(control.id, directory)
    }
    if (control && !choices.packageIds.has(controlId)) await manager.updateDirectory(control.id, directory, { onlyIfChanged: !control.contributes.hostRuntime, bundledPackageId: controlId })
    else if (!control && canInstall(controlId)) await manager.installDirectory(directory, { bundledPackageId: controlId })
  } catch (error) {
    failures.push(new Error(`Bundled package ${controlId} could not be installed or updated. Existing settings and data were retained.`, { cause: error }))
  }
  const computerUseId = 'hbs.computer-use'
  const computerUse = snapshot.extensions.find(item => item.packageId === computerUseId)
  try {
    const directory = path.join(packagesRoot, 'computer-use')
    if (computerUse && !choices.packageIds.has(computerUseId)) {
      await manager.updateDirectory(computerUse.id, directory, { onlyIfChanged: true, bundledPackageId: computerUseId })
    } else if (!computerUse && canInstall(computerUseId)) {
      await manager.installDirectory(directory, { initialEnabled: desktopPlatform.initialEnabled, bundledPackageId: computerUseId })
    }
  } catch (error) {
    failures.push(new Error(`Bundled package ${computerUseId} could not be installed or updated. Existing settings and data were retained.`, { cause: error }))
  }
  if (failures.length) throw new AggregateError(failures, 'Some bundled workbench packages could not be installed or updated.')
}
