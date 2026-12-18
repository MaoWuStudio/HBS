// SPDX-License-Identifier: MPL-2.0
import { getBuiltinToolCatalogNamespaceEntry } from '../tools/canonicalToolRegistry'

export const RUNTIME_SOURCE_PATCH_PACK_CREATE_CAPABILITY_NAME = 'source.patch_pack.create' as const
export const RUNTIME_SOURCE_PATCH_PACK_APPLY_CAPABILITY_NAME = 'source.patch_pack.apply' as const

export const RUNTIME_SOURCE_PATCH_PACK_CAPABILITY_NAMES = [
  RUNTIME_SOURCE_PATCH_PACK_CREATE_CAPABILITY_NAME,
  RUNTIME_SOURCE_PATCH_PACK_APPLY_CAPABILITY_NAME,
] as const

const RUNTIME_SOURCE_PATCH_PACK_CAPABILITY_NAME_SET = new Set<string>(
  RUNTIME_SOURCE_PATCH_PACK_CAPABILITY_NAMES,
)

export function isRuntimeSourcePatchPackCapabilityNamespace(name: string): boolean {
  return getBuiltinToolCatalogNamespaceEntry(name)?.subdomain === 'source.patch_pack'
}

export function hasRuntimeSourcePatchPackDestructiveSignal(name: string): boolean {
  const normalized = name.trim()
  return getBuiltinToolCatalogNamespaceEntry(normalized)?.destructive === true
}

export function isRuntimeSourcePatchPackCapabilityName(name: string): boolean {
  return RUNTIME_SOURCE_PATCH_PACK_CAPABILITY_NAME_SET.has(name.trim())
}
