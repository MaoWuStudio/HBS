// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type { ExtensionManifestV1 } from '@shared/extensions/extensionContracts'
import type { StoredInstallation } from './extension-installation-store'
import { parseStoredExtensionManifest } from './extension-manifest'
import { isExtensionRecord } from './extension-validation'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Older installations keep their original identity through the first upgrade.
 * Installing again, even at the same path and installation id, starts a new lineage. */
export function installationLineage(record: StoredInstallation) {
  return record.lineage ?? digest([record.id, record.installedAt])
}

type BundleFile = { path: string; sha256: string }

/** Compare the installed executable bytes, source, services and host permissions.
 * Task declarations are verified separately, one task at a time. */
export function executionDigest(record: StoredInstallation, files: readonly BundleFile[]) {
  const manifest: ExtensionManifestV1 = parseStoredExtensionManifest(record.manifest)
  const { backgroundTasks: _tasks, languagePacks: _languages, capabilityProviders: _providers,
    consumesCapabilities: _clients, ...implementation } = manifest.contributes
  const icons = [manifest.icon, manifest.iconDark].map(path => path?.replace(/^\.\//u, ''))
  const code = files.filter(file =>
    file.path !== 'plugin.json' && file.path !== '.hbs/extension.json'
    && !(icons.includes(file.path) && /\.(?:ico|png|jpe?g|webp|svg)$/iu.test(file.path))
    && !/^(?:locales|i18n)\/[\w-]+\.json$/u.test(file.path),
  )
  return digest([
    record.bundledPackageId ?? record.pluginOrigin?.identity ?? record.sourceDirectory,
    record.manifestFormat, manifest.id, manifest.breaking, implementation,
    isExtensionRecord(record.mcp) ? record.mcp.declarations : record.mcp, code,
  ])
}
