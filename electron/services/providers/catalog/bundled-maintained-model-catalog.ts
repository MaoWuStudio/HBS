// SPDX-License-Identifier: MPL-2.0
import bundledCatalog from './models-dev-context-windows.snapshot.json'
import {
  DEFAULT_MAINTAINED_MODEL_CATALOG_URL,
  type MaintainedModelCatalogSnapshot,
} from './maintained-model-catalog'
import { parseMaintainedModelCatalogCacheRecord } from './maintained-model-catalog-storage'

let bundledSnapshot: MaintainedModelCatalogSnapshot | undefined

/**
 * Synchronous, network-free model metadata shipped with HBS. Keeping this
 * available outside model discovery prevents direct-model dispatch from
 * depending on Renderer startup order.
 */
export function readBundledMaintainedModelCatalogSnapshot() {
  bundledSnapshot ??= parseMaintainedModelCatalogCacheRecord(
    bundledCatalog,
    DEFAULT_MAINTAINED_MODEL_CATALOG_URL,
  ).snapshot
  return bundledSnapshot
}
