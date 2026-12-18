// SPDX-License-Identifier: MPL-2.0
import { capabilityIdentifier, type CapabilityKind } from '@shared/workspace/capabilityPolicy'

/** Keep unrelated and future records intact. Only an explicit "all" removes a limit. */
export function updateCapabilityScopes(raw: unknown, kind: CapabilityKind, ids: readonly string[],
  selection: string[] | null, known: Set<string>, append = false, field: 'collectionIds' | 'surfaceIds' = 'collectionIds') {
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('capability_scopes_unsupported')
  const pending = new Set(ids)
  const result: unknown[] = []
  for (const item of (raw ?? []) as unknown[]) {
    if (!item || typeof item !== 'object' || !('kind' in item) || item.kind !== kind ||
        !('id' in item) || !capabilityIdentifier(item.id) || !ids.includes(item.id)) {
      result.push(item)
      continue
    }
    const previous = (item as Record<string, unknown>)[field]
    if (!pending.delete(item.id) ||
        !Array.isArray(previous) || !previous.every(capabilityIdentifier)) throw new Error('capability_scope_invalid')
    if (selection === null) {
      const { [field]: _removed, ...rest } = item as Record<string, unknown>
      if (Object.keys(rest).length > 2) result.push(rest)
      continue
    }
    if (selection.some(id => !known.has(id) && !previous.includes(id))) throw new Error('workspace_collection_unavailable')
    result.push({ ...item, [field]: [...new Set(append ? [...previous, ...selection] : selection)] })
  }
  if (selection !== null && !append && pending.size) {
    if (selection.some(id => !known.has(id))) throw new Error('workspace_collection_unavailable')
    for (const id of pending) result.push({ kind, id, [field]: [...new Set(selection)] })
  }
  return result
}
