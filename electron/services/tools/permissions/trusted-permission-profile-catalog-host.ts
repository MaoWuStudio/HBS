// SPDX-License-Identifier: MPL-2.0
import {
  type HbsTrustedPermissionProfileCatalogLoadResult,
  type HbsTrustedPermissionProfileCatalogSnapshot,
} from './trusted-permission-profile-catalog'

export type HbsTrustedPermissionProfileCatalogHostState =
  | Readonly<{
      status: 'ready'
      snapshot: Readonly<HbsTrustedPermissionProfileCatalogSnapshot>
      generation: number
      customCatalogStatus: 'ready'
    }>
  | Readonly<{
      status: 'unavailable'
      generation: number
      customCatalogStatus: 'unavailable'
      unavailableReasonCode: string
    }>

let hostState: Readonly<HbsTrustedPermissionProfileCatalogHostState> = Object.freeze({
  status: 'unavailable',
  generation: 0,
  customCatalogStatus: 'unavailable',
  unavailableReasonCode: 'hbs_permission_profile_catalog_not_initialized',
})

function installEffectiveCatalog(
  result: Readonly<HbsTrustedPermissionProfileCatalogLoadResult>,
): Readonly<HbsTrustedPermissionProfileCatalogHostState> {
  const generation = hostState.generation + 1
  hostState = result.status === 'ready'
    ? Object.freeze({
        status: 'ready' as const,
        snapshot: result.snapshot,
        generation,
        customCatalogStatus: 'ready' as const,
      })
    : Object.freeze({
        status: 'unavailable' as const,
        generation,
        customCatalogStatus: 'unavailable' as const,
        unavailableReasonCode: result.reasonCode,
      })
  return hostState
}

/**
 * Installs one startup/reload result into the Main-owned catalog slot. Invalid
 * custom configuration never leaves a last-known-good or unprotected built-in
 * authority active. A missing catalog is represented by a ready, Main-issued
 * built-in snapshot by the loader; every actual load failure stays unavailable.
 */
export function installHbsTrustedPermissionProfileCatalog(
  result: Readonly<HbsTrustedPermissionProfileCatalogLoadResult>,
): Readonly<HbsTrustedPermissionProfileCatalogHostState> {
  return installEffectiveCatalog(result)
}

export function getHbsTrustedPermissionProfileCatalogHostState(): Readonly<
HbsTrustedPermissionProfileCatalogHostState
> {
  return hostState
}
