// SPDX-License-Identifier: MPL-2.0
import { net } from 'electron'
import path from 'node:path'

import { resolveAppStorageBaseDir } from '../../persistence/app-storage-paths'
import { readBundledMaintainedModelCatalogSnapshot } from './bundled-maintained-model-catalog'
import {
  MaintainedModelCatalogClient,
  type MaintainedModelCatalog,
  type MaintainedModelCatalogStorage,
} from './maintained-model-catalog'
import {
  FileMaintainedModelCatalogStorage,
  MAINTAINED_MODEL_CATALOG_CACHE_FILENAME,
} from './maintained-model-catalog-storage'

export function resolveMaintainedModelCatalogCachePath(baseDirectory = resolveAppStorageBaseDir()) {
  return path.join(baseDirectory, '.config', MAINTAINED_MODEL_CATALOG_CACHE_FILENAME)
}

export function createMainMaintainedModelCatalog(options: Readonly<{
  fetchImpl?: typeof fetch
  storage?: MaintainedModelCatalogStorage | null
  cacheBaseDirectory?: string
  onError?: (error: unknown) => void
}> = {}) {
  const storage = options.storage === undefined
    ? new FileMaintainedModelCatalogStorage(
        options.cacheBaseDirectory ?? resolveAppStorageBaseDir(),
      )
    : options.storage ?? undefined

  return new MaintainedModelCatalogClient({
    fetchImpl: options.fetchImpl ?? (net.fetch.bind(net) as unknown as typeof fetch),
    initialSnapshot: readBundledMaintainedModelCatalogSnapshot(),
    storage,
    ...(options.onError ? { onError: options.onError } : {}),
  })
}

let mainMaintainedModelCatalog: MaintainedModelCatalog | undefined

/** Process-wide Main catalog so discovery and dispatch observe the same last-good snapshot. */
export function getMainMaintainedModelCatalog(): MaintainedModelCatalog {
  mainMaintainedModelCatalog ??= createMainMaintainedModelCatalog()
  return mainMaintainedModelCatalog
}

/** Reads the process catalog when initialized, otherwise the bundled cold-start snapshot. */
export function peekMainMaintainedModelCatalog() {
  return mainMaintainedModelCatalog?.peek?.()
    ?? readBundledMaintainedModelCatalogSnapshot()
}

/** Starts the optional online refresh without delaying Main startup or Provider dispatch. */
export function refreshMainMaintainedModelCatalogInBackground(): void {
  void getMainMaintainedModelCatalog().get().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.debug(`[MaintainedModelCatalog] background refresh unavailable: ${message}`)
  })
}

export function replaceMainMaintainedModelCatalogForTest(
  catalog: MaintainedModelCatalog | undefined,
): void {
  mainMaintainedModelCatalog = catalog
}
